// El orden entre lo que escribe la persona y lo que añade el motor al compactar no puede depender del milisegundo en que llega.
import { expect, spyOn } from "bun:test"
import { Effect } from "effect"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionCompaction } from "@/session/compaction"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID, type SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { itCompaction, llm, ref, reply, userMsg, withCompaction } from "./compactacion-util"

const textos = (m: SessionV1.WithParts) =>
  m.parts.flatMap((p) => (p.type === "text" && p.text.trim() ? [p.text] : [])).join("|")

/** Un pedido guardado en un instante exacto, con el identificador siguiente. */
const pedidoEn = Effect.fnUntraced(function* (sessionID: SessionID, text: string, created: number, reservado?: MessageID) {
  const session = yield* Session.Service
  const msg = yield* session.updateMessage({
    id: reservado ?? MessageID.ascending(),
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
    `un pedido iniciado tras el marcador y persistido al cerrar el resumen sigue siendo el último con overflow=${overflow}`,
    () => {
      const model = llm()
      model.push(reply("Trabajo previo"))
      return Effect.gen(function* () {
        const session = yield* Session.Service
        const { id } = yield* session.create({})
        yield* userMsg(id, "Antecedentes")
        yield* userMsg(id, "Instrucción inicial")
        const marcador = yield* marcar(id, overflow)
        const reservado = MessageID.ascending()
        const creado = Date.now()
        yield* resumir(id, marcador.id, overflow)
        const nuevo = yield* pedidoEn(id, "Cambia de objetivo", creado, reservado)
        const visibles = yield* MessageV2.filterCompactedEffect(id)
        console.log('orden', JSON.stringify(visibles.map(m=>[m.info.time.created, m.info.id, textos(m).slice(0,35)])))
        expect(visibles.some(m=>m.info.id===nuevo.id)).toBe(true)
        expect(MessageV2.latest(visibles).user?.id).toBe(nuevo.id)
        expect(visibles.at(-1)!.info.id).toBe(nuevo.id)
      }).pipe(withCompaction({ llm: model.llmLayer }))
    },
  )
  itCompaction.instance(
    `un pedido que se inicia antes y se persiste justo después de mirar sigue siendo el último con overflow=${overflow}`,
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
        const reservado = MessageID.ascending()
        const creado = Date.now()
        // La compuerta: la lectura de mensajes posteriores ya terminó sin ver ninguno y entonces se guarda el pedido.
        const leerPagina = MessageV2.page
        const pagina = spyOn(MessageV2, "page").mockImplementation((input) =>
          leerPagina(input).pipe(
            Effect.tap(() =>
              input.partType === "compaction" && nuevos.length === 0
                ? pedidoEn(id, "Cambia de objetivo", creado, reservado).pipe(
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
}
