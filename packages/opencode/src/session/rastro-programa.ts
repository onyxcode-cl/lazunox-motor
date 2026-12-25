/**
 * Sigue un programa de comprobación instrucción a instrucción, sin ejecutarlo, y apunta qué recibe cada llamada: los valores, qué objetos
 * son el mismo y todo lo que ya les había pasado.
 *
 * La función que se comprueba es opaca: puede cambiar cualquier objeto que reciba, o guardar uno dentro de otro. Por eso cada llamada deja a
 * los objetos que alcanza con una historia común, y dos llamadas solo son la misma si coinciden los argumentos y esa historia entera: orden,
 * repeticiones y alias. Un valor suelto (número, texto) no tiene historia. Lo que no se sabe seguir corta el recorrido, y lo que venga
 * después no se da por visto.
 */

import {
  ASIGNA,
  COMPARA,
  DA_VALOR,
  FIJO,
  FORMA,
  NOMBRE,
  NUMERO,
  TEXTO,
  alteraEnTexto,
  aparte,
  cuerpoDe,
  esFuncion,
  esGrupo,
  junto,
  llano,
  locales,
  plano,
  soloMuestra,
  trozos,
} from "./lectura-programa"
import type { Grupo, Instruccion, Nodo } from "./lectura-programa"

/** Un valor suelto es su texto. */
type Valor = string | Objeto
interface Objeto {
  /** Lo que contiene, o los objetos de los que salió: puede ser uno de ellos. */
  partes: readonly Valor[]
  /** Escrito en el programa: lista, tupla u objeto. Sin definir si solo se sabe cómo se obtuvo. */
  abre?: Grupo["abre"]
  claves?: readonly string[]
  texto: string
  /** Quizá se gasta al recorrerlo, o hace algo más que dar un valor. */
  fragil?: boolean
  /** Cómo estaba al salir de la llamada que lo dio. */
  nace?: string
  funcion?: { i: Instruccion; ambiente: Ambiente }
  historia?: Historia
}
interface Historia {
  estado: number
  miembros: Objeto[]
  veces: number
}
interface Ambiente {
  nombres: Map<string, Valor>
  fuera?: Ambiente
}
export interface Rastro {
  /** Se siguió hasta el final. */
  completo: boolean
  /** Con qué argumentos e historia corre cada llamada, por el grupo de sus argumentos. */
  sitios: Map<Grupo, Set<number>>
  /** Llamadas que reciben, o leen, algo por lo que pasa más de una. */
  comparten: Set<Grupo>
  /** Comparaciones que corren; las que leen algo que ya pasó por una llamada, y las que miran un resultado que otra pudo cambiar. */
  vistas: Set<Instruccion>
  leen: Set<Instruccion>
  tocadas: Set<Instruccion>
  /** Cada llamada y cada comparación, con lo que recibe y dónde está escrita. */
  hechos: Set<string>
}
export interface Opciones {
  python: boolean
  /** Con qué nombre se reconoce una función de fuera. Sin definir si no se sabe que dé siempre lo mismo. */
  nombra: (nombre: string, modulo?: string) => string | undefined
  /** De fuera, pero se sabe que no cambian nada. */
  puras: ReadonlySet<string>
  /** Todas las vueltas. Si no, dos de cada bucle: bastan para saber si algo se comparte. */
  entero: boolean
  /** Números de cada historia, comunes a los programas que se comparan. */
  ids: Map<string, number>
}

const MAX_GASTO = 150_000
/** Delante del número de una historia. */
const ESTADO = "\u0002"
/** Combinan valores. En Python, también con letras. */
const OPERA = /^(?:[-+*/%<>|&^~!]|[=!]==?|[<>]=)$/
const OPERA_PY = /^(?:is|in|not)$/
/** Se evalúan solo a veces, o de una forma que no se sigue. */
const RARO =
  /^(?:=>|[?:,]|&&|\|\||\?\?|=|[-+*/%]=|\+\+|--|if|else|for|or|and|lambda|new|typeof|yield|async|function|class|instanceof|delete|void)$/
const CORTA =
  /^(?:if|else|elif|switch|case|continue|break|return|throw|raise|try|catch|except|finally|while|do|with|del|delete|global|nonlocal|yield|export|async)$/
const PROHIBE = /^(?:delete|del|yield|await|async|global|nonlocal|eval|exec|with|import)$/
const PALABRA =
  /^(?:if|else|elif|for|while|do|return|function|def|lambda|in|of|and|or|not|is|const|let|var|switch|case|typeof|void|assert|pass|break|continue|throw|raise|try|except|catch|finally|instanceof)$/
/** Métodos de los tipos básicos que dan otro valor y dejan el suyo como estaba. Solo valen sobre valores que se vieron crear. */
const LEE_METODO =
  /^(?:map|filter|reduce|reduceRight|slice|concat|includes|indexOf|lastIndexOf|some|every|find|findIndex|findLast|flatMap|flat|at|trim|trimStart|trimEnd|split|toUpperCase|toLowerCase|padStart|padEnd|startsWith|endsWith|replace|replaceAll|repeat|charAt|charCodeAt|codePointAt|substring|toSorted|toReversed|normalize|localeCompare|keys|values|entries|items|fromEntries|isArray|isInteger|isSafeInteger|isFinite|isNaN|from|floor|ceil|round|abs|max|min|trunc|sqrt|pow|sign|has|get|strip|lstrip|rstrip|lower|upper|title|index|count|startswith|endswith|isdigit|zfill|parse|parseInt|parseFloat)$/
/** De ellos, los que siempre dan un texto, un número o un booleano. */
const DA_SUELTO =
  /^(?:includes|indexOf|lastIndexOf|some|every|findIndex|trim|trimStart|trimEnd|toUpperCase|toLowerCase|padStart|padEnd|startsWith|endsWith|replace|replaceAll|repeat|charAt|charCodeAt|codePointAt|substring|normalize|localeCompare|isArray|isInteger|isSafeInteger|isFinite|isNaN|strip|lstrip|rstrip|lower|upper|title|index|count|startswith|endswith|isdigit|zfill|toString|toFixed|toLocaleString|stringify|join|parseInt|parseFloat|isinstance|bool|divmod)$/
const LEE_FUNCION =
  /^(?:sum|sorted|any|all|range|list|tuple|dict|set|frozenset|isinstance|type|divmod|pow|bool|isNaN|isFinite|parseInt|parseFloat|enumerate|zip|reversed|structuredClone)$/
/** Dan algo que se gasta al recorrerlo. */
const SE_GASTA = /^(?:enumerate|zip|reversed|keys|values|entries|items)$/
const GLOBAL = /^(?:Math|JSON|Object|Number|BigInt|Array|String|Boolean)$/
const corriente = (x: string) => FIJO.test(x) || FORMA.test(x) || LEE_FUNCION.test(x)

const hijo = (fuera: Ambiente): Ambiente => ({ nombres: new Map(), fuera })
const duenio = (nombre: string, ambiente?: Ambiente): Ambiente | undefined => {
  for (let a = ambiente; a; a = a.fuera) if (a.nombres.has(nombre)) return a
}
const busca = (nombre: string, ambiente: Ambiente) => duenio(nombre, ambiente)?.nombres.get(nombre)
const esObjeto = (v: Valor | undefined): v is Objeto => typeof v === "object"
/** Los nombres que se usan dentro de un texto con `${…}` o `{…}`. */
const enTexto = (x: string) =>
  TEXTO.test(x) && x.includes("{")
    ? [...x.matchAll(/\{([^}]*)\}?/g)].flatMap((m) => m[1]!.match(/[\p{L}_$][\p{L}\p{N}_$]*(?:\s*\()?/gu) ?? [])
    : []
const nombreDe = (i: Instruccion) =>
  i.nodos.find(
    (x): x is string =>
      typeof x === "string" && NOMBRE.test(x) && !/^(?:export|default|async|const|let|var|function|def|class)$/.test(x),
  )
/** El nombre que empieza en `k` es la clave de un objeto escrito, no una variable. */
const esClave = (p: readonly string[], k: number) => p[k + 1] === ":" && /^[{,]$/.test(p[k - 1] ?? "")

/**
 * Se ve que solo calcula: no cambia lo que recibe ni nada de fuera. `conoce` dice de cada función que llama si también es así. Todo lo que no
 * esté en las listas de lectura cuenta como que cambia algo.
 */
function calcula(
  p: readonly string[],
  python: boolean,
  propios: ReadonlySet<string>,
  conoce: (nombre: string) => boolean,
  propio?: string,
): boolean {
  const suyo = (x: string | undefined, k: number) => x !== undefined && propios.has(x) && p[k - 1] !== "."
  return p.every((x, k) => {
    if (TEXTO.test(x))
      return (
        !alteraEnTexto(x) &&
        enTexto(x).every((n) => {
          const nombre = n.replace(/\s*\($/, "")
          return (
            nombre === n || FORMA.test(nombre) || LEE_METODO.test(nombre) || (!propios.has(nombre) && conoce(nombre))
          )
        })
      )
    if (PROHIBE.test(x)) return false
    if (/^(?:\+\+|--)$/.test(x))
      return (suyo(p[k - 1], k - 1) || suyo(p[k + 1], k + 1)) && !/^[.[]$/.test(p[k + 2] ?? "")
    if (ASIGNA.test(x)) {
      const quien = p[k - 1]
      // Un argumento con nombre, en Python.
      if (python && x === "=" && /^[(,]$/.test(p[k - 2] ?? "")) return true
      if (/^[\]}]$/.test(quien ?? "")) {
        const abre = p.lastIndexOf(quien === "]" ? "[" : "{", k)
        return (
          x === "=" &&
          !p.slice(abre + 1, k - 1).some((y) => /^[[{]$/.test(y)) &&
          /^(?:const|let|var)$/.test(p[abre - 1] ?? "")
        )
      }
      if (!suyo(quien, k - 1)) return false
      // En Python `x += …` cambia la propia lista, salvo que `x` empiece siendo un número o un texto.
      return (
        !python ||
        x === "=" ||
        p.some((y, j) => y === quien && p[j + 1] === "=" && (NUMERO.test(p[j + 2] ?? "") || TEXTO.test(p[j + 2] ?? "")))
      )
    }
    if (p[k + 1] !== "(") return true
    if (x === "]" || x === ")") return false
    if (!NOMBRE.test(x)) return true
    if (p[k - 1] === ".") return LEE_METODO.test(x) || FORMA.test(x)
    if (p[k - 1] === "new") return /^(?:Set|Map|Array|\w*Error)$/.test(x)
    if (PALABRA.test(x) || /^(?:function|def)$/.test(p[k - 1] ?? "") || /^\w+(?:Error|Exception)$/.test(x)) return true
    return x === propio || (!propios.has(x) && (corriente(x) || conoce(x)))
  })
}

export function rastro(hechas: readonly Instruccion[], { python, nombra, puras, entero, ids }: Opciones): Rastro {
  let cortado = false
  let gasto = 0
  let espera = 0
  /** Ya corrió alguna prueba con nombre. No se sabe si va antes o después de lo que sigue fuera. */
  let dentroDePrueba = false
  let huboPrueba = false
  let frase = ""
  const r: Rastro = {
    completo: false,
    sitios: new Map(),
    comparten: new Set(),
    vistas: new Set(),
    leen: new Set(),
    tocadas: new Set(),
    hechos: new Set(),
  }
  const eventos: { grupo: Grupo; clave: string; marca: boolean; objeto?: Objeto }[] = []
  const lecturas = new Map<Instruccion, boolean>()

  const corta = () => {
    cortado = true
    return ""
  }
  const numero = (t: string) => {
    const ya = ids.get(t)
    if (ya !== undefined) return ya
    ids.set(t, ids.size)
    return ids.size - 1
  }
  /** Un valor que se va calculando con otros crece deprisa. */
  const breve = (t: string) => (t.length > 160 ? `${t.includes(ESTADO) ? ESTADO : ""}#${numero(t)}` : t)

  /** Escribe unos valores, con el mismo número para el mismo objeto. De uno que ya pasó por una llamada solo cuenta su historia. */
  const pinta = (valores: readonly Valor[]) => {
    const vistos = new Map<Objeto, number>()
    const historias: Historia[] = []
    const escribe = (v: Valor): string => {
      if (cortado || ++gasto > MAX_GASTO) return corta()
      if (typeof v === "string") return v
      const ya = vistos.get(v)
      if (ya !== undefined) return `@${ya}`
      vistos.set(v, vistos.size)
      if (v.historia) {
        const cual = historias.indexOf(v.historia)
        const orden = cual === -1 ? historias.push(v.historia) - 1 : cual
        return `${ESTADO}${orden}${cual === -1 ? `=${v.historia.estado}` : ""}.${v.historia.miembros.indexOf(v)}`
      }
      const partes = (v.funcion ? cierre(v.funcion).valores : v.partes).map(escribe)
      if (!v.abre) return `<${v.texto}|${partes.join(",")}>`
      return `${v.abre}${v.claves ? partes.map((x, k) => `${v.claves![k]}:${x}`).join(",") : partes.join(",")}`.concat(
        v.abre === "(" ? ")" : v.abre === "[" ? "]" : "}",
      )
    }
    const texto = valores.map(escribe).join(",")
    return { texto, objetos: [...vistos.keys()], historias }
  }
  const hay = (valores: readonly Valor[]) => valores.some(esObjeto)
  const cualquiera = (valores: readonly Valor[], como: string, fragil = false): Objeto => ({
    partes: valores.filter(esObjeto),
    texto: breve(`${como} ${pinta(valores).texto}`),
    fragil: fragil || valores.some((v) => esObjeto(v) && v.fragil),
  })
  /** Algo que se lee de un valor. De un objeto puede salir otro que está dentro. */
  const derivado = (v: Valor, como: string): Valor =>
    typeof v === "string" ? breve(`(${v} ${como})`) : cualquiera([v], como)
  const lista = (partes: readonly Valor[], abre: Grupo["abre"] = "["): Objeto => ({ partes, abre, texto: "" })
  /** Se sabe qué tiene, y nadie ha podido cambiarlo. */
  const entera = (v: Valor | undefined): v is Objeto => esObjeto(v) && v.abre !== undefined && !v.historia

  /** Una función de fuera, o que cambia algo, recibe esto. */
  const evento = (nombre: string | undefined, args: readonly Valor[], grupo: Grupo, pura = false): Valor => {
    const { texto, objetos, historias } = pinta(args)
    if (cortado) return ""
    if (objetos.length && huboPrueba && !dentroDePrueba) {
      // Pudo correr antes que esas pruebas: tampoco vale lo que se vio en ellas.
      r.sitios.clear()
      r.hechos.clear()
      eventos.length = 0
      return corta()
    }
    if (objetos.length && nombre === undefined) return corta()
    const id = numero(`${espera ? "await " : ""}${nombre ?? "?"}(${texto})`)
    r.sitios.set(grupo, (r.sitios.get(grupo) ?? new Set()).add(id))
    eventos.push({ grupo, clave: `${frase}|${id}`, marca: texto.includes(ESTADO), objeto: objetos[0] })
    if (objetos.length && !pura) {
      const nueva: Historia = {
        estado: id,
        miembros: [...historias.flatMap((h) => h.miembros), ...objetos.filter((o) => !o.historia)],
        veces: historias.reduce((n, h) => n + h.veces, 1),
      }
      for (const o of nueva.miembros) o.historia = nueva
    }
    const partes = objetos.filter((o) => args.includes(o))
    return { partes, texto: `=${id}`, fragil: true, nace: pinta(partes).texto }
  }

  /** Lo que una función escrita en el programa toma de fuera, también a través de otras. */
  const cierre = (f: NonNullable<Objeto["funcion"]>) => {
    const textos: string[] = []
    const valores = new Set<Valor>()
    const vistas = new Set<Instruccion>()
    const mira = ({ i, ambiente }: NonNullable<Objeto["funcion"]>): boolean => {
      if (vistas.has(i)) return true
      vistas.add(i)
      const p = aparte(i)
      gasto += p.length
      textos.push(p.join(" "))
      const propio = nombreDe(i)
      return [
        ...new Set(p.flatMap((x, k) => (TEXTO.test(x) ? enTexto(x) : p[k - 1] === "." || esClave(p, k) ? [] : [x]))),
      ]
        .map((x) => x.replace(/\s*\($/, ""))
        .filter((x) => NOMBRE.test(x) && x !== propio && !PALABRA.test(x))
        .reduce((bien, x) => {
          const v = busca(x, ambiente)
          if (esObjeto(v) && v.funcion) return mira(v.funcion) && bien
          if (v !== undefined) valores.add(v)
          return bien && (v !== undefined || corriente(x) || GLOBAL.test(x) || nombra(x) !== undefined)
        }, true)
    }
    const conocida = mira(f)
    return { nombre: `λ${numero(textos.join(" ; "))}`, valores: [...valores], conocida }
  }
  const soloLee = (f: NonNullable<Objeto["funcion"]>): boolean => {
    const ya = lecturas.get(f.i)
    if (ya !== undefined) return ya
    // Mientras se mira, una que se llama a sí misma no añade nada.
    lecturas.set(f.i, true)
    const p = llano(f.i)
    gasto += p.length
    const bien =
      p[0] !== "class" &&
      calcula(p, python, new Set([...locales(f.i), nombreDe(f.i)!]), conoce(f.ambiente), nombreDe(f.i))
    lecturas.set(f.i, bien)
    return bien
  }
  const conoce = (ambiente: Ambiente) => (nombre: string) => {
    const v = busca(nombre, ambiente)
    if (v === undefined) return corriente(nombre) || puras.has(nombra(nombre) ?? "")
    return esObjeto(v) && v.funcion !== undefined && soloLee(v.funcion)
  }
  /** Una función que se pasa para que otra la llame. */
  const inocua = (v: Valor) =>
    typeof v === "string"
      ? !v.startsWith("?") || corriente(v.slice(1)) || puras.has(nombra(v.slice(1)) ?? "")
      : !v.funcion || soloLee(v.funcion)

  /** Una expresión que no se sabe evaluar, pero que se ve que solo calcula. */
  const opaca = (n: readonly Nodo[], ambiente: Ambiente): Valor => {
    const p = plano(n)
    gasto += p.length
    if (!calcula(p, python, new Set(), conoce(ambiente))) return corta()
    const nombres = p.flatMap((x, k) => (TEXTO.test(x) ? enTexto(x) : NOMBRE.test(x) && p[k - 1] !== "." ? [x] : []))
    const valores = [...new Set(nombres)].flatMap((x) => busca(x.replace(/\s*\($/, ""), ambiente) ?? [])
    const recorre = p.some((x) => x === "(" || /^(?:for|of|in)$/.test(x)) || p.join("").includes("...")
    if (recorre && valores.some((v) => esObjeto(v) && v.fragil)) return corta()
    return cualquiera(valores, p.join(" "))
  }

  const argumentos = (g: Grupo, ambiente: Ambiente): Valor[] =>
    trozos(g.nodos).flatMap((t) => {
      if (python && t[1] === "=" && typeof t[0] === "string") return [`${t[0]}=`, evalua(t.slice(2), ambiente)]
      return elemento(t, ambiente)
    })
  /** Un elemento, o los de otra lista que se abre aquí. */
  const elemento = (t: readonly Nodo[], ambiente: Ambiente): Valor[] => {
    const abierto = python ? t.findIndex((x) => x !== "*") : t[0] === "." && t[1] === "." && t[2] === "." ? 3 : 0
    if (!abierto) return [evalua(t, ambiente)]
    const v = evalua(t.slice(abierto), ambiente)
    if (entera(v) && !v.claves) return [...v.partes]
    return esObjeto(v) && v.fragil ? [corta()] : [derivado(v, "...")]
  }
  const escrita = (g: Grupo, ambiente: Ambiente): Valor => {
    if (g.nodos.includes("for")) return opaca([g], ambiente)
    const partes = g.nodos.reduce<Nodo[][]>(
      (t, x) => {
        if (x === ",") t.push([])
        else t.at(-1)!.push(x)
        return t
      },
      [[]],
    )
    if (!partes.at(-1)!.length) partes.pop()
    return lista(
      partes.flatMap((t) => (t.length ? elemento(t, ambiente) : ["hueco"])),
      g.abre,
    )
  }
  const conClaves = (g: Grupo, ambiente: Ambiente): Valor => {
    const nodos = g.bloque ? (g.bloque[0]?.nodos ?? []) : g.nodos
    const campos = trozos(nodos).map((t) => {
      const corte = t.indexOf(":")
      if (corte === -1)
        return !python && t.length === 1 && typeof t[0] === "string" ? { clave: t, valor: t } : undefined
      return { clave: t.slice(0, corte), valor: t.slice(corte + 1) }
    })
    if ((g.bloque?.length ?? 0) > 1 || nodos.includes("for") || campos.some((c) => !c)) return opaca([g], ambiente)
    const pares = campos.map((c) => {
      const [k] = c!.clave
      const clave = python ? evalua(c!.clave, ambiente) : typeof k === "string" && c!.clave.length === 1 ? k : undefined
      return {
        clave: typeof clave === "string" ? clave.replace(/^["'](.*)["']$/, python ? '"$1"' : "$1") : undefined,
        valor: evalua(c!.valor, ambiente),
      }
    })
    if (pares.some((p) => p.clave === undefined))
      return cualquiera(
        pares.map((p) => p.valor),
        junto([g]),
      )
    return { partes: pares.map((p) => p.valor), abre: "{", claves: pares.map((p) => p.clave!), texto: "" }
  }

  /** Lo que da una función que solo calcula. */
  const calculado = (nombre: string, valores: readonly Valor[], grupo: Grupo): Valor => {
    const suelto = nombre.replace(/^.*\./, "")
    const vale = (DA_VALOR.test(nombre.split(".")[0]!) && nombre !== "JSON.parse") || DA_SUELTO.test(suelto)
    const gasta = !vale || /^(?:join|some|every|includes|index|count)$/.test(suelto)
    if ((gasta && valores.some((v) => esObjeto(v) && v.fragil)) || !valores.every(inocua)) {
      const ajena = valores.some(
        (v) => typeof v === "string" && v.startsWith("?") && nombra(v.slice(1)) === undefined && !inocua(v),
      )
      return evento(ajena ? undefined : nombre, valores, grupo)
    }
    const [v] = valores
    if (nombre === "len" && valores.length === 1 && entera(v)) return String(v.partes.length)
    // Otra lista con lo mismo dentro.
    if (/^(?:list|\.slice)$/.test(nombre) && valores.length === 1 && entera(v) && !v.claves) return lista(v.partes)
    if (vale || (/^(?:min|max|sum|pow)$/.test(suelto) && !hay(valores)))
      return breve(`${nombre}(${pinta(valores).texto})`)
    return cualquiera(valores, nombre, SE_GASTA.test(suelto))
  }
  const llama = (nombre: string, grupo: Grupo, ambiente: Ambiente): Valor => {
    const dado = busca(nombre, ambiente)
    const args = argumentos(grupo, ambiente)
    if (cortado) return ""
    if (typeof dado === "string" && dado.startsWith("?")) return ajena(dado.slice(1), args, grupo)
    if (dado === undefined) return ajena(nombre, args, grupo)
    if (typeof dado === "string" || !dado.funcion) return evento(nombra("()"), [dado, ...args], grupo)
    const c = cierre(dado.funcion)
    const todo = [...args, "|", ...c.valores]
    if (soloLee(dado.funcion) && todo.every((v) => typeof v === "string" || !v.fragil) && args.every(inocua))
      return cualquiera(todo, c.nombre)
    return evento(c.conocida ? c.nombre : undefined, todo, grupo)
  }
  const ajena = (nombre: string, args: readonly Valor[], grupo: Grupo): Valor => {
    const suya = nombra(nombre)
    if (suya !== undefined && puras.has(suya)) return evento(suya, args, grupo, true)
    if (corriente(nombre)) return calculado(nombre, args, grupo)
    return evento(suya ?? (hay(args) ? undefined : `?${nombre}`), args, grupo)
  }
  const metodo = (v: Valor, campo: string, grupo: Grupo, ambiente: Ambiente): Valor => {
    const args = argumentos(grupo, ambiente)
    if (cortado) return ""
    const lee = LEE_METODO.test(campo) || FORMA.test(campo)
    if (typeof v !== "string" || !v.startsWith("?"))
      return lee ? calculado(`.${campo}`, [v, ...args], grupo) : evento(`.${campo}`, [v, ...args], grupo)
    const raiz = v.slice(1)
    if (GLOBAL.test(raiz) && lee) return calculado(`${raiz}.${campo}`, args, grupo)
    if (raiz === "console") return "undefined"
    const suya = nombra(campo, raiz)
    return evento(
      suya ?? (hay(args) ? undefined : `?${raiz}.${campo}`),
      args,
      grupo,
      suya !== undefined && puras.has(suya),
    )
  }
  const lee = (v: Valor, campo: string): Valor => {
    if (entera(v)) {
      if (campo === "length" && v.abre === "[" && !python) return String(v.partes.length)
      const dentro = v.partes[v.claves?.indexOf(campo) ?? -1]
      if (dentro !== undefined && (entero || typeof dentro === "string")) return dentro
    }
    return derivado(v, `.${campo}`)
  }
  const elige = (v: Valor, cual: Valor): Valor => {
    if (entera(v) && typeof cual === "string") {
      const dentro = v.claves
        ? v.partes[v.claves.indexOf(cual)]
        : /^\d+$/.test(cual)
          ? v.partes[Number(cual)]
          : undefined
      // Con dos vueltas no se sabe cuál toca en las demás.
      if (dentro !== undefined && (entero || v.partes.every((x) => typeof x === "string"))) return dentro
    }
    if (typeof v === "string" && typeof cual === "string") return breve(`(${v} [${cual}])`)
    return cualquiera([v, cual], "[]")
  }

  const escritaComo = (x: string) => {
    if (/^'[^'"\\]*'$/.test(x)) return `"${x.slice(1, -1)}"`
    return !python && NUMERO.test(x) && !x.endsWith("n") ? String(Number(x.replaceAll("_", ""))) : x
  }
  const evalua = (n: readonly Nodo[], ambiente: Ambiente): Valor => {
    if (cortado || (gasto += n.length) > MAX_GASTO) return corta()
    if (n[0] === "await") {
      espera++
      const v = evalua(n.slice(1), ambiente)
      espera--
      return v
    }
    if (n[0] === "new" && typeof n[1] === "string" && esGrupo(n[2], "(") && n.length === 3) {
      const args = argumentos(n[2], ambiente)
      const dada = busca(n[1], ambiente)
      const suya = esObjeto(dada) && dada.funcion ? cierre(dada.funcion) : undefined
      const conocida = suya ? suya.conocida : /^(?:Map|Set|Array)$/.test(n[1]) || nombra(n[1]) !== undefined
      return evento(conocida ? `new ${suya?.nombre ?? n[1]}` : undefined, [...args, ...(suya?.valores ?? [])], n[2])
    }
    if (!n.length) return "undefined"
    // Una expresión regular no se parte: cada carácter cuenta.
    const regular =
      !python &&
      n.some((x, k) => x === "/" && (k === 0 || (typeof n[k - 1] === "string" && OPERA.test(String(n[k - 1])))))
    if (regular || n.some((x) => typeof x === "string" && RARO.test(x))) return opaca(n, ambiente)
    const opera = (x: Nodo) => typeof x === "string" && (OPERA.test(x) || (python && OPERA_PY.test(x)))
    if (n.some(opera)) {
      if (n.length === 2 && n[0] === "-" && typeof n[1] === "string" && NUMERO.test(n[1]))
        return `-${escritaComo(n[1])}`
      const lados = n.reduce<Nodo[][]>(
        (t, x) => {
          if (opera(x)) t.push([])
          else t.at(-1)!.push(x)
          return t
        },
        [[]],
      )
      const valores = lados.flatMap((t) => (t.length ? [evalua(t, ambiente)] : []))
      const como = n.map((x, k) => (opera(x) ? x : k && !opera(n[k - 1]!) ? "" : "_")).join("")
      const compara = n.some((x) => typeof x === "string" && /^(?:[=!]==?|[<>]=?|is|in|not)$/.test(x))
      if (python && !compara && hay(valores)) return cualquiera(valores, como)
      return breve(`(${como} ${pinta(valores).texto})`)
    }
    const seguida = n.every((x, k) => {
      if (typeof x !== "string") return k === 0 || x.abre !== "{"
      if (x === ".") return k > 0 && NOMBRE.test(String(n[k + 1]))
      return k === 0 || n[k - 1] === "."
    })
    if (!seguida) return opaca(n, ambiente)
    const [primero, segundo] = n
    const directa = typeof primero === "string" && NOMBRE.test(primero) && esGrupo(segundo, "(")
    return n.slice(directa ? 2 : 1).reduce<Valor>(
      (v, x, j, resto) => {
        if (cortado) return ""
        const [antes, despues] = [resto[j - 1], resto[j + 1]]
        if (x === ".") return v
        if (typeof x === "string") return esGrupo(despues, "(") ? metodo(v, x, despues, ambiente) : lee(v, x)
        if (x.abre === "[") return elige(v, evalua(x.nodos, ambiente))
        // Los argumentos de un método ya se vieron con él.
        if (typeof antes === "string") return v
        return evento(nombra("()"), [v, ...argumentos(x, ambiente)], x)
      },
      directa ? llama(primero, segundo, ambiente) : atomo(primero!, ambiente),
    )
  }
  const atomo = (x: Nodo, ambiente: Ambiente): Valor => {
    if (typeof x !== "string") {
      if (x.abre === "{") return conClaves(x, ambiente)
      if (x.abre === "[") return escrita(x, ambiente)
      return python && (!x.nodos.length || x.nodos.includes(",")) ? escrita(x, ambiente) : evalua(x.nodos, ambiente)
    }
    if (TEXTO.test(x)) return x.includes("${") ? conHuecos(x, ambiente) : escritaComo(x)
    if (NUMERO.test(x)) return escritaComo(x)
    return NOMBRE.test(x) ? (busca(x, ambiente) ?? `?${x}`) : opaca([x], ambiente)
  }
  const conHuecos = (x: string, ambiente: Ambiente): Valor => {
    const v = opaca([x], ambiente)
    return typeof v === "string" ? v : v.texto
  }

  /** Da nombre a lo que se reparte: `[a, , b]`, `{ a }`, `a, b`. */
  const reparte = (quien: readonly Nodo[], v: Valor, ambiente: Ambiente): void => {
    const [solo] = quien
    if (quien.length === 1 && typeof solo === "string") {
      ambiente.nombres.set(solo, v)
      return
    }
    const dentro = quien.length === 1 && esGrupo(solo) && solo.abre !== "{" ? solo.nodos : quien
    const cortes = [-1, ...dentro.flatMap((x, k) => (x === "," ? [k] : [])), dentro.length]
    cortes.slice(1).forEach((fin, k) => {
      const t = dentro.slice(cortes[k]! + 1, fin)
      const claro =
        t.length === 1 &&
        (typeof t[0] === "string" ? NOMBRE.test(t[0]) : t[0]!.abre !== "{") &&
        dentro.every((x) => x !== "*")
      if (claro)
        return reparte(t, entera(v) && !v.claves ? (v.partes[k] ?? "undefined") : derivado(v, `[${k}]`), ambiente)
      for (const x of plano(t)) if (NOMBRE.test(x)) ambiente.nombres.set(x, derivado(v, `~${k} ${x} ${junto(t)}`))
    })
  }
  /** Pasa por cada elemento. Con dos vueltas bastan dos valores sueltos, o todos si hay objetos que podrían repetirse. */
  const recorre = (v: Valor, quien: readonly Nodo[], vuelta: (f: (a: Ambiente) => void) => void) => {
    const sabida = entera(v) && !v.claves
    if (!sabida && entero) return corta()
    const partes = sabida ? (entero || hay(v.partes) ? v.partes : v.partes.slice(0, 2)) : ["0", "1"]
    for (const [k, parte] of partes.entries()) {
      if (cortado) return
      // La función pudo cambiar la lista mientras se recorre.
      if (sabida && !entera(v) && entero) return corta()
      vuelta((a) => reparte(quien, entera(v) && !v.claves ? parte : derivado(v, `#${k}`), a))
    }
    // Si la cambió en la última vuelta, puede haber más de las que están escritas.
    if (sabida && !entera(v)) return corta()
  }
  const cuenta = (v: Valor) => (typeof v === "string" && /^-?\d+(?:\.\d+)?$/.test(v) ? Number(v) : undefined)
  const rango = (n: readonly Nodo[], ambiente: Ambiente) => {
    const [a, g] = n
    if (a !== "range" || n.length !== 2 || !esGrupo(g, "(") || busca("range", ambiente) !== undefined) return
    const args = argumentos(g, ambiente)
    const [x, y, z] = args.map(cuenta)
    if (!entero) {
      const lee = args.find((v) => pinta([v]).texto.includes(ESTADO))
      return lista(
        lee === undefined ? [String(x ?? 0), String((x ?? 0) + 1)] : [derivado(lee, "#0"), derivado(lee, "#1")],
      )
    }
    const [desde, hasta, paso] = args.length === 1 ? [0, x, 1] : [x, y, args.length === 3 ? z : 1]
    if (desde === undefined || hasta === undefined || !paso || ![desde, hasta, paso].every(Number.isSafeInteger))
      return corta()
    const cuantos = Math.max(0, Math.ceil((hasta - desde) / paso))
    if (cuantos > MAX_GASTO) return corta()
    return lista(Array.from({ length: cuantos }, (_, k) => String(desde + k * paso)))
  }

  const bucle = (i: Instruccion, ambiente: Ambiente): unknown => {
    if (python) {
      const [en, fin] = [i.nodos.indexOf("in"), i.nodos.indexOf(":")]
      if (en === -1 || fin === -1) return corta()
      const sobre = i.nodos.slice(en + 1, fin)
      const v =
        rango(sobre, ambiente) ??
        (sobre.includes(",") ? escrita({ abre: "(", nodos: sobre }, ambiente) : evalua(sobre, ambiente))
      return recorre(v, i.nodos.slice(1, en), (da) => {
        da(ambiente)
        cuerpoDe(i, true).forEach((c) => ejecuta(c, ambiente))
      })
    }
    const h = i.nodos[1]
    if (!esGrupo(h, "(")) return corta()
    if (esGrupo(i.nodos[2], "{") && i.nodos.length > 3) return corta()
    const cuerpo = (a: Ambiente) => bloque(cuerpoDe(i, false), a)
    const primero = /^(?:const|let|var)$/.test(String(h.nodos[0])) ? 1 : 0
    const de = h.nodos.indexOf("of")
    if (de !== -1)
      return recorre(evalua(h.nodos.slice(de + 1), ambiente), h.nodos.slice(primero, de), (da) => {
        const a = hijo(ambiente)
        da(a)
        cuerpo(a)
      })
    const cortes = h.nodos.flatMap((x, k) => (x === ";" ? [k] : []))
    const nombre = h.nodos[primero]
    if (cortes.length !== 2 || typeof nombre !== "string" || h.nodos[primero + 1] !== "=") return corta()
    const [inicio, condicion, paso] = [
      h.nodos.slice(primero, cortes[0]),
      h.nodos.slice(cortes[0]! + 1, cortes[1]),
      h.nodos.slice(cortes[1]! + 1),
    ]
    const signo = String(condicion[1])
    if (condicion[0] !== nombre || !/^(?:[<>]=?|!==?)$/.test(signo) || paso.length < 2 || !paso.includes(nombre))
      return corta()
    const a = hijo(ambiente)
    trozos(inicio).forEach((t) =>
      t[1] === "=" && typeof t[0] === "string" ? a.nombres.set(t[0], evalua(t.slice(2), a)) : corta(),
    )
    for (let k = 0; !cortado && (entero || k < 2); k++) {
      const tope = evalua(condicion.slice(2), a)
      const [x, y] = [cuenta(busca(nombre, a) ?? ""), cuenta(tope)]
      if (entero) {
        if (x === undefined || y === undefined) return corta()
        const sigue = { "<": x < y, "<=": x <= y, ">": x > y, ">=": x >= y }[signo] ?? x !== y
        if (!sigue) return
      }
      // Cuántas vueltas da ya depende de lo que hizo la función.
      if (!entero && pinta([tope]).texto.includes(ESTADO)) a.nombres.set(nombre, derivado(tope, `#${k}`))
      const giro = hijo(a)
      cuerpo(giro)
      ejecuta({ nodos: paso, cuerpo: [] }, a)
    }
  }

  /** `test("…", () => { … })`, `import(…).then((m) => { … })` o `(async () => { … })()`: corre una vez, quizá después de lo que sigue fuera. */
  const conNombre = (g: Grupo, tipo: string, ambiente: Ambiente) => {
    const ultimo = trozos(g.nodos).at(-1) ?? []
    const flecha = ultimo.indexOf("=>")
    const cuerpo = ultimo.at(-1)
    if (flecha === -1 && !ultimo.includes("function")) return corta()
    const antes = dentroDePrueba
    if (tipo !== "describe") dentroDePrueba = huboPrueba = true
    const a = hijo(ambiente)
    for (const x of plano(ultimo.slice(0, flecha === -1 ? -1 : flecha))) if (NOMBRE.test(x)) a.nombres.set(x, `?${x}`)
    if (esGrupo(cuerpo, "{")) bloque(cuerpo.bloque ?? [], a)
    else ejecuta({ nodos: ultimo.slice(flecha + 1), cuerpo: [] }, a)
    dentroDePrueba = antes
  }

  const parte = (n: readonly Nodo[], signo: string) => {
    const k = n.indexOf(signo)
    return k === -1 || n.some((x) => typeof x === "string" && RARO.test(x)) ? [n] : [n.slice(0, k), n.slice(k + 1)]
  }
  /** Una comparación. El mensaje no cuenta, salvo que llame a algo. */
  const compara = (i: Instruccion, n: readonly Nodo[], ambiente: Ambiente) => {
    const grupos = n.filter((x) => esGrupo(x, "("))
    const ultimo = grupos.at(-1)
    const enMetodo = n[0] === "assert" && n.length > 2
    const escritos = python
      ? trozos(n.slice(1)).slice(0, 1)
      : n[0] === "expect"
        ? grupos.map((g) => g.nodos)
        : trozos(ultimo?.nodos ?? [])
    const cuantos = n[0] === "expect" ? escritos.length : enMetodo ? 2 : 1
    const lados = escritos
      .slice(0, cuantos)
      .flatMap((t) => (enMetodo && !python ? [t] : parte(t, python ? "==" : "===")))
    frase = `${n.filter((x) => typeof x === "string" && !python).join("")} ${lados.map(junto).join(" , ")}`
    const valores = lados.map((t) => evalua(t, ambiente))
    escritos.slice(cuantos).forEach((t) => soloMuestra(t) || evalua(t, ambiente))
    if (cortado) return
    r.vistas.add(i)
    const { texto } = pinta(valores)
    if (texto.includes(ESTADO)) r.leen.add(i)
    r.hechos.add(`${frase}|${texto}`)
    if (valores.some((v) => esObjeto(v) && v.nace !== undefined && (v.historia || pinta(v.partes).texto !== v.nace)))
      r.tocadas.add(i)
  }

  const guarda = (quien: readonly Nodo[], v: Valor, ambiente: Ambiente, declara: boolean) => {
    if (quien.some((x) => x === ".") || (quien.length > 1 && esGrupo(quien.at(-1), "["))) return corta()
    const limpio = python && quien[1] === ":" ? quien.slice(0, 1) : quien
    const [x] = limpio
    const suyo = !declara && limpio.length === 1 && typeof x === "string" ? duenio(x, ambiente) : undefined
    reparte(limpio, v, suyo ?? ambiente)
  }
  const asigna = (n: readonly Nodo[], ambiente: Ambiente, declara: boolean): unknown => {
    const k = n.findIndex((x) => typeof x === "string" && ASIGNA.test(x))
    if (k === -1) {
      frase = ""
      if (declara && n.length === 1) return reparte(n, "undefined", ambiente)
      return evalua(n, ambiente)
    }
    const signo = n[k]
    if (signo === "=") {
      const quienes = n.reduce<Nodo[][]>(
        (t, x) => {
          if (x === "=") t.push([])
          else t.at(-1)!.push(x)
          return t
        },
        [[]],
      )
      const dado = quienes.pop()!
      frase = `${quienes.map(junto).join(" = ")} =`
      const v = python && dado.includes(",") ? escrita({ abre: "(", nodos: dado }, ambiente) : evalua(dado, ambiente)
      return cortado ? undefined : quienes.forEach((q) => guarda(q, v, ambiente, declara))
    }
    frase = junto(n.slice(0, k + 1))
    const quien = n[k === 0 ? 1 : k - 1]
    const v = typeof quien === "string" ? busca(quien, ambiente) : undefined
    const suma = /^(?:\+\+|--)$/.test(String(signo))
    if (typeof v !== "string" || (suma ? n.length !== 2 : k !== 1)) return corta()
    const otro = suma ? "1" : evalua(n.slice(k + 1), ambiente)
    const [x, y] = [cuenta(v), cuenta(otro)]
    const exacto = x !== undefined && y !== undefined && /^[-+]/.test(String(signo))
    duenio(String(quien), ambiente)!.nombres.set(
      String(quien),
      exacto ? String(String(signo)[0] === "+" ? x + y : x - y) : breve(`(${v} ${signo} ${pinta([otro]).texto})`),
    )
  }

  const ejecuta = (i: Instruccion, ambiente: Ambiente): unknown => {
    if (cortado || (gasto += 1 + i.nodos.length) > MAX_GASTO) return corta()
    if (esFuncion(i)) return
    const n = i.nodos[0] === "await" ? i.nodos.slice(1) : i.nodos
    const [primero] = n
    if (primero === undefined) return
    if (esGrupo(primero, "{") && primero.bloque && n.length === 1) return bloque(primero.bloque, hijo(ambiente))
    if (primero === "for") return bucle(i, ambiente)
    if (i.cuerpo.length || (typeof primero === "string" && CORTA.test(primero))) return corta()
    if (primero === "assert" || primero === "expect") return compara(i, n, ambiente)
    if (typeof primero === "string" && /^(?:test|it|describe)$/.test(primero) && n.length === 2 && esGrupo(n[1], "("))
      return conNombre(n[1], primero, ambiente)
    const [, segundo, , cuarto] = n
    if (
      primero === "import" &&
      cuarto === "then" &&
      esGrupo(n[4], "(") &&
      (n.length === 5 || (n.length === 8 && n[6] === "catch"))
    )
      return conNombre(n[4], "then", ambiente)
    if (esGrupo(primero, "(") && esGrupo(segundo, "(") && !segundo.nodos.length && n.length === 2 && !python)
      return conNombre(primero, "()", ambiente)
    if (primero !== "const" && primero !== "let" && primero !== "var") return asigna(i.nodos, ambiente, false)
    trozos(n.slice(1)).forEach((t) => cortado || asigna(t, ambiente, true))
  }
  const bloque = (is: readonly Instruccion[], ambiente: Ambiente) => {
    // Una función se puede usar antes de donde está escrita.
    for (const i of is) {
      const nombre = esFuncion(i) ? nombreDe(i) : undefined
      if (nombre) ambiente.nombres.set(nombre, { partes: [], texto: "λ", funcion: { i, ambiente } })
    }
    for (const i of is) ejecuta(i, ambiente)
  }

  bloque(hechas, { nombres: new Map() })
  r.completo = !cortado
  for (const e of eventos) {
    if (e.marca || (e.objeto?.historia?.veces ?? 0) > 1) r.comparten.add(e.grupo)
    r.hechos.add(e.clave)
  }
  return r
}

/** Ninguna llamada puede encontrarse un objeto que otra haya cambiado. */
export const independiente = (r: Rastro) => r.completo && !r.comparten.size && !r.leen.size

export * as RastroPrograma from "./rastro-programa"
