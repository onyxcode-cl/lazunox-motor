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
function ejemplo(linea: string) {
  if (linea.length > 220 || !linea.includes("Math.")) return
  const m =
    /^\s*(?:return\s+|(?:const|let|var)\s+[\w$]+\s*=\s*|[\w$]+\s*=>\s*)Math\.(floor|ceil|round|trunc)\(([^;]+)\);?\s*$/.exec(
      linea,
    )
  if (!m || !/[./]/.test(m[2]!)) return
  const modo = m[1] as keyof typeof modos
  const expr = leer(m[2]!)
  if (!expr) return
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

/** Solo lee texto de cambios locales completados. Una observación por lote, nunca una orden. */
export function precisionDelLote(parts: readonly SessionV1.Part[]) {
  const vistos = new Set<string>()
  let presupuesto = 32768
  let intentos = 4
  for (let i = parts.length - 1; i >= Math.max(0, parts.length - 12); i--) {
    const part = parts[i]!
    if (
      part.type !== "tool" ||
      part.metadata?.providerExecuted ||
      part.state.status !== "completed" ||
      part.state.time.compacted
    )
      continue
    const { metadata, input } = part.state
    if (metadata.sinCambios || metadata.interrupted) continue
    const archivos =
      part.tool === "apply_patch" && Array.isArray(metadata.files)
        ? metadata.files.slice(0, 8)
        : part.tool === "edit" || part.tool === "write"
          ? [{ filePath: input.filePath, patch: part.tool === "edit" ? metadata.diff : input.content }]
          : []
    for (const archivo of archivos) {
      if (
        typeof archivo?.filePath !== "string" ||
        !/\.[cm]?[jt]sx?$/i.test(archivo.filePath) ||
        typeof archivo.patch !== "string"
      )
        continue
      if (vistos.has(archivo.filePath)) continue
      vistos.add(archivo.filePath)
      if (archivo.patch.length > presupuesto) return
      const texto = archivo.patch
      presupuesto -= texto.length
      if (!texto.includes("Math.") || texto.includes("/*") || texto.includes("*/") || texto.includes("`")) continue
      for (const linea of texto.split("\n")) {
        if (part.tool !== "write" && !linea.startsWith("+")) continue
        if (!linea.includes("Math.")) continue
        if (--intentos < 0) return
        const aviso = ejemplo(part.tool === "write" ? linea : linea.slice(1))
        if (aviso) return { part, aviso }
      }
      if (!presupuesto) return
    }
  }
}
