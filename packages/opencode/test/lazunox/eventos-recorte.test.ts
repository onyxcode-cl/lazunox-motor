import { expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Effect, Exit } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { EventV2Bridge } from "@/event-v2-bridge"
import { PedidoGuardado } from "@/session/pedido-guardado"
import { SessionPrompt } from "@/session/prompt"
import { SessionRevert } from "@/session/revert"
import { MessageID, PartID } from "@/session/schema"
import { Session } from "@/session/session"
import { testEffect } from "../lib/effect"
import { raizSinServidor, reemplazos } from "./bucle-util"
import { assistantMsg, ref, userMsg } from "./compactacion-util"
import { contenido, mensajes } from "./pedidos-util"

const it = testEffect(LayerNode.compile(raizSinServidor, reemplazos))

it.instance("las bajas del recorte solo se publican al confirmar el pedido que lo sustituye", () =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const sessions = yield* Session.Service
    const prompt = yield* SessionPrompt.Service
    const revert = yield* SessionRevert.Service
    const eventos = yield* EventV2Bridge.Service
    const { id: sessionID } = yield* sessions.create({ title: "Recorte parcial" })
    const original = yield* userMsg(sessionID, "Prefijo")
    const corte = PartID.ascending()
    const ultima = PartID.ascending()
    for (const id of [corte, ultima]) {
      yield* sessions.updatePart({ id, sessionID, messageID: original.id, type: "text", text: " oculto" })
    }
    const posterior = yield* assistantMsg(sessionID, original.id, { text: "Respuesta anterior" })
    const recorte = yield* revert.revert({ sessionID, messageID: original.id, partID: corte })
    expect(recorte.revert).toMatchObject({ messageID: original.id, partID: corte })

    // El puente espera al listener durante la publicación. El registro separa ambas admisiones sin pausas ni sondeos.
    const bajas: string[] = []
    const quitar = yield* eventos.listen((evento) =>
      Effect.sync(() => {
        if (evento.type !== SessionV1.Event.MessageRemoved.type && evento.type !== SessionV1.Event.PartRemoved.type)
          return
        const datos = evento.data as { sessionID: string; messageID: string; partID?: string }
        if (datos.sessionID !== sessionID) return
        bajas.push(`${evento.type}/${datos.messageID}/${datos.partID ?? ""}`)
      }),
    )
    yield* Effect.addFinalizer(() => quitar)

    const messageID = MessageID.ascending()
    const envio: SessionPrompt.PromptInput = {
      sessionID,
      messageID,
      agent: "build",
      model: ref,
      noReply: true,
      parts: [{ type: "text", text: "Reemplazo" }],
    }
    const disparador = sql.raw(`CREATE TRIGGER fallo_eventos_recorte BEFORE INSERT ON part
      WHEN NEW.message_id = '${messageID}' BEGIN SELECT RAISE(ABORT, 'disco lleno'); END`)
    const fallo = yield* Effect.acquireUseRelease(
      db.run(disparador).pipe(Effect.orDie),
      () => prompt.admitir(envio).pipe(Effect.exit),
      () => db.run(sql.raw("DROP TRIGGER fallo_eventos_recorte")).pipe(Effect.orDie),
    )
    expect(Exit.isFailure(fallo) && PedidoGuardado.rechazo(fallo.cause)).toMatchObject({ status: 500 })
    const abortadas = bajas.splice(0)

    const admitido = yield* prompt.admitir(envio)
    expect(admitido.mensaje.info.id).toBe(messageID)
    const esperadas = [
      `message.removed/${posterior.id}/`,
      `message.part.removed/${original.id}/${corte}`,
      `message.part.removed/${original.id}/${ultima}`,
    ]
    expect({ abortadas, confirmadas: bajas.toSorted() }).toEqual({ abortadas: [], confirmadas: esperadas.toSorted() })
    expect((yield* mensajes(sessionID)).map(contenido)).toEqual(["Prefijo", "Reemplazo"])
    expect((yield* sessions.get(sessionID)).revert).toBeUndefined()
  }),
)

it.instance("interrumpir un observador de bajas no invalida el pedido ni repone su nota ni silencia al siguiente", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const prompt = yield* SessionPrompt.Service
    const revert = yield* SessionRevert.Service
    const eventos = yield* EventV2Bridge.Service
    const { id: sessionID } = yield* sessions.create({ title: "Observador interrumpido" })
    const original = yield* userMsg(sessionID, "Original")
    const posterior = yield* assistantMsg(sessionID, original.id, { text: "Respuesta anterior" })
    yield* revert.revert({ sessionID, messageID: original.id })
    const nota = "NOTA-PENDIENTE-DEL-RECORTE"
    yield* revert.guardarNota(sessionID, nota)

    let interrupciones = 0
    const primero = yield* eventos.listen((evento) => {
      if (evento.type !== SessionV1.Event.MessageRemoved.type) return Effect.void
      const datos = evento.data as { sessionID: string; messageID: string }
      if (datos.sessionID !== sessionID || datos.messageID !== original.id) return Effect.void
      interrupciones++
      return Effect.interrupt
    })
    yield* Effect.addFinalizer(() => primero)
    const bajas: string[] = []
    const segundo = yield* eventos.listen((evento) =>
      Effect.sync(() => {
        if (evento.type !== SessionV1.Event.MessageRemoved.type) return
        const datos = evento.data as { sessionID: string; messageID: string }
        if (datos.sessionID === sessionID) bajas.push(datos.messageID)
      }),
    )
    yield* Effect.addFinalizer(() => segundo)

    const messageID = MessageID.ascending()
    const resultado = yield* prompt
      .admitir({
        sessionID,
        messageID,
        agent: "build",
        model: ref,
        noReply: true,
        parts: [{ type: "text", text: "Reemplazo" }],
      })
      .pipe(Effect.exit)
    const historial = yield* mensajes(sessionID)
    const pendiente = yield* revert.consumirNota(sessionID)
    expect({
      admitido: Exit.isSuccess(resultado) && resultado.value.mensaje.info.id,
      interrupciones,
      bajas: bajas.toSorted(),
      pendiente,
    }).toEqual({
      admitido: messageID,
      interrupciones: 1,
      bajas: [original.id, posterior.id].toSorted(),
      pendiente: undefined,
    })
    expect(historial.map((m) => m.info.id)).toEqual([messageID])
    expect(contenido(historial[0]!)).toBe("Reemplazo")
    expect(historial[0]!.parts.filter((p) => p.type === "text" && p.text === nota)).toHaveLength(1)
    expect((yield* sessions.get(sessionID)).revert).toBeUndefined()
  }),
)
