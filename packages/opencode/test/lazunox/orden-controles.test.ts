import { expect, spyOn } from "bun:test"
import { Effect, Exit, Fiber } from "effect"
import { ChildProcessSpawner } from "effect/unstable/process"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { PedidoGuardado } from "@/session/pedido-guardado"
import { Agent } from "@/agent/agent"
import { SessionPrompt } from "@/session/prompt"
import { SessionRevert } from "@/session/revert"
import { MessageID } from "@/session/schema"
import { Session } from "@/session/session"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { raizSinServidor, reemplazos } from "./bucle-util"
import { assistantMsg, ref, userMsg } from "./compactacion-util"
import { compuerta, contenido, mensajes } from "./pedidos-util"

const it = testEffect(LayerNode.compile(raizSinServidor, reemplazos))
const command = "echo comprobacion"

const preparar = Effect.fnUntraced(function* () {
  const sessions = yield* Session.Service
  const prompt = yield* SessionPrompt.Service
  const revert = yield* SessionRevert.Service
  const procesos = yield* ChildProcessSpawner.ChildProcessSpawner
  const { id: sessionID } = yield* sessions.create({ title: "Orden tras recorte" })
  const primero = yield* userMsg(sessionID, "Prefijo")
  yield* assistantMsg(sessionID, primero.id, { text: "Respuesta conservada" })
  const original = yield* userMsg(sessionID, "Original")
  yield* assistantMsg(sessionID, original.id, { text: "Respuesta sustituida" })
  const antes = yield* mensajes(sessionID)
  expect(antes.map(contenido)).toEqual(["Prefijo", "Respuesta conservada", "Original", "Respuesta sustituida"])
  const recorte = yield* revert.revert({ sessionID, messageID: original.id })
  expect(recorte.revert?.messageID).toBe(original.id)
  return { sessions, prompt, procesos, sessionID, primero, antes, recorte }
})

it.instance(
  "una orden con el ID de un mensaje del prefijo devuelve 409 sin lanzar procesos ni consolidar el recorte",
  () =>
    Effect.gen(function* () {
      const { sessions, prompt, procesos, sessionID, primero, antes, recorte } = yield* preparar()
      let lanzamientos = 0
      const salida = yield* Effect.acquireUseRelease(
        Effect.sync(() =>
          spyOn(procesos, "spawn").mockImplementation(() => {
            lanzamientos++
            return Effect.die(new Error("Una orden rechazada no debe iniciar procesos"))
          }),
        ),
        () =>
          prompt
            .shell({ sessionID, messageID: primero.id, agent: "build", model: ref, command })
            .pipe(Effect.orDie, Effect.exit),
        (espia) => Effect.sync(() => espia.mockRestore()),
      )
      const estado = Exit.isFailure(salida) && PedidoGuardado.rechazo(salida.cause).status
      const marca = (yield* sessions.get(sessionID)).revert
      const historial = yield* mensajes(sessionID)
      expect({ estado, lanzamientos, marca, historial }).toEqual({
        estado: 409,
        lanzamientos: 0,
        marca: recorte.revert,
        historial: antes,
      })
    }),
)

it.instance("una orden admitida sustituye el tramo una vez y conserva el prefijo, el pedido y la salida", () =>
  Effect.gen(function* () {
    const { sessions, prompt, procesos, sessionID, antes } = yield* preparar()
    const { directory } = yield* TestInstance
    const messageID = MessageID.ascending()
    const respuesta = yield* Effect.acquireUseRelease(
      Effect.sync(() => spyOn(procesos, "spawn")),
      (espia) =>
        Effect.gen(function* () {
          const mensaje = yield* prompt.shell({ sessionID, messageID, agent: "build", model: ref, command })
          expect(espia).toHaveBeenCalledTimes(1)
          return mensaje
        }),
      (espia) => Effect.sync(() => espia.mockRestore()),
    )
    expect((yield* sessions.get(sessionID)).revert).toBeUndefined()
    const historial = yield* mensajes(sessionID)
    expect(historial).toHaveLength(4)
    expect(historial.slice(0, 2)).toEqual(antes.slice(0, 2))
    const pedido = historial[2]!
    expect(pedido.info).toMatchObject({ id: messageID, sessionID, role: "user" })
    expect(pedido.parts).toHaveLength(1)
    expect(pedido.parts[0]).toMatchObject({
      type: "text",
      synthetic: true,
      text: PedidoGuardado.ORDEN,
      sessionID,
      messageID,
    })
    const salida = historial[3]!
    expect(salida.info).toMatchObject({
      id: respuesta.info.id,
      sessionID,
      role: "assistant",
      parentID: messageID,
      path: { cwd: directory },
    })
    expect(salida.parts).toHaveLength(1)
    expect(salida.parts[0]).toMatchObject({
      id: respuesta.parts[0]!.id,
      type: "tool",
      tool: "bash",
      sessionID,
      messageID: respuesta.info.id,
      state: { status: "completed", input: { command }, output: expect.stringContaining("comprobacion") },
    })
  }),
)

for (const primero of ["orden", "nota"] as const) {
  it.instance(`el mismo recorte se confirma una vez si llega primero la ${primero} y termina después`, () =>
    Effect.gen(function* () {
      const { sessions, prompt, sessionID, antes, recorte } = yield* preparar()
      const agents = yield* Agent.Service
      const get = agents.get
      const pausa = compuerta()
      const borrado = yield* Effect.acquireRelease(
        Effect.sync(() => spyOn(sessions, "clearRevert")),
        (espia) => Effect.sync(() => espia.mockRestore()),
      )
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          spyOn(agents, "get").mockImplementationOnce((nombre) => pausa.parada.pipe(Effect.andThen(get(nombre)))),
        ),
        (espia) => Effect.sync(() => espia.mockRestore()),
      )
      yield* Effect.addFinalizer(() => pausa.abrir)
      const idNota = MessageID.ascending()
      const idOrden = MessageID.ascending()
      const base = { sessionID, model: ref, agent: "build" }
      const orden = prompt.shell({ ...base, messageID: idOrden, command }).pipe(Effect.orDie, Effect.asVoid)
      const nota = prompt
        .admitir({ ...base, noReply: true, messageID: idNota, parts: [{ type: "text", text: "Nota de prueba" }] })
        .pipe(Effect.orDie, Effect.asVoid)
      const pendiente = yield* (primero === "orden" ? orden : nota).pipe(Effect.forkChild({ startImmediately: true }))
      const marca = yield* Effect.gen(function* () {
        yield* pausa.llegada.pipe(Effect.timeout("5 seconds"))
        const actual = (yield* sessions.get(sessionID)).revert
        yield* primero === "orden" ? nota : orden
        return actual
      }).pipe(Effect.ensuring(pausa.abrir))
      yield* Fiber.join(pendiente)
      expect(marca).toEqual(recorte.revert)
      expect(borrado.mock.calls).toEqual([[sessionID]])
      const historial = yield* mensajes(sessionID)
      expect(historial).toHaveLength(5)
      expect(historial.slice(0, 2)).toEqual(antes.slice(0, 2))
      const inicio = primero === "orden" ? 3 : 2
      const otro = historial[primero === "orden" ? 2 : 4]!
      expect(otro.info.id).toBe(idNota)
      expect(contenido(otro)).toBe("Nota de prueba")
      expect(historial[inicio]!.info.id).toBe(idOrden)
      expect(historial[inicio + 1]!.info).toMatchObject({ role: "assistant", parentID: idOrden })
      expect(historial[inicio + 1]!.parts[0]).toMatchObject({ type: "tool", state: { status: "completed" } })
      expect((yield* sessions.get(sessionID)).revert).toBeUndefined()
    }).pipe(Effect.timeout("15 seconds")),
  )
}
