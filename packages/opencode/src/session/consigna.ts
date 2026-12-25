/**
 * Lo que la persona dice en un mensaje, sin la masa que lo acompaña. Un pedido con una tabla o un registro pegado ocupaba todo el sitio de
 * las citas, y una corrección breve entre dos así salía del contexto mientras la regla que cambiaba seguía en él.
 *
 * Mira la forma, no el idioma: las filas de unos datos se parecen entre sí y una instrucción no se parece a nada de lo que la rodea.
 */

/** Señala, dentro de una cita, que ahí falta texto. */
export const CORTE = " […] "

/** Un tramo es masa si su forma se repite tanto. En mensajes largos cuenta la proporción: diez reglas en lista no son una tabla. */
const REPETIDO = 8
const PROPORCION = 0.1

/** Líneas y frases con sus separadores: unidas dan otra vez el texto. */
const tramos = (texto: string) => texto.split(/(?<=\n)(?=\S)|(?<=[.!?;][ \t])(?=\S)|(?<=[。！？；])/u)

/** En las escrituras sin espacios cada signo cuenta aparte: una frase entera pasaría por una sola palabra. */
const forma = (tramo: string) =>
  tramo
    .trim()
    .replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/gu, "·")
    .replace(/[\p{L}\p{N}\p{M}]+/gu, "w")

/** Sin medio emoji al final o al principio. */
const inicio = (s: string, n: number) => s.slice(0, n).replace(/[\uD800-\uDBFF]$/, "")
const final = (s: string, n: number) => (n > 0 ? s.slice(-n).replace(/^[\uDC00-\uDFFF]/, "") : "")

function extremos(texto: string, max: number) {
  const mitad = Math.floor((max - CORTE.length) / 2)
  return mitad > 0 ? inicio(texto, mitad) + CORTE + final(texto, mitad) : inicio(texto, max)
}

/**
 * Devuelve cómo acortar el texto: como mucho `max` caracteres, en su orden y con `CORTE` donde falta algo. `importa` solo decide qué tramos
 * entran antes: lo que no reconoce entra igual mientras quepa. El análisis se hace una vez aunque se pidan varios largos.
 */
export function preparar(texto: string, importa: (tramo: string) => boolean) {
  let analisis: ReturnType<typeof analizar> | undefined
  return (max: number) => (texto.length <= max ? texto : elegir((analisis ??= analizar(texto.trim(), importa)), max))
}

export const extraer = (texto: string, max: number, importa: (tramo: string) => boolean) => preparar(texto, importa)(max)

function analizar(limpio: string, importa: (tramo: string) => boolean) {
  const partes = tramos(limpio)
  const formas = partes.map(forma)
  const veces = new Map<string, number>()
  for (const f of formas) veces.set(f, (veces.get(f) ?? 0) + 1)
  const masa = Math.max(REPETIDO, partes.length * PROPORCION)
  // De una masa basta mirar un tramo: cien reglas iguales en forma se conservan hasta donde quepan, cien filas no.
  const vistas = new Map<string, boolean>()
  const importante = (i: number) => {
    const repetido = veces.get(formas[i])! >= masa
    const antes = repetido ? vistas.get(formas[i]) : undefined
    const valor = antes ?? importa(partes[i])
    if (repetido) vistas.set(formas[i], valor)
    return valor
  }
  const candidatos = partes.flatMap((_, i) => {
    const repetido = veces.get(formas[i])!
    const reconocido = importante(i)
    if (i > 0 && repetido >= masa && !reconocido) return []
    // El principio suele ser la instrucción. Después, lo reconocido, lo menos repetido y lo más cercano a un extremo.
    return [{ i, orden: [i === 0 ? 0 : reconocido && repetido < masa ? 1 : 2, repetido, Math.min(i, partes.length - i)] }]
  })
  return {
    limpio,
    partes,
    candidatos: candidatos.toSorted((a, b) => a.orden.map((x, k) => x - b.orden[k]).find((d) => d !== 0) ?? 0),
  }
}

function elegir({ limpio, partes, candidatos }: ReturnType<typeof analizar>, max: number) {
  if (limpio.length <= max) return limpio
  const elegidos = new Set<number>()
  let libre = max
  for (const { i } of candidatos) {
    const coste = partes[i].length + (elegidos.has(i - 1) || elegidos.has(i + 1) ? 0 : CORTE.length)
    if (coste > libre) continue
    elegidos.add(i)
    libre -= coste
  }
  // Una frase o una línea más larga que el sitio no puede entrar entera.
  if (!elegidos.has(0)) {
    if (!elegidos.size) return extremos(limpio, max)
    const cabe = libre - CORTE.length
    return (cabe >= 40 ? extremos(partes[0].trimEnd(), cabe) + " " : "") + unir(partes, elegidos)
  }
  return unir(partes, elegidos)
}

function unir(partes: string[], elegidos: Set<number>) {
  return partes
    .map((p, i) => {
      if (elegidos.has(i)) return elegidos.has(i + 1) || i === partes.length - 1 ? p : p.trimEnd()
      return i === 0 || elegidos.has(i - 1) ? CORTE : ""
    })
    .join("")
    .trim()
}

/** Una fila corta de datos: cifras y códigos, sin ninguna palabra entera. */
const fila = (tramo: string) => /\p{N}/u.test(tramo) && !/\p{Lo}|(?<![\p{L}\p{N}])\p{L}{2,}(?![\p{L}\p{N}])/u.test(tramo)

/** Solo las palabras de la persona: sin las filas de los datos pegados, que se parecen entre sí y no dicen de qué trata el pedido. */
export function propio(texto: string) {
  const { partes, candidatos } = analizar(texto, () => false)
  const suyos = new Set(candidatos.map((c) => c.i).filter((i) => !fila(partes[i])))
  const quedan = suyos.size ? partes.filter((_, i) => suyos.has(i)).join("") : texto
  return quedan.replaceAll(CORTE.trim(), " ").trim()
}

/** El mismo texto, o una copia que un resumen anterior recortó: todos sus trozos están en `posterior` y en el mismo orden. */
export function mismo(previo: string, posterior: string) {
  const a = previo.trim()
  const b = posterior.trim()
  if (a === b) return true
  const marca = CORTE.trim()
  if (!a.includes(marca) || b.length <= a.length) return false
  const trozos = a.split(marca).map((t) => t.trim())
  if (!b.startsWith(trozos[0]) || !b.endsWith(trozos.at(-1)!)) return false
  const fin = trozos.reduce((desde, t) => {
    const en = desde < 0 ? -1 : b.indexOf(t, desde)
    return en < 0 ? -1 : en + t.length
  }, 0)
  return fin >= 0
}

export * as Consigna from "./consigna"
