import { applyPatch } from "diff"
import path from "node:path"
import { LecturasSesion } from "./lecturas"
import { esFuncion, leer, llano, locales, NOMBRE, PIEZAS } from "./lectura-programa"
import { ProgramaComprobacion } from "./programa-comprobacion"

// Conserva las dos huellas, nunca una segunda copia del archivo en la conversación.
const MAXIMO = 32 * 1024
const normal = (texto: string) => texto.replaceAll("\r\n", "\n")
const marca = (texto: string) => LecturasSesion.hash(normal(texto))
const ASERTO = /\bassert\w*\b|\bexpect\s*\(/

export const esGuion = (texto: string) =>
  texto.length <= MAXIMO && ASERTO.test(texto) && Buffer.byteLength(texto) <= MAXIMO

export function versiones(antes: string, despues: string) {
  if (!esGuion(antes) || !esGuion(despues)) return
  return { antes: marca(antes), despues: marca(despues) }
}

interface Cambio {
  fin: number
  parche: string
  creado?: string
  escritura?: { inicio: number; codigo: string }
  edicion?: { inicio: number; versiones: unknown }
}

/** Solo los parches del propio motor. La vista puede venir recortada o con otra sangría.
 * En ese caso la huella impide atribuir al guion lo que no se llegó a ejecutar. */
export function aplicar(texto: string, parche: string, despues: unknown) {
  if (typeof despues !== "string" || texto.length > MAXIMO || parche.length > MAXIMO * 3) return
  // diff puede lanzar al recibir un parche incompleto o con más de un archivo.
  try {
    const final = applyPatch(normal(texto), normal(parche))
    if (typeof final === "string" && final.length <= MAXIMO && marca(final) === despues) return final
  } catch {
    return
  }
}

/** Admite cuentas auxiliares locales. Ninguna puede contener la aserción, llamar al producto ni decidir si se prueba. */
function auxiliares(programa: ProgramaComprobacion.Programa) {
  const lectura = leer(programa)
  if (!lectura) return false
  const funciones = lectura.hechas.filter(esFuncion)
  if (!funciones.length || funciones.length > 8) return false
  return lectura.hechas.every((i) => {
    const partes = llano(i)
    if (!esFuncion(i)) return !partes.some((x) => /^(?:def|function|=>|return)$/.test(x))
    const propios = locales(i)
    const nombre = partes[1]
    if (!nombre || !NOMBRE.test(nombre) || /^assert|^expect$/.test(nombre)) return false
    return partes.every((x, j) => {
      if (/^assert|^expect$/.test(x)) return false
      if (x === ".")
        return partes[j - 1] === "Math" && /^(?:floor|ceil|round|trunc|abs|min|max)$/.test(partes[j + 1] ?? "")
      if (!NOMBRE.test(x)) return true
      if (j === 1 || propios.has(x) || partes[j - 1] === ".") return true
      return /^(?:def|function|const|let|var|return|for|Math|range|in)$/.test(x)
    })
  })
}

/** Un guion independiente debe seguir llamando al módulo editado y no exportar funcionalidad del producto. */
function contrasta(archivo: string, codigo: string, destinos: ProgramaComprobacion.Cambiado[]) {
  if (codigo.length > MAXIMO || !ASERTO.test(codigo)) return false
  const programa = { base: path.dirname(archivo), codigo, python: archivo.endsWith(".py") }
  const limpio = ProgramaComprobacion.limpio(programa)
  // Un cierre temprano, un cuerpo no invocado o una aserción condicional no prueban el recorrido.
  if (
    /\b(?:export|exports|class|exit|quit|try|catch|break|continue|if|while|lambda|isclose)\b|\|\||&&|\bmodule\s*\[/.test(
      limpio,
    )
  )
    return false
  if (/\b(?:def|function|return)\b|=>/.test(limpio) && !auxiliares(programa)) return false
  const exige = ProgramaComprobacion.exigible(programa, limpio)
  const comprueba = programa.python
    ? /(?:^|[;:])\s*assert\b/m
    : /\bassert\w*(?:\.\w+)*\s*\(|\bexpect\s*\([^;\n]*\)\s*\.\w+\s*\(/
  if (!comprueba.test(exige) || /\b(?:or\s+True|assert\s+True)\b/.test(exige)) return false
  const temas = ProgramaComprobacion.ejerce(programa, destinos, false, limpio)
  if (!temas.length) return false
  // Si la propia función calcula ambos lados de la igualdad, el éxito no aporta evidencia.
  const llamadas = destinos.flatMap((d) =>
    temas.includes(d.ruta) ? ProgramaComprobacion.llamadas(programa, d, destinos, false) : [],
  )
  return llamadas.every(({ local }) => {
    const nombre = local.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    return (
      (limpio.match(new RegExp(`(?<![\\w$])${nombre}\\s*\\(`, "g"))?.length ?? 0) < 2 ||
      !new RegExp(`(?:=|,)\\s*${nombre}\\s*\\(`).test(limpio)
    )
  })
}

/** Una escritura completa solo da una referencia si se creó aquí y no hubo operaciones mixtas o solapadas. */
export function escritas(historial: Cambio[]) {
  if (historial.length < 2 || historial.length > 32 || !historial[0]?.creado) return
  const textos: string[] = []
  let anterior = -Infinity
  for (const { escritura, fin } of historial) {
    if (!escritura || !(anterior <= escritura.inicio && escritura.inicio <= fin) || !esGuion(escritura.codigo)) return
    textos.push(escritura.codigo)
    anterior = fin
  }
  return textos
}

/** No se infiere el contenido inicial de un archivo existente ni se lee el directorio de trabajo. */
export function reconstruir(ruta: string, historial: Cambio[], destinos: ProgramaComprobacion.Cambiado[]) {
  if (historial.at(-1)?.escritura) {
    const textos = escritas(historial)
    if (textos?.every((texto) => contrasta(ruta, texto, destinos))) return textos
    return
  }
  const inicial = historial[0]?.creado
  if (inicial === undefined || historial.length > 32 || !contrasta(ruta, inicial, destinos)) return
  const textos = [inicial]
  for (let i = 1; i < historial.length; i++) {
    const { edicion, parche, fin } = historial[i]!
    if (!edicion || !(historial[i - 1]!.fin <= edicion.inicio && edicion.inicio <= fin)) return
    const firmas = edicion.versiones
    if (!firmas || typeof firmas !== "object" || !("antes" in firmas) || !("despues" in firmas)) return
    const anterior = textos[i - 1]!
    if (marca(anterior) !== firmas.antes) return
    const nuevo = aplicar(anterior, parche, firmas.despues)
    if (!nuevo || !contrasta(ruta, nuevo, destinos)) return
    textos.push(nuevo)
  }
  return textos
}

/** Solo se renombran índices de bucles a nombres libres. Nunca propiedades, cadenas ni fórmulas. */
export function renombraIndices(antes: ProgramaComprobacion.Programa, ahora: ProgramaComprobacion.Programa) {
  if (antes.python !== ahora.python || antes.base !== ahora.base) return false
  const a: string[] = antes.codigo.match(PIEZAS(antes.python)) ?? []
  const b: string[] = ahora.codigo.match(PIEZAS(ahora.python)) ?? []
  if (a.length !== b.length) return false
  const nombres = new Map<string, string>()
  for (const [i, x] of a.entries()) {
    const y = b[i]!
    if (x === y) {
      if (nombres.has(x)) return false
      continue
    }
    if (a[i - 1] === "." || a[i + 1] === ":" || a[i - 1] === "{" || a[i + 1] === "}") return false
    const declara = antes.python
      ? a[i - 1] === "for" && a[i + 1] === "in"
      : a[i - 3] === "for" && a[i - 2] === "(" && a[i - 1] === "let" && a[i + 1] === "="
    if (declara) {
      if (nombres.size >= 8 || !NOMBRE.test(x) || !NOMBRE.test(y) || a.includes(y) || b.includes(x)) return false
      if (nombres.has(x) || b.indexOf(y) !== i || a.indexOf(x) !== i) return false
      nombres.set(x, y)
    }
    if (nombres.get(x) !== y) return false
  }
  return nombres.size > 0
}

export * as VerificadorEditado from "./verificador-editado"
