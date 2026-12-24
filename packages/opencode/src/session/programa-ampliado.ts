/**
 * Si un programa de comprobación vuelve a pasar por lo que falló en otro anterior. Solo sintaxis, sin ejecutar nada.
 *
 * `contiene`: lo repite entero, instrucción a instrucción. Lo nuevo puede añadir comprobaciones, valores a una lista que recorre un `for` o
 * vueltas a un bucle. `incluye`: está escrito de otra forma, pero compara la función con todas las entradas que probaba el anterior.
 * Cualquier otra diferencia (un caso menos, otra condición, otro valor esperado) deja la respuesta en no: ante la duda no se acredita nada.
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
const ASIGNA = /^(?:=|[-+*/%]=|\+\+|--)$/
/** Dan un texto o un número a partir de otro valor, sin tocarlo. */
const FORMA =
  /^(?:log|info|error|warn|print|puts|echo|String|Number|BigInt|Math|JSON|stringify|toString|toFixed|toLocaleString|join|format|len|str|int|float|round|abs|repr)$/
/** Mostrar un valor no lo cambia; llamar a otra cosa mientras se muestra, quizá sí. */
const soloMuestra = (nodos: readonly Nodo[]) => {
  const p = plano(nodos)
  return p.every(
    (x, k) =>
      !(ASIGNA.test(x) && p[k + 1] !== "=") &&
      !(TEXTO.test(x) && /\$\{[^}]*[(=+-]{2}|\$\{[^}]*\(/.test(x)) &&
      (p[k + 1] !== "(" || !(NOMBRE.test(x) || x === "]" || x === ")") || FORMA.test(x)),
  )
}
/** Escribir en pantalla no cambia qué se comprueba. Lo que se carga se compara aparte. */
const cuenta = (i: Instruccion) => {
  const [primero, segundo] = i.nodos
  if (primero === undefined) return false
  if (typeof primero !== "string" || i.cuerpo.length) return true
  if (carga(i)) return false
  return !(IMPRIME.test(primero) && (esGrupo(segundo, "(") || segundo === ".") && soloMuestra(i.nodos))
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
  /^(?:if|else|elif|switch|continue|break|return|throw|raise|try|catch|except|finally|while|exit|_exit|abort|kill|process|skip|only|todo|del|delete|eval|exec|assign|defineProperty|setattr|global|nonlocal|mock|yield|with|monkeypatch|patch)$/
const DENTRO = /^(?:if|else|elif|return|while|continue|break)$/
const MUTA =
  /^(?:push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin|append|extend|insert|remove|clear|update|set|add|delete|next|popitem|setdefault|discard)$/
/** Lo mismo escrito dentro de un texto con `${…}`. */
const alteraEnTexto = (x: string) =>
  TEXTO.test(x) &&
  [...x.matchAll(/\$\{([^}]*)\}?/g)].some(
    ([, dentro]) =>
      /\+\+|--|(?<![=!<>])=(?![=>])/.test(dentro!) ||
      [...dentro!.matchAll(/\.\s*([\w$]+)\s*\(/g)].some((m) => MUTA.test(m[1]!)),
  )
const AZAR =
  /^(?:random|randint|randrange|randbelow|randomInt|randomUUID|uniform|choice|choices|sample|shuffle|getRandomValues)$/

/** Función de apoyo: suele dar el valor esperado, así que tiene que ser la misma. */
const esFuncion = (i: Instruccion) => {
  const p = i.nodos.map((n) => (typeof n === "string" ? n : n.abre)).filter((x) => !/^(?:export|async)$/.test(x))
  if (/^(?:function|def|class)$/.test(p[0] ?? "")) return true
  const igual = p.indexOf("=")
  return igual !== -1 && igual <= 2 && p.slice(igual).some((x) => x === "=>" || x === "function" || x === "lambda")
}
/** Todas las instrucciones, también las de dentro. Una función cuenta entera: lo que nace en ella no sale de ahí. */
const todas = (is: readonly Instruccion[]): Instruccion[] =>
  is.flatMap((i) => (esFuncion(i) ? [i] : [i, ...todas(i.cuerpo), ...i.nodos.flatMap(bloquesDe).flatMap(todas)]))
const bloquesDe = (n: Nodo): Instruccion[][] =>
  typeof n === "string" ? [] : [...(n.bloque ? [n.bloque] : []), ...n.nodos.flatMap(bloquesDe)]
/** Nombres que nacen dentro de una función: parámetros y variables propias. */
const locales = (i: Instruccion) => {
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
const aparte = (i: Instruccion) => {
  const p = llano(i)
  if (!esFuncion(i)) return p
  const propios = locales(i)
  return p.map((x, k) => (propios.has(x) && p[k - 1] !== "." ? x + "'" : x))
}

/** Lo que se sabe de los nombres de un programa. */
function lector(hechas: readonly Instruccion[]) {
  const texto = " " + hechas.flatMap((i) => [";", ...aparte(i)]).join(" ") + " ; "
  const sueltas = todas(hechas)
  const funciones = " " + sueltas.filter(esFuncion).flatMap(aparte).join(" ") + " "
  const literalmente = (n: string) => n.replace(/\$/g, "\\$")
  const veces = (patron: string, en = texto) => en.match(new RegExp(patron, "g"))?.length ?? 0
  const usos = (nombre: string, en = texto) => veces(`(?<= )${literalmente(nombre)}(?= )`, en)
  /** Una lista con nombre que solo se recorre, fuera de las funciones de apoyo. */
  const recorrida = (nombre: string) => {
    const n = literalmente(nombre)
    return (
      usos(nombre) === veces(`(?<= )${n} = [[(]`) + veces(`(?<= for .{0,200} (?:of|in) )${n}(?= [):])`) &&
      usos(nombre, funciones) === 0
    )
  }
  /** Solo lleva la cuenta para mostrarla. */
  const contador = (nombre: string) => {
    const n = literalmente(nombre)
    return (
      usos(nombre) === veces(`(?<= )${n} (?:= 0 |\\+\\+|\\+= \\d+ ;)`) + veces(`(?<= )\\+\\+ ${n}(?= )`) &&
      usos(nombre, funciones) === 0
    )
  }
  /** Una variable que se va modificando hace que cada caso dependa de los anteriores. */
  const conEstado = sueltas.some((i) => {
    const p = llano(i)
    const propios = esFuncion(i) ? locales(i) : new Set<string>()
    const reparto = /^(?:const|let|var)$/.test(p[0] ?? "")
    return p.some((x, k) => {
      // Lo que se llama o se cambia por un nombre calculado, o dentro de un texto, no se puede seguir.
      if (alteraEnTexto(x) || (x === "]" && p[k + 1] === "(")) return true
      if (ASIGNA.test(x) && p[k - 2] === ".") return !propios.has(p[k - 3] ?? "")
      if (ASIGNA.test(x) && p[k - 1] === "]" && !reparto) return !propios.has(p[p.lastIndexOf("[", k) - 1] ?? "")
      if (MUTA.test(x) && p[k - 1] === "." && p[k + 1] === "(") return !propios.has(p[k - 2] ?? "")
      if (!NOMBRE.test(x)) return false
      const cambia = /^(?:[-+*/%]=|\+\+|--)$/.test(p[k + 1] ?? "") || /^(?:\+\+|--)$/.test(p[k - 1] ?? "")
      const reasigna =
        p[k + 1] === "=" &&
        usos(
          x,
          " " +
            p
              .slice(k + 2)
              .join(" ")
              .split(" ; ")[0] +
            " ",
        ) > 0
      if (!cambia && !reasigna) return false
      // Lo que nace dentro de la función, o en la cabecera del bucle, no sale de ahí.
      return !propios.has(x) && !contador(x) && !enCabecera(x)
    })
  })
  function enCabecera(x: string) {
    const n = literalmente(x)
    const giros = veces(`(?<= )for \\( (?:let|var) ${n} = `)
    return giros > 0 && veces(`(?<= )${n} (?:[-+*/%]=|\\+\\+|--)`) + veces(`(?<= )(?:\\+\\+|--) ${n}(?= )`) === giros
  }
  /** Los números que toma una variable de bucle, tal como están escritos. */
  const valores = (nombre: string) => {
    const n = literalmente(nombre)
    if (veces(`(?<= )${n} (?:=|[-+*/%]=|\\+\\+|--) `)) return
    const listas = [
      ...texto.matchAll(
        new RegExp(` for (?:\\( (?:const|let|var) )?${n} (?:of|in) ((?:[[(] [^[\\](){}]* [\\])])|[\\w$]+) [):]`, "g"),
      ),
    ]
    if (listas.length !== 1 || usos(nombre, funciones)) return
    const dado = listas[0]![1]!
    const escrita =
      NOMBRE.test(dado) && recorrida(dado) ? new RegExp(` ${literalmente(dado)} = ([^;]*) ;`).exec(texto)?.[1] : dado
    const dentro = /^[[(] ([^[\](){}]*) [\])]$/.exec(escrita?.trim() ?? "")?.[1]
    const numeros = dentro?.split(" , ").map((x) => x.replace(/^- /, "-"))
    return numeros?.length && numeros.every((x) => NUMERO.test(x.replace(/^-/, ""))) ? numeros : undefined
  }
  const azar = texto.split(" ").some((x) => AZAR.test(x))
  return { texto, recorrida, contador, conEstado, valores, azar }
}

/** Un valor esperado nuevo solo puede calcular: si llama a otra cosa, podría ser el propio código que se comprueba. */
const CALCULA = /^(?:Math|Number|BigInt|int|float|round|abs|floor|ceil|trunc|Fraction|Decimal|min|max)$/

/** `nuevo` hace todo lo que hacía `viejo`, y quizá más. */
export function contiene(nuevo: Texto, viejo: Texto): boolean {
  if (nuevo.python !== viejo.python || Math.max(nuevo.codigo.length, viejo.codigo.length) > MAX_CODIGO) return false
  const [ahora, previo] = [leer(nuevo), leer(viejo)]
  if (!ahora || !previo?.hechas.length || !previo.carga.isSubsetOf(ahora.carga)) return false
  const l = lector(previo.hechas)
  // Lo que falló al azar puede no volver a salir.
  if (l.azar) return false
  const conocidos = new Set(l.texto.split(" ").filter((p) => NOMBRE.test(p)))

  /** La condición se cumple en todos los casos que ya se comprobaban: para ellos el valor esperado sigue siendo el mismo. */
  const siempre = (condicion: readonly Nodo[]) => {
    const c = junto(condicion)
    // En Python 1.0 no es un `int`: cuenta cómo está escrito.
    const tipo = /^isinstance \( ([\w$]+) , int \)$/.exec(c)
    if (tipo) return l.valores(tipo[1]!)?.every((x) => /^-?[\d_]+$/.test(x)) === true
    const entero = /^Number \. isInteger \( ([\w$]+) \)$|^([\w$]+) % 1 ={2,3} 0$/.exec(c)
    if (entero) return l.valores(entero[1] ?? entero[2]!)?.every((x) => Number.isInteger(valor(x))) === true
    const compara = /^([\w$]+) (<=?|>=?) (-? ?\d[\d.]*)$/.exec(c)
    if (!compara) return false
    const tope = Number(compara[3]!.replace(" ", ""))
    const cumple = {
      "<": (n: number) => n < tope,
      "<=": (n: number) => n <= tope,
      ">": (n: number) => n > tope,
      ">=": (n: number) => n >= tope,
    }[compara[2]!]!
    return l.valores(compara[1]!)?.every((x) => cumple(valor(x))) === true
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
    const nombre = /^(?:const|let|var|def|function)$/.test(p[0]!) ? p[1]! : p[0]!
    const define = esFuncion(i) && NOMBRE.test(nombre) && !conocidos.has(nombre)
    if (p.some((x) => alteraEnTexto(x) || (DESVIA.test(x) && !(define && DENTRO.test(x))))) return false
    const reparto = p[1] === "[" || p[1] === "{" ? p.findIndex((x, k) => k > 1 && x === CIERRA[p[1] as "["]) : -1
    return p.every((x, k) => {
      if ((MUTA.test(x) && p[k - 1] === "." && p[k + 1] === "(") || (x === "]" && p[k + 1] === "(")) return false
      if (/^[\])}]$/.test(x) && ASIGNA.test(p[k + 1] ?? "")) return k === reparto && /^(?:const|let)$/.test(p[0]!)
      if (/^(?:\+\+|--)$/.test(x) && p[k + 1] !== undefined && p[k + 2] === ".") return false
      if (!NOMBRE.test(x)) return true
      const nombrado = conocidos.has(x) && p[k - 1] !== "."
      // Un bucle sin declarar su variable, o cualquiera en Python, cambia la que ya existía.
      if (nombrado && /^(?:of|in)$/.test(p[k + 1] ?? "") && !/^(?:const|let)$/.test(p[k - 1] ?? ""))
        return nuevo.python && !new RegExp(` ${x.replace(/\$/g, "\\$")} = `).test(l.texto)
      if (ASIGNA.test(p[k + 1] ?? ""))
        // En Python también se escribe así un argumento con nombre: queda en duda y no cuenta.
        return p[k - 1] !== "." && (!nombrado || l.contador(x) || (/^(?:const|let)$/.test(p[k - 1] ?? "") && k > 1))
      if (/^(?:\+\+|--)$/.test(p[k - 1] ?? "") && nombrado) return l.contador(x)
      return !(nombrado && /^(?:function|def|class)$/.test(p[k - 1] ?? ""))
    })
  }

  const igual = (n: readonly Nodo[], v: readonly Nodo[]) => junto(n) === junto(v)
  /** Más valores en lo que se recorre. Si cada caso depende de los anteriores, tiene que ser lo mismo. */
  const amplia = (n: Nodo | undefined, v: Nodo | undefined) => {
    if (l.conEstado || !esGrupo(n) || !esGrupo(v) || n.abre !== v.abre || !literal(n.nodos) || !literal(v.nodos))
      return false
    const tiene = new Set(trozos(n.nodos).map(junto))
    return trozos(v.nodos).every((t) => tiene.has(junto(t)))
  }
  const sube = (n: Nodo | undefined, v: Nodo | undefined) =>
    typeof n === "string" && typeof v === "string" && NUMERO.test(n) && NUMERO.test(v) && valor(n) >= valor(v)
  const iterable = (n: readonly Nodo[], v: readonly Nodo[]) => {
    if (igual(n, v)) return true
    if (l.conEstado) return false
    if (n.length === 1 && v.length === 1) return amplia(n[0], v[0])
    const [a, b] = [n[1], v[1]]
    if (n[0] !== "range" || v[0] !== "range" || n.length !== 2 || v.length !== 2 || !esGrupo(a) || !esGrupo(b))
      return false
    const [x, y] = [trozos(a.nodos), trozos(b.nodos)]
    const tope = x.length === 1 ? 0 : 1
    return (
      x.length === y.length &&
      x.every((t, k) => (k === tope && t.length === 1 ? sube(t[0], y[k]![0]) : igual(t, y[k]!)))
    )
  }
  const cabecera = (n: Grupo, v: Grupo) => {
    const de = v.nodos.indexOf("of")
    if (de !== -1)
      return (
        n.nodos.indexOf("of") === de &&
        igual(n.nodos.slice(0, de), v.nodos.slice(0, de)) &&
        iterable(n.nodos.slice(de + 1), v.nodos.slice(de + 1))
      )
    const tope = v.nodos.findIndex(
      (x, k) => /^<=?$/.test(String(v.nodos[k - 1])) && v.nodos[k + 1] === ";" && typeof x === "string",
    )
    if (tope === -1 || l.conEstado || n.nodos.length !== v.nodos.length) return igual(n.nodos, v.nodos)
    return v.nodos.every((x, k) => (k === tope ? sube(n.nodos[k], x) || n.nodos[k] === x : igual([n.nodos[k]!], [x])))
  }

  const nodos = (n: readonly Nodo[], v: readonly Nodo[]): boolean => {
    if (v[0] === "for" && n[0] === "for") {
      if (nuevo.python) {
        const [a, b] = [n, v].map((x) => ({ en: x.indexOf("in"), fin: x.indexOf(":") }))
        return (
          b!.en !== -1 &&
          igual(n.slice(0, a!.en), v.slice(0, b!.en)) &&
          iterable(n.slice(a!.en + 1, a!.fin), v.slice(b!.en + 1, b!.fin)) &&
          nodos(n.slice(a!.fin + 1), v.slice(b!.fin + 1))
        )
      }
      const [a, b] = [n[1], v[1]]
      if (esGrupo(a, "(") && esGrupo(b, "(")) return cabecera(a, b) && nodos(n.slice(2), v.slice(2))
    }
    // El mensaje de una comparación no cambia lo que compara, si solo es un mensaje.
    if (v[0] === "assert" && n[0] === "assert") {
      const [a, b] = [n.at(-1), v.at(-1)]
      if (!nuevo.python && esGrupo(a, "(") && esGrupo(b, "(") && igual(n.slice(0, -1), v.slice(0, -1))) {
        const cuantos = v.length > 2 ? 2 : 1
        const [x, y] = [trozos(a.nodos), trozos(b.nodos)]
        if (x.length >= cuantos && y.length >= cuantos)
          return (
            igual(
              x.slice(0, cuantos).flatMap((t) => [...t, ","]),
              y.slice(0, cuantos).flatMap((t) => [...t, ","]),
            ) && x.slice(cuantos).every(soloMuestra)
          )
      }
      if (nuevo.python) {
        const [x, y] = [trozos(n.slice(1)), trozos(v.slice(1))]
        return igual(x[0] ?? [], y[0] ?? []) && x.slice(1).every(soloMuestra)
      }
    }
    const asigna = v.indexOf("=")
    if (asigna !== -1 && n.indexOf("=") === asigna && igual(n.slice(0, asigna), v.slice(0, asigna))) {
      const [a, b] = [n.slice(asigna + 1), v.slice(asigna + 1)]
      const nombre = v[asigna - 1]
      return (
        igual(a, b) ||
        reparte(a, b) ||
        (a.length === 1 && b.length === 1 && typeof nombre === "string" && l.recorrida(nombre) && amplia(a[0], b[0]))
      )
    }
    if (n.length !== v.length) return false
    // Dentro de `test("…", () => { … })` o de un bucle siguen siendo instrucciones.
    return v.every((x, k) => {
      const y = n[k]!
      if (!esGrupo(x) || !esGrupo(y)) return x === y
      if (x.bloque && y.bloque) return bloque(y.bloque, x.bloque)
      return x.abre === y.abre && nodos(y.nodos, x.nodos)
    })
  }
  // Estructura entera: en Python, sacar una línea del bucle deja el mismo texto seguido.
  const instruccion = (n: Instruccion, v: Instruccion) =>
    JSON.stringify(n) === JSON.stringify(v) || (!esFuncion(v) && nodos(n.nodos, v.nodos) && bloque(n.cuerpo, v.cuerpo))
  const bloque = (n: readonly Instruccion[], v: readonly Instruccion[], raiz = false): boolean => {
    let k = 0
    for (const i of n) {
      if (k < v.length && instruccion(i, v[k]!)) k++
      else if (!añade(i) || (l.conEstado && !(raiz && k === v.length))) return false
    }
    return k === v.length
  }
  return bloque(ahora.hechas, previo.hechas, true)
}

const MAX_VALORES = 5000
interface Prueba {
  funcion: string
  /** Valores de cada argumento, y la variable que los mueve. */
  argumentos: { valores: ReadonlySet<number>; de?: string }[]
}
export interface Funcion {
  /** Cómo se llama en el programa y en su archivo. */
  local: string
  propio: string
}
const IGUALA = /^(?:equal|strictEqual|deepEqual|deepStrictEqual)$/

/** Con qué números compara un programa cada función. Sin definir si algo puede saltarse casos o no se sabe qué recibe. */
function pruebas(programa: Texto, funciones: readonly Funcion[], exige: boolean): Prueba[] | undefined {
  if (programa.codigo.length > MAX_CODIGO) return
  const leido = leer(programa)
  if (!leido?.hechas.length) return
  const l = lector(leido.hechas)
  if (l.azar || l.conEstado) return
  const propio = new Map(funciones.map((f) => [f.local, f.propio]))
  const llama = (p: readonly string[]) => p.some((x, k) => propio.has(x) && p[k + 1] === "(")
  type Entorno = ReadonlyMap<string, { valores: ReadonlySet<number>; de?: string }>
  let duda = false
  const halladas: Prueba[] = []

  const numeros = (n: readonly Nodo[], entorno: Entorno) => {
    const [a, b] = n
    if (n.length === 1 && typeof a === "string")
      return NUMERO.test(a) ? { valores: new Set([valor(a)]) } : entorno.get(a)
    if (n.length === 2 && a === "-" && typeof b === "string" && NUMERO.test(b)) return { valores: new Set([-valor(b)]) }
  }
  const uno = (n: readonly Nodo[], entorno: Entorno) => {
    const v = numeros(n, entorno)
    return v?.valores.size === 1 && !v.de ? [...v.valores][0]! : undefined
  }
  /** Lo que recorre un bucle numérico. Fuera de los enteros exactos la suma puede no avanzar: mejor no saberlo que no acabar nunca. */
  const giros = (desde: number, tope: number, incluido: boolean, paso: number) => {
    const seguro = [desde, tope, paso].every((x) => Math.abs(x) <= Number.MAX_SAFE_INTEGER)
    const vueltas = Math.floor((tope - desde) / paso) + 1
    if (!seguro || !(paso > 0) || !(vueltas <= MAX_VALORES)) return
    const valores = new Set<number>()
    let x = desde
    for (let k = 0; k <= vueltas && (incluido ? x <= tope : x < tope); k++) {
      valores.add(x)
      if (!(x + paso > x)) return
      x += paso
    }
    return valores
  }
  const lista = (n: readonly Nodo[], entorno: Entorno): ReadonlySet<number> | undefined => {
    const [a, b] = n
    if (n.length === 1 && typeof a === "string") {
      const escritos = l.recorrida(a)
        ? new RegExp(` ${a.replace(/\$/g, "\\$")} = [[(] ([^[\\](){}]*) [\\])] ;`).exec(l.texto)?.[1]
        : undefined
      const v = escritos?.split(" , ").map((x) => x.replace(/^- /, "-"))
      return v?.every((x) => NUMERO.test(x.replace(/^-/, ""))) ? new Set(v.map(valor)) : undefined
    }
    if (n.length === 1 && esGrupo(a) && a.abre !== "{") {
      const v = trozos(a.nodos).map((t) => uno(t, entorno))
      return v.length && v.every((x) => x !== undefined) ? new Set(v) : undefined
    }
    if (n.length === 2 && a === "range" && esGrupo(b)) {
      const v = trozos(b.nodos).map((t) => uno(t, entorno))
      if (!v.length || v.some((x) => x === undefined)) return
      return v.length === 1 ? giros(0, v[0]!, false, 1) : giros(v[0]!, v[1]!, false, v[2] ?? 1)
    }
  }
  /** La variable de un bucle y sus valores. */
  const bucle = (i: Instruccion, entorno: Entorno) => {
    if (programa.python) {
      const [en, fin] = [i.nodos.indexOf("in"), i.nodos.indexOf(":")]
      const nombre = i.nodos[1]
      const valores = en === 2 && fin > en ? lista(i.nodos.slice(3, fin), entorno) : undefined
      return { nombre, valores, dentro: [...i.cuerpo, { nodos: i.nodos.slice(fin + 1), cuerpo: [] }] }
    }
    const h = i.nodos[1]
    const resto = i.nodos.slice(2)
    const dentro = esGrupo(resto[0], "{") ? (resto[0].bloque ?? []) : [{ nodos: resto, cuerpo: [] }]
    if (!esGrupo(h, "(")) return { nombre: undefined, valores: undefined, dentro }
    const n = h.nodos
    if (n[2] === "of") return { nombre: n[1], valores: lista(n.slice(3), entorno), dentro }
    const nombre = n[1]
    const cortes = n.flatMap((x, k) => (x === ";" ? [k] : []))
    const [c1, c2] = cortes
    if (cortes.length !== 2 || n[2] !== "=" || n[c1! + 1] !== nombre) return { nombre, valores: undefined, dentro }
    const avance = junto(n.slice(c2! + 1))
    const paso =
      avance === `${nombre} ++` || avance === `++ ${nombre}`
        ? 1
        : new RegExp(`^${String(nombre).replace(/\$/g, "\\$")} \\+= (\\S+)$`).exec(avance)?.[1]
    const [desde, tope, cuanto] = [
      uno(n.slice(3, c1), entorno),
      uno(n.slice(c1! + 3, c2), entorno),
      typeof paso === "string" ? uno([paso], entorno) : paso,
    ]
    const signo = String(n[c1! + 2])
    const valores =
      /^<=?$/.test(signo) && desde !== undefined && tope !== undefined && cuanto
        ? giros(desde, tope, signo === "<=", cuanto)
        : undefined
    return { nombre, valores, dentro }
  }
  /** Los dos lados de una comparación exacta. */
  const lados = (n: readonly Nodo[]): (readonly Nodo[])[] | undefined => {
    const ultimo = n.at(-1)
    if (n[0] === "assert" && programa.python) {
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
  const llamada = (n: readonly Nodo[], entorno: Entorno): Prueba | undefined => {
    const [f, dados] = [n.at(-2), n.at(-1)]
    const delante = n.length === 2 || (n.length === 4 && n[1] === ".")
    if (!delante || typeof f !== "string" || !propio.has(f) || !esGrupo(dados, "(")) return
    const argumentos = trozos(dados.nodos).map((t) => numeros(t, entorno))
    return argumentos.every((a) => a !== undefined) ? { funcion: propio.get(f)!, argumentos } : undefined
  }

  const recorre = (is: readonly Instruccion[], entorno: Entorno) => {
    const guardadas = new Map<string, Prueba>()
    const propios = new Map(entorno)
    for (const i of is) {
      const p = llano(i)
      if (!p.length) continue
      if (esFuncion(i)) {
        // Una comparación metida en una función no dice cuándo corre.
        if (llama(p) && !exige) duda = true
        continue
      }
      if (i.nodos[0] === "for") {
        const b = bucle(i, propios)
        const dentro = new Map(propios)
        if (typeof b.nombre === "string") {
          if (b.valores) dentro.set(b.nombre, { valores: b.valores, de: b.nombre })
          else dentro.delete(b.nombre)
        }
        // Un nombre que repite el de otro bucle ya no es aquel.
        recorre(b.dentro, dentro)
        continue
      }
      const prueba = /^(?:test|it|describe)$/.test(p[0]!) && esGrupo(i.nodos.at(-1), "(")
      if (prueba && !p.slice(0, 4).some((x) => DESVIA.test(x))) {
        i.nodos.flatMap(bloquesDe).forEach((b) => recorre(b, propios))
        continue
      }
      if (p.some((x) => DESVIA.test(x))) {
        duda = true
        return
      }
      const par = lados(i.nodos)
      if (par?.length === 2) {
        const [a, b] = par
        const vistas = [a!, b!].map(
          (x) => (x.length === 1 && typeof x[0] === "string" ? guardadas.get(x[0]) : undefined) ?? llamada(x, propios),
        )
        const una = vistas.findIndex((v) => v !== undefined)
        const otra = una === -1 ? undefined : par[1 - una]
        // Comparar la función consigo misma no comprueba nada.
        const propia = otra && (llama(plano(otra)) || plano(otra).some((x) => guardadas.has(x)))
        if (una !== -1 && !propia) halladas.push(vistas[una]!)
        else if (llama(p) || plano([...a!, ...b!]).some((x) => guardadas.has(x))) duda ||= !exige
        continue
      }
      const asigna = i.nodos.indexOf("=")
      const nombre = i.nodos[asigna - 1]
      if (asigna > 0 && typeof nombre === "string") {
        propios.delete(nombre)
        guardadas.delete(nombre)
        const v = llamada(i.nodos.slice(asigna + 1), propios)
        const fijo = uno(i.nodos.slice(asigna + 1), propios)
        if (v) {
          guardadas.set(nombre, v)
          continue
        }
        if (fijo !== undefined) propios.set(nombre, { valores: new Set([fijo]) })
      }
      if (llama(p) && !exige) duda = true
    }
  }
  recorre(leido.hechas, new Map())
  return duda ? undefined : halladas
}

/** Los `nuevos` comparan las funciones con todas las entradas numéricas que probaba `viejo`, aunque estén escritos de otra forma. */
export function incluye(
  nuevos: readonly { programa: Texto; funciones: readonly Funcion[] }[],
  viejo: { programa: Texto; funciones: readonly Funcion[] },
): boolean {
  const antes = pruebas(viejo.programa, viejo.funciones, false)
  if (!antes?.length) return false
  const ahora = nuevos
    .flatMap((n) => pruebas(n.programa, n.funciones, true) ?? [])
    // Dos argumentos con la misma variable no pasan por todas las combinaciones.
    .filter(({ argumentos }) => {
      const mueven = argumentos.flatMap((x) => x.de ?? [])
      return new Set(mueven).size === mueven.length
    })
  return antes.every((a) => {
    const mismas = ahora.filter((n) => n.funcion === a.funcion && n.argumentos.length === a.argumentos.length)
    if (!mismas.length || a.argumentos.some((x) => !x.valores.size)) return false
    if (mismas.some((n) => a.argumentos.every((x, k) => x.valores.isSubsetOf(n.argumentos[k]!.valores)))) return true
    // O se reparten entre varias comparaciones. Se mira una combinación cada vez, nunca todas en memoria.
    const total = a.argumentos.reduce((t, x) => (t > MAX_VALORES ? t : t * x.valores.size), mismas.length)
    if (total > MAX_VALORES) return false
    const cubre = (k: number, quedan: typeof mismas): boolean =>
      quedan.length > 0 &&
      (k === a.argumentos.length ||
        [...a.argumentos[k]!.valores].every((v) =>
          cubre(
            k + 1,
            quedan.filter((n) => n.argumentos[k]!.valores.has(v)),
          ),
        ))
    return cubre(0, mismas)
  })
}

export * as ProgramaAmpliado from "./programa-ampliado"
