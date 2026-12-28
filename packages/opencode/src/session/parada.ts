// Lazunox: qué detuvo la persona y qué avisos de trabajos de fondo se entregaron ya. Vive en la base, aparte de los mensajes: editar, deshacer o
// reintentar borra el mensaje donde se pulsó Detener, y con él se perdería la constancia.
//
// Regla tomada de OpenCode v2.6.7 (MIT): `packages/core/src/session/doorbell.ts` y `inbox.ts` `admit`. Allí Detener silencia un timbre guardado en
// la fila de la sesión y repetir una entrega ya admitida no vuelve a tocarlo. Aquí no hay bandeja: se guarda un punto de corte por sesión.
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm"
import { Effect, Result } from "effect"
import type { Database } from "@opencode-ai/core/database/database"
import { MessageTable, SessionAvisoTable, SessionParadaTable, SessionTable } from "@opencode-ai/core/session/sql"
import { ParadaDiario } from "./parada-diario"
import type { MessageID, SessionID } from "./schema"

type DB = Database.Interface["db"]

/** Un pedido que llegó y cuyo turno no terminó. `detenido`: la persona pulsó Detener después de que llegara. */
export interface EnCurso {
  detenido: boolean
  /** Cuándo pulsó Detener. */
  hora?: number
  guardado?: MessageID
  /** Aviso con el resultado de un trabajo: el pedido que lo lanzó. */
  origen?: string
  /** Aviso cuyo pedido de origen se detuvo: se guarda igual, pero ya no pide turno. */
  sinTurno?: boolean
}

/** Una detención que todavía no está en la base. */
export interface Marca {
  readonly sessionID: SessionID
  readonly hora: number
  /** Solo hasta ese pedido. Sin él, todo lo que hubiera al pulsar Detener. */
  readonly corte?: number
  /** Lo que se guardó después de pulsar Detener: es otro pedido y sigue en pie, aunque termine antes de que se anote la parada. */
  readonly posteriores: Set<MessageID>
  /** Copia en disco mientras no esté en la base. */
  readonly archivo?: string
  /** La dejó un motor que se cerró: no se sabe qué vino después, salvo por la hora. */
  readonly recuperada?: boolean
}

/** Lo que el motor recuerda en memoria mientras contesta. Tras un reinicio no hay ninguno en curso y manda lo guardado. */
export function registro() {
  const sesiones = new Map<SessionID, Set<EnCurso>>()
  const marcas = new Set<Marca>()
  const de = (sessionID: SessionID) => [...(sesiones.get(sessionID) ?? [])]
  const marcar = (sessionID: SessionID, corte?: number) => {
    const hora = Date.now()
    const archivo = Result.getOrUndefined(Result.try(() => ParadaDiario.escribir({ sessionID, hora, corte })))
    const marca: Marca = { sessionID, hora, corte, posteriores: new Set(), archivo }
    marcas.add(marca)
    return marca
  }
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
      const marca = marcar(sessionID)
      for (const pedido of de(sessionID)) {
        pedido.detenido = true
        pedido.hora = marca.hora
      }
      return marca
    },
    marcar,
    /** Las que dejó sin anotar un motor que se cerró. */
    recuperar: () =>
      Result.getOrElse(Result.try(ParadaDiario.pendientes), () => []).map(({ archivo, entrada }) => {
        const marca: Marca = { ...entrada, posteriores: new Set(), archivo, recuperada: true }
        marcas.add(marca)
        return marca
      }),
    anotada: (marca: Marca) => {
      marcas.delete(marca)
      if (marca.archivo) Result.try(() => ParadaDiario.borrar(marca.archivo!))
    },
    /** Detenciones de una sesión que aún no están en la base. */
    sinAnotar: (sessionID: SessionID) => [...marcas].filter((marca) => marca.sessionID === sessionID),
    /** Hora de la última detención que aún no está en la base. */
    porAnotar: (sessionID: SessionID) =>
      [...marcas].reduce<number | undefined>(
        (hora, marca) => (marca.sessionID === sessionID ? Math.max(hora ?? 0, marca.hora) : hora),
        undefined,
      ),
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
 * Lo que la persona escriba después de detener tiene que quedar detrás del corte, aunque el reloj del equipo retroceda. `porAnotar`: hora de una
 * detención que todavía no está en la base; su corte será, como mucho, el último pedido que haya.
 */
export const siguiente = Effect.fnUntraced(function* (db: DB, sessionID: SessionID, porAnotar?: number) {
  const parada = yield* leer(db, sessionID)
  const ultimo = porAnotar === undefined ? undefined : yield* ultimoPedido(db, sessionID)
  return Math.max(parada?.corte ?? -1, ultimo?.created ?? -1, porAnotar ?? -1) + 1
})

/** Hasta qué pedido llega la parada, o nada si no había ninguno. */
export const corteDe = Effect.fnUntraced(function* (db: DB, marca: Marca) {
  if (marca.corte !== undefined) return marca.corte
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
  const ultimo = yield* ultimoPedido(db, marca.sessionID, marca.recuperada ? marca.hora + 1 : posterior?.created)
  return ultimo?.created
})

export const anotar = Effect.fnUntraced(function* (db: DB, marca: Marca) {
  const corte = yield* corteDe(db, marca)
  if (corte !== undefined) yield* cortar(db, marca.sessionID, corte, marca.hora)
  return corte
})

/** Mensajes que trajeron el resultado de un trabajo de fondo. */
export const mensajesDeAviso = (db: DB, sessionID: SessionID) =>
  db
    .select({ id: SessionAvisoTable.message_id })
    .from(SessionAvisoTable)
    .where(eq(SessionAvisoTable.session_id, sessionID))
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((filas) => new Set<string>(filas.map((fila) => fila.id))),
    )

/** Una sesión y las que la crearon, de abajo arriba. Vacío: ya no existe. */
export const cadena = Effect.fnUntraced(function* (db: DB, sessionID: SessionID) {
  const vistas: SessionID[] = []
  const subir = (id: SessionID): Effect.Effect<void> =>
    db
      .select({ parent: SessionTable.parent_id })
      .from(SessionTable)
      .where(eq(SessionTable.id, id))
      .get()
      .pipe(
        Effect.orDie,
        Effect.flatMap((fila) => {
          if (!fila) return Effect.void
          vistas.push(id)
          return fila.parent && !vistas.includes(fila.parent) ? subir(fila.parent) : Effect.void
        }),
      )
  yield* subir(sessionID)
  return vistas
})

/**
 * Cómo quedó el turno que lanzó un trabajo. Sube por las sesiones que lo crearon: el trabajo de un ayudante también se detiene con la
 * conversación principal. `ajeno`: ese turno no pertenece a `raiz` ni a sus ayudantes.
 */
export const situacion = Effect.fnUntraced(function* (
  db: DB,
  raiz: SessionID,
  origen: { sessionID: SessionID; turno: MessageID },
  pendientes: readonly Marca[] = [],
) {
  const sesiones = yield* cadena(db, origen.sessionID)
  // La sesión del ayudante se borró: ya no se puede acreditar de quién era.
  if (sesiones.length === 0) return "borrado" as const
  if (!sesiones.includes(raiz)) return "ajeno" as const
  const turno = yield* db
    .select({ created: MessageTable.time_created })
    .from(MessageTable)
    .where(and(eq(MessageTable.id, origen.turno), eq(MessageTable.session_id, origen.sessionID), deUsuario))
    .get()
    .pipe(Effect.orDie)
  if (!turno) return "borrado" as const
  // Puede haberse cortado el turno antes de que la escritura diferida de su parada haya terminado.
  for (const marca of pendientes) {
    if (marca.sessionID !== origen.sessionID || marca.posteriores.has(origen.turno)) continue
    const corte = yield* corteDe(db, marca)
    if (corte !== undefined && turno.created <= corte) return "detenido" as const
  }
  const paradas = yield* db
    .select()
    .from(SessionParadaTable)
    .where(inArray(SessionParadaTable.session_id, sesiones))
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
