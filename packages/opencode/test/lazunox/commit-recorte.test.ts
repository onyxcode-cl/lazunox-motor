import { expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Cause, Effect, Exit } from "effect"
import { isSqlError } from "effect/unstable/sql/SqlError"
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

it.instance("si falla el COMMIT exterior, la edición conserva el recorte sin publicar bajas ni altas", () =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const sessions = yield* Session.Service
    const prompt = yield* SessionPrompt.Service
    const revert = yield* SessionRevert.Service
    const eventos = yield* EventV2Bridge.Service
    const { id: sessionID } = yield* sessions.create({ title: "Fallo al confirmar" })
    const original = yield* userMsg(sessionID, "Prefijo")
    const corte = PartID.ascending()
    yield* sessions.updatePart({ id: corte, sessionID, messageID: original.id, type: "text", text: " anterior" })
    const posterior = yield* assistantMsg(sessionID, original.id, { text: "Respuesta anterior" })
    const antes = yield* mensajes(sessionID)
    expect(antes.map(contenido)).toEqual(["Prefijo anterior", "Respuesta anterior"])
    const recorte = yield* revert.revert({ sessionID, messageID: original.id, partID: corte })
    expect(recorte.revert).toMatchObject({ messageID: original.id, partID: corte })

    const messageID = MessageID.ascending()
    const envio: SessionPrompt.PromptInput = {
      sessionID,
      messageID,
      agent: "build",
      model: ref,
      noReply: true,
      parts: [{ type: "text", text: "Reemplazo" }],
    }
    const publicados: string[] = []
    const quitar = yield* eventos.listen((evento) =>
      Effect.sync(() => {
        const datos = evento.data as {
          sessionID?: string
          messageID?: string
          partID?: string
          info?: { id: string; revert?: unknown }
          part?: { messageID: string; id: string }
        }
        if (datos?.sessionID !== sessionID) return
        switch (evento.type) {
          case SessionV1.Event.MessageRemoved.type:
            publicados.push(`message.removed/${datos.messageID}`)
            break
          case SessionV1.Event.PartRemoved.type:
            publicados.push(`message.part.removed/${datos.messageID}/${datos.partID}`)
            break
          case SessionV1.Event.MessageUpdated.type:
            publicados.push(`message.updated/${datos.info?.id}`)
            break
          case SessionV1.Event.PartUpdated.type:
            publicados.push(`message.part.updated/${datos.part?.messageID}/${datos.part?.id}`)
            break
          case SessionV1.Event.Updated.type:
            if (!datos.info?.revert) publicados.push("session.updated/sin-recorte")
            break
        }
      }),
    )
    yield* Effect.addFinalizer(() => quitar)

    // La fila apunta a un padre inexistente. Se aceptan el INSERT y los RELEASE de los
    // savepoints internos. SQLite comprueba la referencia al hacer COMMIT exterior.
    const ejecutar = (sentencia: string) => db.run(sql.raw(sentencia)).pipe(Effect.orDie)
    const fallo = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          ejecutar(`CREATE TEMP TABLE fk_commit_recorte (
            id INTEGER PRIMARY KEY,
            padre INTEGER NOT NULL REFERENCES fk_commit_recorte(id) DEFERRABLE INITIALLY DEFERRED
          )`),
          () => ejecutar("DROP TABLE temp.fk_commit_recorte"),
        )
        yield* Effect.acquireRelease(
          ejecutar(`CREATE TEMP TRIGGER fallo_commit_recorte AFTER INSERT ON main.part
            WHEN NEW.message_id = '${messageID}'
            BEGIN INSERT INTO fk_commit_recorte (padre) VALUES (-1); END`),
          () => ejecutar("DROP TRIGGER temp.fallo_commit_recorte"),
        )
        return yield* prompt.admitir(envio).pipe(Effect.exit)
      }),
    )
    if (Exit.isSuccess(fallo)) throw new Error("SQLite confirmó el pedido pese a la referencia pendiente")
    expect(PedidoGuardado.rechazo(fallo.cause).status).toBe(500)
    const error = Cause.squash(fallo.cause)
    const causa = isSqlError(error) && error.reason.cause
    expect(causa instanceof Error ? causa.message : "").toMatch(/FOREIGN KEY constraint failed/i)
    const abortadas = publicados.splice(0)
    const marca = (yield* sessions.get(sessionID)).revert
    const historial = yield* mensajes(sessionID)

    const admitido = yield* prompt.admitir(envio)
    expect(admitido.mensaje.info.id).toBe(messageID)
    expect({ abortadas, marca, historial }).toEqual({ abortadas: [], marca: recorte.revert, historial: antes })
    expect((yield* sessions.get(sessionID)).revert).toBeUndefined()
    const final = yield* mensajes(sessionID)
    expect(final.map(contenido)).toEqual(["Prefijo", "Reemplazo"])
    expect(final.map((m) => m.info.id)).toEqual([original.id, messageID])
    expect(publicados).toContain("session.updated/sin-recorte")
    expect(publicados.filter((e) => e.startsWith("message.")).toSorted()).toEqual(
      [
        `message.removed/${posterior.id}`,
        `message.part.removed/${original.id}/${corte}`,
        `message.updated/${messageID}`,
        ...final[1]!.parts.map((p) => `message.part.updated/${messageID}/${p.id}`),
      ].toSorted(),
    )
  }),
)
