// Un pedido tarda en guardarse mientras se leen sus adjuntos o trabaja un complemento. Si entretanto se compacta, el bucle real tiene que
// contestarlo igual, una sola vez y sin perder el pedido anterior.
import { expect, spyOn } from "bun:test"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionCompaction } from "@/session/compaction"
import { MessageV2 } from "@/session/message-v2"
import { Plugin } from "../../src/plugin"
import { testEffect } from "../lib/effect"
import { reply, TestLLMServer } from "../lib/llm-server"
import { raizSinServidor, reemplazos, sesionConPeticion, useServerConfig } from "./bucle-util"
import { ref } from "./compactacion-util"

type Compuerta = { llegada: Deferred.Deferred<void>; paso: Deferred.Deferred<void> }
/** El complemento retiene el primer mensaje que se prepare mientras haya una compuerta puesta. */
const retener: { siguiente?: Compuerta } = {}
const lento = Layer.mock(Plugin.Service)({
  trigger: <Name extends string, Input, Output>(name: Name, _: Input, output: Output) =>
    Effect.gen(function* () {
      const compuerta = retener.siguiente
      if (name !== "chat.message" || !compuerta) return output
      retener.siguiente = undefined
      yield* Deferred.succeed(compuerta.llegada, undefined)
      yield* Deferred.await(compuerta.paso)
      return output
    }),
  list: () => Effect.succeed([]),
  init: () => Effect.void,
})
const servidor = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })
const it = testEffect(
  LayerNode.compile(LayerNode.group([raizSinServidor, servidor]), [...reemplazos, [Plugin.node, lento]]),
)

const NUEVO = "PEDIDO-NUEVO"
const VIEJO = "PEDIDO-VIEJO"
const RESUMEN = "## Objective\nRESUMEN-BUENO"
/** Los textos de la persona, en el orden en que los recibe el modelo. */
const recibido = (cuerpo: unknown) => JSON.stringify((cuerpo as { messages?: unknown }).messages)

const preparar = Effect.fnUntraced(function* (overflow: boolean) {
  const { llm } = yield* useServerConfig()
  const { prompt, sessions, session } = yield* sesionConPeticion("Antecedentes")
  const escribir = (text: string) =>
    prompt.prompt({ sessionID: session.id, agent: "build", noReply: true, parts: [{ type: "text", text }] })
  yield* escribir(VIEJO)
  const compactar = SessionCompaction.use.create({
    sessionID: session.id,
    agent: "build",
    model: ref,
    auto: true,
    overflow,
  })
  return { llm, prompt, sessions, id: session.id, escribir, compactar }
})

for (const overflow of [false, true]) {
  for (const antes of [true, false]) {
    it.instance(
      `contesta al pedido que empezó ${antes ? "antes" : "después"} del marcador y se guarda cuando ya se miró, con overflow=${overflow}`,
      () =>
        Effect.gen(function* () {
          const { llm, prompt, sessions, id, escribir, compactar } = yield* preparar(overflow)
          const compuerta = { llegada: yield* Deferred.make<void>(), paso: yield* Deferred.make<void>() }
          retener.siguiente = compuerta
          if (!antes) yield* compactar
          const envio = yield* escribir(NUEVO).pipe(Effect.forkChild)
          yield* Deferred.await(compuerta.llegada)
          if (antes) yield* compactar

          // La compactación mira si hay mensajes posteriores, no ve ninguno, y solo entonces termina de prepararse el pedido.
          const leerPagina = MessageV2.page
          let guardado = false
          const pagina = spyOn(MessageV2, "page").mockImplementation((input) =>
            leerPagina(input).pipe(
              Effect.tap(() =>
                input.partType === "compaction" && input.limit > 1 && !guardado
                  ? Effect.gen(function* () {
                      guardado = true
                      yield* Deferred.succeed(compuerta.paso, undefined)
                      yield* Fiber.join(envio)
                    }).pipe(Effect.orDie)
                  : Effect.void,
              ),
            ),
          )
          yield* llm.push(reply().text(RESUMEN).stop(), reply().text("Hecho lo nuevo").stop())
          const respuesta = yield* prompt
            .loop({ sessionID: id })
            .pipe(Effect.ensuring(Effect.sync(() => pagina.mockRestore())))

          expect(guardado).toBe(true)
          const nuevo = (yield* Fiber.join(envio)).info.id
          expect(respuesta.info).toMatchObject({ role: "assistant", parentID: nuevo })
          const peticiones = yield* llm.inputs
          expect(peticiones).toHaveLength(2)
          const texto = recibido(peticiones[1])
          expect(texto.split(NUEVO)).toHaveLength(2)
          expect(texto).toContain(VIEJO)
          expect(texto.lastIndexOf(NUEVO)).toBeGreaterThan(texto.lastIndexOf(VIEJO))
          const respuestas = (yield* sessions.messages({ sessionID: id })).filter(
            (m) => m.info.role === "assistant" && !m.info.summary,
          )
          expect(respuestas).toHaveLength(1)
        }),
      { git: true },
    )
  }

  it.instance(
    `sin pedido nuevo, el anterior se contesta una sola vez con overflow=${overflow}`,
    () =>
      Effect.gen(function* () {
        const { llm, prompt, sessions, id, compactar } = yield* preparar(overflow)
        yield* compactar
        yield* llm.push(reply().text(RESUMEN).stop(), reply().text("Hecho lo anterior").stop())
        yield* prompt.loop({ sessionID: id })
        // Reanudar sin nada nuevo no vuelve a preguntar al modelo.
        yield* prompt.loop({ sessionID: id })
        const peticiones = yield* llm.inputs
        expect(peticiones).toHaveLength(2)
        expect(recibido(peticiones[1])).toContain(VIEJO)
        const mensajes = yield* sessions.messages({ sessionID: id })
        expect(mensajes.filter((m) => m.info.role === "assistant" && !m.info.summary)).toHaveLength(1)
      }),
    { git: true },
  )
}

it.instance(
  "sin compactación, un pedido que tarda en guardarse queda detrás del que se guardó mientras tanto",
  () =>
    Effect.gen(function* () {
      const { llm, prompt, id, escribir } = yield* preparar(false)
      const compuerta = { llegada: yield* Deferred.make<void>(), paso: yield* Deferred.make<void>() }
      retener.siguiente = compuerta
      const envio = yield* escribir(NUEVO).pipe(Effect.forkChild)
      yield* Deferred.await(compuerta.llegada)
      yield* escribir("OTRO")
      yield* Deferred.succeed(compuerta.paso, undefined)
      const nuevo = yield* Fiber.join(envio)
      yield* llm.push(reply().text("Hecho").stop())
      expect((yield* prompt.loop({ sessionID: id })).info).toMatchObject({ parentID: nuevo.info.id })
      const texto = recibido((yield* llm.inputs)[0])
      expect(texto.indexOf(NUEVO)).toBeGreaterThan(texto.indexOf("OTRO"))
    }),
  { git: true },
)

// Adaptado de OpenCode v2.6.7, packages/core/test/session-runner.test.ts:4479 (MIT). Allí la bandeja retiene lo nuevo y lo entrega en pasos
// aparte. Aquí no hay bandeja: el pedido interrumpido y los nuevos van juntos en la petición siguiente, en su orden.
it.instance(
  "lo que se escribe durante una compactación por exceso no entra en el resumen ni se pierde",
  () =>
    Effect.gen(function* () {
      const { llm, prompt, sessions, id, escribir } = yield* preparar(true)
      const resumir = Promise.withResolvers<void>()
      yield* llm.error(413, { error: { message: "request entity too large" } })
      yield* llm.push(reply().wait(resumir.promise).text(RESUMEN).stop(), reply().text("Hecho").stop())
      const turno = yield* prompt.loop({ sessionID: id }).pipe(Effect.forkChild)
      yield* llm.wait(2)
      yield* escribir(NUEVO)
      const ultimo = yield* escribir("Y AVISA")
      resumir.resolve()

      expect((yield* Fiber.join(turno)).info).toMatchObject({ role: "assistant", parentID: ultimo.info.id })
      const peticiones = (yield* llm.inputs).map(recibido)
      expect(peticiones).toHaveLength(3)
      expect(peticiones[1]).not.toContain(NUEVO)
      const orden = ["RESUMEN-BUENO", VIEJO, NUEVO, "Y AVISA"].map((texto) => peticiones[2]!.lastIndexOf(texto))
      expect(orden).not.toContain(-1)
      expect(orden).toEqual(orden.toSorted((a, b) => a - b))
      for (const texto of [NUEVO, "Y AVISA"]) expect(peticiones[2]!.split(texto)).toHaveLength(2)
      const marcas = (yield* sessions.messages({ sessionID: id })).flatMap((m) =>
        m.parts.filter((p) => p.type === "compaction"),
      )
      expect(marcas).toHaveLength(1)
    }),
  { git: true },
)
