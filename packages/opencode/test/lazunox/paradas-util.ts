// Sesión de ensayo para Detener y avisos: bucle real, base real y proveedor HTTP falso. Lo usan paradas.test.ts y parada-espera.test.ts.
import { Database } from "@opencode-ai/core/database/database"
import { SessionParadaTable } from "@opencode-ai/core/session/sql"
import { eq } from "drizzle-orm"
import { Effect, Fiber } from "effect"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Session } from "@/session/session"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionRevert } from "../../src/session/revert"
import { SessionStatus } from "../../src/session/status"
import type { MessageID, SessionID } from "../../src/session/schema"
import { pollWithTimeout } from "../lib/effect"
import { useServerConfig } from "./bucle-util"

export const modelo = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") }
export const texto = (text: string) => [{ type: "text" as const, text }]

export const montar = Effect.fn("test.montar")(function* () {
  const { llm, dir } = yield* useServerConfig()
  const prompt = yield* SessionPrompt.Service
  const sessions = yield* Session.Service
  const revert = yield* SessionRevert.Service
  const { db } = yield* Database.Service
  const nueva = (parentID?: SessionID) =>
    sessions.create({ title: "Lazunox", parentID, permission: [{ permission: "*", pattern: "*", action: "allow" }] })
  const pide = (sessionID: SessionID, t: string) =>
    prompt.prompt({ sessionID, agent: "build", model: modelo, parts: texto(t) })
  const usuarios = (sessionID: SessionID) =>
    sessions.messages({ sessionID }).pipe(Effect.map((ms) => ms.filter((m) => m.info.role === "user")))
  const ultimo = (sessionID: SessionID) => usuarios(sessionID).pipe(Effect.map((ms) => ms.at(-1)!.info.id))
  /** Pedido completo. Devuelve su turno. */
  const hecho = Effect.fnUntraced(function* (sessionID: SessionID, t: string) {
    yield* llm.text("listo")
    yield* pide(sessionID, t)
    return (yield* usuarios(sessionID)).findLast((m) => m.parts.some((p) => p.type === "text" && p.text === t))!.info.id
  })
  /** Pedido que se queda en marcha dentro del modelo. */
  const enMarcha = Effect.fnUntraced(function* (sessionID: SessionID, t: string) {
    const n = yield* llm.calls
    yield* llm.hang
    const fibra = yield* pide(sessionID, t).pipe(Effect.forkChild)
    yield* llm.wait(n + 1)
    return { fibra, turno: yield* ultimo(sessionID) }
  })
  const detenido = Effect.fnUntraced(function* (sessionID: SessionID, t: string) {
    const { fibra, turno } = yield* enMarcha(sessionID, t)
    yield* prompt.cancel(sessionID)
    yield* Fiber.await(fibra)
    return turno
  })
  const avisa = (sessionID: SessionID, turno: MessageID | null, ids: string[], origen = sessionID) =>
    prompt.avisar({
      sessionID,
      parts: texto("AVISO " + ids.join()),
      aviso: { ids, sessionID: origen, turno, nota: { text: "NOTA " + ids.join(), metadata: { note: true } } },
    })
  const libre = (sessionID: SessionID) =>
    pollWithTimeout(
      Effect.gen(function* () {
        const status = yield* SessionStatus.Service
        return (yield* status.get(sessionID)).type === "idle" ? true : undefined
      }),
      "la sesión no quedó libre",
      "10 seconds",
    )
  const escritos = (sessionID: SessionID) =>
    usuarios(sessionID).pipe(
      Effect.map((ms) =>
        ms.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" && /^(NOTA|AVISO)/.test(p.text) ? [p.text] : []))),
      ),
    )
  const parada = (sessionID: SessionID) =>
    db.select().from(SessionParadaTable).where(eq(SessionParadaTable.session_id, sessionID)).get().pipe(Effect.orDie)
  const errores: string[] = []
  const quitar = yield* (yield* EventV2Bridge.Service).listen((evento) =>
    Effect.sync(() => void (evento.type === Session.Event.Error.type && errores.push(JSON.stringify(evento.data)))),
  )
  yield* Effect.addFinalizer(() => quitar)
  return {
    errores,
    llm,
    dir,
    prompt,
    sessions,
    revert,
    db,
    nueva,
    pide,
    usuarios,
    ultimo,
    hecho,
    enMarcha,
    detenido,
    avisa,
    libre,
    escritos,
    parada,
  }
})
