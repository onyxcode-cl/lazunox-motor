// Cortes durante una compactación: cierre brusco, fallo del proveedor o corte de la persona con un resumen a medias.
// Lo que queda guardado en ese instante es lo que verá el motor al volver a arrancar.
import { afterEach, describe, expect, test } from "bun:test"
import { APICallError } from "ai"
import { Deferred, Effect, Fiber } from "effect"
import * as Stream from "effect/Stream"
import { LLMEvent } from "@opencode-ai/llm"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionCompaction } from "../../src/session/compaction"
import { MessageV2 } from "../../src/session/message-v2"
import { CierreTurno } from "../../src/session/cierre-turno"
import * as Presupuesto from "../../src/session/presupuesto"
import { Objetivo } from "../../src/session/objetivo"
import { PausaCompactacion as Pausa } from "../../src/session/pausa-compactacion"
import { RecorteResumen } from "../../src/session/recorte-resumen"
import { Session } from "@/session/session"
import * as Respaldo from "../../src/session/respaldo"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderTest } from "../fake/provider"
import { assistantMsg, createModel, itCompaction, llm, ref, reply, userMsg, withCompaction } from "../lazunox/compactacion-util"

const enLinea = process.env.OPENCODE_CONFIG_CONTENT
afterEach(() => {
  delete process.env.LAZUNOX_RESUMEN_ROBUSTO
  delete process.env.LAZUNOX_RESPALDO_ESPERA_S
  Objetivo.reiniciarParaPruebas()
  Respaldo.olvidar()
  if (enLinea === undefined) delete process.env.OPENCODE_CONFIG_CONTENT
  else process.env.OPENCODE_CONFIG_CONTENT = enLinea
})

const RESUMEN = "## Objective\nRESUMEN-BUENO"
const vacio = Stream.make(LLMEvent.stepFinish({ index: 0, reason: "stop" }), LLMEvent.finish({ reason: "stop" }))
const textos = (msgs: SessionV1.WithParts[]) => JSON.stringify(msgs.flatMap((m) => m.parts))

const conversacion = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const session = yield* sessions.create({})
  for (const n of [1, 2, 3]) {
    const user = yield* userMsg(session.id, `PEDIDO-${n} ${"x".repeat(n === 3 ? 10 : 40_000)}`)
    yield* assistantMsg(session.id, user.id, { text: `RESPUESTA-${n}`, tokens: 100 })
  }
  return session
})

const compactar = Effect.fnUntraced(function* (sessionID: Session.Info["id"], parentID?: string) {
  const sessions = yield* Session.Service
  if (!parentID) yield* SessionCompaction.use.create({ sessionID, agent: "build", model: ref, auto: true })
  const messages = yield* sessions.messages({ sessionID })
  const parent = messages.find((m) => m.info.id === parentID) ?? messages.at(-1)!
  return yield* SessionCompaction.use.process({ parentID: parent.info.id, messages, sessionID, auto: true })
})

/** Petición que avisa al empezar y no termina: lo guardado mientras tanto es lo que dejaría un SIGKILL. */
const enCurso = (inicio: Deferred.Deferred<void>, antes: Stream.Stream<LLMEvent> = Stream.empty) =>
  Stream.concat(
    antes,
    Stream.concat(Stream.fromEffect(Deferred.succeed(inicio, undefined)).pipe(Stream.drain), Stream.never),
  )

/** Un modelo y otro gratuito al que puede pasar el motor. */
const conRespaldo = () => {
  const modelo = createModel({ context: 100_000, output: 32_000 })
  const respaldo = { ...modelo, id: ModelV2.ID.make("respaldo"), status: "active" as const }
  const info = ProviderTest.info({ id: modelo.providerID, models: { [modelo.id]: modelo, [respaldo.id]: respaldo } }, modelo)
  const provider = ProviderTest.fake({ model: modelo, info, getModel: (_, id) => Effect.succeed(info.models[id]!) })
  return { modelo, respaldo, provider }
}

describe("cortes durante una compactación", () => {
  itCompaction.instance(
    "cerrar el motor mientras se reintenta un resumen vacío no sustituye el historial por el intento vacío",
    () => {
      const stub = llm()
      const inicio = Deferred.makeUnsafe<void>()
      stub.push(vacio)
      stub.push(enCurso(inicio))
      return Effect.gen(function* () {
        const session = yield* conversacion
        const fiber = yield* compactar(session.id).pipe(Effect.forkChild)
        yield* Deferred.await(inicio)
        const visto = textos(yield* MessageV2.filterCompactedEffect(session.id))
        expect(visto).toContain("PEDIDO-1")
        expect(visto).toContain("RESPUESTA-3")
        yield* Fiber.interrupt(fiber)
        expect(textos(yield* MessageV2.filterCompactedEffect(session.id))).toContain("PEDIDO-1")
        // El marcador sigue pendiente: el próximo pedido vuelve a compactar.
        const { tasks } = MessageV2.latest(yield* MessageV2.filterCompactedEffect(session.id))
        expect(tasks.map((t) => t.type)).toEqual(["compaction"])
      }).pipe(withCompaction({ llm: stub.llmLayer }))
    },
    { git: true },
  )

  itCompaction.instance(
    "la cola conservada queda guardada antes de pedir el resumen",
    () => {
      const stub = llm()
      const inicio = Deferred.makeUnsafe<void>()
      stub.push(enCurso(inicio))
      return Effect.gen(function* () {
        const sessions = yield* Session.Service
        const session = yield* conversacion
        const fiber = yield* compactar(session.id).pipe(Effect.forkChild)
        yield* Deferred.await(inicio)
        const msgs = yield* sessions.messages({ sessionID: session.id })
        const marcador = msgs.flatMap((m) => m.parts).find((p) => p.type === "compaction")
        const cola = marcador?.type === "compaction" ? marcador.tail_start_id : undefined
        expect(msgs.some((m) => m.info.id === cola)).toBe(true)
        // Con el resumen pendiente se sigue viendo toda la conversación, en su orden.
        expect(yield* MessageV2.filterCompactedEffect(session.id)).toEqual(msgs)
        yield* Fiber.interrupt(fiber)
      }).pipe(withCompaction({ llm: stub.llmLayer }))
    },
    { git: true },
  )

  itCompaction.instance(
    "tras un resumen cortado, el pedido nuevo queda al final y el intento a medias no llega al modelo",
    () => {
      const stub = llm()
      const inicio = Deferred.makeUnsafe<void>()
      stub.push(
        enCurso(
          inicio,
          Stream.make(LLMEvent.textStart({ id: "t" }), LLMEvent.textDelta({ id: "t", text: "RESUMEN-A-MEDIAS" })),
        ),
      )
      stub.push(reply(RESUMEN))
      return Effect.gen(function* () {
        const session = yield* conversacion
        const fiber = yield* compactar(session.id).pipe(Effect.forkChild)
        yield* Deferred.await(inicio)
        yield* Fiber.interrupt(fiber)
        const marcador = MessageV2.latest(yield* MessageV2.filterCompactedEffect(session.id)).user!
        yield* userMsg(session.id, "PEDIDO-NUEVO")
        expect(yield* compactar(session.id, marcador.id)).toBe("continue")
        const visibles = yield* MessageV2.filterCompactedEffect(session.id)
        expect(visibles.slice(0, 2).map((m) => m.info.role)).toEqual(["user", "assistant"])
        expect(textos(visibles.slice(1, 2))).toContain("RESUMEN-BUENO")
        expect(textos(visibles)).toContain("RESPUESTA-3")
        expect(textos(visibles)).not.toContain("RESUMEN-A-MEDIAS")
        expect(textos(visibles.slice(-1))).toContain("PEDIDO-NUEVO")
      }).pipe(withCompaction({ llm: stub.llmLayer }))
    },
    { git: true },
  )

  itCompaction.instance(
    "un objetivo ya cumplido no reaparece como vigente en el resumen determinista",
    () => {
      const stub = llm()
      stub.push(vacio)
      stub.push(vacio)
      return Effect.gen(function* () {
        const session = yield* conversacion
        Objetivo.crear(session.id, { condicion: "OBJETIVO-CERRADO" }, "")
        Objetivo.finalizar(session.id, "cumplido")
        expect(yield* compactar(session.id)).toBe("continue")
        const visto = textos(yield* MessageV2.filterCompactedEffect(session.id))
        expect(visto).toContain("Resumen automático incompleto")
        expect(visto).not.toContain("OBJETIVO-CERRADO")
      }).pipe(withCompaction({ llm: stub.llmLayer }))
    },
    { git: true },
  )

  const cierreVacio = Stream.make(LLMEvent.stepFinish({ index: 0, reason: "stop" }))
  for (const { nombre, robusto, primero } of [
    { nombre: "el segundo intento vacío", robusto: "0", primero: vacio },
    { nombre: "el reintento de plantilla vacío", robusto: "1", primero: reply(RESUMEN) },
  ]) {
    itCompaction.instance(
      `cerrar el motor justo cuando el proveedor cierra ${nombre} no pierde la conversación`,
      () => {
        process.env.LAZUNOX_RESUMEN_ROBUSTO = robusto
        const stub = llm()
        const inicio = Deferred.makeUnsafe<void>()
        stub.push(primero)
        stub.push(enCurso(inicio, cierreVacio))
        return Effect.gen(function* () {
          const sessions = yield* Session.Service
          const session = yield* conversacion
          const fiber = yield* compactar(session.id).pipe(Effect.forkChild)
          yield* Deferred.await(inicio)
          const visibles = yield* MessageV2.filterCompactedEffect(session.id)
          const guardados = yield* sessions.messages({ sessionID: session.id })
          // El lector por páginas y el que recibe todos los mensajes deciden lo mismo.
          expect(MessageV2.filterCompacted(guardados.toReversed())).toEqual(visibles)
          const { tasks } = MessageV2.latest(visibles)
          if (robusto === "1") {
            expect(textos(visibles)).toContain("RESUMEN-BUENO")
            expect(tasks).toEqual([])
          } else {
            expect(textos(visibles)).toContain("PEDIDO-1")
            expect(tasks.map((t) => t.type)).toEqual(["compaction"])
            // El cierre vacío responde al marcador, pero no da por terminado el turno.
            expect(CierreTurno.antesDelPaso(visibles, false)).toMatchObject({ accion: "continuar" })
          }
          yield* Fiber.interrupt(fiber)
        }).pipe(withCompaction({ llm: stub.llmLayer }))
      },
      { git: true },
    )
  }

  itCompaction.instance(
    "un aviso de presupuesto agotado no pasa por resumen",
    () => {
      const stub = llm()
      stub.push(reply(RESUMEN))
      return Effect.gen(function* () {
        const sessions = yield* Session.Service
        const session = yield* conversacion
        yield* sessions.setMetadata({ sessionID: session.id, metadata: { presupuesto: { tokens: 1 } } })
        const cfg = Presupuesto.leer((yield* sessions.get(session.id)).metadata)!
        Presupuesto.registrarPaso(Presupuesto.estado(session.id, cfg), cfg, 10)
        expect(yield* compactar(session.id)).toBe("stop")
        expect(stub.peticiones).toHaveLength(0)
        expect(textos(yield* MessageV2.filterCompactedEffect(session.id))).toContain("PEDIDO-1")
      }).pipe(withCompaction({ llm: stub.llmLayer }))
    },
    { git: true },
  )

  itCompaction.instance(
    "un resumen que el proveedor corta sin cerrarlo detiene el turno sin sustituir el historial, en vez de pedirse sin fin",
    () => {
      const stub = llm()
      stub.push(Stream.make(LLMEvent.textStart({ id: "t" }), LLMEvent.textDelta({ id: "t", text: "RESUMEN-A-MEDIAS" })))
      return Effect.gen(function* () {
        const session = yield* conversacion
        expect(yield* compactar(session.id)).toBe("stop")
        const visibles = yield* MessageV2.filterCompactedEffect(session.id)
        expect(textos(visibles)).toContain("PEDIDO-1")
        expect(visibles.findLast((m) => m.info.role === "assistant")?.info).toMatchObject({ summary: true, error: { name: "UnknownError" } })
        // El próximo pedido vuelve a compactar.
        expect(MessageV2.latest(visibles).tasks.map((t) => t.type)).toEqual(["compaction"])
      }).pipe(withCompaction({ llm: stub.llmLayer }))
    },
    { git: true },
  )

  // Con la espera de 1 s: la pausa la supera, pero el proveedor ya había contestado. Sin pausa, el que calla sí se cambia.
  for (const responde of [true, false]) {
    itCompaction.instance(
      responde
        ? "una pausa más larga que la espera conserva la respuesta que llegó mientras tanto"
        : "tras reanudar, un proveedor que sigue sin contestar cede el turno al respaldo",
      () => {
        process.env.LAZUNOX_RESPALDO_ESPERA_S = "1"
        process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ respaldo: { automatico: true } })
        const { modelo, provider } = conRespaldo()
        const stub = llm()
        const inicio = Deferred.makeUnsafe<void>()
        const liberar = Deferred.makeUnsafe<void>()
        const usados: string[] = []
        stub.push((input) => {
          usados.push(input.model.id)
          const respuesta = Stream.fromEffect(Deferred.await(liberar)).pipe(Stream.drain, Stream.concat(reply(RESUMEN)(input)))
          return Stream.fromEffect(Deferred.succeed(inicio, undefined)).pipe(
            Stream.drain,
            Stream.concat(responde ? respuesta : Stream.never),
          )
        })
        stub.push((input) => {
          usados.push(input.model.id)
          return reply("## Objective\nOTRO-RESUMEN")(input)
        })
        return Effect.gen(function* () {
          const pausa = yield* Pausa.Service
          const session = yield* conversacion
          const fiber = yield* compactar(session.id).pipe(Effect.forkChild)
          yield* Deferred.await(inicio)
          const { messageID } = yield* pausa.control(session.id, { accion: "estado" })
          expect((yield* pausa.control(session.id, { accion: "pausar", messageID })).estado).toBe("pausada")
          yield* Deferred.succeed(liberar, undefined)
          yield* Effect.sleep(1500)
          expect(usados).toEqual([modelo.id])
          expect((yield* pausa.control(session.id, { accion: "reanudar", messageID })).estado).toBe("activa")
          expect(yield* Fiber.join(fiber)).toBe("continue")
          expect(usados).toEqual(responde ? [modelo.id] : [modelo.id, "respaldo"])
          expect(textos(yield* MessageV2.filterCompactedEffect(session.id))).toContain(responde ? "RESUMEN-BUENO" : "OTRO-RESUMEN")
        }).pipe(withCompaction({ llm: stub.llmLayer, provider }))
      },
      { git: true },
    )
  }

  itCompaction.instance(
    "con el modelo del turno sin cuota, el resumen sale del respaldo gratuito y no lleva el aviso de cambio",
    () => {
      process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ respaldo: { automatico: true } })
      const { modelo, respaldo, provider } = conRespaldo()
      const stub = llm()
      const usados: string[] = []
      stub.push((input) => {
        usados.push(input.model.id)
        return Stream.fail(
          new APICallError({
            message: "Free usage exceeded",
            url: "https://example.com",
            requestBodyValues: {},
            statusCode: 429,
            responseBody: JSON.stringify({ type: "error", error: { type: "FreeUsageLimitError", message: "Free usage exceeded" } }),
          }),
        )
      })
      stub.push((input) => {
        usados.push(input.model.id)
        return reply(RESUMEN)(input)
      })
      return Effect.gen(function* () {
        const session = yield* conversacion
        expect(yield* compactar(session.id)).toBe("continue")
        expect(usados).toEqual([modelo.id, respaldo.id])
        const resumen = (yield* MessageV2.filterCompactedEffect(session.id))[1]!
        expect(resumen.info).toMatchObject({ role: "assistant", summary: true, modelID: "respaldo" })
        expect(textos([resumen])).toContain("RESUMEN-BUENO")
        expect(textos([resumen])).not.toContain("no respondió")
      }).pipe(withCompaction({ llm: stub.llmLayer, provider }))
    },
    { git: true },
  )
})

describe("el pedido que no cupo sobrevive a un corte", () => {
  const PEDIDO = "ULTIMO-PEDIDO"
  const terminado = (text: string) =>
    Stream.make(
      LLMEvent.textStart({ id: "t" }),
      LLMEvent.textDelta({ id: "t", text }),
      LLMEvent.textEnd({ id: "t" }),
      LLMEvent.stepFinish({ index: 0, reason: "stop" }),
    )
  const veces = (msgs: SessionV1.WithParts[], texto: string) => textos(msgs).split(texto).length - 1
  /** Una compactación por exceso de contexto: el pedido no llegó a ejecutarse y queda fuera del resumen. */
  const excedida = Effect.gen(function* () {
    const session = yield* conversacion
    yield* userMsg(session.id, PEDIDO)
    yield* SessionCompaction.use.create({ sessionID: session.id, agent: "build", model: ref, auto: true, overflow: true })
    const marcador = (yield* MessageV2.filterCompactedEffect(session.id)).at(-1)!.info.id
    const resumir = Effect.gen(function* () {
      const messages = yield* MessageV2.filterCompactedEffect(session.id)
      return yield* SessionCompaction.use.process({ parentID: marcador, messages, sessionID: session.id, auto: true, overflow: true })
    })
    return { sessionID: session.id, resumir }
  })
  /** Deja lo guardado como si el motor hubiera muerto sin ejecutar ninguna limpieza. */
  const matar = Effect.fnUntraced(function* (sessionID: Session.Info["id"], fiber: Fiber.Fiber<unknown, unknown>) {
    const sessions = yield* Session.Service
    const antes = yield* sessions.messages({ sessionID })
    yield* Fiber.interrupt(fiber)
    for (const m of antes) yield* sessions.updateMessage(m.info)
  })

  for (const { nombre, previos } of [
    { nombre: "el resumen", previos: [] },
    { nombre: "un segundo intento", previos: [vacio] },
  ]) {
    for (const nuevo of [false, true]) {
      itCompaction.instance(
        `cortar cuando el proveedor cierra ${nombre}${nuevo ? " y escribir otro mensaje" : ""}`,
        () => {
          const stub = llm()
          const inicio = Deferred.makeUnsafe<void>()
          for (const p of previos) stub.push(p)
          stub.push(enCurso(inicio, terminado("## Objective\nSIN-VALIDAR")))
          stub.push(reply(RESUMEN))
          return Effect.gen(function* () {
            const { sessionID, resumir } = yield* excedida
            const fiber = yield* resumir.pipe(Effect.forkChild)
            yield* Deferred.await(inicio)
            yield* matar(sessionID, fiber)
            const cortada = yield* MessageV2.filterCompactedEffect(sessionID)
            expect(veces(cortada, PEDIDO)).toBe(1)
            expect(MessageV2.latest(cortada).tasks.map((t) => t.type)).toEqual(["compaction"])
            // La app reconoce así una tarea interrumpida y ofrece continuarla.
            expect(cortada.at(-1)!.info).toMatchObject({ role: "assistant", summary: true })
            expect((cortada.at(-1)!.info as SessionV1.Assistant).time.completed).toBeUndefined()

            if (nuevo) yield* userMsg(sessionID, "CORRECCION")
            expect(yield* resumir).toBe("continue")
            const visibles = yield* MessageV2.filterCompactedEffect(sessionID)
            expect(textos(visibles)).toContain("RESUMEN-BUENO")
            expect(textos(visibles)).not.toContain("SIN-VALIDAR")
            expect(veces(visibles, PEDIDO)).toBe(1)
            expect(textos(visibles.slice(-1))).toContain(nuevo ? "CORRECCION" : PEDIDO)
            expect(CierreTurno.antesDelPaso(visibles, false).accion).toBe("continuar")
          }).pipe(withCompaction({ llm: stub.llmLayer }))
        },
        { git: true },
      )
    }
  }

  itCompaction.instance(
    "una corrección escrita mientras se resume no hace olvidar el pedido, y queda después de él",
    () => {
      const stub = llm()
      const inicio = Deferred.makeUnsafe<void>()
      const seguir = Deferred.makeUnsafe<void>()
      stub.push((input) =>
        Stream.fromEffect(Deferred.succeed(inicio, undefined).pipe(Effect.andThen(Deferred.await(seguir)))).pipe(
          Stream.drain,
          Stream.concat(reply(RESUMEN)(input)),
        ),
      )
      return Effect.gen(function* () {
        const { sessionID, resumir } = yield* excedida
        const fiber = yield* resumir.pipe(Effect.forkChild)
        yield* Deferred.await(inicio)
        yield* userMsg(sessionID, "CORRECCION")
        yield* Deferred.succeed(seguir, undefined)
        expect(yield* Fiber.join(fiber)).toBe("continue")
        const visibles = yield* MessageV2.filterCompactedEffect(sessionID)
        expect(veces(visibles, PEDIDO)).toBe(1)
        expect(textos(visibles.slice(-2, -1))).toContain(PEDIDO)
        expect(textos(visibles.slice(-1))).toContain("CORRECCION")
      }).pipe(withCompaction({ llm: stub.llmLayer }))
    },
    { git: true },
  )

  for (const overflow of [true, false]) {
    itCompaction.instance(
      `cortar entre ${overflow ? "reenviar el pedido" : "escribir la continuación"} y cerrar el resumen no los duplica al retomar`,
      () => {
        const stub = llm()
        stub.push(reply(RESUMEN))
        stub.push(reply(RESUMEN))
        return Effect.gen(function* () {
          const sessions = yield* Session.Service
          const { sessionID, resumir } = overflow
            ? yield* excedida
            : yield* Effect.gen(function* () {
                const { id } = yield* conversacion
                yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: ref, auto: true })
                const marcador = (yield* MessageV2.filterCompactedEffect(id)).at(-1)!.info.id
                return { sessionID: id, resumir: compactar(id, marcador) }
              })
          expect(yield* resumir).toBe("continue")
          const resumen = (yield* sessions.messages({ sessionID })).find((m) => m.info.role === "assistant" && m.info.summary)!
            .info as SessionV1.Assistant
          yield* sessions.updateMessage({ ...resumen, finish: undefined, time: { created: resumen.time.created } })
          expect(yield* resumir).toBe("continue")
          const visibles = yield* MessageV2.filterCompactedEffect(sessionID)
          expect(visibles[1]!.info).toMatchObject({ role: "assistant", summary: true })
          expect(veces(visibles, overflow ? PEDIDO : "Continue if you have next steps")).toBe(1)
          expect(visibles.at(-1)!.info.role).toBe("user")
        }).pipe(withCompaction({ llm: stub.llmLayer }))
      },
      { git: true },
    )
  }

  itCompaction.instance(
    "un corte durante el reintento de formato conserva el primer resumen, no el que no se validó",
    () => {
      process.env.LAZUNOX_RESUMEN_ROBUSTO = "1"
      const stub = llm()
      const inicio = Deferred.makeUnsafe<void>()
      stub.push(reply(RESUMEN))
      stub.push(enCurso(inicio, terminado("SIN-VALIDAR")))
      return Effect.gen(function* () {
        const { sessionID, resumir } = yield* excedida
        const fiber = yield* resumir.pipe(Effect.forkChild)
        yield* Deferred.await(inicio)
        yield* matar(sessionID, fiber)
        const visibles = yield* MessageV2.filterCompactedEffect(sessionID)
        expect(textos(visibles)).toContain("RESUMEN-BUENO")
        expect(textos(visibles)).not.toContain("SIN-VALIDAR")
        expect(veces(visibles, PEDIDO)).toBe(1)
        expect(MessageV2.latest(visibles).tasks).toEqual([])
        expect(CierreTurno.antesDelPaso(visibles, false).accion).toBe("continuar")
      }).pipe(withCompaction({ llm: stub.llmLayer }))
    },
    { git: true },
  )
})

describe("compactaciones seguidas", () => {
  itCompaction.instance(
    "cada resumen sustituye a los anteriores: ni se acumulan ni llega al modelo cómo se razonaron",
    () => {
      const stub = llm()
      const razonado = (n: number) =>
        Stream.make(
          LLMEvent.reasoningStart({ id: "r" }),
          LLMEvent.reasoningDelta({ id: "r", text: `RAZON-${n} ${"y".repeat(20_000)}` }),
          LLMEvent.reasoningEnd({ id: "r" }),
          LLMEvent.textStart({ id: "t" }),
          LLMEvent.textDelta({ id: "t", text: `## Objective\nRESUMEN-${n}` }),
          LLMEvent.textEnd({ id: "t" }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        )
      for (const n of [1, 2, 3]) stub.push(razonado(n))
      return Effect.gen(function* () {
        const session = yield* conversacion
        const modelo = createModel({ context: 100_000, output: 32_000 })
        const tamanos: number[] = []
        for (const n of [1, 2, 3]) {
          // Trabajo nuevo que no cabe entero en la cola: lo conservado empieza antes de la compactación anterior.
          const user = yield* userMsg(session.id, `NUEVO-${n} ${"x".repeat(12_000)}`)
          yield* assistantMsg(session.id, user.id, { text: `HECHO-${n}`, tokens: 100 })
          yield* SessionCompaction.use.create({ sessionID: session.id, agent: "build", model: ref, auto: true })
          // Igual que el motor: se compacta lo que se ve, con la cola conservada por la compactación anterior.
          const messages = yield* MessageV2.filterCompactedEffect(session.id)
          const parentID = messages.at(-1)!.info.id
          expect(yield* SessionCompaction.use.process({ parentID, messages, sessionID: session.id, auto: true })).toBe("continue")
          const peticion = JSON.stringify(stub.peticiones.at(-1))
          for (let previo = 1; previo < n; previo++) {
            // Se resume a partir del último resumen; uno más viejo perdería lo ocurrido entre los dos.
            if (previo === n - 1) expect(peticion).toContain(`RESUMEN-${previo}`)
            else expect(peticion).not.toContain(`RESUMEN-${previo}`)
          }
          const visto = JSON.stringify(yield* MessageV2.toModelMessagesEffect(yield* MessageV2.filterCompactedEffect(session.id), modelo))
          expect(visto).toContain(`RESUMEN-${n}`)
          expect(visto).toContain(`HECHO-${n}`)
          expect(visto).not.toContain("RAZON-")
          for (let viejo = 1; viejo < n; viejo++) expect(visto).not.toContain(`RESUMEN-${viejo}`)
          tamanos.push(visto.length)
        }
        expect(tamanos[2]!).toBeLessThan(tamanos[0]! + 20_000)
      }).pipe(withCompaction({ llm: stub.llmLayer }))
    },
    { git: true },
  )
})

test("las citas conservan el primer pedido aunque haya muchas correcciones después, compactación tras compactación", () => {
  const user = (text: string) => ({ info: { role: "user" }, parts: [{ type: "text", text }] }) as unknown as SessionV1.WithParts
  const resumen = (citas: string[]) =>
    ({
      info: { role: "assistant" },
      parts: [{ type: "text", synthetic: true, text: "", metadata: { lazunoxPedidos: citas } }],
    }) as unknown as SessionV1.WithParts
  let citas = RecorteResumen.citas(undefined, [user("OBJETIVO: preparar el informe trimestral por región")], 4000, true)
  for (let vuelta = 0; vuelta < 3; vuelta++) {
    const pedidos = Array.from({ length: 10 }, (_, i) => user(`Ahora cambia la fila ${vuelta}-${i}, no la anterior. ${"x".repeat(200)}`))
    citas = RecorteResumen.citas(resumen(citas), pedidos, 4000, true)
    expect(citas[0]).toContain("OBJETIVO: preparar el informe")
    expect(citas.at(-1)).toContain(`fila ${vuelta}-9`)
    expect(citas.length).toBeLessThanOrEqual(16)
  }
})

test("un pedido repetido se cita una sola vez y no desplaza una corrección anterior", () => {
  const user = (text: string) => ({ info: { role: "user" }, parts: [{ type: "text", text }] }) as unknown as SessionV1.WithParts
  const resumen = (citas: string[]) =>
    ({
      info: { role: "assistant" },
      parts: [{ type: "text", synthetic: true, text: "", metadata: { lazunoxPedidos: citas } }],
    }) as unknown as SessionV1.WithParts
  const pregunta = `Responde solo con el estado, no uses herramientas. ${"campo ".repeat(80)}`
  let citas = RecorteResumen.citas(undefined, [user("OBJETIVO: preparar el informe")], 4000, true)
  citas = RecorteResumen.citas(resumen(citas), [user("CORRECCIÓN: pon encima la línea ENT-5521"), user(pregunta)], 4000, true)
  // Una copia recortada por un resumen anterior tampoco cuenta como otro pedido.
  citas = [...citas, `${pregunta.slice(0, 40)} […] ${pregunta.trim().slice(-40)}`]
  for (let vuelta = 0; vuelta < 12; vuelta++)
    citas = RecorteResumen.citas(resumen(citas), [user(`Sigue con la parte ${vuelta}`), user(pregunta)], 4000, true)
  expect(citas[0]).toContain("OBJETIVO")
  expect(citas.join()).toContain("ENT-5521")
  expect(citas.filter((c) => c.startsWith("Responde solo con el estado"))).toHaveLength(1)
  expect(citas.at(-1)).toStartWith("Responde solo con el estado")
})
