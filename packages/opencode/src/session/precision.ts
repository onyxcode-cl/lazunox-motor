import type { SessionV1 } from "@opencode-ai/core/v1/session"

// Sonda acotada para expresiones aritméticas simples. Solo números, dos incógnitas
// y cuatro operaciones. Nunca evalúa el código del proyecto ni reproduce sus nombres.
type Valor = { real: number; n: bigint; d: bigint }
type Calculo = (x: number, y: number) => Valor
const entero = (x: number): Valor => ({ real: x, n: BigInt(x), d: 1n })

function operar(a: Valor, op: string, b: Valor): Valor {
  if (!a.d || !b.d) return { real: NaN, n: 0n, d: 0n }
  if (op === "*") return { real: a.real * b.real, n: a.n * b.n, d: a.d * b.d }
  if (op === "/") return { real: a.real / b.real, n: a.n * b.d, d: a.d * b.n }
  const signo = op === "+" ? 1n : -1n
  return { real: op === "+" ? a.real + b.real : a.real - b.real, n: a.n * b.d + signo * b.n * a.d, d: a.d * b.d }
}

function leer(texto: string) {
  const tokens = texto.match(/[a-zA-Z_$][\w$]*|\d+(?:\.\d+)?|\S/g)
  if (!tokens || tokens.length > 24 || /\+\+|--|\/\/|\/\*/.test(texto)) return
  const vars = new Set<string>()
  const muestras = new Set([1, 2, 3, 5, 7, 10, 29, 50, 60, 80, 100, 1000])
  let i = 0
  const nivel = (op?: string) => (op === "*" || op === "/" ? 2 : op === "+" || op === "-" ? 1 : 0)
  function expresion(min: number): Calculo | undefined {
    const token = tokens?.[i++]
    if (!token) return
    let fn: Calculo | undefined
    if (token === "(") {
      fn = expresion(1)
      if (!fn || tokens?.[i++] !== ")") return
    } else if (/^[a-zA-Z_$]/.test(token)) {
      if (/^(?:true|false|null|undefined|Infinity|NaN|this)$/.test(token)) return
      vars.add(token)
      if (vars.size > 2) return
      fn = vars.values().next().value === token ? (x) => entero(x) : (_, y) => entero(y)
    } else if (/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(token) && token.length <= 10) {
      const real = Number(token)
      const valor = { real, n: BigInt(token.replace(".", "")), d: 10n ** BigInt(token.split(".")[1]?.length ?? 0) }
      if (Number.isInteger(real) && real > 0 && real < 100000) muestras.add(real)
      fn = () => valor
    } else return
    while (nivel(tokens?.[i]) >= min) {
      const op = tokens![i++]!
      const izq: Calculo = fn
      const der = expresion(nivel(op) + 1)
      if (!der) return
      fn = (x, y) => operar(izq(x, y), op, der(x, y))
    }
    return fn
  }
  const evaluar = expresion(1)
  if (evaluar && i === tokens.length) return { evaluar, muestras, variables: vars.size }
}

const modos = { floor: Math.floor, ceil: Math.ceil, round: Math.round, trunc: Math.trunc }
// Una fórmula directa por línea, ya sin espacios en los bordes: return, asignación, propiedad o función flecha.
const formula =
  /^(?:(?:(?:[^"'/{}*]*\{|if\s*\([^"'/{}]*\))\s*)?return\s+|(?:export\s+)?(?:const|let|var)\s+[\w$]+(?:\s*:\s*number)?\s*=\s*(?:(?:\([\w$\s,:]*\)(?:\s*:\s*number)?|[\w$]+)\s*=>\s*)?|[\w$.]+\s*(?:=>?|:)\s*)Math\.(floor|ceil|round|trunc)\(((?:[^;/]|\/(?!\/))+)\)[;,]?\s*\}?\s*(?:\/\/.*)?$/

function leerLinea(linea: string) {
  if (linea.length > 220) return
  const m = formula.exec(linea)
  if (!m || !/[./]/.test(m[2]!)) return
  const expr = leer(m[2]!)
  return expr && { ...expr, modo: m[1] as keyof typeof modos }
}

function ejemplo(expr: NonNullable<ReturnType<typeof leerLinea>>) {
  const modo = expr.modo
  for (const x of expr.variables ? expr.muestras : [0]) {
    for (const y of expr.variables === 2 ? expr.muestras : [0]) {
      const { real, n, d } = expr.evaluar(x, y)
      const js = modos[modo](real)
      if (!d || !Number.isSafeInteger(js)) continue
      const a = d < 0n ? -n : n
      const b = d < 0n ? -d : d
      const resto = a % b
      const ajuste =
        modo === "round"
          ? 2n * resto >= b
            ? 1n
            : 2n * resto < -b
              ? -1n
              : 0n
          : modo === "floor" && resto < 0n
            ? -1n
            : modo === "ceil" && resto > 0n
              ? 1n
              : 0n
      const exacto = a / b + ajuste
      if (BigInt(js) === exacto || Math.abs(js) >= 1000000 || exacto >= 1000000n || exacto <= -1000000n) continue
      const datos = expr.variables
        ? " (variables en orden de aparición: " + [x, y].slice(0, expr.variables).join(", ") + ")"
        : ""
      return (
        "Precisión en Math." +
        modo +
        datos +
        ": JavaScript da " +
        js +
        " y la aritmética racional da " +
        exacto +
        ". Si esos valores son válidos y el resultado debe ser exacto, comprueba este caso, conserva la escala entera hasta el redondeo final y verifica de nuevo."
      )
    }
  }
}

// Cadenas, plantillas y comentarios en el orden en que aparecen. El cierre es opcional para leer cada línea una sola vez.
const literales =
  /"(?:[^"\\]|\\.)*("?)|'(?:[^'\\]|\\.)*('?)|`(?:[^`\\$]|\\.|\$(?!\{)|\$\{[^`{}]*\})*(`?)|\/\/.*|\/\*.*?(?:(\*\/)|$)/gs

// Un formateador puede cambiar espacios y puntuación final entre dos cambios.
const forma = (linea: string) => linea.replace(/[\s;,]/g, "")

/**
 * Fórmulas que el cambio agrega (`nuevas`), las que contiene al terminar (`puestas`) y las que quita.
 * Una línea movida o con otro formato no es nueva. Si queda una plantilla abierta no se sabe qué es código: no hay nuevas.
 */
function leerCambio(texto: string, diff: boolean) {
  const nuevas = new Map<string, string>()
  const puestas = new Set<string>()
  const quitadas = new Set<string>()
  // Líneas del tramo actual: un cierre de comentario sin apertura visible las descarta.
  let tramo: string[] = []
  let comentario = false
  let dudoso = false
  const cerrar = () => {
    for (const linea of tramo) nuevas.set(forma(linea), linea)
    tramo = []
  }
  for (const bruta of texto.split("\n")) {
    if (diff && bruta.startsWith("@@")) {
      cerrar()
      comentario = false
    }
    if (diff && !/^[-+ ]/.test(bruta)) continue
    const linea = diff ? bruta.slice(1) : bruta
    const conFormula = linea.includes("Math.")
    if (diff && bruta.startsWith("-")) {
      if (conFormula) quitadas.add(forma(linea))
      continue
    }
    if (conFormula) puestas.add(forma(linea))
    const cierre = comentario ? linea.indexOf("*/") : -2
    if (cierre === -1) continue
    comentario = false
    const limpia = linea.slice(cierre + 2).replace(literales, (todo, doble, simple, plantilla, bloque) => {
      if (todo.startsWith("/*") && !bloque) comentario = true
      return todo.startsWith("/") || doble || simple || plantilla ? " " : todo
    })
    if (limpia.includes("*/")) tramo = []
    dudoso ||= /`|\/\*/.test(limpia)
    if (conFormula && (!diff || bruta.startsWith("+"))) tramo.push(linea.trim())
  }
  cerrar()
  return { nuevas: dudoso ? [] : [...nuevas].filter(([clave]) => !quitadas.has(clave)), puestas, quitadas }
}

/** Archivos de código que cambió una herramienta. `origen` es la ruta anterior de un archivo movido. */
function cambiosDe(part: SessionV1.Part) {
  if (
    part.type !== "tool" ||
    part.metadata?.providerExecuted ||
    part.state.status !== "completed" ||
    part.state.time.compacted
  )
    return
  const { metadata, input } = part.state
  if (metadata.sinCambios || metadata.interrupted) return
  const archivos =
    part.tool === "apply_patch" && Array.isArray(metadata.files)
      ? metadata.files.slice(0, 8)
      : part.tool === "edit"
        ? [{ filePath: metadata.filediff?.file ?? input.filePath, patch: metadata.diff }]
        : part.tool === "write"
          ? [{ filePath: metadata.filepath ?? input.filePath, patch: input.content }]
          : []
  if (!archivos.length) return
  return {
    part,
    completo: part.tool === "write",
    archivos: archivos.flatMap((archivo) => {
      const ruta = archivo?.movePath ?? archivo?.filePath
      if (typeof ruta !== "string" || typeof archivo.patch !== "string") return []
      const texto: string = archivo.patch
      return [{ ruta, origen: archivo.movePath ? String(archivo.filePath) : undefined, texto }]
    }),
  }
}

const esCodigo = (ruta: string) => /\.[cm]?[jt]sx?$/i.test(ruta)
const TOPE = 32768

/** Claves ya avisadas cuya fórmula sigue en el archivo después de este lote: si se quita y vuelve, se avisa de nuevo. */
export function avisadasVigentes(avisadas: ReadonlySet<string>, parts: readonly SessionV1.Part[]) {
  const vigentes = new Set(avisadas)
  for (const part of parts) {
    if (!vigentes.size) break
    const cambio = cambiosDe(part)
    for (const { ruta, texto } of cambio?.archivos ?? []) {
      const claves = [...vigentes].filter((clave) => clave.startsWith(ruta + "\n"))
      if (!claves.length || texto.length > TOPE) continue
      const { puestas, quitadas } = leerCambio(texto, !cambio!.completo)
      for (const clave of claves) {
        const linea = clave.slice(ruta.length + 1)
        if (!puestas.has(linea) && (cambio!.completo || quitadas.has(linea))) vigentes.delete(clave)
      }
    }
  }
  return vigentes
}

/**
 * Solo lee texto de cambios locales completados. Una observación por lote, nunca una orden.
 * `clave` es el archivo y la fórmula: sirve para que reescribir un archivo no repita el aviso y nunca llega al modelo.
 */
export function precisionDelLote(parts: readonly SessionV1.Part[], avisadas?: ReadonlySet<string>) {
  // Del último cambio al primero: por archivo, las líneas que un cambio posterior quitó, o true si lo reemplazó.
  const posteriores = new Map<string, Set<string> | true>()
  const halladas = new Map<string, { part: SessionV1.ToolPart; aviso: string }>()
  let presupuesto = TOPE
  let intentos = 12
  let cambios = 12
  for (let i = parts.length - 1; i >= 0 && cambios > 0; i--) {
    const cambio = cambiosDe(parts[i]!)
    if (!cambio) continue
    cambios--
    for (const { ruta, origen, texto } of cambio.archivos) {
      const despues = esCodigo(ruta) ? (posteriores.get(ruta) ?? new Set<string>()) : true
      // Sin tramos o sin leerlo entero no se sabe qué conserva de los cambios anteriores.
      const reemplaza =
        despues === true || cambio.completo || texto.length > presupuesto || (texto !== "" && !texto.includes("\n@@ "))
      posteriores.set(ruta, reemplaza || despues)
      if (origen) posteriores.set(origen, reemplaza || despues)
      if (despues === true || texto.length > presupuesto || !texto.includes("Math.")) continue
      presupuesto -= texto.length
      const { nuevas, puestas, quitadas } = leerCambio(texto, !cambio.completo)
      for (const [linea, original] of nuevas) {
        const clave = ruta + "\n" + linea
        if (despues.has(linea) || (cambio.completo && avisadas?.has(clave)) || halladas.has(clave)) continue
        const expr = leerLinea(original)
        if (!expr || --intentos < 0) continue
        const aviso = ejemplo(expr)
        if (aviso) halladas.set(clave, { part: cambio.part, aviso })
      }
      for (const linea of quitadas) if (!puestas.has(linea)) despues.add(linea)
    }
  }
  const primera = halladas.entries().next().value
  if (!primera) return
  const [clave, { part, aviso }] = primera
  const resto = halladas.size - 1
  return { part, clave, aviso: resto ? `${aviso} En este lote, otras fórmulas con diferencias: ${resto}.` : aviso }
}
