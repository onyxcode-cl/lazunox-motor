import type { SessionV1 } from "@opencode-ai/core/v1/session"
import fs from "node:fs/promises"
import path from "node:path"
import { TRUNCATION_DIR } from "@/tool/truncation-dir"
import { ToolID } from "@/tool/schema"

/**
 * El pedido que la persona acaba de escribir va entero al modelo aunque toque compactar: el sitio sale de lo antiguo. Si ni así cabe, el
 * texto guardado no cambia. Una marca en su parte dice cuánto se envía, y el hueco lleva un aviso con lo que falta y cómo leerlo.
 */
export const MARCA = "lazunox_pedido_recortado"

/** En la continuación automática: aviso para la persona, que la respuesta muestra una sola vez. */
export const AVISO = "lazunox_aviso_pedido"

type Recorte = {
  /** Caracteres del texto original que se envían. */
  max: number
  /** Copia íntegra que el agente puede leer. Falta si en este modo no tiene permiso. */
  ruta?: string
  /** El hueco abarca varias partes y esta lleva el único aviso. Las demás se omiten sin decir nada (`max` 0). */
  hueco?: Hueco
}

/** Lo que falta de un pedido, con las líneas donde está en la copia íntegra. */
type Hueco = { caracteres: number; faltan: number; desde: number; hasta: number; lineas: number }

/** Por debajo de esto, trozos sueltos de muchas partes con un aviso cada uno ocupan más que lo que quitan. */
const MIN_TROZO = 400

const separador = "\n"
/** `read` corta las líneas de más de 2000 unidades. En la copia van en trozos de la mitad, que son puntos de código, para leerlas enteras. */
const MAX_LINEA = 1900

function recorte(part: SessionV1.TextPart): Recorte | undefined {
  const marca: unknown = part.metadata?.[MARCA]
  if (typeof marca !== "object" || marca === null || !("max" in marca) || typeof marca.max !== "number") return
  return {
    max: marca.max,
    ruta: "ruta" in marca && typeof marca.ruta === "string" ? marca.ruta : undefined,
    hueco: "hueco" in marca && typeof marca.hueco === "object" && marca.hueco !== null ? (marca.hueco as Hueco) : undefined,
  }
}

const partir = (texto: string) =>
  texto
    .split(separador)
    .flatMap((l) => (l.length <= MAX_LINEA ? [l] : (l.match(new RegExp(`[^]{1,${MAX_LINEA / 2}}`, "gu")) ?? [])))

/** Principio y final del texto por líneas completas. `desde` y `hasta` son las líneas que faltan en la copia íntegra. */
function repartir(texto: string, max: number) {
  const lineas = partir(texto)
  if (max < 2) return { principio: "", final: "", desde: 1, hasta: lineas.length, lineas: lineas.length, faltan: texto.length }
  const mitad = Math.floor(max / 2)
  let desde = 0
  for (let n = 0; desde < lineas.length && n + lineas[desde]!.length + 1 <= mitad; desde++)
    n += lineas[desde]!.length + 1
  let hasta = lineas.length
  for (let n = 0; hasta > desde && n + lineas[hasta - 1]!.length + 1 <= mitad; hasta--)
    n += lineas[hasta - 1]!.length + 1
  // Una línea más larga que la mitad no cabe entera. Se envía un trozo y sigue contando como línea que falta.
  const principio = desde
    ? lineas.slice(0, desde).join(separador)
    : texto.slice(0, mitad).replace(/[\uD800-\uDBFF]$/, "")
  const final =
    hasta < lineas.length ? lineas.slice(hasta).join(separador) : texto.slice(-mitad).replace(/^[\uDC00-\uDFFF]/, "")
  return {
    principio,
    final,
    desde: desde + 1,
    hasta,
    lineas: lineas.length,
    faltan: texto.length - principio.length - final.length,
  }
}

/** Texto de una parte tal como se envía al modelo. Sin marca es el que escribió la persona. Vacío si se omite entera. */
export function enviado(part: SessionV1.TextPart) {
  const r = recorte(part)
  if (!r || part.text.length <= r.max) return part.text
  if (r.max === 0 && !r.hueco) return ""
  const { principio, final, ...propio } = repartir(part.text, r.max)
  return [principio, avisar(r.hueco ?? { ...propio, caracteres: part.text.length }, r.ruta), final].filter(Boolean).join("\n\n")
}

function avisar({ caracteres, faltan, desde, hasta, lineas }: Hueco, ruta?: string) {
  const falta = `faltan ${faltan} de ${caracteres} caracteres de este mensaje (líneas ${desde} a ${hasta} de ${lineas}), porque entero no cabe en la ventana del modelo.`
  const remedio = ruta
    ? `El texto íntegro está en \`${ruta}\`. Antes de contestar, lee esas líneas con read, por tramos (offset y limit).`
    : "En este modo no puedes abrir el resto. Dile a la persona qué parte no has recibido y pídele que la envíe en mensajes más cortos o que use un modelo con más contexto."
  return `[Aviso del motor: aquí ${falta} ${remedio} No respondas como si lo hubieras leído todo.]`
}

/** Lo que se dice a la persona, o nada si el pedido va entero. */
export function avisoPersona(parts: readonly SessionV1.Part[]) {
  const cortadas = parts.flatMap((p) => {
    const r = p.type === "text" ? recorte(p) : undefined
    return p.type === "text" && r && p.text.length > r.max ? [{ texto: p.text, ...r }] : []
  })
  if (!cortadas.length) return
  const total = parts.reduce((n, p) => n + (p.type === "text" && !p.ignored ? p.text.length : 0), 0)
  const faltan = cortadas.reduce((n, c) => n + repartir(c.texto, c.max).faltan, 0)
  return (
    `Tu mensaje no cabe entero en la ventana de este modelo: ${faltan} de sus ${total} caracteres no se enviaron con él. ` +
    (cortadas.every((c) => c.ruta)
      ? "El modelo tiene una copia completa que puede leer por partes."
      : "En este modo no puede leer el resto. Envíalo en mensajes más cortos o elige un modelo con más contexto.")
  )
}

/** Tokens probables de un texto. Las cifras y los signos ocupan bastante más que la prosa, y una tabla pegada es casi todo eso. */
export function tokens(texto: string) {
  const cifras = texto.match(/\d/g)?.length ?? 0
  const signos = texto.match(/[^\p{L}\p{N}\s]/gu)?.length ?? 0
  const densas = texto.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0
  return Math.ceil((texto.length - cifras - signos - densas) / 4 + cifras / 2.5 + signos / 2 + densas)
}

const textos = (msg: SessionV1.WithParts) =>
  msg.parts.filter((p): p is SessionV1.TextPart => p.type === "text" && !p.ignored && !!p.text)

export const peso = (msgs: readonly SessionV1.WithParts[]) =>
  msgs.reduce((n, m) => n + textos(m).reduce((k, p) => k + tokens(enviado(p)), 0), 0)

type Marca = { part: SessionV1.TextPart; max: number; hueco?: Hueco }

/**
 * Partes con la marca que hace caber `msg` en `hueco` tokens, avisos y rutas incluidos. Se acortan las más largas: una frase con la
 * instrucción no se toca si el peso está en el documento que la acompaña. Vacío si ya cabe o si acortar no quitaría nada.
 */
export function ajustar(msg: SessionV1.WithParts, hueco: number): Marca[] {
  const partes = textos(msg).map((part) => ({ part, tokens: tokens(part.text) }))
  const total = partes.reduce((n, p) => n + p.tokens, 0)
  if (total <= hueco) return []
  const aviso = tokens(avisar({ caracteres: 1e6, faltan: 1e6, desde: 1e5, hasta: 1e5, lineas: 1e5 }, rutaEstimada))
  const pesar = (marcas: Marca[]) => {
    const marcadas = new Map(marcas.map((m) => [m.part.id, marcar(m.part, m.max, rutaEstimada, m.hueco)]))
    return partes.reduce((n, p) => n + (marcadas.has(p.part.id) ? tokens(enviado(marcadas.get(p.part.id)!)) : p.tokens), 0)
  }
  // El reparto supone que un texto pesa igual por todas partes. Si los trozos que quedan son más densos, se repite con menos.
  const probar = (meta: number, vueltas: number): Marca[] => {
    const marcas = repartirHueco(partes, meta, aviso)
    const peso = pesar(marcas)
    if (peso > hueco && vueltas > 0) return probar(Math.floor((meta * hueco * 0.95) / peso), vueltas - 1)
    return peso < total ? marcas : []
  }
  return probar(Math.max(0, hueco), 5)
}

function repartirHueco(partes: { part: SessionV1.TextPart; tokens: number }[], meta: number, aviso: number): Marca[] {
  let libre = meta
  let quedan = partes.length
  const largas = new Map<SessionV1.TextPart["id"], number>()
  for (const { part, tokens } of partes.toSorted((a, b) => a.tokens - b.tokens)) {
    const cuota = Math.floor(libre / quedan--)
    if (tokens > cuota) largas.set(part.id, Math.floor((part.text.length * (cuota - aviso)) / tokens))
    libre -= Math.min(tokens, cuota)
  }
  if ([...largas.values()].every((max) => max >= MIN_TROZO)) return partes.flatMap(({ part }) => (largas.has(part.id) ? [{ part, max: largas.get(part.id)! }] : []))

  // No hay sitio para un trozo útil de cada una. Van enteras las del principio y las del final, y un solo aviso dice lo que falta en medio.
  const cola = partes.filter((p) => largas.has(p.part.id))
  const cortas = partes.reduce((n, p) => n + (largas.has(p.part.id) ? 0 : p.tokens), 0)
  let sitio = Math.max(0, meta - cortas - aviso)
  const medio = Math.floor(sitio / 2)
  let hasta = cola.length
  for (let n = 0; hasta > 0 && cola[hasta - 1].tokens <= (hasta === cola.length ? sitio : medio - n); hasta--) n += cola[hasta - 1].tokens
  sitio -= cola.slice(hasta).reduce((n, p) => n + p.tokens, 0)
  const tope = hasta === cola.length ? medio : 0
  let desde = 0
  for (; desde < hasta && sitio - cola[desde].tokens >= tope; desde++) sitio -= cola[desde].tokens
  const fuera = cola.slice(desde, hasta)
  // Si el último no cabe entero, lo que quede es para él: suele ser lo que la persona pregunta.
  const portador = hasta === cola.length ? fuera.at(-1) : fuera[0]
  if (!portador) return []
  const max = Math.floor((portador.part.text.length * sitio) / portador.tokens)
  const lineas = partes.map((p) => partir(p.part.text).length)
  const antes = (p: (typeof partes)[number]) => lineas.slice(0, partes.indexOf(p)).reduce((n, l) => n + l, 0)
  const hueco = {
    caracteres: partes.reduce((n, p) => n + p.part.text.length, 0),
    faltan: fuera.reduce((n, p) => n + repartir(p.part.text, p === portador ? max : 0).faltan, 0),
    desde: antes(fuera[0]) + 1,
    hasta: antes(fuera.at(-1)!) + lineas[partes.indexOf(fuera.at(-1)!)],
    lineas: lineas.reduce((n, l) => n + l, 0),
  }
  return fuera.map(({ part }) => (part.id === portador.part.id ? { part, max, hueco } : { part, max: 0 }))
}

/** El pedido completo, en el orden de sus partes. Las líneas de un `hueco` se cuentan aquí. */
export const original = (msg: SessionV1.WithParts) =>
  textos(msg)
    .map((p) => p.text)
    .join(separador)

export const marcar = (part: SessionV1.TextPart, max: number, ruta?: string, hueco?: Hueco): SessionV1.TextPart => ({
  ...part,
  metadata: { ...part.metadata, [MARCA]: { max, ...(ruta ? { ruta } : {}), ...(hueco ? { hueco } : {}) } },
})

const DE = "_pedido_"
const rutaCopia = (tool: string, mensaje: string) => path.join(TRUNCATION_DIR, `${tool}${DE}${mensaje}`)
// Los dos identificadores tienen 26 caracteres alfanuméricos. Las cifras pesan más que las
// letras en tokens(). Reservar el máximo evita generar nombres aleatorios para medir.
const cifras = "0".repeat(26)
const rutaEstimada = rutaCopia(`tool_${cifras}`, `msg_${cifras}`)

/** Va con las salidas largas de herramientas: misma carpeta, mismos permisos y misma caducidad. El nombre dice de qué mensaje es. */
export const nuevaRuta = (mensaje: string) => rutaCopia(ToolID.ascending(), mensaje)

/** ¿Nombra este texto la copia de un pedido? */
export const nombraCopia = (texto: string) => /tool_\w+?_pedido_msg_\w/.test(texto)

export async function guardar(ruta: string, texto: string) {
  await fs.mkdir(path.dirname(ruta), { recursive: true })
  await fs.writeFile(ruta, partir(texto).join(separador), { mode: 0o600 })
}

/** Las copias en disco de estos mensajes. */
export async function copias(mensajes: ReadonlySet<string>) {
  const nombres = await fs.readdir(TRUNCATION_DIR).catch(() => [] as string[])
  const suyas = nombres.flatMap((nombre) => {
    const [, de] = nombre.split(DE)
    return de && mensajes.has(de) ? [{ de, ruta: path.join(TRUNCATION_DIR, nombre) }] : []
  })
  // Una que no se pueda leer tampoco la lee el agente: no debe impedir retirar las demás.
  const leidas = await Promise.allSettled(suyas.map(async (c) => ({ ...c, texto: await fs.readFile(c.ruta, "utf8") })))
  return leidas.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []))
}

/** Una conversación duplicada tiene sus propias copias: retirarlas o reponerlas en una no toca la otra. */
export const trasladada = <P extends SessionV1.Part>(parte: P, ids: ReadonlyMap<string, string>): P => {
  const json = JSON.stringify(parte)
  if (!json.includes(DE)) return parte
  return JSON.parse(json.replace(/(_pedido_)(msg_\w+)/g, (todo, de, id) => (ids.has(id) ? de + ids.get(id) : todo)))
}

export const duplicar = async (ids: ReadonlyMap<string, string>) =>
  Promise.all(
    (await copias(new Set(ids.keys()))).map((c) => reponer(c.ruta.replace(DE + c.de, DE + ids.get(c.de)), c.texto)),
  )

export const quitar = (ruta: string) => fs.rm(ruta, { force: true })

export async function reponer(ruta: string, texto: string) {
  await fs.mkdir(path.dirname(ruta), { recursive: true })
  await fs.writeFile(ruta, texto, { mode: 0o600 })
}

export * as PedidoPendiente from "./pedido-pendiente"
