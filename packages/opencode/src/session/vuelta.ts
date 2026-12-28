// Cómo se guarda un pedido detenido para que un motor anterior (1.9.2) no lo vuelva a mandar al modelo si la persona regresa a él.
import { Database } from "@opencode-ai/core/database/database"
import { PartTable, TodoTable } from "@opencode-ai/core/session/sql"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { and, eq, sql } from "drizzle-orm"
import { Effect } from "effect"
import { createHash } from "node:crypto"
import { Detenido } from "./detenido"
import * as RecorteResumen from "./recorte-resumen"

/**
 * El motor anterior no conoce la marca de «detenido»: manda todo texto que la app muestra. Por eso en disco queda lo que el modelo debe leer
 * (`Detenido.vista`) y lo demás se guarda, entero, dentro de la marca. Todas las lecturas de este motor lo devuelven a su sitio, así que ni la
 * app ni el resto del código ven la diferencia.
 *
 * Para que la 1.9.2 siga mostrando lo que la persona escribió, el texto pasa a un archivo `text/plain`: la app pinta su dirección cuando no
 * tiene nombre, y el motor no lo manda ni en un turno ni en un resumen.
 */
export const ORIGINALES = "lazunox_originales"
const PUESTA = "lazunox_vuelta"
const PEDIDO = "Pedido detenido, no se envía al modelo: "
const RESPUESTA = "Respuesta detenida, no se envía al modelo: "
const INICIOS = [PEDIDO, RESPUESTA].map((x) => `data:,${x}`)
/** Sin nada ejecutado, el motor anterior mandaría una respuesta vacía, que algunos proveedores rechazan. */
const SIN_HECHOS = "[Respuesta detenida por la persona.]"

type Parte = SessionV1.Part
/** Los tipos de parte que pueden cambiar en disco. */
export const CAMBIAN: ReadonlySet<Parte["type"]> = new Set([
  "text",
  "reasoning",
  "tool",
  "file",
  "subtask",
  "agent",
  "snapshot",
])
type Guardada = { id: string; data: Record<string, unknown> }
type Fila = typeof PartTable.$inferSelect

const datos = (p: Parte) => {
  const { id: _, messageID: __, sessionID: ___, ...data } = p
  return data
}
const igual = (a: Parte, b: Parte) => a === b || JSON.stringify(a) === JSON.stringify(b)
const de = (row: Fila) =>
  ({ ...row.data, id: row.id, sessionID: row.session_id, messageID: row.message_id }) as unknown as Parte

function puesta(p: Parte) {
  if (p.type === "text") return p.metadata?.[PUESTA] === true
  if (p.type === "snapshot") return p.snapshot === PUESTA
  if (p.type === "file") return p.mime === "text/plain" && INICIOS.some((x) => p.url.startsWith(x))
  return p.type === "tool" && "metadata" in p.state && p.state.metadata?.[PUESTA] === true
}

/** ¿Está en disco con otra forma? */
export const guardada = (p: Parte) => puesta(p) || !!Detenido.parte({ parts: [p] })?.metadata?.[ORIGINALES]

function cambiada(p: Parte): Parte {
  if (p.type === "text") return { ...p, metadata: { ...p.metadata, [PUESTA]: true } }
  if (p.type !== "tool" || p.state.status === "pending") return p
  return { ...p, state: { ...p.state, metadata: { ...p.state.metadata, [PUESTA]: true } } } as Parte
}

/** Lo que la persona veía de esa parte. */
function visible(p: Parte) {
  if (p.type === "text") return p.synthetic || p.ignored ? "" : p.text.trim()
  if (p.type === "file") return `[Adjunto: ${p.filename ?? p.mime}]`
  return ""
}

function apartada(p: Parte, rol: "user" | "assistant", mostrar: boolean): Parte {
  const base = { id: p.id, messageID: p.messageID, sessionID: p.sessionID }
  const texto = mostrar ? visible(p) : ""
  if (texto) {
    const path = (rol === "user" ? PEDIDO : RESPUESTA) + texto
    // `%` se escapa: si la persona reenvía el mensaje desde la 1.9.2, el motor decodifica esta dirección.
    return {
      ...base,
      type: "file",
      mime: "text/plain",
      url: `data:,${path.replaceAll("%", "%25")}`,
      source: { type: "file", path, text: { value: "", start: 0, end: 0 } },
    }
  }
  // Un mensaje de la persona con algo que no sea texto cuenta como pedido; en una respuesta, un texto vacío llegaría al modelo.
  return rol === "user"
    ? { ...base, type: "text", text: "", synthetic: true, ignored: true, metadata: { [PUESTA]: true } }
    : { ...base, type: "snapshot", snapshot: PUESTA }
}

/** Las partes de un mensaje tal como van a disco. Lo que no está detenido va como siempre. */
export function guardadas(m: SessionV1.WithParts): Parte[] {
  const d = Detenido.vigente(m)
  if (!d) return m.parts
  const propia = Detenido.parte(m)!
  const vista = new Map<string, Parte>(Detenido.vista(m, RecorteResumen.redactar).parts.map((p) => [p.id, p]))
  const originales: Guardada[] = []
  const partes = m.parts.map((p) => {
    if (p === propia) return p
    const queda = vista.get(p.id)
    if (queda && igual(queda, p)) return p
    originales.push({ id: p.id, data: datos(p) })
    return queda ? cambiada(queda) : apartada(p, m.info.role, d.tipo !== "resumen")
  })
  const marca = (vista.get(propia.id) ?? propia) as SessionV1.TextPart
  const resumen = d.tipo === "resumen" && m.info.role === "assistant"
  const vacia = d.tipo === "respuesta" && !partes.some((p) => p.type === "tool")
  const guardada: Parte = {
    ...marca,
    // La 1.9.2 no muestra lo interno, y este es el único texto que le queda a ese resumen.
    ...(resumen ? { synthetic: false } : {}),
    ...(vacia ? { text: SIN_HECHOS, ignored: false } : {}),
    // En texto y no como objeto: los metadatos que son objetos viajan al proveedor.
    metadata: { ...marca.metadata, [ORIGINALES]: JSON.stringify(originales) },
  }
  return partes.map((p) => (p === propia ? guardada : p))
}

function leer(texto: string): Guardada[] {
  try {
    const valor: unknown = JSON.parse(texto)
    return Array.isArray(valor) ? valor : []
  } catch {
    return []
  }
}

/** ¿Pudo guardarse este original con la forma de esta parte? */
function encaja(p: Parte, x: Guardada, mostrar: boolean) {
  const original = x.data as unknown as Parte
  if (p.type === "tool") return original.type === "tool" && original.callID === p.callID
  if (p.type === "file")
    return INICIOS.some((inicio) => p.url === inicio + visible(original).replaceAll("%", "%25")) && !!visible(original)
  if (p.type === "text" && !p.ignored) return original.type === "text"
  // De lo que se ocultó solo se sabe que no tenía nada que mostrar, salvo en un resumen, donde se oculta todo.
  return !mostrar || !visible(original)
}

/**
 * El motor anterior, al duplicar una conversación, copia las partes en el mismo orden con otros identificadores, y antes o después se pudo
 * borrar alguna. Se emparejan por orden y forma, empezando por cada extremo: si no coinciden, falta una entre varias iguales y no se sabe
 * cuál. Entonces no se repone, para no devolver justo la que se borró.
 */
function enCopia(cambiadas: Parte[], lista: Guardada[], mostrar: boolean) {
  const recorrer = (partes: Parte[], originales: Guardada[]) => {
    const pares = new Map<Parte, Guardada>()
    let i = 0
    for (const p of partes) {
      while (i < originales.length && !encaja(p, originales[i]!, mostrar)) i++
      if (i === originales.length) return new Map<Parte, Guardada>()
      pares.set(p, originales[i++]!)
    }
    return pares
  }
  const primeras = recorrer(cambiadas, lista)
  const ultimas = recorrer(cambiadas.toReversed(), lista.toReversed())
  return new Map([...primeras].filter(([p, x]) => JSON.stringify(ultimas.get(p)?.data) === JSON.stringify(x.data)))
}

/** Lo que la persona veía de una parte que no se puede reponer. */
function legible(p: SessionV1.FilePart): Parte {
  const inicio = INICIOS.find((x) => p.url.startsWith(x))!
  const text = p.url.slice(inicio.length).replaceAll("%25", "%")
  return { id: p.id, messageID: p.messageID, sessionID: p.sessionID, type: "text", text }
}

/** Las partes de un mensaje tal como eran. Las que no vienen de `guardadas` vuelven intactas, el mismo objeto. */
export function originales(partes: Parte[]): Parte[] {
  const propia = Detenido.parte({ parts: partes })
  const texto = propia?.metadata?.[ORIGINALES]
  if (!propia || typeof texto !== "string") return partes
  const d = Detenido.datos({ parts: [propia] })!
  const lista = leer(texto)
  const cambiadas = partes.filter(puesta)
  const porID = new Map(lista.map((x) => [x.id, x]))
  const copia = cambiadas.some((p) => porID.has(p.id)) ? undefined : enCopia(cambiadas, lista, d.tipo !== "resumen")
  return partes.flatMap((p): Parte[] => {
    if (p === propia) return [{ ...p, ...Detenido.marca(d) }]
    if (!puesta(p)) return [p]
    const x = copia ? copia.get(p) : porID.get(p.id)
    if (!x) return p.type === "snapshot" || (p.type === "text" && p.ignored) ? [] : [p.type === "file" ? legible(p) : p]
    const original = { ...x.data, id: p.id, messageID: p.messageID, sessionID: p.sessionID } as unknown as Parte
    // El motor anterior pudo retirar entretanto el resultado de una herramienta para ahorrar contexto.
    if (
      p.type === "tool" &&
      original.type === "tool" &&
      p.state.status === "completed" &&
      original.state.status === "completed"
    )
      return [{ ...original, state: { ...original.state, time: { ...original.state.time, ...p.state.time } } }]
    return [original]
  })
}

const filas = (db: Database.Interface["db"], messageID: Parte["messageID"]) =>
  db.select().from(PartTable).where(eq(PartTable.message_id, messageID)).orderBy(PartTable.id).all().pipe(Effect.orDie)

export const tieneMarca = Effect.fnUntraced(function* (db: Database.Interface["db"], messageID: Parte["messageID"]) {
  const fila = yield* db
    .select({ id: PartTable.id })
    .from(PartTable)
    .where(and(eq(PartTable.message_id, messageID), sql`instr(${PartTable.data}, ${`"${Detenido.MARCA}"`}) > 0`))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return !!fila
})

export const esMarca = Effect.fnUntraced(function* (db: Database.Interface["db"], partID: Parte["id"]) {
  const fila = yield* db.select().from(PartTable).where(eq(PartTable.id, partID)).get().pipe(Effect.orDie)
  return !!fila && !!Detenido.parte({ parts: [de(fila)] })
})

/** Deja en disco la forma que corresponde a estas partes. No avisa a la app: para ella nada cambió. */
export const guardar = Effect.fn("Vuelta.guardar")(function* (
  db: Database.Interface["db"],
  info: SessionV1.Info,
  partes: Parte[],
) {
  const actuales = new Map((yield* filas(db, info.id)).map((row) => [row.id as string, de(row)]))
  for (const p of guardadas({ info, parts: partes })) {
    const actual = actuales.get(p.id)
    if (!actual || JSON.stringify(datos(actual)) === JSON.stringify(datos(p))) continue
    yield* db
      .update(PartTable)
      .set({ data: datos(p) as unknown as Fila["data"] })
      .where(eq(PartTable.id, p.id))
      .run()
      .pipe(Effect.orDie)
  }
})

export const leerOriginales = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  messageID: Parte["messageID"],
) {
  return originales((yield* filas(db, messageID)).map(de))
})

/**
 * El motor anterior escribe en cada resumen la lista de tareas entera, también las canceladas. Las de un pedido detenido quedan sin su texto,
 * que ya está en la marca, y `Todo.get` lo repone.
 */
const TAREA = "Tarea detenida por la persona"
const nombreTarea = (content: string) => `${TAREA} (${createHash("sha256").update(content).digest("hex").slice(0, 8)})`

const tareasDetenidas = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  sessionID: Parte["sessionID"],
  vigentes: boolean,
) {
  const marcas = yield* db
    .select({ data: PartTable.data })
    .from(PartTable)
    .where(
      and(
        eq(PartTable.session_id, sessionID),
        sql`json_extract(${PartTable.data}, ${`$.metadata.${Detenido.MARCA}.tareas`}) is not null`,
      ),
    )
    .all()
    .pipe(Effect.orDie)
  return marcas.flatMap(({ data }) => {
    const m = { parts: [data as unknown as Parte] }
    return (vigentes ? Detenido.vigente(m) : Detenido.datos(m))?.tareas ?? []
  })
})

export const guardarTareas = Effect.fn("Vuelta.guardarTareas")(function* (
  db: Database.Interface["db"],
  sessionID: Parte["sessionID"],
) {
  const canceladas = and(eq(TodoTable.session_id, sessionID), eq(TodoTable.status, "cancelled"))
  const rows = yield* db.select().from(TodoTable).where(canceladas).all().pipe(Effect.orDie)
  if (!rows.length) return
  const detenidas = yield* tareasDetenidas(db, sessionID, true)
  for (const row of rows) {
    if (!detenidas.some((t) => t.content === row.content && (t.id ?? null) === row.tarea_id)) continue
    yield* db
      .update(TodoTable)
      .set({ content: nombreTarea(row.content) })
      .where(and(canceladas, eq(TodoTable.position, row.position)))
      .run()
      .pipe(Effect.orDie)
  }
})

/** Las mismas filas, con el texto que tenían. */
export const tareasOriginales = Effect.fnUntraced(function* <T extends { content: string }>(
  db: Database.Interface["db"],
  sessionID: Parte["sessionID"],
  rows: T[],
) {
  if (!rows.some((row) => row.content.startsWith(TAREA))) return rows
  const textos = new Map((yield* tareasDetenidas(db, sessionID, false)).map((t) => [nombreTarea(t.content), t.content]))
  return rows.map((row) => ({ ...row, content: textos.get(row.content) ?? row.content }))
})

export * as Vuelta from "./vuelta"
