import { CambioLogica } from "./cambio-logica"
import { FlujoPrograma, type Flujo, type Rango, type Recibido, type Valor } from "./flujo-programa"
import { MAX_CODIGO } from "./lectura-programa"

export type Corredor = "pytest" | "unittest" | "otro"
export interface Lanzamiento extends Recibido {
  corredor?: Corredor
}

/** Puede llegar a una función sin escribir su nombre, o volver a lanzar el propio archivo con un corredor. */
const REFLEJA_PYTHON =
  /\b(?:globals|locals|vars|dir|eval|exec|getattr|inspect|importlib|runpy|__import__|modules|doctest|defaultTestLoader|TestLoader|TestProgram|TextTestRunner|TestSuite|makeSuite|atexit|__init_subclass__|metaclass|__dict__|__globals__|f_globals|subprocess|popen|execv\w*)\b|\bos\s*\.\s*system\b|\b(?:unittest|pytest)[ \t]*(?:\.[ \t]*main\b(?![ \t]*$)|[ \t]as\b)|\bimport[ \t]?(?:[ \t]?\([\w,\s]{0,300}|[\w,. \t]{0,300})\bmain\b|\bunittest\s+import\s+\*|\b__name__\b(?!\s*==)/m
const REFLEJA_JS = /\beval\b|\bnew\s+Function\b|\bglobal(?:This)?\s*\[|\\u/
/** Puede importarse a sí mismo y recorrer lo que exporta. */
const SE_IMPORTA = /\bimport\s*(?:\(|\.\s*meta\b|\*\s*as\b)|\brequire\s*\(\s*__filename\b/
/** Un decorador ajeno puede registrar o llamar lo que decora. Estos solo lo preparan para un corredor. */
const PREPARA =
  /^(?:pytest|unittest|mock|patch|given|settings|example|parameterized|skip|skipIf|skipUnless|staticmethod|classmethod|property)$/
const RECORRE = /^(?:forEach|map|flatMap|filter|every|some|reduce)$/
const PREPARACION = /^(?:test|setUp|tearDown|asyncSetUp|asyncTearDown|runTest|id$|__)/
const NOMBRE = /^[\p{L}_$]/u

const nunca = (v: Valor | undefined) => v === "no" || v === "externo"

/** Instrucciones de JavaScript que no llegan a ejecutarse por la condición, el recorrido o el `return` que las precede. */
function muertasJs(f: Flujo): Rango[] {
  const { t, es, pareja, dentro, final } = f
  const bloque = (i: number): Rango => (t(i) === "{" ? dentro(i) : [i, final(i) + 1])
  /** Principio de `a.b(c).d` a partir de su última pieza. Una cadena muy larga no se lee. */
  const cabeza = (i: number, quedan = 16): number | undefined => {
    if (!quedan) return
    const abre = pareja.get(i)
    const k = abre !== undefined && abre < i ? abre : i
    if (k !== i && NOMBRE.test(t(k - 1)) && !/^(?:return|await|of|in|if|while|for)$/.test(t(k - 1)))
      return cabeza(k - 1, quedan - 1)
    return /^\??\.$/.test(t(k - 1)) ? cabeza(k - 2, quedan - 1) : t(k - 1) === "new" ? k - 1 : k
  }
  /** El `while` que cierra un `do` va detrás de su cuerpo, que ya corrió. */
  const cierraDo = (i: number) =>
    t(i - 1) === "}"
      ? t(pareja.get(i - 1)! - 1) === "do"
      : !!f.donde.get("do")?.some((k) => k < i && t(k - 1) !== "." && t(k + 1) !== "{")
  /** Lo que queda detrás de una salida, hasta cerrar su bloque. Las funciones declaradas allí se pueden llamar antes. */
  const detras = (sale: number): Rango[] => {
    const resto = (i: number, fin: number): Rango[] => {
      const abre = f.contenedor(i)
      if (abre === undefined ? /^return$/.test(t(sale)) : t(abre) !== "{") return []
      if (abre !== undefined && t(abre - 1) === ")" && t(pareja.get(abre - 1)! - 1) === "switch") return []
      const hasta = abre === undefined ? f.piezas.length : pareja.get(abre)!
      const quedan: Rango[] = []
      for (let k = fin + 1; k < hasta; ) {
        const ultima = final(k)
        if (!/^(?:function|export)$/.test(t(k)) && !es(k, "async", "function")) quedan.push([k, ultima + 1])
        k = ultima + 1
      }
      const si = abre !== undefined && t(abre - 1) === ")" ? pareja.get(abre - 1)! : undefined
      return si !== undefined && t(si - 1) === "if" && f.cumple(dentro(si))
        ? [...quedan, ...resto(si - 1, hasta)]
        : quedan
    }
    const antes = t(sale - 1)
    if (antes === ")") {
      const si = pareja.get(sale - 1)!
      if (t(si - 1) === "if") return f.cumple(dentro(si)) ? resto(si - 1, final(sale)) : []
    }
    // Solo si es una instrucción por sí misma.
    if (!/^[;{}]?$/.test(antes) && f.piezas[sale]!.sangria === undefined) return []
    return /^(?:else|=>|=|&&|\|\||\?|:|return|await)$/.test(antes) ? [] : resto(sale, final(sale))
  }
  return f.piezas.flatMap((p, i): Rango[] => {
    if (!NOMBRE.test(p.t)) return []
    const abre = i + 1
    if (t(i - 1) === "." || t(i - 1) === "?.") {
      if (t(abre) !== "(") return []
      if (p.t === "each")
        return t(pareja.get(abre)! + 1) === "(" && nunca(f.valor(dentro(abre), true))
          ? [dentro(pareja.get(abre)! + 1)]
          : []
      if (!RECORRE.test(p.t)) return []
      const de = cabeza(i - 2)
      return de !== undefined && nunca(f.valor([de, i - 1], true)) ? [dentro(abre)] : []
    }
    if (p.t === "return" || (es(i, "process", ".", "exit", "(") && i > 0)) return detras(i)
    if (p.t === "for") {
      const vuelta = t(abre) === "await" ? abre + 1 : abre
      if (t(vuelta) !== "(") return []
      const recorre = f.recorridoDe([vuelta, pareja.get(vuelta)!])
      const [inicio, condicion] = recorre ? [] : f.partir(dentro(vuelta), /^;$/)
      const v = recorre?.valor ?? (condicion && (f.sinVueltas(inicio!, condicion) ? "no" : f.valor(condicion, false)))
      return nunca(v) ? [bloque(pareja.get(vuelta)! + 1)] : []
    }
    if ((p.t !== "if" && (p.t !== "while" || cierraDo(i))) || t(abre) !== "(") return []
    const cuerpo = pareja.get(abre)! + 1
    const v = f.valor(dentro(abre), false)
    if (nunca(v)) return [bloque(cuerpo)]
    if (p.t !== "if" || v !== "si") return []
    const fin = t(cuerpo) === "{" ? pareja.get(cuerpo)! : final(cuerpo)
    const otro = t(fin + 1) === ";" ? fin + 2 : fin + 1
    return t(otro) === "else" ? [bloque(otro + 1)] : []
  })
}

function omitidasJs(f: Flujo): Rango[] {
  const { t, pareja } = f
  const propia = (nombre: string) =>
    f.donde
      .get(nombre)
      ?.some((i) => t(i - 1) === "function" || (/^(?:const|let|var)$/.test(t(i - 1)) && t(i + 2) !== "require"))
  return f.piezas.flatMap((p, i): Rango[] => {
    if (!/^x?(?:test|it|describe|suite)$/.test(p.t) || t(i - 1) === "." || propia(p.t)) return []
    const marca = t(i + 1) === "." && /^(?:skip|todo)$/.test(t(i + 2))
    const abre = marca ? i + 3 : i + 1
    if (t(abre) !== "(") return []
    if (marca || p.t[0] === "x") return [f.dentro(abre)]
    const opciones = f.partir(f.dentro(abre), /^,$/)[1]
    if (!opciones || t(opciones[0]) !== "{" || pareja.get(opciones[0]) !== opciones[1] - 1) return []
    const omite = f
      .partir(f.dentro(opciones[0]), /^,$/)
      .some(([de, a]) => /^(?:skip|todo)$/.test(t(de)) && t(de + 1) === ":" && f.cumple([de + 2, a]))
    return omite ? [f.dentro(abre)] : []
  })
}

interface Funcion {
  /** Lo que solo corre si alguien la llama. */
  cuerpo: Rango
  nombre?: string
}

/** Declaraciones de primer nivel que no ejecutan nada por sí mismas: funciones, clases y listas u objetos que solo las guardan. */
function funcionesJs(f: Flujo): Funcion[] {
  const { t, pareja } = f
  const seImporta = SE_IMPORTA.test(f.visible)
  const soloDefine = ([de, a]: Rango): boolean => {
    for (let i = de; i < a; i++) {
      if (t(i) === "=>") {
        // El cuerpo de una flecha llega hasta la siguiente coma.
        while (i + 1 < a && t(i + 1) !== ",") i = pareja.get(i + 1) ?? i + 1
        continue
      }
      if (t(i) === "[" || t(i) === "{") {
        if (!soloDefine(f.dentro(i))) return false
        i = pareja.get(i)!
      }
      if (t(i) === "...") return false
      if (t(i) !== "(") continue
      i = pareja.get(i)!
      if (t(i + 1) === "=>") continue
      if (t(i + 1) !== "{" && t(i + 1) !== ":") return false
      const cuerpo = [...f.fuera([i + 1, a])].find(
        (k) => t(k) === "=>" || (t(k) === "{" && !/^[:|&<,]$/.test(t(k - 1))),
      )
      if (cuerpo === undefined) return false
      i = t(cuerpo) === "{" ? pareja.get(cuerpo)! : cuerpo - 1
    }
    return true
  }
  const todas: Rango = [0, f.piezas.length]
  return [...f.fuera(todas)].flatMap((i): Funcion[] => {
    const exporta = t(i - 1) === "export" || t(i - 2) === "export" || t(i - 3) === "export"
    if (exporta && seImporta) return []
    if (
      t(i) === "function" &&
      (f.piezas[i]!.sangria !== undefined || /^(?:|;|\}|export|default|async)$/.test(t(i - 1)))
    ) {
      const nombre = NOMBRE.test(t(i + 1)) ? t(i + 1) : t(i + 1) === "*" && NOMBRE.test(t(i + 2)) ? t(i + 2) : undefined
      const dados = [...f.fuera([i, f.piezas.length])].find((k) => t(k) === "(")
      if (dados === undefined) return []
      const abre = [...f.fuera([pareja.get(dados)! + 1, f.piezas.length])].find(
        (k) => t(k) === "{" && !/^[:|&<,]$/.test(t(k - 1)),
      )
      return abre === undefined || t(pareja.get(abre)! + 1) === "(" ? [] : [{ cuerpo: f.dentro(abre), nombre }]
    }
    if (t(i) === "class" && NOMBRE.test(t(i + 1)) && t(i + 2) === "{" && t(i - 1) !== "=") {
      const cuerpo = f.dentro(i + 2)
      const define = [...f.fuera(cuerpo)].every((k) => t(k) !== "static" && t(k) !== "@" && t(k) !== "=")
      return define ? [{ cuerpo, nombre: t(i + 1) }] : []
    }
    if (!/^(?:const|let|var)$/.test(t(i)) || !NOMBRE.test(t(i + 1))) return []
    const fin = f.final(i) + 1
    const igual = [...f.fuera([i, fin])].find((k) => t(k) === "=")
    if (igual === undefined) return []
    const valor: Rango = [igual + 1, fin]
    if (f.partir(valor, /^,$/).length > 1 || !soloDefine(valor)) return []
    return [{ cuerpo: valor, nombre: t(i + 1) }]
  })
}

interface Sentencia {
  de: number
  a: number
  sangria: number
}
interface Bloque extends Sentencia {
  /** Primera instrucción, contando sus decoradores. */
  desde: number
  decoradores: Rango[]
  /** De la primera instrucción del cuerpo a la última. */
  cuerpo: Rango
  propias: Sentencia[]
}

function sentenciasPython(f: Flujo) {
  const todas: Sentencia[] = []
  for (let de = 0; de < f.piezas.length; ) {
    const a = f.finLinea(de) + 1
    const { sangria } = f.piezas[de]!
    todas.push({ de, a, sangria: sangria ?? todas.at(-1)?.sangria ?? 0 })
    de = a
  }
  return todas
}

/** Lo que cuelga de la instrucción `i`: en su misma línea, tras los dos puntos, o con más sangría debajo. */
function cuelga(f: Flujo, todas: readonly Sentencia[], i: number) {
  const s = todas[i]!
  const puntos = [...f.fuera([s.de, s.a])].findLast((k) => f.t(k) === ":")
  if (puntos !== undefined && puntos + 1 < s.a) return { cuerpo: [puntos + 1, s.a] as const, propias: [], fin: i }
  const sigue = todas.findIndex((x, k) => k > i && x.sangria <= s.sangria)
  const fin = (sigue < 0 ? todas.length : sigue) - 1
  if (fin <= i) return
  return { cuerpo: [s.a, todas[fin]!.a] as const, propias: todas.slice(i + 1, fin + 1), fin }
}

function bloquesPython(f: Flujo, todas: readonly Sentencia[]) {
  return todas.flatMap((s, i): Bloque[] => {
    const k = f.t(s.de) === "async" ? s.de + 1 : s.de
    if (f.t(k) !== "def" && f.t(k) !== "class") return []
    const c = cuelga(f, todas, i)
    if (!c) return []
    const antes = todas.slice(0, i)
    const primero = antes.findLastIndex((x) => x.sangria !== s.sangria || f.t(x.de) !== "@") + 1
    return [
      {
        ...s,
        desde: todas[primero]!.de,
        decoradores: antes.slice(primero).map((x): Rango => [x.de + 1, x.a]),
        cuerpo: c.cuerpo,
        propias: c.propias.filter((x) => x.sangria === c.propias[0]!.sangria),
      },
    ]
  })
}

function muertasPython(f: Flujo, todas: readonly Sentencia[]): Rango[] {
  const { t, es } = f
  const condicion = (s: Sentencia): Rango | undefined => {
    const puntos = [...f.fuera([s.de + 1, s.a])].find((k) => t(k) === ":")
    return puntos === undefined ? undefined : [s.de + 1, puntos]
  }
  /** Las que siguen a `i` en su mismo bloque. */
  const resto = (i: number): Rango[] => {
    const s = todas[i]!
    const sigue = todas.findIndex((x, k) => k > i && x.sangria < s.sangria)
    const fin = sigue < 0 ? todas.length : sigue
    const quedan: Rango[] = i + 1 < fin ? [[s.a, todas[fin - 1]!.a]] : []
    const padre = todas.slice(0, i).findLastIndex((x) => x.sangria < s.sangria)
    if (padre < 0 || t(todas[padre]!.de) !== "if" || !f.cumple(condicion(todas[padre]!) ?? [0, 0])) return quedan
    // La rama que sale siempre deja sin correr lo que viene detrás del `if` entero.
    return [...quedan, ...trasSi(padre)]
  }
  const trasSi = (i: number): Rango[] => {
    const sigue = todas.findIndex((x, k) => k > i && x.sangria <= todas[i]!.sangria)
    return sigue < 0 || todas[sigue]!.sangria < todas[i]!.sangria
      ? []
      : [[todas[sigue]!.de, todas[sigue]!.a], ...resto(sigue)]
  }
  const sale = ([de, a]: Rango) =>
    t(de) === "return" || (es(de, "sys", ".", "exit", "(") && f.pareja.get(de + 3) === a - 1)
  const bloques = todas.flatMap((s, i): Rango[] => {
    if (sale([s.de, s.a])) return resto(i)
    // Un `map` o un generador que nadie recorre no llega a evaluar nada.
    if (/^(?:map|filter)$/.test(t(s.de)) && !f.propia(t(s.de)) && f.pareja.get(s.de + 1) === s.a - 1)
      return [[s.de, s.a]]
    if (f.pareja.get(s.de) === s.a - 1 && t(s.de) === "(" && [...f.fuera(f.dentro(s.de))].some((k) => t(k) === "for"))
      return [f.dentro(s.de)]
    const k = t(s.de) === "async" ? s.de + 1 : s.de
    if (t(k) === "for") {
      const c = cuelga(f, todas, i)
      return c && nunca(f.recorridoDe([k, s.a])?.valor) ? [c.cuerpo] : []
    }
    if (!/^(?:if|elif|while)$/.test(t(k))) return []
    const cuando = condicion(s)
    const c = cuando && cuelga(f, todas, i)
    if (!c) return []
    const v = f.valor(cuando, false)
    if (nunca(v)) return [c.cuerpo]
    if (t(k) === "while") return []
    const corta = c.fin === i && sale(c.cuerpo) && t(k) === "if" && f.cumple(cuando) ? trasSi(i) : []
    if (v !== "si") return corta
    const otras: Rango[] = []
    for (let j = c.fin + 1; todas[j]?.sangria === s.sangria && /^(?:elif|else)$/.test(t(todas[j]!.de)); ) {
      const rama = cuelga(f, todas, j)
      if (!rama) break
      otras.push(rama.cuerpo)
      j = rama.fin + 1
    }
    return [...corta, ...otras]
  })
  // Una lista por comprensión sobre nada no evalúa su expresión.
  const comprensiones = (f.donde.get("for") ?? []).flatMap((i): Rango[] => {
    const abre = f.contenedor(i)
    if (abre === undefined) return []
    const [de, a] = f.dentro(abre)
    return nunca(f.recorridoDe([i, a])?.valor) ? [[de, i]] : []
  })
  return [...bloques, ...comprensiones]
}

function omitidasPython(f: Flujo, bloques: readonly Bloque[], corredor: Corredor | undefined): Rango[] {
  const { t, es, pareja } = f
  const suelto = /\bfrom\s+unittest\s+import\b[^\n]*\bskip\b/.test(f.visible)
  return bloques.flatMap((b): Rango[] => {
    const omite = b.decoradores.some(([de]) => {
      const pytest = es(de, "pytest", ".", "mark", ".")
      if (pytest && corredor !== "pytest") return false
      const k = pytest ? de + 4 : es(de, "unittest", ".") ? de + 2 : suelto ? de : undefined
      if (k === undefined) return false
      if (t(k) === "skip") return true
      if (t(k + 1) !== "(") return false
      const dados = f.partir(f.dentro(k + 1), /^,$/)
      if (/^skip[iI]f$/.test(t(k))) return pareja.get(k + 1)! > k + 2 && f.cumple(dados[0]!)
      if (t(k) === "skipUnless") return nunca(f.valor(dados[0]!, false))
      return pytest && t(k) === "parametrize" && !!dados[1] && f.valor(dados[1], true) === "no"
    })
    return omite ? [[b.desde, b.cuerpo[1]]] : []
  })
}

const CASO = /^(?:IsolatedAsyncio)?TestCase$/
/** Las bases entre paréntesis. `caso`: solo hereda de la clase de unittest. */
function bases(f: Flujo, b: Bloque) {
  const abre = b.de + 2
  if (f.t(abre) !== "(") return { conocida: true, caso: false }
  const [de, a] = f.dentro(abre)
  const nombre = f.t(a - 1)
  const suelta = a - de === 1 || (a - de === 3 && f.es(de, "unittest", "."))
  return {
    conocida: a === de || (suelta && (nombre === "object" || CASO.test(nombre))),
    caso: suelta && CASO.test(nombre),
  }
}

const llama = (f: Flujo, [de, a]: Rango) => {
  for (let i = de; i < a; i++) if (f.t(i) === "(") return true
  return false
}

function funcionesPython(f: Flujo, bloques: readonly Bloque[]): Funcion[] {
  const prepara = (b: Bloque) => b.decoradores.every(([de]) => PREPARA.test(f.t(de)))
  return bloques.flatMap((b): Funcion[] => {
    if (b.sangria !== 0 || !prepara(b)) return []
    const nombre = f.t(f.t(b.de) === "async" ? b.de + 2 : b.de + 1)
    if (f.t(b.de) !== "class") return [{ cuerpo: b.cuerpo, nombre }]
    // El cuerpo de una clase corre al definirla, y otra base puede hacer algo con ella.
    const define = b.propias.every((s) => {
      if (f.t(s.de) === "@") return PREPARA.test(f.t(s.de + 1))
      if (/^(?:def|async|pass|")/.test(f.t(s.de))) return true
      return NOMBRE.test(f.t(s.de)) && /^[:=]$/.test(f.t(s.de + 1)) && !llama(f, [s.de, s.a])
    })
    return bases(f, b).conocida && define && b.propias.length ? [{ cuerpo: b.cuerpo, nombre }] : []
  })
}

/** Métodos de una clase de unittest que el corredor no recoge y nadie nombra. */
function sinRecoger(f: Flujo, bloques: readonly Bloque[], enTexto: (nombre: string) => boolean): Rango[] {
  return bloques.flatMap((clase) => {
    if (f.t(clase.de) !== "class" || !bases(f, clase).caso) return []
    return bloques.flatMap((m): Rango[] => {
      if (m.de < clase.cuerpo[0] || m.a > clase.cuerpo[1] || m.sangria !== clase.propias[0]?.sangria) return []
      const nombre = f.t(f.t(m.de) === "async" ? m.de + 2 : m.de + 1)
      if (f.t(m.de) === "class" || m.decoradores.length || PREPARACION.test(nombre)) return []
      return f.donde.get(nombre)?.length === 1 && !enTexto(nombre) ? [m.cuerpo] : []
    })
  })
}

/** Sitios donde se nombra una función sin que eso la ejecute: sola en su línea, exportada, o llamada cuando solo prepara un generador o una corrutina. */
function sinEfecto(f: Flujo, python: boolean, sentencias: readonly Sentencia[], bloques: readonly Bloque[]) {
  const { t, pareja } = f
  if (python) {
    const asignado = new Set((f.donde.get("=") ?? []).map((i) => t(i - 1)))
    const definidos = (f.donde.get("def") ?? []).map((i) => t(i + 1))
    const primero = new Map([...definidos].map((nombre, i) => [nombre, i] as const).reverse())
    const repetidos = new Set(definidos.filter((nombre, i) => primero.get(nombre) !== i || asignado.has(nombre)))
    // Solo de primer nivel, sin decorar y con un único dueño: otro con el mismo nombre puede ser una función normal.
    const inertes = new Set(
      bloques.flatMap((b) => {
        const nombre = t(t(b.de) === "async" ? b.de + 2 : b.de + 1)
        if (b.sangria !== 0 || b.decoradores.length || t(b.de) === "class") return []
        if (repetidos.has(nombre)) return []
        const propio = !bloques.some((x) => x.de > b.de && x.a <= b.cuerpo[1])
        const cede = f.donde.get("yield")?.some((k) => k >= b.cuerpo[0] && k < b.cuerpo[1])
        return t(b.de) === "async" || (propio && cede) ? [nombre] : []
      }),
    )
    return sentencias.flatMap(({ de, a }) =>
      a === de + 1 || (inertes.has(t(de)) && pareja.get(de + 1) === a - 1) ? [de] : [],
    )
  }
  const generadores = new Set(
    [...new Set((f.donde.get("function") ?? []).flatMap((i) => (t(i + 1) === "*" ? [t(i + 2)] : [])))].filter(
      (nombre) =>
        (f.donde.get(nombre) ?? []).filter((i) => /^(?:function|\*|const|let|var)$/.test(t(i - 1)) || t(i + 1) === "=")
          .length === 1,
    ),
  )
  // Si el archivo se importa a sí mismo o vuelve a mirar lo que exporta, puede recorrerlo.
  const exporta = !SE_IMPORTA.test(f.visible) && (f.donde.get("exports")?.length ?? 0) <= 1
  const acaba = (i: number) => !f.piezas[i] || t(i) === ";" || f.piezas[i]!.sangria !== undefined
  return [...f.fuera([0, f.piezas.length])].flatMap((i): number[] => {
    const lista = f.es(i, "export", "{") ? i + 1 : f.es(i, "module", ".", "exports", "=", "{") ? i + 4 : undefined
    if (lista !== undefined && !exporta) return []
    if (lista !== undefined) {
      const [de, a] = f.dentro(lista)
      return [...f.fuera([de, a])].filter((k) => NOMBRE.test(t(k)) && /^[,}]$/.test(t(k + 1)))
    }
    if (!NOMBRE.test(t(i)) || !/^[;})]?$/.test(t(i - 1)) || !acaba(i)) return []
    if (acaba(i + 1) && !/^[([.?]/.test(t(i + 1))) return [i]
    const cierra = t(i + 1) === "(" ? pareja.get(i + 1)! : undefined
    return cierra !== undefined && generadores.has(t(i)) && acaba(cierra + 1) && t(cierra + 1) !== "." ? [i] : []
  })
}

const cuenta = (texto: string) => {
  const veces = new Map<string, number>()
  for (const [n] of texto.matchAll(/[\p{L}_$][\p{L}\p{N}_$]*/gu)) veces.set(n, (veces.get(n) ?? 0) + 1)
  return veces
}

/**
 * El programa sin lo que no consta que se ejecutara: pruebas marcadas para omitir, ramas y recorridos que no se cumplen con lo que muestran el
 * programa y la orden, y funciones a las que nadie llama. Terminar con código 0 no acredita sus comparaciones. Lo que no se puede leer se
 * devuelve igual.
 */
export function ejecutable(codigo: string, python: boolean, lanzamiento: Lanzamiento) {
  if (codigo.length > MAX_CODIGO) return codigo
  const f = FlujoPrograma.flujo(codigo, python, lanzamiento)
  if (!f) return codigo
  const { corredor } = lanzamiento
  const [todos, visibles] = [cuenta(codigo), cuenta(f.visible)]
  // Nombrarla en un texto también puede ser una forma de llamarla.
  const enTexto = (nombre: string) => todos.get(nombre) !== visibles.get(nombre)
  const sentencias = python ? sentenciasPython(f) : []
  const bloques = python ? bloquesPython(f, sentencias) : []
  const refleja = (python ? REFLEJA_PYTHON : REFLEJA_JS).test(f.visible)
  const muertas = python
    ? [...muertasPython(f, sentencias), ...omitidasPython(f, bloques, corredor)]
    : [...muertasJs(f), ...omitidasJs(f)]
  const recoge = corredor === "pytest" || corredor === "unittest" || /\bunittest\s*\.\s*main\s*\(/.test(f.visible)
  if (python && recoge && !/\b(?:getattr|dir|inspect|__dict__|load_tests)\b/.test(f.visible))
    muertas.push(...sinRecoger(f, bloques, enTexto))
  const vivas = f.piezas.map(() => true)
  const apagar = ([de, a]: Rango) => vivas.fill(false, de, a)
  muertas.forEach(apagar)

  if (!corredor && !refleja) {
    const funciones = python ? funcionesPython(f, bloques) : funcionesJs(f)
    const candidatas = funciones.filter((x) => !x.nombre || !enTexto(x.nombre))
    const fuera = [...vivas]
    for (const x of candidatas) fuera.fill(false, ...x.cuerpo)
    for (const i of sinEfecto(f, python, sentencias, bloques)) fuera[i] = false
    const usados = new Map<string, number>()
    const usar = (n: string) => usados.set(n, (usados.get(n) ?? 0) + 1)
    f.piezas.forEach((p, i) => fuera[i] && NOMBRE.test(p.t) && usar(p.t))
    // Su propia declaración no la usa.
    const quedan = new Set(candidatas)
    const pendientes = candidatas.filter((x) => x.nombre && usados.get(x.nombre)! > 1)
    const porNombre = Map.groupBy(candidatas, (x) => x.nombre)
    while (pendientes.length) {
      const x = pendientes.pop()!
      if (!quedan.delete(x)) continue
      for (let i = x.cuerpo[0]; i < x.cuerpo[1]; i++) {
        if (!vivas[i] || !NOMBRE.test(f.t(i))) continue
        pendientes.push(...(porNombre.get(f.t(i)) ?? []))
        porNombre.delete(f.t(i))
      }
    }
    for (const x of quedan) apagar(x.cuerpo)
  }
  if (!vivas.includes(false)) return codigo
  // Cada tramo apagado se borra entero, con los textos y comentarios que lleva dentro.
  const trozos: string[] = []
  let desde = 0
  for (let i = 0; i < vivas.length; i++) {
    if (vivas[i]) continue
    const primera = i
    while (i + 1 < vivas.length && !vivas[i + 1]) i++
    const [de, a] = [f.piezas[primera]!.de, f.piezas[i]!.a]
    trozos.push(codigo.slice(desde, de), codigo.slice(de, a).replace(/[^\n]/g, " "))
    desde = a
  }
  return trozos.join("") + codigo.slice(desde)
}

const SALE_JS = /^(?:process\s*\.\s*exit|Deno\s*\.\s*exit)\s*\(/
const SALE_PYTHON = /^(?:(?:sys\s*\.\s*exit|os\s*\.\s*_exit|exit|quit)\s*\(|raise\s+SystemExit\b)/
/** El programa puede sobrevivir a la salida del módulo o cargarlo en otro proceso. */
const RESISTE_JS =
  /\bprocess\s*\.\s*(?:on|once)\b|\bexit\s*=(?!=)|\b(?:mock|spyOn|stub|defineProperty|child_process|spawn\w*|exec\w*|fork|Worker|vm)\b/
const RESISTE_PYTHON =
  /\bSystemExit\b|\bBaseException\b|\bexcept\s*:|\b(?:mock|patch|monkeypatch|subprocess|runpy)\b|\bexit\s*=(?!=)/

/** Por cada línea del módulo, si termina el proceso al cargarlo: sin sangría, fuera de textos y bloques y sin una condición delante. */
export function salidas(texto: string, python: boolean) {
  const lineas = CambioLogica.enmascarar(texto, python ? "x.py" : "x.js").split("\n")
  let hondo = 0
  let previa = ""
  return lineas.map((l) => {
    const libre = hondo === 0 && !/^(?:if|for|while|else)\b[^;]*$|(?:=>|[=,(&|?:])\s*$/.test(previa)
    hondo += (l.match(/[([{]/g)?.length ?? 0) - (l.match(/[)\]}]/g)?.length ?? 0)
    if (l.trim()) previa = l.trimEnd()
    return libre && (python ? SALE_PYTHON : SALE_JS).test(l)
  })
}

const CEROS =
  /^(?:(?:#|ℹ) pass\s+0|0 pass|Tests:? +\d+ skipped(?:, \d+ total| \(\d+\))?|=* ?(?:no tests ran|\d+ (?:skipped|deselected))(?:, \d+ (?:skipped|deselected|warnings?))* in [\d.]+s(?: \([\d:]+\))? ?=*)$/
const ALGUNA = /\b[1-9]\d* (?:pass(?:ed)?|passing|x?failed|xpassed|expect\(\) calls)\b|^\W{0,4}pass(?:ed)?\s+[1-9]/

/**
 * El resumen del corredor dice que no se ejecutó ninguna prueba, o que todas se omitieron. Sin un resumen reconocible, o si la prueba pudo
 * comparar antes de omitirse, no se opina.
 */
export function ningunaCorrio(salida: string, codigo: string) {
  const lineas = salida.split("\n").flatMap((l) => {
    const limpia = l.length > 400 ? "" : l.replace(/\x1b\[[\d;]*m/g, "").trim()
    return limpia ? [limpia] : []
  })
  if (lineas.some((l) => ALGUNA.test(l))) return false
  const compara = codigo.search(/\b(?:assert\w*\s*[.(]|expect\s*\()/)
  const omite = codigo.search(/(?<!\b(?:test|it|describe|suite))\.(?:skip|todo)\s*\(/)
  if (compara >= 0 && compara < omite) return false
  // Las comparaciones puestas directamente en un grupo corren al cargarlo y no cuentan como prueba.
  if (/\b(?:describe|suite)\s*\(/.test(codigo) && !/\b(?:it|test)(?:\s*\.\s*\w+)?\s*\(/.test(codigo)) return false
  const unittest = lineas.flatMap((l, i) => {
    const corridas = /^Ran (\d+) tests? in /.exec(l)
    if (!corridas) return []
    const omitidas = /^OK \(.*\bskipped=(\d+)/.exec(lineas[i + 1] ?? "")
    return [Number(corridas[1]) <= Number(omitidas?.[1] ?? 0)]
  })
  // Una omisión parcial o de otra clase también suma en `skipped`.
  if (unittest.length) return unittest.every(Boolean) && !/\b(?:subTest|setUpClass|setUpModule)\b/.test(codigo)
  return lineas.some((l) => CEROS.test(l))
}

export const resisteSalida = (programa: string, python: boolean) =>
  (python ? RESISTE_PYTHON : RESISTE_JS).test(programa)

export * as AsercionesActivas from "./aserciones-activas"
