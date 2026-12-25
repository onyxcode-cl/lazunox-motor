// Lazunox: un pedido sin contestar no puede quedar solo dentro de un resumen. Se guarda detrás de él y el modelo lo lee una sola vez.
import { describe, expect } from "bun:test"
import { Database } from "@opencode-ai/core/database/database"
import { SessionParadaTable } from "@opencode-ai/core/session/sql"
import { Effect } from "effect"
import { Continuidad } from "@/session/continuidad"
import { MessageV2 } from "@/session/message-v2"
import { SessionCompaction } from "../../src/session/compaction"
import { SessionPrompt } from "../../src/session/prompt"
import { Session } from "@/session/session"
import { MessageID, SessionID } from "@/session/schema"
import { reply as respuesta } from "../lib/llm-server"
import { useServerConfig } from "./bucle-util"
import {
  assistantMsg,
  cfg,
  createModel,
  itCompaction,
  llm,
  plano,
  ref,
  reply,
  userMsg,
  withCompaction,
} from "./compactacion-util"
import { it } from "./pedidos-util"

const PENDIENTE = "Reserva la sala PENDIENTE-A."
const SIGUIENTE = "Avisa al equipo SIGUIENTE-B."

/** Poco hablado: todo cabe en lo que la compactación conservaría, así que no hay nada que recortar y se resume entero. */
const historia = (id: SessionID) =>
  Effect.gen(function* () {
    const user = yield* userMsg(id, "Escribe la parte 1")
    yield* assistantMsg(id, user.id, { text: "Parte 1 escrita.", tokens: 400 })
  })

const compactar = (sessionID: SessionID, auto: boolean) =>
  Effect.gen(function* () {
    yield* SessionCompaction.use.create({ sessionID, agent: "build", model: ref, auto })
    const messages = MessageV2.filterCompacted(yield* MessageV2.stream(sessionID))
    yield* SessionCompaction.use.process({ sessionID, messages, parentID: messages.at(-1)!.info.id, auto })
    return yield* visibles(sessionID)
  })

const visibles = (sessionID: SessionID) =>
  MessageV2.stream(sessionID).pipe(Effect.map((msgs) => MessageV2.filterCompacted(msgs)))

const pedidos = (msgs: Effect.Success<ReturnType<typeof visibles>>) =>
  msgs.filter(Continuidad.pedidoReal).map((m) => m.info.id)

const enviado = (msgs: Effect.Success<ReturnType<typeof visibles>>) =>
  MessageV2.toModelMessagesEffect(msgs, createModel({ context: 100_000, output: 32_000 }))

describe("un pedido sin contestar al compactar", () => {
  for (const auto of [true, false])
    itCompaction.instance(
      `sigue en la conversación tras el resumen ${auto ? "automático" : "a mano"} y otro mensaje`,
      () => {
        const model = llm()
        for (let i = 0; i < 2; i++) model.push(reply("Parte 1 escrita."))
        return Effect.gen(function* () {
          const { id } = yield* (yield* Session.Service).create({})
          yield* historia(id)
          const a = yield* userMsg(id, PENDIENTE)
          yield* compactar(id, auto)
          // Un segundo resumen antes de contestarlo tampoco lo borra.
          yield* compactar(id, auto)
          const b = yield* userMsg(id, SIGUIENTE)
          const msgs = yield* visibles(id)
          expect(pedidos(Continuidad.sinCitados(msgs, b.id))).toEqual([a.id, b.id])
          const usuario = (yield* enviado(msgs)).filter((m) => m.role === "user")
          expect(plano(usuario).split("PENDIENTE-A")).toHaveLength(2)
        }).pipe(withCompaction({ llm: model.llmLayer }))
      },
    )

  itCompaction.instance("mientras la continuación lo cita, sale de su sitio para que se lea una vez", () => {
    const model = llm()
    model.push(reply("Parte 1 escrita."))
    return Effect.gen(function* () {
      const { id } = yield* (yield* Session.Service).create({})
      yield* historia(id)
      const a = yield* userMsg(id, PENDIENTE)
      const msgs = yield* compactar(id, true)
      expect(pedidos(msgs)).toEqual([a.id])
      expect(Continuidad.reanudacion(msgs.at(-1)!)).toBe(true)
      expect(pedidos(Continuidad.sinCitados(msgs, msgs.at(-1)!.info.id))).toEqual([])
    }).pipe(withCompaction({ llm: model.llmLayer }))
  })

  itCompaction.instance("si la persona lo detuvo, el resumen no lo trae de vuelta", () => {
    const model = llm()
    model.push(reply("Parte 1 escrita."))
    return Effect.gen(function* () {
      const { id } = yield* (yield* Session.Service).create({})
      const { db } = yield* Database.Service
      yield* historia(id)
      const a = yield* userMsg(id, PENDIENTE)
      const marca = { session_id: id, corte: a.time.created, hora: a.time.created }
      yield* db.insert(SessionParadaTable).values(marca).run().pipe(Effect.orDie)
      yield* Effect.promise(() => Bun.sleep(2))
      const b = yield* userMsg(id, SIGUIENTE)
      expect(pedidos(yield* compactar(id, false))).toEqual([b.id])
    }).pipe(withCompaction({ llm: model.llmLayer }))
  })

  itCompaction.instance("si la persona configuró que no se conserve nada, se respeta", () => {
    const model = llm()
    model.push(reply("Parte 1 escrita."))
    return Effect.gen(function* () {
      const { id } = yield* (yield* Session.Service).create({})
      yield* historia(id)
      yield* userMsg(id, PENDIENTE)
      expect(pedidos(yield* compactar(id, false))).toEqual([])
    }).pipe(withCompaction({ llm: model.llmLayer, config: cfg({ tail_turns: 0 }) }))
  })

  it.instance("si el proveedor falla justo después del resumen, el mensaje siguiente llega con los dos", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const prompt = yield* SessionPrompt.Service
      const { id } = yield* (yield* Session.Service).create({ title: "Sin contestar" })
      const pedir = (text: string, messageID?: MessageID) =>
        prompt.prompt({ sessionID: id, messageID, agent: "build", parts: [{ type: "text", text }] })
      yield* llm.push(respuesta().text("Lista.").usage({ input: 99_000, output: 50 }).stop())
      yield* pedir("Escribe la parte 1")
      yield* llm.text("Parte 1 escrita.")
      yield* llm.error(400, { error: { message: "simulado" } })
      yield* pedir(PENDIENTE)
      yield* llm.text("Hechos los dos.")
      yield* pedir(SIGUIENTE)
      const cuerpos = (yield* llm.hits).map((h) => h.body.messages as { role: string; content: unknown }[])
      expect(cuerpos).toHaveLength(4)
      const usuario = cuerpos.map((c) => JSON.stringify(c.filter((m) => m.role === "user")))
      // Con la continuación, una vez y al final. Después, en su sitio y delante del nuevo.
      expect(usuario[2]!.split("PENDIENTE-A")).toHaveLength(2)
      expect(JSON.stringify(cuerpos[2]!.at(-1))).toMatch(
        /pedido nuevo de la persona:\\n\\nReserva la sala PENDIENTE-A\."/,
      )
      expect(usuario[3]!.split("PENDIENTE-A")).toHaveLength(2)
      expect(usuario[3]!.indexOf("PENDIENTE-A")).toBeLessThan(usuario[3]!.indexOf("SIGUIENTE-B"))
    }),
  )
})
