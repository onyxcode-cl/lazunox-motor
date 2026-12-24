import { describe, expect, test } from "bun:test"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect } from "effect"
import fs from "fs/promises"
import path from "path"
import { TestInstance } from "../fixture/fixture"
import { Bucles } from "@/session/bucles"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { it, sesionConPeticion, todasLasPartes, useServerConfig } from "./bucle-util"

const sessionID = SessionID.make("ses_ciclos")
const model = { providerID: ProviderV2.ID.make("local"), modelID: ModelV2.ID.make("prueba") }
const padre = MessageID.ascending()

function paso(
  tool = "computer_left_click",
  input: Record<string, unknown> = { x: 10, y: 42 },
  output = "sin cambios",
  metadata: Record<string, unknown> = {},
) {
  const messageID = MessageID.ascending()
  const id = PartID.ascending()
  return {
    id,
    messageID,
    sessionID,
    type: "tool",
    tool,
    callID: id,
    state: { status: "completed", input, output, title: tool, metadata, time: { start: 1, end: 2 } },
  } satisfies SessionV1.ToolPart
}

function respuesta(...parts: SessionV1.Part[]) {
  const id = MessageID.ascending()
  return {
    info: {
      role: "assistant",
      id,
      sessionID,
      parentID: padre,
      ...model,
      mode: "build",
      agent: "build",
      path: { cwd: "/", root: "/" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 1, completed: 2 },
    },
    parts: parts.map((p) => ({ ...p, messageID: id })),
  } satisfies SessionV1.WithParts
}

const aviso = (...pasos: SessionV1.ToolPart[]) => Bucles.avisoSinCambios(pasos.map((p) => respuesta(p)))
const ver = () => paso("computer_app_state", { app: "Demo" })
const alternar = (n: number) => Array.from({ length: n }, () => [paso(), ver()]).flat()

describe("tope a repetir exactamente lo mismo", () => {
  const veces = (n: number, ...p: SessionV1.ToolPart[]) =>
    Array.from({ length: n }, (_, i) => respuesta(p[i % p.length]))
  const falla = (tool = "read", input: Record<string, unknown> = { filePath: "/p/no.txt" }): SessionV1.ToolPart => ({
    ...paso(tool),
    state: { status: "error", input, error: "File not found", time: { start: 1, end: 2 } },
  })
  const comando = (exit: number, output = "igual") => paso("bash", { command: "bun test" }, output, { exit })

  test("lo que falla se detiene al octavo paso y lo que sale bien al decimosexto, siempre después del aviso", () => {
    for (const p of [falla(), comando(1), paso("invalid", { tool: "abrir" }, "no existe")]) {
      expect(Bucles.insiste(veces(7, p))).toBe(false)
      expect(Bucles.insiste(veces(8, p))).toBe(true)
      expect(Bucles.avisoSinCambios(veces(4, p))).toBeDefined()
    }
    expect(Bucles.insiste(veces(15, comando(0)))).toBe(false)
    expect(Bucles.insiste(veces(16, comando(0)))).toBe(true)
  })

  test("también si alterna, y siempre con tres pasos avisados antes", () => {
    for (let largo = 1; largo <= 5; largo++) {
      const patron = Array.from({ length: largo }, (_, i) => falla("read", { filePath: `/p/${i}.txt` }))
      const corte = Array.from({ length: 25 }, (_, i) => i).find((n) => Bucles.insiste(veces(n, ...patron)))!
      const avisados = Array.from({ length: corte }, (_, i) => veces(i, ...patron)).filter(Bucles.avisoSinCambios)
      expect(corte).toBeLessThanOrEqual(18)
      expect(avisados.length).toBeGreaterThanOrEqual(3)
    }
    const tres = [falla(), comando(1), falla("glob", { pattern: "x" })]
    expect(Bucles.insiste(veces(11, ...tres))).toBe(false)
    expect(Bucles.insiste(veces(12, ...tres))).toBe(true)
    // Un acierto en el patrón pide el tope largo.
    expect(Bucles.insiste(veces(8, falla(), comando(0)))).toBe(false)
  })

  test("no confunde con trabajo: otro argumento, otra salida, un cambio de archivos, esperar, consultar o pulsar", () => {
    const parche = { ...paso(), type: "patch", hash: "a", files: ["a"] } as unknown as SessionV1.Part
    const serie = veces(20, falla())
    expect(Bucles.insiste([...serie, respuesta(falla("read", { filePath: "/p/otro.txt" }))])).toBe(false)
    expect(Bucles.insiste([...serie, respuesta(comando(1, "3 fallos")), ...veces(7, comando(1, "2 fallos"))])).toBe(
      false,
    )
    expect(Bucles.insiste([...serie, respuesta(falla(), parche), ...veces(7, falla())])).toBe(false)
    expect(Bucles.insiste(veces(20, paso("bash", { command: "sleep 5; cat estado" }, "igual", { exit: 1 })))).toBe(
      false,
    )
    expect(Bucles.insiste(veces(20, ver()))).toBe(false)
    expect(Bucles.insiste(veces(20, paso()))).toBe(false)
    expect(Bucles.insiste(Array.from({ length: 20 }, () => respuesta()))).toBe(false)
  })

  test("otro pedido empieza de cero y el interruptor lo apaga", () => {
    const otro = veces(7, falla()).map((m) => ({ ...m, info: { ...m.info, parentID: MessageID.ascending() } }))
    expect(Bucles.insiste([...veces(8, falla()), ...otro])).toBe(false)
    process.env.LAZUNOX_BUCLES_AMPLIADOS = "0"
    expect(Bucles.insiste(veces(8, falla()))).toBe(false)
    delete process.env.LAZUNOX_BUCLES_AMPLIADOS
  })
})

describe("aviso entre respuestas del modelo", () => {
  test("exige el ciclo completo al final y funciona con varios resultados en un mismo paso", () => {
    expect(aviso(...alternar(3))).toBeUndefined()
    expect(aviso(...alternar(4))).toContain("Cambia de estrategia")
    expect(aviso(...alternar(4), paso("computer_app_state", { app: "Demo" }, "listo"))).toBeUndefined()
    expect(Bucles.avisoSinCambios(Array.from({ length: 4 }, () => respuesta(paso(), ver())))).toBeDefined()
    expect(Bucles.avisoSinCambios([respuesta(...alternar(4))])).toBeUndefined()
    const cinco = Array.from({ length: 5 }, (_, i) => paso("computer_app_press", { ref: i }))
    expect(aviso(...cinco, ...cinco, ...cinco)).toBeDefined()
  })

  test("el aviso no contiene los datos y distingue identidad de campo, argumentos, salida y código", () => {
    const args = { text: "valor privado" }
    const escribir = (id: string) =>
      paso("computer_type_text", args, "resultado privado", {
        lazunoxControl: { version: 2, campo: true, id: id.repeat(32) },
      })
    const a = escribir("a")
    const diferida = { ...a, tool: "mcp_call", state: { ...a.state, input: { tool: a.tool, arguments: args } } }
    const nota = aviso(a, diferida, a)
    expect(nota).toContain("comprueba su efecto")
    expect(nota).not.toContain("privado")
    expect(aviso(a, a, escribir("b"))).toBeUndefined()
    expect(aviso(paso(), paso(), paso(undefined, { x: 42, y: 10 }))).toBeUndefined()
    expect(aviso(paso(), paso(), paso(undefined, { y: 42, x: 10 }))).toBeDefined()
    expect(aviso(paso(), paso(), paso(undefined, undefined, "listo"))).toBeUndefined()
    const ejecutar = (exit: number) => paso("bash", { command: "bun test" }, "", { exit })
    expect(aviso(ejecutar(1), ejecutar(1), ejecutar(0))).toBeUndefined()
  })

  test("un cambio de archivo, una imagen distinta o un resultado no comparable cortan la serie", () => {
    const a = paso()
    const parche = {
      id: PartID.ascending(),
      sessionID,
      messageID: a.messageID,
      type: "patch",
      hash: "a",
      files: ["a"],
    } satisfies SessionV1.PatchPart
    expect(Bucles.avisoSinCambios([respuesta(a), respuesta(a, parche), respuesta(a)])).toBeUndefined()
    const imagen = (data: string): SessionV1.ToolPart => ({
      ...a,
      state: {
        ...a.state,
        attachments: [
          {
            type: "file",
            id: PartID.ascending(),
            sessionID,
            messageID: a.messageID,
            mime: "image/png",
            url: "data:image/png;base64," + data,
          },
        ],
      },
    })
    expect(aviso(imagen("YA=="), imagen("YA=="), imagen("YQ=="))).toBeUndefined()
    const fallido: SessionV1.ToolPart = {
      ...a,
      state: { status: "error", input: a.state.input, error: a.state.output, time: a.state.time },
    }
    expect(aviso(fallido, fallido, fallido)).toBeDefined()
    expect(aviso(a, a, fallido)).toBeUndefined()
    const inciertos: SessionV1.ToolPart[] = [
      { ...a, state: { ...a.state, time: { ...a.state.time, compacted: 2 } } },
      { ...a, state: { status: "running", input: a.state.input, time: { start: 1 } } },
      { ...a, metadata: { providerExecuted: true } },
      paso(undefined, undefined, undefined, { interrupted: true }),
      paso(undefined, undefined, undefined, { truncated: true }),
      paso(undefined, undefined, "a".repeat(100000)),
      paso(undefined, { campos: Array(1000).fill("a") }),
    ]
    for (const p of inciertos) expect(aviso(p, p, p)).toBeUndefined()
  })

  test("no arrastra el ciclo a otro pedido o resumen, sí a la continuación del mismo objetivo", () => {
    const user = (synthetic: boolean) =>
      ({
        info: { role: "user", id: padre, sessionID, model, agent: "build", time: { created: 0 } },
        parts: [
          {
            type: "text",
            text: "Sigue",
            id: PartID.ascending(),
            messageID: padre,
            sessionID,
            synthetic,
            metadata: { lazunox_objetivo: "continuar" },
          },
        ],
      }) satisfies SessionV1.WithParts
    const anterior = respuesta(paso())
    anterior.info.parentID = MessageID.ascending()
    const serie = (medio: SessionV1.WithParts) =>
      Bucles.avisoSinCambios([anterior, medio, respuesta(paso()), respuesta(paso())])
    expect(serie(user(false))).toBeUndefined()
    expect(serie(user(true))).toBeDefined()
    const resumen = respuesta(paso())
    expect(serie({ ...resumen, info: { ...resumen.info, summary: true } })).toBeUndefined()
    expect(serie({ ...resumen, info: { ...resumen.info, sessionID: SessionID.make("ses_otra") } })).toBeUndefined()
  })

  test("esperas y consultas de estado por sí solas no disparan avisos", () => {
    for (const espera of [
      paso("task_wait"),
      paso("shell_wait"),
      paso("computer_batch", { actions: [{ tool: "wait", args: { seconds: 2 } }] }),
      paso("bash", { command: "sleep 5" }),
      paso("mcp_call", { tool: "computer_wait_for", arguments: { timeout: 10 } }),
    ]) {
      expect(aviso(...Array.from({ length: 4 }, () => [paso(), espera]).flat())).toBeUndefined()
    }
    const diferida = paso("mcp_call", { tool: "computer_app_state" })
    expect(aviso(...Array.from({ length: 4 }, () => [paso(), diferida]).flat())).toBeDefined()
    const estado = paso("mcp_call", { tool: "computer_batch", arguments: { status: true } })
    expect(aviso(...Array.from({ length: 4 }, () => [ver(), estado]).flat())).toBeUndefined()
  })

  it.instance("el proveedor local recibe la nota solo mientras persiste el ciclo y la sesión no la guarda", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { session, prompt } = yield* sesionConPeticion("Busca el archivo")
      for (const pattern of ["a.txt", "a.txt", "a.txt", "b.txt"]) yield* llm.tool("glob", { pattern })
      yield* llm.text("Fin")
      yield* prompt.loop({ sessionID: session.id })
      const marca = "Se repiten las mismas acciones"
      const entradas = (yield* llm.inputs).filter((i) => ((i as { tools?: unknown[] }).tools ?? []).length)
      expect(entradas.map((i) => JSON.stringify(i.messages).includes(marca))).toEqual([
        false,
        false,
        false,
        true,
        false,
      ])
      const { msgs } = yield* todasLasPartes(session.id)
      expect(JSON.stringify(msgs)).not.toContain(marca)
    }),
  )

  const escribir = "Tus últimos"
  it.instance(
    "reescribir lo mismo y releerlo se avisa a la tercera y se corta a la octava, sin perder el archivo",
    () =>
      Effect.gen(function* () {
        const { llm } = yield* useServerConfig()
        const { session, prompt } = yield* sesionConPeticion("Añade tres líneas")
        const filePath = path.join((yield* TestInstance).directory, "auditoria.md")
        yield* Effect.promise(() => fs.writeFile(filePath, "Norte\nSur\n"))
        for (let n = 0; n < 12; n++) {
          yield* llm.tool("write", { filePath, content: "Norte\nSur\n" })
          yield* llm.tool("read", { filePath })
        }
        yield* prompt.loop({ sessionID: session.id })
        const entradas = (yield* llm.inputs).filter((i) => ((i as { tools?: unknown[] }).tools ?? []).length)
        const avisos = entradas.map((i) => JSON.stringify(i.messages).includes(escribir))
        // Pasos impares: escritura. El aviso sale en la petición que sigue a la tercera escritura sin efecto.
        expect(avisos.indexOf(true)).toBe(5)
        expect(entradas).toHaveLength(15)
        const { msgs } = yield* todasLasPartes(session.id)
        expect(JSON.stringify(msgs.at(-1)!.info)).toContain("La tarea se detuvo")
        expect(JSON.stringify(msgs)).not.toContain(escribir)
        expect(yield* Effect.promise(() => fs.readFile(filePath, "utf-8"))).toBe("Norte\nSur\n")
      }),
  )

  it.instance("un cambio real entre escrituras iguales reinicia la cuenta", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { session, prompt } = yield* sesionConPeticion("Alterna")
      const filePath = path.join((yield* TestInstance).directory, "nota.md")
      yield* Effect.promise(() => fs.writeFile(filePath, "0"))
      for (let n = 1; n <= 5; n++) {
        yield* llm.tool("write", { filePath, content: String(n) })
        yield* llm.tool("write", { filePath, content: String(n) })
        yield* llm.tool("write", { filePath, content: String(n) })
      }
      yield* llm.text("Fin")
      yield* prompt.loop({ sessionID: session.id })
      expect(JSON.stringify(yield* llm.inputs)).not.toContain(escribir)
      const { msgs } = yield* todasLasPartes(session.id)
      expect(JSON.stringify(msgs)).not.toContain("La tarea se detuvo")
      expect(yield* Effect.promise(() => fs.readFile(filePath, "utf-8"))).toBe("5")
    }),
  )
})
