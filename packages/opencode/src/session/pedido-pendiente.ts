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
}

const separador = "\n"
/** `read` corta las líneas de más de 2000 unidades. En la copia van en trozos de la mitad, que son puntos de código, para leerlas enteras. */
const MAX_LINEA = 1900

function recorte(part: SessionV1.TextPart): Recorte | undefined {
  const marca: unknown = part.metadata?.[MARCA]
  if (typeof marca !== "object" || marca === null || !("max" in marca) || typeof marca.max !== "number") return
  return { max: marca.max, ruta: "ruta" in marca && typeof marca.ruta === "string" ? marca.ruta : undefined }
}

const partir = (texto: string) =>
  texto
    .split(separador)
    .flatMap((l) => (l.length <= MAX_LINEA ? [l] : (l.match(new RegExp(`[^]{1,${MAX_LINEA / 2}}`, "gu")) ?? [])))

/** Principio y final del texto por líneas completas. `desde` y `hasta` son las líneas que faltan en la copia íntegra. */
function repartir(texto: string, max: number) {
  const lineas = partir(texto)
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

/** Texto de una parte tal como se envía al modelo. Sin marca es el que escribió la persona. */
export function enviado(part: SessionV1.TextPart) {
  const r = recorte(part)
  if (!r || part.text.length <= r.max) return part.text
  const { principio, final, desde, hasta, lineas, faltan } = repartir(part.text, r.max)
  const falta = `faltan ${faltan} de ${part.text.length} caracteres de este mensaje (líneas ${desde} a ${hasta} de ${lineas}), porque entero no cabe en la ventana del modelo.`
  const remedio = r.ruta
    ? `El texto íntegro está en \`${r.ruta}\`. Antes de contestar, lee esas líneas con read, por tramos (offset y limit).`
    : "En este modo no puedes abrir el resto. Dile a la persona qué parte no has recibido y pídele que la envíe en mensajes más cortos o que use un modelo con más contexto."
  return `${principio}\n\n[Aviso del motor: aquí ${falta} ${remedio} No respondas como si lo hubieras leído todo.]\n\n${final}`
}

/** Lo que se dice a la persona, o nada si el pedido va entero. */
export function avisoPersona(parts: readonly SessionV1.Part[]) {
  const cortadas = parts.flatMap((p) => {
    const r = p.type === "text" ? recorte(p) : undefined
    return p.type === "text" && r && p.text.length > r.max ? [{ texto: p.text, ...r }] : []
  })
  if (!cortadas.length) return
  const total = cortadas.reduce((n, c) => n + c.texto.length, 0)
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

/**
 * Partes con la marca que hace caber `msg` en `hueco` tokens. Se acortan las más largas: una frase con la instrucción no se toca si el
 * peso está en el documento que la acompaña. Vacío si ya cabe.
 */
export function ajustar(msg: SessionV1.WithParts, hueco: number) {
  const partes = textos(msg).map((part) => ({ part, tokens: tokens(part.text) }))
  if (partes.reduce((n, p) => n + p.tokens, 0) <= hueco) return []
  let libre = Math.max(0, hueco)
  let quedan = partes.length
  const cortas = partes.toSorted((a, b) => a.tokens - b.tokens)
  return cortas.flatMap(({ part, tokens }) => {
    const cuota = Math.floor(libre / quedan--)
    libre -= Math.min(tokens, cuota)
    if (tokens <= cuota) return []
    // El aviso también ocupa.
    const max = Math.max(400, Math.floor((part.text.length * cuota) / tokens) - 600)
    return max < part.text.length ? [{ part, max }] : []
  })
}

export const marcar = (part: SessionV1.TextPart, max: number, ruta?: string): SessionV1.TextPart => ({
  ...part,
  metadata: { ...part.metadata, [MARCA]: { max, ...(ruta ? { ruta } : {}) } },
})

/** Va con las salidas largas de herramientas: misma carpeta, mismos permisos y misma caducidad. */
export const nuevaRuta = () => path.join(TRUNCATION_DIR, ToolID.ascending())

export async function guardar(ruta: string, texto: string) {
  await fs.mkdir(path.dirname(ruta), { recursive: true })
  await fs.writeFile(ruta, partir(texto).join(separador), { mode: 0o600 })
}

export * as PedidoPendiente from "./pedido-pendiente"
