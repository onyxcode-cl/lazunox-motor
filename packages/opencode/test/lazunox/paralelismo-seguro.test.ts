// Lazunox (Ola 7 — 7.3): paralelismo seguro. Candado de lectura/escritura por sesión (session/paralelismo.ts) y su cableado en
// session/tools.ts. Sin sleeps largos: la concurrencia se mide con contadores y citas (si las lecturas no corrieran a la
// vez, la cita de tres no se completaría y la prueba lo vería). `LAZUNOX_PARALELISMO_SEGURO=0` devuelve el comportamiento anterior.
import { describe, expect, test } from "bun:test"
import { Fiber } from "effect"
import { Candado, candadoDe, conCandado, esSoloLectura, mcpSoloLectura, activo } from "../../src/session/paralelismo"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Effect, Layer } from "effect"
import path from "path"
import fsSync from "fs"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { BackgroundJob } from "@/background/job"
import { Command } from "../../src/command"
import { Config } from "@/config/config"
import { LSP } from "@/lsp/lsp"
import { MCP } from "../../src/mcp"
import { Permission } from "../../src/permission"
import type { SessionID } from "../../src/session/schema"
import { Plugin } from "../../src/plugin"
import { Provider as ProviderSvc } from "@/provider/provider"
import { Env } from "../../src/env"
import { Git } from "../../src/git"
import { Image } from "../../src/image/image"
import { Question } from "../../src/question"
import { Todo } from "../../src/session/todo"
import { Session } from "@/session/session"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { ComprobacionCambio } from "../../src/session/comprobacion-cambio"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { SessionCompaction } from "../../src/session/compaction"
import { SessionSummary } from "../../src/session/summary"
import { Instruction } from "../../src/session/instruction"
import { SessionProcessor } from "../../src/session/processor"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionRevert } from "../../src/session/revert"
import { SessionRunState } from "../../src/session/run-state"
import { SessionStatus } from "../../src/session/status"
import { Skill } from "../../src/skill"
import { SystemPrompt } from "../../src/session/system"
import { Snapshot } from "../../src/snapshot"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Format } from "../../src/format"
import { TestInstance } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { TestLLMServer, raw } from "../lib/llm-server"
import { plazoDelCierre } from "../lib/plazo-cierre"
import { RuntimeFlags } from "@/effect/runtime-flags"


const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
  }),
)

const mcp = Layer.succeed(
  MCP.Service,
  MCP.Service.of({
    status: () => Effect.succeed({}),
    clients: () => Effect.succeed({}),
    instructions: () => Effect.succeed([]),
    tools: () => Effect.succeed({}),
    prompts: () => Effect.succeed({}),
    resources: () => Effect.succeed({}),
    resourceTemplates: () => Effect.succeed({}),
    add: () => Effect.succeed({ status: { status: "disabled" as const } }),
    connect: () => Effect.void,
    disconnect: () => Effect.void,
    getPrompt: () => Effect.succeed(undefined),
    readResource: () => Effect.succeed(undefined),
    startAuth: () => Effect.die("unexpected MCP auth"),
    authenticate: () => Effect.die("unexpected MCP auth"),
    finishAuth: () => Effect.die("unexpected MCP auth"),
    removeAuth: () => Effect.void,
    supportsOAuth: () => Effect.succeed(false),
    hasStoredTokens: () => Effect.succeed(false),
    getAuthStatus: () => Effect.succeed("not_authenticated" as const),
  }),
)

const lsp = Layer.succeed(
  LSP.Service,
  LSP.Service.of({
    init: () => Effect.void,
    status: () => Effect.succeed([]),
    hasClients: () => Effect.succeed(false),
    touchFile: () => Effect.void,
    diagnostics: () => Effect.succeed({}),
    hover: () => Effect.succeed(undefined),
    definition: () => Effect.succeed([]),
    references: () => Effect.succeed([]),
    implementation: () => Effect.succeed([]),
    documentSymbol: () => Effect.succeed([]),
    workspaceSymbol: () => Effect.succeed([]),
    prepareCallHierarchy: () => Effect.succeed([]),
    incomingCalls: () => Effect.succeed([]),
    outgoingCalls: () => Effect.succeed([]),
  }),
)

const flujoRoot = LayerNode.group([
  LayerNode.group([
    SessionPrompt.node,
    Session.node,
    SessionProjector.node,
    MessageV2.node,
    Snapshot.node,
    LLM.node,
    Env.node,
    AgentSvc.node,
    Command.node,
    Permission.node,
    Plugin.node,
    Config.node,
    ProviderSvc.node,
    LSP.node,
    MCP.node,
    FSUtil.node,
    BackgroundJob.node,
    SessionStatus.node,
    SessionRunState.node,
    Database.node,
    EventV2Bridge.node,
    Question.node,
    Todo.node,
    ToolRegistry.node,
    Skill.node,
    Git.node,
    Ripgrep.node,
    Format.node,
    Truncate.node,
    SessionProcessor.node,
    Image.node,
    SessionCompaction.node,
    SessionRevert.node,
    Instruction.node,
    SystemPrompt.node,
    CrossSpawnSpawner.node,
    RuntimeFlags.node,
  ]),
  LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] }),
])


const montar = () =>
  testEffect(
    LayerNode.compile(flujoRoot, [
      [SessionSummary.node, summary],
      [LSP.node, lsp],
      [MCP.node, mcp],
      [RuntimeFlags.node, RuntimeFlags.layer({ experimentalEventSystem: true, experimentalBackgroundSubagents: false })],
    ]),
  )
const it = montar()

const cfg = (url: string) => ({
  provider: {
    test: {
      name: "Test",
      id: "test",
      env: [],
      npm: "@ai-sdk/openai-compatible",
      models: {
        "test-model": {
          id: "test-model",
          name: "Test Model",
          attachment: false,
          reasoning: false,
          temperature: false,
          tool_call: true,
          release_date: "2025-01-01",
          limit: { context: 100000, output: 10000 },
          cost: { input: 0, output: 0 },
          options: {},
        },
      },
      options: { apiKey: "test-key", baseURL: url },
    },
  },
  model: "test/test-model",
})


// ---------------------------------------------------------------------------------------------------------------------
// Núcleo: el candado, sin motor.
// ---------------------------------------------------------------------------------------------------------------------
const tick = () => new Promise<void>((r) => setTimeout(r, 0))

describe("7.3 núcleo: Candado", () => {
  test("lectores comparten; el escritor espera a los lectores y bloquea a los siguientes (FIFO)", async () => {
    const c = new Candado()
    const l1 = await c.adquirir("lectura")
    const l2 = await c.adquirir("lectura")
    expect(c.estado.lectores).toBe(2)
    const orden: string[] = []
    const pe = c.adquirir("escritura").then((lib) => (orden.push("E"), lib))
    const pl3 = c.adquirir("lectura").then((lib) => (orden.push("L3"), lib))
    await tick()
    expect(orden).toEqual([]) // la escritura espera a los dos lectores; L3 va detrás de ella
    l1()
    await tick()
    expect(orden).toEqual([])
    l2()
    const le = await pe
    expect(orden).toEqual(["E"])
    expect(c.estado.escritor).toBe(true)
    le()
    const l3 = await pl3
    expect(orden).toEqual(["E", "L3"])
    l3()
    expect(c.estado).toEqual({ lectores: 0, escritor: false, esperando: 0 })
  })

  test("liberar dos veces no corrompe el contador; abortar en la cola no deja huérfanos", async () => {
    const c = new Candado()
    const e = await c.adquirir("escritura")
    const ctl = new AbortController()
    const espera = c.adquirir("lectura", ctl.signal)
    const rechazo = espera.then(
      () => "entró",
      () => "abortada",
    )
    ctl.abort()
    expect(await rechazo).toBe("abortada")
    expect(c.estado.esperando).toBe(0)
    e()
    e()
    expect(c.estado).toEqual({ lectores: 0, escritor: false, esperando: 0 })
    const l = await c.adquirir("lectura") // sigue usable
    l()
  })

  test("marcas: lista cerrada y readOnlyHint estricto", () => {
    for (const id of ["read", "glob", "grep", "skill", "task_list", "tool_search", "webfetch"]) expect(esSoloLectura(id)).toBe(true)
    for (const id of ["bash", "edit", "write", "apply_patch", "todowrite", "websearch", "mcp_call", "lsp"])
      expect(esSoloLectura(id)).toBe(false)
    expect(mcpSoloLectura({ annotations: { readOnlyHint: true } })).toBe(true)
    expect(mcpSoloLectura({ annotations: { readOnlyHint: "true" } })).toBe(false)
    expect(mcpSoloLectura({ annotations: {} })).toBe(false)
    expect(mcpSoloLectura({})).toBe(false)
    expect(mcpSoloLectura(undefined)).toBe(false)
  })

  test("conCandado: dos escrituras de la misma sesión no se solapan; de sesiones distintas sí; un fallo no cancela a las demás", async () => {
    let activas = 0
    let max = 0
    const trabajo = (falla = false) => async () => {
      activas++
      max = Math.max(max, activas)
      await tick()
      await tick()
      activas--
      if (falla) throw new Error("boom")
      return "ok"
    }
    const r = await Promise.allSettled([
      conCandado("s1", false, undefined, trabajo(true)),
      conCandado("s1", false, undefined, trabajo()),
      conCandado("s1", false, undefined, trabajo()),
    ])
    expect(max).toBe(1)
    expect(r.map((x) => x.status)).toEqual(["rejected", "fulfilled", "fulfilled"])
    max = 0
    await Promise.all([conCandado("a", false, undefined, trabajo()), conCandado("b", false, undefined, trabajo())])
    expect(max).toBe(2)
  })

  test("interruptor LAZUNOX_PARALELISMO_SEGURO=0 apaga el candado", async () => {
    const antes = process.env.LAZUNOX_PARALELISMO_SEGURO
    try {
      process.env.LAZUNOX_PARALELISMO_SEGURO = "0"
      expect(activo()).toBe(false)
      let activas = 0
      let max = 0
      const t = async () => {
        activas++
        max = Math.max(max, activas)
        await tick()
        await tick()
        activas--
      }
      await Promise.all([conCandado("x", false, undefined, t), conCandado("x", false, undefined, t)])
      expect(max).toBe(2)
    } finally {
      if (antes === undefined) delete process.env.LAZUNOX_PARALELISMO_SEGURO
      else process.env.LAZUNOX_PARALELISMO_SEGURO = antes
    }
    expect(activo()).toBe(true)
  })
})

// Una respuesta del modelo con VARIAS llamadas a herramientas en el mismo paso (índices 0..n-1, como las manda un proveedor real).
const variasLlamadas = (llamadas: { name: string; input: unknown }[], hang = false) => {
  const linea = (delta: Record<string, unknown>, finish?: string) => ({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    choices: [{ delta, ...(finish ? { finish_reason: finish } : {}) }],
  })
  return raw({
    head: [linea({ role: "assistant" })],
    tail: [
      ...llamadas.flatMap((c, index) => [
        linea({ tool_calls: [{ index, id: `call_${index}`, type: "function", function: { name: c.name, arguments: "" } }] }),
        linea({ tool_calls: [{ index, function: { arguments: JSON.stringify(c.input) } }] }),
      ]),
      ...(hang ? [] : [linea({}, "tool_calls")]),
    ],
    hang,
  })
}

// ---------------------------------------------------------------------------------------------------------------------
// Con el motor: herramientas del proyecto que sustituyen a las nativas (mismo id) y anotan su paso en `globalThis.__lzxPS`.
// Cada prueba tiene su registro: un cuerpo que termina tarde anota en el suyo y no en el de la siguiente.
// ---------------------------------------------------------------------------------------------------------------------
type Marca = { id: string; call: string; ev: "ini" | "fin" | "tope"; n: number }
type Puerta = { espera: Promise<void>; abrir: () => void }
type Registro = { activas: number; max: number; ev: Marca[]; citaFallida: boolean; puertas: Map<string, Puerta> }
const registros: Map<string, Registro> = ((globalThis as any).__lzxPS = new Map())
let registroActual = ""
const reg = () => registros.get(registroActual)!
const puertaDe = (registro: Registro, call: string) => {
  const existente = registro.puertas.get(call)
  if (existente) return existente
  const { promise, resolve } = Promise.withResolvers<void>()
  const puerta = { espera: promise, abrir: resolve }
  registro.puertas.set(call, puerta)
  return puerta
}
;(globalThis as any).__lzxPSPuerta = (id: string, call: string) => puertaDe(registros.get(id)!, call).espera

// `cuerpo` es JS dentro de `execute(_a, ctx)`. Ayudantes: entrar(), salir(), cita(n) (espera a n activas, máx. 4 s) y
// puerta(ctx) (espera a que la prueba suelte esa llamada).
const herramienta = (id: string, cuerpo: string, registro: string) => `
const g = () => globalThis.__lzxPS.get("${registro}")
const puerta = (ctx) => globalThis.__lzxPSPuerta("${registro}", ctx.callID)
const marca = (ev) => g().ev.push({ id: "${id}", call: ctx_call, ev, n: g().activas })
let ctx_call = ""
const entrar = () => { g().activas++; g().max = Math.max(g().max, g().activas); marca("ini") }
const salir = () => { g().activas--; marca("fin") }
const pausa = () => new Promise((r) => setTimeout(r, 25))
const cita = async (n) => {
  const t0 = Date.now()
  while (g().activas < n) {
    if (Date.now() - t0 > 4000) { g().citaFallida = true; return }
    await new Promise((r) => setTimeout(r, 5))
  }
}
export default {
  description: "t ${id}",
  args: {},
  async execute(_a, ctx) {
    ctx_call = ctx.callID
    ${cuerpo}
  },
}
`

const arrancarPS = Effect.fn("paralelismo.arrancar")(function* (
  herramientas: Record<string, string>,
  permission: { permission: string; pattern: string; action: "allow" | "ask" | "deny" }[] = [{ permission: "*", pattern: "*", action: "allow" }],
) {
  const { directory: dir } = yield* TestInstance
  const llm = yield* TestLLMServer
  const fsu = yield* FSUtil.Service
  yield* fsu.writeWithDirs(path.join(dir, "opencode.json"), JSON.stringify(cfg(llm.url)))
  const clave = crypto.randomUUID()
  const registro: Registro = { activas: 0, max: 0, ev: [], citaFallida: false, puertas: new Map() }
  registros.set(clave, registro)
  registroActual = clave
  for (const [id, cuerpo] of Object.entries(herramientas))
    yield* fsu.writeWithDirs(path.join(dir, ".opencode", "tool", `${id}.ts`), herramienta(id, cuerpo, clave))
  // Pase o falle la prueba, ningún cuerpo sigue vivo al terminar.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      for (const puerta of registro.puertas.values()) puerta.abrir()
      yield* pollWithTimeout(
        Effect.sync(() => (registro.activas === 0 ? true : undefined)),
        "quedó una herramienta en marcha al terminar la prueba",
        "10 seconds",
      )
      registros.delete(clave)
    }).pipe(Effect.orDie),
  )
  const sessions = yield* Session.Service
  const chat = yield* sessions.create({ title: "paralelismo", permission })
  return { dir, llm, chat, sessions, prompt: yield* SessionPrompt.Service }
})

const partesTool = (id: SessionID) =>
  MessageV2.filterCompactedEffect(id).pipe(
    Effect.map((ms) => ms.flatMap((m) => m.parts).filter((p): p is SessionV1.ToolPart => p.type === "tool")),
  )

/** Lo que hay en disco. `partesTool` da la vista para el modelo, que recorta lo de un pedido detenido. */
const partesGuardadas = (id: SessionID) =>
  MessageV2.page({ sessionID: id, limit: 50 }).pipe(
    Effect.map((p) => p.items.flatMap((m) => m.parts).filter((x): x is SessionV1.ToolPart => x.type === "tool")),
  )

const observarCierres = Effect.gen(function* () {
  const eventos = yield* EventV2Bridge.Service
  const cierres: { sessionID: string; requestID: string; reply: string }[] = []
  const quitar = yield* eventos.listen((event) => {
    if (event.type === Permission.Event.Replied.type) cierres.push(event.data as (typeof cierres)[number])
    return Effect.void
  })
  yield* Effect.addFinalizer(() => quitar)
  return cierres
})

/** Rechazos que nadie recogió mientras dura la prueba. */
const rechazosSueltos = Effect.acquireRelease(
  Effect.sync(() => {
    const vistos: unknown[] = []
    const anotar = (motivo: unknown) => void vistos.push(motivo)
    process.on("unhandledRejection", anotar)
    return { vistos, anotar }
  }),
  ({ anotar }) => Effect.sync(() => process.off("unhandledRejection", anotar)),
).pipe(Effect.map(({ vistos }) => vistos))

const hasta = (cumple: () => boolean, mensaje: string) =>
  pollWithTimeout(
    Effect.sync(() => (cumple() ? true : undefined)),
    mensaje,
    "10 seconds",
  )

const hastaPartes = (id: SessionID, cumple: (partes: SessionV1.ToolPart[]) => boolean, mensaje: string) =>
  pollWithTimeout(partesTool(id).pipe(Effect.map((ps) => (cumple(ps) ? ps : undefined))), mensaje, "10 seconds")

const enMarcha = (n: number) => (ps: SessionV1.ToolPart[]) =>
  ps.length === n && ps.every((p) => p.state.status === "running")

const pedir = (prompt: SessionPrompt.Interface, sessionID: SessionID, text: string) =>
  prompt.prompt({ sessionID, agent: "build", parts: [{ type: "text", text }] })

describe("7.3 con el motor", () => {
  for (const caso of ["normal", "invertido", "reescrito", "restaurado", "antes", "error"] as const) {
    // El seguimiento de contenido solo se activa si el sistema permite abrir sin seguir enlaces.
    if ((caso === "reescrito" || caso === "error") && (!fsSync.constants.O_NOFOLLOW || !fsSync.constants.O_NONBLOCK))
      continue
    const invertir = caso === "invertido"
    it.instance(
      `fecha la ejecución dentro del turno exclusivo en orden ${caso}`,
      () =>
        Effect.gen(function* () {
          const { directory } = yield* TestInstance
          const destino = JSON.stringify(path.join(directory, "reparto.mjs"))
          const { dir, llm, chat, sessions, prompt } = yield* arrancarPS(
            caso === "error"
              ? {
                  interrumpida: `await Bun.write(${destino}, "export function reparto(t,c) { return t }");throw new Error("falló después de escribir")`,
                }
              : {},
          )
          const filePath = path.join(dir, "reparto.mjs")
          const fs = yield* FSUtil.Service
          yield* fs.writeWithDirs(filePath, "export function reparto(t, c) { return Math.floor((t + c - 1) / c) }\n")
          const cambio = {
            name: "write",
            input: { filePath, content: "export function reparto(t, c) {\n  return Math.ceil(t / c)\n}\n" },
          }
          const comparar = [
            "import { reparto } from './reparto.mjs'",
            "import assert from 'node:assert'",
            "for (let t = 0; t <= 60; t++) for (let c = 1; c <= 20; c++) { let e = 0; for (let i = 0; i < t; i += c) e++; assert.equal(reparto(t, c), e) }",
          ].join("; ")
          const prueba = {
            name: "bash",
            input: {
              command: JSON.stringify(process.execPath) + " -e " + JSON.stringify(comparar),
              description: "Comprueba",
            },
          }
          const script =
            "import fs from 'node:fs';const f='reparto.mjs';const texto=fs.readFileSync(f,'utf8');fs.writeFileSync(f, texto.replace('ceil','floor'))"
          const restaurar = ";fs.writeFileSync(f,texto)"
          yield* fs.writeWithDirs(
            path.join(dir, "proceso.mjs"),
            script + (caso === "restaurado" ? restaurar : caso === "antes" ? ";fs.writeFileSync(f,texto+'\\n')" : ""),
          )
          const otra =
            caso === "error"
              ? { name: "interrumpida", input: {} }
              : {
                  name: "bash",
                  input: { command: JSON.stringify(process.execPath) + " proceso.mjs", description: "Actualiza" },
                }
          const lote = invertir
            ? [prueba, cambio]
            : caso === "normal"
              ? [cambio, prueba]
              : caso === "antes"
                ? [cambio, otra, prueba]
                : [cambio, prueba, otra]
          yield* llm.push(variasLlamadas(lote))
          yield* llm.text("Listo.")
          yield* llm.text("Terminado.")
          const candado = candadoDe(chat.id)
          const liberar = yield* Effect.promise(() => candado.adquirir("escritura"))
          const fiber = yield* prompt
            .prompt({
              sessionID: chat.id,
              agent: "build",
              parts: [{ type: "text", text: "Actualiza el cálculo y compruébalo." }],
            })
            .pipe(Effect.forkChild)
          yield* pollWithTimeout(
            partesTool(chat.id).pipe(
              Effect.map((ps) =>
                candado.estado.esperando === lote.length &&
                ps.length === lote.length &&
                ps.every((p) => p.state.status === "running")
                  ? true
                  : undefined,
              ),
            ),
            "las herramientas no llegaron a la espera",
            "10 seconds",
          ).pipe(Effect.ensuring(Effect.sync(liberar)))
          yield* Fiber.join(fiber)
          const partes = yield* partesTool(chat.id)
          expect(partes.map((p) => p.state.status)).toEqual(
            lote.map((o) => (o.name === "interrumpida" ? "error" : "completed")),
          )
          for (const p of partes)
            if (p.tool === "bash" && p.state.status === "completed") expect(p.state.metadata.exit).toBe(0)
          const [primera, segunda] = partes.map((p) => p.state)
          if (primera?.status !== "completed" || segunda?.status !== "completed") throw new Error("faltan resultados")
          expect((invertir ? primera : segunda).metadata.exit).toBe(0)
          const historia = yield* sessions.messages({ sessionID: chat.id })
          const resultado = ComprobacionCambio.resumir(historia)
          const anterior = invertir || caso === "reescrito" || caso === "error"
          expect(resultado.estado).toBe(anterior ? "anterior" : "suficiente")
          expect(segunda.time.start).toBeGreaterThanOrEqual(primera.time.end)
          if (!anterior) {
            expect(
              partes.every((p) => p.state.status === "completed" && !p.state.metadata[ComprobacionCambio.NOTA]),
            ).toBe(true)
            expect(yield* llm.calls).toBe(2)
          }
        }),
      60_000,
    )
  }

  it.instance(
    "dos edit al mismo paso NO se solapan (la segunda empieza cuando la primera terminó)",
    () =>
      Effect.gen(function* () {
        const { llm, chat, prompt } = yield* arrancarPS({ edit: `entrar(); await pausa(); salir(); return "ok"` })
        yield* llm.push(variasLlamadas([{ name: "edit", input: {} }, { name: "edit", input: {} }]))
        yield* llm.text("listo")
        yield* prompt.prompt({ sessionID: chat.id, agent: "build", parts: [{ type: "text", text: "edita dos veces" }] })
        const r = reg()
        expect(r.max).toBe(1)
        expect(r.ev.map((e) => e.ev)).toEqual(["ini", "fin", "ini", "fin"])
        const hs = yield* partesTool(chat.id)
        expect(hs.every((h) => h.state.status === "completed")).toBe(true)
      }),
    60_000,
  )

  it.instance(
    "tres lecturas del mismo paso corren a la vez (cita de tres, sin relojes)",
    () =>
      Effect.gen(function* () {
        const { llm, chat, prompt } = yield* arrancarPS({
          read: `entrar(); await cita(3); await pausa(); salir(); return "ok"`,
          grep: `entrar(); await cita(3); await pausa(); salir(); return "ok"`,
          glob: `entrar(); await cita(3); await pausa(); salir(); return "ok"`,
        })
        yield* llm.push(variasLlamadas([{ name: "read", input: {} }, { name: "grep", input: {} }, { name: "glob", input: {} }]))
        yield* llm.text("listo")
        yield* prompt.prompt({ sessionID: chat.id, agent: "build", parts: [{ type: "text", text: "lee" }] })
        const r = reg()
        expect(r.citaFallida).toBe(false)
        expect(r.max).toBe(3)
        const hs = yield* partesTool(chat.id)
        expect(hs.map((h) => h.tool)).toEqual(["read", "grep", "glob"])
        expect(hs.every((h) => h.state.status === "completed")).toBe(true)
      }),
    60_000,
  )

  it.instance(
    "tres páginas web a la vez; una escritura anterior termina antes y otra posterior espera a todas",
    () =>
      Effect.gen(function* () {
        const { llm, chat, prompt } = yield* arrancarPS({
          webfetch: `entrar(); await cita(3); await pausa(); salir(); return "ok"`,
          edit: `entrar(); await pausa(); salir(); return "ok"`,
        })
        yield* llm.push(
          variasLlamadas(["edit", "webfetch", "webfetch", "webfetch", "edit"].map((name, n) => ({ name, input: { n } }))),
        )
        yield* llm.text("listo")
        yield* prompt.prompt({ sessionID: chat.id, agent: "build", parts: [{ type: "text", text: "mira" }] })
        const r = reg()
        expect(r.citaFallida).toBe(false)
        expect(r.max).toBe(3)
        const orden = r.ev.map((e) => `${e.id}:${e.ev}`)
        expect(orden.slice(0, 2)).toEqual(["edit:ini", "edit:fin"])
        expect(orden.slice(-2)).toEqual(["edit:ini", "edit:fin"])
        const hs = yield* partesTool(chat.id)
        expect(hs.every((h) => h.state.status === "completed")).toBe(true)
      }),
    60_000,
  )

  it.instance(
    "read, edit, read: la escritura espera a la primera lectura y la segunda lectura espera a la escritura; orden de resultados = pedido",
    () =>
      Effect.gen(function* () {
        const { llm, chat, prompt } = yield* arrancarPS({
          read: `entrar(); await pausa(); salir(); return "ok"`,
          edit: `entrar(); await pausa(); salir(); return "ok"`,
        })
        yield* llm.push(variasLlamadas([{ name: "read", input: {} }, { name: "edit", input: {} }, { name: "read", input: {} }]))
        yield* llm.text("listo")
        yield* prompt.prompt({ sessionID: chat.id, agent: "build", parts: [{ type: "text", text: "lee, edita, lee" }] })
        const r = reg()
        expect(r.max).toBe(1)
        expect(r.ev.map((e) => `${e.id}:${e.ev}`)).toEqual([
          "read:ini",
          "read:fin",
          "edit:ini",
          "edit:fin",
          "read:ini",
          "read:fin",
        ])
        const hs = yield* partesTool(chat.id)
        expect(hs.map((h) => h.tool)).toEqual(["read", "edit", "read"])
      }),
    60_000,
  )

  it.instance(
    "un fallo en una escritura no cancela a las demás ni deja el candado tomado",
    () =>
      Effect.gen(function* () {
        const { llm, chat, prompt } = yield* arrancarPS({
          edit: `entrar(); await pausa(); salir(); throw new Error("fallo a propósito")`,
          read: `entrar(); await pausa(); salir(); return "ok"`,
        })
        yield* llm.push(variasLlamadas([{ name: "edit", input: {} }, { name: "edit", input: {} }, { name: "read", input: {} }]))
        yield* llm.text("listo")
        yield* prompt.prompt({ sessionID: chat.id, agent: "build", parts: [{ type: "text", text: "x" }] })
        const hs = yield* partesTool(chat.id)
        expect(hs.map((h) => h.state.status)).toEqual(["error", "error", "completed"])
        expect(reg().ev.filter((e) => e.ev === "fin")).toHaveLength(3) // las tres llegaron a correr
        expect(reg().max).toBe(1)
      }),
    60_000,
  )

  it.instance(
    "un permiso pendiente en una lectura NO bloquea a las otras lecturas lanzadas; al responder, termina",
    () =>
      Effect.gen(function* () {
        const { llm, chat, prompt } = yield* arrancarPS(
          {
            read: `entrar(); if (ctx.callID === "call_0") { await ctx.ask({ permission: "read", patterns: ["pendiente"], always: [], metadata: {} }) } await pausa(); salir(); return "ok"`,
          },
          [
            { permission: "*", pattern: "*", action: "allow" },
            { permission: "read", pattern: "pendiente", action: "ask" },
          ],
        )
        yield* llm.push(variasLlamadas([{ name: "read", input: { n: 1 } }, { name: "read", input: { n: 2 } }, { name: "read", input: { n: 3 } }])) // entradas distintas: tres iguales disparan doom_loop
        yield* llm.text("listo")
        const permission = yield* Permission.Service
        const fiber = yield* prompt
          .prompt({ sessionID: chat.id, agent: "build", parts: [{ type: "text", text: "lee tres" }] })
          .pipe(Effect.forkChild)
        const pendiente = yield* pollWithTimeout(
          permission.list().pipe(Effect.map((l) => l.find((x) => x.sessionID === chat.id))),
          "nunca se pidió el permiso",
          "10 seconds",
        ).pipe(
          // Falló una vez en la suite completa sin decir dónde se detuvo. Si se repite, queda escrito.
          Effect.tapError(() =>
            Effect.gen(function* () {
              const herramientas = (yield* partesTool(chat.id)).map((h) => `${h.tool}:${h.state.status}`)
              console.error("sin permiso tras 10 s", { peticiones: yield* llm.calls, herramientas, eventos: reg()?.ev, turno: fiber.pollUnsafe() })
            }).pipe(Effect.ignore),
          ),
        )
        // Las otras dos lecturas terminan mientras la primera sigue esperando a la persona.
        yield* pollWithTimeout(
          Effect.sync(() => (reg().ev.filter((e) => e.ev === "fin").length >= 2 ? true : undefined)),
          "las lecturas libres quedaron bloqueadas por el permiso pendiente",
          "10 seconds",
        )
        expect(reg().ev.filter((e) => e.ev === "fin")).toHaveLength(2)
        yield* permission.reply({ requestID: pendiente.id, reply: "once" })
        yield* Fiber.join(fiber)
        const hs = yield* partesTool(chat.id)
        expect(hs.map((h) => h.state.status)).toEqual(["completed", "completed", "completed"])
      }),
    60_000,
  )

  it.instance(
    "Detener impide aprobar tarde una escritura, suelta el candado y respeta el permiso de otra sesión",
    () =>
      Effect.gen(function* () {
        const reglas = [
          { permission: "*", pattern: "*", action: "allow" as const },
          { permission: "edit", pattern: "*", action: "ask" as const },
        ]
        const { dir, llm, chat, sessions, prompt } = yield* arrancarPS({}, reglas)
        const otro = yield* sessions.create({ title: "sigue", permission: reglas })
        const permisos = yield* Permission.Service
        const cierres = yield* observarCierres
        const fs = yield* FSUtil.Service
        const archivo = path.join(dir, "detenido.txt")
        const independiente = path.join(dir, "independiente.txt")
        yield* fs.writeWithDirs(archivo, "original")
        const escribir = (filePath: string) => ({ name: "write", input: { filePath, content: "escrito" } })
        const iniciar = (sessionID: SessionID) =>
          prompt.prompt({ sessionID, agent: "build", parts: [{ type: "text", text: "escribe" }] })
            .pipe(Effect.exit, Effect.forkScoped)
        const permiso = (sessionID: SessionID) =>
          pollWithTimeout(
            permisos.list().pipe(Effect.map((ps) => ps.find((p) => p.sessionID === sessionID))),
            "la escritura no llegó a pedir permiso",
            "10 seconds",
          )
        yield* llm.push(variasLlamadas([escribir(archivo)], true))
        const turno = yield* iniciar(chat.id)
        const detenido = yield* permiso(chat.id)
        const candado = candadoDe(chat.id)
        expect(candado.estado.escritor).toBe(true)
        yield* llm.push(variasLlamadas([escribir(independiente)]))
        yield* llm.text("listo")
        const paralelo = yield* iniciar(otro.id)
        const vigente = yield* permiso(otro.id)
        yield* prompt.cancel(chat.id)
        yield* Fiber.join(turno).pipe(Effect.timeout("5 seconds"))
        const pendientes = (yield* permisos.list()).map((p) => p.id)
        const alDetener = candado.estado
        const tardia = yield* permisos.reply({ requestID: detenido.id, reply: "once" }).pipe(Effect.exit)
        yield* permisos.reply({ requestID: vigente.id, reply: "once" })
        yield* Fiber.join(paralelo).pipe(Effect.timeout("5 seconds"))
        const texto = yield* Effect.promise(() => Bun.file(archivo).text())
        expect({ pendientes, alDetener, tardia: tardia._tag, texto }).toEqual({
          pendientes: [vigente.id],
          alDetener: { lectores: 0, escritor: false, esperando: 0 },
          tardia: "Failure",
          texto: "original",
        })
        expect(cierres).toEqual([
          { sessionID: chat.id, requestID: detenido.id, reply: "reject" },
          { sessionID: otro.id, requestID: vigente.id, reply: "once" },
        ])
        expect(yield* Effect.promise(() => Bun.file(independiente).text())).toBe("escrito")
        expect((yield* partesTool(chat.id)).map((p) => p.state.status)).toEqual(["error"])

        yield* llm.tool("read", { filePath: archivo })
        yield* llm.text("leído")
        yield* prompt.prompt({ sessionID: chat.id, agent: "build", parts: [{ type: "text", text: "lee el archivo" }] })
          .pipe(Effect.timeout("5 seconds"))
        expect((yield* partesTool(chat.id)).map((p) => p.state.status)).toEqual(["error", "completed"])
      }),
    30_000,
  )

  it.instance(
    "Detener con el proveedor abierto cancela las lecturas y la escritura en cola sin dejar permisos pendientes",
    () =>
      Effect.gen(function* () {
        const { dir, llm, chat, sessions, prompt } = yield* arrancarPS({}, [
          { permission: "*", pattern: "*", action: "allow" },
          { permission: "read", pattern: "*", action: "ask" },
          { permission: "glob", pattern: "*", action: "ask" },
          { permission: "grep", pattern: "*", action: "ask" },
        ])
        const permisos = yield* Permission.Service
        const cierres = yield* observarCierres
        const fs = yield* FSUtil.Service
        const filePath = path.join(dir, "datos.txt")
        yield* fs.writeWithDirs(filePath, "contenido original")
        yield* llm.push(
          variasLlamadas(
            [
              { name: "read", input: { filePath } },
              { name: "glob", input: { pattern: "*.txt" } },
              { name: "grep", input: { pattern: "original" } },
              { name: "write", input: { filePath, content: "no se debe escribir" } },
            ],
            true,
          ),
        )
        const turno = yield* prompt
          .prompt({ sessionID: chat.id, agent: "build", parts: [{ type: "text", text: "lee y escribe" }] })
          .pipe(Effect.exit, Effect.forkScoped)
        const candado = candadoDe(chat.id)
        yield* pollWithTimeout(
          permisos.list().pipe(Effect.map((ps) => (ps.length === 3 && candado.estado.esperando === 1 ? true : undefined))),
          "las tres lecturas no llegaron a pedir permiso o la escritura no quedó en cola",
          "10 seconds",
        )
        const solicitados = (yield* permisos.list()).map((p) => p.id)
        yield* prompt.cancel(chat.id)
        yield* Fiber.join(turno).pipe(Effect.timeout("5 seconds"))
        expect(yield* permisos.list()).toEqual([])
        expect(cierres.map((c) => c.requestID).sort()).toEqual(solicitados.sort())
        expect(cierres.every((c) => c.reply === "reject" && c.sessionID === chat.id)).toBe(true)
        expect(candado.estado).toEqual({ lectores: 0, escritor: false, esperando: 0 })
        const partes = yield* partesTool(chat.id)
        expect(partes.map((p) => p.state.status)).toEqual(["error", "error", "error", "error"])
        expect(yield* Effect.promise(() => Bun.file(filePath).text())).toBe("contenido original")

        const otro = yield* sessions.create({
          title: "independiente",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })
        yield* llm.tool("read", { filePath })
        yield* llm.text("listo")
        yield* prompt.prompt({ sessionID: otro.id, agent: "build", parts: [{ type: "text", text: "lee" }] })
        expect((yield* partesTool(otro.id)).map((p) => p.state.status)).toEqual(["completed"])
      }),
    30_000,
  )

  // Un cuerpo de proyecto, aunque se llame read, conserva su propia lógica de cancelación.
  const hastaLaSenal = `
    entrar()
    if (!ctx.abort.aborted) await new Promise((r) => ctx.abort.addEventListener("abort", r, { once: true }))
    await puerta(ctx)
    salir()
    return "lectura terminada"
  `

  it.instance(
    "Detener mientras el proveedor sigue abierto admite herramientas de proyecto que terminan después de la señal",
    () =>
      Effect.gen(function* () {
        const sueltos = yield* rechazosSueltos
        const plazo = yield* plazoDelCierre
        const { llm, chat, prompt } = yield* arrancarPS({ read: hastaLaSenal })
        yield* llm.push(variasLlamadas(Array.from({ length: 4 }, (_, n) => ({ name: "read", input: { n } })), true))
        const turno = yield* pedir(prompt, chat.id, "lee").pipe(plazo.con, Effect.exit, Effect.forkScoped)
        yield* hastaPartes(chat.id, enMarcha(4), "las cuatro lecturas no llegaron a ejecutarse")
        yield* hasta(() => reg().activas === 4, "la herramienta no empezó")
        const candado = candadoDe(chat.id)
        const parada = yield* prompt.cancel(chat.id).pipe(Effect.forkScoped)
        yield* hasta(() => plazo.abiertos() === 4, "el cierre no esperó a las cuatro herramientas")
        // La primera entrega tardía puede cerrar el canal del SDK. Las posteriores reproducen el rechazo sin manejar.
        for (let n = 0; n < 4; n++) {
          puertaDe(reg(), `call_${n}`).abrir()
          yield* hastaPartes(chat.id, (ps) => ps[n]!.state.status === "completed", `no se guardó la lectura ${n}`)
        }
        yield* Fiber.join(parada).pipe(Effect.timeout("5 seconds"))
        yield* Fiber.join(turno).pipe(Effect.timeout("5 seconds"))
        expect(reg().activas).toBe(0)
        const partes = yield* partesTool(chat.id)
        expect(partes.map((p) => p.state.status)).toEqual(["completed", "completed", "completed", "completed"])
        expect(candado.estado).toEqual({ lectores: 0, escritor: false, esperando: 0 })
        expect(sueltos).toEqual([])
      }),
    30_000,
  )

  it.instance(
    "Detener cierra el turno sin esperar a una herramienta que no suelta, y su final tardío no cambia lo guardado",
    () =>
      Effect.gen(function* () {
        const sueltos = yield* rechazosSueltos
        const plazo = yield* plazoDelCierre
        const { llm, chat, prompt } = yield* arrancarPS({
          read: hastaLaSenal,
          glob: `entrar(); salir(); return "siguiente"`,
        })
        yield* llm.push(variasLlamadas(Array.from({ length: 4 }, (_, n) => ({ name: "read", input: { n } })), true))
        const turno = yield* pedir(prompt, chat.id, "lee").pipe(plazo.con, Effect.exit, Effect.forkScoped)
        yield* hastaPartes(chat.id, enMarcha(4), "las cuatro lecturas no llegaron a ejecutarse")
        yield* hasta(() => reg().activas === 4, "la herramienta no empezó")
        const candado = candadoDe(chat.id)
        const parada = yield* prompt.cancel(chat.id).pipe(Effect.forkScoped)
        yield* hasta(() => plazo.abiertos() === 4, "el cierre no esperó a las cuatro herramientas")
        puertaDe(reg(), "call_0").abrir()
        yield* hastaPartes(chat.id, (ps) => ps[0]!.state.status === "completed", "no se guardó la primera lectura")
        plazo.vencer()
        yield* Fiber.join(parada).pipe(Effect.timeout("5 seconds"))
        yield* Fiber.join(turno).pipe(Effect.timeout("5 seconds"))
        // Tres cuerpos siguen vivos y conservan su sitio en el candado: el motor no finge que terminaron.
        expect(reg().activas).toBe(3)
        expect(candado.estado).toEqual({ lectores: 3, escritor: false, esperando: 0 })
        const alCerrar = yield* partesGuardadas(chat.id)
        expect(alCerrar.map((p) => p.state.status)).toEqual(["completed", "error", "error", "error"])
        for (const { state } of alCerrar.slice(1))
          expect(state).toMatchObject({ error: "Tool execution aborted", metadata: { interrupted: true } })

        // Una lectura del turno siguiente no espera a las que quedaron.
        yield* llm.tool("glob", { pattern: "*" })
        yield* llm.text("listo")
        yield* pedir(prompt, chat.id, "sigue").pipe(Effect.timeout("10 seconds"))
        expect(reg().activas).toBe(3)

        for (const n of [1, 2, 3]) puertaDe(reg(), `call_${n}`).abrir()
        // El candado se suelta después de intentar guardar cada resultado tardío.
        yield* hasta(() => candado.estado.lectores === 0, "las lecturas tardías no soltaron el candado")
        expect(reg().activas).toBe(0)
        const final = yield* partesGuardadas(chat.id)
        expect(final.slice(0, 4)).toEqual(alCerrar)
        expect(final.slice(4).map((p) => [p.tool, p.state.status])).toEqual([["glob", "completed"]])
        expect(sueltos).toEqual([])
      }),
    30_000,
  )

  it.instance(
    "Detener descarta lo que estaba en cola tras una escritura que no suelta, y el turno siguiente espera a que acabe",
    () =>
      Effect.gen(function* () {
        const sueltos = yield* rechazosSueltos
        const plazo = yield* plazoDelCierre
        const { llm, chat, prompt } = yield* arrancarPS({
          edit: `entrar(); await puerta(ctx); salir(); return "escrito"`,
          read: `entrar(); salir(); return "leído"`,
          glob: `entrar(); salir(); return "siguiente"`,
        })
        yield* llm.push(
          variasLlamadas(
            [
              { name: "edit", input: { n: 0 } },
              { name: "edit", input: { n: 1 } },
              { name: "read", input: { n: 2 } },
            ],
            true,
          ),
        )
        const turno = yield* pedir(prompt, chat.id, "edita").pipe(plazo.con, Effect.exit, Effect.forkScoped)
        yield* hastaPartes(chat.id, enMarcha(3), "las tres llamadas no llegaron a ejecutarse")
        const candado = candadoDe(chat.id)
        yield* hasta(() => reg().activas === 1 && candado.estado.esperando === 2, "no quedaron dos llamadas en cola")
        const parada = yield* prompt.cancel(chat.id).pipe(Effect.forkScoped)
        yield* hasta(() => plazo.abiertos() > 0, "el cierre no esperó a la escritura")
        expect(candado.estado).toEqual({ lectores: 0, escritor: true, esperando: 0 })
        plazo.vencer()
        yield* Fiber.join(parada).pipe(Effect.timeout("5 seconds"))
        yield* Fiber.join(turno).pipe(Effect.timeout("5 seconds"))
        const alCerrar = yield* partesGuardadas(chat.id)
        expect(alCerrar.map((p) => p.state.status)).toEqual(["error", "error", "error"])

        // La escritura detenida todavía puede tocar archivos: nada del turno siguiente se le adelanta.
        yield* llm.tool("glob", { pattern: "*" })
        yield* llm.text("listo")
        const siguiente = yield* pedir(prompt, chat.id, "sigue").pipe(Effect.forkScoped)
        yield* hasta(() => candado.estado.esperando === 1, "el turno siguiente no esperó a la escritura")
        expect(reg().ev.map((e) => `${e.id}:${e.ev}`)).toEqual(["edit:ini"])
        puertaDe(reg(), "call_0").abrir()
        yield* Fiber.join(siguiente).pipe(Effect.timeout("10 seconds"))
        expect(reg().ev.map((e) => `${e.id}:${e.ev}`)).toEqual(["edit:ini", "edit:fin", "glob:ini", "glob:fin"])
        const final = yield* partesGuardadas(chat.id)
        expect(final.slice(0, 3)).toEqual(alCerrar)
        expect(final.slice(3).map((p) => [p.tool, p.state.status])).toEqual([["glob", "completed"]])
        expect(sueltos).toEqual([])
      }),
    30_000,
  )

  it.instance(
    "interruptor LAZUNOX_PARALELISMO_SEGURO=0: dos edit vuelven a solaparse (comportamiento anterior)",
    () =>
      Effect.gen(function* () {
        const antes = process.env.LAZUNOX_PARALELISMO_SEGURO
        process.env.LAZUNOX_PARALELISMO_SEGURO = "0"
        try {
          const { llm, chat, prompt } = yield* arrancarPS({ edit: `entrar(); await cita(2); await pausa(); salir(); return "ok"` })
          yield* llm.push(variasLlamadas([{ name: "edit", input: {} }, { name: "edit", input: {} }]))
          yield* llm.text("listo")
          yield* prompt.prompt({ sessionID: chat.id, agent: "build", parts: [{ type: "text", text: "x" }] })
          expect(reg().max).toBe(2)
          expect(reg().citaFallida).toBe(false)
        } finally {
          if (antes === undefined) delete process.env.LAZUNOX_PARALELISMO_SEGURO
          else process.env.LAZUNOX_PARALELISMO_SEGURO = antes
        }
      }),
    60_000,
  )
})
