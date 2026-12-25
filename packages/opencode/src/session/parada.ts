// Lazunox: qué detuvo la persona y qué avisos de trabajos de fondo se entregaron ya. Vive en la base, aparte de los mensajes: editar, deshacer o
// reintentar borra el mensaje donde se pulsó Detener, y con él se perdería la constancia.
//
// Regla tomada de OpenCode v2.6.7 (MIT): `packages/core/src/session/doorbell.ts` y `inbox.ts` `admit`. Allí Detener silencia un timbre guardado en
// la fila de la sesión y repetir una entrega ya admitida no vuelve a tocarlo. Aquí no hay bandeja: se guarda un punto de corte por sesión.
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "@opencode-ai/core/database/database"
import { MessageTable, SessionAvisoTable, SessionParadaTable, SessionTable } from "@opencode-ai/core/session/sql"
import type { MessageID, SessionID } from "./schema"

type DB = Database.Interface["db"]

/** Un pedido que llegó y cuyo turno no terminó. `detenido`: la persona pulsó Detener después de que llegara. */
export interface EnCurso {
  detenido: boolean
  guardado?: MessageID
}

/** Una detención que todavía no está en la base. */
export interface Marca {
  readonly sessionID: SessionID
  readonly hora: number
  /** Lo que se guardó después de pulsar Detener: es otro pedido y sigue en pie, aunque termine antes de que se anote la parada. */
  readonly posteriores: Set<MessageID>
}

/** Lo que el motor recuerda en memoria mientras contesta. Tras un reinicio no hay ninguno en curso y manda lo guardado. */
export function registro() {
  const sesiones = new Map<SessionID, Set<EnCurso>>()
  const marcas = new Set<Marca>()
  const de = (sessionID: SessionID) => [...(sesiones.get(sessionID) ?? [])]
  return {
    abrir: (sessionID: SessionID) => {
      const pedido: EnCurso = { detenido: false }
      sesiones.set(sessionID, (sesiones.get(sessionID) ?? new Set()).add(pedido))
      return pedido
    },
    cerrar: (sessionID: SessionID, pedido: EnCurso) => {
      const abiertos = sesiones.get(sessionID)
      abiertos?.delete(pedido)
      if (abiertos?.size === 0) sesiones.delete(sessionID)
    },
    de,
    /** Se llama en la misma transacción que lo escribe. */
    guardar: (sessionID: SessionID, pedido: EnCurso, messageID: MessageID) => {
      pedido.guardado = messageID
      if (pedido.detenido) return
      for (const marca of marcas) if (marca.sessionID === sessionID) marca.posteriores.add(messageID)
    },
    detener: (sessionID: SessionID) => {
      for (const pedido of de(sessionID)) pedido.detenido = true
      const marca: Marca = { sessionID, hora: Date.now(), posteriores: new Set() }
      marcas.add(marca)
      return marca
    },
    anotada: (marca: Marca) => void marcas.delete(marca),
    /** Sin sesión, cualquiera: detener una conversación detiene también a sus ayudantes. */
    porAnotar: (sessionID?: SessionID) => [...marcas].some((marca) => !sessionID || marca.sessionID === sessionID),
  }
}

/** Detiene hasta `corte` incluido. Nunca retrocede: una parada anterior sigue valiendo. */
export const cortar = (db: DB, sessionID: SessionID, corte: number, hora = Date.now()) =>
  db
    .insert(SessionParadaTable)
    .values({ session_id: sessionID, corte, hora })
    .onConflictDoUpdate({
      target: SessionParadaTable.session_id,
      set: { corte: sql`max(${SessionParadaTable.corte}, excluded.corte)`, hora: sql`max(${SessionParadaTable.hora}, excluded.hora)` },
    })
    .run()
    .pipe(Effect.orDie, Effect.asVoid)

const leer = (db: DB, sessionID: SessionID) =>
  db.select().from(SessionParadaTable).where(eq(SessionParadaTable.session_id, sessionID)).get().pipe(Effect.orDie)

const deUsuario = sql`json_extract(${MessageTable.data}, '$.role') = 'user'`

const ultimoPedido = (db: DB, sessionID: SessionID, antesDe?: number) =>
  db
    .select({ created: MessageTable.time_created })
    .from(MessageTable)
    .where(
      and(
        eq(MessageTable.session_id, sessionID),
        deUsuario,
        antesDe === undefined ? undefined : lt(MessageTable.time_created, antesDe),
      ),
    )
    .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
    .limit(1)
    .get()
    .pipe(Effect.orDie)

/**
 * Lo que la persona escriba después de detener tiene que quedar detrás del corte, aunque el reloj del equipo retroceda. `porAnotar`: el corte
 * todavía no está en la base y será, como mucho, el último pedido que haya.
 */
export const siguiente = Effect.fnUntraced(function* (db: DB, sessionID: SessionID, porAnotar: boolean) {
  const parada = yield* leer(db, sessionID)
  const ultimo = porAnotar ? yield* ultimoPedido(db, sessionID) : undefined
  return Math.max(parada?.corte ?? -1, ultimo?.created ?? -1) + 1
})

/** Detiene todo lo que había en la conversación al pulsar Detener. */
export const detenerHastaAhora = Effect.fnUntraced(function* (db: DB, marca: Marca) {
  const posterior =
    marca.posteriores.size === 0
      ? undefined
      : yield* db
          .select({ created: MessageTable.time_created })
          .from(MessageTable)
          .where(inArray(MessageTable.id, [...marca.posteriores]))
          .orderBy(MessageTable.time_created)
          .limit(1)
          .get()
          .pipe(Effect.orDie)
  const ultimo = yield* ultimoPedido(db, marca.sessionID, posterior?.created)
  if (ultimo) yield* cortar(db, marca.sessionID, ultimo.created, marca.hora)
})

/**
 * Cómo quedó el turno que lanzó un trabajo. Sube por las sesiones que lo crearon: el trabajo de un ayudante también se detiene con la
 * conversación principal. `ajeno`: ese turno no pertenece a `raiz` ni a sus ayudantes.
 */
export const situacion = Effect.fnUntraced(function* (
  db: DB,
  raiz: SessionID,
  origen: { sessionID: SessionID; turno: MessageID },
) {
  const padre = (id: SessionID) =>
    db.select({ parent: SessionTable.parent_id }).from(SessionTable).where(eq(SessionTable.id, id)).get().pipe(Effect.orDie)
  const primera = yield* padre(origen.sessionID)
  // La sesión del ayudante se borró: ya no se puede acreditar de quién era.
  if (!primera) return "borrado" as const
  const cadena = [origen.sessionID]
  const subir = (id: SessionID | null): Effect.Effect<void> =>
    !id || cadena.includes(id)
      ? Effect.void
      : Effect.suspend(() => {
          cadena.push(id)
          return Effect.flatMap(padre(id), (fila) => subir(fila?.parent ?? null))
        })
  yield* subir(primera.parent)
  if (!cadena.includes(raiz)) return "ajeno" as const
  const turno = yield* db
    .select({ created: MessageTable.time_created })
    .from(MessageTable)
    .where(and(eq(MessageTable.id, origen.turno), eq(MessageTable.session_id, origen.sessionID), deUsuario))
    .get()
    .pipe(Effect.orDie)
  if (!turno) return "borrado" as const
  const paradas = yield* db
    .select()
    .from(SessionParadaTable)
    .where(inArray(SessionParadaTable.session_id, cadena))
    .all()
    .pipe(Effect.orDie)
  return paradas.some((p) => turno.created <= (p.session_id === origen.sessionID ? p.corte : p.hora))
    ? ("detenido" as const)
    : ("vivo" as const)
})

export const entregados = (db: DB, sessionID: SessionID, ids: readonly string[]) =>
  db
    .select({ id: SessionAvisoTable.id })
    .from(SessionAvisoTable)
    .where(and(eq(SessionAvisoTable.session_id, sessionID), inArray(SessionAvisoTable.id, [...ids])))
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((filas) => filas.map((fila) => fila.id)),
    )

export const anotarEntrega = (db: DB, sessionID: SessionID, ids: readonly string[], messageID: MessageID) =>
  db
    .insert(SessionAvisoTable)
    .values([...new Set(ids)].map((id) => ({ session_id: sessionID, id, message_id: messageID, time_created: Date.now() })))
    .run()
    .pipe(Effect.orDie, Effect.asVoid)

export * as Parada from "./parada"
