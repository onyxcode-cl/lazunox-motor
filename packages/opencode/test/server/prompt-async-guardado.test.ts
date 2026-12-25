// `prompt_async` confirma con 204 solo lo que ya está guardado. Sin modelo configurado el turno falla después: aquí se mira la confirmación.
import { afterEach, expect } from "bun:test"
import { Effect, Schema } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { MessageID } from "@/session/schema"
import { Session } from "@/session/session"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { httpApiLayer, requestInDirectory } from "./httpapi-layer"

const it = testEffect(LayerNode.compile(Session.node))
afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

const preparar = Effect.fnUntraced(function* () {
  const { directory } = yield* TestInstance
  const sessions = yield* Session.Service
  const { id } = yield* sessions.create({})
  const enviar = (sessionID: string, body: unknown, ruta = "prompt_async") =>
    requestInDirectory(`/session/${sessionID}/${ruta}`, directory, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  const guardados = (sessionID = id) =>
    sessions
      .messages({ sessionID })
      .pipe(Effect.map((todos) => todos.filter((m): m is SessionV1.WithParts & { info: SessionV1.User } => m.info.role === "user")))
  return { directory, sessions, id, enviar, guardados }
})
const Rechazo = Schema.Struct({ name: Schema.String, data: Schema.Struct({ message: Schema.String }) })
const texto = (text: string) => ({ parts: [{ type: "text", text }] })

it.instance("al llegar el 204 el pedido ya está guardado, y repetirlo no lo duplica", () =>
  Effect.gen(function* () {
    const { id, enviar, guardados } = yield* preparar()
    const envio = { ...texto("Hazlo"), messageID: MessageID.ascending(), tools: { webfetch: false } }
    expect((yield* enviar(id, envio)).status).toBe(204)
    const primero = yield* guardados()
    expect(primero).toHaveLength(1)
    expect(primero[0]!.info).toMatchObject({ id: envio.messageID, tools: { webfetch: false } })
    expect((yield* enviar(id, envio)).status).toBe(204)
    expect(yield* guardados()).toHaveLength(1)
  }).pipe(Effect.provide(httpApiLayer)),
)

it.instance("lo que no se pudo guardar no se confirma y dice por qué", () =>
  Effect.gen(function* () {
    const { directory, sessions, id, enviar, guardados } = yield* preparar()
    const otra = yield* sessions.create({})
    const messageID = MessageID.ascending()
    expect((yield* enviar(otra.id, { ...texto("Suyo"), messageID })).status).toBe(204)
    const archivo = { type: "file", mime: "text/plain", filename: "falta.txt" }
    const casos = [
      { body: { ...texto("Mío"), messageID }, status: 409, dice: "ya pertenece a otro" },
      // `message` ya respondía a esto con el error interno genérico y sigue igual.
      { body: { ...texto("Mío"), agent: "no-existe" }, status: 400, dice: "no-existe", rutas: ["prompt_async"] },
      {
        body: {
          parts: [
            {
              ...archivo,
              url: "prueba://nada",
              source: { type: "resource", clientName: "nadie", uri: "prueba://nada", text: { value: "", start: 0, end: 0 } },
            },
          ],
        },
        status: 400,
        dice: "falta.txt",
      },
    ]
    for (const caso of casos)
      for (const ruta of caso.rutas ?? ["prompt_async", "message"]) {
        const res = yield* enviar(id, caso.body, ruta)
        expect([ruta, res.status]).toEqual([ruta, caso.status])
        const error = Schema.decodeUnknownSync(Rechazo)(yield* res.json)
        expect(error.data.message).toContain(caso.dice)
        expect(error.data.message).not.toContain(directory)
      }
    expect(yield* guardados()).toHaveLength(0)
  }).pipe(Effect.provide(httpApiLayer)),
)
