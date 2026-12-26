import path from "node:path"
import { OrdenShell } from "./orden-shell"
import { ProgramaComprobacion } from "./programa-comprobacion"

const palabras = (texto: string) =>
  (texto.match(/(?:[^\s"'\\]|\\.|"[^"]*"|'[^']*')+/g) ?? []).map((w) => w.replace(/["']/g, ""))
const nombre = (ruta: string) => ruta.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "")

/** Solo las opciones del intérprete. Tras -m, -c o el nombre del archivo, -O es un argumento del programa. */
export function sinAssert(texto: string, orden = texto, indice?: number) {
  if (!texto.includes("O") && !orden.includes("PYTHONOPTIMIZE")) return false
  const [binario, ...args] = palabras(texto)
  const programa = nombre(binario ?? "")
  if (!/^(?:py|python[\d.]*|pypy[\d.]*|pytest|\$\{?\w*PYTHON\w*\}?)$/.test(programa)) return false
  let aislado = false
  if (programa !== "pytest") {
    opciones: for (let i = 0; i < args.length; i++) {
      const arg = args[i]!
      if (arg === "--check-hash-based-pycs") {
        i++
        continue
      }
      if (arg === "-" || !arg.startsWith("-") || arg.startsWith("--")) break
      for (let j = 1; j < arg.length; j++) {
        const opcion = arg[j]
        if (opcion === "m" || opcion === "c") break opciones
        if (opcion === "O") return true
        if (opcion === "E" || opcion === "I") aislado = true
        if (opcion === "W" || opcion === "X") {
          if (j === arg.length - 1) i++
          break
        }
      }
    }
  }
  if (aislado || !orden.includes("PYTHONOPTIMIZE")) return false

  // El lector normal quita las asignaciones de la orden. Una local afecta solo a su ejecución.
  let exportada = false
  for (const [pos, parte] of OrdenShell.segmentos(orden, true).entries()) {
    if (indice !== undefined && pos > indice) break
    const tokens = palabras(parte.texto)
    if (tokens[0] === "unset" && tokens.includes("PYTHONOPTIMIZE")) exportada = false
    const i = tokens.length - args.length - 1
    const coincide =
      (indice === undefined || pos === indice) &&
      i >= 0 &&
      nombre(tokens[i]!) === programa &&
      args.every((arg, j) => tokens[i + 1 + j] === arg)
    const contexto = /^(?:export|set)$/.test(tokens[0] ?? "") || /^\$env:PYTHONOPTIMIZE=/.test(tokens[0] ?? "")
    if (!coincide && !contexto) continue
    let activa: boolean = exportada
    for (const variable of coincide ? tokens.slice(0, i) : tokens) {
      const valor = /^(?:\$env:)?PYTHONOPTIMIZE=([\s\S]*)$/.exec(variable)?.[1]
      // También los valores no numéricos, como "false", activan la optimización.
      if (valor !== undefined) activa = valor !== "" && !/^\s*[+-]?0+$/.test(valor)
    }
    if (coincide && activa) return true
    if (contexto) exportada = activa
  }
  return false
}

interface Fallo {
  corrida: string
  inicio: number
  programas: readonly ProgramaComprobacion.Programa[]
  temas: readonly string[]
  cwd?: string
  pytest?: boolean
}

const configuracion = /^(?:conftest\.py|\.?pytest\.(?:ini|toml)|pyproject\.toml|tox\.ini|setup\.cfg)$/

/** Un éxito ya no reproduce el fallo si se cambió el módulo de datos o la configuración que usaba la prueba. */
export function cambio(
  fallo: Fallo,
  hasta: number,
  ediciones: readonly { archivo: string; fin: number; parte?: string }[],
) {
  const programas = fallo.programas.filter((p) => p.python)
  if (!programas.length && !fallo.pytest) return false
  const modulos = new Set<string>()
  for (const e of ediciones) {
    if (e.fin < fallo.inicio || e.fin > hasta || e.parte === fallo.corrida) continue
    const ruta = path.normalize(e.archivo)
    if (fallo.pytest && configuracion.test(path.basename(ruta))) {
      const base = path.dirname(ruta)
      if (programas.some((p) => ProgramaComprobacion.dentro(base, p.base))) return true
      // Si no se ve la prueba, pytest también descubre pruebas en las subcarpetas de la orden.
      if (
        fallo.cwd &&
        (ProgramaComprobacion.dentro(base, fallo.cwd) ||
          (!programas.length && ProgramaComprobacion.dentro(fallo.cwd, base)))
      )
        return true
    }
    // El producto puede corregirse legítimamente después de fallar. Solo interesan sus auxiliares.
    if (ruta.endsWith(".py") && !fallo.temas.includes(ruta)) modulos.add(ruta)
  }
  return modulos.size > 0 && programas.some((p) => importa(p, modulos, fallo.pytest ? fallo.cwd : undefined))
}

function importa(p: ProgramaComprobacion.Programa, modulos: ReadonlySet<string>, cwd?: string) {
  const codigo = ProgramaComprobacion.limpio(p).replace(/\\\r?\n/g, " ")
  const raices = new Set([p.base, p.desde ?? cwd ?? p.base])
  // Los nombres pueden ser módulos o símbolos del paquete. Un alias no cambia el archivo de origen.
  for (const m of codigo.matchAll(/(?:^|[\n;])\s*(?:from\s+([\w.]+)\s+)?import\s+(\([^)]*\)|[^\n;]+)/g)) {
    const origen = m[1] ?? ""
    const puntos = /^\.+/.exec(origen)?.[0].length ?? 0
    const paquete = origen.slice(puntos)
    const nombres = m[2]!
      .replace(/[()]/g, "")
      .split(",")
      .map((n) => n.trim().split(/\s+as\s+/)[0]!)
    const bases = puntos ? [path.resolve(p.base, "../".repeat(puntos - 1))] : raices
    for (const base of bases) {
      if (paquete && modulos.has(path.join(base, paquete.replaceAll(".", "/") + ".py"))) return true
      for (const n of nombres) {
        const modulo = paquete ? paquete + "." + n : n
        const ruta = path.join(base, modulo.replaceAll(".", "/"))
        if (modulos.has(ruta + ".py") || modulos.has(path.join(ruta, "__init__.py"))) return true
        if (modulo.includes(".") && modulos.has(path.join(path.dirname(ruta), "__init__.py"))) return true
      }
    }
  }
  return false
}

export * as EntornoPrueba from "./entorno-prueba"
