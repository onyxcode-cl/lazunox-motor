import { expect } from "bun:test"
import { Effect } from "effect"
import { vistaConfirmaciones } from "@/session/confirmaciones"
import { SessionCompaction } from "@/session/compaction"
import { Session } from "@/session/session"
import { MessageV2 } from "@/session/message-v2"
import { assistantMsg, itCompaction, llm, ref, reply, userMsg, withCompaction } from "./compactacion-util"

itCompaction.instance(
  "dos resúmenes sin los valores confirman cada respuesta breve junto a su pedido original",
  () => {
    const stub = llm()
    stub.push(reply("## Objective\nSe asignaron identificadores."))
    stub.push(reply("## Objective\nSe actualizó el reparto."))
    return Effect.gen(function* () {
      const sessions = yield* Session.Service
      const sesion = yield* sessions.create({})
      const sessionID = sesion.id
      for (const [pedido, respuesta] of [
        ["Asigna un código a cada zona.", "Norte=KLMA|Centro=PQRT|Sur=VZXD"],
        ["Intercambia el primero y el último.", "Norte=VZXD|Centro=PQRT|Sur=KLMA"],
      ]) {
        const a = yield* userMsg(sessionID, pedido)
        yield* assistantMsg(sessionID, a.id, { text: respuesta })
        const b = yield* userMsg(sessionID, "Otro asunto. ¿Cuántos pares hay en una docena?")
        yield* assistantMsg(sessionID, b.id, { text: "Seis." })
        yield* SessionCompaction.use.create({ sessionID, agent: "build", model: ref, auto: false })
        const messages = yield* MessageV2.filterCompactedEffect(sessionID)
        yield* SessionCompaction.use.process({ sessionID, parentID: messages.at(-1)!.info.id, messages, auto: false })
      }
      const visibles = yield* MessageV2.filterCompactedEffect(sessionID)
      const actual = yield* userMsg(sessionID, "¿Qué código corresponde ahora al sur?")
      if (actual.role !== "user") throw new Error("Falta la consulta")
      const textos = visibles.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])))
      expect(textos.join("")).not.toContain("Norte=VZXD")
      const citas = visibles.flatMap((m) =>
        vistaConfirmaciones(m, actual, 100_000).parts.flatMap((p) =>
          p.type === "text" && p.synthetic && p.metadata?.lazunoxPedidos ? [p.text] : [],
        ),
      )
      expect(citas).toHaveLength(1)
      const pares = JSON.parse(citas[0].split("\n").at(-1)!)
      expect(pares).toContainEqual({
        cita: "Asigna un código a cada zona.",
        respuesta_asistente: "Norte=KLMA|Centro=PQRT|Sur=VZXD",
      })
      expect(pares).toContainEqual({
        cita: "Intercambia el primero y el último.",
        respuesta_asistente: "Norte=VZXD|Centro=PQRT|Sur=KLMA",
      })
      expect(citas[0].split("Norte=VZXD")).toHaveLength(2)
    }).pipe(withCompaction({ llm: stub.llmLayer }))
  },
  { git: true },
)
