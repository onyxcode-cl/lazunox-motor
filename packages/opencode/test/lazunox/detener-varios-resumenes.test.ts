import { expect } from "bun:test"
import { Effect } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Agent } from "@/agent/agent"
import { EventV2Bridge } from "@/event-v2-bridge"
import { confirmaciones, vistaConfirmaciones } from "@/session/confirmaciones"
import { DetenerPedidos } from "@/session/detener-pedidos"
import { Detenido } from "@/session/detenido"
import { MessageV2 } from "@/session/message-v2"
import { Parada } from "@/session/parada"
import { RecorteResumen } from "@/session/recorte-resumen"
import { MessageID, PartID } from "@/session/schema"
import { Session } from "@/session/session"
import { Todo } from "@/session/todo"
import { testEffect } from "../lib/effect"
import { assistantMsg, userMsg } from "./compactacion-util"

const it = testEffect(
  LayerNode.compile(
    LayerNode.group([
      Session.node,
      SessionProjector.node,
      Database.node,
      EventV2Bridge.node,
      CrossSpawnSpawner.node,
      Todo.node,
      Agent.node,
    ]),
  ),
)

it.instance("Detener anula los dos cierres del mismo marcador aunque luego se borre el último", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const database = yield* Database.Service
    const detenidos = DetenerPedidos.crear({
      sessions,
      database,
      todos: yield* Todo.Service,
      agents: yield* Agent.Service,
    })
    const { id: sessionID } = yield* sessions.create({})
    const previo = yield* userMsg(sessionID, "Conserva el dato anterior.")
    const respuesta = yield* assistantMsg(sessionID, previo.id, { text: "DATO-PREVIO" })
    const pedido = yield* userMsg(sessionID, "Termina ORDEN-DETENIDA.")
    if (pedido.role !== "user" || respuesta.role !== "assistant") throw new Error("Falta el turno de control")
    const mensajes = yield* sessions.messages({ sessionID })
    const seleccion = RecorteResumen.seleccionar(undefined, mensajes, 4000, false)
    const pares = confirmaciones(seleccion, mensajes, undefined, pedido, 4000)
    expect(pares?.valores).toEqual(["DATO-PREVIO", ""])
    // El marcador va después del pedido incluso cuando todas las escrituras caen en el mismo milisegundo.
    const marcador = yield* sessions.updateMessage({
      ...pedido,
      id: MessageID.ascending(),
      time: { created: pedido.time.created + 1 },
    })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      sessionID,
      messageID: marcador.id,
      type: "compaction",
      auto: true,
    })

    // El reintento ya se guardó y el motor se cerró antes de borrar el primer resumen.
    const cierres = [MessageID.ascending(), MessageID.ascending()]
    for (const [i, messageID] of cierres.entries()) {
      const created = marcador.time.created + i + 1
      yield* sessions.updateMessage({
        ...respuesta,
        id: messageID,
        parentID: marcador.id,
        summary: true,
        agent: "compaction",
        mode: "compaction",
        time: { created, completed: created },
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        sessionID,
        messageID,
        type: "text",
        text: "Intento " + i + " de ORDEN-DETENIDA.",
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        sessionID,
        messageID,
        type: "text",
        synthetic: true,
        text: RecorteResumen.redactar(seleccion),
        metadata: {
          [Detenido.CITAS]: seleccion.citas,
          [Detenido.ORIGEN_CITAS]: seleccion.de,
          [Detenido.RESPUESTAS]: pares,
        },
      })
    }
    const visible = Effect.fnUntraced(function* () {
      const msgs = yield* MessageV2.filterCompactedEffect(sessionID)
      const resumenes = msgs.filter((m) => m.info.role === "assistant" && m.info.summary)
      expect(resumenes).toHaveLength(1)
      return vistaConfirmaciones(resumenes[0], pedido, 100_000)
    })
    const antes = yield* visible()
    expect(antes.info.id).toBe(cierres[1])
    expect(JSON.stringify(antes)).toContain("respuesta_asistente")

    const marca: Parada.Marca = {
      sessionID,
      hora: marcador.time.created + 3,
      corte: pedido.time.created,
      posteriores: new Set(),
    }
    yield* database.db.transaction(
      () =>
        Effect.gen(function* () {
          const corte = yield* Parada.anotar(database.db, marca)
          if (corte === undefined) throw new Error("No se anotó la parada")
          yield* detenidos.marcar(marca, corte)
        }),
      { behavior: "immediate" },
    )

    for (const messageID of cierres.toReversed()) {
      if (messageID === cierres[0]) yield* sessions.removeMessage({ sessionID, messageID: cierres[1] })
      const resumen = yield* visible()
      expect(resumen.info.id).toBe(messageID)
      const texto = resumen.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n")
      expect(texto).not.toContain("ORDEN-DETENIDA")
      expect(texto).toContain("DATO-PREVIO")
      expect(texto).not.toContain("respuesta_asistente")
      expect(JSON.stringify(resumen)).not.toContain(Detenido.RESPUESTAS)
      expect(Detenido.vigente(resumen)?.tipo).toBe("resumen")
    }
  }),
)
