import { expect, spyOn } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { sql } from "drizzle-orm"
import { Cause, Effect, Exit } from "effect"
import { ChildProcessSpawner } from "effect/unstable/process"
import { isSqlError } from "effect/unstable/sql/SqlError"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { EventV2Bridge } from "@/event-v2-bridge"
import { SessionPrompt } from "@/session/prompt"
import { SessionRevert } from "@/session/revert"
import { MessageID, PartID } from "@/session/schema"
import { Session } from "@/session/session"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { raizSinServidor, reemplazos } from "./bucle-util"
import { assistantMsg, ref, userMsg } from "./compactacion-util"
import { contenido, mensajes } from "./pedidos-util"

const it = testEffect(LayerNode.compile(raizSinServidor, reemplazos))

it.instance("si SQLite rechaza la parte tool de la orden, se conserva el recorte sin publicar bajas ni altas", () =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const { directory } = yield* TestInstance
    const sessions = yield* Session.Service
    const prompt = yield* SessionPrompt.Service
    const revert = yield* SessionRevert.Service
    const eventos = yield* EventV2Bridge.Service
    const procesos = yield* ChildProcessSpawner.ChildProcessSpawner
    const { id: sessionID } = yield* sessions.create({ title: "Fallo al guardar una orden" })
    const publicados: string[] = []
    const quitar = yield* eventos.listen((evento) =>
      Effect.sync(() => {
        const datos = evento.data as { sessionID?: string; info?: { revert?: unknown } }
        if (datos?.sessionID !== sessionID) return
        switch (evento.type) {
          case SessionV1.Event.MessageRemoved.type:
          case SessionV1.Event.PartRemoved.type:
          case SessionV1.Event.MessageUpdated.type:
          case SessionV1.Event.PartUpdated.type:
            publicados.push(evento.type)
            break
          case SessionV1.Event.Updated.type:
            if (!datos.info?.revert) publicados.push("session.updated/sin-recorte")
            break
        }
      }),
    )
    yield* Effect.addFinalizer(() => quitar)

    const original = yield* userMsg(sessionID, "Prefijo")
    const corte = PartID.ascending()
    yield* sessions.updatePart({ id: corte, sessionID, messageID: original.id, type: "text", text: " oculto" })
    yield* assistantMsg(sessionID, original.id, { text: "Respuesta anterior" })
    const antes = yield* mensajes(sessionID)
    expect(antes.map(contenido)).toEqual(["Prefijo oculto", "Respuesta anterior"])
    const recorte = yield* revert.revert({ sessionID, messageID: original.id, partID: corte })
    expect(recorte.revert).toMatchObject({ messageID: original.id, partID: corte })
    // Verificar que el observador recibe las altas antes de medir la operación fallida.
    expect(publicados).toContain(SessionV1.Event.MessageUpdated.type)
    expect(publicados).toContain(SessionV1.Event.PartUpdated.type)
    publicados.length = 0

    const messageID = MessageID.ascending()
    const marcador = join(directory, "orden-iniciada.txt")
    expect(existsSync(marcador)).toBe(false)
    const command = "echo iniciado > orden-iniciada.txt"
    // El disparador exige que ya estén el texto de usuario y el asistente de esta orden.
    const disparador = sql.raw(`CREATE TEMP TRIGGER fallo_tool_recorte BEFORE INSERT ON main.part
      WHEN NEW.session_id = '${sessionID}'
        AND json_extract(NEW.data, '$.type') = 'tool'
        AND json_extract(NEW.data, '$.state.status') = 'running'
        AND EXISTS (SELECT 1 FROM message WHERE id = NEW.message_id AND json_extract(data, '$.parentID') = '${messageID}')
        AND EXISTS (SELECT 1 FROM part WHERE message_id = '${messageID}' AND json_extract(data, '$.type') = 'text')
      BEGIN SELECT RAISE(ABORT, 'fallo al insertar tool de la orden'); END`)
    let lanzamientos = 0
    const salida = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.acquireRelease(db.run(disparador).pipe(Effect.orDie), () =>
          db.run(sql.raw("DROP TRIGGER temp.fallo_tool_recorte")).pipe(Effect.orDie),
        )
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            spyOn(procesos, "spawn").mockImplementation(() => {
              lanzamientos++
              return Effect.die(new Error("No se debe iniciar un proceso"))
            }),
          ),
          (espia) => Effect.sync(() => espia.mockRestore()),
        )
        return yield* prompt.shell({ sessionID, messageID, agent: "build", model: ref, command }).pipe(Effect.exit)
      }),
    )
    expect(lanzamientos).toBe(0)
    expect(existsSync(marcador)).toBe(false)
    if (Exit.isSuccess(salida)) throw new Error("Se aceptó la orden pese al fallo de SQLite")
    // Desempaquetar tanto los errores de consulta de Drizzle como el error del controlador SQL.
    const motivos: string[] = []
    let error: unknown = Cause.squash(salida.cause)
    while (error && motivos.length < 8) {
      motivos.push(error instanceof Error ? error.message : String(error))
      error = isSqlError(error)
        ? error.reason.cause
        : typeof error === "object" && "cause" in error
          ? error.cause
          : undefined
    }
    expect(motivos.join("\n")).toContain("fallo al insertar tool de la orden")
    const marca = (yield* sessions.get(sessionID)).revert
    const historial = yield* mensajes(sessionID)
    expect({ publicados, marca, historial }).toEqual({ publicados: [], marca: recorte.revert, historial: antes })
  }),
)
