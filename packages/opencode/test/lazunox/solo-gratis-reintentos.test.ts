// El SDK y la capa del historial repiten la petición sin volver al bucle: la tarifa se comprueba también en esa segunda vez.
import { describe, expect } from "bun:test"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelV2 } from "@opencode-ai/core/model"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Effect, Exit, Layer, Stream } from "effect"
import { Provider } from "@/provider/provider"
import { TestInstance } from "../fixture/fixture"
import type { Agent } from "../../src/agent/agent"
import { LLM } from "../../src/session/llm"
import { MessageID, SessionID } from "../../src/session/schema"
import { testEffect } from "../lib/effect"

const catalogo = (input: number) =>
  ({
    simulado: {
      id: "simulado",
      name: "Simulado",
      env: ["SIMULADO_CLAVE"],
      npm: "@ai-sdk/openai-compatible",
      api: "https://simulado.invalid/v1",
      models: {
        cambia: {
          id: "cambia",
          name: "cambia",
          release_date: "2026-01-01",
          attachment: false,
          reasoning: false,
          temperature: true,
          tool_call: true,
          limit: { context: 100_000, output: 1000 },
          cost: { input, output: 0 },
        },
      },
    },
  }) as unknown as Record<string, ModelsDev.Provider>

const tarifas = { actual: catalogo(0), vigente: true }
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([LLM.node, Provider.node]), [
    [
      ModelsDev.node,
      Layer.succeed(
        ModelsDev.Service,
        ModelsDev.Service.of({
          get: () => Effect.sync(() => tarifas.actual),
          current: () => Effect.sync(() => tarifas.actual),
          refresh: () => Effect.void,
          verified: () => Effect.sync(() => (tarifas.vigente ? tarifas.actual : undefined)),
        }),
      ),
    ],
  ]),
)

const texto = [
  { choices: [{ index: 0, delta: { role: "assistant", content: "listo" }, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
]
  .map(
    (x) =>
      `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "cambia", ...x })}\n\n`,
  )
  .join("")

const enviar = Effect.fnUntraced(function* (freeOnly: boolean, alFallar: () => void) {
  tarifas.actual = catalogo(0)
  tarifas.vigente = true
  let peticiones = 0
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => {
          if (++peticiones > 1)
            return new Response(texto + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
          alFallar()
          return new Response("ocupado", { status: 503, headers: { "retry-after-ms": "1" } })
        },
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  )
  const { directory } = yield* TestInstance
  yield* Effect.promise(() =>
    Bun.write(
      directory + "/opencode.json",
      JSON.stringify({ provider: { simulado: { options: { apiKey: "ficticia", baseURL: `${server.url}v1` } } } }),
    ),
  )
  const provider = yield* Provider.Service
  const model = yield* provider.getModel(ProviderV2.ID.make("simulado"), ModelV2.ID.make("cambia"))
  const sessionID = SessionID.make("ses_reintento")
  const agent: Agent.Info = { name: "build", mode: "primary", options: {}, permission: [] }
  const llm = yield* LLM.Service
  const salida = yield* llm
    .stream({
      user: {
        id: MessageID.make("msg_reintento"),
        sessionID,
        role: "user",
        time: { created: 0 },
        agent: "build",
        model: { providerID: model.providerID, modelID: model.id },
      },
      sessionID,
      model,
      agent,
      system: [],
      messages: [{ role: "user", content: "Hola" }],
      tools: {},
      retries: 2,
      freeOnly,
    })
    .pipe(Stream.runDrain, Effect.exit)
  return { peticiones, salida: Exit.isFailure(salida) ? String(salida.cause) : "bien" }
})

describe("reintentos internos con solo gratis", () => {
  for (const [caso, alFallar, aviso] of [
    ["la tarifa venció", () => void (tarifas.vigente = false), "no pudo actualizar las tarifas"],
    ["el modelo pasó a cobrar", () => void (tarifas.actual = catalogo(3)), "siga siendo gratuito"],
  ] as const) {
    it.instance(`no repite la petición si ${caso}`, () =>
      Effect.gen(function* () {
        const r = yield* enviar(true, alFallar)
        expect(r.peticiones).toBe(1)
        expect(r.salida).toContain(aviso)
      }),
    )
    it.instance(`sin la restricción repite aunque ${caso}`, () =>
      Effect.gen(function* () {
        expect(yield* enviar(false, alFallar)).toEqual({ peticiones: 2, salida: "bien" })
      }),
    )
  }
  it.instance("repite si sigue siendo gratuito", () =>
    Effect.gen(function* () {
      expect(yield* enviar(true, () => {})).toEqual({ peticiones: 2, salida: "bien" })
    }),
  )
})
