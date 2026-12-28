import { expect, spyOn } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Effect } from "effect"
import { SessionPrompt } from "@/session/prompt"
import { SessionRunState } from "@/session/run-state"
import { MessageID, PartID, type SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { testEffect } from "../lib/effect"
import { raizSinServidor, reemplazos } from "./bucle-util"
import { assistantMsg, userMsg } from "./compactacion-util"

const it = testEffect(LayerNode.compile(raizSinServidor, reemplazos))

// Las lecturas de control quedan fuera del intervalo observado.
const reenviar = (sessionID: SessionID, messageID: MessageID, esperado: MessageID) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const prompt = yield* SessionPrompt.Service
    const turnos = yield* SessionRunState.Service
    const antes = yield* sessions.messages({ sessionID })
    const original = antes.find((m) => m.info.id === esperado)
    if (!original) throw new Error("Falta el mensaje de control")

    yield* Effect.scoped(
      Effect.gen(function* () {
        const lectura = spyOn(sessions, "messages")
        yield* Effect.addFinalizer(() => Effect.sync(() => lectura.mockRestore()))
        const turno = spyOn(turnos, "ensureRunning").mockImplementation(() => Effect.die("Turno inesperado"))
        yield* Effect.addFinalizer(() => Effect.sync(() => turno.mockRestore()))

        const recibido = yield* prompt.prompt({
          sessionID,
          messageID,
          noReply: true,
          agent: "build",
          parts: [{ type: "text", text: "Texto distinto en la retransmisión" }],
        })
        expect(recibido).toEqual(original)
        expect(turno).not.toHaveBeenCalled()
        expect(lectura.mock.calls.filter(([input]) => !input.limit)).toEqual([])
      }),
    )
    expect(yield* sessions.messages({ sessionID })).toEqual(antes)
  })

it.instance("reenviar devuelve la última hija directa con sus partes aunque sea resumen y preceda al usuario", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const { id: sessionID } = yield* sessions.create({ title: "Reenvío con respuesta" })
    const otro = yield* userMsg(sessionID, "Otro pedido")
    const pedido = MessageID.ascending()
    // El último hijo por fecha tiene un ID anterior al del primero.
    const resumen = MessageID.ascending()
    const primera = yield* assistantMsg(sessionID, pedido, { text: "Respuesta inicial" })
    const fecha = primera.time.created
    yield* sessions.updateMessage({ ...primera, id: resumen, summary: true, time: { created: fecha + 1 } })
    for (const text of ["Primera parte del resumen", "Segunda parte del resumen"]) {
      yield* sessions.updatePart({ id: PartID.ascending(), sessionID, messageID: resumen, type: "text", text })
    }
    yield* sessions.updateMessage({ ...otro, id: pedido, time: { created: fecha + 2 } })
    yield* sessions.updatePart({ id: PartID.ascending(), sessionID, messageID: pedido, type: "text", text: "Pedido" })
    const ajena = yield* sessions.updateMessage({
      ...primera,
      id: MessageID.ascending(),
      parentID: otro.id,
      time: { created: fecha + 3 },
    })
    const filas = yield* sessions.messages({ sessionID })
    expect(filas.map((m) => m.info.id)).toEqual([otro.id, primera.id, resumen, pedido, ajena.id])
    expect(filas[2]!.info).toMatchObject({ role: "assistant", parentID: pedido, summary: true })
    expect(filas[2]!.parts).toHaveLength(2)
    yield* reenviar(sessionID, pedido, resumen)
  }),
)

it.instance("reenviar una nota sin hija devuelve el usuario guardado sin cargar el historial completo", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const { id: sessionID } = yield* sessions.create({ title: "Reenvío de nota" })
    const otro = yield* userMsg(sessionID, "Otro pedido")
    yield* assistantMsg(sessionID, otro.id, { text: "Respuesta ajena" })
    const nota = yield* userMsg(sessionID, "Conservar esta nota")
    yield* sessions.updateMessage({ ...nota, noReply: true })
    const ultima = (yield* sessions.messages({ sessionID, limit: 1 }))[0]!
    expect(ultima.info).toMatchObject({ id: nota.id, role: "user", noReply: true })
    expect(ultima.parts).toMatchObject([{ type: "text", text: "Conservar esta nota" }])
    yield* reenviar(sessionID, nota.id, nota.id)
  }),
)
