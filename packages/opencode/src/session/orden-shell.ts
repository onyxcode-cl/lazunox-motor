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
/**
 * Órdenes que no pueden cortar la shell, saltarse la parte siguiente ni cambiar su estado: estas, o un programa por su ruta, que nunca es
 * parte de la propia shell. Cualquier otra deja la duda.
 */
const LLANA =
  /^(?:[A-Z_]+=[\w./:-]* )*(?:python[\d.]*|py|node|bun|deno|tsx|ruby|php|pytest|cd|echo|printf|pwd|ls|cat|head|tail|wc|grep|rg|diff|git|"[^"$`\\\n]*\/[^"$`\\\n]*"|[\w.~+-]*\/[\w./+-]*)(?: +[^\s(]|$)/

/**
 * Partes que imprimieron un 0 como estado de lo anterior. Solo en una lista llana, unida con `&&`, `;` o saltos de línea: ahí el `echo` corre
 * siempre y escribe una línea por fuerza. Si su texto aparece en cualquier otro sitio no se sabe quién la escribió, y no cuenta.
 */
function ceros(orden: string, partes: readonly { texto: string; sigue: string }[], salida: string) {
  // No multiplicar el trabajo por el número de marcas en listas extensas.
  // Fuera de estos límites sigue mandando el código de salida de la orden.
  if (partes.length > 128 || salida.length > 1_000_000 || orden.length > 1_000_000) return
  if (!partes.every((p) => /^(?:|&&|;|\n)$/.test(p.sigue) && LLANA.test(p.texto))) return
  const informes = partes.flatMap(({ texto }, i) => {
    if (texto.length > 256) return []
    const m = ESTADO.exec(texto)
    return m ? [{ i, antes: m[1] ?? m[2]! }] : []
  })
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
  const cerrar = (sigue: string) => {
    if (texto.trim()) partes.push({ texto: texto.trim(), sigue })
    else if (partes.length && sigue !== "\n") partes[partes.length - 1]!.sigue = sigue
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
  const vistos = salida === undefined || !orden.includes("$?") ? undefined : ceros(orden, partes, salida)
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
  return partes.map((p, i) => ({
    texto: conservarPrefijo ? p.texto : p.texto.replace(PREFIJO, ""),
    acredita:
      acredita(i) &&
      corrio(i) &&
      partes[i - 1]?.sigue !== "||" &&
      !/^(?:!|(?:if|while|until|for|case|do|then|else)\b)/.test(p.texto),
  }))
}

export * as OrdenShell from "./orden-shell"
