/** Partes de una orden de shell, solo para LEER lo que ya se ejecutó. No decide permisos ni ejecuta nada. */
export interface Segmento {
  /** Texto de la orden, con el documento en línea (<<FIN) que recibe. */
  texto: string
  /** Su fallo se habría visto en el código de salida de la orden completa. */
  acredita: boolean
}

const PREFIJO =
  /^(?:(?:\w+=(?:"[^"]*"|'[^']*'|[^\s"'(`]*)|env|time|command|exec|timeout\s+(?:-\S+\s+)*\S+|npx|bunx|(?:pnpm|yarn|npm)\s+exec|(?:uv|poetry|pipenv)\s+run)\s+)+/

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

/** `<<FIN`, `<<-'FIN'` o `<<\FIN`; no un `<<<` ni un desplazamiento como `$((1<<2))`. */
const ABRE = /^<<(?![<]|[ \t]*\w+[ \t]*\)\))(-?)[ \t]*(?:(["'])([^\n]*?)\2|\\?([^\s;&|<>()"'\\$`]+))/
/** Comillas y barras que este lector no separa igual que la shell. Rechazarlas cuesta repetir una comprobación, no aceptar una falsa. */
const ILEGIBLE = /\$'[^']*\\'|\\[ \t]+#|\\[<>]&|\{\s*[;|&]|"[^"]*\$\([^)"']*'[^'\n]*"[^'\n]*'/

const APERTURA = /^(?:if|while|until|for|case|select|repeat|foreach)\b/
const CIERRE = /^(?:fi|done|esac|end)\b/
const FUNCION = /^(?:function\s+\S+|[\w-]+\s*\(\s*\))/
/** Lo que puede ir delante de un bloque: `then if`, `time for`, la etiqueta de un `case` o el nombre de una función. */
const DELANTE = /^(?:(?:then|do|else|elif|!|time(?:\s+-p)?)(?=\s)|\(?[^()\s]+\)(?=\s)|[\w-]+\s*\(\s*\))\s*/
const FALLO = String.raw`\s+(?:[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])[ \t]*(?:$|[;&|)}\n])`
const REDIRIGE = String.raw`\d*[<>]+&?[ \t]*[^\s;&|]+`
/** Una orden puede llevar delante redirecciones y asignaciones: `>a exit 0`, `A=1 exit 0`. */
const INICIO = String.raw`(?:^|[;&|(){!\n]|\b(?:then|do|else|elif|if|while|until|time|command|builtin)[ \t])[ \t]*(?:(?:${REDIRIGE}|\w+=[^\s;&|]*)[ \t]+)*`
/** Terminan la shell con estado 0 o desconocido: `exit 1` se vería, y un `exec` que solo redirige no termina nada. */
const CORTA = new RegExp(
  String.raw`${INICIO}(?:(?:exit|logout|bye)\b(?!${FALLO})|exec\b(?!(?:[ \t]+${REDIRIGE})+[ \t]*(?:$|[;&|)}\n])))`,
)
const VUELVE = new RegExp(String.raw`${INICIO}return\b(?!${FALLO})`)
/** `trap` y `eval` ejecutan lo que va entre comillas. */
const DIFERIDA = new RegExp(String.raw`${INICIO}(?:trap|eval)\s`)
const CAMBIA = /\b(?:exit|exec|return|source|set)\b(?!\s+[1-9])/
const OPCIONES = /^set(?:\s+[-+][abefhkmnptuvxBCEHPT]*(?:o\s+\w+)?(?!\S))+(?:\s+2>\s*\/dev\/null)?$/

/** Lo que la shell lee como órdenes: sin el documento en línea y con cada texto entre comillas reducido a una «x». */
function propio(texto: string) {
  const sin = /<<-?[ \t]*["'\\]?[\w.-]/.test(texto) && /^[^({]/.test(texto) ? texto.split("\n", 1)[0]! : texto
  return sin.replace(/'[^']*'|"(?:\\[^]|[^"\\])*"/g, "x")
}

/**
 * Qué se sabe del entorno de cada parte: si pudo no correr aunque la orden acabe en 0, por estar en un bloque o detrás de algo que quizá
 * terminó la shell, y qué opciones de `set` rigen con seguridad. Quitarlas cuenta aunque no sea seguro que se quitaran.
 */
function entorno(partes: readonly { texto: string; sigue: string; retorno: boolean }[]) {
  const apagadas = { estricto: false, tuberia: false }
  let firme = apagadas
  let actual = apagadas
  let inestable = false
  let nivel = 0
  let cortada = false
  let sinPareja = false
  /** El bloque abierto está negado o se puede omitir, y con él la tubería que sale de su cierre. */
  let omitible = false
  let arrastra = false
  const aparte: boolean[] = []
  for (let i = partes.length - 1; i >= 0; i--)
    aparte[i] = partes[i]!.sigue === "&" || (/^(?:&&|\|\|?)$/.test(partes[i]!.sigue) && aparte[i + 1] === true)

  const lista = partes.map(({ texto, sigue, retorno }, i) => {
    const previo = partes[i - 1]?.sigue
    const orden = propio(texto)
    if (previo !== "|") arrastra = false
    // En zsh, `a b () { … }` define dos funciones en vez de llamar a la primera.
    const duda = nivel > 0 || cortada || arrastra || /^(?!function\s)\S+\s[^(]*\(\s*\)/.test(orden)

    let resto = orden
    let negado = false
    for (let m; (m = DELANTE.exec(resto)); resto = resto.slice(m[0].length)) negado ||= m[0].startsWith("!")
    if (APERTURA.test(resto) && nivel++ === 0) omitible = negado || previo === "||"
    if (CIERRE.test(resto)) {
      if (--nivel < 0) sinPareja = true
      if (nivel === 0) arrastra = omitible
    }
    // `cd x || exit` conserva el fallo de `cd`, y el `return` de una función no termina la shell.
    const conserva = previo === "||" && /^(?:exit|return)(?:\s+\$\?)?$/.test(orden)
    cortada ||=
      (!conserva && (CORTA.test(orden) || (!FUNCION.test(orden) && VUELVE.test(orden)))) ||
      (DIFERIDA.test(orden) && CAMBIA.test(texto)) ||
      /^(?:set\s(?:.*\s)?-(?:[a-z]*n|[a-z]*o\s+noexec\b)|setopt\s.*no_?exec)/i.test(orden)

    // Tras un && solo rige seguro en esa misma lista: después, quizá no llegó a ejecutarse.
    if (previo !== "&&") actual = firme
    if (OPCIONES.test(orden)) {
      const seguro = !duda && !retorno && !aparte[i] && previo !== "||" && previo !== "|" && sigue !== "|"
      for (const [, signo, letras, nombre] of orden.matchAll(/\s([-+])(\w+)(?:\s+(errexit|pipefail)\b)?/g)) {
        if (signo === "-" && !seguro) continue
        const cambio = {
          ...((letras!.includes("e") || (letras!.endsWith("o") && nombre === "errexit")) && {
            estricto: signo === "-",
          }),
          ...(letras!.endsWith("o") && nombre === "pipefail" && { tuberia: signo === "-" }),
        }
        actual = { ...actual, ...cambio }
        if (signo === "+" || previo !== "&&") firme = { ...firme, ...cambio }
      }
    } else if (/(?:^|[\s;{(])set\s[^;\n]*\+|^set\s.*x|^(?:shopt|setopt|unsetopt|emulate)\b/.test(orden))
      inestable = true
    if (inestable) actual = firme = apagadas
    return { duda, ...actual }
  })
  return sinPareja || nivel > 0 ? lista.map((x) => ({ ...x, duda: true })) : lista
}

/**
 * Separa por `;`, `&&`, `||`, `|`, `&` y saltos de línea fuera de comillas, sustituciones y documentos en línea. Con `salida`, el texto
 * completo que dejó la orden, también cuenta el estado que ella misma imprimió en una lista llana.
 */
export function segmentos(orden: string, conservarPrefijo = false, salida?: string): Segmento[] {
  const partes: { texto: string; sigue: string; retorno: boolean }[] = []
  let texto = ""
  let comilla = ""
  const abiertos: string[] = []
  let documentos: { fin: string; tab: boolean }[] = []
  /** Hubo algo que el texto de las partes ya no enseña: una barra fuera de comillas o dos separadores seguidos. */
  let dudosa = false
  const cerrar = (sigue: string) => {
    if (texto.trim()) partes.push({ texto: texto.trim(), sigue, retorno: /\r\s*$/.test(texto.slice(-9)) })
    else if (partes.length && sigue !== "\n") {
      // El `&` final no se pisa: deja la orden en segundo plano.
      if (partes[partes.length - 1]!.sigue === "\n") partes[partes.length - 1]!.sigue = sigue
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
      // Una barra al final de línea solo continúa la orden, sin separar lo que une.
      if (orden[i + 1] !== "\n") texto += c + (orden[i + 1] ?? "")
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
    const documento = c === "<" && orden[i - 1] !== "<" ? ABRE.exec(orden.slice(i, i + 200)) : null
    if (documento) {
      documentos.push({ fin: documento[3] ?? documento[4]!, tab: documento[1] === "-" })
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
      const duena = [...partes.map((p) => p.texto), texto].findLastIndex((t) => /<<-?[ \t]*["'\\]?[^\s<]/.test(t))
      if (duena === partes.length) texto += cuerpo
      else if (duena >= 0) partes[duena]!.texto += cuerpo
      if (abiertos.length) texto += "\n"
      else cerrar("\n")
      continue
    }
    if (c === "(" || c === "{") abiertos.push(c)
    // La etiqueta de un `case` también lleva «)», sin haber abierto nada.
    if ((c === ")" && abiertos.at(-1) === "(") || (c === "}" && abiertos.at(-1) === "{")) abiertos.pop()
    if (!abiertos.length && (c === ";" || c === "\n")) {
      cerrar(c)
      continue
    }
    if (!abiertos.length && c === "|" && orden[i - 1] !== ">") {
      const doble = orden[i + 1] === "|"
      if (doble || orden[i + 1] === "&") i++
      cerrar(doble ? "||" : "|")
      continue
    }
    if (!abiertos.length && c === "&" && orden[i - 1] !== ">" && orden[i - 1] !== "<" && orden[i + 1] !== ">") {
      const doble = orden[i + 1] === "&"
      if (doble) i++
      cerrar(doble ? "&&" : "&")
      continue
    }
    texto += c
  }
  cerrar("")
  // Algo quedó abierto, o la shell lo separa de otra manera.
  const ilegible = comilla !== "" || abiertos.length > 0 || ILEGIBLE.test(orden)
  const opciones = entorno(partes)
  const vistos = salida === undefined || dudosa || !orden.includes("$?") ? undefined : ceros(orden, partes, salida)
  /** El fallo de la parte `i` llega al final, o corta la orden, sin que otra lo tape. */
  const visible = (i: number) => {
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
  const visibles = partes.map((_, i) => visible(i))
  /** Corrió de verdad: si una parte anterior unida con && la hubiera saltado, también se habría visto. */
  const corrio = (i: number) => {
    for (let j = i - 1; j >= 0 && ["&&", "|"].includes(partes[j]!.sigue); j--)
      if (partes[j]!.sigue === "&&" && !visibles[j]) return false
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
      acredita: !ilegible && !condicionada && !opciones[i]!.duda && visibles[i]! && corrio(i),
    }
  })
}

/** Una ruta de salida puede ir detrás de un operador, una orden de archivos o una shell anidada.
 * No ejecuta expansiones. Conserva patrones de ruta para cotejarlos con el historial del pedido. */
export function archivos(
  texto: string,
  anterior = "",
  nivel = 0,
): { destinos: string[]; palabras: string[]; sinDestino?: boolean } {
  if (
    !texto.includes(">") &&
    !/\b(?:cp|mv|install|rm|tee|truncate|sed|perl|ln|rsync|dd|git|xargs|eval|\w*sh|copy|Clear-Content|Set-Content|Out-File|writeFile\w*|truncateSync|unlink(?:Sync)?|open|write_text|write_bytes)\b/i.test(
      texto,
    )
  )
    return { destinos: [], palabras: [] }
  const grupo = /^\(([\s\S]*)\)$|^\{\s+([\s\S]*)\}$/.exec(texto)
  if (grupo) return { destinos: anidadas(grupo[1] ?? grupo[2]!, nivel), palabras: [] }
  let sinDestino = false
  const rutas: string[] = []
  const palabras: string[] = []
  const piezas = texto.matchAll(/\n|(?:(?<!\S)\d+)?(?:>[>|]?|<<?)|(?:[^\s"'\\<>]|\\.|"(?:\\.|[^"\\])*"|'[^']*')+/g)
  let redireccion = ""
  for (const [pieza] of piezas) {
    if (pieza === "\n") break
    if (/^\d*[<>]/.test(pieza)) {
      redireccion = pieza
      continue
    }
    const palabra = pieza.replace(
      /'([^']*)'|"(?:\\.|[^"\\])*"|\\./g,
      (parte, simple) =>
        simple ?? (parte.startsWith('"') ? parte.slice(1, -1).replace(/\\(["\\$`])/g, "$1") : parte.slice(1)),
    )
    if (!redireccion) palabras.push(palabra)
    else if (redireccion.includes(">") && !/^&(?:\d+|-)$/.test(pieza)) {
      const destino = /^\.\\/.test(pieza) ? pieza.replaceAll("\\", "/") : palabra.replace(/^&/, "")
      if (destino && !comentarioAnadido(texto, destino)) rutas.push(destino)
    }
    redireccion = ""
  }
  // Los envoltorios pueden añadir opciones. No hacer desplazamientos sucesivos en un listado largo.
  let inicio = 0
  while (/^(?:nice|nohup|command|env|do|then)$/.test(palabras[inicio] ?? "")) {
    inicio++
    while (/^(?:-|\w+=)/.test(palabras[inicio] ?? "")) inicio++
    if (/^\d+$/.test(palabras[inicio] ?? "")) inicio++
  }
  const nombre = palabras[inicio]?.split("/").at(-1)?.toLowerCase() ?? ""
  const orden = palabras.slice(inicio + 1)
  const argumentos = orden.filter((p) => p && !p.startsWith("-"))
  if (/^(?:cp|mv|install|ln|rsync|copy)$/.test(nombre)) {
    const destino = argumentos.at(-1)
    if (destino) {
      rutas.push(destino)
      // En rsync, -R conserva la ruta relativa y no activa la recursión.
      const recursiva =
        (nombre === "cp" || nombre === "rsync") &&
        orden.some(
          (p) =>
            /^--(?:archive|recursive)$/.test(p) ||
            (/^-[a-zA-Z]+$/.test(p) && (/[ra]/.test(p) || (nombre === "cp" && p.includes("R")))),
        )
      // Si el último argumento es una carpeta, la orden conserva los nombres de las fuentes.
      for (const fuente of argumentos.slice(0, -1)) {
        const copia = destino + "/" + fuente.split("/").at(-1)
        rutas.push(copia)
        // Una fuente terminada en / o /. puede volcar sus hijos directamente en el destino.
        if (recursiva) rutas.push(copia + "/**/*")
        if (nombre === "mv") rutas.push(fuente)
      }
    }
  } else if (
    /^(?:rm|tee|truncate|clear-content|set-content|out-file)$/.test(nombre) ||
    (/^(?:sed|perl)$/.test(nombre) && orden.some((p) => /^-(?:[a-zA-Z]*i|-in-place)/.test(p)))
  ) {
    rutas.push(...argumentos)
  } else if (nombre === "dd") {
    for (const arg of argumentos) if (arg.startsWith("of=")) rutas.push(arg.slice(3))
  } else if (nombre === "git") {
    const accion = argumentos[0]
    if (accion === "stash" && !/^(?:show|list|drop|clear)$/.test(argumentos[1] ?? "")) {
      sinDestino =
        !orden.includes("--") && argumentos.length <= 2 && /^(?:pop|push|apply|save)?$/.test(argumentos[1] ?? "")
      rutas.push("**/*")
    }
    if (accion === "restore" || accion === "checkout") rutas.push(...argumentos.slice(1))
  } else if (nombre === "find" && /\s-(?:delete\b|exec(?:dir)?\s+(?:cp|mv|rm|truncate|sed|perl|ln)\b)/.test(texto)) {
    const i = orden.findIndex((arg) => /^-i?name$/.test(arg))
    rutas.push((argumentos[0] ?? ".") + "/**/" + (i >= 0 ? orden[i + 1] : "*"))
  } else if (nombre === "xargs" && /^(?:cp|mv|rm|truncate|tee|ln|install)$/.test(argumentos[0] ?? "")) {
    const literales = /^(?:echo|printf)\s+([\w./*? -]+)$/.exec(anterior)?.[1]
    sinDestino = !literales && argumentos.length === 1
    rutas.push(...(literales?.split(/\s+/) ?? ["*"]))
  } else if (nombre === "eval") {
    rutas.push(...anidadas(orden.join(" "), nivel))
  } else if (/^(?:ba|z|da|k)?sh$/.test(nombre)) {
    const i = orden.findIndex((arg) => /^-\w*c$/.test(arg))
    if (i >= 0 && orden[i + 1]) rutas.push(...anidadas(orden[i + 1]!, nivel))
  } else if (/^(?:python[\d.]*|py|node|bun|deno)$/.test(nombre)) {
    // Solo llamadas de escritura del programa en línea. No confundir open(..., "r") con un destino.
    const i = orden.findIndex((arg) => /^(?:-[ec]|--eval)$/.test(arg))
    const codigo = i >= 0 ? orden[i + 1] : texto.includes("<<") ? texto.slice(texto.indexOf("\n") + 1) : undefined
    if (codigo) {
      for (const m of codigo.matchAll(
        /\b(?:writeFile(?:Sync)?|truncate(?:Sync)?|unlink(?:Sync)?)\s*\(\s*(['"])([^'"\n]+)\1|\bopen\s*\(\s*(['"])([^'"\n]+)\3\s*,\s*(?:mode\s*=\s*)?['"][wax]|\bPath\(\s*(['"])([^'"\n]+)\5\s*\)\.write_(?:text|bytes)\(/g,
      ))
        rutas.push(m[2] ?? m[4] ?? m[6]!)
    }
  }
  return { destinos: rutas, palabras, sinDestino }
}

function anidadas(texto: string, nivel: number): string[] {
  if (nivel >= 3 || texto.length > 30_000) return ["*"]
  return segmentos(texto).flatMap((s, i, partes) => archivos(s.texto, partes[i - 1]?.texto, nivel + 1).destinos)
}

/** Anexar solo comentarios de línea literales no cambia las exigencias del guion. */
function comentarioAnadido(texto: string, destino: string) {
  if (/[\r\u2028\u2029]/.test(texto)) return false
  if (!/^cat\s+>>\s*[^\s<>]+\s+<<'\w+'\n/.test(texto)) return false
  const comentario = destino.endsWith(".py") ? "#" : /\.[cm]?[jt]s$/.test(destino) ? "//" : undefined
  return (
    comentario &&
    texto
      .split("\n")
      .slice(1)
      .every((l) => !l.trim() || l.trimStart().startsWith(comentario))
  )
}

export const LEE =
  /^(?:git\s+(?:diff|status|log|show)|ls|cat|head|tail|echo|printf|pwd|wc|grep|rg|find|stat|sed\s+-n)\b/
/** Solo mira, se mueve o escribe donde se ve. Cualquier otro programa pudo cambiar un archivo sin que conste. */
export const opaca = (texto: string) =>
  !LEE.test(texto) &&
  !/^(?:(?:cd|pushd|popd|export|unset|set|true|false|:|test|\[|mkdir|touch|sleep|cp|mv|rm|tee)(?=\s|$)|\w+=\S*$)/.test(
    texto,
  )
/** Una sustitución o un `-exec` lanza otro programa, aunque la orden que lo lleva solo lea. */
export const lanzaOtro = (texto: string) =>
  opaca(texto) ||
  /\$\(|`|[<>]\(|\s-(?:exec|execdir|delete)\b/.test(
    texto.replace(/(<<-?\s*["']?[\w.-]+[^\n]*)\n[\s\S]*$/, "$1").replace(/'[^']*'/g, "''"),
  )

export * as OrdenShell from "./orden-shell"
