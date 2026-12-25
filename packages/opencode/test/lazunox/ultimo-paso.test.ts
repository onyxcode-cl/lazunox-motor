// Ola 7, 7.10: en el último paso permitido el motor fuerza toolChoice "none" SIN quitar la lista de herramientas (la caché no se rompe).
import { describe, expect } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect } from "effect"
import fs from "fs/promises"
import path from "path"
import { LLAMADA_SIN_PASOS } from "../../src/agent/parcial"
import type { MCP } from "../../src/mcp"
import { SessionPrompt } from "../../src/session/prompt"
import { RespuestaVacia } from "../../src/session/respuesta-vacia"
import { Session } from "../../src/session/session"
import { Todo } from "../../src/session/todo"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { TestInstance } from "../fixture/fixture"
import { reply, TestLLMServer } from "../lib/llm-server"
import { conEntorno, it, mcpHerramientas, proveedor, sesionConPeticion, todasLasPartes } from "./bucle-util"

const escenario = Effect.fn("test.ultimoPaso")(function* () {
  const { directory: dir } = yield* TestInstance
  const llm = yield* TestLLMServer
  const fs = yield* FSUtil.Service
  yield* fs.writeWithDirs(
    path.join(dir, "opencode.json"),
    JSON.stringify({ ...proveedor(llm.url), agent: { build: { steps: 2 } } }),
  )
  const { prompt, session } = yield* sesionConPeticion("haz algo")
  yield* llm.tool("glob", { pattern: "*.nunca" })
  yield* llm.text("resumen final")
  yield* prompt.loop({ sessionID: session.id })
  return (yield* llm.inputs) as { tool_choice?: unknown; tools?: unknown[] }[]
})

describe("7.10 último paso sin herramientas", () => {
  it.instance("el paso 2 de 2 va con tool_choice none y conserva la lista de herramientas; el 1 no", () =>
    conEntorno("LAZUNOX_ULTIMO_PASO_SIN_HERRAMIENTAS", undefined, () =>
      Effect.gen(function* () {
        const [uno, dos] = yield* escenario()
        expect(uno!.tool_choice).toBe("auto")
        expect(dos!.tool_choice).toBe("none")
        expect(Array.isArray(dos!.tools) && dos!.tools!.length > 0).toBe(true)
        expect(JSON.stringify(dos!.tools)).toBe(JSON.stringify(uno!.tools))
      }),
    ),
  )
  it.instance("HOY (interruptor apagado): el último paso deja las herramientas en automático", () =>
    conEntorno("LAZUNOX_ULTIMO_PASO_SIN_HERRAMIENTAS", "0", () =>
      Effect.gen(function* () {
        const [, dos] = yield* escenario()
        expect(dos!.tool_choice).toBe("auto")
      }),
    ),
  )
})

type Peticion = { tool_choice?: unknown; tools?: unknown[]; messages: unknown[] }

/** Herramienta MCP que solo cuenta cuántas veces se ejecutó. */
const contadora = Effect.acquireRelease(
  Effect.sync(() => {
    const veces = { n: 0 }
    const callTool = async () => ({ content: [{ type: "text", text: `van ${++veces.n}` }] })
    const def = { name: "suma", description: "Suma", inputSchema: { type: "object", properties: {} } }
    mcpHerramientas.todas = { conta_suma: { def, client: { callTool, getServerCapabilities: () => ({ tools: {} }) } } as unknown as MCP.McpTool }
    return veces
  }),
  () => Effect.sync(() => void (mcpHerramientas.todas = {})),
)

const abrir = Effect.fnUntraced(function* (agentes: Record<string, object>, agente = "build") {
  const { directory: dir } = yield* TestInstance
  const llm = yield* TestLLMServer
  const agent = { chat: { mode: "primary" }, tasks: { mode: "primary" }, ...agentes }
  yield* Effect.promise(() =>
    Bun.write(path.join(dir, "opencode.json"), JSON.stringify({ ...proveedor(llm.url), agent })),
  )
  const prompt = yield* SessionPrompt.Service
  const session = yield* (yield* Session.Service).create({
    title: "Lazunox",
    permission: [{ permission: "*", pattern: "*", action: "allow" }],
  })
  const notas = path.join(dir, "notas.txt")
  const pedir = (texto = "Haz el encargo.", format?: SessionV1.User["format"]) =>
    prompt.prompt({ sessionID: session.id, agent: agente, format, parts: [{ type: "text", text: texto }] })
  const estado = Effect.fnUntraced(function* (r: SessionV1.WithParts) {
    const { partes } = yield* todasLasPartes(session.id)
    return {
      eleccion: ((yield* llm.inputs) as Peticion[]).map((p) => p.tool_choice),
      notas: yield* Effect.promise(() => fs.readFile(notas, "utf8").catch(() => "")),
      herramientas: partes.flatMap((p) => (p.type === "tool" ? [`${p.tool} ${p.state.status}`] : [])),
      motivos: partes.flatMap((p) => (p.type === "tool" && p.state.status === "error" ? [p.state.error] : [])),
      error:
        r.info.role === "assistant" ? (r.info.error?.data as { message?: string } | undefined)?.message : undefined,
      texto: r.parts.flatMap((p) => (p.type === "text" && p.text ? [p.text] : [])).at(-1),
    }
  })
  const anota = (texto: string) => ({
    command: `echo ${texto} >> ${JSON.stringify(notas)}`,
    description: "Anota",
  })
  return { llm, session, pedir, estado, anota }
})

describe("el proveedor insiste en usar herramientas en el último paso", () => {
  // Adaptado de OpenCode v2.6.7, packages/core/test/session-runner.test.ts (MIT): «forces a text response on an agent's configured final
  // step». Aquí la petición lleva además `tool_choice: "none"` y el turno no termina en silencio.
  for (const [modo, agente] of Object.entries({ chat: "chat", code: "build", overdrive: "tasks" }))
    it.instance(`la llamada no se ejecuta, queda dicho por qué y no sale otra petición (${modo})`, () =>
      Effect.gen(function* () {
        const { llm, pedir, estado, anota } = yield* abrir({ [agente]: { mode: "primary", steps: 2 } }, agente)
        yield* llm.tool("bash", anota("hecho"))
        yield* llm.tool("bash", anota("prohibido"))
        const r = yield* estado(yield* pedir())
        expect(r).toEqual({
          eleccion: ["auto", "none"],
          notas: "hecho\n",
          herramientas: ["bash completed", "bash error"],
          motivos: [LLAMADA_SIN_PASOS],
          error: RespuestaVacia.ERROR_SIN_PASOS,
          texto: undefined,
        })
        const [uno, dos] = (yield* llm.inputs) as Peticion[]
        expect(JSON.stringify(dos!.tools)).toBe(JSON.stringify(uno!.tools))
        expect(dos!.messages.slice(0, uno!.messages.length)).toEqual(uno!.messages)

        // Al continuar hay pasos otra vez y lo mismo se puede hacer.
        yield* llm.tool("bash", anota("prohibido"))
        yield* llm.text("Hecho.")
        const otro = yield* estado(yield* pedir("Continúa."))
        expect(otro).toMatchObject({ notas: "hecho\nprohibido\n", error: undefined, texto: "Hecho." })
      }),
    )

  for (const [nombre, steps, previa] of [
    ["steps=1", 1, false],
    ["steps=2 y un primer cierre vacío", 2, true],
  ] as const)
    it.instance(`${nombre}: ninguna herramienta llega a actuar`, () =>
      Effect.gen(function* () {
        const { llm, pedir, estado, anota } = yield* abrir({ build: { steps } })
        if (previa) yield* llm.push(reply().stop())
        for (const n of [1, 2, 3]) yield* llm.tool("bash", anota(String(n)))
        const r = yield* estado(yield* pedir())
        expect(r).toMatchObject({ notas: "", herramientas: ["bash error"], error: RespuestaVacia.ERROR_SIN_PASOS })
        expect(r.eleccion).toEqual(previa ? ["auto", "none"] : ["none"])
      }),
    )

  // Las tres iguales piden permiso para seguir en un paso normal. En el último no hay nada que preguntar.
  it.instance(
    "varias llamadas en una respuesta, propias y de un conector: cero en el último paso, todas en uno normal",
    () =>
      Effect.gen(function* () {
        const veces = yield* contadora
        const { llm, pedir, estado, anota } = yield* abrir({ build: { steps: 2 } })
        const lote = (...textos: string[]) =>
          textos.reduce((r, t, i) => r.toolAt(i + 1, "bash", anota(t)), reply().toolAt(0, "conta_suma", {}))
        yield* llm.push(lote("a", "b"), lote("c", "c", "c"))
        const r = yield* estado(yield* pedir())
        expect(veces.n).toBe(1)
        expect(r.notas.split("\n").toSorted().join("")).toBe("ab")
        expect(r.herramientas.slice(3)).toEqual(["conta_suma error", "bash error", "bash error", "bash error"])
        expect(new Set(r.motivos)).toEqual(new Set([LLAMADA_SIN_PASOS]))
        expect(r.eleccion).toEqual(["auto", "none"])
      }),
  )

  const format = new SessionV1.OutputFormatJsonSchema({
    type: "json_schema",
    schema: { type: "object", properties: { respuesta: { type: "string" } }, required: ["respuesta"] },
    retryCount: 0,
  })
  // Adaptado del mismo archivo: «allows structured_output on an agent's configured final step while refusing other tools».
  it.instance("con salida estructurada, en el último paso solo actúa la que la entrega", () =>
    Effect.gen(function* () {
      const { llm, pedir, estado, anota } = yield* abrir({ build: { steps: 2 } })
      yield* llm.tool("bash", anota("trabajo"))
      yield* llm.push(
        reply().toolAt(0, "bash", anota("prohibido")).toolAt(1, "StructuredOutput", { respuesta: "final" }),
      )
      const fin = yield* pedir("Devuelve el resultado.", format)
      const r = yield* estado(fin)
      expect(r).toMatchObject({ notas: "trabajo\n", motivos: [LLAMADA_SIN_PASOS], error: undefined })
      expect(r.eleccion).toHaveLength(2)
      expect(fin.info).toMatchObject({ structured: { respuesta: "final" } })
    }),
  )

  it.instance("con salida estructurada que no llega, se dice y no se pide más", () =>
    Effect.gen(function* () {
      const { llm, pedir, estado, anota } = yield* abrir({ build: { steps: 1 } })
      const no = anota("prohibido")
      yield* llm.push(reply().toolAt(0, "bash", no).toolAt(1, "bash", no).toolAt(2, "bash", no))
      const fin = yield* pedir("Devuelve el resultado.", format)
      expect(fin.info).toMatchObject({ error: { name: "StructuredOutputError" } })
      const r = yield* estado(fin)
      expect(r).toMatchObject({ notas: "", error: RespuestaVacia.ERROR_SIN_PASOS })
      expect(r.eleccion).toHaveLength(1)
    }),
  )

  it.instance("el cierre del plan conserva su herramienta aunque el agente no tenga más pasos", () =>
    Effect.gen(function* () {
      const { llm, session, pedir, estado } = yield* abrir({ build: { steps: 1 } })
      const todos = yield* Todo.Service
      const tarea = (status: string) => ({ content: "Revisar", status, priority: "high" })
      yield* todos.update({ sessionID: session.id, todos: [tarea("in_progress")] })
      yield* llm.text("Revisado.")
      yield* llm.tool("todowrite", { todos: [tarea("completed")] })
      const r = yield* estado(yield* pedir())
      expect(r.herramientas).toEqual(["todowrite completed"])
      expect((yield* todos.get(session.id)).map((t) => t.status)).toEqual(["completed"])
      expect(r.eleccion).toHaveLength(2)
    }),
  )

  it.instance(
    "con texto junto a la llamada, se conserva, se explica y al continuar el modelo recibe las dos cosas",
    () =>
      Effect.gen(function* () {
        const { llm, pedir, estado, anota } = yield* abrir({ build: { steps: 1 } })
        yield* llm.push(reply().text("Llevo la mitad.").tool("bash", anota("prohibido")))
        const r = yield* estado(yield* pedir())
        expect(r).toMatchObject({ notas: "", error: undefined, texto: "\n\n" + RespuestaVacia.NOTA_SIN_PASOS })
        yield* llm.text("Hecho.")
        yield* pedir("Continúa.")
        const recibido = JSON.stringify((yield* llm.inputs).at(-1))
        expect(recibido).toContain("Llevo la mitad.")
        expect(recibido).toContain("NO se ejecutó: el agente ya gastó todos sus pasos")
      }),
  )

  for (const [nombre, texto] of [
    ["sin texto, quien lo lanzó sabe por qué", undefined],
    ["con texto, el informe se entrega", "Encontré tres archivos."],
  ] as const)
    it.instance(`explore insiste ${nombre}`, () =>
      Effect.gen(function* () {
        const { llm, session, pedir, estado } = yield* abrir({ explore: { steps: 2 } })
        const encargo = { description: "Busca", prompt: "Busca los archivos.", subagent_type: "explore" }
        yield* llm.tool("task", encargo)
        yield* llm.push(reply().stop())
        yield* llm.push((texto ? reply().text(texto) : reply()).tool("glob", { pattern: "*" }))
        yield* llm.text("Hecho.")
        const r = yield* estado(yield* pedir())
        expect(r).toMatchObject({ eleccion: ["auto", "auto", "none", "auto"], error: undefined, texto: "Hecho." })
        const recibido = JSON.stringify((yield* llm.inputs).at(-1))
        expect(recibido).toContain(texto ?? RespuestaVacia.ERROR_SIN_PASOS)
        expect(recibido.includes("[PARCIAL:")).toBe(texto !== undefined)
        const [hija] = yield* (yield* Session.Service).children(session.id)
        const { partes } = yield* todasLasPartes(hija!.id)
        expect(partes.flatMap((p) => (p.type === "tool" ? [p.state.status] : []))).toEqual(["error"])
      }),
    )
})
