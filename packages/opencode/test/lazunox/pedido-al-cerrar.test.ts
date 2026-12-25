// Lazunox: un pedido real que llega mientras se cierra el turno anterior se contesta una vez, sin que la persona insista, y Detener manda.
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { afterEach, beforeEach, describe, expect, spyOn } from "bun:test"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { Plugin } from "../../src/plugin"
import { Session } from "@/session/session"
import type { SessionID } from "../../src/session/schema"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionRunState } from "../../src/session/run-state"
import { SessionStatus } from "../../src/session/status"
import { testEffect } from "../lib/effect"
import { reply, TestLLMServer } from "../lib/llm-server"
import { raizSinServidor, reemplazos, sesionConPeticion, useServerConfig } from "./bucle-util"

/** Lo que hace el gancho de cierre en cada prueba. */
const gancho = { cierre: Effect.void as Effect.Effect<void> }
const conGancho = Layer.mock(Plugin.Service)({
  trigger: <Name extends string, Input, Output>(name: Name, _: Input, output: Output) =>
    (name === "experimental.session.stop" ? Effect.suspend(() => gancho.cierre) : Effect.void).pipe(Effect.as(output)),
  list: () => Effect.succeed([]),
  init: () => Effect.void,
})
const servidor = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })
const it = testEffect(
  LayerNode.compile(LayerNode.group([raizSinServidor, SessionRunState.node, SessionStatus.node, servidor]), [
    ...reemplazos,
    [Plugin.node, conGancho],
  ]),
)

beforeEach(() => {
  gancho.cierre = Effect.void
})
afterEach(() => {
  gancho.cierre = Effect.void
})

const ceder = (veces: number) => Effect.forEach(Array.from({ length: veces }), () => Effect.yieldNow, { discard: true })

const compuerta = Effect.sync(() => {
  const llegada = Deferred.makeUnsafe<void>()
  const paso = Deferred.makeUnsafe<void>()
  return {
    llegada: Deferred.await(llegada),
    abrir: Deferred.succeed(paso, undefined),
    /** Solo detiene la primera vez. */
    parada: Deferred.succeed(llegada, undefined).pipe(Effect.andThen(Deferred.await(paso))),
  }
})

const mensajes = (sessionID: SessionID) =>
  Effect.gen(function* () {
    return yield* (yield* Session.Service).messages({ sessionID })
  })

const enviar = (sessionID: SessionID, text: string, extra?: { noReply?: boolean; synthetic?: boolean }) =>
  Effect.gen(function* () {
    const prompt = yield* SessionPrompt.Service
    const antes = (yield* mensajes(sessionID)).length
    const turnos = yield* SessionRunState.Service
    const original = turnos.ensureRunning
    const pedido = yield* Deferred.make<void>()
    const espia = spyOn(turnos, "ensureRunning").mockImplementation((...args) =>
      Deferred.succeed(pedido, undefined).pipe(Effect.andThen(original(...args))),
    )
    const envio = yield* prompt
      .prompt({
        sessionID,
        agent: "build",
        noReply: extra?.noReply,
        parts: [{ type: "text", text, synthetic: extra?.synthetic }],
      })
      .pipe(Effect.forkChild)
    // Con respuesta, el pedido ya está guardado y ha pedido su turno; sin ella, basta con que esté guardado.
    if (!extra?.noReply) yield* Deferred.await(pedido)
    while ((yield* mensajes(sessionID)).length === antes) yield* Effect.yieldNow
    yield* ceder(20)
    espia.mockRestore()
    return envio
  })

const respuestas = (msgs: SessionV1.WithParts[], texto: string) => {
  const pedido = msgs.find((m) => m.info.role === "user" && m.parts.some((p) => p.type === "text" && p.text === texto))
  return msgs.filter((m) => m.info.role === "assistant" && m.info.parentID === pedido?.info.id)
}

const contenido = (msg: SessionV1.WithParts) => msg.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("")

const preparar = Effect.gen(function* () {
  const { llm } = yield* useServerConfig()
  const { prompt, session } = yield* sesionConPeticion("PRIMERO")
  yield* llm.push(reply().text("uno").stop(), reply().text("dos").stop(), reply().text("tres").stop())
  return { llm, prompt, id: session.id, peticiones: llm.inputs.pipe(Effect.map((inputs) => inputs.length)) }
})

/** Detiene el primer turno en una de las dos ventanas del cierre. */
const cerrando = Effect.fnUntraced(function* (ventana: "gancho" | "resultado") {
  const base = yield* preparar
  const puerta = yield* compuerta
  if (ventana === "gancho") gancho.cierre = puerta.parada
  const sessions = yield* Session.Service
  const original = sessions.findMessage
  // La última lectura del turno: después solo queda dejar libre la sesión.
  const espia =
    ventana === "resultado"
      ? spyOn(sessions, "findMessage").mockImplementation((sessionID, predicado) =>
          original(sessionID, predicado).pipe(Effect.tap(() => puerta.parada)),
        )
      : undefined
  yield* Effect.addFinalizer(() => Effect.sync(() => espia?.mockRestore()))
  const turno = yield* base.prompt.loop({ sessionID: base.id }).pipe(Effect.forkChild)
  yield* puerta.llegada
  return { ...base, puerta, turno }
})

for (const ventana of ["gancho", "resultado"] as const) {
  describe(`mientras se cierra el turno (${ventana})`, () => {
    it.instance(
      "contesta el pedido una vez y cada quien recibe su respuesta",
      () =>
        Effect.gen(function* () {
          const s = yield* cerrando(ventana)
          const envio = yield* enviar(s.id, "SEGUNDO")
          yield* s.puerta.abrir
          expect(contenido(yield* Fiber.join(s.turno))).toBe("uno")
          expect(contenido(yield* Fiber.join(envio))).toBe("dos")
          const msgs = yield* mensajes(s.id)
          expect(respuestas(msgs, "PRIMERO")).toHaveLength(1)
          expect(respuestas(msgs, "SEGUNDO")).toHaveLength(1)
          expect(yield* s.peticiones).toBe(2)
          expect((yield* (yield* SessionStatus.Service).get(s.id)).type).toBe("idle")
        }),
      { git: true },
    )

    it.instance(
      "dos pedidos seguidos se atienden juntos en una sola vuelta",
      () =>
        Effect.gen(function* () {
          const s = yield* cerrando(ventana)
          const segundo = yield* enviar(s.id, "SEGUNDO")
          const tercero = yield* enviar(s.id, "TERCERO")
          yield* s.puerta.abrir
          yield* Fiber.join(s.turno)
          expect(contenido(yield* Fiber.join(segundo))).toBe("dos")
          expect(contenido(yield* Fiber.join(tercero))).toBe("dos")
          expect(yield* s.peticiones).toBe(2)
          const ultima = JSON.stringify((yield* s.llm.inputs).at(-1))
          expect(ultima).toContain("SEGUNDO")
          expect(ultima).toContain("TERCERO")
        }),
      { git: true },
    )

    it.instance(
      "Detener deja sin vuelta el pedido anterior y atiende el posterior",
      () =>
        Effect.gen(function* () {
          const s = yield* cerrando(ventana)
          const envio = yield* enviar(s.id, "SEGUNDO")
          yield* s.prompt.cancel(s.id)
          yield* s.puerta.abrir
          yield* Fiber.join(s.turno)
          yield* Fiber.join(envio)
          yield* ceder(500)
          expect(yield* s.peticiones).toBe(1)
          expect((yield* (yield* SessionStatus.Service).get(s.id)).type).toBe("idle")

          expect(contenido(yield* Fiber.join(yield* enviar(s.id, "TERCERO")))).toBe("dos")
          expect(yield* s.peticiones).toBe(2)
          expect(respuestas(yield* mensajes(s.id), "TERCERO")).toHaveLength(1)
        }),
      { git: true },
    )

    it.instance(
      "los mensajes automáticos y los guardados sin respuesta no abren otra vuelta",
      () =>
        Effect.gen(function* () {
          const s = yield* cerrando(ventana)
          const aviso = yield* enviar(s.id, "AVISO", { synthetic: true })
          const nota = yield* enviar(s.id, "NOTA", { noReply: true })
          yield* s.puerta.abrir
          yield* Fiber.join(s.turno)
          yield* Fiber.join(aviso)
          yield* Fiber.join(nota)
          yield* ceder(500)
          expect(yield* s.peticiones).toBe(1)
        }),
      { git: true },
    )
  })
}

it.instance(
  "un pedido escrito tras Detener, con el turno aún recogiendo, se contesta una vez",
  () =>
    Effect.gen(function* () {
      const s = yield* preparar
      const cierre = yield* compuerta
      const recogida = yield* compuerta
      gancho.cierre = cierre.parada.pipe(Effect.onInterrupt(() => recogida.parada))
      const turno = yield* s.prompt.loop({ sessionID: s.id }).pipe(Effect.forkChild)
      yield* cierre.llegada
      const anterior = yield* enviar(s.id, "SEGUNDO")
      const detener = yield* s.prompt.cancel(s.id).pipe(Effect.forkChild)
      yield* recogida.llegada
      gancho.cierre = Effect.void
      const posterior = yield* enviar(s.id, "TERCERO")
      // No empieza hasta que el turno detenido termina de recoger. Se le da tiempo de sobra y se suelta antes de comprobarlo: si fallara
      // con la recogida retenida, la prueba no podría desmontarse y se vería como una espera agotada.
      yield* Effect.sleep(500)
      const antes = yield* s.peticiones
      yield* recogida.abrir
      expect(antes).toBe(1)
      yield* Fiber.join(detener)
      yield* Fiber.join(turno)
      yield* Fiber.join(anterior)
      expect(contenido(yield* Fiber.join(posterior))).toBe("dos")
      expect(yield* s.peticiones).toBe(2)
      expect((yield* (yield* SessionStatus.Service).get(s.id)).type).toBe("idle")
    }),
  { git: true },
)

it.instance(
  "sin pedido nuevo no hay peticiones de más ni se reabre el turno",
  () =>
    Effect.gen(function* () {
      const s = yield* preparar
      yield* s.prompt.loop({ sessionID: s.id })
      yield* s.prompt.loop({ sessionID: s.id })
      yield* ceder(500)
      expect(yield* s.peticiones).toBe(1)
      expect(yield* mensajes(s.id)).toHaveLength(2)
    }),
  { git: true },
)

for (const espera of [0, 1, 3, 10, 30, 100, 300, 1000]) {
  it.instance(
    `se contesta una sola vez sea cual sea el momento de llegada (${espera})`,
    () =>
      Effect.gen(function* () {
        const s = yield* preparar
        const cerrado = yield* compuerta
        yield* cerrado.abrir
        gancho.cierre = cerrado.parada
        const turno = yield* s.prompt.loop({ sessionID: s.id }).pipe(Effect.forkChild)
        yield* cerrado.llegada
        yield* ceder(espera)
        const envio = yield* enviar(s.id, "SEGUNDO")
        yield* Fiber.join(turno)
        expect(contenido(yield* Fiber.join(envio))).toBe("dos")
        expect(respuestas(yield* mensajes(s.id), "SEGUNDO")).toHaveLength(1)
        expect(yield* s.peticiones).toBe(2)
      }),
    { git: true },
  )
}
