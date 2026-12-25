// «Solo gratis» en el título automático y el juez de objetivo, entrando por la sesión: el primer intento falla con un error reintentable y la
// tarifa cambia antes del segundo.
import { afterEach, describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelV2 } from "@opencode-ai/core/model"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Effect, Layer } from "effect"
import { Session } from "@/session/session"
import { MessageID } from "../../src/session/schema"
import { Objetivo } from "../../src/session/objetivo"
import { SessionPrompt } from "../../src/session/prompt"
import { SoloGratis } from "../../src/session/solo-gratis"
import { TestInstance } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { raizSinServidor, reemplazos } from "./bucle-util"

type Ruta = "titulo" | "juez"
type Precio = { input: number; output: number }

/** `precio` sin definir = el catálogo ya no declara cuánto cuesta. */
const catalogo = (precio?: Precio) =>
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
          ...(precio ? { cost: precio } : {}),
        },
      },
    },
  }) as unknown as Record<string, ModelsDev.Provider>

const GRATIS = { input: 0, output: 0 }
const PAGO = { input: 3, output: 15 }
const tarifas = { actual: catalogo(GRATIS), vigente: true }
const it = testEffect(
  LayerNode.compile(raizSinServidor, [
    ...reemplazos,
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

afterEach(() => Objetivo.reiniciarParaPruebas())

const rutaDe = (cuerpo: string): Ruta | "turno" =>
  cuerpo.includes(Objetivo.MARCA_JUEZ)
    ? "juez"
    : cuerpo.includes("Generate only the final conversation title")
      ? "titulo"
      : "turno"
const RESPUESTA = { titulo: "<title>Contenido de la nota</title>", juez: "CUMPLIDO", turno: "La nota saluda." }

const sse = (content: string) =>
  [
    { choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ]
    .map(
      (x) =>
        `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "cambia", ...x })}\n\n`,
    )
    .join("") + "data: [DONE]\n\n"

const ensayar = Effect.fnUntraced(function* (input: {
  ruta: Ruta
  cambio: () => void
  limite: boolean
  precio?: Precio
}) {
  tarifas.actual = catalogo(input.precio ?? GRATIS)
  tarifas.vigente = true
  const llegadas: string[] = []
  const turno = Promise.withResolvers<void>()
  let fallo = 0
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async (request) => {
          const ruta = rutaDe(await request.text())
          llegadas.push(ruta)
          if (ruta === "turno") turno.resolve()
          if (ruta !== input.ruta || fallo)
            return new Response(sse(RESPUESTA[ruta]), { headers: { "content-type": "text/event-stream" } })
          // El título corre a la vez que el turno, que debe salir antes del cambio.
          await turno.promise
          input.cambio()
          fallo = Date.now()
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
  const prompt = yield* SessionPrompt.Service
  const sessions = yield* Session.Service
  const session = yield* sessions.create(input.ruta === "juez" ? { title: "Con nombre" } : {})
  if (input.ruta === "juez")
    Objetivo.crear(session.id, { condicion: "La nota quedó explicada", tope: 1 }, MessageID.ascending())
  yield* prompt.prompt({
    sessionID: session.id,
    agent: "build",
    model: { providerID: ProviderV2.ID.make("simulado"), modelID: ModelV2.ID.make("cambia") },
    parts: [
      ...(input.limite ? [SoloGratis.marcador()] : []),
      { type: "text", text: "Revisa nota.txt, versión 2, y explica qué contiene (3 puntos)." },
    ],
  })
  // El título termina por su cuenta: se espera a que pase un rato sin que llegue nada desde el fallo.
  yield* pollWithTimeout(
    Effect.sync(() => (fallo && Date.now() - fallo > 700 ? true : undefined)),
    `no se llegó a pedir: ${input.ruta}`,
    "10 seconds",
  )
  return {
    peticiones: llegadas.filter((x) => x === input.ruta).length,
    titulo: (yield* sessions.get(session.id)).title,
    objetivo: Objetivo.obtener(session.id)?.estado,
  }
})

const cambios = [
  ["pasó a cobrar", () => void (tarifas.actual = catalogo(PAGO))],
  ["tiene la tarifa vencida", () => void (tarifas.vigente = false)],
  ["dejó de publicar su precio", () => void (tarifas.actual = catalogo())],
  ["desapareció del catálogo", () => void (tarifas.actual = {})],
] as const

for (const ruta of ["titulo", "juez"] as const) {
  const bien = (r: { titulo: string; objetivo?: string }) =>
    ruta === "titulo" ? r.titulo === "Contenido de la nota" : r.objetivo === "cumplido"

  describe(`solo gratis desde la sesión: ${ruta}`, () => {
    for (const [caso, cambio] of cambios) {
      it.instance(`no repite la petición si el modelo ${caso}`, () =>
        Effect.gen(function* () {
          const r = yield* ensayar({ ruta, cambio, limite: true })
          expect(r.peticiones).toBe(1)
          expect(bien(r)).toBe(false)
        }),
      )
    }
    it.instance("repite si sigue siendo gratuito", () =>
      Effect.gen(function* () {
        const r = yield* ensayar({ ruta, cambio: () => {}, limite: true })
        expect(r.peticiones).toBe(2)
        expect(bien(r)).toBe(true)
      }),
    )
    it.instance("sin el límite repite aunque pase a cobrar", () =>
      Effect.gen(function* () {
        const r = yield* ensayar({ ruta, cambio: cambios[0][1], limite: false })
        expect(r.peticiones).toBe(2)
        expect(bien(r)).toBe(true)
      }),
    )
    it.instance("sin el límite repite con un modelo de pago elegido por la persona", () =>
      Effect.gen(function* () {
        const r = yield* ensayar({ ruta, cambio: () => {}, limite: false, precio: PAGO })
        expect(r.peticiones).toBe(2)
        expect(bien(r)).toBe(true)
      }),
    )
  })
}
