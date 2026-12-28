import { guionPrincipal } from "./guion-principal"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import path from "node:path"
import { AsercionesActivas } from "./aserciones-activas"
import { CambioLogica } from "./cambio-logica"
import { Continuidad } from "./continuidad"
import { EntornoPrueba } from "./entorno-prueba"
import { GuionPendiente } from "./guion-pendiente"
import { VIGENCIA } from "./vigencia-edicion"
import { writtenFiles } from "./todo-files"
import { EstadoGuion } from "@/tool/shell/estado-guion"
import { OrdenShell } from "./orden-shell"
import { ProgramaAmpliado } from "./programa-ampliado"
import { ProgramaComprobacion } from "./programa-comprobacion"
import { PruebasElegidas } from "./pruebas-elegidas"
import { ValorEsperado } from "./valor-esperado"
import { VariedadCasos } from "./variedad-casos"
import { VerificadorEditado } from "./verificador-editado"
import { VerificadorNuevo } from "./verificador-nuevo"

/** Marca del aviso. Queda en el historial guardado: reiniciar o compactar no da otra oportunidad. */
export const MARCA = "lazunox_comprobacion"
export const activo = (env: NodeJS.ProcessEnv = process.env) => env.LAZUNOX_COMPROBACION !== "0"

/** `pedir`: falta comprobar. `contraejemplo`: se vio un fallo y la versión final no lo ha superado. Una vez cada uno por pedido. */
export type Aviso = "pedir" | "contraejemplo"

export type Estado =
  | "no_aplica"
  | "suficiente"
  /** Nada posterior al último cambio, o solo las pruebas que ya existían. */
  | "ninguna"
  /** Hubo una comprobación, pero no permite confirmar el resultado. */
  | "insuficiente"
  /** La comprobación es de una versión anterior del código. */
  | "anterior"
  /** La última comprobación no confirma lo que se exigía antes. */
  | "por_confirmar"
  | "fallida"

export interface Resultado {
  estado: Estado
  nivel?: CambioLogica.Nivel
  archivos: string[]
  rutas: string[]
  /** La última comprobación que se ejecutó encontró una diferencia, aunque después se editara. */
  fallo: boolean
  /** Por qué no basta la comprobación hecha. */
  motivo?: "copia" | "casos" | "contraste" | "salida" | "arranque" | "sueltas" | "inactiva" | "version"
  /** La comprobación vale, pero no se puede asegurar que combine bien las entradas. No retiene el cierre. */
  corta?: boolean
  /** Funciones que llamaba la comprobación que sigue fallando. */
  funciones?: string[]
  /**
   * Después de ese fallo se comprobó la versión final sin resolverlo: no consta que repita aquella, no se ve si falló, no arrancó, o es la misma
   * con otro valor esperado y el mismo código. En ese último caso repetir cualquiera de las dos daría lo mismo: falta saber cuál tenía razón.
   * `cambiado`: se editó el código y pasó otra que ya no exige lo mismo. No se pide nada más, pero la persona se entera.
   */
  otra?: "distinta" | "tapada" | "arranque" | "esperado" | "cambiado"
  /** Cambiaron el cálculo y la referencia entre dos comprobaciones que pasaron. */
  criteriosCambiados?: string[]
  /** Una aserción falló y luego se cambió su referencia sin volver a acreditar la original. */
  referenciasPendientes?: string[]
  /** Rutas de los guiones debilitados antes de correr. No hay dos éxitos que comparar. */
  pruebasDebilitadas?: string[]
  /** Guion con lógica propia cuya última versión quedó sin ejecutar al cerrar. */
  sinLanzar?: boolean
  /** Con `esperado`: la orden que falló llevaba también las pruebas del proyecto, y no consta que pasaran. */
  suite?: boolean
  /** Lo único que corrió sobre la versión final, si no llega a ser una comprobación del cambio. */
  posterior?: "proyecto" | "mirada" | "junto"
  /** Archivos que cambiaron después de la última comprobación. */
  editados?: string[]
  /** Criterio de todo el grupo pendiente si algún archivo necesita su primera prueba. Solo orienta el aviso. */
  primeraPrueba?: CambioLogica.Nivel
  /** Otros cálculos aún sin comprobar cuando hay una discrepancia pendiente. */
  sinCubrir?: string[]
  /** Línea del código que la comprobación repite. */
  formula?: string
  /** Última orden que llamó a lo cambiado. Distingue una comprobación nueva de volver a mirar lo mismo. */
  contraste?: string
}

/**
 * Parches ya leídos: entre dos instantáneas el resultado no cambia. Vive lo que dura una ejecución del bucle, así que cancelar, fallar o
 * agotar el presupuesto la libera, y un pedido nuevo empieza de cero.
 */
export function leidos() {
  const parches = new Map<string, { patch: string; binary: boolean; fallo?: boolean }>()
  let actual: string | undefined
  return {
    de(pedido: string | undefined) {
      if (pedido !== actual) parches.clear()
      actual = pedido
      return parches
    },
  }
}
export type Leidos = ReturnType<typeof leidos>

/** Contenido que las herramientas no guardan: lo aporta quien tiene las instantáneas de cada paso. */
export type Parches = ReadonlyMap<string, string>
export const clave = (messageID: string, archivo: string) => `${messageID}\n${path.normalize(archivo)}`

/** El programa sin comillas, carpeta ni extensión: vale igual `node`, `"C:\\…\\node.exe"` o una ruta absoluta. */
const normal = (texto: string) =>
  texto
    .replace(
      /^(?:"(?:[^"]*[\\/])?([^"\\/]+)"|'(?:[^']*[\\/])?([^'\\/]+)'|(?:[^\s"'\\/]*[\\/])+([^\s"'\\/]+))(?=\s|$)/,
      (_, a, b, c) => a ?? b ?? c,
    )
    .replace(/^(\S+)\.exe(?=\s|$)/i, "$1")
const INTERPRETE =
  /^(?:\$\{?\w*(?:PYTHON|NODE|BUN|RUBY)\w*\}?|node|nodejs|bun|deno|tsx|ts-node|python[\d.]*|py|ruby|php|perl|Rscript|lua|julia|elixir|swift|go|cargo|dotnet|java|kotlin|scala|dart|make|npm|pnpm|yarn|pytest|jest|vitest|mocha|phpunit|rspec|gradlew?|mvn)(?=\s|$)/
const CORREDOR =
  /^(?:(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?test\S*|(?:go|cargo|dotnet|deno|swift|dart|mix|gradlew?|mvn|make)\s+(?:\S+\s+)*test\S*|node\s+(?:\S+\s+)*--test\S*|(?:\S*python[\d.]*|py)\s+-m\s+(?:pytest|unittest)|pytest|jest|vitest|mocha|phpunit|rspec)(?=\s|$)/i
/** Revisa la sintaxis, compila o lista, pero no llega a llamar a la lógica. */
const NO_EJERCE =
  /^(?:node|nodejs)\s+(?:\S+\s+)*(?:--check|-c)\b|^(?:php\s+-l|(?:ruby|perl)\s+(?:-\w*c))\b|^(?:python[\d.]*|py)\s+-m\s+(?:py_compile|compileall|json\.tool|pip|venv)\b|^(?:bun|deno)\s+(?:build|check|lint|fmt|install|add|x)\b|^(?:go|cargo|dotnet|swift)\s+(?:build|check|vet|fmt|clippy|mod|get|add|restore|install)\b|^(?:npm|pnpm|yarn|make|gradlew?|mvn)\b(?!.*\btest)|\s(?:-h|--(?:help|version|collect-only|dry-run|list|listTests|showConfig|no-run))(?=\s|$)/i
/** El programa no llegó a comparar: no cargó, no encontró algo o se escribió mal. */
const NO_CARGA =
  /\b(?:SyntaxError|IndentationError|ModuleNotFoundError|ERR_MODULE_NOT_FOUND)\b|Cannot find (?:module|package)|command not found|missing script|no tests? (?:found|ran|files)|No such file or directory|^(?:\S*[\\/])?node(?:\.exe)?: .*(?:bad option|requires an argument|not allowed)/im
/** Es la propia shell la que dice que no pudo lanzar la orden. */
const NO_LANZA =
  /^(?:\S*[\\/])?-?(?:zsh|bash|sh|dash|ksh|ash|env)(?:\.exe)?:.*(?:here.?document|permission denied|operation not permitted|not found|no such file|no matches found|no space left|read-only file system|too many open files|argument list too long|resource temporarily unavailable|cannot (?:fork|execute|create)|can't create|bad interpreter|exec format error|unmatched|(?:parse|syntax) error|unexpected (?:EOF|end of file))|\b(?:CommandNotFoundException|PSSecurityException)\b|is not recognized as an internal or external command/im
/** Una comparación que falló de verdad manda, aunque el texto comparado se parezca a un error de arranque. */
const COMPARO =
  /\bERR_ASSERTION\b|^\W*(?:[\w.]+\.)?Assertion(?:Failed)?Error(?=:|\s*$)|\bassertion\b.{0,200}\bfailed\b|^\s*--- FAIL\b|\bpanicked at\b|^\W*Expected\b[\s\S]{0,2000}?^\W*(?:Received|Actual)\b/im
/** Lo que una shell avisa sin dejar de ejecutar, como un idioma que no está instalado. */
const AVISA = /^.*\bwarning: .*$/gim
/** Por convención de las shells: 126, no se pudo ejecutar; 127, no se encontró. */
const noArranca = (exit: number, salida: string) => {
  if (COMPARO.test(salida)) return false
  const dicho = salida.replace(AVISA, "")
  return exit === 126 || exit === 127 || NO_CARGA.test(dicho) || NO_LANZA.test(dicho)
}
/** Termina con error si algo no coincide. Imprimir valores deja la comparación sin hacer. */
const CONTRASTA =
  /\bassert\w*\b|\bexpect\s*\(|\bthrow\b|\braise\b|\bpanic!?\s*\(|\bt\.(?:Fatal|Error)\w*\(|\b(?:process\.exit|sys\.exit|os\.Exit|System\.exit|exit)\s*\(\s*(?!0?\s*\))|\bexitCode\s*=\s*(?!0\b)|\bdie\b/
const RECORRE =
  /\bfor\b|\bwhile\b|\.(?:forEach|map|every|some|flatMap|each|times|upto|step)\b|\brange\s*\(|\bArray\.from\b|\b(?:it|test|describe)\.each\b|parametrize|\bfc\.(?:assert|property)\b|@given\b|\bquick\w*check\b/i
/** Los casos escritos uno a uno bastan cuando son bastantes. */
const CASOS = 8
const ESCRIBE =
  />|\btee\b|\bsed\s+(?:-\S+\s+)*-i|\b(?:mv|cp|rm|patch|install)\b|--(?:write|fix)\b|\bgit\s+(?:apply|checkout|restore|stash|reset|revert)\b|write|open\(/i

/** Conserva las redirecciones después del delimitador. Un texto entre comillas no aporta operadores.
 * Para comprobar destinos, guarda cada literal aparte, sin unirlo a las palabras que lo rodean. */
const cabecera = (texto: string, literales?: string[]) =>
  texto
    .replace(/(<<-?\s*["']?[\w.-]+[^\n]*)\n[\s\S]*$/, "$1")
    .replace(/"(?:\\[\s\S]|[^"\\])*"|'[^']*'/g, (valor) =>
      literales ? `"${literales.push(valor.slice(1, -1)) - 1}"` : '""',
    )

/** Una flecha o una comparación dentro del programa no es una redirección, salvo que el programa sea otra orden de shell. */
const escribe = (texto: string) => {
  const orden = /^(?:\S*\/)?(?:sh|bash|zsh|dash|ksh|eval)(?=\s|$)/.test(texto) ? texto : cabecera(texto)
  return (
    ESCRIBE.test(texto.replaceAll(">", "")) || />/.test(orden.replace(/(?:\d|&)?>&\d|(?:\d|&)?>>?\s*\/dev\/null/g, ""))
  )
}

const soloLee = (orden: string) =>
  OrdenShell.segmentos(orden).every(
    (s) => OrdenShell.LEE.test(s.texto) && !/>/.test(s.texto.replace(/\d?>&\d|\d?>>?\s*\/dev\/null/g, "")),
  )
/** Puede dejar otro archivo donde estaba el que se probó, o esperar a que otro lo haga. */
const repone = (texto: string) =>
  OrdenShell.lanzaOtro(texto) ||
  /^(?:cp|mv|rm|tee|sleep|wait)(?=\s|$)/.test(texto) ||
  />\s*[^&\s]/.test(cabecera(texto))
/** Se cargan solos y pueden cambiar qué módulo importa una prueba de Python. */
const PREPARA = /^(?:conftest\.py|(?:site|user)customize\.py|pytest\.ini|tox\.ini|setup\.cfg|pyproject\.toml)$/
/** La propia prueba puede poner otra cosa en lugar del módulo. */
const SUPLE = /\bsys\s*\.\s*(?:modules|path)\b|\bimportlib\b|\bmonkeypatch\b|\bpatch\b|\bmock\b/
const palabrasDe = (texto: string) =>
  [...texto.replace(/<<[\s\S]*$/, "").matchAll(/"([^"]*)"|'([^']*)'|([^\s"']+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!)

const SALIDA_INICIAL = /^(?:\d*|&)>/

/** Solo para identificar el programa. El segmento original sigue indicando la escritura, el entorno y si se vio el fallo. */
function programaDelSegmento(texto: string, cwd: string, tocados: readonly string[]) {
  const inicial = SALIDA_INICIAL.test(texto)
  const salida =
    inicial && /^[12]?>>?[ \t]*(?:[\p{L}\p{N}_./+,-]+|"[^"\n]+"|'[^'\n]+')[ \t]+(?=[\w./+-]+(?:[ \t]|$))/u.exec(texto)
  if (inicial && !salida) return
  const programa = normal(salida ? texto.slice(salida[0].length) : texto)
  if (inicial && (!INTERPRETE.test(programa) || CORREDOR.test(programa) || escribe(programa))) return
  if (!texto.includes(">")) return { texto: programa, redirigido: false }
  // La shell abre cada destino antes de ejecutar. Un cero con el guion o sus datos vacíos no demuestra nada.
  // Solo un 2 separado del argumento designa stderr. En «caso2>log» el 2 es parte de la palabra.
  const literales: string[] = []
  const destinos = [...cabecera(texto, literales).matchAll(/((?:^|\s)2)?>>?[ \t]*([^\s<>]*)/g)]
  if (!destinos.length) return { texto: programa, redirigido: false }
  // Una sustitución puede escribir en otro archivo al expandir los argumentos.
  if (/\$\(|`|\\["']/.test(texto.split("\n", 1)[0]!)) return
  const guion = guionPrincipal(palabrasDe(programa), false)
  const salidas = new Set<string>()
  for (const [, , rutaSalida] of destinos) {
    if (/^&\d+$/.test(rutaSalida!)) continue
    const cita = /^"(\d+)"$/.exec(rutaSalida!)
    const destino = cita ? literales[Number(cita[1])] : rutaSalida
    if (!destino || !/^[\p{L}\p{N}_./+, -]+$/u.test(destino) || CambioLogica.extensionDeCodigo(destino)) return
    if (guion && path.basename(guion).toLowerCase() === path.basename(destino).toLowerCase()) return
    const ruta = path.resolve(cwd, destino).toLowerCase()
    if (tocados.some((archivo) => archivo.toLowerCase() === ruta)) return
    salidas.add(ruta)
  }
  if (
    salidas.size &&
    OrdenShell.archivos(texto)
      .palabras.slice(1)
      .some((p) => p.length <= 4096 && salidas.has(path.resolve(cwd, p).toLowerCase()))
  )
    return
  // Aun al redirigir solo errores hay que validar los archivos. Si se combinan descriptores
  // con destinos de archivo, no atribuir al programa la salida que pueda provenir de otra orden.
  const redirigido = salidas.size > 0 && destinos.some((m) => !m[1])
  return { texto: programa, redirigido, salidas }
}

const escapar = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const nombra = (texto: string, nombre: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}_])${escapar(nombre)}(?![\\p{L}\\p{N}_])`, "u").test(texto)
interface Edicion {
  archivo: string
  parche: string
  /** Parte que detectó otra versión. El parche de origen no describe su texto. */
  observacion?: string
  /** Solo las herramientas de edición directa dan el intervalo de ese cambio. */
  inicio?: number
  fin: number
  /** `write` deja el archivo entero: lo que hubiera antes ya no está. */
  completo?: string
  creado?: string
  escritura?: { inicio: number; codigo: string }
  edicion?: { inicio: number; versiones: unknown }
  /** Orden de shell que lo escribió: puede llevar la comprobación detrás. */
  parte?: string
}

function deHerramienta(part: SessionV1.ToolPart, cwd: string, messageID: string, parches: Parches): Edicion[] {
  if (part.state.status !== "completed") return []
  const { input, metadata, time } = part.state
  const edicion = (archivo: unknown, parche: unknown, completo?: string) =>
    typeof archivo === "string" && typeof parche === "string"
      ? [{ archivo: path.resolve(cwd, archivo), parche, inicio: time.start, fin: time.end, completo }]
      : []
  if (part.tool === "apply_patch" && Array.isArray(metadata?.files))
    return metadata.files.flatMap((f: Record<string, unknown>) =>
      edicion(f?.movePath ?? f?.filePath, f?.patch).map((e) => ({
        ...e,
        creado: f.type === "add" && f.creado ? VerificadorEditado.aplicar("", e.parche, f.creado) : undefined,
        edicion: f.type === "update" && f.versiones ? { inicio: time.start, versiones: f.versiones } : undefined,
      })),
    )
  if (part.tool === "write" && typeof input?.filePath === "string" && typeof input.content === "string") {
    const parche = parches.get(clave(messageID, path.resolve(cwd, input.filePath)))
    const escritura = { inicio: time.start, codigo: input.content }
    const creado = metadata?.exists === false ? escritura.codigo : undefined
    return edicion(
      input.filePath,
      parche ?? input.content.replace(/^/gm, "+"),
      parche === undefined ? input.content : undefined,
    ).map((e) => ({ ...e, creado, escritura }))
  }
  if (part.tool === "edit" || part.tool === "multiedit") {
    const cambios = edicion(input?.filePath, metadata?.filediff?.patch ?? metadata?.diff)
    if (part.tool !== "edit" || !metadata?.versiones) return cambios
    return cambios.map((e) => ({ ...e, edicion: { inicio: time.start, versiones: metadata.versiones } }))
  }
  return []
}

/** Turnos del asistente desde el último pedido de la persona. */
function turno(messages: readonly SessionV1.WithParts[]) {
  const inicio = messages.findLastIndex(Continuidad.pedidoReal)
  if (inicio === -1) return []
  const pedidos = new Set<string>()
  return messages.slice(inicio).flatMap((m) => {
    if (m.info.role === "user") pedidos.add(m.info.id)
    return m.info.role === "assistant" && pedidos.has(m.info.parentID) ? [{ info: m.info, parts: m.parts }] : []
  })
}

/** Archivos de código cuyo cambio solo está en las instantáneas: los escribió una orden, un ayudante o `write` sobre uno que ya existía. */
export function porResolver(messages: readonly SessionV1.WithParts[]) {
  return turno(messages).flatMap(({ info, parts }) => {
    const desde = parts.find((p) => p.type === "step-start")?.snapshot
    const hasta = parts.findLast((p) => p.type === "step-finish")?.snapshot
    if (!desde || !hasta) return []
    const archivos = [...new Set(parts.flatMap((p) => (p.type === "patch" ? p.files : [])))].filter((f) =>
      CambioLogica.esCodigo(f),
    )
    if (!archivos.length) return []
    const conParche = new Set(
      parts.flatMap((p) =>
        p.type === "tool" && p.tool !== "write"
          ? deHerramienta(p, info.path.cwd, info.id, new Map()).map((e) => path.normalize(e.archivo))
          : [],
      ),
    )
    return archivos
      .filter((f) => !conParche.has(path.normalize(f)))
      .map((archivo) => ({
        messageID: info.id,
        archivo,
        desde,
        hasta,
        /** `write` guardó el contenido entero: sin leer el disco ya se sabe lo máximo que pudo cambiar. */
        conocido: parts.some(
          (p) =>
            p.type === "tool" &&
            p.tool === "write" &&
            deHerramienta(p, info.path.cwd, info.id, new Map()).some(
              (e) => path.normalize(e.archivo) === path.normalize(archivo),
            ),
        ),
      }))
  })
}

/** Instantáneas del primer y el último paso del pedido, y los archivos que se vieron cambiar entre medio. */
export function extremos(messages: readonly SessionV1.WithParts[]) {
  const partes = turno(messages).flatMap((m) => m.parts)
  return {
    desde: partes.flatMap((p) => (p.type === "step-start" && p.snapshot ? [p.snapshot] : []))[0],
    hasta: partes.flatMap((p) => (p.type === "step-finish" && p.snapshot ? [p.snapshot] : [])).at(-1),
    vistos: new Set(partes.flatMap((p) => (p.type === "patch" ? p.files.map((f) => path.normalize(f)) : []))),
  }
}

type Observada = { orden: string } & Pick<EstadoGuion.Version, "version" | "datos" | "vacios">

/**
 * Compara lo que cambió en el pedido con lo que se ejecutó DESPUÉS del último cambio. Solo hechos: lo que diga la respuesta no cuenta.
 * `revertidos` son archivos que quedaron como estaban antes del pedido.
 */
export function resumir(
  messages: readonly SessionV1.WithParts[],
  parches: Parches = new Map(),
  revertidos: ReadonlySet<string> = new Set(),
  fase: "paso" | "cierre" = "cierre",
): Resultado {
  const pasos = turno(messages)
  const ajenos = new Set<string>()
  const intactos = new Map<string, Set<string>>()
  let visibles = new Map<string, number>()
  const sinCambioVisible = new Map<string, (ruta: string) => boolean>()
  /** Archivos editados de los que consta, por orden, si alguien los volvió a escribir mientras corría. */
  const durante = new Map<string, Map<string, Pick<EstadoGuion.Version, "igual" | "inicio" | "citados">>>()
  const medir = (orden: string, archivo: string, igual: boolean, mas: { inicio?: false; citados?: false } = {}) => {
    const ruta = path.normalize(archivo).toLowerCase()
    const suyas = durante.get(orden) ?? new Map()
    const previa = suyas.get(ruta)
    durante.set(orden, suyas.set(ruta, { ...previa, ...mas, igual: igual && previa?.igual !== false }))
  }
  /** Lo visto de cada edición orden por orden, para saber si lo que se probó es lo que quedó. */
  const lineas = new Map<string, Observada[]>()
  const conInstantanea = pasos.some(({ parts }) => parts.some((p) => p.type === "step-start" && p.snapshot))
  const otraVersion = (orden: string, ruta: string, previa: { opaca: boolean; visible: boolean }, repuesta: boolean) =>
    [...lineas].some(([clave, linea]) => {
      if (!clave.startsWith(ruta.toLowerCase() + "\0")) return false
      const i = linea.findIndex((o) => o.orden === orden)
      if (i < 0) return false
      const [suya, ultima, lado] = [linea[i]!, linea.at(-1)!, previa.opaca ? 1 : 0] as const
      // Si la misma orden escribió el archivo a la vista antes de la prueba, se probó lo que dejó.
      const probada = suya.version[previa.visible ? 1 : lado]
      // Con instantáneas, un cambio posterior que no vuelve atrás ya consta en su parche.
      const vuelve = linea.slice(0, i + 1).some((o) => o.version.includes(ultima.version[1]))
      if (probada !== ultima.version[1] && (vuelve || !conInstantanea)) return true
      // Lo que la propia prueba escribe mientras corre no es un dato de entrada, si nada más pudo escribirlo.
      const sola = !previa.opaca && !repuesta
      if (suya.vacios?.[lado] && (!sola || suya.vacios[1])) return true
      return (suya.datos ?? []).some(([archivo, inicio, fin]) => {
        const usado = lado ? fin : inicio
        if (usado === EstadoGuion.AUSENTE || (sola && inicio !== fin)) return false
        const de = (o: Observada) => (o.datos ?? []).filter((d) => d[0] === archivo)
        // Quitar los datos al terminar no cambia con qué se probó.
        const queda = linea.flatMap(de).findLast((d) => d[2] !== EstadoGuion.AUSENTE)?.[2]
        if (queda === undefined || queda === usado) return false
        // El final de esta orden no cuenta como visto antes: pudo dejarlo la propia prueba.
        return (
          inicio === queda ||
          linea
            .slice(0, i)
            .flatMap(de)
            .some((d) => d[1] === queda || d[2] === queda)
        )
      })
    })
  const escritos = new Map<string, string[]>()
  for (const { info, parts } of pasos)
    for (const p of parts) {
      if (p.type !== "tool" || p.metadata?.providerExecuted || p.state.status !== "completed") continue
      escritos.set(
        p.id,
        writtenFiles(p.tool, p.state.input, p.state.metadata).map((f) => path.resolve(info.path.cwd, f)),
      )
      const marcas: unknown = /^(?:bash|shell)$/.test(p.tool) ? p.state.metadata?.[EstadoGuion.VERSIONES] : undefined
      for (const m of Array.isArray(marcas) ? marcas : []) {
        const archivo = Number.isSafeInteger(m?.indice) ? escritos.get(m.id)?.[m.indice] : undefined
        if (!archivo) continue
        if (Array.isArray(m.version) && typeof m.serie === "string") {
          const clave = [path.normalize(archivo).toLowerCase(), m.id, m.indice, m.serie].join("\0")
          const linea = lineas.get(clave) ?? []
          lineas.set(clave, linea)
          linea.push({
            orden: p.id,
            version: m.version,
            datos: Array.isArray(m.datos) ? m.datos.filter(Array.isArray) : [],
            vacios: Array.isArray(m.vacios) ? m.vacios : undefined,
          })
        }
        medir(p.id, archivo, m.igual === true, {
          ...(m.inicio === false ? { inicio: false } : {}),
          ...(m.citados === false ? { citados: false } : {}),
        })
      }
    }
  const ediciones = pasos.flatMap(({ info, parts }, indicePaso) => {
    const directas = parts.flatMap((p) => (p.type === "tool" ? deHerramienta(p, info.path.cwd, info.id, parches) : []))
    // Atribuir cada observación a la edición de origen, solo en este mensaje. No inferir
    // cambios de contenido por el nombre de un programa o por una fecha de modificación.
    const observadas: Edicion[] = []
    if (directas.length) {
      const origenes = new Map<string, string[]>()
      for (const part of parts) {
        if (part.type !== "tool" || part.metadata?.providerExecuted) continue
        if (part.state.status !== "completed" && part.state.status !== "error") continue
        const { metadata, time } = part.state
        if (metadata?.lazunox_id_repetido) continue
        if (part.state.status === "completed") {
          const archivos = writtenFiles(part.tool, part.state.input, part.state.metadata)
          if (archivos.length) origenes.set(part.callID, archivos)
        }
        const marcas = metadata?.[VIGENCIA]
        if (!Array.isArray(marcas)) continue
        for (const m of marcas) {
          if (typeof m?.id !== "string" || !Number.isSafeInteger(m.indice)) continue
          const original = origenes.get(m.id)?.[m.indice]
          if (!original) continue
          const archivo = path.resolve(info.path.cwd, original)
          const hora = Number.isFinite(m.hora) && m.hora > 0 ? m.hora : undefined
          const directa = directas.findLast((e) => path.normalize(e.archivo) === archivo && e.fin <= (hora ?? time.end))
          if (!directa) continue
          if (part.state.status === "completed") medir(part.id, archivo, m.estado === "igual" && !m.tocado)
          if (part.state.status === "completed" && (m.estado === "igual" || m.estado === "antes")) {
            const rutas = intactos.get(part.id) ?? new Set<string>()
            rutas.add(archivo.toLowerCase())
            intactos.set(part.id, rutas)
          }
          if (!["antes", "despues", "perdida"].includes(m.estado)) continue
          ajenos.add(archivo)
          observadas.push({
            archivo,
            parche: directa.parche,
            observacion: part.id,
            fin: hora ?? (m.estado === "antes" ? time.start : time.end),
            // Una marca de cierre se guarda en la edición original, fuera de la orden que hizo el cambio.
            parte:
              m.estado === "despues" && m.id !== part.callID && part.state.status === "completed" ? part.id : undefined,
          })
        }
      }
    }
    const vistas = new Set(directas.map((e) => path.normalize(e.archivo)))
    const enParche = parts.flatMap((p) => (p.type === "patch" ? p.files : []))
    // Una modificación de exclusiones rompe la continuidad de las instantáneas. Conservar
    // el mapa de cada periodo para que un paso posterior no altere la evidencia del anterior.
    const exclusiones = (f: string) => path.basename(f).toLowerCase() === ".gitignore"
    if (enParche.some(exclusiones) || directas.some((e) => exclusiones(e.archivo))) {
      visibles = new Map()
    } else {
      for (const archivo of enParche) {
        const ruta = path.resolve(info.path.cwd, archivo).toLowerCase()
        if (!visibles.has(ruta)) visibles.set(ruta, indicePaso)
      }
    }
    const ajenas = enParche.filter((f) => !vistas.has(path.normalize(f)))
    for (const archivo of ajenas) ajenos.add(path.normalize(archivo))
    const terminadas = parts.flatMap((p) =>
      p.type === "tool" && p.state.status === "completed"
        ? [{ part: p, ...p.state.time, orden: p.state.input?.command }]
        : [],
    )
    if (
      parts.find((p) => p.type === "step-start")?.snapshot &&
      parts.findLast((p) => p.type === "step-finish")?.snapshot
    ) {
      // La ausencia de una ruta ignorada o fuera de la instantánea no demuestra que se restauró.
      // Exigir evidencia previa de esa misma ruta, nunca de un paso futuro.
      const cambios = new Set([...vistas, ...ajenas].map((f) => path.resolve(info.path.cwd, f).toLowerCase()))
      const primerParche = visibles
      const sinCambio = (ruta: string) => (primerParche.get(ruta) ?? Infinity) < indicePaso && !cambios.has(ruta)
      for (const { part, orden } of terminadas)
        if (typeof orden === "string" && part.state.status === "completed" && !part.state.metadata?.running)
          sinCambioVisible.set(part.id, sinCambio)
    }
    return [
      ...directas,
      ...observadas,
      ...ajenas.flatMap((archivo): Edicion[] => {
        const parche = parches.get(clave(info.id, archivo))
        if (parche === undefined) return []
        const posibles = terminadas.filter((t) => typeof t.orden !== "string" || !soloLee(t.orden))
        const autora =
          posibles.findLast(
            (t) => typeof t.orden === "string" && t.orden.includes(path.basename(archivo)) && ESCRIBE.test(t.orden),
          ) ?? posibles.at(-1)
        return [
          { archivo, parche, fin: autora?.end ?? info.time.completed ?? info.time.created, parte: autora?.part.id },
        ]
      }),
    ]
  })
  const nombres = new Set(ediciones.map((e) => ProgramaComprobacion.modulo(e.archivo)))
  /** Guiones nuevos que calculan el valor esperado en una función propia y ya contrastaron el cambio. */
  const conReferencia = new Set<string>()
  // Un archivo nuevo que contrasta otro módulo del pedido es la comprobación, no el cambio.
  const deComprobar = (e: Edicion) =>
    CambioLogica.esPrueba(e.archivo) ||
    (/\bassert\w*\b|\bexpect\s*\(|\bexit(?:Code)?\b/.test(e.parche) &&
      !/^[- ]/m.test(e.parche.replace(/^(?:---|\+\+\+|@@|diff |index |new file|===|Index:|\\).*$/gm, "")) &&
      [...nombres].some((n) => n !== ProgramaComprobacion.modulo(e.archivo) && nombra(e.parche, n)) &&
      (conReferencia.has(path.normalize(e.archivo)) ||
        !(e.escritura && GuionPendiente.calculaResultado(e.archivo, e.escritura.codigo))))
  const reescrituras = new Map<string, number>()
  const ejecuciones = ediciones.length
    ? conEscrituras(corridas(pasos), ediciones, reescrituras, intactos, sinCambioVisible)
    : []
  for (const ruta of contrastados(ediciones, ajenos, ejecuciones, deComprobar)) conReferencia.add(ruta)
  // Solo cambia el papel del archivo si se puede reconstruir TODA su historia en este pedido.
  // Una edición incompleta, un script mixto o una última versión sin ejecutar conservan el tratamiento normal.
  const verificadores = new Set<string>()
  const primeras = new Map<string, string>()
  const antesDelContraste = new Set<string>()
  if (ediciones.some((e) => e.edicion || (e.escritura && e.creado))) {
    const porRuta = Map.groupBy(ediciones, (e) => path.normalize(e.archivo))
    const destinos = [...porRuta].flatMap(([ruta, historial]) =>
      // Una reversión quita el módulo de lo pendiente, pero sigue siendo el destino de su prueba.
      CambioLogica.esCodigo(ruta) && !deComprobar(historial[0]!)
        ? [{ ruta, nombres: [ProgramaComprobacion.modulo(ruta)] }]
        : [],
    )
    for (const [ruta, historial] of porRuta) {
      const primero = historial[0]!
      const ultimo = historial.at(-1)!
      if (historial.length < 2 || !primero.creado || ajenos.has(ruta)) continue
      if (historial.length === 2 && (ultimo.escritura || ultimo.edicion) && ruta.endsWith(".py")) {
        const directas = ejecuciones.filter((c) => {
          if (c.inicio < primero.fin || c.truncada) return false
          const invoca = /^(?:python[0-9.]*|py)\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|<>]+))$/.exec(normal(c.orden))
          return !!invoca && path.resolve(c.carpeta, invoca[1] ?? invoca[2] ?? invoca[3]!) === ruta
        })
        const reparada = VerificadorEditado.reparacion(ruta, historial, destinos, directas)
        if (reparada) {
          for (const [i, paso] of historial.entries()) paso.completo = reparada.textos[i]
          if (reparada.ignorar) antesDelContraste.add(reparada.ignorar)
          verificadores.add(ruta)
          continue
        }
      }
      if (!deComprobar(primero)) continue
      if (ultimo.escritura) {
        if (!VerificadorEditado.escritas(historial)) continue
        primeras.set(ruta, primero.creado)
        if (ultimo.completo !== undefined) continue
      } else if (!ultimo.edicion) continue
      // Si se editó sin repetir, una ejecución anterior fallida debe permanecer pendiente.
      const corrida = ejecuciones.some((c) => {
        if (c.inicio < primero.fin || c.exit == null || c.truncada) return false
        // Una reescritura no convierte el producto en prueba. Solo recuperamos fallos documentados del guion original.
        if (ultimo.escritura && c.inicio >= ultimo.fin) return false
        if (c.inicio < ultimo.fin && !(c.exit !== 0 && COMPARO.test(c.salida))) return false
        const invoca = /^(?:node|bun|tsx|python[0-9.]*|py)\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|<>]+))$/.exec(
          normal(c.orden),
        )
        return !!invoca && path.resolve(c.carpeta, invoca[1] ?? invoca[2] ?? invoca[3]!) === ruta
      })
      if (!corrida) continue
      const versiones = VerificadorEditado.reconstruir(ruta, historial, destinos)
      if (!versiones) continue
      for (const [i, paso] of historial.entries()) paso.completo = versiones[i]
      verificadores.add(ruta)
    }
  }
  const logica = new Map<string, { nivel?: CambioLogica.Nivel; lineas: string[]; parches: string[]; fin: number }>()
  let primera = Infinity
  let ultima = 0
  let autora: string | undefined
  /** Órdenes que escribieron la lógica: lo que falla en ellas ya corría con el cambio puesto. */
  const conCambio = new Set<string>()
  for (const e of ediciones) {
    const archivo = path.normalize(e.archivo)
    if (!CambioLogica.esCodigo(archivo) || revertidos.has(archivo) || verificadores.has(archivo) || deComprobar(e))
      continue
    const lineas = CambioLogica.lineas(e.parche, archivo)
    if (!lineas.length) continue
    const previo = logica.get(archivo)
    const nivel = CambioLogica.nivel(lineas, archivo)
    logica.set(archivo, {
      nivel: previo?.nivel === "calculo" ? previo.nivel : (nivel ?? previo?.nivel),
      lineas: [...(previo?.lineas ?? []), ...lineas],
      parches: [...(previo?.parches ?? []), e.parche],
      fin: Math.max(previo?.fin ?? 0, e.fin),
    })
    // Tras tocar la lógica, cualquier otro cambio en ese archivo deja vieja la comprobación.
    if (!logica.get(archivo)!.nivel) continue
    if (e.parte) conCambio.add(e.parte)
    if (e.fin < ultima) continue
    primera = Math.min(primera, e.fin)
    ultima = e.fin
    autora = e.parte
  }
  // Un solo parche al final del paso puede agrupar una edición directa y otra por shell.
  // Un destino detectado invalida pruebas anteriores, nunca prueba por sí solo el contenido nuevo.
  for (const [ruta, fin] of reescrituras) {
    const cambio = logica.get(ruta)
    if (!cambio?.nivel || fin <= cambio.fin) continue
    cambio.fin = fin
    if (fin <= ultima) continue
    ultima = fin
    autora = undefined
  }
  const cambiados = [...logica].filter(([, c]) => c.nivel)
  // Escribir un guion y lanzarlo en el paso siguiente es normal. Buscar omisiones solo en el cierre.
  const comprobados: (ProgramaComprobacion.Programa & { inicio: number })[] = []
  const pendienteDeEjecucion = (estado: "ninguna" | "anterior"): Resultado | undefined => {
    if (fase === "paso") return
    const pendientes = GuionPendiente.detectar({
      pasos,
      ediciones,
      revertidos,
      deComprobar,
      comprobados,
      soloLee,
      nombra,
      normal,
    })
    if (!pendientes.length) return
    const archivos = pendientes.map((p) => path.basename(p.archivo))
    return {
      estado,
      nivel: pendientes.some((p) => p.nivel === "calculo") ? "calculo" : "decision",
      archivos,
      rutas: pendientes.map((p) => p.archivo),
      editados: archivos,
      fallo: false,
      sinLanzar: true,
    }
  }
  const archivos = cambiados.map(([archivo]) => path.basename(archivo))
  const rutas = cambiados.map(([archivo]) => archivo)
  if (!cambiados.length)
    return pendienteDeEjecucion("ninguna") ?? { estado: "no_aplica", archivos, rutas, fallo: false }
  const nivel: CambioLogica.Nivel = cambiados.some(([, c]) => c.nivel === "calculo") ? "calculo" : "decision"
  const auxiliares = ediciones.filter((e) => !logica.get(path.normalize(e.archivo))?.nivel)
  if (auxiliares.some((e) => e.observacion)) auxiliares.sort((a, b) => a.fin - b.fin)
  const objetivos = cambiados.map(([ruta, c]) => ({
    ruta,
    nombres: [...new Set([ProgramaComprobacion.modulo(ruta), ...CambioLogica.simbolos(c.parches.join("\n"))])].filter(
      (n) => n.length > 1,
    ),
  }))
  // Un retoque parcial no permite reconstruir el guion después de una sustitución opaca.
  const conocidos = (archivo: string, hasta: number) => {
    const cambios = auxiliares.filter((e) => path.normalize(e.archivo) === archivo && e.fin <= hasta)
    const perdida = cambios.findLastIndex((e) => e.observacion)
    if (perdida < 0) return cambios
    const desde = cambios.findIndex((e, i) => i > perdida && e.escritura && e.escritura.inicio >= cambios[perdida]!.fin)
    if (desde < 0) return []
    const inicial = cambios[desde]!
    return [{ ...inicial, completo: inicial.escritura!.codigo }, ...cambios.slice(desde + 1)]
  }
  /** Lo añadido en el pedido a un archivo de prueba, tal como estaba al arrancar la orden. */
  const escrito = (archivo: string, hasta: number) =>
    conocidos(archivo, hasta)
      .reduce<string[]>((lineas, e) => {
        if (e.completo !== undefined) return e.completo.split("\n")
        const lado = (signo: string) =>
          e.parche
            .split("\n")
            .flatMap((l) => (l.startsWith(signo) && !l.startsWith(signo.repeat(3)) ? [l.slice(1)] : []))
        const [mas, menos] = [lado("+"), new Set(lado("-"))]
        return [...lineas.filter((l) => !menos.has(l) && !mas.includes(l)), ...mas]
      }, [])
      .join("\n")

  /** Si `escrito` tiene el archivo completo, y no solo las líneas añadidas a uno que ya existía. */
  const entero = (archivo: string, hasta: number) =>
    conocidos(archivo, hasta).some((e) => e.completo !== undefined || /^@@ -0,0 /m.test(e.parche))

  const tocados = [
    ...new Set(
      [
        ...ediciones.map((e) => e.archivo),
        ...pasos.flatMap(({ parts }) => parts.flatMap((p) => (p.type === "patch" ? p.files : []))),
      ].map((a) => path.normalize(a)),
    ),
  ]
  /** El pedido escribió algo que Python podría cargar en lugar de un módulo cambiado que está bajo `cwd`. */
  const suplantable = (cwd: string) =>
    tocados.some((archivo) => {
      const nombre = path.basename(archivo)
      if (PREPARA.test(nombre)) return true
      if (/^test_.*\.py$|_test\.py$/.test(nombre)) return false
      const tramos = (ruta: string) =>
        path
          .relative(cwd, ruta)
          .replace(/\.\w+$/, "")
          .split(path.sep)
      const suyos = tramos(archivo)
      return cambiados.some(([ruta]) => {
        const [paquete] = tramos(ruta)
        return suyos[0] !== paquete && suyos.includes(paquete!)
      })
    })

  /** El pedido dejó en un archivo cambiado una instrucción que termina el proceso al cargarlo. */
  const seCorta = (archivo: string, hasta: number) =>
    ediciones
      .filter((e) => path.normalize(e.archivo) === archivo && e.fin <= hasta)
      .reduce<string[]>((quedan, e) => {
        const python = archivo.endsWith(".py")
        if (e.completo !== undefined) {
          const sale = AsercionesActivas.salidas(e.completo, python)
          return e.completo.split("\n").filter((_, i) => sale[i])
        }
        // El contexto del parche dice si la línea añadida está dentro de un bloque o de un texto.
        const parche = e.parche.split("\n")
        const menos = new Set(parche.flatMap((l) => (l.startsWith("-") ? [l.slice(1)] : [])))
        const nuevas = parche.filter((l) => /^[+ ]/.test(l))
        const sale = AsercionesActivas.salidas(nuevas.map((l) => l.slice(1)).join("\n"), python)
        return [
          ...quedan.filter((l) => !menos.has(l)),
          ...nuevas.flatMap((l, i) => (sale[i] && l.startsWith("+") ? [l.slice(1)] : [])),
        ]
      }, []).length > 0

  const reconstruidos = new Set<ProgramaComprobacion.Programa>()
  const evaluar = (segmento: OrdenShell.Segmento, previos: string[], c: Ejecucion) => {
    const cwd = ProgramaComprobacion.carpetaEfectiva(c.carpeta, previos)
    if (cwd === undefined) return
    const programaIdentificado = programaDelSegmento(segmento.texto, cwd, tocados)
    if (!programaIdentificado) return
    const { texto, redirigido } = programaIdentificado
    const palabras = palabrasDe(texto)
    // Un guion propio también se puede llamar directamente.
    const directo = ediciones.some((e) => path.basename(e.archivo) === palabras[0])
    if (!(INTERPRETE.test(texto) || directo) || NO_EJERCE.test(texto)) return
    const proyecto =
      ProgramaComprobacion.dentro(c.raiz, cwd) || cambiados.some(([ruta]) => ProgramaComprobacion.dentro(cwd, ruta))
    const corredor = CORREDOR.exec(texto)
    if (corredor && !proyecto) return
    const filtros = corredor ? filtrosDe(texto.slice(corredor[0].length)) : []
    const escritos = [...new Set(auxiliares.filter((e) => e.fin <= c.inicio).map((e) => path.normalize(e.archivo)))]
    // Un argumento del programa, incluido el de -e/-c, no demuestra que se ejecutara ese archivo.
    const principal = corredor ? undefined : guionPrincipal(palabras, directo)
    const citados = escritos.filter((a) =>
      corredor ? palabras.some((w) => path.resolve(cwd, w) === a) : !!principal && path.resolve(cwd, principal) === a,
    )
    const elegidos = citados.length
      ? citados
      : corredor
        ? escritos.filter(
            (a) =>
              CambioLogica.esPrueba(a) &&
              ProgramaComprobacion.dentro(cwd, a) &&
              (!filtros.length || filtros.some((f) => elige(f, cwd, a))),
          )
        : []
    const python =
      /^(?:py|python[\d.]*|pytest|\$\{?\w*PYTHON\w*\}?)(?=\s|$)/.test(texto) || elegidos.some((a) => a.endsWith(".py"))
    // Con optimización se omiten los assert, incluso si el intérprete devuelve cero.
    if (python && c.exit === 0 && EntornoPrueba.sinAssert(texto, c.orden, previos.length)) return
    const unittest = /^\S+\s+-m\s+unittest(?=\s|$)/.test(texto)
    const nombradas = corredor ? PruebasElegidas.filtros(palabras, python) : []
    // Con un filtro por nombre, terminar bien no dice que corriera lo escrito en el pedido. Si falla, algo corrió.
    const usados = elegidos.filter(
      (a) =>
        c.exit !== 0 ||
        PruebasElegidas.todas({
          filtros: nombradas,
          codigo: escrito(a, c.inicio),
          entero: entero(a, c.inicio),
          archivo: a,
          cwd,
          python,
          unittest,
        }),
    )
    const desde =
      python && corredor && /^\S+\s+-m\s/.test(texto) && !/\bPYTHONSAFEPATH\b/.test(c.orden) && !suplantable(cwd)
        ? cwd
        : undefined
    const programa = (codigo: string, base: string): ProgramaComprobacion.Programa => ({
      codigo: c.exit === 0 ? ProgramaComprobacion.alcanzado(codigo, python) : codigo,
      base,
      python,
      desde: SUPLE.test(codigo) ? undefined : desde,
    })
    const enOrden = usados.length || corredor ? undefined : ProgramaComprobacion.enLinea(texto)
    // El guion puede haberse escrito en la misma orden, con un documento en línea.
    const guion = principal && /\.\w+$/.test(principal) ? principal : undefined
    const rutaDirecta = guion && path.resolve(cwd, guion)
    const ultimaEscritura = rutaDirecta ? c.reemplazo(previos.length, rutaDirecta) : undefined
    // Una coincidencia posible por comodín impide recuperar una versión vieja, pero no prueba que
    // el cuerpo de esa orden sea el contenido literal del guion.
    const fuente =
      ultimaEscritura?.orden.id === c.id && !("patron" in ultimaEscritura) ? previos[ultimaEscritura.indice] : undefined
    const generado = fuente && /^cat\s/.test(fuente) ? ProgramaComprobacion.enLinea(fuente) : undefined
    const programas = [
      ...usados.map((a) => {
        const p = programa(escrito(a, c.inicio), path.dirname(a))
        if (verificadores.has(a)) reconstruidos.add(p)
        return p
      }),
      ...(enOrden === undefined ? [] : [programa(enOrden, cwd)]),
      ...(usados.length || corredor || enOrden !== undefined || !rutaDirecta || !generado
        ? []
        : [programa(generado, path.dirname(rutaDirecta))]),
    ]
    // Con una salida redirigida, lo que imprimió otra parte de la orden no acredita este programa.
    const callado = redirigido || !c.salida.trim() || c.salida.trim() === "(no output)"
    const lanzador =
      callado &&
      python &&
      rutaDirecta &&
      logica.get(rutaDirecta)?.nivel === "decision" &&
      !suplantable(cwd) &&
      GuionPendiente.lanzador({
        archivo: rutaDirecta,
        cwd,
        ediciones,
        objetivos,
        corrida: c,
        acredita: segmento.acredita,
      })
        ? rutaDirecta
        : undefined
    // El propio archivo cambiado, lanzado como programa, se ejercita si deja ver algo.
    const lanzado = objetivos.filter(
      ({ ruta }) =>
        (!callado || ruta === lanzador) &&
        (rutaDirecta === ruta ||
          (/\s-m\s+([\w.]+)/.exec(texto)?.[1] ?? "").split(".").join("/") ===
            path
              .relative(cwd, ruta)
              .replace(/\.\w+$/, "")
              .replaceAll("\\", "/")),
    )
    const pytest = /^(?:pytest|\S+\s+-m\s+pytest)(?=\s|$)/.test(texto)
    const lanzamiento: AsercionesActivas.Lanzamiento = {
      corredor: corredor ? (pytest ? "pytest" : unittest ? "unittest" : "otro") : undefined,
      argumentos: !guion || palabras.length > palabras.indexOf(guion) + 1,
      importado: pytest || unittest,
      // Estos cargan variables por su cuenta, de `.env` o de los guiones del proyecto.
      entorno:
        /--env-file|\.env\b|(?:^|[;&|\n(])\s*(?:\.|source|eval)\s+\S/.test(c.orden) ||
        /^(?:bunx?|deno|npm|npx|pnpm|yarn|make)(?=\s|$)/.test(texto)
          ? undefined
          : new Set([...c.orden.matchAll(/\b([A-Za-z_]\w*)=/g)].map((m) => m[1]!)),
    }
    const vistos = programas.map((p) => {
      const codigo = ProgramaComprobacion.limpio(p)
      const temas = ProgramaComprobacion.ejerce(p, objetivos, proyecto, codigo)
      // Lo que no puede fallar no contrasta. Si falló, algo comparaba.
      const contrasta = CONTRASTA.test(c.exit === 0 ? ProgramaComprobacion.exigible(p, codigo) : codigo)
      const ejecutable =
        c.exit === 0 && contrasta ? AsercionesActivas.ejecutable(p.codigo, python, lanzamiento) : p.codigo
      if (ejecutable === p.codigo) return { p, corre: p, codigo, contrasta, compara: contrasta, temas, activos: temas }
      const corre = { ...p, codigo: ejecutable }
      const limpio = ProgramaComprobacion.limpio(corre)
      return {
        p,
        corre,
        codigo: limpio,
        contrasta,
        temas,
        /** Lo mismo, contando solo lo que se ejecutó. */
        compara: CONTRASTA.test(ProgramaComprobacion.exigible(corre, limpio)),
        activos: ProgramaComprobacion.ejerce(corre, objetivos, proyecto, limpio),
      }
    })
    const temas = [...new Set([...vistos.flatMap((v) => v.temas), ...lanzado.map((o) => o.ruta)])]
    /** Una condición sobre los archivos de los que depende lo que se comprobó: la prueba, el producto y los datos que nombra. */
    const depende = (cambia: (ruta: string) => boolean, dato = cambia) => {
      if (usados.some(cambia) || temas.some(cambia)) return true
      if (principal && palabras.slice(palabras.indexOf(principal) + 1).some((p) => cambia(path.resolve(cwd, p))))
        return true
      // Los datos nombrados pueden ser relativos al proceso o al propio guion.
      return programas.some((p) =>
        [...p.codigo.matchAll(/(["'`])([^"'\n`]{1,4096})\1/g)].some((m) => {
          // Una salida que el guion crea no es un dato de entrada. Si también la lee, la otra mención se comprueba.
          const antes = p.codigo.slice(Math.max(0, m.index - 50), m.index)
          if (/\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?)\s*\(\s*$/.test(antes)) return false
          // Una importación nativa no abre una ruta del proyecto.
          if (!p.python && m[2]!.startsWith("node:") && /\b(?:from|import)\s+$/.test(antes)) return false
          return dato(path.resolve(cwd, m[2]!)) || dato(path.resolve(p.base, m[2]!))
        }),
      )
    }
    if (c.exit === 0 && (c.hayEscrituras || programaIdentificado.salidas?.size)) {
      const alterado = (ruta: string) => !!c.reemplazo(previos.length, ruta, temas.includes(ruta))
      // Una salida ajena al programa no quita valor a una comprobación posterior.
      const afectado = (ruta: string) => alterado(ruta) || !!programaIdentificado.salidas?.has(ruta.toLowerCase())
      if (depende(alterado, afectado)) return
    }
    // Otro programa pudo cambiar estos archivos antes de la prueba y algo de la misma orden reponerlos o quitarlos después.
    // Al terminar todo coincide: solo vale si consta que nadie los tocó mientras corría.
    const siguen = c.partes.slice(previos.length + 1).map((s) => s.texto)
    const [antes, detras] = [previos.some(OrdenShell.opaca), siguen.some(OrdenShell.opaca)]
    const incierta =
      c.exit === 0 &&
      depende((ruta) => {
        if (antes && c.rehecho(previos.length, ruta)) return true
        if (!usados.includes(ruta) && !temas.includes(ruta)) return false
        const visto = durante.get(c.id)?.get(ruta.toLowerCase())
        if (antes && detras && visto?.igual !== true) return true
        const previa = { opaca: previos.some(OrdenShell.lanzaOtro), visible: c.escrito(previos.length, ruta) }
        if (otraVersion(c.id, ruta, previa, siguen.some(repone))) return true
        if (!visto || !siguen.some(repone)) return false
        return previos.some(OrdenShell.lanzaOtro)
          ? !visto.igual || visto.citados === false
          : !visto.igual && visto.inicio === false
      })
    // Un tiempo agotado o una señal no demuestran ninguna diferencia.
    const parado =
      Number.isSafeInteger(c.exit) && c.exit !== 0 && (antesDelContraste.has(c.id) || noArranca(c.exit!, c.salida))
    const termino = Number.isSafeInteger(c.exit) && c.exit! >= 0 && c.exit! < 124
    const fallo = termino && c.exit !== 0 && !parado
    const datos = {
      id: JSON.stringify([cwd, texto]),
      cwd,
      pytest: python && pytest,
      temas,
      corredor: corredor !== null,
      alcance: filtros,
      nombradas,
      programas: vistos.filter((v) => v.contrasta && v.temas.length).map((v) => v.p),
      proyecto,
    }
    if (corredor && !temas.length) {
      // Las pruebas que ya existían no dicen nada nuevo del cambio cuando pasan. Si fallan, sí.
      if (fallo) return { ...datos, resultado: "fallo" as const, existente: true }
      return termino && c.exit === 0 && segmento.acredita ? { ...datos, resultado: "existente" as const } : undefined
    }
    if (!temas.length) return
    if (fallo) return vistos.some((v) => v.contrasta) ? { ...datos, resultado: "fallo" as const } : undefined
    const tapado = parado
      ? "arranque"
      : !termino || c.exit !== 0 || c.truncada
        ? "salida"
        : incierta && segmento.acredita
          ? "version"
          : undefined
    /** Cada objetivo responde por sí mismo: una buena prueba de otro archivo no dice nada de este. */
    const demuestra = (tema: string): Prueba => {
      if (tapado) return { motivo: tapado }
      const suyos = vistos.filter((v) => v.temas.includes(tema))
      const contrastan = suyos.filter((v) => v.compara && v.activos.includes(tema))
      const cambio = logica.get(tema)!
      const inactiva =
        !contrastan.length &&
        suyos.some((v) => v.contrasta) &&
        (cambio.nivel === "calculo" || !suyos.some((v) => v.activos.includes(tema)))
      const cortada =
        rutaDirecta !== tema &&
        suyos.length > 0 &&
        seCorta(tema, c.inicio) &&
        suyos.every((v) => !AsercionesActivas.resisteSalida(v.codigo, python))
      const vacia =
        corredor !== null &&
        !redirigido &&
        suyos.length > 0 &&
        AsercionesActivas.ningunaCorrio(c.salida, suyos.map((v) => v.p.codigo).join("\n"))
      if (inactiva || cortada || vacia) return { motivo: "inactiva" }
      if (cambio.nivel !== "calculo") {
        // Ver correr lo que cambió basta, si se ve algo y el fallo no quedó tapado.
        if (!contrastan.length && callado && tema !== lanzador) return { motivo: "contraste" }
        return !segmento.acredita &&
          (suyos.some((v) => v.contrasta) || /\b(?:\w*Error|Traceback|Exception|panic(?:ked)?)\b/.test(c.salida))
          ? { motivo: "salida" }
          : incierta
            ? { motivo: "version" }
            : { casos: [] }
      }
      if (!contrastan.length) return { motivo: "contraste" }
      const propios = contrastan.filter((v) => !CambioLogica.copia(cambio.lineas, v.p.codigo, tema))
      if (!propios.length)
        return {
          motivo: "copia",
          formula: CambioLogica.copiada(cambio.lineas, contrastan[0]!.p.codigo, tema)?.trim(),
        }
      if (!segmento.acredita) return { motivo: "salida" }
      const objetivo = objetivos.find((o) => o.ruta === tema)!
      const casos = propios.flatMap((v) => {
        const visto = ProgramaComprobacion.observar(v.corre, objetivo, objetivos, proyecto)
        if (visto?.ignorada) return []
        const asertos = v.codigo.match(/\bassert\w*(?:\.\w+)?!?\s*\(?|\bexpect\s*\(/g)?.length ?? 0
        return [
          { llamadas: visto?.llamadas ?? [], seguido: !!visto, asertos: RECORRE.test(v.codigo) ? CASOS : asertos },
        ]
      })
      return casos.length ? { casos } : { motivo: "contraste" }
    }
    return {
      ...datos,
      resultado: "visto" as const,
      archivo: usados.length === 1 ? usados[0] : undefined,
      /** Terminó bien y nada tapa su resultado: lo que contiene, pasó. */
      limpia: !tapado && segmento.acredita && !vistos.some((v) => v.contrasta && !v.compara),
      parada: parado,
      pruebas: temas.map((tema) => ({ tema, prueba: demuestra(tema) })),
    }
  }

  /** Qué dicen juntas las comprobaciones de un objetivo, vengan en una orden o en varias. */
  const juzgar = (casos: Caso[]): { motivo?: Resultado["motivo"]; corta?: boolean } => {
    const visto = casos.every((v) => v.seguido)
      ? VariedadCasos.veredicto(
          casos.flatMap((v) => v.llamadas),
          CASOS,
        )
      : undefined
    if (visto === "sueltas") return { motivo: "sueltas" }
    if (visto === "pocos") return { motivo: "casos" }
    if (visto) return { corta: visto === "corta" }
    return casos.reduce((n, v) => n + v.asertos, 0) < CASOS ? { motivo: "casos" } : {}
  }

  /** Fallos sin resolver. Que pase otra comprobación no los borra. */
  // La misma orden puede haber fallado con dos exigencias distintas. Cada una necesita su propia evidencia.
  const pendientes = new Set<Pendiente>()
  /** Fallos que después pasaron por las mismas entradas sin exigir lo mismo: no se sabe si se arregló el código o se amoldó la cuenta. */
  const dudosos = new Map<Pendiente, "esperado" | "cambiado">()
  /** Pruebas del proyecto que ya fallaban antes de tocar la lógica. */
  const deAntes = new Set<string>()
  /** Cálculos comprobados sobre su última versión. */
  const cubiertos = new Set<string>()
  /** Casos vistos de cada objetivo en su última versión, y qué les falta si no bastan. */
  const casosDe = new Map<string, Caso[]>()
  const motivos = new Map<string, NonNullable<Resultado["motivo"]>>()
  const formulas = new Map<string, string>()
  const cortos = new Set<string>()
  const vigentes = new Set<string>()
  const funcionesDe = (temas: readonly string[]) => objetivos.flatMap((o) => (temas.includes(o.ruta) ? o.nombres : []))
  type Contrastes = Pick<Pendiente, "temas" | "programas" | "proyecto">
  // El primer éxito sirve de referencia solo para el mismo guion y el mismo cálculo de este pedido.
  const referencias = new Map<
    string,
    { prueba: Contrastes; paso: string; estado: "previa" | "cambio" | "confirmada" }
  >()
  /** Un fallo se contrasta con cada orden posterior: sus programas se leen una vez. */
  const vistas = new Map<
    Contrastes,
    { programa: ProgramaComprobacion.Programa; funciones: ProgramaAmpliado.Funcion[] }[]
  >()
  const conFunciones = (c: Contrastes) => {
    const ya = vistas.get(c)
    if (ya) return ya
    const suyas = c.programas.map((programa) => ({
      programa,
      funciones: objetivos.flatMap((o) =>
        c.temas.includes(o.ruta) ? ProgramaComprobacion.llamadas(programa, o, objetivos, c.proyecto) : [],
      ),
    }))
    vistas.set(c, suyas)
    return suyas
  }
  /** Cada programa que falló está entero en alguno de los que ahora pasan. */
  const repite = (ahora: Contrastes, antes: Contrastes) =>
    antes.programas.length > 0 &&
    antes.temas.every((t) => ahora.temas.includes(t)) &&
    antes.programas.every((v) => ahora.programas.some((n) => ProgramaAmpliado.contiene(n, v)))
  /** O está escrito de otra forma, pero pasa por las mismas entradas que probaba el que falló. */
  const incluye = (ahora: Contrastes, antes: Contrastes) =>
    antes.programas.length > 0 && conFunciones(antes).every((v) => ProgramaAmpliado.incluye(conFunciones(ahora), v))
  const locales = (ahora: Contrastes, antes: Contrastes) =>
    [...conFunciones(ahora), ...conFunciones(antes)].flatMap((x) => x.funciones.map((f) => f.local))
  /** O es la misma, comparada igual de estricta, y solo cambia lo que se esperaba. */
  const discrepa = (ahora: Contrastes, antes: Contrastes) => {
    const funciones = locales(ahora, antes)
    return (
      antes.programas.length > 0 &&
      // Si es la misma y antes fallaba, lo que cambió fue otra cosa: cómo se lanzó, por ejemplo.
      !repite(ahora, antes) &&
      antes.programas.every((v) =>
        ahora.programas.some((n) => ProgramaAmpliado.contiene(n, v) || ValorEsperado.cambia(n, v, funciones)),
      )
    )
  }
  const mantiene = (ahora: Contrastes, antes: Contrastes) => {
    if (repite(ahora, antes)) return true
    if (antes.programas.some((p) => reconstruidos.has(p)) || ahora.programas.some((p) => reconstruidos.has(p))) {
      if (antes.programas.length !== 1 || ahora.programas.length !== 1) return false
      if (!VerificadorEditado.renombraIndices(antes.programas[0]!, ahora.programas[0]!)) return false
    }
    return conFunciones(antes).every((v) => ValorEsperado.mantiene(conFunciones(ahora), v))
  }
  const debilitadas = new Map<string, string>()
  const compararExitos = (r: Contrastes, archivo: string, c: Corrida, propia: boolean, bien: Set<string>) => {
    const tema = r.temas[0]!
    const calculo = logica.get(tema)!
    if (calculo.nivel !== "calculo" || !bien.has(tema)) return
    const anterior = !propia && c.inicio < calculo.fin
    if (!anterior && !referencias.size && !primeras.has(archivo)) return
    const clave = JSON.stringify([archivo, tema])
    const ref = referencias.get(clave)
    if (anterior) {
      // Tras un fallo la cuenta puede haberse amoldado. No convertir ese éxito en la referencia.
      if (ref || [...pendientes, ...dudosos.keys()].some((p) => p.temas.includes(tema))) return
      if (entero(archivo, c.inicio)) referencias.set(clave, { prueba: r, paso: c.paso, estado: "previa" })
      return
    }
    if (!ref) {
      const codigo = primeras.get(archivo)
      const actual = r.programas[0]!
      if (codigo === undefined || !entero(archivo, c.inicio)) return
      if (codigo === actual.codigo) {
        debilitadas.delete(archivo)
        primeras.delete(archivo)
        return
      }
      const funciones = conFunciones(r).flatMap((x) => x.funciones.map((f) => f.local))
      if (ValorEsperado.debilita(actual, { ...actual, codigo }, funciones)) debilitadas.set(archivo, tema)
      return
    }
    if (ref.estado === "confirmada" || ref.paso === c.paso) return
    // Solo una diferencia comprobable genera la duda. Repetir la exigencia original sobre la versión final basta.
    const previo = ref.prueba.programas[0]!
    const final = r.programas[0]!
    if (previo.codigo === final.codigo || repite(r, ref.prueba)) ref.estado = "confirmada"
    else if (ref.estado === "previa" && ValorEsperado.cambia(final, previo, locales(r, ref.prueba)))
      ref.estado = "cambio"
  }
  let contraste: string | undefined
  const anteriores = new Set<string>()
  let posterior: Resultado["posterior"]
  let ultimaPrueba = 0
  for (const c of ejecuciones) {
    const partes = c.partes
    for (const [i, segmento] of partes.entries()) {
      const r = evaluar(
        segmento,
        partes.slice(0, i).map((s) => s.texto),
        c,
      )
      if (!r) continue
      const existente = r.resultado === "existente" || ("existente" in r && r.existente === true)
      if (r.resultado === "fallo") {
        if (existente && ((c.inicio < primera && !conCambio.has(c.id)) || deAntes.has(r.id))) {
          deAntes.add(r.id)
          continue
        }
        ultimaPrueba = Math.max(ultimaPrueba, c.inicio)
        pendientes.add({
          orden: r.id,
          corrida: c.id,
          asercion: !c.truncada && COMPARO.test(c.salida),
          cwd: r.cwd,
          pytest: r.pytest,
          paso: c.paso,
          inicio: c.inicio,
          // Falló con el último cambio puesto, también si lo escribió esa misma orden.
          vigente: c.inicio >= ultima || c.id === autora,
          temas: r.temas,
          existente,
          alcance: r.alcance,
          nombradas: r.nombradas,
          programas: r.programas,
          proyecto: r.proyecto,
        })
        continue
      }
      // La misma orden puede escribir el código y comprobarlo después, no antes.
      const propia =
        c.id === autora &&
        partes.slice(0, i).some((s) => escribe(s.texto)) &&
        !partes.slice(i + 1).some((s) => escribe(s.texto))
      const vigente = c.inicio >= ultima || propia
      if (existente) posterior = vigente ? "proyecto" : posterior
      else {
        ultimaPrueba = Math.max(ultimaPrueba, c.inicio)
        if (vigente && r.resultado === "visto" && !r.programas.length) posterior ??= "mirada"
        if (!vigente && c.id === autora) posterior = "junto"
      }
      if (r.resultado === "visto" && r.pruebas.length) contraste = c.id
      const bien = new Set<string>()
      for (const { tema, prueba } of r.resultado === "visto" ? r.pruebas : []) {
        const alDia = propia || c.inicio >= logica.get(tema)!.fin
        if (!vigente) anteriores.add(tema)
        if (prueba.motivo) {
          // Mirar valores o no llegar a arrancar no cambia lo que ya se sabía de la comprobación anterior.
          const sabido = motivos.has(tema) && /^(?:contraste|arranque)$/.test(prueba.motivo)
          if (vigente && !cubiertos.has(tema) && !sabido) {
            motivos.set(tema, prueba.motivo)
            if (prueba.formula) formulas.set(tema, prueba.formula)
          }
          continue
        }
        if (!alDia) {
          if (!juzgar(prueba.casos).motivo || logica.get(tema)!.nivel !== "calculo") bien.add(tema)
          continue
        }
        const juntos = [...(casosDe.get(tema) ?? []), ...prueba.casos]
        casosDe.set(tema, juntos)
        const juicio = logica.get(tema)!.nivel === "calculo" ? juzgar(juntos) : {}
        cortos.delete(tema)
        if (juicio.corta) cortos.add(tema)
        if (juicio.motivo) {
          cubiertos.delete(tema)
          if (vigente) motivos.set(tema, juicio.motivo)
          continue
        }
        bien.add(tema)
        cubiertos.add(tema)
        motivos.delete(tema)
        if (vigente) vigentes.add(tema)
      }
      if (r.resultado === "visto" && r.limpia && r.archivo && r.temas.length === 1 && r.programas.length === 1) {
        if (fase === "cierre" && vigente && bien.has(r.temas[0]!))
          comprobados.push({ ...r.programas[0]!, inicio: c.inicio })
        compararExitos(r, r.archivo, c, propia, bien)
      }
      for (const p of dudosos.keys())
        if (
          r.resultado === "visto" &&
          r.limpia &&
          p.paso !== c.paso &&
          !EntornoPrueba.cambio(p, c.inicio, ediciones) &&
          mantiene(r, p) &&
          (repite(r, p) || incluye(r, p))
        )
          dudosos.delete(p)
      for (const p of pendientes) {
        // Dos llamadas de una misma respuesta pueden correr a la vez: un éxito simultáneo no corrige el fallo.
        if (p.paso === c.paso) continue
        if (EntornoPrueba.cambio(p, c.inicio, ediciones)) {
          if (vigente && r.resultado === "visto") p.otra = "distinta"
          continue
        }
        // Otra comprobación solo lo resuelve si contrasta lo mismo y entre medio se corrigió el código o se avisó de revisar cuál se equivoca.
        const cubre = p.existente
          ? r.corredor &&
            PruebasElegidas.abarcan(r.nombradas, p.nombradas) &&
            (!r.alcance.length || (p.alcance.length > 0 && p.alcance.every((a) => r.alcance.includes(a))))
          : r.resultado === "visto" &&
            r.limpia &&
            // Repetir entera la que falló, o ampliarla, supera aquel caso. Si además basta para el cambio se juzga aparte.
            (repite(r, p) || (p.temas.every((t) => bien.has(t)) && incluye(r, p)))
        // La misma orden puede lanzar un archivo que ya espera otra cosa: hay que mirar lo que ejecuta, no cómo se llama.
        // Un filtro puede repetir el caso fallido sin ejecutar todo el archivo. Solo vale si sigue intacto.
        const misma =
          p.orden === r.id &&
          ((existente && !auxiliares.some((e) => e.fin > p.inicio && e.fin <= c.inicio)) ||
            (cubre && (p.existente || repite(r, p))))
        const corregido =
          propia ||
          ediciones.some(
            (e) =>
              logica.has(path.normalize(e.archivo)) &&
              e.fin >= p.inicio &&
              e.fin <= c.inicio &&
              // Lo que escribió la orden que falló ya estaba puesto cuando falló.
              e.parte !== p.corrida,
          )
        const revisada = cubre && (corregido || contraejemplo(messages, p.inicio, c.inicio))
        if (
          fase === "cierre" &&
          p.asercion &&
          !p.existente &&
          vigente &&
          r.resultado === "visto" &&
          r.limpia &&
          p.temas.every((t) => bien.has(t)) &&
          discrepa(r, p)
        )
          p.cambioReferencia = true
        if (misma || revisada) {
          pendientes.delete(p)
          if (!misma && !p.existente && r.resultado === "visto" && !mantiene(r, p))
            dudosos.set(p, !corregido && discrepa(r, p) ? "esperado" : "cambiado")
        } else if (vigente && r.resultado === "visto" && r.programas.length) {
          const esperado = r.limpia && !p.existente && !corregido && p.temas.every((t) => bien.has(t)) && discrepa(r, p)
          p.otra = esperado ? "esperado" : r.limpia ? "distinta" : r.parada ? (p.otra ?? "arranque") : "tapada"
        }
      }
    }
  }
  const editados = cambiados.flatMap(([ruta, l]) => (l.fin > ultimaPrueba ? [path.basename(ruta)] : []))
  const referenciasPendientes = [
    ...new Set([...pendientes, ...dudosos.keys()].flatMap((p) => (p.cambioReferencia ? p.temas : []))),
  ]
  const base = {
    nivel,
    archivos,
    rutas,
    fallo: pendientes.size > 0,
    contraste,
    posterior,
    editados,
    ...(referenciasPendientes.length ? { referenciasPendientes } : {}),
  }
  // Comprobar una cuenta no dice nada de otra que también cambió.
  // Un fallo de carga también queda pendiente aunque en otra ruta se haya probado un cálculo.
  const faltan = cambiados.flatMap(([ruta, l]) =>
    (l.nivel === "calculo" || motivos.get(ruta) === "arranque") && !cubiertos.has(ruta) ? [ruta] : [],
  )
  const bien = [...vigentes].some((t) => cubiertos.has(t))
  if (pendientes.size) {
    const quedan = [...pendientes]
    const fallaron = new Set(quedan.flatMap((p) => p.temas))
    const otros = fallaron.size ? faltan.filter((ruta) => !fallaron.has(ruta)) : []
    const codigo = quedan.flatMap((p) => p.programas.map(ProgramaComprobacion.limpio)).join("\n")
    // De una orden encadenada que falla no se sabe qué parte falló: las pruebas del proyecto que iban con ella quedan por ver, y se piden aparte.
    const discrepan = new Set(quedan.filter((p) => p.otra === "esperado").map((p) => p.corrida))
    const esperado =
      bien &&
      !faltan.length &&
      discrepan.size > 0 &&
      quedan.every((p) => p.otra === "esperado" || (p.existente && discrepan.has(p.corrida)))
    return {
      ...base,
      estado: quedan.some((p) => p.vigente) ? "fallida" : quedan.some((p) => p.otra) ? "por_confirmar" : "anterior",
      funciones: [...new Set(funcionesDe(quedan.flatMap((p) => p.temas)))].filter((n) =>
        new RegExp(`(?<![\\p{L}\\p{N}_$])${escapar(n)}\\s*\\(`, "u").test(codigo),
      ),
      ...(otros.length ? { sinCubrir: otros.map((ruta) => path.basename(ruta)) } : {}),
      // Resolver la discrepancia solo basta si es lo único que falta.
      otra: esperado ? "esperado" : quedan.flatMap((p) => (p.otra === "esperado" ? "distinta" : (p.otra ?? [])))[0],
      ...(esperado && quedan.some((p) => p.existente) ? { suite: true } : {}),
    }
  }
  const corto = (bien ? faltan : rutas).find((t) => motivos.has(t))
  const motivo = corto === undefined ? undefined : motivos.get(corto)
  const formula = motivo === "copia" ? formulas.get(corto!) : undefined
  if (bien && !faltan.length) {
    const [duda] = dudosos.values()
    const sinLanzar = dudosos.size === 0 ? pendienteDeEjecucion("anterior") : undefined
    if (sinLanzar) return { ...sinLanzar, contraste, ...(cortos.size ? { corta: true } : {}) }
    if (!duda && referencias.size) {
      const criteriosCambiados = [...referencias.values()].flatMap((ref) =>
        ref.estado === "cambio" ? [path.basename(ref.prueba.temas[0]!)] : [],
      )
      if (criteriosCambiados.length) return { ...base, estado: "por_confirmar", otra: "cambiado", criteriosCambiados }
    }
    if (!duda && debilitadas.size)
      return {
        ...base,
        estado: "por_confirmar",
        otra: "cambiado",
        criteriosCambiados: [...new Set(debilitadas.values())].map((t) => path.basename(t)),
        pruebasDebilitadas: [...debilitadas.keys()],
      }
    return {
      ...base,
      estado: duda ? "por_confirmar" : "suficiente",
      ...(cortos.size ? { corta: true } : {}),
      ...(duda ? { otra: duda } : {}),
    }
  }
  if (bien || (motivo === "arranque" && corto && faltan.includes(corto)))
    return {
      ...base,
      rutas: faltan,
      archivos: faltan.map((f) => path.basename(f)),
      estado: motivo ? "insuficiente" : "ninguna",
      motivo,
      formula,
    }
  if (motivo) return { ...base, estado: "insuficiente", motivo, formula }
  if (!anteriores.size) return { ...base, estado: "ninguna" }
  // Una prueba de otro archivo no permite afirmar que ya se comprobó el recién editado.
  const recientes = cambiados.filter(([, l]) => l.fin > ultimaPrueba)
  if (posterior === "junto" || recientes.every(([ruta]) => anteriores.has(ruta))) return { ...base, estado: "anterior" }
  return {
    ...base,
    estado: "anterior",
    primeraPrueba: recientes.some(([, l]) => l.nivel === "calculo") ? "calculo" : "decision",
  }
}

/**
 * Guiones creados en el pedido que parecían producto por tener una función con guarda que calcula, y de los que consta lo contrario: esa
 * función solo da el valor esperado, y todas sus comparaciones con el cambio se ejecutaron y pasaron. Ante la duda no se devuelven.
 */
function contrastados(
  ediciones: readonly Edicion[],
  ajenos: ReadonlySet<string>,
  ejecuciones: readonly Ejecucion[],
  deComprobar: (e: Edicion) => boolean,
) {
  const nuevos = ediciones.filter(
    (e) =>
      e.archivo.endsWith(".py") &&
      e.creado !== undefined &&
      e.creado === e.escritura?.codigo &&
      !CambioLogica.esPrueba(e.archivo) &&
      GuionPendiente.calculaResultado(e.archivo, e.creado),
  )
  if (!nuevos.length || !ejecuciones.length) return []
  const porRuta = Map.groupBy(ediciones, (e) => path.normalize(e.archivo))
  const rutas = [...new Set([...porRuta.keys(), ...ajenos])]
  // Otra configuración puede cambiar qué se carga o qué pruebas corren. De un archivo sin leer no se sabe si usa el guion.
  if (rutas.some((r) => PREPARA.test(path.basename(r)) || (CambioLogica.esCodigo(r) && !porRuta.has(r)))) return []
  return nuevos.flatMap((e) => {
    const ruta = path.normalize(e.archivo)
    if (ajenos.has(ruta) || porRuta.get(ruta)!.length !== 1) return []
    const modulo = path.basename(ruta, ".py")
    // Importarlo desde una orden también es usar su cálculo fuera de la comparación.
    if (ejecuciones.some((c) => nombra(c.orden.replaceAll(path.basename(ruta), ""), modulo))) return []
    const demas = [...porRuta].filter(([r]) => r !== ruta && !/\.(?:md|txt|rst)$/i.test(r))
    const producto = demas.filter(([r, historial]) => CambioLogica.esCodigo(r) && !deComprobar(historial[0]!))
    if (producto.some(([, historial]) => reune(e.creado!, ruta, historial))) return []
    const modos = VerificadorNuevo.modos({
      archivo: ruta,
      codigo: e.creado!,
      objetivos: producto.map(([r]) => ({ ruta: r, nombres: [ProgramaComprobacion.modulo(r)] })),
      otros: demas.flatMap(([, historial]) => historial.map((x) => x.completo ?? x.escritura?.codigo ?? x.parche)),
      nombra,
    })
    return modos && ejecuciones.some((c) => c.inicio >= e.fin && lanzaEntero(c, ruta, modos, rutas)) ? [ruta] : []
  })
}

/** Operaciones de un cálculo. La división entera y la exacta cuentan igual: cambiar una por otra no es otro método. */
const operaciones = (texto: string) =>
  (texto.replace(/->/g, "").match(/\*\*|\/\/|[*/%]/g) ?? []).map((o) => (o === "//" ? "/" : o))
/**
 * El guion reúne todas las operaciones de alguna función cambiada. Puede ser la misma fórmula con otros nombres o repartida en variables,
 * así que no consta que el valor esperado sea independiente.
 */
function reune(codigo: string, ruta: string, cambios: readonly Edicion[]) {
  const suyas = Map.groupBy(operaciones(CambioLogica.limpiar(codigo, ruta)), (o) => o)
  const funciones = cambios.flatMap((e) => {
    const puestas = e.parche.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++"))
    const texto = e.escritura?.codigo ?? puestas.map((l) => l.slice(1)).join("\n")
    return CambioLogica.limpiar(texto, e.archivo)
      .split(/^\s*(?:async\s+)?def\b.*$/m)
      .map(operaciones)
      .filter((o) => o.length > 0)
  })
  return (
    !funciones.length ||
    funciones.some((f) => [...Map.groupBy(f, (o) => o)].every(([o, v]) => v.length <= (suyas.get(o)?.length ?? 0)))
  )
}

const PYTEST = /^(?:pytest|(?:py|python[\d.]*)\s+-m\s+pytest)(?=\s|$)/
/** Opciones que no eligen, omiten ni sustituyen pruebas. */
const PYTEST_NEUTRA = /^(?:-[qvsx]+|--tb=\w+|--no-header)$/
/** La orden ejecutó ese guion con todas sus aserciones, terminó bien y un fallo se habría visto. */
function lanzaEntero(c: Ejecucion, ruta: string, modos: VerificadorNuevo.Modos, tocados: readonly string[]) {
  if (c.exit !== 0 || c.truncada || c.orden.includes("PYTEST_ADDOPTS")) return false
  const partes = c.partes
  return partes.some((segmento, i) => {
    const cwd = ProgramaComprobacion.carpetaEfectiva(
      c.carpeta,
      partes.slice(0, i).map((s) => s.texto),
    )
    if (!segmento.acredita || cwd === undefined || c.reemplazo(i, ruta)) return false
    const texto = programaDelSegmento(segmento.texto, cwd, tocados)?.texto
    if (!texto || EntornoPrueba.sinAssert(texto, c.orden, i)) return false
    const corredor = PYTEST.exec(texto)
    if (!corredor) {
      const principal = /^(?:py|python[\d.]*)\s/.test(texto) ? guionPrincipal(palabrasDe(texto), false) : undefined
      return modos.directo && principal !== undefined && path.resolve(cwd, principal) === ruta
    }
    // pytest solo recoge un archivo con otro nombre si se le pide por su ruta.
    const archivos = palabrasDe(texto.slice(corredor[0].length).replace(/\d?>&?\s*\S+/g, "")).filter(
      (w) => !PYTEST_NEUTRA.test(w),
    )
    return (
      modos.pytest &&
      archivos.every((w) => /^[^-].*\.py$/.test(w)) &&
      archivos.some((w) => path.resolve(cwd, w) === ruta) &&
      !/\b(?:skipped|deselected|xfailed|xpassed|no tests ran)\b/.test(c.salida)
    )
  })
}

/** Lo que una orden deja ver de un objetivo: por qué no vale, o con qué casos lo recorrió cada programa. */
type Caso = { llamadas: VariedadCasos.Llamada[]; seguido: boolean; asertos: number }
interface Pendiente {
  asercion: boolean
  cambioReferencia?: boolean
  orden: string
  cwd: string
  pytest: boolean
  corrida: string
  paso: string
  inicio: number
  vigente: boolean
  temas: string[]
  existente: boolean
  alcance: string[]
  /** Filtros por nombre con los que corrió. Vacío: ninguno. */
  nombradas: string[]
  programas: ProgramaComprobacion.Programa[]
  proyecto: boolean
  otra?: Resultado["otra"]
}
type Prueba = { motivo: NonNullable<Resultado["motivo"]>; formula?: string } | { motivo?: undefined; casos: Caso[] }

/** Opciones cuyo valor va detrás, para no tomarlo por un archivo. */
const CON_VALOR =
  /^-(?:t|k|g|n|c|p|run|-(?:grep|testNamePattern|test-name-pattern|filter|config|timeout|reporter|project|workspace))$/
/** Archivos o nombres que eligen qué pruebas corren. Vacío: todas. */
const filtrosDe = (argumentos: string) =>
  [...argumentos.replace(/\d?>&?\s*\S+|<<[\s\S]*$/g, "").matchAll(/"([^"]*)"|'([^']*)'|([^\s"']+)/g)]
    .map((m) => m[1] ?? m[2] ?? m[3]!)
    .filter(
      (w, i, todas) => !w.startsWith("-") && !/^(?:run|watch|\d+)$/.test(w) && !CON_VALOR.test(todas[i - 1] ?? ""),
    )
    .map((w) => w.replace(/::.*$/, "").replace(/\/?\.{3}$/, "") || ".")
function elige(filtro: string, cwd: string, archivo: string) {
  if (ProgramaComprobacion.dentro(path.resolve(cwd, filtro), archivo)) return true
  const relativo = path.relative(cwd, archivo).replaceAll("\\", "/")
  if (/[*?{]/.test(filtro)) return path.matchesGlob(relativo, filtro) || path.matchesGlob(relativo, "**/" + filtro)
  const nombre = /\.[A-Za-z]+$/.test(filtro) && !relativo.endsWith(filtro) ? filtro.split(".").join("/") : filtro
  return relativo.includes(nombre.replace(/^\.\//, ""))
}

/** Sigue el orden de las escrituras sin consultar el disco. Una escritura completa posterior de la herramienta
 * vuelve a dar una versión conocida. Al principio y al final de una orden pueden regir carpetas distintas. */
function conEscrituras(
  corridas: Corrida[],
  ediciones: Edicion[],
  reescrituras: Map<string, number>,
  intactos: Map<string, Set<string>>,
  sinCambioVisible: Map<string, (ruta: string) => boolean>,
) {
  const clave = (ruta: string) => path.normalize(ruta).toLowerCase()
  const porRuta = Map.groupBy(ediciones, (e) => clave(e.archivo))
  const registrar = (ruta: string, c: Corrida) => {
    const historial = porRuta.get(ruta)
    if (!historial || intactos.get(c.id)?.has(ruta) || sinCambioVisible.get(c.id)?.(ruta)) return
    // Si se observó el cambio, el fin del evento de shell no sustituye la hora de la marca.
    if (historial.some((e) => e.observacion === c.id)) return
    for (const e of historial) {
      if (e.inicio === undefined || c.fin <= e.fin) continue
      const archivo = path.normalize(e.archivo)
      reescrituras.set(archivo, Math.max(reescrituras.get(archivo) ?? 0, c.fin))
    }
  }
  type Cambio = { orden: Corrida; indice: number; incierto?: boolean }
  const cambios = new Map<string, Cambio[]>()
  const patrones: (Cambio & { patron: string })[] = []
  return corridas.map((c) => {
    const partes = OrdenShell.segmentos(c.orden, false, c.exit === 0 && !c.truncada ? c.salida : undefined)
    const variables = new Map<string, string>()
    const pila: string[] = []
    let cwd = c.carpeta
    for (const [indice, parte] of partes.entries()) {
      const fija = /^(\w+)=(["']?)([\w./+-]+)\2$/.exec(parte.texto)
      const asignada = /^(?:for\s+|read\s+)(\w+)\b|^(\w+)=/.exec(parte.texto)
      if (asignada) variables.delete(asignada[1] ?? asignada[2]!)
      if (fija && fija[3]!.length <= 4096) variables.set(fija[1]!, fija[3]!)
      const expandir = (s: string) => {
        // Una orden anterior puede haber expandido la carpeta. Acotar referencias repetidas a PWD.
        if (s.length > 4096 || (s.match(/\$/g)?.length ?? 0) > 8 || cwd.length > 4096) return "*"
        return s.replace(/\$\{?(\w+)\}?/g, (_, nombre) => (nombre === "PWD" ? cwd : (variables.get(nombre) ?? "*")))
      }
      const { destinos, sinDestino } = OrdenShell.archivos(parte.texto, partes[indice - 1]?.texto)
      for (const destino of destinos) {
        const expandido = expandir(destino)
        const ruta = clave(path.resolve(cwd, expandido))
        if (/[*?{\[]/.test(ruta)) {
          // Distinguir una ruta desconocida de un patrón real como tar*.mjs.
          const incierto =
            (sinDestino && destinos.length === 1) || (expandido === "*" && /^\$(?:\w+|\{\w+\})$/.test(destino))
          patrones.push({ orden: c, indice, patron: ruta, incierto })
          continue
        }
        registrar(ruta, c)
        const lista = cambios.get(ruta) ?? []
        lista.push({ orden: c, indice })
        cambios.set(ruta, lista)
      }
      const salto = /^(cd|pushd)\s+(?:--\s+)?(?:"([^"]+)"|'([^']+)'|([^\s<>]+))/.exec(parte.texto)
      if (salto) {
        if (salto[1] === "pushd") pila.push(cwd)
        cwd = path.resolve(cwd, expandir(salto[2] ?? salto[3] ?? salto[4]!))
      }
      if (/^popd\b/.test(parte.texto)) cwd = pila.pop() ?? c.carpeta
    }

    const reemplazo = (indice: number, archivo: string, producto = false) => {
      const ruta = clave(archivo)
      const historial = porRuta.get(ruta)
      const afecta = (m: Cambio) => {
        if (m.orden === c ? m.indice >= indice : m.orden.inicio > c.inicio) return false
        if (producto && m.orden !== c && intactos.get(m.orden.id)?.has(ruta)) return false
        if (producto && historial?.some((e) => e.parte === m.orden.id)) return false
        // La primera edición del producto establece el cambio que se debe probar. Una orden imprecisa
        // anterior no pudo deshacerlo. Un retoque posterior no recupera un guion, sus datos ni una versión perdida.
        const primera = historial?.[0]
        if (
          producto &&
          m.incierto &&
          primera?.inicio !== undefined &&
          primera.inicio >= m.orden.fin &&
          primera.fin <= c.inicio
        )
          return false
        return !historial?.some((e) => e.escritura && e.escritura.inicio >= m.orden.fin && e.fin <= c.inicio)
      }
      return patrones.findLast((m) => afecta(m) && coincideRuta(ruta, m.patron)) ?? cambios.get(ruta)?.findLast(afecta)
    }
    /** La misma orden sustituyó, borró o apartó el archivo después de esa parte. Darle formato no lo repone. */
    const rehecho = (indice: number, archivo: string) =>
      !!cambios.get(clave(archivo))?.some((m) => {
        if (m.orden !== c || m.indice <= indice) return false
        return /^(?:cp|mv|rm|unlink|install|rsync|tee)\b|^git\s+(?:checkout|restore|stash|reset)\b|>/.test(
          partes[m.indice]!.texto,
        )
      })
    /** La misma orden escribió el archivo a la vista antes de esa parte. */
    const escrito = (indice: number, archivo: string) =>
      !!cambios.get(clave(archivo))?.some((m) => m.orden === c && m.indice < indice)
    return { ...c, partes, reemplazo, rehecho, escrito, hayEscrituras: cambios.size > 0 || patrones.length > 0 }
  })
}

function coincideRuta(ruta: string, patron: string) {
  // No expandir productos de alternativas ni rangos construidos por la shell.
  if (patron.length > 4096 || (patron.match(/[*?{\[]/g)?.length ?? 0) > 8) return true
  const simple = patron.replace(/\{[^{}]*\}/g, "*")
  return simple.includes("{") || path.matchesGlob(ruta, simple)
}

type Ejecucion = ReturnType<typeof conEscrituras>[number]

interface Corrida {
  id: string
  paso: string
  orden: string
  carpeta: string
  /** Carpeta del proyecto. Lo que corre fuera puede ser otra copia. */
  raiz: string
  inicio: number
  fin: number
  exit: number | null | undefined
  truncada: boolean
  salida: string
}

/** Órdenes terminadas, en orden. Una en segundo plano cuenta con el resultado de `shell_wait` y la hora en que arrancó. */
function corridas(pasos: ReturnType<typeof turno>): Corrida[] {
  const enMarcha = new Map<string, Omit<Corrida, "exit" | "truncada" | "salida" | "fin"> | null>()
  return pasos.flatMap(({ info, parts }) =>
    parts.flatMap((part): Corrida[] => {
      if (part.type !== "tool" || part.metadata?.providerExecuted || part.state.status !== "completed") return []
      const { input, metadata, time, output } = part.state
      // Se conserva el código real en la herramienta. Aquí solo sirve como evidencia de la versión editada.
      const exit =
        metadata?.lazunox_id_repetido === true || (metadata?.exit === 0 && metadata?.guionSinConfirmar)
          ? undefined
          : metadata?.exit
      const fin = { fin: time.end, exit, truncada: metadata?.truncated === true, salida: output }
      const shell = metadata?.shellId
      if (part.tool === "shell_wait") {
        const corrida = typeof shell === "string" && input?.shell_id === shell ? enMarcha.get(shell) : undefined
        if (!corrida) return []
        if (metadata?.running && !input.terminate && !metadata.interrupted) return []
        // El resultado se cuenta una vez. Cortada a mano no dice nada.
        enMarcha.set(shell, null)
        return input.terminate || metadata?.interrupted ? [] : [{ ...corrida, ...fin }]
      }
      if ((part.tool !== "bash" && part.tool !== "shell") || typeof input?.command !== "string") return []
      const carpeta = path.resolve(info.path.cwd, typeof input.workdir === "string" ? input.workdir : ".")
      // Sin repositorio la raíz guardada es la del disco: vale la carpeta de la sesión.
      const raiz = path.dirname(info.path.root) === info.path.root ? info.path.cwd : info.path.root
      const corrida = { id: part.id, paso: info.id, orden: input.command, carpeta, raiz, inicio: time.start }
      if (metadata?.running) {
        if (typeof shell === "string") enMarcha.set(shell, enMarcha.has(shell) ? null : corrida)
        return []
      }
      return metadata?.interrupted ? [] : [{ ...corrida, ...fin }]
    }),
  )
}

const contraejemplo = (messages: readonly SessionV1.WithParts[], desde: number, hasta: number) =>
  messages.some(
    (m) =>
      m.info.time.created >= desde &&
      m.info.time.created <= hasta &&
      m.parts.some((p) => p.type === "text" && p.metadata?.[MARCA] === "contraejemplo"),
  )

/** Respuestas del asistente en el pedido actual, sin contar las de pedidos anteriores que sigan visibles. */
export const pasosDados = (messages: readonly SessionV1.WithParts[]) => turno(messages).length

const NIEGA = String.raw`(?:no|sin|nunca|don't|do not|without|never)`
/** Lo que se pide no ejecutar es todo, o son las pruebas. «No ejecutes el script en producción» deja probar aquí. */
const SIN_EJECUTAR = new RegExp(
  String.raw`\b${NIEGA}\s+(?:lo\s+|la\s+|los\s+|las\s+)?(?:ejecutes|ejecutar|ejecutarlo|corras|correr|lances|lanzar|run|running|execute|executing)(?:\s+(?:(?:ning[uú]n[ao]?|las?|los?|el|más|any|the|it|this)\s+)*(?:pruebas?|tests?|suite|nada|anything|código|code|programas?|comandos?|commands?|it|this))?\s*(?=$|[.,;:!?)\n]|\s(?:y|e|ni|o|and|or|nor|por|porque|please|solo|just|todavía|aún|yet|ahora|now)\b)`,
  "iu",
)
const SIN_PROBAR = new RegExp(
  String.raw`\b${NIEGA}\s+(?:lo\s+|la\s+|los\s+|las\s+)?(?:pruebes|probar|verifiques|verificar|compruebes|comprobar|test|testing|verify|verifying)\b`,
  "iu",
)
const SIN_PRUEBAS =
  /(?:\b(?:no\s+(?:hagas|realices|necesito|quiero|hace(?:n)?\s+falta)|omite|s[aá]ltate|sin(?:\s+(?:hacer|realizar))?|without|don't\s+(?:do|need|want)|do\s+not\s+(?:do|need|want))|(?<!\b(?:not|n't|never)\s)\bskip(?:ping)?)\s+(?:(?:ning[uú]n[ao]?|las?|los?|más|any|the|more)\s+)*(?:pruebas?|tests?|testing|verificaci(?:ón|ones)|comprobaci(?:ón|ones))\b/iu
/** Solo limita dónde, o habla de algo que está sin pruebas. */
const ACOTA =
  /\ben\s+(?:producci[oó]n|prod|el\s+servidor|la\s+nube)\b|\b(?:in|on|against)\s+(?:production|prod|the\s+server)\b/iu
const DESCRIBE =
  /\b(?:est[aá]n?|sigue|qued[oóa]|hay|tiene|había|is|are|was)\s+(?:\S+\s+){0,2}?(?:sin|without)\s+(?:pruebas?|tests?)\b/iu
export const prohibe = (pedido: string) =>
  pedido.split(/(?<=[.;!?\n])\s*/).some((frase) => {
    if (ACOTA.test(frase)) return false
    return SIN_EJECUTAR.test(frase) || SIN_PROBAR.test(frase) || (SIN_PRUEBAS.test(frase) && !DESCRIBE.test(frase))
  })

export function avisados(messages: readonly SessionV1.WithParts[]) {
  const inicio = messages.findLastIndex(Continuidad.pedidoReal)
  return new Set(
    (inicio === -1 ? [] : messages.slice(inicio)).flatMap((m) =>
      m.parts.flatMap((p) =>
        p.type === "text" && typeof p.metadata?.[MARCA] === "string" ? [p.metadata[MARCA] as string] : [],
      ),
    ),
  )
}

export const falta = (r: Resultado) => r.estado !== "no_aplica" && r.estado !== "suficiente"

/** Deshacer una edición no demuestra que el código original pase la prueba que falló.
 * Conservar solo la discrepancia documentada, sin pedir un nuevo turno ni alertar por dos éxitos. */
export function trasRevertir(
  visto: Resultado,
  resultado: Resultado,
  revertidos: ReadonlySet<string>,
): Resultado | undefined {
  if (falta(resultado)) return resultado
  const rutas = visto.referenciasPendientes?.filter((ruta) => revertidos.has(ruta))
  if (!rutas?.length) return
  return {
    estado: "por_confirmar",
    archivos: rutas.map((ruta) => path.basename(ruta)),
    rutas,
    otra: "cambiado",
    fallo: false,
  }
}

/** Al cerrar solo falta averiguar si el parche modificó la lógica de estos guiones. */
export const porConfirmar = <T extends { archivo: string }>(r: Resultado | undefined, porLeer: T[]) =>
  r?.sinLanzar ? porLeer.filter((c) => r.rutas.includes(path.normalize(c.archivo))) : porLeer

/** La versión final está comprobada, pero queda una duda sobre la exigencia anterior. */
export const soloDuda = (r: Resultado) => !!r.otra && !r.fallo

/**
 * Lo que consta al leer los parches, salvo que tape un fallo que otra comprobación no resolvió. El parche de un archivo de comprobación
 * reescrito parece lógica sin comprobar: haría pedir otra comprobación en vez de lo que falta, o pedir donde solo había que avisar.
 */
export function alLeer(directo: Resultado | undefined, leido: Resultado) {
  if (directo?.sinLanzar) {
    if (leido.fallo || !falta(leido) || leido.sinLanzar || soloDuda(leido)) return leido
    const rutas = directo.rutas.filter((ruta) => leido.rutas.includes(ruta))
    if (!rutas.length || rutas.length === directo.rutas.length) return directo
    const archivos = rutas.map((ruta) => path.basename(ruta))
    return { ...directo, rutas, archivos, editados: archivos }
  }
  // Un fallo documentado tiene prioridad sobre una duda entre dos ejecuciones exitosas.
  if (directo?.criteriosCambiados && leido.fallo) return leido
  if (directo?.pruebasDebilitadas && falta(leido) && !soloDuda(leido)) {
    const guiones = new Set(directo.pruebasDebilitadas)
    if (leido.rutas.some((ruta) => !guiones.has(ruta) && !directo.rutas.includes(ruta))) return leido
  }
  if (leido.criteriosCambiados && (directo?.fallo || (directo?.otra === "cambiado" && !directo.criteriosCambiados)))
    return directo
  if ((directo?.otra !== "cambiado" && directo?.otra !== "esperado") || !falta(leido)) return leido
  // Si ya consta que cambió lo esperado y no el código, reescribir la comprobación no es haberlo corregido.
  return soloDuda(leido) && directo.otra !== "esperado" ? leido : directo
}

/** Qué aviso toca, si toca alguno. `undefined` con un estado sin acreditar significa que ya se usaron las oportunidades. */
export function siguiente(r: Resultado, dados: ReadonlySet<string>): Aviso | undefined {
  if (!falta(r) || r.otra === "cambiado") return
  if (r.fallo && !dados.has("contraejemplo")) return "contraejemplo"
  return dados.size ? undefined : "pedir"
}

const lista = (archivos: readonly string[]) => {
  const nombres = [...new Set(archivos)].filter((a) => /^[\p{L}\p{N}_.@ -]{1,80}$/u.test(a)).slice(0, 3)
  return nombres.length ? nombres.map((n) => `\`${n}\``).join(", ") : "el código"
}

/**
 * Indicación guardada junto al resultado de una herramienta. El modelo la lee antes de redactar la respuesta final, así que no cuesta otro
 * turno. `antes`: hay un cambio de lógica por comprobar. `repetir`: se editó después de comprobarlo. `ampliar`: la comprobación hecha se queda
 * corta. `precisar`: ya se amplió y aún queda un punto concreto. Una vez cada una por pedido, y nunca dos veces el mismo texto.
 */
export const NOTA = "lazunox_comprobacion_nota"
export type Nota = (typeof NOTAS)[number]
const NOTAS = ["antes", "repetir", "ampliar", "precisar"] as const

const notaDe = (part: SessionV1.Part) => {
  if (part.type !== "tool" || part.state.status !== "completed") return
  const nota = part.state.metadata?.[NOTA] as { tipo?: unknown; texto?: unknown; contraste?: unknown } | undefined
  const tipo = NOTAS.find((n) => n === nota?.tipo)
  if (tipo && typeof nota?.texto === "string") return { tipo, texto: nota.texto, contraste: nota.contraste }
}

/** Lo que se añade al resultado al enviarlo. Aparte del propio resultado: quien lo analiza no debe leer esto como salida del programa. */
export const textoNota = (part: SessionV1.Part) => {
  const nota = notaDe(part)
  return nota ? `\n\n<system-reminder>\n${nota.texto}\n</system-reminder>` : ""
}

export function notas(messages: readonly SessionV1.WithParts[]) {
  return new Map(
    turno(messages).flatMap((m) => m.parts.flatMap(notaDe).flatMap((n) => (n ? [[n.tipo, n] as const] : []))),
  )
}

/** Resultado recién obtenido donde cabe una indicación. */
export function anotable(messages: readonly SessionV1.WithParts[]) {
  const ultimo = turno(messages).at(-1)
  if (!ultimo || ultimo.info.error) return
  const part = ultimo.parts.findLast(
    (p) => p.type === "tool" && p.state.status === "completed" && !p.metadata?.providerExecuted,
  )
  return part?.type === "tool" && part.state.status === "completed" && !part.state.time.compacted
    ? { part, state: part.state }
    : undefined
}

/** El último paso editó o ejecutó algo. Lo demás no cambia qué falta por comprobar. */
export function interesa(messages: readonly SessionV1.WithParts[]) {
  const ultimo = messages.findLast((m) => m.info.role === "assistant")
  return !!ultimo?.parts.some(
    (p) =>
      p.type === "patch" ||
      (p.type === "tool" && /^(?:edit|write|apply_patch|multiedit|bash|shell|shell_wait)$/.test(p.tool)),
  )
}

interface Dadas {
  has(tipo: Nota): boolean
  get?(tipo: Nota): { texto: string; contraste?: unknown } | undefined
}

/** Qué indicación toca tras este paso, si toca alguna. */
export function nota(visto: Resultado, dadas: Dadas): { tipo: Nota; texto: string; contraste?: string } | undefined {
  // Lo que se podía comprobar ya se comprobó: esa duda es para la persona, no otro encargo.
  const r: Resultado = visto.otra === "cambiado" || visto.sinLanzar ? { ...visto, estado: "suficiente" } : visto
  if (falta(r) && !dadas.has("antes"))
    return {
      tipo: "antes",
      texto: [
        `Cambiaste la lógica de ${lista(r.archivos)}. Al terminar de editar y antes de escribir la respuesta final, haz una comprobación independiente además de las pruebas relacionadas del proyecto.`,
        ...(r.motivo ? [porque(r)] : []),
        como(r),
        UNA_ORDEN,
        REPETIR,
        PRUDENCIA,
        "Si ambas pasan en la versión final, cierra sin repetirlas. Informa del cambio, las pruebas y sus límites.",
      ].join(" "),
    }
  if (r.estado === "anterior" && !dadas.has("repetir")) {
    if (r.primeraPrueba)
      return {
        tipo: "repetir",
        texto: [
          `Aún falta comprobar la versión actual de ${lista(editados(r))}. Hazlo antes de responder e incluye las pruebas del proyecto relacionadas.`,
          como({ ...r, nivel: r.primeraPrueba }),
          UNA_ORDEN,
        ].join(" "),
      }
    return {
      tipo: "repetir",
      texto: `${
        r.posterior === "junto"
          ? `Editaste y comprobaste ${lista(editados(r))} en la misma orden, y no se ve que la comprobación fuera posterior.`
          : `Volviste a editar ${lista(editados(r))} después de comprobarlo.`
      } Antes de responder, repite sobre esta versión la comprobación completa y las pruebas del proyecto relacionadas.`,
    }
  }
  if (r.fallo && r.otra === "esperado" && !dadas.has("precisar"))
    return {
      tipo: "precisar",
      texto: [pendiente(r), RESUELVE, r.suite ? SUITE : "", "Hazlo antes de la respuesta final e inclúyelo en ella."]
        .filter(Boolean)
        .join(" "),
      contraste: r.contraste,
    }
  // Decirlo ahora, y con el punto que falta, evita redactar un cierre que habría que repetir.
  if (r.fallo && r.otra && !dadas.has("precisar"))
    return {
      tipo: "precisar",
      texto: [
        pendiente(r),
        REPASA,
        r.nivel === "calculo" ? DOMINIO : "",
        UNA_ORDEN,
        "Hazlo antes de escribir la respuesta final.",
      ]
        .filter(Boolean)
        .join(" "),
      contraste: r.contraste,
    }
  // Se intentó otra vez y sigue sin constar: se recuerda una sola vez, y solo si hay una comprobación nueva.
  if (r.estado === "por_confirmar" && !dadas.has("repetir") && dadas.get?.("precisar")?.contraste !== r.contraste)
    return {
      tipo: "repetir",
      texto:
        r.otra === "esperado"
          ? `${pendiente(r)} ${RESUELVE}`
          : `${pendiente(r)} Sigue pendiente lo que se indicó antes: complétalo antes de escribir la respuesta final.`,
      contraste: r.contraste,
    }
  const tipo = (["ampliar", "precisar"] as const).find((t) => !dadas.has(t))
  if (!tipo) return
  if (r.estado === "insuficiente" && r.motivo) {
    const { contraste } = r
    const texto = [porque(r), "Completa solo lo que falta antes de responder.", como(r), UNA_ORDEN].join(" ")
    const igual = NOTAS.map((n) => dadas.get?.(n)).find((n) => n?.texto === texto)
    if (!igual) return { tipo, texto, contraste }
    // Leer un archivo o mirar el estado no cambia nada: ya está dicho.
    if (igual.contraste === contraste) return
    return {
      tipo,
      texto: `La nueva comprobación tampoco basta. ${porque(r)} Sigue pendiente lo que se indicó antes: complétalo antes de escribir la respuesta final.`,
      contraste,
    }
  }
  if (r.corta && tipo === "ampliar")
    return {
      tipo: "ampliar",
      texto:
        "La comprobación pasó, pero una de las entradas quedó fija o solo tomó unos pocos valores. Si admite más, repítela antes de responder cruzando muchos valores de esa entrada con magnitudes pequeñas, medianas y grandes de las demás. Si no admite más, no hace falta: sigue y responde.",
    }
}

const POR_QUE: Record<NonNullable<Resultado["motivo"]>, string> = {
  copia: "La comprobación que hiciste repite la misma fórmula del código, así que comparte sus errores.",
  casos: "La comprobación que hiciste cubre muy pocos valores para un cálculo que puede fallar solo con algunos.",
  sueltas:
    "La comprobación que hiciste no mueve las entradas de forma independiente: cada una cambia con las demás fijas o atada a otra, y así no se ven los fallos que solo aparecen al combinarlas.",
  contraste: "Imprimiste resultados, pero nada los comparó con un valor esperado.",
  inactiva:
    "La orden terminó con código 0, pero no consta que corrieran sus comparaciones: están en una función que nadie llama, en una prueba omitida o después de una salida del programa. Llámalas o lánzalas con el corredor del proyecto.",
  version:
    "La orden terminó con código 0, pero antes de la prueba corrió otro programa y después se volvieron a escribir los archivos, así que no consta qué versión se comprobó. Repite solo la comprobación en una llamada separada.",
  salida:
    "La orden no permite ver si falló la prueba. Repite solo la comprobación pendiente en una llamada separada. El motor ya recibe el código de salida.",
  arranque:
    "La comprobación que intentaste no llegó a arrancar, así que no dice nada del código. Lánzala de otra forma.",
}

/** Con la línea repetida a la vista, basta con contrastar esa. */
const porque = (r: Resultado) =>
  r.motivo === "copia" && r.formula && r.formula.length <= 160 && !/[`\n]/.test(r.formula)
    ? `La comprobación que hiciste repite la misma fórmula del código, \`${r.formula}\`, así que comparte sus errores. Calcula por otra vía los casos que pasan por esa línea.`
    : POR_QUE[r.motivo!]
const DESPUES: Record<NonNullable<Resultado["otra"]>, string> = {
  cambiado: "Después pasó otra, pero no se pudo confirmar que exija lo mismo.",
  esperado:
    "Después pasó otra con los mismos casos, en la que cambió lo que se esperaba y no el código. Eso no dice cuál de las dos cuentas es la correcta.",
  distinta: "Después pasó otra, pero no se puede confirmar que repita los casos que fallaron.",
  tapada: `La versión final no ha pasado esa misma comprobación. ${POR_QUE.salida}`,
  arranque: `La versión final no ha pasado esa misma comprobación. ${POR_QUE.arranque}`,
}
const afectados = (r: Resultado) => {
  if (!r.sinCubrir?.length) return r.archivos
  const propios = r.archivos.filter((a) => !r.sinCubrir?.includes(a))
  return propios.length ? propios : r.archivos
}
const sinComprobar = (r: Resultado) =>
  r.sinCubrir?.length ? ` Además falta una comprobación independiente de ${lista(r.sinCubrir)}.` : ""
const pendiente = (r: Resultado) =>
  `Una comprobación de ${r.funciones?.length ? lista(r.funciones) : lista(afectados(r))} encontró una diferencia${
    r.otra ? `. ${DESPUES[r.otra]}` : " y la versión final no ha pasado esa misma comprobación."
  }${sinComprobar(r)}`
const REPASA =
  "Averigua qué lado se equivocaba y, si era el código, corrige la causa. Después ejecuta de nuevo sobre la última versión la comprobación que falló, con sus mismos casos y valores esperados; puedes añadir más."
/** Las dos ya se ejecutaron sobre este código: repetirlas no aporta nada. Lo que decide tiene que venir de otro sitio. */
const RESUELVE =
  "No repitas ninguna de las dos: eso no lo decide. Resuelve el caso que falló con algo ajeno al código y a esas comprobaciones: lo que dice el pedido, una especificación del proyecto o ese caso calculado a mano paso a paso. Si la primera cuenta era la correcta, recupérala, corrige el código y repite la comprobación completa. Si lo era la nueva, no la ejecutes otra vez: di el caso, el valor que corresponde y de dónde sale. Si nada lo decide, dilo."
const SUITE = "Ejecuta aparte las pruebas del proyecto: iban en la orden que falló y no consta que pasaran."

const como = (r: Resultado) =>
  r.nivel === "calculo"
    ? `Prueba el código real con cientos de casos baratos. Genera límites y valores intermedios con bucles cortos. Si hay varias entradas, crúzalas en el mismo recorrido. ${DOMINIO} Calcula el valor esperado por otra vía (biblioteca estándar, aritmética exacta o inversa), sin copiar la fórmula.`
    : "Ejercita el código real a ambos lados de la condición y contrasta los resultados con el pedido."
/** Un cálculo exacto con enteros puede fallar con decimales. Qué admite cada entrada lo dice el pedido, no nosotros. */
const DOMINIO =
  "Para cada entrada, si puede llevar decimales incluye valores con una y varias cifras decimales en ese mismo recorrido. Omítelos si solo puede ser entera."
const UNA_ORDEN =
  "Usa una orden breve con un assert directo por caso. Deja la prueba al final, sin echo, tuberías ni comandos posteriores. Muestra solo el primer fallo y termina con error si ocurre."
const REPETIR = "Si falla, corrige la causa y repite todo sobre la última versión, incluido el caso fallido."
const PRUDENCIA =
  "Respeta el alcance y los permisos. No impongas reglas no pedidas ni dejes archivos auxiliares. Declara lo que no pudiste comprobar."

export function texto(aviso: Aviso, r: Resultado) {
  if (aviso === "contraejemplo" && r.otra === "esperado")
    return [
      pendiente(r),
      RESUELVE,
      r.suite ? SUITE : "Ejecuta las pruebas del proyecto solo si no han corrido sobre esta versión.",
      PRUDENCIA,
      "Al terminar responde de nuevo completo: qué cambiaste, qué comprobaste, cómo resolviste la discrepancia y qué quedó sin comprobar.",
    ].join(" ")
  return [
    aviso === "contraejemplo"
      ? `${pendiente(r)} ${REPASA} Ejecuta también las pruebas del proyecto.`
      : `Cambiaste la lógica de ${lista(r.archivos)} y falta una comprobación independiente posterior al último cambio. ${
          r.motivo ? porque(r) : "Repetir las pruebas que ya existían no la sustituye."
        } Hazla ahora, antes de cerrar.`,
    r.sinLanzar
      ? "Si ese archivo es la propia comprobación, basta con ejecutarlo en su versión final y corregir lo que falle."
      : "",
    como(r),
    UNA_ORDEN,
    aviso === "pedir" ? REPETIR : "",
    PRUDENCIA,
    "Al terminar responde de nuevo completo: qué cambiaste, qué comprobaste y qué quedó sin comprobar.",
  ]
    .filter(Boolean)
    .join(" ")
}

const editados = (r: Resultado) => (r.editados?.length ? r.editados : r.archivos)
const SIN_CONFIRMAR: Record<NonNullable<Resultado["otra"]>, string> = {
  cambiado:
    "pasó otra, pero no se pudo confirmar que exija lo mismo. Puede que se corrigiera el código o que solo cambiara lo que se esperaba.",
  esperado:
    "pasó otra con los mismos casos, en la que cambió el valor esperado y no el código. No se pudo confirmar cuál de los dos valores es el correcto.",
  distinta: "pasó otra comprobación, pero no se pudo confirmar que repita los casos que antes fallaron.",
  tapada: "se hizo otra comprobación, pero no permite ver si falló. Lo que antes falló quedó sin confirmar.",
  arranque: "la comprobación que se intentó no llegó a arrancar. Lo que antes falló quedó sin confirmar.",
}
const SOLO = {
  proyecto: "solo pasaron las pruebas que ya existían. La versión final quedó sin una comprobación independiente.",
  mirada: "solo se mostraron resultados, sin compararlos con lo esperado. La versión final quedó sin comprobar.",
}

/** Lo que ve la persona cuando el pedido se cierra sin poder confirmar el cambio. */
export function limite(r: Resultado) {
  const de = lista(afectados(r))
  if (r.sinLanzar)
    return `Aviso de Lazunox: no consta que se ejecutara la última versión de ${de}, así que quedó sin comprobar.`
  if (r.pruebasDebilitadas && r.criteriosCambiados)
    return `Aviso de Lazunox: se relajó la comprobación de ${lista(r.criteriosCambiados)} antes de ejecutarla. Que pase ahora no confirma que se cumpla el criterio inicial.`
  if (r.criteriosCambiados)
    return `Aviso de Lazunox: al cambiar ${lista(r.criteriosCambiados)} también cambió lo que exigía la prueba. Ambas comprobaciones pasaron, pero falta confirmar que la versión final cumpla el criterio original.`
  if (r.otra && (r.estado === "fallida" || r.otra === "esperado" || r.otra === "cambiado"))
    return `Aviso de Lazunox: una comprobación de ${de} falló. Después ${SIN_CONFIRMAR[r.otra]}${
      r.suite ? " Tampoco consta que pasen las pruebas del proyecto." : ""
    }${sinComprobar(r)}`
  if (r.fallo && r.estado === "fallida")
    return `Aviso de Lazunox: una comprobación de ${de} falló y sigue sin resolverse, así que el cambio no está confirmado.${sinComprobar(r)}`
  if (r.estado === "por_confirmar" && r.otra)
    return `Aviso de Lazunox: después de la última edición de ${de} ${SIN_CONFIRMAR[r.otra]}${sinComprobar(r)}`
  if (r.estado === "anterior") {
    const antes = r.fallo
      ? ` Antes había fallado una comprobación, y no consta que esté resuelto.${sinComprobar(r)}`
      : ""
    if (r.posterior === "junto")
      return `Aviso de Lazunox: ${de} se editó y se comprobó en la misma orden, y no se pudo ver que la comprobación fuera posterior.${antes}`
    if (r.posterior) return `Aviso de Lazunox: después de la última edición de ${de} ${SOLO[r.posterior]}${antes}`
    return `Aviso de Lazunox: hubo cambios en ${lista(editados(r))} después de la última comprobación. La versión final quedó sin comprobar.${antes}`
  }
  if (r.motivo === "arranque")
    return `Aviso de Lazunox: la comprobación de ${de} no llegó a arrancar, así que el cambio quedó sin comprobar.`
  if (r.motivo === "inactiva" || r.motivo === "version")
    return `Aviso de Lazunox: la orden que comprobaba ${de} terminó con código 0, pero no se pudo confirmar qué casos se ejecutaron.`
  if (r.estado === "insuficiente")
    return `Aviso de Lazunox: la comprobación de ${de} no basta para confirmar que el cambio sea correcto en todos los casos.`
  return `Aviso de Lazunox: el cambio en ${de} quedó sin una comprobación independiente.`
}

export * as ComprobacionCambio from "./comprobacion-cambio"
