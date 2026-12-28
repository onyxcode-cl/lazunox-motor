import { expect, spyOn } from "bun:test"
import { Effect, Exit, Fiber, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Plugin } from "@/plugin"
import { PedidoGuardado } from "@/session/pedido-guardado"
import { SessionPrompt } from "@/session/prompt"
import { SessionRevert } from "@/session/revert"
import { MessageID } from "@/session/schema"
import { Session } from "@/session/session"
import { testEffect } from "../lib/effect"
import { raizSinServidor, reemplazos } from "./bucle-util"
import { assistantMsg, ref, userMsg } from "./compactacion-util"
import { compuerta, contenido, mensajes } from "./pedidos-util"

// Detener únicamente el pedido de esta prueba durante la preparación, antes de guardarlo.
const esperas = new Map<string, ReturnType<typeof compuerta>>()
const plugin = Layer.mock(Plugin.Service)({
  trigger: <Name extends string, Input, Output>(name: Name, input: Input, output: Output) =>
    Effect.gen(function* () {
      if (name !== "chat.message" || !input || typeof input !== "object" || !("messageID" in input)) return output
      const espera = esperas.get(String(input.messageID))
      if (espera) yield* espera.parada
      return output
    }),
  list: () => Effect.succeed([]),
  init: () => Effect.void,
})
const it = testEffect(LayerNode.compile(raizSinServidor, [...reemplazos, [Plugin.node, plugin]]))

const preparar = Effect.fnUntraced(function* () {
  const sessions = yield* Session.Service
  const prompt = yield* SessionPrompt.Service
  const revert = yield* SessionRevert.Service
  const { id: sessionID } = yield* sessions.create({ title: "Edición concurrente" })
  const primero = yield* userMsg(sessionID, "Primero")
  yield* assistantMsg(sessionID, primero.id, { text: "Respuesta anterior" })
  const ultimo = yield* userMsg(sessionID, "Último")
  yield* assistantMsg(sessionID, ultimo.id, { text: "Respuesta posterior" })
  const antes = yield* mensajes(sessionID)
  expect(antes.map(contenido)).toEqual(["Primero", "Respuesta anterior", "Último", "Respuesta posterior"])
  const inicial = yield* revert.revertir({ sessionID, messageID: ultimo.id }, { files: false })
  expect(inicial.session.revert?.messageID).toBe(ultimo.id)
  const messageID = MessageID.ascending()
  const envio: SessionPrompt.PromptInput = {
    sessionID,
    messageID,
    agent: "build",
    model: ref,
    noReply: true,
    parts: [{ type: "text", text: "Reemplazo" }],
  }
  return { sessions, prompt, revert, sessionID, primero, antes, marca: inicial.session.revert, messageID, envio }
})

for (const cambio of ["deshace", "cambia"] as const) {
  it.instance(
    `si se ${cambio} el recorte durante chat.message, la admisión devuelve 409 y respeta la decisión posterior`,
    () =>
      Effect.gen(function* () {
        const { sessions, prompt, revert, sessionID, primero, antes, marca, messageID, envio } = yield* preparar()
        const espera = compuerta()
        esperas.set(messageID, espera)
        yield* Effect.addFinalizer(() => {
          esperas.delete(messageID)
          return espera.abrir
        })
        const intento = yield* prompt.admitir(envio).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
        yield* espera.llegada.pipe(Effect.timeout("10 seconds"))
        const durante = (yield* sessions.get(sessionID)).revert
        const nueva =
          cambio === "deshace"
            ? yield* revert.unrevert({ sessionID })
            : (yield* revert.revertir({ sessionID, messageID: primero.id }, { files: false })).session
        expect(nueva.revert?.messageID).toBe(cambio === "deshace" ? undefined : primero.id)
        yield* espera.abrir
        const salida = yield* Fiber.join(intento)
        expect(Exit.isFailure(salida) && PedidoGuardado.rechazo(salida.cause)).toMatchObject({ status: 409 })
        expect(durante).toEqual(marca)
        expect((yield* sessions.get(sessionID)).revert).toEqual(nueva.revert)
        expect(yield* mensajes(sessionID)).toEqual(antes)
      }).pipe(Effect.timeout("20 seconds")),
  )
}

it.instance("un agente inexistente no confirma el recorte ni elimina el historial", () =>
  Effect.gen(function* () {
    const { sessions, prompt, sessionID, antes, marca, envio } = yield* preparar()
    const agent = "agente-inexistente-prueba-recorte"
    const salida = yield* prompt.admitir({ ...envio, agent }).pipe(Effect.exit)
    expect(Exit.isFailure(salida) && PedidoGuardado.rechazo(salida.cause)).toMatchObject({
      status: 400,
      error: { data: { message: expect.stringContaining(agent) } },
    })
    expect((yield* sessions.get(sessionID)).revert).toEqual(marca)
    expect(yield* mensajes(sessionID)).toEqual(antes)
  }),
)

it.instance(
  "una nota que confirma el mismo recorte se guarda antes que la edición pendiente y ambas se conservan",
  () =>
    Effect.gen(function* () {
      const { sessions, prompt, sessionID, antes, marca, messageID, envio } = yield* preparar()
      const limpiar = spyOn(sessions, "clearRevert")
      yield* Effect.addFinalizer(() => Effect.sync(() => limpiar.mockRestore()))
      const espera = compuerta()
      esperas.set(messageID, espera)
      yield* Effect.addFinalizer(() => {
        esperas.delete(messageID)
        return espera.abrir
      })

      const edicion = yield* prompt.admitir(envio).pipe(Effect.forkChild({ startImmediately: true }))
      yield* espera.llegada.pipe(Effect.timeout("10 seconds"))
      expect((yield* sessions.get(sessionID)).revert).toEqual(marca)
      expect(limpiar).not.toHaveBeenCalled()

      const notaID = MessageID.ascending()
      expect(notaID).not.toBe(messageID)
      const nota = yield* prompt.admitir({
        ...envio,
        messageID: notaID,
        noReply: true,
        parts: [{ type: "text", text: "Nota intermedia" }],
      })
      expect(nota.mensaje.info.id).toBe(notaID)
      expect((yield* sessions.get(sessionID)).revert).toBeUndefined()
      expect(limpiar.mock.calls).toEqual([[sessionID]])
      const intermedio = yield* mensajes(sessionID)
      expect(intermedio.slice(0, 2)).toEqual(antes.slice(0, 2))
      expect(intermedio.slice(2).map((m) => [m.info.id, contenido(m)])).toEqual([[notaID, "Nota intermedia"]])

      yield* espera.abrir
      const admitida = yield* Fiber.join(edicion)
      expect(admitida.mensaje.info.id).toBe(messageID)
      const final = yield* mensajes(sessionID)
      expect(final.slice(0, 3)).toEqual(intermedio)
      expect(final.slice(3).map((m) => [m.info.id, contenido(m)])).toEqual([[messageID, "Reemplazo"]])
      expect((yield* sessions.get(sessionID)).revert).toBeUndefined()
      expect(limpiar.mock.calls).toEqual([[sessionID]])
    }).pipe(Effect.timeout("20 seconds")),
)
