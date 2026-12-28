import {
  ASIGNA,
  type Instruccion,
  type Nodo,
  cuerpoDe,
  esGrupo,
  lados,
  leer,
  MAX_CODIGO,
  NOMBRE,
  NUMERO,
  trozos,
  valor,
} from "./lectura-programa"

/** Una cuenta ya leída: un dato, o una operación con sus partes. `null` es un valor que no se conoce con certeza. */
type Cuenta = string | { op: string; de: Cuenta[]; piezas: number }
type Valores = Map<string, Cuenta | null>

const PRIORIDAD: Record<string, number> = { "+": 1, "-": 1, "*": 2, "/": 2, "//": 2, "%": 2 }
const BLOQUE = /^(?:if|elif|else|for|while|with|try|except|finally|match|case|async)$/
const PROFUNDIDAD = 3
/** Reutilizar una variable puede multiplicar el tamaño de la cuenta en cada línea. */
const PIEZAS = 200
const ANIDADAS = 40

const operar = (op: string, de: Cuenta[]): Cuenta | undefined => {
  const piezas = de.reduce((n, x) => n + (typeof x === "string" ? 1 : x.piezas), 1)
  return piezas > PIEZAS ? undefined : { op, de, piezas }
}

/** El lector parte `//` y `**` en dos piezas. */
const unir = (nodos: readonly Nodo[]) => {
  const salen: Nodo[] = []
  for (const n of nodos) {
    const antes = salen.at(-1)
    if ((antes === "/" || antes === "*") && typeof n === "string" && (n === antes || n === `${antes}=`))
      salen[salen.length - 1] = antes + n
    else salen.push(n)
  }
  return salen
}

class Lector {
  readonly funciones = new Map<string, Instruccion | null>()
  private anidadas = 0

  constructor(raiz: readonly Instruccion[]) {
    for (const i of raiz) {
      const nombre = i.nodos[0] === "def" ? i.nodos[1] : undefined
      if (typeof nombre === "string") this.funciones.set(nombre, this.funciones.has(nombre) ? null : i)
    }
  }

  /** La cuenta que hace una expresión con los valores conocidos, o nada si lleva algo que no es una cuenta. */
  cuenta(nodos: readonly Nodo[], valores: Valores, nivel = 0): Cuenta | undefined {
    if (nodos.length > PIEZAS || this.anidadas >= ANIDADAS) return
    this.anidadas++
    const leida = this.expresion(unir(nodos), valores, nivel)
    this.anidadas--
    return leida
  }

  private expresion(piezas: readonly Nodo[], valores: Valores, nivel: number): Cuenta | undefined {
    let i = 0
    const dato = (): Cuenta | undefined => {
      const n = piezas[i++]
      if (n === "-") {
        const de = potencia()
        return de === undefined ? undefined : operar("negativo", [de])
      }
      if (esGrupo(n, "(")) return this.cuenta(n.nodos, valores, nivel)
      if (typeof n !== "string") return
      if (NUMERO.test(n)) return String(valor(n))
      if (!NOMBRE.test(n)) return
      let nombre = n
      while (piezas[i] === "." && typeof piezas[i + 1] === "string") nombre += `.${String(piezas[(i += 2) - 1])}`
      const argumentos = piezas[i]
      if (esGrupo(argumentos, "(")) {
        i++
        const de = trozos(argumentos.nodos).map((t) => this.cuenta(t, valores, nivel))
        if (de.some((x) => x === undefined)) return
        return this.resultado(nombre, de as Cuenta[], nivel) ?? operar(`${nombre}()`, de as Cuenta[])
      }
      if (typeof argumentos === "object") return
      const guardado = valores.get(n)
      return guardado === undefined ? nombre : nombre === n ? (guardado ?? undefined) : undefined
    }
    const potencia = (): Cuenta | undefined => {
      const base = dato()
      if (base === undefined || piezas[i] !== "**") return base
      i++
      const exponente = potencia()
      return exponente === undefined ? undefined : operar("**", [base, exponente])
    }
    const desde = (minima: number): Cuenta | undefined => {
      let izquierda = potencia()
      for (let p; izquierda !== undefined && (p = PRIORIDAD[String(piezas[i])]) !== undefined && p >= minima; ) {
        const op = String(piezas[i++])
        const derecha = desde(p + 1)
        izquierda = derecha === undefined ? undefined : operar(op, [izquierda, derecha])
      }
      return izquierda
    }
    const todo = desde(1)
    return i === piezas.length ? todo : undefined
  }

  /** Lo que devuelve una función propia de un solo camino: asignaciones y un `return` final. */
  resultado(nombre: string, datos: readonly Cuenta[], nivel: number): Cuenta | undefined {
    const funcion = this.funciones.get(nombre)
    if (!funcion || nivel >= PROFUNDIDAD || !esGrupo(funcion.nodos[2], "(")) return
    const parametros = trozos(funcion.nodos[2].nodos).map((t) => String(t[0]))
    if (parametros.length !== datos.length || !parametros.every((p) => NOMBRE.test(p))) return
    const valores: Valores = new Map(parametros.map((p, i) => [p, datos[i]!]))
    const cuerpo = cuerpoDe(funcion, true)
    for (const [k, i] of cuerpo.entries()) {
      if (i.nodos[0] === "return")
        return k === cuerpo.length - 1 ? this.cuenta(i.nodos.slice(1), valores, nivel + 1) : undefined
      if (todas(i).some((x) => /^(?:return|yield|global|nonlocal|def|class)$/.test(x))) return
      this.sigue(i, valores, nivel + 1)
    }
  }

  /** Deja en `valores` lo que cambia una instrucción. Lo que se asigna dentro de un bloque deja de conocerse. */
  sigue(i: Instruccion, valores: Valores, nivel = 0) {
    const nodos = unir(i.nodos)
    const nombre = String(nodos[0])
    const signo = nodos[1] === ":" ? nodos.indexOf("=") : 1
    const op = String(nodos[signo])
    const simple =
      NOMBRE.test(nombre) && !BLOQUE.test(nombre) && !i.cuerpo.length && /^(?:=|(?:\/\/|\*\*|[-+*/%])=)$/.test(op)
    const resto = nodos.slice(signo + 1)
    if (simple && !resto.some((n) => typeof n === "string" && (n === "=" || n === ":"))) {
      const nuevo = this.cuenta(resto, valores, nivel)
      const antes = valores.has(nombre) ? valores.get(nombre) : nombre
      const suma = op === "=" ? nuevo : nuevo && antes && operar(op.slice(0, -1), [antes, nuevo])
      valores.set(nombre, suma || null)
      return
    }
    for (const n of cambiados(i)) valores.set(n, null)
  }
}

/** Las piezas sueltas de unos nodos, en una sola pasada aunque haya miles de paréntesis. */
function sueltas(nodos: readonly Nodo[], salen: string[] = []) {
  for (const n of nodos) {
    if (typeof n === "string") salen.push(n)
    else sueltas(n.nodos, salen)
  }
  return salen
}
const todas = (i: Instruccion): string[] => [...sueltas(i.nodos), ...i.cuerpo.flatMap(todas)]

/** Nombres que una instrucción, o su bloque, puede volver a asignar. */
function cambiados(i: Instruccion): string[] {
  const n = sueltas(i.nodos)
  const hasta = n.findLastIndex((x, k) => ASIGNA.test(x) || x === "in" || (x === ":" && n[k + 1] === "="))
  const alias = n.flatMap((x, k) => (x === "as" ? [n[k + 1] ?? ""] : []))
  return [...n.slice(0, Math.max(hasta, 0)), ...alias].filter((x) => NOMBRE.test(x)).concat(i.cuerpo.flatMap(cambiados))
}

/** Suma y producto se comparan sin mirar el orden. Una división entera y una exacta son operaciones distintas. */
const partes = (c: Cuenta, op: string): Cuenta[] =>
  typeof c === "object" && c.op === op ? c.de.flatMap((x) => partes(x, op)) : [c]

/** Si dos cuentas son la misma cambiando unos nombres por otros. Cada nombre corresponde siempre al mismo dato. */
function misma(a: Cuenta, b: Cuenta, nombres: ReadonlyMap<string, string>): ReadonlyMap<string, string> | undefined {
  if (typeof a === "string") {
    if (typeof b !== "string") return
    if (/^\d/.test(a)) return a === b ? nombres : undefined
    const ya = nombres.get(a)
    if (ya !== undefined) return ya === b ? nombres : undefined
    if (!/^\d/.test(b) && [...nombres.values()].includes(b)) return
    return new Map([...nombres, [a, b]])
  }
  if (typeof b === "string" || a.op !== b.op) return
  const libre = a.op === "+" || a.op === "*"
  const [x, y] = libre ? [partes(a, a.op), partes(b, b.op)] : [a.de, b.de]
  if (x.length !== y.length || x.length > 6) return
  const sigue = (k: number, quedan: readonly Cuenta[], n: ReadonlyMap<string, string>): typeof n | undefined => {
    if (k === x.length) return n
    for (const [j, candidata] of quedan.entries()) {
      if (!libre && j > 0) return
      const va = misma(x[k]!, candidata, n)
      const fin = va && sigue(k + 1, quedan.toSpliced(j, 1), va)
      if (fin) return fin
    }
  }
  return sigue(0, y, nombres)
}

const datosDe = (c: Cuenta): string[] => (typeof c === "string" ? [c] : c.de.flatMap(datosDe))
const enCifras = (datos: readonly string[]) => datos.length > 0 && datos.every((d) => /^\d/.test(d))

/** La cuenta es la fórmula con otros nombres, o con todos sus datos en cifras si la llamada de enfrente también los lleva así. */
function repite(formula: Cuenta, cuenta: Cuenta, enfrente: Cuenta | undefined) {
  const datos = [...(misma(formula, cuenta, new Map())?.values() ?? [])]
  if (enCifras(datos)) return enfrente !== undefined && enCifras(datosDe(enfrente))
  return datos.length > 0 && !datos.some((d) => /^\d/.test(d))
}

const operaciones = (c: Cuenta): number =>
  typeof c === "string"
    ? 0
    : (c.op in PRIORIDAD || c.op === "**" ? 1 : 0) + c.de.reduce((n, x) => n + operaciones(x), 0)

const llama = (c: Cuenta): boolean => typeof c === "object" && (c.op.endsWith("()") || c.de.some(llama))

/**
 * La primera de `formulas` que la comprobación repite aunque la reparta en variables o en una función propia. Solo mira los valores que se
 * comparan y solo los que se pueden seguir con certeza: una variable de otra función, reasignada en un bloque o calculada con otro método
 * no cuenta, y tampoco otra división ni otro redondeo, que dan resultados distintos con negativos o cifras grandes.
 */
export function buscar(formulas: readonly string[], codigo: string) {
  if (codigo.length > MAX_CODIGO || /;|\\\r?\n/.test(codigo)) return
  const lectura = leer({ codigo, python: true })
  if (!lectura) return
  const lector = new Lector(lectura.hechas)
  const buscadas = formulas.flatMap((texto) => {
    const nodos = leer({ codigo: texto, python: true })?.hechas[0]?.nodos
    const cuenta = nodos && new Lector([]).cuenta(nodos, new Map())
    return cuenta && operaciones(cuenta) >= 2 ? [{ texto, cuenta }] : []
  })
  if (!buscadas.length) return

  const recorre = (is: readonly Instruccion[], valores: Valores): string | undefined => {
    for (const i of is) {
      const [primero] = i.nodos
      if (primero === "def" || primero === "class") {
        const vista = recorre(cuerpoDe(i, true), new Map())
        if (vista) return vista
        continue
      }
      if (BLOQUE.test(String(primero))) {
        const dentro = new Map(valores)
        const cambian = cambiados(i)
        // Un bucle puede traer de la vuelta anterior lo que asigna dentro. Lo que recorre empieza de nuevo en cada una.
        for (const n of cambian) if (dentro.has(n)) dentro.set(n, null)
        if (primero === "for") for (const n of sueltas(i.nodos.slice(1, i.nodos.indexOf("in")))) dentro.delete(n)
        const vista = recorre(cuerpoDe(i, true), dentro)
        if (vista) return vista
        for (const n of cambian) valores.set(n, null)
        continue
      }
      const aserto = i.nodos.findIndex((x) => /^assertEquals?$/.test(String(x)))
      const datos = i.nodos[aserto + 1]
      const comparados =
        aserto >= 0 && esGrupo(datos, "(") ? trozos(datos.nodos).slice(0, 2) : (lados(i.nodos, true) ?? [])
      const cuentas = comparados.map((lado) => lector.cuenta(lado, valores))
      for (const [k, cuenta] of cuentas.entries()) {
        const otro = cuentas[1 - k]
        // Si enfrente no hay ninguna llamada, no se está comparando el producto.
        if (!cuenta || (otro !== undefined && !llama(otro))) continue
        const copia = buscadas.find((f) => repite(f.cuenta, cuenta, otro))
        if (copia) return copia.texto
      }
      lector.sigue(i, valores)
    }
  }
  return recorre(lectura.hechas, new Map())
}

export * as FormulaRepartida from "./formula-repartida"
