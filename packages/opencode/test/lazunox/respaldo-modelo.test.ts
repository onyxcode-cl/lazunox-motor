// Lazunox 6.10 (H13): respaldo de modelo gratuito. Núcleo puro + resolutor con proveedores reales de prueba + procesador real
// con un LLM falso que falla por modelo. `PROBE_ONLY=respaldo` (ver LAZUNOX.md) repite lo esencial contra el motor real.
import { afterEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { APICallError, jsonSchema } from "ai"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import type { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { LLMEvent } from "@opencode-ai/llm"
import { EventV2Bridge } from "@/event-v2-bridge"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Provider } from "@/provider/provider"
import { Session } from "@/session/session"
import { Effect, Layer, Stream } from "effect"
import path from "path"
import type { Agent } from "../../src/agent/agent"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionProcessor } from "../../src/session/processor"
import * as Respaldo from "../../src/session/respaldo"
import { SessionRetry } from "../../src/session/retry"
import { MessageID, PartID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import { SessionSummary } from "../../src/session/summary"
import { provideTmpdirInstance } from "../fixture/fixture"
import { TestConfig } from "../fixture/config"
import { testEffect } from "../lib/effect"

const modelo = (
  id: string,
  cost?: { input: number; output: number; cache_read?: number; context_over_200k?: { input: number; output: number } },
) => ({
  id,
  name: id,
  attachment: false,
  reasoning: false,
  temperature: false,
  tool_call: true,
  release_date: "2025-01-01",
  limit: { context: 1000000, output: 10000 },
  cost,
  options: {},
})
const proveedor = (id: string, models: Record<string, ReturnType<typeof modelo>>) => ({
  name: id,
  id,
  env: [],
  npm: "@ai-sdk/openai-compatible",
  models,
  options: { apiKey: "test-key", baseURL: "http://localhost:1/v1" },
})
const cfgProveedores = {
  provider: {
    test: proveedor("test", {
      "test-model": modelo("test-model", { input: 0, output: 0 }),
      "free-b": modelo("free-b", { input: 0, output: 0 }),
      "free-c": modelo("free-c", { input: 0, output: 0 }),
      "free-d": modelo("free-d", { input: 0, output: 0 }),
      texto: { ...modelo("texto", { input: 0, output: 0 }), tool_call: false },
      desconocido: modelo("desconocido"),
      cache: modelo("cache", { input: 0, output: 0, cache_read: 0.01 }),
      largo: modelo("largo", { input: 0, output: 0, context_over_200k: { input: 0, output: 1 } }),
      pago: modelo("pago", { input: 1, output: 2 }),
    }),
    otro: proveedor("otro", { "otro-free": modelo("otro-free", { input: 0, output: 0 }), "otro-pago": modelo("otro-pago", { input: 3, output: 3 }) }),
  },
}
const modalidadVisual = { modalities: { input: ["text" as const, "image" as const], output: ["text" as const] } }
const cfgVisual = {
  provider: {
    ...cfgProveedores.provider,
    test: {
      ...cfgProveedores.provider.test,
      models: {
        ...cfgProveedores.provider.test.models,
        "test-model": { ...cfgProveedores.provider.test.models["test-model"], ...modalidadVisual },
        "vision-a": { ...modelo("vision-a", { input: 0, output: 0 }), ...modalidadVisual },
        "vision-b": { ...modelo("vision-b", { input: 0, output: 0 }), ...modalidadVisual },
        pago: { ...cfgProveedores.provider.test.models.pago, ...modalidadVisual },
      },
    },
  },
}
const ref = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") }
const mr = (p: string, i: string) => ({ providerID: ProviderV2.ID.make(p), id: ModelV2.ID.make(i) })
const global = (respaldo: NonNullable<ConfigV1.Info["respaldo"]> | undefined): ConfigV1.Info => (respaldo ? { respaldo } : {})

// ---------------------------------------------------------------- errores falsos
const cuotaAgotada = () =>
  new APICallError({
    message: "Free usage exceeded, subscribe to Go",
    url: "http://localhost:1/v1",
    requestBodyValues: {},
    statusCode: 429,
    responseBody: '{"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage exceeded"}}',
    responseHeaders: { "retry-after": "36000" },
    isRetryable: true,
  })
const caida = () =>
  new APICallError({
    message: "Service Unavailable",
    url: "http://localhost:1/v1",
    requestBodyValues: {},
    statusCode: 503,
    responseBody: "{}",
    responseHeaders: { "retry-after-ms": "1" },
    isRetryable: true,
  })
const noAutorizado = () =>
  new APICallError({
    message: "Unauthorized",
    url: "http://localhost:1/v1",
    requestBodyValues: {},
    statusCode: 401,
    responseBody: "{}",
    isRetryable: false,
  })
const apiErr = (e: APICallError) => MessageV2.fromError(e, { providerID: ProviderV2.ID.make("test") })

afterEach(() => {
  delete process.env.LAZUNOX_RESPALDO
  delete process.env.LAZUNOX_RESPALDO_ESPERA_S
  Respaldo.olvidar()
})
const conEnLinea = <A, E, R>(valor: unknown, efecto: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const antes = process.env.OPENCODE_CONFIG_CONTENT
      process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify(valor)
      return antes
    }),
    () => efecto,
    (antes) =>
      Effect.sync(() => {
        if (antes === undefined) delete process.env.OPENCODE_CONFIG_CONTENT
        else process.env.OPENCODE_CONFIG_CONTENT = antes
      }),
  )

// ---------------------------------------------------------------- núcleo puro
describe("respaldo (núcleo)", () => {
  test("apagado por defecto: sin respaldo global no hay lista", () => {
    expect(Respaldo.leer(undefined)).toBeUndefined()
    expect(Respaldo.leer({})).toBeUndefined()
    expect(Respaldo.leer(global({ modelos: [] }))).toBeUndefined()
    expect(Respaldo.leer(global({ otro_proveedor: true }))).toBeUndefined()
  })
  test("hasta 3 modelos, sin repetidos ni entradas mal formadas; el consentimiento solo cuenta con true", () => {
    const a = Respaldo.leer(global({ modelos: ["a/m1", "a/m1", "sin-barra", "/x", "a/", "b/m/2", "c/m3", "d/m4"] }))!
    expect(a.modelos).toEqual([
      { providerID: "a", modelID: "m1" },
      { providerID: "b", modelID: "m/2" },
      { providerID: "c", modelID: "m3" },
    ])
    expect(a.otroProveedor).toBe(false)
    expect(Respaldo.leer(global({ modelos: ["a/m"], otro_proveedor: true }))!.otroProveedor).toBe(true)
  })
  test("motivo: cuota agotada, sobrecarga/5xx y lo que no aplica (autenticación, contexto)", () => {
    expect(Respaldo.motivoDe(apiErr(cuotaAgotada()), "test")).toBe("cuota")
    expect(Respaldo.motivoDe(apiErr(caida()), "test")).toBe("sobrecarga")
    expect(Respaldo.motivoDe(apiErr(noAutorizado()), "test")).toBeUndefined()
    expect(Respaldo.esCuota(apiErr(caida()), "test")).toBe(false)
  })
  test("las pruebas de coste y proveedor", () => {
    const m = (providerID: string, id: string, cost: { input: number; output: number } | undefined) =>
      ({ providerID, id, cost: cost && { ...cost, cache: { read: 0, write: 0 } } }) as unknown as Provider.Model
    const actual = m("test", "test-model", { input: 0, output: 0 })
    const aj = (otroProveedor: boolean) => ({ modelos: [], otroProveedor })
    const v = (c: Provider.Model, o = false) => Respaldo.admitido({ candidato: c, actual, ajustes: aj(o) })
    expect(v(m("test", "b", { input: 0, output: 0 }))).toEqual({ ok: true })
    expect(v(m("test", "b", { input: 1, output: 0 }))).toEqual({ ok: false, razon: "pago" })
    expect(v(m("test", "b", { input: 0, output: 0.1 }))).toEqual({ ok: false, razon: "pago" })
    expect(v(m("test", "b", undefined))).toEqual({ ok: false, razon: "pago" })
    const base = m("test", "b", { input: 0, output: 0 })
    const nivel = { ...base.cost, tier: { type: "context" as const, size: 20_000 } }
    expect(v({ ...base, cost: { ...base.cost, tiers: [nivel] } })).toEqual({ ok: true })
    for (const extra of [
      { unverified: true as const },
      { cache: { read: 0, write: 1 } },
      { experimentalOver200K: { ...base.cost, cache: { read: 0.5, write: 0 } } },
      { tiers: [nivel, { ...nivel, output: 0.1 }] },
      { tiers: [{ ...nivel, cache: { read: 0, write: 0.1 } }] },
    ]) {
      const cambiado = { ...base, cost: { ...base.cost, ...extra } }
      expect(v(cambiado)).toEqual({ ok: false, razon: "pago" })
      expect(Respaldo.admitir(cambiado, actual, true)).toBe(false)
    }
    expect(v(m("test", "test-model", { input: 0, output: 0 }))).toEqual({ ok: false, razon: "mismo-modelo" })
    expect(v(m("otro", "x", { input: 0, output: 0 }))).toEqual({ ok: false, razon: "otro-proveedor" })
    expect(v(m("otro", "x", { input: 0, output: 0 }), true)).toEqual({ ok: true })
    expect(v(m("otro", "x", { input: 2, output: 0 }), true)).toEqual({ ok: false, razon: "pago" }) // el consentimiento no abre el pago
  })
  test("ronda 2: JSON con cualquier error de sintaxis (truncado o con basura) apaga el respaldo en línea", () => {
    const ok = JSON.stringify({ respaldo: { modelos: ["a/m1"] } })
    expect(Respaldo.leer(undefined, { OPENCODE_CONFIG_CONTENT: ok } as NodeJS.ProcessEnv)?.modelos).toEqual([{ providerID: "a", modelID: "m1" }])
    for (const malo of [ok + " basura", ok.slice(0, -1), '{"respaldo":{"modelos":["a/m1"]}} }'])
      expect(Respaldo.leer(undefined, { OPENCODE_CONFIG_CONTENT: malo } as NodeJS.ProcessEnv)).toBeUndefined()
    // con error en la inline, cae a la global (no a una lectura parcial)
    expect(Respaldo.leer(global({ modelos: ["g/x"] }), { OPENCODE_CONFIG_CONTENT: ok + " basura" } as NodeJS.ProcessEnv)?.modelos).toEqual([{ providerID: "g", modelID: "x" }])
  })
  test("la configuración del proyecto nunca se lee: el módulo solo usa getGlobal", () => {
    const fuente = readFileSync(path.join(import.meta.dir, "../../src/session/respaldo.ts"), "utf8")
    expect(fuente).not.toMatch(/\.get\(\)/)
    expect(fuente).toContain("getGlobal")
  })
  test("el aviso nombra el modelo caído y el que respondió", () => {
    expect(Respaldo.textoAviso(mr("test", "test-model"), mr("test", "free-b"))).toBe(
      "El modelo test/test-model no respondió; este turno se hizo con test/free-b.",
    )
  })
  test("respeta Retry-After solo para la sesión y el respaldo agotado y lo admite al vencer", () => {
    const b = mr("test", "free-b")
    const now = Date.UTC(2026, 11, 16)
    Respaldo.pausar("s", b, apiErr(caida()), now)
    expect(Respaldo.enPausa("s", b, now)).toBe(false)
    Respaldo.pausar("s", b, apiErr(cuotaAgotada()), now)
    expect(Respaldo.enPausa("otra", b, now)).toBe(false)
    expect(Respaldo.enPausa("s", mr("otro", "free-b"), now)).toBe(false)
    expect(Respaldo.enPausa("s", b, now + 35_999_999)).toBe(true)
    expect(Respaldo.enPausa("s", b, now + 36_000_000)).toBe(false)
  })
  test("modo automático: solo en línea, `automatico: true` exacto; una lista explícita (en línea o global) manda", () => {
    const env = (v: unknown) => ({ OPENCODE_CONFIG_CONTENT: JSON.stringify(v) }) as NodeJS.ProcessEnv
    expect(Respaldo.leer(undefined, env({ respaldo: { automatico: true, preferencia: ["b", "a", "b", 3, ""] } }))).toEqual({
      modelos: [],
      otroProveedor: false,
      automatico: { preferencia: ["b", "a"] },
    })
    for (const no of [{ automatico: "true" }, { automatico: 1 }, {}]) expect(Respaldo.leer(undefined, env({ respaldo: no }))).toBeUndefined()
    // la global no activa el automático (su esquema no lo conoce) y su lista explícita gana al automático en línea
    expect(Respaldo.leer(global({ automatico: true } as never))).toBeUndefined()
    expect(Respaldo.leer(global({ modelos: ["g/x"] }), env({ respaldo: { automatico: true } }))?.modelos).toEqual([{ providerID: "g", modelID: "x" }])
    expect(Respaldo.leer(undefined, env({ respaldo: { automatico: true, modelos: ["a/m1"] } }))?.automatico).toBeUndefined()
    // `otro_proveedor` no abre otro servicio en el modo automático
    expect(Respaldo.leer(undefined, env({ respaldo: { automatico: true, otro_proveedor: true } }))?.otroProveedor).toBe(false)
  })
  test("sin respuesta: el vigía y los cortes de red por falta de cabeceras o de bytes; nada más", () => {
    const vigia = Respaldo.errorSinRespuesta(240_000)
    expect(Respaldo.motivoDe(vigia, "test")).toBe("sin-respuesta")
    expect(SessionRetry.retryable(vigia, "test")).toBeUndefined() // no se reintenta con el mismo modelo
    const red = (message: string, code: string) => new SessionV1.APIError({ message, isRetryable: true, metadata: { code } }).toObject()
    expect(Respaldo.esSinRespuesta(red("SSE read timed out", "ResponseStreamError"))).toBe(true)
    expect(Respaldo.esSinRespuesta(red("Header timeout", "HeaderTimeoutError"))).toBe(true)
    expect(Respaldo.esSinRespuesta(red("stream broke", "ResponseStreamError"))).toBe(false)
    expect(Respaldo.esSinRespuesta(apiErr(caida()))).toBe(false)
    expect(Respaldo.esSinRespuesta(apiErr(cuotaAgotada()))).toBe(false)
    expect(Respaldo.esperaPrimeraRespuesta({})).toBe(240_000)
    expect(Respaldo.esperaPrimeraRespuesta({ LAZUNOX_RESPALDO_ESPERA_S: "5" })).toBe(5_000)
    expect(Respaldo.esperaPrimeraRespuesta({ LAZUNOX_RESPALDO_ESPERA_S: "0" })).toBe(240_000)
  })
  test("marcar: añade el estado y los modelos probados sin tocar mensaje ni acción; otros errores quedan igual", () => {
    const e = Respaldo.marcar(apiErr(cuotaAgotada()), "agotado", [mr("test", "free-b"), mr("test", "free-c")])
    expect(e).toMatchObject({ name: "APIError", data: { message: "Free usage exceeded, subscribe to Go", statusCode: 429 } })
    expect((e.data as { metadata: Record<string, string> }).metadata).toMatchObject({
      lazunox_respaldo: "agotado",
      lazunox_respaldo_modelos: "test/free-b, test/free-c",
    })
    const otro = { name: "UnknownError", data: { message: "x" } } as unknown as SessionRetry.Err
    expect(Respaldo.marcar(otro, "agotado", [])).toBe(otro)
  })
})

// ---------------------------------------------------------------- procesador real con LLM falso
type Comportamiento = (input: LLM.StreamInput) => Stream.Stream<LLMEvent, unknown>
let porModelo: Record<string, Comportamiento> = {}
let llamadas: string[] = []
const limites: boolean[] = []
const bien = (texto: string): Comportamiento => () =>
  Stream.fromIterable([
    LLMEvent.stepStart({ index: 0 }),
    LLMEvent.textStart({ id: "t" }),
    LLMEvent.textDelta({ id: "t", text: texto }),
    LLMEvent.textEnd({ id: "t" }),
    LLMEvent.stepFinish({ index: 0, reason: "stop" }),
    LLMEvent.finish({ reason: "stop" }),
  ])
const falla = (e: () => APICallError): Comportamiento => () => Stream.fail(e())

const llmFalso = Layer.succeed(
  LLM.Service,
  LLM.Service.of({
    stream: (input) => {
      llamadas.push(`${input.model.providerID}/${input.model.id}`)
      limites.push(input.freeOnly === true)
      return (porModelo[input.model.id] ?? bien("hola"))(input)
    },
  }),
)
const resumenFalso = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({ summarize: () => Effect.void, diff: () => Effect.succeed([]), computeDiff: () => Effect.succeed([]) }),
)
const root = LayerNode.group([
  SessionProcessor.node,
  Session.node,
  SessionProjector.node,
  Provider.node,
  Database.node,
  EventV2Bridge.node,
  SessionStatus.node,
  CrossSpawnSpawner.node,
])
const it = testEffect(
  LayerNode.compile(root, [
    [SessionSummary.node, resumenFalso],
    [RuntimeFlags.node, RuntimeFlags.layer({ experimentalEventSystem: true })],
    [LLM.node, llmFalso],
  ]),
)
const agente = (): Agent.Info => ({
  name: "build",
  mode: "primary",
  options: {},
  permission: [{ permission: "*", pattern: "*", action: "allow" }],
})

/** Un turno de la persona (un mensaje de usuario) con tantos pasos del asistente como se pidan. `global` es la config global falsa. */
const preparar = Effect.fn("test.preparar")(function* (dir: string, globalCfg: ConfigV1.Info, proyectoCfg: ConfigV1.Info = {}) {
  const processors = yield* SessionProcessor.Service
  const session = yield* Session.Service
  const provider = yield* Provider.Service
  const config = TestConfig.make({ get: () => Effect.succeed(proyectoCfg), getGlobal: () => Effect.succeed(globalCfg) })
  const chat = yield* session.create({})
  const parent = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID: chat.id,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  yield* session.updatePart({ id: PartID.ascending(), messageID: parent.id, sessionID: chat.id, type: "text", text: "hola" })
  const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
  const paso = Effect.fn("test.paso")(function* (
    tools: LLM.StreamInput["tools"] = {},
    fuenteVisual?: { tool: string; input?: Record<string, unknown>; compacted?: number; url?: string },
  ) {
    const msg: SessionV1.Assistant = {
      id: MessageID.ascending(),
      role: "assistant",
      sessionID: chat.id,
      mode: "build",
      agent: "build",
      path: { cwd: dir, root: path.resolve(dir) },
      cost: 0,
      tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: ref.modelID,
      providerID: ref.providerID,
      parentID: parent.id,
      time: { created: Date.now() },
    }
    yield* session.updateMessage(msg)
    const handle = yield* processors.create({
      assistantMessage: msg,
      sessionID: chat.id,
      model: mdl,
      respaldo: Respaldo.resolutor({ config, provider }),
    })
    const history: SessionV1.WithParts[] = fuenteVisual
      ? [{
          info: msg,
          parts: [{
            id: PartID.ascending(),
            sessionID: chat.id,
            messageID: msg.id,
            type: "tool",
            tool: fuenteVisual.tool,
            callID: "captura",
            state: {
              status: "completed",
              input: fuenteVisual.input ?? {},
              title: "Captura",
              metadata: {},
              output: "Captura adjunta",
              time: { start: 1, end: 2, compacted: fuenteVisual.compacted },
              attachments: [{
                id: PartID.ascending(),
                sessionID: chat.id,
                messageID: msg.id,
                type: "file",
                mime: "image/png",
                url: fuenteVisual.url ?? "data:image/png;base64,Zm9v",
              }],
            },
          }],
        }]
      : []
    const convertidos = yield* MessageV2.toModelMessagesEffect(history, mdl)
    const resultado = yield* handle.process({
      user: { id: parent.id, sessionID: chat.id, role: "user", time: parent.time, agent: parent.agent, model: { providerID: ref.providerID, modelID: ref.modelID } } satisfies SessionV1.User,
      sessionID: chat.id,
      model: mdl,
      agent: agente(),
      system: [],
      messages: [...convertidos, { role: "user" as const, content: "hola" }],
      ...(fuenteVisual ? { visualHistory: { messages: history, convertedLength: convertidos.length, model: mdl } } : {}),
      tools,
    })
    const parts = yield* MessageV2.parts(msg.id)
    const final = (yield* session.messages({ sessionID: chat.id })).find((m) => m.info.id === msg.id)!.info as SessionV1.Assistant
    return { resultado, parts, msg: final }
  })
  return { paso, provider, config }
})
const reiniciar = () => {
  porModelo = {}
  llamadas = []
  limites.length = 0
}
const avisos = (parts: Effect.Success<ReturnType<typeof MessageV2.parts>>) =>
  parts.filter((p) => p.type === "text" && p.metadata?.lazunox_respaldo) as unknown as { text: string; metadata: Record<string, any> }[]

describe("respaldo (resolutor)", () => {
  it.live("acepta gratis del mismo proveedor y descarta pago, otro proveedor sin consentimiento, inexistentes y el propio modelo", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const provider = yield* Provider.Service
          const resolver = (g: ConfigV1.Info, proyecto: ConfigV1.Info = {}) =>
            Respaldo.resolutor({ config: TestConfig.make({ get: () => Effect.succeed(proyecto), getGlobal: () => Effect.succeed(g) }), provider })
          const actual = yield* provider.getModel(ref.providerID, ref.modelID)
          const ids = (r: Respaldo.Candidatos) => r.modelos.map((m) => `${m.providerID}/${m.id}`)
          const lista = ["test/pago", "otro/otro-free", "test/free-b"]
          const ambiguos = ["test/desconocido", "test/cache", "test/largo"]
          for (const id of ["desconocido", "cache", "largo"]) {
            const encontrado = yield* provider.getModel(ref.providerID, ModelV2.ID.make(id))
            expect(Respaldo.admitir(encontrado, actual, true)).toBe(false)
          }
          expect(ids(yield* resolver(global({ modelos: ambiguos }))(actual))).toEqual([])
          expect(ids(yield* resolver(global({ modelos: lista }))(actual))).toEqual(["test/free-b"])
          expect(ids(yield* resolver(global({ modelos: lista, otro_proveedor: true }))(actual))).toEqual(["otro/otro-free", "test/free-b"])
          expect(ids(yield* resolver(global({ modelos: ["test/no-existe", "test/test-model", "otro/otro-pago"], otro_proveedor: true }))(actual))).toEqual([])
          // solo cuentan los 3 primeros de la lista
          expect(ids(yield* resolver(global({ modelos: ["test/pago", "test/pago2", "test/pago3", "test/free-b"] }))(actual))).toEqual([])
          expect(ids(yield* resolver(global({ modelos: ["otro/otro-pago"], otro_proveedor: true }))(actual))).toEqual([]) // consentir no abre el pago
          expect(ids(yield* resolver({})(actual))).toEqual([]) // apagado por defecto
        }),
      { config: cfgProveedores },
    ),
  )

  it.live("automático: del catálogo, solo gratis verificados con herramientas del mismo proveedor, por preferencia", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const provider = yield* Provider.Service
          const actual = yield* provider.getModel(ref.providerID, ref.modelID)
          const r = Respaldo.resolutor({ config: TestConfig.make({ getGlobal: () => Effect.succeed({}) }), provider })
          const ids = (c: Respaldo.Candidatos) => c.modelos.map((m) => `${m.providerID}/${m.id}`)
          const sinPref = yield* conEnLinea({ respaldo: { automatico: true } }, r(actual))
          // texto (sin herramientas), desconocido (sin tarifa), cache y largo (cobran), pago, el propio y los de `otro` quedan fuera
          expect(ids(sinPref)).toEqual(["test/free-b", "test/free-c", "test/free-d"])
          expect(sinPref.configurado).toBe(true)
          const conPref = yield* conEnLinea({ respaldo: { automatico: true, preferencia: ["free-d", "pago", "otro-free", "free-b"] } }, r(actual))
          expect(ids(conPref)).toEqual(["test/free-d", "test/free-b", "test/free-c"])
          // con otro_proveedor tampoco sale del proveedor
          const otro = yield* conEnLinea({ respaldo: { automatico: true, otro_proveedor: true, preferencia: ["otro-free"] } }, r(actual))
          expect(ids(otro).every((x) => x.startsWith("test/"))).toBe(true)
          // nunca DESDE un modelo de pago, ni en automático ni con lista explícita
          const pago = yield* provider.getModel(ref.providerID, ModelV2.ID.make("pago"))
          expect(yield* conEnLinea({ respaldo: { automatico: true } }, r(pago))).toEqual({ modelos: [], otroProveedor: false, configurado: false })
          expect((yield* conEnLinea({ respaldo: { modelos: ["test/free-b"] } }, r(pago))).modelos).toEqual([])
          const desconocido = yield* provider.getModel(ref.providerID, ModelV2.ID.make("desconocido"))
          expect((yield* conEnLinea({ respaldo: { automatico: true } }, r(desconocido))).modelos).toEqual([])
          expect(Respaldo.admitir(actual, pago, false)).toBe(false)
        }),
      { config: cfgProveedores },
    ),
  )

  it.live("si el respaldo rechaza el paso por tamaño, el turno pide compactar en vez de acabar en un error desconocido", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          reiniciar()
          porModelo = {
            [ref.modelID]: falla(cuotaAgotada),
            "free-b": falla(
              () =>
                new APICallError({
                  message: "This model's maximum context length is 100000 tokens.",
                  url: "https://example.com",
                  requestBodyValues: {},
                  statusCode: 400,
                  responseBody: JSON.stringify({ error: { code: "context_length_exceeded" } }),
                }),
            ),
          }
          const { paso } = yield* preparar(dir, global({ modelos: ["test/free-b"] }))
          const r = yield* paso()
          expect(llamadas).toEqual(["test/test-model", "test/free-b"])
          expect(r.resultado).toBe("compact")
          expect(r.msg.error).toBeUndefined()
        }),
      { config: cfgProveedores },
    ),
  )

  it.live("la captura prioriza visión solo en automático y conserva el modelo vigente elegible", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const provider = yield* Provider.Service
          const actual = yield* provider.getModel(ref.providerID, ref.modelID)
          const r = Respaldo.resolutor({ config: TestConfig.make({ getGlobal: () => Effect.succeed({}) }), provider })
          const ids = (c: Respaldo.Candidatos) => c.modelos.map((m) => String(m.id))
          const preferencia = ["pago", "free-d", "free-b", "free-c", "vision-b", "vision-a"]
          const automatico = { respaldo: { automatico: true, preferencia } }
          expect(ids(yield* conEnLinea(automatico, r(actual)))).toEqual(["free-d", "free-b", "free-c", "vision-b", "vision-a"])
          expect(ids(yield* conEnLinea(automatico, r(actual, { captura: true })))).toEqual([
            "vision-b", "vision-a", "free-d", "free-b", "free-c",
          ])
          expect(ids(yield* conEnLinea(automatico, r(actual, { captura: true, vigente: "test/free-c" })))).toEqual([
            "free-c", "vision-b", "vision-a", "free-d", "free-b",
          ])
          const manual = { respaldo: { modelos: ["test/free-d", "test/vision-a"] } }
          expect(ids(yield* conEnLinea(manual, r(actual, { captura: true })))).toEqual(["free-d", "vision-a"])
        }),
      { config: cfgVisual },
    ),
  )

  it.live("lazunox.15: un respaldo solo en OPENCODE_CONFIG_CONTENT (el entorno que pone la app) sí conmuta; la global vacía y el proyecto no cuentan", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const provider = yield* Provider.Service
          const actual = yield* provider.getModel(ref.providerID, ref.modelID)
          const vacia = Respaldo.resolutor({ config: TestConfig.make({ get: () => Effect.succeed({}), getGlobal: () => Effect.succeed({}) }), provider })
          const ids = (r: Respaldo.Candidatos) => r.modelos.map((m) => `${m.providerID}/${m.id}`)
          const antes = process.env.OPENCODE_CONFIG_CONTENT
          try {
            process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ respaldo: { modelos: ["test/free-b"] } })
            expect(ids(yield* vacia(actual))).toEqual(["test/free-b"])
            // coste cero y mismo proveedor se siguen exigiendo con la fuente en línea
            process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ respaldo: { modelos: ["test/pago", "otro/otro-free"] } })
            expect(ids(yield* vacia(actual))).toEqual([])
            process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ respaldo: { modelos: ["otro/otro-free"], otro_proveedor: true } })
            expect(ids(yield* vacia(actual))).toEqual(["otro/otro-free"])
            // JSON roto, sin respaldo, o un arreglo: apagado (no truena)
            for (const malo of ["{no es json", "{}", "[]", '{"respaldo":"test/free-b"}', '{"respaldo":{"modelos":"test/free-b"}}'])
              {
                process.env.OPENCODE_CONFIG_CONTENT = malo
                expect(ids(yield* vacia(actual))).toEqual([])
              }
            // con comentarios y coma final (JSONC) también se lee
            process.env.OPENCODE_CONFIG_CONTENT = '{ // c\n "respaldo": { "modelos": ["test/free-b",], }, }'
            expect(ids(yield* vacia(actual))).toEqual(["test/free-b"])
            // el interruptor LAZUNOX_RESPALDO=0 sigue mandando
            process.env.LAZUNOX_RESPALDO = "0"
            expect(ids(yield* vacia(actual))).toEqual([])
            delete process.env.LAZUNOX_RESPALDO
            // la lista en línea manda sobre la global, y `otro_proveedor` viene de la MISMA fuente que la lista
            process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ respaldo: { modelos: ["test/free-c"] } })
            const conGlobal = Respaldo.resolutor({
              config: TestConfig.make({ getGlobal: () => Effect.succeed(global({ modelos: ["otro/otro-free"], otro_proveedor: true })) }),
              provider,
            })
            expect(ids(yield* conGlobal(actual))).toEqual(["test/free-c"])
            // sin lista utilizable en línea, queda la global
            process.env.OPENCODE_CONFIG_CONTENT = "{}"
            expect(ids(yield* conGlobal(actual))).toEqual(["otro/otro-free"])
          } finally {
            if (antes === undefined) delete process.env.OPENCODE_CONFIG_CONTENT
            else process.env.OPENCODE_CONFIG_CONTENT = antes
            delete process.env.LAZUNOX_RESPALDO
          }
        }),
      { config: cfgProveedores },
    ),
  )

  it.live("la configuración del proyecto se ignora (aunque traiga un respaldo válido) y el interruptor LAZUNOX_RESPALDO=0 lo apaga", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const provider = yield* Provider.Service
          const actual = yield* provider.getModel(ref.providerID, ref.modelID)
          const hostil = global({ modelos: ["test/free-b"], otro_proveedor: true })
          const r = Respaldo.resolutor({ config: TestConfig.make({ get: () => Effect.succeed(hostil), getGlobal: () => Effect.succeed({}) }), provider })
          expect((yield* r(actual)).modelos).toEqual([])
          const g = Respaldo.resolutor({ config: TestConfig.make({ getGlobal: () => Effect.succeed(hostil) }), provider })
          expect((yield* g(actual)).modelos.length).toBe(1)
          process.env.LAZUNOX_RESPALDO = "0"
          expect((yield* g(actual)).modelos).toEqual([])
        }),
      { config: cfgProveedores },
    ),
  )
})

describe("respaldo (procesador)", () => {
  it.live("una caída después de una herramienta no repite el paso ni con el modelo de respaldo", () => {
    reiniciar()
    porModelo = {
      "test-model": () =>
        Stream.make(
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolInputStart({ id: "call-1", name: "guardar" }),
          LLMEvent.toolInputEnd({ id: "call-1", name: "guardar" }),
          LLMEvent.toolCall({ id: "call-1", name: "guardar", input: {}, providerExecuted: true }),
          LLMEvent.toolResult({
            id: "call-1",
            name: "guardar",
            result: { type: "text", value: "listo" },
            providerExecuted: true,
          }),
        ).pipe(Stream.concat(Stream.fail(caida()))),
    }
    return provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const { paso } = yield* preparar(dir, global({ modelos: ["test/free-b"] }))
          const r = yield* paso()
          expect(r.resultado).toBe("stop")
          expect(r.msg.error?.name).toBe("APIError")
          expect(r.parts.filter((p) => p.type === "tool" && p.state.status === "completed")).toHaveLength(1)
          expect(llamadas).toEqual(["test/test-model"])
          expect(avisos(r.parts)).toHaveLength(0)
        }),
      { config: cfgProveedores },
    )
  })

  it.live("dos modelos caídos comparten los cinco reintentos automáticos del paso", () => {
    reiniciar()
    porModelo = { "test-model": falla(caida), "free-b": falla(caida) }
    return provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const { paso } = yield* preparar(dir, global({ modelos: ["test/free-b"] }))
          const r = yield* paso()
          expect(r.resultado).toBe("stop")
          expect(llamadas.filter((l) => l === "test/test-model")).toHaveLength(6)
          expect(llamadas.filter((l) => l === "test/free-b")).toHaveLength(1)
          expect(avisos(r.parts)).toHaveLength(0)
        }),
      { config: cfgProveedores },
    )
  })

  it.live("cuota agotada: sin esperar, el paso se hace con el respaldo gratuito y se avisa", () => {
    reiniciar()
    porModelo = { "test-model": falla(cuotaAgotada), "free-b": bien("respuesta del respaldo") }
    return provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const { paso } = yield* preparar(dir, global({ modelos: ["test/free-b"] }))
          const r = yield* paso()
          expect(r.resultado).toBe("continue")
          expect(r.msg.error).toBeUndefined()
          expect(llamadas).toEqual(["test/test-model", "test/free-b"])
          expect(limites).toEqual([false, true])
          expect(r.parts.some((p) => p.type === "text" && p.text === "respuesta del respaldo")).toBe(true)
          const [aviso] = avisos(r.parts)
          expect(aviso.text).toBe("El modelo test/test-model no respondió; este turno se hizo con test/free-b.")
          expect(aviso.metadata.lazunox_respaldo).toEqual({ de: "test/test-model", a: "test/free-b", motivo: "cuota" })
          expect(String(r.msg.modelID)).toBe("free-b")
        }),
      { config: cfgProveedores },
    )
  })

  it.live("modelo caído (5xx): agota los reintentos normales y luego usa el respaldo", () => {
    reiniciar()
    porModelo = { "test-model": falla(caida), "free-b": bien("ok") }
    return provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const { paso } = yield* preparar(dir, global({ modelos: ["test/free-b"] }))
          const r = yield* paso()
          expect(r.resultado).toBe("continue")
          expect(llamadas.filter((l) => l === "test/test-model").length).toBe(SessionRetry.RETRY_MAX_RETRIES + 1)
          expect(llamadas.filter((l) => l === "test/free-b").length).toBe(1)
          expect(avisos(r.parts)[0].metadata.lazunox_respaldo.motivo).toBe("sobrecarga")
        }),
      { config: cfgProveedores },
    )
  })

  it.live("sin respaldo configurado la cuota termina enseguida con su mensaje y acción (una llamada, sin aviso)", () => {
    reiniciar()
    porModelo = { "test-model": falla(cuotaAgotada), "free-b": bien("no debe usarse") }
    return provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const { paso } = yield* preparar(dir, {})
          const r = yield* paso().pipe(Effect.timeout("2 seconds"))
          expect(r.resultado).toBe("stop")
          expect(r.msg.error).toMatchObject({ name: "APIError", data: { message: SessionRetry.GO_UPSELL_MESSAGE, action: { reason: "free_tier_limit" }, isRetryable: false } })
          expect(avisos(r.parts)).toHaveLength(0)
          expect(llamadas).toEqual(["test/test-model"])
        }),
      { config: cfgProveedores },
    )
  })

  it.live("modelo de pago, o de otro proveedor sin consentimiento: no se conmuta y queda el error", () => {
    reiniciar()
    porModelo = { "test-model": falla(cuotaAgotada), pago: bien("no"), "otro-free": bien("no"), "otro-pago": bien("no") }
    return provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const { paso } = yield* preparar(dir, global({ modelos: ["test/pago", "otro/otro-free", "otro/otro-pago"] }))
          const r = yield* paso({}, { tool: "computer_screenshot" }).pipe(Effect.timeout("2 seconds"))
          expect(r.resultado).toBe("stop")
          expect(r.msg.error?.name).toBe("APIError")
          expect(llamadas).toEqual(["test/test-model"]) // ningún candidato válido: se comporta como sin respaldo
        }),
      { config: cfgVisual },
    )
  })

  it.live("otro proveedor gratuito con consentimiento explícito sí se usa", () => {
    reiniciar()
    let originales: LLM.StreamInput["messages"] | undefined
    porModelo = {
      "test-model": (input) => {
        originales = input.messages
        return Stream.fail(cuotaAgotada())
      },
      "otro-free": (input) => {
        expect(input.messages === originales).toBe(true)
        expect(input.freeOnly).toBe(true)
        return bien("desde otro")(input)
      },
    }
    return provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const { paso } = yield* preparar(dir, global({ modelos: ["otro/otro-free"], otro_proveedor: true }))
          const r = yield* paso({}, { tool: "computer_screenshot" })
          expect(r.resultado).toBe("continue")
          expect(llamadas).toEqual(["test/test-model", "otro/otro-free"])
          expect(avisos(r.parts)[0].metadata.lazunox_respaldo.a).toBe("otro/otro-free")
          expect(String(r.msg.providerID)).toBe("otro")
        }),
      { config: cfgVisual },
    )
  })

  it.live("la configuración del proyecto se ignora: con un respaldo solo en el proyecto no se conmuta", () => {
    reiniciar()
    porModelo = { "test-model": falla(cuotaAgotada), "free-b": bien("no") }
    return provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const { paso } = yield* preparar(dir, {}, global({ modelos: ["test/free-b"], otro_proveedor: true }))
          const r = yield* paso().pipe(Effect.timeout("2 seconds"))
          expect(r.resultado).toBe("stop")
          expect(r.msg.error).toMatchObject({ name: "APIError", data: { isRetryable: false } })
          expect(llamadas).toEqual(["test/test-model"])
        }),
      { config: cfgProveedores },
    )
  })

  it.live("sin bucle: cada respaldo agotado se prueba una vez, sin anuncio ni selección para el paso siguiente", () => {
    reiniciar()
    porModelo = {
      "test-model": falla(cuotaAgotada),
      "free-b": falla(cuotaAgotada),
      "free-c": falla(cuotaAgotada),
      "free-d": falla(cuotaAgotada),
    }
    return provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const { paso } = yield* preparar(dir, global({ modelos: ["test/free-b", "test/free-c", "test/free-d"] }))
          const r = yield* paso()
          expect(r.resultado).toBe("stop")
          expect(llamadas).toEqual(["test/test-model", "test/free-b", "test/free-c", "test/free-d"])
          expect(Respaldo.modeloVigente(r.msg.sessionID, r.msg.parentID)).toBeUndefined()
          expect(r.msg.error).toMatchObject({
            name: "APIError",
            data: {
              message: SessionRetry.GO_UPSELL_MESSAGE,
              action: { reason: "free_tier_limit" },
              isRetryable: false,
            },
          })
          expect(avisos(r.parts)).toEqual([]) // no se afirma «se hizo con Y» si Y tampoco respondió
        }),
      { config: cfgProveedores },
    )
  })

  it.live("con herramientas omite el modelo de texto y conserva solo el respaldo que respondió tras la cuota", () => {
    reiniciar()
    porModelo = { "test-model": falla(cuotaAgotada), "free-b": falla(cuotaAgotada), "free-c": bien("respuesta") }
    return provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const { paso } = yield* preparar(dir, global({ modelos: ["test/texto", "test/free-b", "test/free-c"] }))
          const tools = { video_cuadros: { inputSchema: jsonSchema({ type: "object", properties: {} }) } }
          const a = yield* paso(tools)
          expect(a.resultado).toBe("continue")
          expect(avisos(a.parts)).toHaveLength(1)
          expect(avisos(a.parts)[0].metadata.lazunox_respaldo).toEqual({
            de: "test/test-model",
            a: "test/free-c",
            motivo: "cuota",
          })
          const b = yield* paso(tools)
          expect(llamadas).toEqual(["test/test-model", "test/free-b", "test/free-c", "test/free-c"])
          expect(avisos(b.parts)).toEqual([])
          expect(String(b.msg.modelID)).toBe("free-c")
        }),
      { config: cfgProveedores },
    )
  })

  it.live("tras un fallo de todos los respaldos respeta la pausa sin bloquear la elección principal", () => {
    reiniciar()
    porModelo = { "test-model": falla(cuotaAgotada), "free-b": falla(cuotaAgotada), "free-c": falla(cuotaAgotada) }
    return provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const { paso } = yield* preparar(dir, global({ modelos: ["test/free-b", "test/free-c"] }))
          expect((yield* paso()).resultado).toBe("stop")
          expect((yield* paso()).resultado).toBe("stop")
          expect(llamadas).toEqual(["test/test-model", "test/free-b", "test/free-c", "test/test-model"])
        }),
      { config: cfgProveedores },
    )
  })

  it.live("con permiso de otro proveedor no redistribuye la conversación a un tercer servicio", () => {
    reiniciar()
    porModelo = { "test-model": falla(cuotaAgotada), "otro-free": falla(cuotaAgotada), "free-z": bien("no") }
    return provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const { paso } = yield* preparar(dir, global({ modelos: ["otro/otro-free", "tercero/free-z"], otro_proveedor: true }))
          expect((yield* paso()).resultado).toBe("stop")
          expect(llamadas).toEqual(["test/test-model", "otro/otro-free"])
        }),
      { config: { provider: { ...cfgProveedores.provider, tercero: proveedor("tercero", { "free-z": modelo("free-z", { input: 0, output: 0 }) }) } } },
    )
  })

  for (const [caso, respuesta] of [
    ["autenticación", falla(noAutorizado)],
    [
      "salida parcial",
      () =>
        Stream.make(LLMEvent.textStart({ id: "t" }), LLMEvent.textDelta({ id: "t", text: "ya empecé" })).pipe(
          Stream.concat(Stream.fail(cuotaAgotada())),
        ),
    ],
    [
      "herramienta iniciada",
      () =>
        Stream.make(LLMEvent.toolInputStart({ id: "x", name: "guardar" })).pipe(
          Stream.concat(Stream.fail(cuotaAgotada())),
        ),
    ],
  ] as const) {
    it.live(`detiene la lista de respaldos ante ${caso}`, () => {
      reiniciar()
      porModelo = { "test-model": falla(cuotaAgotada), "free-b": respuesta, "free-c": bien("no debe usarse") }
      return provideTmpdirInstance(
        (dir) =>
          Effect.gen(function* () {
            const { paso } = yield* preparar(dir, global({ modelos: ["test/free-b", "test/free-c"] }))
            const r = yield* paso()
            expect(r.resultado).toBe("stop")
            expect(llamadas).toEqual(["test/test-model", "test/free-b"])
            expect(avisos(r.parts)).toEqual([])
          }),
        { config: cfgProveedores },
      )
    })
  }

  it.live("un error que no es caída ni cuota (401) no conmuta", () => {
    reiniciar()
    porModelo = { "test-model": falla(noAutorizado), "free-b": bien("no") }
    return provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const { paso } = yield* preparar(dir, global({ modelos: ["test/free-b"] }))
          const r = yield* paso()
          expect(r.resultado).toBe("stop")
          expect(llamadas).toEqual(["test/test-model"])
          expect(avisos(r.parts)).toEqual([])
        }),
      { config: cfgProveedores },
    )
  })

  it.live("dura un turno: el paso siguiente del mismo turno sigue con el respaldo sin volver al caído y sin segundo aviso", () => {
    reiniciar()
    porModelo = { "test-model": falla(cuotaAgotada), "free-b": bien("ok") }
    return provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const { paso } = yield* preparar(dir, global({ modelos: ["test/free-b"] }))
          const a = yield* paso()
          expect(avisos(a.parts).length).toBe(1)
          const b = yield* paso()
          expect(llamadas).toEqual(["test/test-model", "test/free-b", "test/free-b"])
          expect(b.resultado).toBe("continue")
          expect(avisos(b.parts)).toEqual([])
          expect(String(b.msg.modelID)).toBe("free-b")
        }),
      { config: cfgProveedores },
    )
  })

  const muchos = {
    provider: {
      test: proveedor("test", Object.fromEntries(
        ["test-model", "g1", "g2", "g3", "g4", "g5", "g6"].map((id) => [id, modelo(id, { input: 0, output: 0 })]),
      )),
    },
  }

  it.live("automático: un rechazo por cuota no gasta intentos; se llega al primer modelo gratuito que responda", () => {
    reiniciar()
    porModelo = Object.fromEntries(["test-model", "g1", "g2", "g3", "g4", "g5"].map((id) => [id, falla(cuotaAgotada)]))
    porModelo.g6 = bien("desde g6")
    return provideTmpdirInstance(
      (dir) =>
        conEnLinea(
          { respaldo: { automatico: true } },
          Effect.gen(function* () {
            const { paso } = yield* preparar(dir, {})
            const r = yield* paso()
            expect(r.resultado).toBe("continue")
            expect(llamadas).toEqual(["test-model", "g1", "g2", "g3", "g4", "g5", "g6"].map((id) => `test/${id}`))
            expect(limites.slice(1).every(Boolean)).toBe(true)
            expect(avisos(r.parts)[0].metadata.lazunox_respaldo).toEqual({ de: "test/test-model", a: "test/g6", motivo: "cuota" })
          }),
        ),
      { config: muchos },
    )
  })

  it.live("automático: la lista tiene tope y la captura sube los modelos visuales antes de aplicarlo", () => {
    const ids = Array.from({ length: Respaldo.MAX_AUTOMATICOS + 3 }, (_, i) => `h${i}`)
    const modelos: Record<string, any> = Object.fromEntries(["test-model", ...ids].map((id) => [id, modelo(id, { input: 0, output: 0 })]))
    const ultimo = ids.at(-1)!
    modelos[ultimo] = { ...modelos[ultimo], ...modalidadVisual }
    return provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const provider = yield* Provider.Service
          const actual = yield* provider.getModel(ref.providerID, ref.modelID)
          const r = Respaldo.resolutor({ config: TestConfig.make({ getGlobal: () => Effect.succeed({}) }), provider })
          const automatico = { respaldo: { automatico: true, preferencia: ids } }
          const normal = (yield* conEnLinea(automatico, r(actual))).modelos.map((m) => String(m.id))
          expect(normal).toEqual(ids.slice(0, Respaldo.MAX_AUTOMATICOS))
          const captura = (yield* conEnLinea(automatico, r(actual, { captura: true }))).modelos.map((m) => String(m.id))
          expect(captura).toEqual([ultimo, ...ids.slice(0, Respaldo.MAX_AUTOMATICOS - 1)])
        }),
      { config: { provider: { test: proveedor("test", modelos) } } },
    )
  })

  it.live("automático: los respaldos caídos siguen limitados a tres por turno", () => {
    reiniciar()
    porModelo = Object.fromEntries(["g1", "g2", "g3", "g4", "g5", "g6"].map((id) => [id, falla(caida)]))
    porModelo["test-model"] = falla(cuotaAgotada)
    porModelo.g1 = falla(cuotaAgotada)
    return provideTmpdirInstance(
      (dir) =>
        conEnLinea(
          { respaldo: { automatico: true } },
          Effect.gen(function* () {
            const { paso } = yield* preparar(dir, {})
            const r = yield* paso()
            expect(r.resultado).toBe("stop")
            expect([...new Set(llamadas)]).toEqual(["test/test-model", "test/g1", "test/g2", "test/g3", "test/g4"])
          }),
        ),
      { config: muchos },
    )
  })

  it.live("automático (lo que escribe la app por defecto): la cuota pasa al primero de la preferencia, con aviso", () => {
    reiniciar()
    porModelo = { "test-model": falla(cuotaAgotada), "free-c": bien("desde free-c") }
    return provideTmpdirInstance(
      (dir) =>
        conEnLinea(
          { respaldo: { automatico: true, preferencia: ["free-c", "free-b"] } },
          Effect.gen(function* () {
            const { paso } = yield* preparar(dir, {})
            const r = yield* paso()
            expect(r.resultado).toBe("continue")
            expect(llamadas).toEqual(["test/test-model", "test/free-c"])
            expect(avisos(r.parts)[0].metadata.lazunox_respaldo).toEqual({ de: "test/test-model", a: "test/free-c", motivo: "cuota" })
          }),
        ),
      { config: cfgProveedores },
    )
  })

  for (const captura of [
    { tool: "computer_screenshot" },
    { tool: "mcp_call", input: { tool: "computer_app_screenshot" } },
  ]) {
    it.live(`automático: ${captura.tool} prioriza el respaldo visual y se mantiene al desaparecer la captura`, () => {
      reiniciar()
      porModelo = { "test-model": falla(cuotaAgotada), "vision-a": bien("desde visión") }
      return provideTmpdirInstance(
        (dir) =>
          conEnLinea(
            { respaldo: { automatico: true, preferencia: ["free-b", "free-c", "free-d", "vision-a"] } },
            Effect.gen(function* () {
              const { paso } = yield* preparar(dir, {})
              const primero = yield* paso({}, captura)
              expect(primero.resultado).toBe("continue")
              expect(avisos(primero.parts)[0].metadata.lazunox_respaldo.a).toBe("test/vision-a")
              const siguiente = yield* paso()
              expect(siguiente.resultado).toBe("continue")
              expect(avisos(siguiente.parts)).toHaveLength(0)
              expect(llamadas).toEqual(["test/test-model", "test/vision-a", "test/vision-a"])
            }),
          ),
        { config: cfgVisual },
      )
    })
  }

  it.live("automático: video, captura compactada o datos vacíos conservan la preferencia general", () => {
    return provideTmpdirInstance(
      (dir) =>
        conEnLinea(
          { respaldo: { automatico: true, preferencia: ["free-b", "vision-a"] } },
          Effect.gen(function* () {
            for (const fuente of [
              { tool: "video_cuadros" },
              { tool: "computer_screenshot", compacted: 3 },
              { tool: "computer_screenshot", url: "data:image/png;base64," },
            ]) {
              reiniciar()
              porModelo = { "test-model": falla(cuotaAgotada), "free-b": bien("desde texto") }
              const { paso } = yield* preparar(dir, {})
              const resultado = yield* paso({}, fuente)
              expect(resultado.resultado).toBe("continue")
              expect(llamadas).toEqual(["test/test-model", "test/free-b"])
            }
          }),
        ),
      { config: cfgVisual },
    )
  })

  it.live("sin respuesta: un modelo que no emite nada se corta al vencer la espera y pasa al respaldo sin reintentarlo", () => {
    reiniciar()
    process.env.LAZUNOX_RESPALDO_ESPERA_S = "1"
    porModelo = { "test-model": () => Stream.never, "free-b": bien("desde free-b") }
    return provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const { paso } = yield* preparar(dir, global({ modelos: ["test/free-b"] }))
          const r = yield* paso().pipe(Effect.timeout("10 seconds"))
          expect(r.resultado).toBe("continue")
          expect(llamadas).toEqual(["test/test-model", "test/free-b"])
          expect(r.parts.some((p) => p.type === "text" && p.text === "desde free-b")).toBe(true)
          expect(avisos(r.parts)[0].metadata.lazunox_respaldo.motivo).toBe("sin-respuesta")
        }),
      { config: cfgProveedores },
    )
  })

  it.live("sin respuesta: no corta un paso que ya empezó (texto o llamada) aunque luego tarde más que la espera", () => {
    reiniciar()
    process.env.LAZUNOX_RESPALDO_ESPERA_S = "1"
    const lento = (primero: LLMEvent[]): Comportamiento => () =>
      Stream.fromIterable(primero).pipe(
        Stream.concat(Stream.fromEffect(Effect.sleep("2500 millis")).pipe(Stream.drain)),
        Stream.concat(
          Stream.make(
            LLMEvent.textStart({ id: "t2" }),
            LLMEvent.textDelta({ id: "t2", text: "fin" }),
            LLMEvent.textEnd({ id: "t2" }),
            LLMEvent.stepFinish({ index: 0, reason: "stop" }),
            LLMEvent.finish({ reason: "stop" }),
          ),
        ),
      )
    return provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const { paso } = yield* preparar(dir, global({ modelos: ["test/free-b"] }))
          for (const primero of [
            [LLMEvent.stepStart({ index: 0 }), LLMEvent.textStart({ id: "t" }), LLMEvent.textDelta({ id: "t", text: "empiezo" }), LLMEvent.textEnd({ id: "t" })],
            [LLMEvent.stepStart({ index: 0 }), LLMEvent.reasoningStart({ id: "r" }), LLMEvent.reasoningDelta({ id: "r", text: "pienso" })],
          ]) {
            llamadas = []
            porModelo = { "test-model": lento(primero), "free-b": bien("no debe usarse") }
            const r = yield* paso()
            expect(r.resultado).toBe("continue")
            expect(llamadas).toEqual(["test/test-model"])
            expect(avisos(r.parts)).toEqual([])
          }
        }),
      { config: cfgProveedores },
    )
  })

  it.live("sin respaldo configurado no hay vigía: un modelo callado no se corta (queda el tope de red de siempre)", () => {
    reiniciar()
    process.env.LAZUNOX_RESPALDO_ESPERA_S = "1"
    porModelo = { "test-model": () => Stream.never }
    return provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const { paso } = yield* preparar(dir, {})
          const r = yield* paso().pipe(Effect.timeoutOption("3 seconds"))
          expect(r._tag).toBe("None")
          expect(llamadas).toEqual(["test/test-model"])
        }),
      { config: cfgProveedores },
    )
  })

  it.live("un respaldo que también calla o cae deja paso al siguiente de la lista", () => {
    reiniciar()
    process.env.LAZUNOX_RESPALDO_ESPERA_S = "1"
    porModelo = { "test-model": falla(cuotaAgotada), "free-b": () => Stream.never, "free-c": bien("desde free-c") }
    return provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const { paso } = yield* preparar(dir, global({ modelos: ["test/free-b", "test/free-c"] }))
          const r = yield* paso().pipe(Effect.timeout("10 seconds"))
          expect(r.resultado).toBe("continue")
          expect(llamadas).toEqual(["test/test-model", "test/free-b", "test/free-c"])
          expect(avisos(r.parts)[0].metadata.lazunox_respaldo).toEqual({ de: "test/test-model", a: "test/free-c", motivo: "cuota" })
        }),
      { config: cfgProveedores },
    )
  })

  it.live("el error final dice si se probó el respaldo («agotado» + modelos) o si no había candidato («sin-candidatos»)", () => {
    reiniciar()
    porModelo = { "test-model": falla(cuotaAgotada), "free-b": falla(cuotaAgotada) }
    const meta = (msg: SessionV1.Assistant) => (msg.error?.data as { metadata?: Record<string, string> }).metadata
    return provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const a = yield* (yield* preparar(dir, global({ modelos: ["test/free-b"] }))).paso()
          expect(a.msg.error).toMatchObject({ name: "APIError", data: { message: SessionRetry.GO_UPSELL_MESSAGE, action: { reason: "free_tier_limit" } } })
          expect(meta(a.msg)).toMatchObject({ lazunox_respaldo: "agotado", lazunox_respaldo_modelos: "test/free-b" })
          Respaldo.olvidar()
          const b = yield* (yield* preparar(dir, global({ modelos: ["test/pago"] }))).paso()
          expect(meta(b.msg)).toMatchObject({ lazunox_respaldo: "sin-candidatos" })
          expect(meta(b.msg)?.lazunox_respaldo_modelos).toBeUndefined()
          Respaldo.olvidar()
          const c = yield* (yield* preparar(dir, {})).paso()
          expect(meta(c.msg)?.lazunox_respaldo).toBeUndefined() // apagado: no se afirma nada
        }),
      { config: cfgProveedores },
    )
  })
})
