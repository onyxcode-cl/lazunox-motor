/** Partes de una orden de shell, solo para LEER lo que ya se ejecutó. No decide permisos ni ejecuta nada. */
export interface Segmento {
  /** Texto de la orden, con el documento en línea (<<FIN) que recibe. */
  texto: string
  /** Su fallo se habría visto en el código de salida de la orden completa. */
  acredita: boolean
}

const PREFIJO =
  /^(?:(?:\w+=(?:"[^"]*"|'[^']*'|[^\s"']*)|env|time|command|exec|timeout\s+(?:-\S+\s+)*\S+|npx|bunx|(?:pnpm|yarn|npm)\s+exec|(?:uv|poetry|pipenv)\s+run)\s+)+/

/** Separa por `;`, `&&`, `||`, `|`, `&` y saltos de línea fuera de comillas, sustituciones y documentos en línea. */
export function segmentos(orden: string, conservarPrefijo = false): Segmento[] {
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
      else if (sigue !== "|") return opciones[j]!.estricto && !lista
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
