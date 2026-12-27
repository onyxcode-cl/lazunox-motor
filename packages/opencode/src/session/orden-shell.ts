/** Partes de una orden de shell, solo para LEER lo que ya se ejecutó. No decide permisos ni ejecuta nada. */
export interface Segmento {
  /** Texto de la orden, con el documento en línea (<<FIN) que recibe. */
  texto: string
  /** Su fallo se habría visto en el código de salida de la orden completa. */
  acredita: boolean
}

const PREFIJO =
  /^(?:(?:\w+=(?:"[^"]*"|'[^']*'|[^\s"']*)|env|time|command|exec|timeout\s+(?:-\S+\s+)*\S+|npx|bunx|(?:pnpm|yarn|npm)\s+exec|(?:uv|poetry|pipenv)\s+run)\s+)+/

/** `echo "exit=$?"` o `echo salida: $?`. Sin una palabra delante, el número podría ser un resultado del programa. */
const ESTADO =
  /^echo (?:"([^"$`\\!\n]*\p{L}[^"$`\\!\n\d]*)\$\?"|((?:[\p{L}_][\p{L}_=:.,-]* )*[\p{L}_][\p{L}_=:.,-]* ?)\$\?)$/u
const PALABRA = String.raw`(?:'[^']*'|"[^"$\x60\\]*"|[\w./:=,@%+-])+`
const ARGUMENTOS = String.raw`(?:[ \t]+(?:2>&1|[12]?>>?[ \t]*${PALABRA}|${PALABRA}))*`
/**
 * Una orden simple que se lee igual que la lee la shell: programas aparte, que no pueden cortarla ni saltarse lo siguiente, con argumentos
 * literales y como mucho un documento en línea. Sustituciones, barras, grupos o cualquier otra forma dejan la duda y no encajan.
 */
const SIMPLE = new RegExp(
  String.raw`^(?:[A-Z_]+=[\w./:-]*[ \t]+)*(?:python[\d.]*|py|node|bun|deno|tsx|ruby|php|pytest|go|cargo|make|npm|npx|pnpm|yarn|sh|bash|cd|echo|printf|pwd|ls|cat|head|tail|wc|grep|rg|diff|git|mkdir|rmdir|rm|cp|mv|touch|"[^"$\x60\\\n]*/[^"$\x60\\\n]*"|[\w.+-]*/[\w./+-]*)${ARGUMENTOS}[ \t]*(?:<<-?[ \t]*(?:(["'])\w+\1${ARGUMENTOS}(?:\n[\s\S]*)?|\w+${ARGUMENTOS}(?:\n[^$\x60\\]*)?))?$`,
)
const MAX_PARTES = 64

/**
 * Partes que imprimieron un 0 como estado de lo anterior. Solo si todas son simples y las unen `&&`, `;` o saltos de línea: ahí el `echo`
 * corre siempre y escribe una línea por fuerza. Si su texto aparece en cualquier otro sitio no se sabe quién la escribió, y no cuenta.
 */
function ceros(orden: string, partes: readonly { texto: string; sigue: string }[], salida: string) {
  if (partes.length > MAX_PARTES || salida.length > 1_000_000 || orden.length > 1_000_000) return
  const estados = partes.map((p) => (p.texto.length > 80 ? null : ESTADO.exec(p.texto)))
  if (!partes.every((p, i) => /^(?:|&&|;|\n)$/.test(p.sigue) && (estados[i] || SIMPLE.test(p.texto)))) return
  const informes = estados.flatMap((m, i) => (m ? [{ i, antes: m[1] ?? m[2]! }] : []))
  if (!informes.length) return
  const grupos = Map.groupBy(informes, (x) => x.antes)
  if (grupos.size > 16) return
  const coincide = (texto: string, parte: string, cantidad: number) => {
    let inicio = 0
    for (let n = 0; n < cantidad; n++) {
      const i = texto.indexOf(parte, inicio)
      if (i < 0) return false
      inicio = i + parte.length
    }
    return texto.indexOf(parte, inicio) === -1
  }
  const lineas = salida.split(/\r?\n/)
  const vistos = new Set<number>()
  for (const [antes, grupo] of grupos) {
    if (grupo.some(({ i }) => partes[i - 1]?.sigue === "&&")) continue
    if (!coincide(orden, antes, grupo.length) || !coincide(salida, antes, grupo.length)) continue
    if (lineas.filter((l) => l === antes + "0").length !== grupo.length) continue
    for (const { i } of grupo) vistos.add(i)
  }
  return vistos
}

/**
 * Separa por `;`, `&&`, `||`, `|`, `&` y saltos de línea fuera de comillas, sustituciones y documentos en línea. Con `salida`, el texto
 * completo que dejó la orden, también cuenta el estado que ella misma imprimió en una lista llana.
 */
export function segmentos(orden: string, conservarPrefijo = false, salida?: string): Segmento[] {
  const partes: { texto: string; sigue: string }[] = []
  let texto = ""
  let comilla = ""
  let nivel = 0
  let documentos: { fin: string; tab: boolean }[] = []
  /** Hubo algo que el texto de las partes ya no enseña: una barra fuera de comillas o dos separadores seguidos. */
  let dudosa = false
  const cerrar = (sigue: string) => {
    if (texto.trim()) partes.push({ texto: texto.trim(), sigue })
    else if (partes.length && sigue !== "\n") {
      partes[partes.length - 1]!.sigue = sigue
      dudosa ||= sigue !== ""
    }
    texto = ""
  }
  for (let i = 0; i < orden.length; i++) {
    const c = orden[i]!
    if (comilla) {
      if (c === "\\" && comilla !== "'") texto += c + (orden[++i] ?? "")
      else {
        texto += c
        if (c === comilla) comilla = ""
      }
      continue
    }
    if (c === "\\") {
      dudosa = true
      // Una barra al final de línea solo continúa la orden.
      if (orden[i + 1] === "\n") texto += " "
      else texto += c + (orden[i + 1] ?? "")
      i++
      continue
    }
    if (c === "'" || c === '"' || c === "`") {
      comilla = c
      texto += c
      continue
    }
    if (c === "#" && /(?:^|\s)$/.test(texto)) {
      while (i + 1 < orden.length && orden[i + 1] !== "\n") i++
      continue
    }
    const documento = c === "<" ? /^<<(-?)\s*(["']?)([\w.-]+)\2/.exec(orden.slice(i)) : null
    if (documento && orden[i + 2] !== "<") {
      documentos.push({ fin: documento[3]!, tab: documento[1] === "-" })
      texto += documento[0]
      i += documento[0].length - 1
      continue
    }
    if (c === "\n" && documentos.length) {
      let cuerpo = ""
      for (const d of documentos) {
        while (i < orden.length) {
          const hasta = orden.indexOf("\n", i + 1)
          const linea = orden.slice(i + 1, hasta === -1 ? orden.length : hasta)
          i = hasta === -1 ? orden.length : hasta
          if ((d.tab ? linea.replace(/^\t+/, "") : linea) === d.fin) break
          cuerpo += "\n" + linea
        }
      }
      documentos = []
      // El documento pertenece a la orden que lo abrió, aunque la línea siga con otra.
      const duena = [...partes.map((p) => p.texto), texto].findLastIndex((t) => /<<-?\s*["']?[\w.-]/.test(t))
      if (duena === partes.length) texto += cuerpo
      else if (duena >= 0) partes[duena]!.texto += cuerpo
      cerrar("\n")
      continue
    }
    if (c === "(" || c === "{") nivel++
    if (c === ")" || c === "}") nivel--
    if (nivel <= 0 && (c === ";" || c === "\n")) {
      cerrar(c)
      continue
    }
    if (nivel <= 0 && c === "|") {
      const doble = orden[i + 1] === "|"
      if (doble || orden[i + 1] === "&") i++
      cerrar(doble ? "||" : "|")
      continue
    }
    if (nivel <= 0 && c === "&" && orden[i - 1] !== ">" && orden[i - 1] !== "<" && orden[i + 1] !== ">") {
      const doble = orden[i + 1] === "&"
      if (doble) i++
      cerrar(doble ? "&&" : "&")
      continue
    }
    texto += c
  }
  cerrar("")
  let estricto = false
  let tuberia = false
  const opciones = partes.map((p) => {
    // Rigen desde aquí hasta que otra orden las cambie.
    for (const [, signo, letras, nombre] of /^set\s/.test(p.texto)
      ? p.texto.matchAll(/\s([-+])(\w+)(?:\s+(errexit|pipefail)\b)?/g)
      : []) {
      if (letras!.includes("e") || (letras!.endsWith("o") && nombre === "errexit")) estricto = signo === "-"
      if (letras!.endsWith("o") && nombre === "pipefail") tuberia = signo === "-"
    }
    return { estricto, tuberia }
  })
  const vistos = salida === undefined || dudosa || !orden.includes("$?") ? undefined : ceros(orden, partes, salida)
  /** El fallo de la parte `i` llega al final, o corta la orden, sin que otra lo tape. */
  const acredita = (i: number) => {
    let lista = false
    for (let j = i; j < partes.length; j++) {
      const { sigue } = partes[j]!
      if (sigue === "&" || sigue === "||") return false
      if (j === partes.length - 1) return true
      if (sigue === "&&") lista = true
      // Tras un && la tubería es de otra parte: si esta falla, ni siquiera arranca.
      else if (sigue === "|" && !lista && !opciones[j]!.tuberia) return false
      // Dentro de una lista con &&, `set -e` no corta por las partes anteriores a la última.
      // Lo que imprime el estado justo detrás cuenta la lista entera, también lo unido con &&.
      else if (sigue !== "|") return (opciones[j]!.estricto && !lista) || vistos?.has(j + 1) === true
    }
    return true
  }
  /** Corrió de verdad: si una parte anterior unida con && la hubiera saltado, también se habría visto. */
  const corrio = (i: number) => {
    for (let j = i - 1; j >= 0 && ["&&", "|"].includes(partes[j]!.sigue); j--)
      if (partes[j]!.sigue === "&&" && !acredita(j)) return false
    return true
  }
  // La tubería completa puede omitirse, invertirse o servir de condición, incluso con `set -e`.
  let condicionada = false
  return partes.map((p, i) => {
    const anterior = partes[i - 1]?.sigue
    if (anterior !== "|") condicionada = anterior === "||"
    condicionada ||= /^(?:!|time\s+(?:-p\s+)?!|(?:if|elif|while|until|for|case|do|then|else)\b)/.test(p.texto)
    return {
      texto: conservarPrefijo ? p.texto : p.texto.replace(PREFIJO, ""),
      acredita: !condicionada && acredita(i) && corrio(i),
    }
  })
}

export * as OrdenShell from "./orden-shell"
