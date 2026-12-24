// Los argumentos de una herramienta llegan en trozos y su cantidad la decide el proveedor. Guardar la llamada, encontrarla y cerrarla no
// debe costar más por recibir el mismo archivo en más trozos. Se cuentan las consultas que llegan de verdad a SQLite.
import { Database as Sqlite } from "bun:sqlite"
import { expect, spyOn } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect"
import path from "path"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { LLMEvent } from "@opencode-ai/llm"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Provider } from "@/provider/provider"
import { Session } from "@/session/session"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionProcessor } from "../../src/session/processor"
import { MessageID, PartID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import { SessionSummary } from "../../src/session/summary"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const ref = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") }
const cfg = {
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
          tool_call: true,
          limit: { context: 100000, output: 10000 },
          cost: { input: 0, output: 0 },
        },
      },
      options: { apiKey: "test-key", baseURL: "http://localhost:1/v1" },
    },
  },
}

let flujo: Stream.Stream<LLMEvent> = Stream.empty
const it = testEffect(
  LayerNode.compile(
    LayerNode.group([
      SessionProcessor.node,
      Session.node,
      SessionProjector.node,
      Provider.node,
      Database.node,
      EventV2Bridge.node,
      SessionStatus.node,
      CrossSpawnSpawner.node,
    ]),
    [
      [
        SessionSummary.node,
        Layer.succeed(
          SessionSummary.Service,
          SessionSummary.Service.of({
            summarize: () => Effect.void,
            diff: () => Effect.succeed([]),
            computeDiff: () => Effect.succeed([]),
          }),
        ),
      ],
      [LLM.node, Layer.succeed(LLM.Service, LLM.Service.of({ stream: () => Stream.suspend(() => flujo) }))],
    ],
  ),
)

const html = `<body>${"x".repeat(8180)}</body>`
const entrada = { filePath: "prueba.html", content: html }
const crudo = JSON.stringify(entrada)
/** Tamaños de trozo que dan 1, 129 y 2058 fragmentos, como en la medición con el binario. */
const TAMANOS = [
  [1, 50_000],
  [129, 64],
  [2058, 4],
] as const

const trozos = (id: string, texto: string, tamano: number) =>
  Array.from({ length: Math.ceil(texto.length / tamano) }, (_, i) =>
    LLMEvent.toolInputDelta({ id, name: "write", text: texto.slice(i * tamano, (i + 1) * tamano) }),
  )
const inicio = (id: string) => LLMEvent.toolInputStart({ id, name: "write" })
const fin = (id: string) => LLMEvent.toolInputEnd({ id, name: "write" })
const resultado = (id: string, input: unknown = entrada) => [
  LLMEvent.toolCall({ id, name: "write", input }),
  LLMEvent.toolResult({
    id,
    name: "write",
    result: { type: "json", value: { title: "prueba.html", output: "ok", metadata: {} } },
  }),
]
const cierre = (reason: "tool-calls" | "length" = "tool-calls") => [
  LLMEvent.stepFinish({ index: 0, reason }),
  LLMEvent.finish({ reason }),
]

const preparar = Effect.fn("test.preparar")(function* (dir: string) {
  const session = yield* Session.Service
  const processors = yield* SessionProcessor.Service
  const model = yield* (yield* Provider.Service).getModel(ref.providerID, ref.modelID)
  const chat = yield* session.create({})
  const user = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID: chat.id,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  } satisfies SessionV1.User)
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: user.id,
    sessionID: chat.id,
    type: "text",
    text: "Crea prueba.html",
  })
  const msg: SessionV1.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    sessionID: chat.id,
    mode: "build",
    agent: "build",
    path: { cwd: path.resolve(dir), root: path.resolve(dir) },
    cost: 0,
    tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    parentID: user.id,
    time: { created: Date.now() },
  }
  yield* session.updateMessage(msg)
  const handle = yield* processors.create({ assistantMessage: msg, sessionID: chat.id, model })
  return {
    sessionID: chat.id,
    messageID: msg.id,
    correr: handle.process({
      user,
      sessionID: chat.id,
      model,
      agent: {
        name: "build",
        mode: "primary",
        options: {},
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      },
      system: [],
      messages: [{ role: "user", content: "Crea prueba.html" }],
      tools: {},
    }),
  }
})

const llamadas = (messageID: MessageID) =>
  MessageV2.parts(messageID).pipe(
    Effect.map((parts) => parts.filter((part): part is SessionV1.ToolPart => part.type === "tool")),
  )

/** Lecturas de la tabla de partes que llegan a SQLite mientras corre `efecto`. */
const contando = <A, E, R>(efecto: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => spyOn(Sqlite.prototype, "query")),
    (espia) =>
      efecto.pipe(
        Effect.map((valor) => ({
          valor,
          lecturas: espia.mock.calls.filter(([sql]) => /^\s*select\b[\s\S]*\bfrom "part"/i.test(String(sql))).length,
        })),
      ),
    (espia) => Effect.sync(() => espia.mockRestore()),
  )

it.live("el mismo HTML en 1, 129 y 2058 fragmentos cuesta las mismas lecturas y deja la misma llamada", () =>
  provideTmpdirInstance(
    (dir) =>
      Effect.gen(function* () {
        const medidas: { fragmentos: number; lecturas: number }[] = []
        for (const [fragmentos, tamano] of TAMANOS) {
          const deltas = trozos("call-1", crudo, tamano)
          expect(deltas).toHaveLength(fragmentos)
          const turno = yield* preparar(dir)
          flujo = Stream.fromIterable([
            LLMEvent.stepStart({ index: 0 }),
            inicio("call-1"),
            ...deltas,
            fin("call-1"),
            ...resultado("call-1"),
            ...cierre(),
          ])
          const { lecturas } = yield* contando(turno.correr)
          medidas.push({ fragmentos, lecturas })
          const partes = yield* llamadas(turno.messageID)
          expect(partes).toHaveLength(1)
          expect(partes[0]).toMatchObject({ callID: "call-1", tool: "write", state: { status: "completed" } })
          expect(partes[0]!.state.input).toEqual(entrada)
        }
        console.log("lecturas de SQLite", JSON.stringify(medidas))
        expect(medidas[0]!.lecturas).toBeGreaterThan(0)
        expect(new Set(medidas.map((m) => m.lecturas)).size).toBe(1)
      }),
    { config: cfg },
  ),
)

it.live("dos llamadas con fragmentos intercalados conservan cada una su identidad y su entrada", () =>
  provideTmpdirInstance(
    (dir) =>
      Effect.gen(function* () {
        const otra = { filePath: "otra.html", content: "<p>otra</p>".repeat(40) }
        const a = trozos("call-a", crudo, 64)
        const b = trozos("call-b", JSON.stringify(otra), 4)
        const turno = yield* preparar(dir)
        flujo = Stream.fromIterable([
          LLMEvent.stepStart({ index: 0 }),
          inicio("call-a"),
          inicio("call-b"),
          ...Array.from({ length: Math.max(a.length, b.length) }, (_, i) => [a[i], b[i]]).flat().filter((e) => e !== undefined),
          fin("call-a"),
          fin("call-b"),
          ...resultado("call-a"),
          ...resultado("call-b", otra),
          ...cierre(),
        ])
        yield* turno.correr
        const partes = yield* llamadas(turno.messageID)
        expect(partes.map((p) => [p.callID, p.state.status, p.state.input])).toEqual([
          ["call-a", "completed", entrada],
          ["call-b", "completed", otra],
        ])
      }),
    { config: cfg },
  ),
)

it.live("cancelar a mitad de los fragmentos cierra la única llamada como interrumpida", () =>
  provideTmpdirInstance(
    (dir) =>
      Effect.gen(function* () {
        const recibidos = yield* Deferred.make<void>()
        const turno = yield* preparar(dir)
        flujo = Stream.fromIterable([
          LLMEvent.stepStart({ index: 0 }),
          inicio("call-1"),
          ...trozos("call-1", crudo, 64).slice(0, 60),
        ]).pipe(
          Stream.concat(Stream.fromEffect(Deferred.succeed(recibidos, undefined)).pipe(Stream.drain)),
          Stream.concat(Stream.never),
        )
        const fibra = yield* turno.correr.pipe(Effect.forkChild)
        yield* Deferred.await(recibidos)
        yield* Fiber.interrupt(fibra)
        const exit = yield* Fiber.await(fibra)
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
        const partes = yield* llamadas(turno.messageID)
        expect(partes).toHaveLength(1)
        expect(partes[0]).toMatchObject({
          callID: "call-1",
          state: { status: "error", error: "Tool execution aborted", metadata: { interrupted: true } },
        })
      }),
    { config: cfg },
  ),
)

it.live("un corte por longitud conserva lo recibido en todos los fragmentos", () =>
  provideTmpdirInstance(
    (dir) =>
      Effect.gen(function* () {
        const recibido = crudo.slice(0, 4000)
        const turno = yield* preparar(dir)
        flujo = Stream.fromIterable([
          LLMEvent.stepStart({ index: 0 }),
          inicio("call-1"),
          ...trozos("call-1", recibido, 4),
          ...cierre("length"),
        ])
        yield* turno.correr
        const [parte, ...resto] = yield* llamadas(turno.messageID)
        expect(resto).toHaveLength(0)
        expect(parte!.state.status).toBe("error")
        if (parte!.state.status !== "error") return
        expect(parte!.state.metadata).toMatchObject({ lazunox_salida_cortada: true })
        expect(parte!.state.error).toContain(`de ${recibido.length} caracteres`)
      }),
    { config: cfg },
  ),
)

it.live("si la llamada se borra a mitad, o llega sin aviso de inicio, se guarda una sola vez y termina bien", () =>
  provideTmpdirInstance(
    (dir) =>
      Effect.gen(function* () {
        const session = yield* Session.Service
        const deltas = trozos("call-1", crudo, 64)
        for (const conInicio of [true, false]) {
          const turno = yield* preparar(dir)
          const borrar = Effect.gen(function* () {
            for (const parte of yield* llamadas(turno.messageID))
              yield* session.removePart({ sessionID: turno.sessionID, messageID: turno.messageID, partID: parte.id })
          })
          const database = yield* Database.Service
          flujo = Stream.fromIterable([
            LLMEvent.stepStart({ index: 0 }),
            ...(conInicio ? [inicio("call-1")] : []),
            ...deltas.slice(0, 60),
          ]).pipe(
            Stream.concat(
              Stream.fromEffect(
                (conInicio ? borrar : Effect.void).pipe(Effect.provideService(Database.Service, database), Effect.orDie),
              ).pipe(Stream.drain),
            ),
            Stream.concat(
              Stream.fromIterable([...deltas.slice(60), fin("call-1"), ...resultado("call-1"), ...cierre()]),
            ),
          )
          yield* turno.correr
          const partes = yield* llamadas(turno.messageID)
          expect(partes).toHaveLength(1)
          expect(partes[0]).toMatchObject({ callID: "call-1", state: { status: "completed", input: entrada } })
        }
      }),
    { config: cfg },
  ),
)
