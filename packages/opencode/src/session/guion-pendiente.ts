import type { SessionV1 } from "@opencode-ai/core/v1/session"
import path from "node:path"
import { CambioLogica } from "./cambio-logica"
import { cuerpoDe, esGrupo, junto, lados, leer, MAX_CODIGO, NOMBRE, plano } from "./lectura-programa"
import { OrdenShell } from "./orden-shell"
import { ProgramaAmpliado } from "./programa-ampliado"
import { ProgramaComprobacion } from "./programa-comprobacion"

interface Edicion {
  archivo: string
  parche: string
  fin: number
  creado?: string
  completo?: string
  escritura?: { codigo: string; inicio: number }
}

interface Pedido {
  pasos: readonly { info: { path: { cwd: string } }; parts: readonly SessionV1.Part[] }[]
  ediciones: readonly Edicion[]
  revertidos: ReadonlySet<string>
  deComprobar: (e: Edicion) => boolean
  comprobados: readonly (ProgramaComprobacion.Programa & { inicio: number })[]
  soloLee: (orden: string) => boolean
  nombra: (texto: string, nombre: string) => boolean
  normal: (texto: string) => string
}

const NO_LANZA =
  /^(?:read|glob|grep|list|lsp|edit|multiedit|write|apply_patch|todowrite|todoread|question|skill|webfetch|websearch)$/
/** Carga o lanza archivos sin nombrarlos. */
export const BUSCA =
  /\b(?:importlib|__import__|runpy|glob\w*|readdir\w*|listdir|scandir|iterdir|walk|subprocess|child_process|spawn\w*|exec\w*|system|popen|fork|Worker|eval|discover|loadTests\w*)\b|\b(?:import|require)\s*\(\s*(?!["'][^"'\n]*["']\s*\))/
const completo = (e: Edicion) => e.completo ?? e.escritura?.codigo ?? e.creado

/** Si una llamada recibe una flecha, solo importa el cálculo que se hace fuera de sus argumentos.
 * Una flecha que se asigna o se devuelve directamente no demuestra que se ejecute su cuerpo. */
function sinArgumentos(linea: string) {
  // Limita la profundidad posible del lector y evita interpretar flechas anidadas.
  if (linea.length > 2048 || linea.indexOf("=>") !== linea.lastIndexOf("=>")) return
  const nodos = leer({ codigo: linea, python: false })?.hechas[0]?.nodos
  if (!nodos || nodos.some((n) => n === "," || n === "?" || n === "||" || n === "&&" || n === "??")) return
  const i = nodos.findIndex((n) => esGrupo(n, "(") && n.nodos.includes("=>"))
  const nombre = nodos[i - 1]
  if (typeof nombre !== "string" || !NOMBRE.test(nombre)) return
  return nodos.map((n) => (typeof n === "string" ? n : "()")).join(" ")
}

/** Una función puede guardar la cuenta en una variable local antes de devolverla.
 * Exige una guarda sobre un parámetro al inicio y ninguna aserción de resultados. */
function devuelveVariable(parametros: string, cuerpo: string, archivo: string) {
  const lineas = cuerpo
    .split(/[;\n]/)
    .map((l) => l.trim())
    .filter(Boolean)
  const guarda = /^assert(?:\.ok)?\s*(?:\(\s*)?([A-Za-z_]\w*)\s*(?:[<>!=]=?|is\b)/.exec(lineas[0] ?? "")
  if (!guarda || !parametros.split(",").some((p) => p.trim().split(/[:=]/, 1)[0]?.trim() === guarda[1])) return false
  const calculadas = new Set<string>()
  for (const l of lineas.slice(1)) {
    if (/\b(?:assert|expect|def|class|function|lambda)\b/.test(l)) return false
    const retorno = /^return\s+([A-Za-z_]\w*)$/.exec(l)
    if (retorno) return calculadas.has(retorno[1]!)
    const asignacion = /^(?:(?:const|let|var)\s+)?([A-Za-z_]\w*)\s*([+\-*/%]?=)(?!=)/.exec(l)
    const cuenta = l.includes("=>") ? asignacion && !/\.py$/i.test(archivo) && sinArgumentos(l) : l
    if (!cuenta) return false
    if (!asignacion) continue
    const nombre = asignacion[1]!
    if (CambioLogica.nivel([cuenta], archivo) === "calculo") calculadas.add(nombre)
    else if (asignacion[2] === "=") calculadas.delete(nombre)
  }
  return false
}

/** Una guarda de entrada no contrasta el valor que calcula y devuelve la propia función.
 * Solo se decide con el archivo entero, nunca con líneas sueltas de un parche. */
export function calculaResultado(archivo: string, codigo: string) {
  if (codigo.length > MAX_CODIGO || !/\.(?:[cm]?[jt]sx?|py)$/i.test(archivo)) return false
  const texto = CambioLogica.limpiar(codigo, archivo)
  const calculo = (linea: string) => CambioLogica.nivel([linea], archivo) === "calculo"
  if (/\.py$/i.test(archivo)) {
    if (/^(?:assert\b|for\b|while\b)/m.test(texto)) return false
    // Una consola que calcula lo que imprime tampoco se comprueba con una salida anticipada.
    if (/\b(?:sys\.)?exit\s*\(/.test(texto) && texto.split("\n").some((l) => /^print\(/.test(l) && calculo(l)))
      return true
    for (const funcion of texto.split(/^def\s+\w+\s*\(/m).slice(1)) {
      const cuerpo = funcion.split(/\n(?=\S)/, 1)[0]!
      const cabecera = /^([^\n()]*)\)\s*(?:->[^:\n]+)?:[ \t]*\n/.exec(cuerpo)
      if (cabecera && devuelveVariable(cabecera[1]!, cuerpo.slice(cabecera[0].length), archivo)) return true
      if (/^[ \t]+assert\s/m.test(cuerpo) && cuerpo.split("\n").some((l) => /^\s+return\s/.test(l) && calculo(l)))
        return true
    }
    return false
  }
  const funciones = texto.matchAll(
    /\bexport\s+(?:default\s+)?(?:function\s+\w+|(?:const|let)\s+\w+\s*=)\s*\(([^()]*)\)\s*(?:=>\s*)?\{([^{}]*)\}/g,
  )
  for (const [, parametros, cuerpo] of funciones) {
    if (!cuerpo || !/\bassert(?:\.\w+)?\s*\(/.test(cuerpo)) continue
    if (devuelveVariable(parametros!, cuerpo, archivo)) return true
    if (
      cuerpo
        .split(/[;\n]/)
        .some((l) => /^\s*return\s+(?!assert\b|expect\b)/.test(l) && (calculo(l) || /\b\w+\s*\(/.test(l)))
    )
      return true
  }
  return false
}

/** Un archivo con aserciones puede ser un producto o una prueba. Si nada pudo ejecutar su
 * última lógica, en ambos casos queda pendiente. No es evidencia de éxito en sentido inverso. */
export function detectar(p: Pedido): { archivo: string; nivel: CambioLogica.Nivel }[] {
  const rutas = Map.groupBy(p.ediciones, (e) => path.normalize(e.archivo))
  const candidatas = [...rutas].filter(
    ([ruta, pasos]) =>
      !p.revertidos.has(ruta) &&
      CambioLogica.esCodigo(ruta) &&
      !CambioLogica.esPrueba(ruta) &&
      pasos.some(p.deComprobar),
  )
  if (!candidatas.length) return []

  // Cada orden se analiza una sola vez, aunque varias rutas parezcan comprobaciones.
  let ultimo = -Infinity
  let incierto = -Infinity
  const ordenes: { fin: number; orden: string }[] = []
  for (const { info, parts } of p.pasos) {
    for (const parte of parts) {
      if (parte.type === "patch" && parte.files.some((f) => !rutas.has(path.normalize(f)))) incierto = Infinity
      if (parte.type !== "tool" || NO_LANZA.test(parte.tool)) continue
      const { input, time } = { time: undefined, ...parte.state }
      const orden = typeof input?.command === "string" ? input.command : undefined
      if (orden && p.soloLee(orden) && !/\$\(|\x60|-(?:exec|execdir)\b/.test(orden)) continue
      if (!time || !("end" in time) || (parte.state.status === "completed" && parte.state.metadata?.running)) return []
      ultimo = Math.max(ultimo, time.end)
      const cwd = path.resolve(info.path.cwd, typeof input?.workdir === "string" ? input.workdir : ".")
      if (!orden || BUSCA.test(orden) || !conocida(orden, cwd, time.start, rutas, p))
        incierto = Math.max(incierto, time.end)
      else ordenes.push({ orden, fin: time.end })
    }
  }

  // Si el historial es grande o incompleto, conservar solo la regla de que no corrió nada.
  const limitado = candidatas.length > 32 || rutas.size > 128 || ordenes.length > 128
  const textos = new Map<string, string>()
  if (!limitado && ordenes.length) {
    let total = 0
    for (const [ruta, cambios] of rutas) {
      if (/\.(?:md|txt|rst)$/i.test(ruta)) continue
      const trozos = cambios.map((e) => completo(e) ?? e.parche)
      total += trozos.reduce((n, t) => n + t.length, 0)
      if (total > 1_000_000) {
        incierto = Infinity
        break
      }
      textos.set(ruta, trozos.join("\n"))
    }
  }
  return candidatas.flatMap(([archivo, historial]) => {
    const nuevo = historial[0]!.creado !== undefined
    const final = historial.at(-1)!
    if (final.fin <= ultimo && (!nuevo || limitado || final.fin <= incierto)) return []
    const cambio = ultimaLogica(archivo, historial)
    if (!cambio) return []
    if (cambio.fin > ultimo) return [{ archivo, nivel: cambio.nivel }]
    if (!nuevo || limitado || cambio.fin <= incierto) return []

    const nombres = new Set([ProgramaComprobacion.modulo(archivo), path.parse(archivo).name])
    const menciona = (texto: string) => [...nombres].some((n) => p.nombra(texto, n))
    if (ordenes.some((o) => o.fin >= cambio.fin && menciona(o.orden))) return []
    for (const [ruta, codigo] of textos) {
      if (ruta !== archivo && (BUSCA.test(codigo) || menciona(codigo))) return []
    }
    if (cubierto(archivo, final, p.comprobados)) return []
    return [{ archivo, nivel: cambio.nivel }]
  })
}

/** Solo cuentan como ajenas las órdenes directas a programas conocidos en el momento de lanzarlos.
 * Un corredor, una expansión del intérprete o una edición incompleta dejan la carga sin determinar. */
function conocida(orden: string, cwd: string, inicio: number, rutas: Map<string, Edicion[]>, p: Pedido) {
  const partes = OrdenShell.segmentos(orden).map((s) => s.texto)
  return (
    partes.length > 0 &&
    partes.every((parte, i) => {
      if (/\$\(|\x60|-(?:exec|execdir)\b/.test(parte)) return false
      if (p.soloLee(parte) || /^cd\s+\S+$/.test(parte)) return true
      const texto = p.normal(parte)
      if (!/^(?:node|nodejs|bun|python[\d.]*|py)\s/.test(texto)) return false
      const contenido = ProgramaComprobacion.enLinea(texto)
      if (/[$\x60*?[\]{}]/.test(contenido === undefined ? texto : texto.replace(contenido, ""))) return false
      if (contenido !== undefined) return true
      const archivo = /^\S+\s+(?:"([^"]+)"|'([^']+)'|([^\s"'-]\S*))/.exec(texto)
      const carpeta = ProgramaComprobacion.carpetaEfectiva(cwd, partes.slice(0, i))
      if (!archivo || carpeta === undefined) return false
      const ruta = path.resolve(carpeta, archivo[1] ?? archivo[2] ?? archivo[3]!)
      const vigente = rutas.get(ruta)?.findLast((e) => e.fin <= inicio)
      return vigente !== undefined && completo(vigente) !== undefined
    })
  )
}

function ultimaLogica(archivo: string, historial: Edicion[]) {
  let nivel: CambioLogica.Nivel | undefined
  let fin = -Infinity
  let antes: string | undefined
  for (const e of historial) {
    const despues = completo(e)
    const parche =
      antes !== undefined && despues !== undefined
        ? antes.replace(/^/gm, "-") + "\n" + despues.replace(/^/gm, "+")
        : e.parche
    antes = despues
    const visto = CambioLogica.nivel(CambioLogica.lineas(parche, archivo), archivo)
    if (!visto) continue
    if (nivel !== "calculo") nivel = visto
    fin = Math.max(fin, e.fin)
  }
  return nivel && { nivel, fin }
}

/** Un borrador que solo recorre casos y comprueba una igualdad puede quedar cubierto
 * por otra prueba posterior en la misma carpeta con todas sus exigencias. */
function cubierto(archivo: string, final: Edicion, comprobados: Pedido["comprobados"]) {
  const codigo = completo(final)
  if (!comprobados.length || !codigo || codigo.length > MAX_CODIGO || !/\.(?:[cm]?[jt]s|py)$/.test(archivo))
    return false
  const python = archivo.endsWith(".py")
  const base = path.dirname(archivo)
  const antes = { codigo, python, base }
  const limpio = ProgramaComprobacion.limpio(antes)
  if (/\b(?:export|exports|module|def|class|function|print|console|exit|return|yield|raise|throw)\b/.test(limpio))
    return false
  let cuerpo: ReturnType<typeof cuerpoDe> | undefined = leer(antes)?.hechas
  if (!cuerpo || cuerpo.length !== 1 || cuerpo[0]!.nodos[0] !== "for") return false
  for (let i = 0; i < 16 && cuerpo.length === 1 && cuerpo[0]!.nodos[0] === "for"; i++) {
    if (python && !cuerpo[0]!.nodos.includes(":")) return false
    cuerpo = cuerpoDe(cuerpo[0]!, python)
  }
  if (cuerpo.length !== 1 || !lados(cuerpo[0]!.nodos, python)) return false
  // El comparador de cobertura admite mover módulos de carpeta. Aquí dos rutas
  // distintas con el mismo nombre podrían representar productos diferentes.
  const cabecera = (texto: string) => texto.split(/^\s*for\b/m, 1)[0]!.trim()
  const origen = cabecera(codigo)
  if (!origen || !/^(?:import|from)\s/.test(origen)) return false
  return comprobados
    .slice(-16)
    .some(
      (v) =>
        v.inicio >= final.fin &&
        v.python === python &&
        v.base === base &&
        cabecera(v.codigo) === origen &&
        ProgramaAmpliado.contiene(v, antes),
    )
}

/** Acredita exclusivamente la ejecución del lanzador. La cobertura del cálculo
 * sigue requiriendo una comprobación independiente. No se consulta el disco. */
export function lanzador(p: {
  archivo: string
  cwd: string
  ediciones: readonly Edicion[]
  objetivos: readonly ProgramaComprobacion.Cambiado[]
  corrida: { orden: string; inicio: number; exit: number | null | undefined; truncada: boolean; salida: string }
  acredita: boolean
}) {
  const c = p.corrida
  if (!p.acredita || c.exit !== 0 || c.truncada || !/^(?:\(no output\))?$/.test(c.salida.trim())) return false
  const invoca = /^(?:py|python(?:\d+(?:\.\d+)*)?)\s+(?:\.\/)?([\w.-]+\.py)$/.exec(c.orden.trim())
  if (!invoca || path.resolve(p.cwd, invoca[1]!) !== p.archivo) return false
  const rutas = Map.groupBy(p.ediciones, (e) => path.normalize(e.archivo))
  const alta = rutas.get(p.archivo)
  if (alta?.length !== 1 || alta[0]!.fin > c.inicio) return false
  const codigo = alta[0]!.creado
  if (!codigo || codigo.length > 2048 || codigo !== completo(alta[0]!)) return false
  const lineas = codigo
    .trimEnd()
    .split(/\r?\n/)
    .filter((s) => s.trim())
  const cuerpo = lineas.pop()
  const bucle = lineas.pop()
  if (
    !cuerpo ||
    !bucle ||
    !/^(?:import glob(?:, *|\nimport )runpy|import runpy(?:, *|\nimport )glob)$/.test(lineas.join("\n"))
  )
    return false
  const recorre = /^for +(\w+) +in +(?:sorted\()?glob\.glob\((['"])([\w.-]+)\*([\w.-]*\.py)\2\)\)?:$/.exec(bucle)
  const llama = /^\s+runpy\.run_path\((\w+)\)$/.exec(cuerpo)
  if (!recorre || !llama || llama[1] !== recorre[1] || /^(glob|runpy)$/.test(llama[1]!)) return false
  if (bucle.includes("sorted(") !== bucle.endsWith(")):")) return false
  const prefijo = recorre[3]!
  const sufijo = recorre[4]!
  let encontrados = 0
  for (const [ruta, cambios] of rutas) {
    if (/^(?:glob|runpy)[\\/]__init__\.py$/i.test(path.relative(p.cwd, ruta))) return false
    if (path.dirname(ruta) !== p.cwd) continue
    const nombre = path.basename(ruta)
    if (/^(?:glob|runpy|sitecustomize|usercustomize)\.py$/i.test(nombre)) return false
    if (!nombre.startsWith(prefijo) || !nombre.endsWith(sufijo) || nombre.length < prefijo.length + sufijo.length)
      continue
    const e = cambios[0]!
    if (++encontrados > 32 || cambios.length !== 1 || e.fin > c.inicio || ruta === p.archivo) return false
    if (!e.creado || e.creado !== completo(e) || e.creado.length > MAX_CODIGO) return false
    // El guion importó una función del producto y la comparó en un recorrido no vacío.
    const origen = /^from (\w+) import (\w+)\r?\n/.exec(e.creado)
    if (!origen || origen[2] === "range" || /;|\\\r?\n/.test(e.creado)) return false
    const modulo = path.join(p.cwd, origen[1] + ".py")
    if (modulo === p.archivo || !p.objetivos.some((o) => o.ruta === modulo)) return false
    const lectura = leer({ codigo: e.creado, python: true })
    if (!lectura || lectura.carga.size !== 1) return false
    let bloque = lectura.hechas
    const indices = new Set<string>()
    while (bloque.length === 1 && bloque[0]!.nodos[0] === "for") {
      const rango = /^for (\w+) in range \( (\d+)(?: , (\d+))? \) :$/.exec(junto(bloque[0]!.nodos))
      if (!rango || rango[1] === origen[2] || rango[1] === "range" || indices.has(rango[1]!)) return false
      const inicio = rango[3] === undefined ? 0 : Number(rango[2])
      const fin = Number(rango[3] ?? rango[2])
      if (!Number.isSafeInteger(fin) || fin <= inicio) return false
      indices.add(rango[1]!)
      bloque = bloque[0]!.cuerpo
    }
    if (!indices.size || bloque.length !== 1 || bloque[0]!.cuerpo.length) return false
    const [llamada, cuenta] = lados(bloque[0]!.nodos, true) ?? []
    if (!llamada || llamada.length !== 2 || llamada[0] !== origen[2] || !esGrupo(llamada[1], "(") || !cuenta)
      return false
    const args = llamada[1].nodos
    const referencia = plano(cuenta)
    if (args.some((x) => x !== "," && !indices.has(String(x)))) return false
    if (referencia.some((x) => !indices.has(x) && !/^(?:\d+|[-+*/%()])$/.test(x))) return false
    if (![...indices].every((i) => args.includes(i) && referencia.includes(i))) return false
  }
  return encontrados > 0
}

export * as GuionPendiente from "./guion-pendiente"
