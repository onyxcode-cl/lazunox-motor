import { applyPatch } from "diff"
import path from "node:path"
import { LecturasSesion } from "./lecturas"
import {
  esFuncion,
  esGrupo,
  junto,
  lados,
  leer,
  llano,
  locales,
  NOMBRE,
  PIEZAS,
  plano,
  trozos,
} from "./lectura-programa"
import type { Instruccion, Nodo } from "./lectura-programa"
import { ProgramaComprobacion } from "./programa-comprobacion"

// Conserva las dos huellas, nunca una segunda copia del archivo en la conversación.
const MAXIMO = 32 * 1024
const normal = (texto: string) => texto.replaceAll("\r\n", "\n")
const marca = (texto: string) => LecturasSesion.hash(normal(texto))
const ASERTO = /\bassert\w*\b|\bexpect\s*\(/
// Guardar huellas no acredita el guion. La comparación que activa el raise se valida en barrido.
const GUARDA = /^[ \t]*raise[ \t]+(?:AssertionError|SystemExit)[ \t]*\(/m

export const esGuion = (texto: string) =>
  texto.length <= MAXIMO && (ASERTO.test(texto) || GUARDA.test(texto)) && Buffer.byteLength(texto) <= MAXIMO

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

function editarConHuellas(antes: string, parche: string, firmas: unknown) {
  if (!firmas || typeof firmas !== "object" || !("antes" in firmas) || !("despues" in firmas)) return
  if (marca(antes) !== firmas.antes) return
  return aplicar(antes, parche, firmas.despues)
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
    if (!ASERTO.test(escritura.codigo)) return
    textos.push(escritura.codigo)
    anterior = fin
  }
  return textos
}

/** Dos versiones completas de un guion Python nuevo. Se permite ampliar el recorrido de
 * la misma igualdad o reparar una cuenta local que no llegó a producir un valor. */
export function reparacion(
  ruta: string,
  historial: Cambio[],
  destinos: ProgramaComprobacion.Cambiado[],
  ejecuciones: readonly { inicio: number; exit?: number | null; salida: string; id: string }[],
): { textos: string[]; ignorar?: string } | undefined {
  if (!ruta.endsWith(".py") || historial.length !== 2 || !ejecuciones.length || ejecuciones.length > 32) return
  const [alta, fin] = historial
  if (!alta?.escritura || !fin || !alta.creado || alta.creado !== alta.escritura.codigo) return
  if (fin.creado !== undefined || alta.edicion || !!fin.edicion === !!fin.escritura) return
  const cambio = fin.escritura ?? fin.edicion
  if (!cambio || !(alta.escritura.inicio <= alta.fin && alta.fin <= cambio.inicio && cambio.inicio <= fin.fin)) return
  const ultima = ejecuciones.at(-1)!
  const previa = ejecuciones.length > 1 ? ejecuciones[0] : undefined
  if (ultima.exit !== 0 || !(ultima.inicio >= fin.fin)) return
  if (previa && !(alta.fin <= previa.inicio && previa.inicio < cambio.inicio)) return
  if (!esGuion(alta.creado)) return
  const nuevo = "codigo" in cambio ? cambio.codigo : editarConHuellas(alta.creado, fin.parche, cambio.versiones)
  if (!nuevo || !esGuion(nuevo)) return
  const textos = [alta.creado, nuevo]
  const ahora = barrido(nuevo)
  if (!ahora) return
  const otros = destinos.filter((d) => path.normalize(d.ruta) !== path.normalize(ruta))
  const error = previa?.exit === 1 ? errorDeReferencia(ruta, previa.salida) : undefined
  if (previa && error?.nombre) {
    // Una única errata del índice en la referencia. Todo lo demás, incluida la
    // aserción y sus casos, debe coincidir byte por byte con el guion validado.
    if (ahora.guarda || error.linea !== ahora.linea || !contrasta(ruta, nuevo, otros)) return
    if (new Set(ejecuciones.map((e) => e.id)).size !== ejecuciones.length) return
    if (ejecuciones.slice(1).some((e) => e.exit !== 0 || !(e.inicio >= fin.fin))) return
    const original = normal(alta.creado)
    const linea = original.split("\n")[error.linea - 1]
    if (!linea || linea.trim() !== error.fuente || !linea.split(/\b/).includes(error.nombre)) return
    const tokens = original.split(/\b/)
    const i = tokens.indexOf(error.nombre)
    if (i < 0 || tokens.lastIndexOf(error.nombre) !== i) return
    // Solo una letra repetida por error. No se infieren operandos arbitrarios.
    const indice = error.nombre.replace(/(\w)\1/, "$1")
    if (!ahora.indices.has(indice) || (error.sugerencia && error.sugerencia !== indice)) return
    tokens[i] = indice
    if (tokens.join("") !== normal(nuevo)) return
    return { textos, ignorar: previa.id }
  }
  if (ejecuciones.length > 2) return
  const antes = barrido(alta.creado)
  if (!antes || antes.firma !== ahora.firma) return
  if (antes.guarda) {
    const programa = { base: path.dirname(ruta), python: true, codigo: alta.creado }
    if (previa?.exit !== 0 || !ProgramaComprobacion.ejerce(programa, otros, false).length) return
  } else if (!contrasta(ruta, alta.creado, otros)) return
  if (ahora.guarda) {
    if ((previa && previa.exit !== 0) || antes.cuenta !== ahora.cuenta) return
    if (antes.topes.some((tope, i) => !(ahora.topes[i]! >= tope))) return
    return { textos }
  }
  if (antes.guarda || antes.topes.some((tope, i) => ahora.topes[i] !== tope)) return
  if (previa?.exit !== 1 || previa.id === ultima.id || antes.cuenta === ahora.cuenta) return
  if (!error || error.linea !== antes.linea || error.fuente !== antes.fuente) return
  return { textos, ignorar: previa.id }
}

// Un solo marco, de este guion y justo en la cuenta independiente. Un error de la función,
// una aserción, otra traza o una salida recortada no autorizan descartar el fallo.
function errorDeReferencia(ruta: string, texto: string) {
  const salida = normal(texto)
    .trim()
    .replace(/\n+<shell_metadata>\nExit code: 1\n<\/shell_metadata>$/, "")
  const traza =
    /^Traceback \(most recent call last\):\n +File "([^"\n]+)", line (\d+), in <module>\n +([^\n]+)\n(?:[ ~^]+\n)?(?:TypeError: [^\n]+|NameError: name '([A-Za-z_]\w*)' is not defined(?:\. Did you mean: '(\w+)'\?)?)$/.exec(
      salida,
    )
  if (!traza || !path.isAbsolute(traza[1]!) || path.normalize(traza[1]!) !== path.normalize(ruta)) return
  if (/AssertionError/.test(salida)) return
  return { linea: Number(traza[2]), fuente: traza[3]!.trim(), nombre: traza[4], sugerencia: traza[5] }
}

/** El guion importa una función, recorre rangos literales, calcula la referencia con
 * los índices y compara la llamada directa. No acepta otras acciones ni ramas. */
function barrido(codigo: string) {
  const lineas = normal(codigo)
    .split("\n")
    .map((s, i) => ({ texto: s.trim(), linea: i + 1 }))
    .filter((l) => l.texto)
  const origen = /^from ([\w.]+) import (\w+)(?: as (\w+))?$/.exec(lineas[0]?.texto ?? "")
  if (!origen || lineas.length > 16 || /;|\\\n/.test(codigo)) return
  const nombre = origen[3] ?? origen[2]!
  if (/^(?:range|int|str|float|abs|round|SystemExit|AssertionError)$/.test(nombre)) return
  const lectura = leer({ codigo, python: true })
  if (!lectura) return
  let cuerpo: Instruccion[] = lectura.hechas
  const indices = new Set<string>()
  const firma = [origen[0]]
  const topes: number[] = []
  while (cuerpo.length === 1 && cuerpo[0]!.nodos[0] === "for") {
    const i = cuerpo[0]!
    const indice = i.nodos[1]
    if (typeof indice !== "string" || !NOMBRE.test(indice) || indices.has(indice) || indice === nombre) return
    const rango = /^for \w+ in range \( (\d+)(?: , (\d+))?(?: , (\d+))? \) :$/.exec(junto(i.nodos))
    if (!rango) return
    // Con el mismo inicio y el mismo paso positivo, subir el tope solo añade casos.
    const inicio = rango[2] === undefined ? 0 : Number(rango[1])
    const tope = Number(rango[2] ?? rango[1])
    const paso = Number(rango[3] ?? 1)
    if (![inicio, tope, paso].every(Number.isSafeInteger) || paso < 1 || tope <= inicio) return
    indices.add(indice)
    firma.push(indice, String(inicio), String(paso))
    topes.push(tope)
    cuerpo = i.cuerpo
  }
  if (!indices.size || cuerpo.length !== 2) return
  const asigna = cuerpo[0]!
  const prueba = cuerpo[1]!
  const ref = asigna.nodos[0]
  if (typeof ref !== "string" || !NOMBRE.test(ref) || ref === nombre || indices.has(ref)) return
  if (asigna.nodos[1] !== "=" || asigna.cuerpo.length) return
  const cuenta = plano(asigna.nodos.slice(2))
  if (cuenta.some((x) => !indices.has(x) && !/^(?:\d+|[-+*/%()]|int|str|float|abs|round)$/.test(x))) return
  if (![...indices].every((x) => cuenta.includes(x))) return
  const guarda = prueba.nodos[0] === "if"
  if (lineas.length !== indices.size + (guarda ? 4 : 3)) return
  const fuente = lineas[indices.size + 1]!
  if (guarda) {
    if (prueba.cuerpo.length !== 1 || prueba.nodos.at(-1) !== ":" || prueba.nodos[3] !== "!=") return
    const error = prueba.cuerpo[0]!
    if (error.cuerpo.length || error.nodos[0] !== "raise" || error.nodos.length !== 3) return
    const datos = error.nodos[2]
    if (!esGrupo(datos, "(")) return
    if (error.nodos[1] !== "SystemExit" && error.nodos[1] !== "AssertionError") return
    if (!mensajeSeguro(datos.nodos, indices, error.nodos[1] === "SystemExit")) return
  } else {
    if (prueba.cuerpo.length || prueba.nodos[0] !== "assert") return
    const mensaje = prueba.nodos.indexOf(",")
    if (mensaje !== -1 && !mensajeSeguro(prueba.nodos.slice(mensaje + 1), indices, false)) return
  }
  const par = guarda ? [prueba.nodos.slice(1, 3), prueba.nodos.slice(4, -1)] : lados(prueba.nodos, true)
  if (!par || par[0]?.length !== 2 || par[0][0] !== nombre || par[1]?.length !== 1 || par[1][0] !== ref) return
  const args = par[0][1]
  if (!esGrupo(args, "(") || !trozos(args.nodos).every((a) => a.length === 1 && indices.has(String(a[0])))) return
  if (![...indices].every((i) => args.nodos.includes(i))) return
  firma.push(ref, junto(par[0]))
  return {
    firma: JSON.stringify(firma),
    indices,
    topes,
    cuenta: cuenta.join(" "),
    guarda,
    fuente: fuente.texto,
    linea: fuente.linea,
  }
}

/** El mensaje también se ejecuta al fallar. No puede provocar una salida exitosa. */
function mensajeSeguro(nodos: readonly Nodo[], indices: Set<string>, salida: boolean) {
  if (salida && /^[1-9]\d?$/.test(junto(nodos))) return true
  const texto = nodos.at(-1)
  if (typeof texto === "string" && /^(?:'[^']+'|"[^"]+")$/.test(texto)) {
    if (nodos.length === 1) return true
    return nodos.length === 2 && nodos[0] === "f" && !/[{}]/.test(texto.replace(/\{\w+\}/g, ""))
  }
  if (salida) return false
  return plano(nodos).every((x) => indices.has(x) || /^[(),]$/.test(x))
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
    const nuevo = editarConHuellas(textos[i - 1]!, parche, edicion.versiones)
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
