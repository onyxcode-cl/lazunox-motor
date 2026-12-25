/**
 * Qué pedidos dependen de otros, para no citar uno sin lo que la persona dijo después sobre lo mismo. No mira lo que significan: mira qué
 * palabras comparten, cuáles se repiten como una plantilla y cuál va justo detrás de cuál.
 */

/** Un asunto que sale en más clases de pedidos que estas, y en más de la mitad, está en todas partes y no señala a ninguno. */
const COMUN = 8
/** Lo mismo para avisar de que falta algo, si lo que comparten es una palabra de tres letras. Casi todas son de enlace. */
const CORTAS = 4
const CORTA = /^(?!\p{Script=Arabic}|\p{Script=Hebrew}|\p{Script=Han}|\p{Script=Katakana})...$/u
/** Pedidos con la misma plantilla a partir de los cuales son una serie. */
const SERIE = 3
/** Palabras de un pedido tan corto que puede no decir de qué habla: «mejor tres», «no, en azul». */
const BREVE = 5
/** Con tan pocas, compartir una palabra con otro pedido puede ser casualidad: va igual con el que tiene delante. */
const MINIMO = 3
/** Más mensajes breves seguidos que estos son una lista de encargos cortos, no respuestas al primero. */
const CADENA = 8
/** De un mensaje largo la plantilla está en su comienzo. */
const COMIENZO = 60

// Escrituras sin espacios: cada signo cuenta como una palabra para la plantilla y dos seguidos como un asunto.
const SIGNO =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u
const PIEZAS = new RegExp(
  `${SIGNO.source}|(?:(?!${SIGNO.source})[\\p{L}\\p{N}\\p{M}_])+(?:-(?:(?!${SIGNO.source})[\\p{L}\\p{N}\\p{M}_])+)*`,
  "gu",
)

/** Las palabras de un pedido. Todo lo que lleva cifras vale lo mismo: «lote 7» y «lote 8» son la misma plantilla. */
const palabras = (texto: string) =>
  (
    texto
      .slice(0, COMIENZO * 20)
      .toLowerCase()
      .match(PIEZAS) ?? []
  )
    .slice(0, COMIENZO)
    .map((p) => (/\p{N}/u.test(p) ? "0" : p))

// Un signo chino o japonés es media palabra. En tailandés, lao, jemer o birmano cada signo es una letra.
const LETRA = /[\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u
const largoDe = (palabras: string[]) =>
  palabras.reduce((n, p) => n + (LETRA.test(p) ? 0.25 : SIGNO.test(p) ? 0.5 : 1), 0)
/** Tan corto que lo que dice depende de lo que tiene delante. */
export const breve = (texto: string) => largoDe(palabras(texto)) <= BREVE

const agrupar = (claves: string[]) => {
  const grupos = new Map<string, number[]>()
  for (const [i, k] of claves.entries()) {
    const grupo = grupos.get(k)
    if (grupo) grupo.push(i)
    if (!grupo) grupos.set(k, [i])
  }
  return grupos
}

/**
 * Clase de cada pedido. `rutina` si solo cambian las cifras. Si cambia una palabra, el pedido puede ser otra regla: comparte clase para no
 * contar como un asunto distinto cada vez, pero no es rutina.
 */
function clases(todas: string[][]) {
  const iguales = agrupar(todas.map((p) => p.join(" ")))
  const rutina = todas.map((p) => iguales.get(p.join(" "))!.length >= SERIE)
  const veces = new Map<string, number>()
  for (const p of todas) for (const x of new Set(p)) veces.set(x, (veces.get(x) ?? 0) + 1)
  const plantillas = todas.map((p) => {
    const fijas = p.map((x) => (x === "0" || veces.get(x)! >= SERIE ? x : "*"))
    const cuantas = fijas.filter((x) => x !== "*").length
    return cuantas >= 2 && cuantas * 2 >= p.length
      ? fijas.filter((x, i) => x !== "*" || fijas[i - 1] !== "*").join(" ")
      : undefined
  })
  const parecidos = agrupar(plantillas.map((p, i) => p ?? `= ${i}`))
  const clase = todas.map((p, i) => {
    if (rutina[i]) return `r ${p.join(" ")}`
    return plantillas[i] && parecidos.get(plantillas[i])!.length >= SERIE ? `p ${plantillas[i]}` : `= ${i}`
  })
  // «Procesa el lote 7, pero en rojo»: lo que tiene de la serie es de la serie. Solo lo que añade es suyo.
  const series = [...iguales].flatMap(([clave, de]) =>
    de.length >= SERIE && todas[de[0]].length > 2 ? [{ clave, uno: de[0] }] : [],
  )
  const base = todas.map((p, i) =>
    rutina[i] ? i : series.find((s) => ` ${p.join(" ")} `.includes(` ${s.clave} `))?.uno,
  )
  return { clase, rutina, base }
}

/**
 * `ajeno` dice qué pedido breve seguro que no cambia nada de lo anterior, como contar un fallo.
 * `huecos` son los que ya faltaban delante de cada uno: detrás de un hueco no se sabe a qué contesta.
 * De cada pedido, `exige` son los que tienen que ir con él y `despues` todos los posteriores que tocan algo suyo.
 */
export function analizar(
  pedidos: string[],
  temas: (texto: string) => Set<string>,
  ajeno: (texto: string) => boolean,
  huecos: number[] = [],
) {
  const todas = pedidos.map(palabras)
  const { clase, rutina, base } = clases(todas)
  const asuntos = pedidos.map((p) => temas(p))
  // De cada asunto, el último pedido de cada clase que lo nombra. Una serie entera es una sola voz.
  const deSerie = (i: number, x: string) => base[i] !== undefined && asuntos[base[i]].has(x)
  const voces = new Map<string, Map<string, number>>()
  for (const [i, t] of asuntos.entries())
    for (const x of t) {
      const de = voces.get(x) ?? new Map<string, number>()
      const voz = deSerie(i, x) ? clase[base[i]!] : clase[i]
      de.delete(voz)
      voces.set(x, de.set(voz, i))
    }
  const total = new Set(clase).size
  const muchas = Math.max(COMUN, total / 2)
  const enTodas = (x: string) => voces.get(x)!.size > muchas
  // «Bus» o «web» son un asunto y «los» o «the» no. No se distinguen sin saber el idioma: se citan juntos, y solo se avisa si es poco común.
  const senala = (x: string) => !enTodas(x) && !(CORTA.test(x) && voces.get(x)!.size > CORTAS)

  // «Haz el lote 7», «haz el lote 8», «haz el lote 9» seguidos son tareas. «Que sean 4» y, más tarde, «que sean 6» contestan a cosas distintas.
  const tareas = new Set(
    clase.filter(
      (c, i) => i >= SERIE - 1 && Array.from({ length: SERIE }, (_, k) => clase[i - k]).every((x) => x === c),
    ),
  )
  const largo = todas.map(largoDe)
  const corto = (i: number) =>
    largo[i] > 0 &&
    largo[i] <= BREVE &&
    pedidos[i].length < 120 &&
    !(rutina[i] && tareas.has(clase[i])) &&
    !ajeno(pedidos[i])
  // No nombra nada de lo dicho antes, salvo en otra respuesta igual de breve: solo se entiende por lo que tiene delante.
  const primera = new Map<string, number>()
  const cuelga: boolean[] = []
  // Una respuesta no suele alargarse. Si en una fila de mensajes breves uno es más largo que el anterior, es otro encargo.
  const sigue = (i: number) => {
    const van = i - 1 - cuelga.lastIndexOf(false)
    return van < 2 || (van < CADENA && largo[i] <= largo[i - 1])
  }
  for (const i of pedidos.keys()) {
    cuelga.push(
      i > 0 &&
        sigue(i) &&
        !huecos[i] &&
        corto(i) &&
        (largo[i] <= MINIMO || ![...asuntos[i]].some((x) => primera.has(x))),
    )
    if (!cuelga[i]) for (const x of asuntos[i]) primera.set(x, i)
  }
  // Las respuestas breves seguidas van con el pedido al que contesta la primera, y cada una exige la anterior. Una de ellas puede ser a su vez
  // una regla corta: lleva detrás las que no son más largas que ella.
  const colgados = pedidos.map((_, i) => {
    const fin = cuelga.findIndex((c, j) => j > i && (!c || (cuelga[i] && largo[j] > largo[i])))
    return Array.from({ length: (fin < 0 ? pedidos.length : fin) - i - 1 }, (_, k) => i + 1 + k)
  })
  // Entre la regla y la respuesta puede haber rutina. No se sabe a cuál contesta: si caben, van las dos en su orden.
  const lejanos = pedidos.map((): number[] => [])
  for (const i of pedidos.keys()) {
    if (!cuelga[i] || !rutina[i - 1]) continue
    const regla = rutina.lastIndexOf(false, i - 1)
    if (regla >= 0 && !lejanos[regla].length) lejanos[regla].push(i)
  }

  const ultimos = new Map(clase.map((c, i) => [c, i]))
  const exige = pedidos.map((_, i) => {
    const juntos = new Set(colgados[i])
    if (cuelga[i]) juntos.add(i - 1)
    if (rutina[i]) juntos.add(ultimos.get(clase[i])!)
    for (const x of asuntos[i]) {
      if (enTodas(x)) continue
      // El último que lo nombra aparte, y el último de la serie: puede ser una lista de tareas o el mismo cambio con otra cifra.
      const de = [...voces.get(x)!.values()].filter((j) => j > i)
      for (const serie of deSerie(i, x) ? [false] : [true, false]) {
        const ultimo = de.findLast((j) => deSerie(j, x) === serie)
        if (ultimo !== undefined) juntos.add(ultimo)
      }
    }
    return [...juntos]
  })
  const despues = pedidos.map((_, i) => {
    const juntos = new Set(colgados[i])
    for (const x of asuntos[i])
      if (senala(x) && !deSerie(i, x)) for (const j of voces.get(x)!.values()) if (j > i) juntos.add(j)
    return [...juntos].sort((a, b) => b - a)
  })
  /** El pedido con todo lo que exige, y lo que exige eso. */
  const unidad = (i: number, max: number) => {
    const dentro = new Set([i])
    for (const j of dentro) {
      if (dentro.size > max) return
      for (const k of exige[j]) dentro.add(k)
    }
    return dentro.size > max ? undefined : dentro
  }
  /** El último de una serie la representa. Los demás son rutina. */
  const suelto = (i: number) => !rutina[i] || ultimos.get(clase[i]) === i
  /** De los que van, a cuáles les falta algo que la persona dijo después sobre lo mismo. Lo que cuelga de uno así tampoco es seguro. */
  const sinCambio = (estan: { has: (j: number) => boolean }) => {
    const dudosos = new Set(
      pedidos.flatMap((_, i) => (estan.has(i) && !rutina[i] && despues[i].some((j) => !estan.has(j)) ? [i] : [])),
    )
    for (const i of dudosos) for (const j of colgados[i]) if (estan.has(j)) dudosos.add(j)
    return dudosos
  }
  /** Una respuesta breve con todo lo que lleva hasta el pedido al que contesta. */
  const conversacion = (i: number) => Array.from({ length: i - cuelga.lastIndexOf(false, i) + 1 }, (_, k) => i - k)
  return {
    exige,
    despues,
    lejanos,
    unidad,
    sinCambio,
    suelto,
    conversacion,
    unico: (i: number) => clase[i].startsWith("="),
  }
}

export * as Vinculos from "./vinculos"
