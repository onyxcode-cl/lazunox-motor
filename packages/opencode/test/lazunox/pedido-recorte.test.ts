import { expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Effect, Exit } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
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

it.instance("si falla una parte del reemplazo, se conservan el recorte y su historial hasta admitir el reintento", () =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const sessions = yield* Session.Service
    const prompt = yield* SessionPrompt.Service
    const revert = yield* SessionRevert.Service
    const { id: sessionID } = yield* sessions.create({ title: "Edición sin proveedor" })
    const primero = yield* userMsg(sessionID, "Primero")
    yield* assistantMsg(sessionID, primero.id, { text: "Respuesta inicial" })
    const original = yield* userMsg(sessionID, "Original")
    yield* sessions.updatePart({
      id: PartID.ascending(),
      sessionID,
      messageID: original.id,
      type: "text",
      text: " con segunda parte",
    })
    yield* assistantMsg(sessionID, original.id, { text: "Respuesta posterior" })
    const antes = yield* mensajes(sessionID)
    expect(antes.map(contenido)).toEqual([
      "Primero",
      "Respuesta inicial",
      "Original con segunda parte",
      "Respuesta posterior",
    ])
    const recorte = yield* revert.revert({ sessionID, messageID: original.id })
    expect(recorte.revert?.messageID).toBe(original.id)
    expect(yield* mensajes(sessionID)).toEqual(antes)

    const messageID = MessageID.ascending()
    const envio: SessionPrompt.PromptInput = {
      sessionID,
      messageID,
      agent: "build",
      model: ref,
      noReply: true,
      parts: [{ type: "text", text: "Reemplazo" }],
    }
    // Solo falla la parte de este pedido. Retirar el disparador incluso si la admisión termina con un defecto.
    const fallo = yield* Effect.acquireUseRelease(
      db
        .run(
          sql.raw(`CREATE TRIGGER fallo_recorte BEFORE INSERT ON part
        WHEN NEW.message_id = '${messageID}' BEGIN SELECT RAISE(ABORT, 'disco lleno'); END`),
        )
        .pipe(Effect.orDie),
      () => prompt.admitir(envio).pipe(Effect.exit),
      () => db.run(sql.raw("DROP TRIGGER fallo_recorte")).pipe(Effect.orDie),
    )
    expect(Exit.isFailure(fallo) && PedidoGuardado.rechazo(fallo.cause)).toMatchObject({ status: 500 })
    const marca = (yield* sessions.get(sessionID)).revert
    const trasFallo = yield* mensajes(sessionID)
    expect(trasFallo.some((m) => m.info.id === messageID)).toBe(false)
    expect({ marca, historial: trasFallo }).toEqual({ marca: recorte.revert, historial: antes })

    const admitido = yield* prompt.admitir(envio)
    expect(admitido.mensaje.info.id).toBe(messageID)
    expect((yield* sessions.get(sessionID)).revert).toBeUndefined()
    const final = yield* mensajes(sessionID)
    expect(final).toHaveLength(3)
    expect(final.slice(0, 2)).toEqual(antes.slice(0, 2))
    expect(final[2]!.info).toMatchObject({ id: messageID, sessionID, role: "user", noReply: true })
    expect(contenido(final[2]!)).toBe("Reemplazo")
  }),
)
