// El orden entre lo que escribe la persona y lo que añade el motor al compactar no puede depender del milisegundo en que llega.
import { expect, spyOn } from "bun:test"
import { Effect } from "effect"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionCompaction } from "@/session/compaction"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID, type SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { assistantMsg, itCompaction, llm, ref, reply, userMsg, withCompaction } from "./compactacion-util"

const textos = (m: SessionV1.WithParts) =>
  m.parts.flatMap((p) => (p.type === "text" && p.text.trim() ? [p.text] : [])).join("|")

/** Un pedido guardado en un instante exacto, con el identificador siguiente. */
const pedidoEn = Effect.fnUntraced(function* (sessionID: SessionID, text: string, created: number) {
  const session = yield* Session.Service
  const msg = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID,
    agent: "build",
    model: ref,
    time: { created },
  })
  yield* session.updatePart({ id: PartID.ascending(), messageID: msg.id, sessionID, type: "text", text })
  return msg
})

const marcar = Effect.fnUntraced(function* (sessionID: SessionID, overflow: boolean) {
  yield* SessionCompaction.use.create({ sessionID, agent: "build", model: ref, auto: true, overflow })
  return (yield* MessageV2.filterCompactedEffect(sessionID)).at(-1)!.info
})

const resumir = Effect.fnUntraced(function* (sessionID: SessionID, parentID: MessageID, overflow: boolean) {
  const messages = yield* MessageV2.filterCompactedEffect(sessionID)
  expect(yield* SessionCompaction.use.process({ sessionID, messages, parentID, auto: true, overflow })).toBe("continue")
  return yield* MessageV2.filterCompactedEffect(sessionID)
})

for (const overflow of [false, true]) {
  itCompaction.instance(
    `un pedido del mismo milisegundo que el marcador sigue siendo el último, también al retomar, con overflow=${overflow}`,
    () => {
      const model = llm()
      for (let i = 0; i < 2; i++) model.push(reply("Trabajo previo"))
      return Effect.gen(function* () {
        const session = yield* Session.Service
        const { id } = yield* session.create({})
        yield* userMsg(id, "Antecedentes")
        yield* userMsg(id, "Instrucción inicial")
        const marcador = yield* marcar(id, overflow)
        const nuevo = yield* pedidoEn(id, "Cambia de objetivo", marcador.time.created)
        const otro = yield* pedidoEn(id, "Y avísame al terminar", marcador.time.created)
        const comprobar = (visibles: SessionV1.WithParts[]) => {
          expect(MessageV2.latest(visibles).user?.id).toBe(otro.id)
          expect(visibles.slice(-2).map((m) => m.info.id)).toEqual([nuevo.id, otro.id])
          // El pedido que no cupo vuelve una sola vez y antes de los nuevos.
          if (overflow)
            expect(visibles.map(textos)).toEqual([
              "",
              expect.any(String),
              "Instrucción inicial",
              textos(visibles.at(-2)!),
              textos(visibles.at(-1)!),
            ])
        }
        const visibles = yield* resumir(id, marcador.id, overflow)
        comprobar(visibles)

        // Corte entre el reenvío y el cierre del resumen: al retomar no se duplica ni cambia de sitio.
        const resumen = visibles.find((m) => m.info.role === "assistant" && m.info.summary)!.info
        if (resumen.role !== "assistant") throw new Error("falta el resumen")
        yield* session.updateMessage({ ...resumen, finish: undefined, time: { created: resumen.time.created } })
        comprobar(yield* resumir(id, marcador.id, overflow))
      }).pipe(withCompaction({ llm: model.llmLayer }))
    },
  )

  itCompaction.instance(
    `un pedido que entra justo después de mirar si había otros sigue siendo el último con overflow=${overflow}`,
    () => {
      const model = llm()
      model.push(reply("Trabajo previo"))
      return Effect.gen(function* () {
        const session = yield* Session.Service
        const { id } = yield* session.create({})
        yield* userMsg(id, "Antecedentes")
        yield* userMsg(id, "Instrucción inicial")
        const marcador = yield* marcar(id, overflow)
        const nuevos: MessageID[] = []
        // La compuerta: la lectura de mensajes posteriores ya terminó sin ver ninguno y entonces se guarda el pedido.
        const leerPagina = MessageV2.page
        const pagina = spyOn(MessageV2, "page").mockImplementation((input) =>
          leerPagina(input).pipe(
            Effect.tap(() =>
              input.partType === "compaction" && nuevos.length === 0
                ? pedidoEn(id, "Cambia de objetivo", Date.now()).pipe(
                    Effect.provideService(Session.Service, session),
                    Effect.map((msg) => nuevos.push(msg.id)),
                  )
                : Effect.void,
            ),
          ),
        )
        const visibles = yield* resumir(id, marcador.id, overflow).pipe(
          Effect.ensuring(Effect.sync(() => pagina.mockRestore())),
        )
        expect(nuevos).toHaveLength(1)
        expect(MessageV2.latest(visibles).user?.id).toBe(nuevos[0])
        expect(visibles.at(-1)!.info.id).toBe(nuevos[0])
        expect(textos(visibles.at(-2)!)).toContain(overflow ? "Instrucción inicial" : "Continue if you have next steps")
      }).pipe(withCompaction({ llm: model.llmLayer }))
    },
  )

  itCompaction.instance(
    `un pedido anterior al marcador, del mismo milisegundo, continúa con overflow=${overflow}`,
    () => {
      const model = llm()
      model.push(reply("Trabajo previo"))
      return Effect.gen(function* () {
        const session = yield* Session.Service
        const { id } = yield* session.create({})
        const primero = yield* userMsg(id, "Antecedentes")
        yield* assistantMsg(id, primero.id, { text: "Hecho" })
        const pedido = yield* userMsg(id, "Cambia de objetivo")
        const marcador = yield* session.updateMessage({ ...pedido, id: MessageID.ascending() })
        yield* session.updatePart({
          id: PartID.ascending(),
          messageID: marcador.id,
          sessionID: id,
          type: "compaction",
          auto: true,
          overflow,
        })
        const ultimo = (yield* resumir(id, marcador.id, overflow)).at(-1)!
        // Sin nada posterior, lo último es el propio pedido reenviado o la continuación.
        expect(ultimo.info.role).toBe("user")
        expect(ultimo.info.id > marcador.id).toBe(true)
        expect(textos(ultimo)).toContain(overflow ? "Cambia de objetivo" : "Continue if you have next steps")
      }).pipe(withCompaction({ llm: model.llmLayer }))
    },
  )
}

itCompaction.instance("sin compactación, dos pedidos del mismo milisegundo se atienden en su orden", () =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const { id } = yield* session.create({})
    const ahora = Date.now()
    yield* pedidoEn(id, "Instrucción inicial", ahora)
    const nuevo = yield* pedidoEn(id, "Cambia de objetivo", ahora)
    const visibles = yield* MessageV2.filterCompactedEffect(id)
    expect(visibles.map(textos)).toEqual(["Instrucción inicial", "Cambia de objetivo"])
    expect(MessageV2.latest(visibles).user?.id).toBe(nuevo.id)
  }).pipe(withCompaction({ llm: llm().llmLayer })),
)
