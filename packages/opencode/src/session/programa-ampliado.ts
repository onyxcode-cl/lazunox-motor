/**
 * Si un programa de comprobación repite entero otro anterior, igual o con más casos. Solo sintaxis, sin ejecutar nada.
 *
 * Compara instrucción a instrucción. Lo nuevo puede añadir comprobaciones, valores a una lista que se recorre o vueltas a un bucle. Cualquier
 * otra diferencia (un caso menos, otra condición, otro valor esperado) deja la respuesta en no: ante la duda no se acredita nada.
 */

const MAX_CODIGO = 30_000

type Nodo = string | Grupo
interface Grupo {
  abre: "(" | "[" | "{"
  nodos: Nodo[]
  /** Solo entre llaves, fuera de Python. */
  bloque?: Instruccion[]
}
interface Instruccion {
  nodos: Nodo[]
  /** Líneas con más sangría, en Python. */
  cuerpo: Instruccion[]
}
export interface Texto {
  codigo: string
  python: boolean
}

const PIEZAS = (python: boolean) =>
  new RegExp(
    [
      python ? String.raw`#[^\n]*` : String.raw`\/\/[^\n]*|\/\*[\s\S]*?\*\/`,
      python ? String.raw`"""[\s\S]*?"""|'''[\s\S]*?'''` : String.raw`\x60(?:\\.|[^\x60\\])*\x60`,
      String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'`,
      String.raw`\d[\w.]*|[\p{L}_$][\p{L}\p{N}_$]*`,
      String.raw`\n[ \t]*`,
      String.raw`[=!]==?|=>|[<>]=|\+\+|--|&&|\|\||\?\?|[-+*/%]=|\S`,
    ].join("|"),
    "gu",
  )
const CIERRA = { "(": ")", "[": "]", "{": "}" } as const
const abre = (t: string): t is Grupo["abre"] => t === "(" || t === "[" || t === "{"
const esGrupo = (n: Nodo | undefined, tipo?: Grupo["abre"]): n is Grupo =>
  typeof n === "object" && (!tipo || n.abre === tipo)
const NUMERO = /^\d[\d_]*(?:\.\d+)?(?:e\d+)?n?$/
const NOMBRE = /^[\p{L}_$][\p{L}\p{N}_$]*$/u
const TEXTO = /^["'`]/
const valor = (n: string) => Number(n.replace(/[_n]/g, ""))

/** Todavía no ha terminado la instrucción aunque cambie de línea. */
const sigue = (nodos: Nodo[], siguiente: string | undefined) => {
  const ultimo = nodos.at(-1)
  if (typeof ultimo === "string" && /^(?:[-+*/%=<>!&|?:,.~^]+|else|do|return|of|in)$/.test(ultimo)) return true
  const control = nodos.at(-2)
  if (esGrupo(ultimo, "(") && typeof control === "string" && /^(?:for|if|while|await)$/.test(control)) return true
  return siguiente !== undefined && /^(?:[-+*/%=<>&|?:,.^)\]]+|else|catch|finally)$/.test(siguiente)
}

const carga = (i: Instruccion) =>
  (i.nodos[0] === "import" && !esGrupo(i.nodos[1], "(")) || (i.nodos[0] === "from" && i.nodos.includes("import"))
const IMPRIME = /^(?:console|print|puts|echo)$/
/** Escribir en pantalla no cambia qué se comprueba. Lo que se carga se compara aparte. */
const cuenta = (i: Instruccion) => {
  const [primero, segundo] = i.nodos
  if (primero === undefined) return false
  if (typeof primero !== "string" || i.cuerpo.length) return true
  if (carga(i)) return false
  return !(IMPRIME.test(primero) && (esGrupo(segundo, "(") || segundo === "."))
}

/** Qué nombre viene de qué módulo. Cambia desde dónde se lanza, no el archivo: basta el final de la ruta. */
const cargados = (i: Instruccion) => {
  const p = plano(i.nodos).filter((x) => !/^[(){}]$/.test(x))
  const desde = p.indexOf("from")
  const [origen, nombres] =
    p[0] === "from"
      ? [p.slice(1, p.indexOf("import")), p.slice(p.indexOf("import") + 1)]
      : desde === -1
        ? [[], p.slice(1)]
        : [p.slice(desde + 1), p.slice(1, desde)]
  const modulo = origen
    .join("")
    .replace(/^["'`]|["'`]$/g, "")
    .replace(/^.*[\\/]/, "")
  return trozos(nombres).map((n) => `${junto(n)} ${modulo}`)
}

function leer({ codigo, python }: Texto): { hechas: Instruccion[]; carga: Set<string> } | undefined {
  const vistos = new Set<string>()
  const util = (i: Instruccion) => {
    if (carga(i)) cargados(i).forEach((c) => vistos.add(c))
    return cuenta(i)
  }
  const piezas = (codigo.match(PIEZAS(python)) ?? []).filter(
    (p) => !/^(?:\/\/|\/\*)/.test(p) && !(python && p[0] === "#"),
  )
  let i = 0
  let roto = false
  const proxima = () => piezas.slice(i, i + 40).find((p) => p[0] !== "\n")
  const grupo = (tipo: Grupo["abre"]): Grupo => {
    if (tipo === "{" && !python) return { abre: tipo, nodos: [], bloque: bloque(CIERRA[tipo]) }
    const nodos: Nodo[] = []
    while (i < piezas.length) {
      const p = piezas[i++]!
      if (p === CIERRA[tipo]) return { abre: tipo, nodos }
      if (/^[)\]}]$/.test(p)) break
      if (p[0] !== "\n") nodos.push(abre(p) ? grupo(p) : p)
    }
    roto = true
    return { abre: tipo, nodos }
  }
  const bloque = (fin?: string): Instruccion[] => {
    const hechas: Instruccion[] = []
    let nodos: Nodo[] = []
    const cierra = () => {
      hechas.push({ nodos, cuerpo: [] })
      nodos = []
    }
    while (i < piezas.length) {
      const p = piezas[i++]!
      if (p === fin) {
        cierra()
        return hechas.filter(util)
      }
      if (/^[)\]}]$/.test(p)) {
        roto = true
        break
      }
      if (p === ";" || (p[0] === "\n" && !sigue(nodos, proxima()))) {
        cierra()
        continue
      }
      if (p[0] !== "\n") nodos.push(abre(p) ? grupo(p) : p)
    }
    if (fin) roto = true
    cierra()
    return hechas.filter(util)
  }
  if (!python) {
    const hechas = bloque()
    return roto ? undefined : { hechas, carga: vistos }
  }
  const raiz: Instruccion[] = []
  const pila = [{ sangria: -1, cuerpo: raiz }]
  let actual: Instruccion | undefined
  let sangria = 0
  while (i < piezas.length) {
    const p = piezas[i++]!
    if (p[0] === "\n" || p === ";") {
      if (p[0] === "\n") sangria = p.length - 1
      actual = undefined
      continue
    }
    if (/^[)\]}]$/.test(p)) return
    if (!actual) {
      while (pila.at(-1)!.sangria >= sangria) pila.pop()
      actual = { nodos: [], cuerpo: [] }
      pila.at(-1)!.cuerpo.push(actual)
      pila.push({ sangria, cuerpo: actual.cuerpo })
    }
    actual.nodos.push(abre(p) ? grupo(p) : p)
  }
  if (roto) return
  const limpia = (is: Instruccion[]): Instruccion[] => is.map((x) => ({ ...x, cuerpo: limpia(x.cuerpo) })).filter(util)
  return { hechas: limpia(raiz), carga: vistos }
}

const plano = (nodos: readonly Nodo[]): string[] =>
  nodos.flatMap((n) =>
    typeof n === "string"
      ? [n]
      : [n.abre, ...(n.bloque ? n.bloque.flatMap((i) => [...llano(i), ";"]) : plano(n.nodos)), CIERRA[n.abre]],
  )
const llano = (i: Instruccion): string[] => [...plano(i.nodos), ...i.cuerpo.flatMap((c) => [";", ...llano(c)])]
const junto = (nodos: readonly Nodo[]) => plano(nodos).join(" ")

function trozos(nodos: readonly Nodo[]) {
  const partes: Nodo[][] = [[]]
  for (const n of nodos) {
    if (n === ",") partes.push([])
    else partes.at(-1)!.push(n)
  }
  return partes.filter((p) => p.length)
}
const literal = (nodos: readonly Nodo[]): boolean =>
  nodos.every((n) =>
    typeof n === "string"
      ? NUMERO.test(n) || (TEXTO.test(n) && !n.includes("${")) || /^(?:[-,]|true|false|null|None|True|False)$/.test(n)
      : n.abre !== "{" && literal(n.nodos),
  )

/** Palabras que pueden saltarse, tapar o cortar lo que ya se comprobaba. */
const DESVIA =
  /^(?:if|else|elif|switch|continue|break|return|throw|raise|try|catch|except|finally|while|exit|_exit|abort|kill|process|skip|only|todo|del|delete|eval|exec|assign|defineProperty|setattr|global|nonlocal|mock)$/
const ASIGNA = /^(?:=|[-+*/%]=|\+\+|--)$/

/** Un valor esperado nuevo solo puede calcular: si llama a otra cosa, podría ser el propio código que se comprueba. */
const CALCULA = /^(?:Math|Number|BigInt|int|float|round|abs|floor|ceil|trunc|Fraction|Decimal|min|max)$/

/** `nuevo` hace todo lo que hacía `viejo`, y quizá más. */
export function contiene(nuevo: Texto, viejo: Texto): boolean {
  if (nuevo.python !== viejo.python || Math.max(nuevo.codigo.length, viejo.codigo.length) > MAX_CODIGO) return false
  const [ahora, previo] = [leer(nuevo), leer(viejo)]
  if (!ahora || !previo?.hechas.length || !previo.carga.isSubsetOf(ahora.carga)) return false
  const [mas, antes] = [ahora.hechas, previo.hechas]
  const palabras = antes.flatMap((i) => [";", ...llano(i)])
  const texto = " " + palabras.join(" ") + " ; "
  const veces = (patron: string) => texto.match(new RegExp(patron, "g"))?.length ?? 0
  const conocidos = new Set(palabras.filter((p) => NOMBRE.test(p)))
  const literalmente = (n: string) => n.replace(/\$/g, "\\$")

  /** Una lista con nombre que solo se recorre: con más valores se comprueba lo mismo y algo más. */
  const recorrida = (nombre: string) => {
    const n = literalmente(nombre)
    const usos = veces(`(?<= )${n}(?= )`)
    return (
      usos ===
      veces(`(?<= )${n} = [[(]`) +
        veces(`(?<= (?:of|in) )${n}(?= [):;])`) +
        veces(`(?<= )${n} \\. (?:forEach|map|flatMap) \\(`)
    )
  }
  /** Solo lleva la cuenta para mostrarla. */
  const contador = (nombre: string) => {
    const n = literalmente(nombre)
    return veces(`(?<= )${n}(?= )`) === veces(`(?<= )${n} (?:= 0 |\\+\\+|\\+= )`) + veces(`(?<= )\\+\\+ ${n}(?= )`)
  }
  /** Los números que toma una variable de bucle en el programa anterior, si están todos escritos. */
  const valores = (nombre: string) => {
    const n = literalmente(nombre)
    if (veces(`(?<= )${n} (?:=|[-+*/%]=|\\+\\+|--) `)) return
    const lista = [...texto.matchAll(new RegExp(` ${n} (?:of|in) ([^;:]*?)(?= \\) [^,.)]| : | ;)`, "g"))]
    if (lista.length !== 1 || veces(` , ${n} (?:of|in|,|\\]) `)) return
    const dado = lista[0]![1]!.trim()
    const escrita = NOMBRE.test(dado) ? new RegExp(` ${literalmente(dado)} = ([^;]*) ;`).exec(texto)?.[1] : dado
    const dentro = /^[[(] ([^[\](){}]*) [\])]$/.exec(escrita?.trim() ?? "")?.[1]
    const numeros = dentro?.split(" , ").map((x) => x.replace(/^- /, "-"))
    return numeros?.length && numeros.every((x) => /^-?\d[\d_]*(?:\.\d+)?n?$/.test(x)) ? numeros.map(valor) : undefined
  }
  /** La condición se cumple en todos los casos que ya se comprobaban: para ellos el valor esperado sigue siendo el mismo. */
  const siempre = (condicion: readonly Nodo[]) => {
    const c = junto(condicion)
    const entero =
      /^Number \. isInteger \( ([\w$]+) \)$|^([\w$]+) % 1 ={2,3} 0$|^isinstance \( ([\w$]+) , int \)$/.exec(c)
    if (entero) return valores(entero[1] ?? entero[2] ?? entero[3]!)?.every(Number.isInteger) === true
    const compara = /^([\w$]+) (<=?|>=?) (-? ?\d[\d.]*)$/.exec(c)
    const tope = compara && Number(compara[3]!.replace(" ", ""))
    if (!compara || tope === null) return false
    const cumple = {
      "<": (n: number) => n < tope,
      "<=": (n: number) => n <= tope,
      ">": (n: number) => n > tope,
      ">=": (n: number) => n >= tope,
    }
    return valores(compara[1]!)?.every(cumple[compara[2] as keyof typeof cumple]) === true
  }
  /** El mismo valor esperado para los casos de antes, y otro para los que se añaden. */
  const reparte = (n: readonly Nodo[], v: readonly Nodo[]) => {
    const si = n.indexOf(nuevo.python ? "if" : "?")
    const no = n.indexOf(nuevo.python ? "else" : ":", si)
    if (si === -1 || no === -1) return false
    const [valorSi, condicion] = nuevo.python
      ? [n.slice(0, si), n.slice(si + 1, no)]
      : [n.slice(si + 1, no), n.slice(0, si)]
    const resto = plano(n.slice(no + 1))
    return (
      junto(valorSi) === junto(v) &&
      siempre(condicion) &&
      resto.every(
        (x, k) =>
          resto[k + 1] !== "(" ||
          !NOMBRE.test(x) ||
          CALCULA.test(x) ||
          (resto[k - 1] === "." && CALCULA.test(resto[k - 2] ?? "")),
      )
    )
  }

  /** Añadir esto no toca lo que ya se comprobaba. */
  const añade = (i: Instruccion) => {
    const p = llano(i)
    const nombre =
      p[0] === "const" || p[0] === "let" || p[0] === "var" || p[0] === "def" || p[0] === "function" ? p[1]! : p[0]!
    const auxiliar =
      (/^(?:def|function)$/.test(p[0]!) || p.includes("=>")) && NOMBRE.test(nombre) && !conocidos.has(nombre)
    const define = auxiliar && (/^(?:def|function)$/.test(p[0]!) || p[2] === "=")
    if (p.some((x) => DESVIA.test(x) && !(define && /^(?:if|else|elif|return|while|continue|break)$/.test(x))))
      return false
    return p.every((x, k) => {
      const nombrado = NOMBRE.test(x) && conocidos.has(x) && p[k - 1] !== "."
      if (ASIGNA.test(p[k + 1] ?? "") && NOMBRE.test(x))
        // En Python también se escribe así un argumento con nombre: queda en duda y no cuenta.
        return p[k - 1] !== "." && (!nombrado || contador(x) || (/^(?:const|let)$/.test(p[k - 1] ?? "") && k > 1))
      if (/^(?:\+\+|--)$/.test(p[k - 1] ?? "") && nombrado) return contador(x)
      if (nombrado && /^(?:function|def|class)$/.test(p[k - 1] ?? "")) return false
      if (x === "]" && ASIGNA.test(p[k + 1] ?? "")) return /^(?:const|let|var)$/.test(p[0]!)
      return !(
        nombrado &&
        p[k + 1] === "." &&
        /^(?:push|pop|shift|unshift|splice|sort|reverse|fill|append|extend|insert|remove|clear|update|set|add)$/.test(
          p[k + 2] ?? "",
        )
      )
    })
  }

  const lista = (n: Grupo, v: Grupo) => {
    if (!literal(n.nodos) || !literal(v.nodos)) return false
    const tiene = new Set(trozos(n.nodos).map(junto))
    return trozos(v.nodos).every((t) => tiene.has(junto(t)))
  }
  const rango = (n: Grupo, v: Grupo) => {
    const [a, b] = [trozos(n.nodos).map(junto), trozos(v.nodos).map(junto)]
    if (a.length !== b.length || ![...a, ...b].every((x) => NUMERO.test(x))) return false
    const tope = a.length === 1 ? 0 : 1
    return a.every((x, k) => (k === tope ? valor(x) >= valor(b[k]!) : x === b[k]))
  }

  const nodos = (n: readonly Nodo[], v: readonly Nodo[]): boolean => {
    // El mensaje de una comparación no cambia lo que compara.
    const compara = v[0] === "assert" && n[0] === "assert"
    if (compara && v.at(-1) !== undefined && !nuevo.python && esGrupo(v.at(-1), "(") && esGrupo(n.at(-1), "(")) {
      const cuantos = v.length > 2 ? 2 : 1
      const [a, b] = [n, v].map((x) => trozos((x.at(-1) as Grupo).nodos))
      const cabeza = junto(n.slice(0, -1)) === junto(v.slice(0, -1))
      if (cabeza && a!.length >= cuantos && b!.length >= cuantos)
        return a!.slice(0, cuantos).every((x, k) => nodos(x, b![k]!))
    }
    if (compara && nuevo.python && !esGrupo(v[1], "(")) {
      const [a, b] = [trozos(n.slice(1)), trozos(v.slice(1))]
      return nodos(a[0] ?? [], b[0] ?? [])
    }
    const igual = v.indexOf("=")
    if (igual !== -1 && n.indexOf("=") === igual && reparte(n.slice(igual + 1), v.slice(igual + 1)))
      return nodos(n.slice(0, igual), v.slice(0, igual))
    if (n.length !== v.length) return false
    return v.every((x, k) => {
      const y = n[k]!
      const previo = v[k - 1]
      if (typeof x === "string" || typeof y === "string") {
        if (x === y) return true
        // Más vueltas del mismo bucle, desde el mismo sitio y con el mismo paso.
        const sube =
          typeof x === "string" && typeof y === "string" && NUMERO.test(x) && NUMERO.test(y) && valor(y) > valor(x)
        return sube && ((/^<=?$/.test(String(previo)) && v[k + 1] === ";") || (previo === ":" && v[k - 2] === "length"))
      }
      if (x.abre !== y.abre) return false
      if (x.bloque && y.bloque) return bloque(y.bloque, x.bloque)
      const seRecorre =
        previo === "of" ||
        previo === "in" ||
        (k === 0 && v[1] === "." && /^(?:forEach|map|flatMap)$/.test(String(v[2]))) ||
        (previo === "=" && k === v.length - 1 && typeof v[k - 2] === "string" && recorrida(v[k - 2] as string))
      if (seRecorre && lista(y, x)) return true
      if (previo === "range" && rango(y, x)) return true
      return nodos(y.nodos, x.nodos)
    })
  }
  const instruccion = (n: Instruccion, v: Instruccion) => nodos(n.nodos, v.nodos) && bloque(n.cuerpo, v.cuerpo)
  const bloque = (n: readonly Instruccion[], v: readonly Instruccion[]): boolean => {
    let k = 0
    for (const i of n) {
      if (k < v.length && instruccion(i, v[k]!)) k++
      else if (!añade(i)) return false
    }
    return k === v.length
  }
  return bloque(mas, antes)
}

export * as ProgramaAmpliado from "./programa-ampliado"
