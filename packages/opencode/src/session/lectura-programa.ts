/** Lee un programa de comprobación en instrucciones y grupos, sin ejecutarlo. Lo usan `programa-ampliado` y `rastro-programa`. */

export const MAX_CODIGO = 30_000

export type Nodo = string | Grupo
export interface Grupo {
  abre: "(" | "[" | "{"
  nodos: Nodo[]
  /** Solo entre llaves, fuera de Python. */
  bloque?: Instruccion[]
}
export interface Instruccion {
  nodos: Nodo[]
  /** Líneas con más sangría, en Python. */
  cuerpo: Instruccion[]
}
export interface Texto {
  codigo: string
  python: boolean
}

export const PIEZAS = (python: boolean) =>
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
export const CIERRA = { "(": ")", "[": "]", "{": "}" } as const
export const abre = (t: string): t is Grupo["abre"] => t === "(" || t === "[" || t === "{"
export const esGrupo = (n: Nodo | undefined, tipo?: Grupo["abre"]): n is Grupo =>
  typeof n === "object" && (!tipo || n.abre === tipo)
export const NUMERO = /^\d[\d_]*(?:\.\d+)?(?:e\d+)?n?$/
export const NOMBRE = /^[\p{L}_$][\p{L}\p{N}_$]*$/u
export const TEXTO = /^["'`]/
export const valor = (n: string) => Number(n.replace(/[_n]/g, ""))

/** Todavía no ha terminado la instrucción aunque cambie de línea. */
export const sigue = (nodos: Nodo[], siguiente: string | undefined) => {
  const ultimo = nodos.at(-1)
  if (typeof ultimo === "string" && /^(?:[-+*/%=<>!&|?:,.~^]+|else|do|return|of|in)$/.test(ultimo)) return true
  const control = nodos.at(-2)
  if (esGrupo(ultimo, "(") && typeof control === "string" && /^(?:for|if|while|await)$/.test(control)) return true
  return siguiente !== undefined && /^(?:[-+*/%=<>&|?:,.^)\]]+|else|catch|finally)$/.test(siguiente)
}

/** El bloque que se acaba de cerrar es el de un `for`, un `if` o una función: lo que siga en la misma línea es otra instrucción. */
export const acaba = (nodos: readonly Nodo[]) =>
  /^(?:for|while|if|function)$/.test(String(nodos.find((x) => !/^(?:export|async|default)$/.test(String(x))))) &&
  (esGrupo(nodos.at(-2), "(") || nodos.at(-2) === "else")

export const carga = (i: Instruccion) =>
  (i.nodos[0] === "import" && !esGrupo(i.nodos[1], "(")) || (i.nodos[0] === "from" && i.nodos.includes("import"))
export const IMPRIME = /^(?:console|print|puts|echo)$/
export const ASIGNA = /^(?:=|[-+*/%]=|\+\+|--)$/
/** Dan un texto o un número a partir de otro valor, sin tocarlo. */
export const FORMA =
  /^(?:log|info|error|warn|print|puts|echo|String|Number|BigInt|Math|JSON|stringify|toString|toFixed|toLocaleString|join|format|len|str|int|float|round|abs|repr)$/
/** Mostrar un valor no lo cambia; llamar a otra cosa mientras se muestra, quizá sí. */
export const soloMuestra = (nodos: readonly Nodo[]) => {
  const p = plano(nodos)
  return p.every(
    (x, k) =>
      !(ASIGNA.test(x) && p[k + 1] !== "=") &&
      !(TEXTO.test(x) && /\$\{[^}]*[(=+-]{2}|\$\{[^}]*\(/.test(x)) &&
      (p[k + 1] !== "(" || !(NOMBRE.test(x) || x === "]" || x === ")") || FORMA.test(x)),
  )
}
/** Escribir en pantalla no cambia qué se comprueba. Lo que se carga se compara aparte. */
export const cuenta = (i: Instruccion) => {
  const [primero, segundo] = i.nodos
  if (primero === undefined) return false
  if (typeof primero !== "string" || i.cuerpo.length) return true
  if (carga(i)) return false
  return !(IMPRIME.test(primero) && (esGrupo(segundo, "(") || segundo === ".") && soloMuestra(i.nodos))
}

/** Qué nombre viene de qué módulo. Cambia desde dónde se lanza, no el archivo: basta el final de la ruta. */
export const cargados = (i: Instruccion) => {
  const p = plano(i.nodos).filter((x) => !/^[(){};]$/.test(x))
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

/** Mostrar dos constantes si difieren no condiciona la comparación que viene justo después. */
function muestraDiferencia(i: Instruccion, k: number, bloque: readonly Instruccion[]) {
  const [si, condicion, salida, punto, metodo, args] = i.nodos
  if (si !== "if" || i.nodos.length !== 6 || salida !== "console" || punto !== "." || metodo !== "log") return false
  if (!esGrupo(condicion, "(") || condicion.nodos.length !== 3 || !esGrupo(args, "(")) return false
  const [a, signo, b] = condicion.nodos
  if (signo !== "!==" || typeof a !== "string" || typeof b !== "string" || a === b) return false
  const declara = (n: number, nombre: string) => {
    const nodos = bloque[n]?.nodos
    return nodos?.[0] === "const" && nodos[1] === nombre && nodos[2] === "=" && NOMBRE.test(nombre)
  }
  if (!declara(k - 2, a) || !declara(k - 1, b)) return false
  // Ninguna llamada, propiedad, interpolación ni asignación en el mensaje.
  if (!args.nodos.every((x, j) => (j % 2 ? x === "," : typeof x === "string" && NOMBRE.test(x)))) return false
  if (!args.nodos.includes(a) || !args.nodos.includes(b)) return false
  const par = lados(bloque[k + 1]?.nodos ?? [], false)
  return par?.length === 2 && par[0]?.length === 1 && par[0][0] === a && par[1]?.length === 1 && par[1][0] === b
}

export function leer(
  { codigo, python }: Texto,
  uso?: "cobertura",
): { hechas: Instruccion[]; carga: Set<string> } | undefined {
  const vistos = new Set<string>()
  const diagnostico =
    uso === "cobertura" &&
    !python &&
    codigo.includes("console.log") &&
    codigo.indexOf("console") === codigo.lastIndexOf("console")
  const util = (i: Instruccion, k: number, bloque: Instruccion[]) => {
    if (carga(i)) cargados(i).forEach((c) => vistos.add(c))
    return cuenta(i) && !(diagnostico && muestraDiferencia(i, k, bloque))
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
      if (p === "{" && acaba(nodos) && !/^(?:else|catch|finally)$/.test(proxima() ?? "")) cierra()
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

export const plano = (nodos: readonly Nodo[]): string[] =>
  nodos.flatMap((n) =>
    typeof n === "string"
      ? [n]
      : [n.abre, ...(n.bloque ? n.bloque.flatMap((i) => [...llano(i), ";"]) : plano(n.nodos)), CIERRA[n.abre]],
  )
export const llano = (i: Instruccion): string[] => [...plano(i.nodos), ...i.cuerpo.flatMap((c) => [";", ...llano(c)])]
export const junto = (nodos: readonly Nodo[]) => plano(nodos).join(" ")

export function trozos(nodos: readonly Nodo[]) {
  const partes: Nodo[][] = [[]]
  for (const n of nodos) {
    if (n === ",") partes.push([])
    else partes.at(-1)!.push(n)
  }
  return partes.filter((p) => p.length)
}
/**
 * Lo que se recorre al escribir una lista o una tupla. Sin definir si no lo es: `(x)` solo agrupa, en JavaScript `(a, b)` vale `b`, y
 * `[ , 1]` tiene una posición vacía que no se puede comparar.
 */
export const miembros = (n: Nodo | undefined, python: boolean) => {
  if (!esGrupo(n) || n.abre === "{" || (n.abre === "(" && !(python && n.nodos.includes(",")))) return
  if (n.nodos.some((x, k) => x === "," && (k === 0 || n.nodos[k - 1] === ","))) return
  return trozos(n.nodos)
}
/** Una lista escrita sin nada anidado, con la misma regla. */
export const LISTA = (python: boolean) =>
  python ? String.raw`(?:\[|\((?=[^[\](){}]*,)) ([^[\](){}]*) [\])]` : String.raw`\[ ([^[\](){}]*) \]`
export const literal = (nodos: readonly Nodo[]): boolean =>
  nodos.every((n) =>
    typeof n === "string"
      ? NUMERO.test(n) || (TEXTO.test(n) && !n.includes("${")) || /^(?:[-,]|true|false|null|None|True|False)$/.test(n)
      : n.abre !== "{" && literal(n.nodos),
  )

/** Palabras que pueden saltarse, tapar o cortar lo que ya se comprobaba. */
export const DESVIA =
  /^(?:if|else|elif|switch|continue|break|return|throw|raise|try|catch|except|finally|while|exit|_exit|abort|kill|process|skip|only|todo|del|delete|eval|exec|assign|defineProperty|setattr|global|nonlocal|mock|yield|with|monkeypatch|patch)$/
export const DENTRO = /^(?:if|else|elif|return|while|continue|break)$/
export const MUTA =
  /^(?:push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin|append|extend|insert|remove|clear|update|set|add|delete|next|popitem|setdefault|discard)$/
/** Lo mismo escrito dentro de un texto con `${…}`. */
export const alteraEnTexto = (x: string) =>
  TEXTO.test(x) &&
  [...x.matchAll(/\$\{([^}]*)\}?/g)].some(
    ([, dentro]) =>
      /\+\+|--|(?<![=!<>])=(?![=>])/.test(dentro!) ||
      [...dentro!.matchAll(/\.\s*([\w$]+)\s*\(/g)].some((m) => MUTA.test(m[1]!)),
  )
export const AZAR =
  /^(?:random|randint|randrange|randbelow|randomInt|randomUUID|uniform|choice|choices|sample|shuffle|getRandomValues)$/

/** Función de apoyo: suele dar el valor esperado, así que tiene que ser la misma. */
export const esFuncion = (i: Instruccion) => {
  const p = i.nodos.map((n) => (typeof n === "string" ? n : n.abre)).filter((x) => !/^(?:export|async)$/.test(x))
  if (/^(?:function|def|class)$/.test(p[0] ?? "")) return true
  const igual = p.indexOf("=")
  return igual !== -1 && igual <= 2 && p.slice(igual).some((x) => x === "=>" || x === "function" || x === "lambda")
}
/** Todas las instrucciones, también las de dentro. Una función cuenta entera: lo que nace en ella no sale de ahí. */
export const todas = (is: readonly Instruccion[]): Instruccion[] =>
  is.flatMap((i) => (esFuncion(i) ? [i] : [i, ...todas(i.cuerpo), ...i.nodos.flatMap(bloquesDe).flatMap(todas)]))
export const bloquesDe = (n: Nodo): Instruccion[][] =>
  typeof n === "string" ? [] : [...(n.bloque ? [n.bloque] : []), ...n.nodos.flatMap(bloquesDe)]
/** Nombres que nacen dentro de una función: parámetros y variables propias. */
export const locales = (i: Instruccion) => {
  const p = llano(i)
  const python = p[0] === "def"
  const flecha = p.indexOf("=>")
  const cierra = flecha === -1 ? p.indexOf(")") : flecha - 1
  const abre = p[cierra] === ")" ? p.lastIndexOf("(", cierra) : cierra
  const fuera = new Set(p.flatMap((x, k) => (/^(?:global|nonlocal)$/.test(x) ? [p[k + 1]!] : [])))
  return new Set(
    p.filter(
      (x, k) =>
        NOMBRE.test(x) &&
        !fuera.has(x) &&
        ((k >= abre && k <= cierra && /^(?:[,)=:]|=>)$/.test(p[k + 1] ?? "")) ||
          /^(?:const|let|var)$/.test(p[k - 1] ?? "") ||
          (python && p[k - 1] !== "." && k > cierra && (p[k + 1] === "=" || p[k - 1] === "for"))),
    ),
  )
}
/** Los nombres propios de una función no se confunden con los de fuera. */
export const aparte = (i: Instruccion) => {
  const p = llano(i)
  if (!esFuncion(i)) return p
  const propios = locales(i)
  return p.map((x, k) => (propios.has(x) && p[k - 1] !== "." ? x + "'" : x))
}

/** Dan siempre lo mismo con los mismos datos. */
export const FIJO =
  /^(?:true|false|null|undefined|None|True|False|NaN|Infinity|Math|Number|BigInt|String|Boolean|JSON|int|float|str|round|abs|min|max|len|Decimal|Fraction)$/
/** De estas sale un texto, un número o un booleano. */
export const DA_VALOR = /^(?:Number|BigInt|String|Boolean|int|float|str|round|abs|len|Math|JSON)$/
export const COMPARA =
  /^(?:assert|equal|strictEqual|deepEqual|deepStrictEqual|ok|expect|toBe|toEqual|toStrictEqual|test|it|describe|for|if|while)$/

const cuerpos = new WeakMap<Instruccion, readonly Instruccion[]>()
/** Lo que repite un `for`. Siempre las mismas instrucciones, para reconocerlas al volver a pasar. */
export const cuerpoDe = (i: Instruccion, python: boolean) => {
  const ya = cuerpos.get(i)
  if (ya) return ya
  const resto = i.nodos.slice(python ? i.nodos.indexOf(":") + 1 : 2)
  const suelto = resto.length ? [{ nodos: resto, cuerpo: [] }] : []
  const [primero] = resto
  const suyas = !python && esGrupo(primero, "{") ? (primero.bloque ?? []) : [...suelto, ...i.cuerpo]
  cuerpos.set(i, suyas)
  return suyas
}

const IGUALA = /^(?:equal|strictEqual|deepEqual|deepStrictEqual)$/
/** Los dos lados de una comparación exacta. */
export function lados(n: readonly Nodo[], python: boolean): (readonly Nodo[])[] | undefined {
  const ultimo = n.at(-1)
  if (n[0] === "assert" && python) {
    const c = trozos(n.slice(1))[0] ?? []
    const signo = c.indexOf("==")
    return signo > 0 && !c.some((x) => /^(?:or|and|not|if)$/.test(String(x)))
      ? [c.slice(0, signo), c.slice(signo + 1)]
      : undefined
  }
  if (n[0] === "assert" && n.length === 4 && IGUALA.test(String(n[2])) && esGrupo(ultimo, "("))
    return trozos(ultimo.nodos).slice(0, 2)
  if (n[0] === "assert" && n.length === 2 && esGrupo(ultimo, "(")) {
    const c = trozos(ultimo.nodos)[0] ?? []
    const signo = c.indexOf("===")
    return signo > 0 && !c.some((x) => /^(?:\|\||&&|\?)$/.test(String(x)))
      ? [c.slice(0, signo), c.slice(signo + 1)]
      : undefined
  }
  const [e, dado] = [n[0], n[1]]
  if (
    e === "expect" &&
    n.length === 5 &&
    /^(?:toBe|toEqual|toStrictEqual)$/.test(String(n[3])) &&
    esGrupo(dado, "(") &&
    esGrupo(ultimo, "(")
  )
    return [dado.nodos, ultimo.nodos]
}
