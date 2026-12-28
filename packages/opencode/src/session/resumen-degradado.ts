// Lazunox (19-12-2026, resumen vacío): resumen DETERMINISTA para cuando el modelo no devuelve ningún texto de resumen ni tras el reintento.
//
// Sin él, una compactación automática con el resumen vacío dejaba la sesión atascada: el historial no se reemplazaba, cada mensaje nuevo
// volvía a desbordar, volvía a compactar y volvía a fallar. Este resumen se arma SOLO con lo que el motor ya conserva (resumen previo,
// objetivo, lista de tareas, pedidos de la persona, últimas respuestas y archivos tocados) y se marca como incompleto.
//
// Puro: sin servicios ni modelo. El texto de la conversación sigue siendo DATO (igual que en un resumen del modelo): se copia acotado, nunca
// se interpreta. Sigue la plantilla de `SUMMARY_TEMPLATE` (mismos encabezados que comprueba `resumen-robusto.ts`).

/** Aviso al principio del resumen degradado (lo ven la persona y el modelo). */
export const AVISO_DEGRADADO =
  "[Resumen automático incompleto] El modelo no devolvió un resumen de la conversación; el motor construyó este a partir de lo que conserva " +
  "(objetivo, tareas, pedidos de la persona, últimas respuestas, acciones y archivos tocados). Puede faltar detalle: si algo no cuadra, revisa los archivos antes de seguir."
/** Valor de `metadata.lazunox_resumen` de la parte de texto del resumen degradado. */
export const MARCA_DEGRADADO = "degradado"
/** Tope absoluto del texto (caracteres) aunque el modelo tenga mucho contexto: el resumen debe dejar sitio a la conversación nueva. */
export const MAX_CARACTERES = 12_000
const MAX_PEDIDOS = 12
const MAX_PEDIDO = 600
const MAX_PRIMER_PEDIDO = 1_500
const MAX_RESPUESTAS = 3
const MAX_RESPUESTA = 500
const MAX_ARCHIVOS = 40
const MAX_PREVIO = 4_000
const MAX_ACCIONES = 15
const MAX_ACCION = 160

type Parte = {
  type: string
  text?: string
  synthetic?: boolean
  ignored?: boolean
  tool?: string
  metadata?: Record<string, unknown>
  state?: { status?: string; input?: unknown; output?: unknown; error?: unknown; metadata?: Record<string, unknown> }
}
type Mensaje = { info: { role: string; sessionID?: string; summary?: unknown; finish?: string; error?: unknown }; parts: ReadonlyArray<Parte> }
type Tarea = { content: string; status: string }

const recortar = (texto: string, max: number) => {
  const limpio = texto.replace(/\r/g, "").trim()
  return limpio.length <= max ? limpio : `${limpio.slice(0, max)} […]`
}
// Cada elemento de lista ocupa UNA línea (así `deDegradado` puede volver a leerla).
const enLinea = (texto: string, max: number) => recortar(texto.replace(/\s+/g, " "), max)
// Una línea copiada no puede abrir otro encabezado de la plantilla ni cerrar el bloque.
const plano = (texto: string) => texto.replace(/^([\t ]*)#/gm, "$1\\#")

const RUTA_CLAVES = ["filePath", "file_path", "path", "filename"] as const
const ESCRIBE = new Set(["write", "edit", "multiedit", "apply_patch", "patch"])

/** Texto escrito por la persona (sin partes sintéticas ni ignoradas). */
function textoPersona(m: Mensaje) {
  return m.parts
    .filter((p) => p.type === "text" && !p.synthetic && !p.ignored && typeof p.text === "string")
    .map((p) => p.text!)
    .join("\n")
    .trim()
}

function textoAsistente(m: Mensaje) {
  return m.parts
    .filter((p) => p.type === "text" && !p.ignored && typeof p.text === "string")
    .map((p) => p.text!)
    .join("\n")
    .trim()
}

/** Archivos tocados por herramientas (solo rutas cortas y sin saltos de línea), con «escrito» si alguna herramienta lo modificó. */
export function archivosTocados(messages: ReadonlyArray<Mensaje>): Array<{ ruta: string; escrito: boolean }> {
  const vistos = new Map<string, boolean>()
  for (const m of messages) {
    if (m.info.role !== "assistant") continue
    for (const p of m.parts) {
      if (p.type !== "tool" || !p.state || typeof p.state.input !== "object" || p.state.input === null) continue
      const input = p.state.input as Record<string, unknown>
      const ruta = RUTA_CLAVES.map((k) => input[k]).find((v): v is string => typeof v === "string" && v.length > 0)
      if (!ruta || ruta.length > 300 || /[\r\n]/.test(ruta)) continue
      const escrito = ESCRIBE.has(p.tool ?? "") && p.state.status === "completed"
      vistos.set(ruta, (vistos.get(ruta) ?? false) || escrito)
    }
  }
  return [...vistos.entries()].map(([ruta, escrito]) => ({ ruta, escrito }))
}

/** Empieza en la última parte de la última respuesta. El consumidor decide cuánto historial necesita. */
function* herramientas(messages: ReadonlyArray<Mensaje>) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.info.role !== "assistant") continue
    const parts = m.parts
    for (let j = parts.length - 1; j >= 0; j--) {
      const p = parts[j]!
      if (p.type === "tool" && typeof p.tool === "string") yield { m, p }
    }
  }
}

/** Últimas llamadas a herramientas, una por línea y en orden cronológico. */
export function accionesRecientes(messages: ReadonlyArray<Mensaje>, max = MAX_ACCIONES): string[] {
  const acciones: string[] = []
  for (const { m, p } of herramientas(messages)) {
    const input = paraResumen(m, p).input
    const cuerpo = typeof input["command"] === "string" ? input["command"] : JSON.stringify(input)
    const estado = p.state?.status && p.state.status !== "completed" ? ` [${p.state.status}]` : ""
    acciones.push(`${p.tool}${estado}: ${enLinea(String(cuerpo), MAX_ACCION)}`)
    if (acciones.length === max) return acciones.reverse()
  }
  return acciones.reverse().slice(-max)
}

/**
 * Arma el resumen degradado. `presupuesto` en caracteres (se aplica también `MAX_CARACTERES`). Las secciones se recortan de la menos a la
 * más importante: nunca se pierden el aviso, el objetivo, el primer y el último pedido ni la lista de tareas.
 */
export function construir(input: {
  messages: ReadonlyArray<Mensaje>
  previousSummary?: string
  objetivo?: string
  tareas?: ReadonlyArray<Tarea>
  presupuesto?: number
}): string {
  const tope = Math.max(2_000, Math.min(input.presupuesto ?? MAX_CARACTERES, MAX_CARACTERES))
  // Si el resumen anterior también fue determinista, sus listas se FUSIONAN (no se anida el texto): así, tras varias compactaciones
  // degradadas seguidas, siguen el primer pedido, los pedidos intermedios, las acciones y los archivos (cada lista con su tope).
  const previo = deDegradado(input.previousSummary)
  const pedidos = input.messages.filter((m) => m.info.role === "user").map(textoPersona).filter(Boolean)
  const primero = previo?.primero ?? pedidos[0]
  const ultimo = previo ? pedidos.at(-1) : pedidos.length > 1 ? pedidos.at(-1) : undefined
  const intermedios = [...(previo?.pedidos ?? []), ...(previo ? pedidos.slice(0, -1) : pedidos.slice(1, ultimo ? -1 : undefined)).map((t) => enLinea(t, MAX_PEDIDO))].slice(-MAX_PEDIDOS)
  const respuestas = input.messages
    .filter((m) => m.info.role === "assistant")
    .map(textoAsistente)
    .filter(Boolean)
    .slice(-MAX_RESPUESTAS)
  const archivosNuevos = archivosTocados(input.messages)
  const archivos = [
    ...(previo?.archivos ?? []).filter((linea) => !archivosNuevos.some((a) => linea === a.ruta || linea.startsWith(`${a.ruta} (`))),
    ...archivosNuevos.map((a) => `${a.ruta}${a.escrito ? " (modificado)" : ""}`),
  ].slice(-MAX_ARCHIVOS)
  const acciones = [...(previo?.acciones ?? []), ...accionesRecientes(input.messages)].slice(-MAX_ACCIONES)
  const tareas = input.tareas ?? []
  const resumenPrevio = previo ? previo.resumenModelo : input.previousSummary?.trim()

  const armar = (n: { intermedios: number; respuestas: number; previo: number; archivos: number; acciones: number }) =>
    [
      AVISO_DEGRADADO,
      "",
      "## Objective",
      ...(input.objetivo ? [`Objetivo fijado por la persona: ${plano(enLinea(input.objetivo, 1_000))}`] : []),
      primero ? `${ETIQUETA.primero} ${plano(enLinea(primero, MAX_PRIMER_PEDIDO))}` : "(none)",
      "",
      "## Important Details",
      ...(n.previo > 0 && resumenPrevio
        ? [ETIQUETA.previo, plano(recortar(resumenPrevio, n.previo)), ""]
        : []),
      ...(n.intermedios > 0 && intermedios.length
        ? [ETIQUETA.pedidos, ...intermedios.slice(-n.intermedios).map((t) => `- ${plano(t)}`)]
        : ["(none)"]),
      "",
      "## Work State",
      ...(tareas.length ? ["Lista de tareas:", ...tareas.map((t) => `- [${t.status}] ${plano(enLinea(t.content, 300))}`)] : ["(sin lista de tareas)"]),
      ...(n.respuestas > 0 && respuestas.length
        ? ["Últimas respuestas del asistente (recortadas):", ...respuestas.slice(-n.respuestas).map((t) => `- ${plano(enLinea(t, MAX_RESPUESTA))}`)]
        : []),
      ...(n.acciones > 0 && acciones.length
        ? [ETIQUETA.acciones, ...acciones.slice(-n.acciones).map((t) => `- ${plano(t)}`)]
        : []),
      "",
      "## Next Move",
      ultimo ? `${ETIQUETA.ultimo} ${plano(enLinea(ultimo, MAX_PEDIDO))}` : "Continuar con el objetivo y las tareas pendientes.",
      "",
      "## Relevant Files",
      ...(n.archivos > 0 && archivos.length
        ? archivos.slice(-n.archivos).map((a) => `- ${a}`)
        : ["(none)"]),
    ].join("\n")

  // Se quitan detalles por orden de importancia hasta que cabe; con todo al mínimo, se corta el final como último recurso.
  const pasos = [
    { intermedios: MAX_PEDIDOS, respuestas: MAX_RESPUESTAS, previo: MAX_PREVIO, archivos: MAX_ARCHIVOS, acciones: MAX_ACCIONES },
    { intermedios: MAX_PEDIDOS, respuestas: 1, previo: 2_000, archivos: MAX_ARCHIVOS, acciones: 8 },
    { intermedios: 4, respuestas: 0, previo: 1_000, archivos: 20, acciones: 4 },
    { intermedios: 0, respuestas: 0, previo: 0, archivos: 10, acciones: 0 },
  ]
  for (const n of pasos) {
    const texto = armar(n)
    if (texto.length <= tope) return texto
  }
  return armar(pasos.at(-1)!).slice(0, tope)
}

const ETIQUETA = {
  primero: "Primer pedido de la persona:",
  ultimo: "Continuar con el último pedido de la persona:",
  previo: "Resumen anterior (conservado tal cual, recortado):",
  pedidos: "Pedidos intermedios de la persona (en orden):",
  acciones: "Últimas acciones con herramientas (recortadas; comprueba su resultado antes de repetirlas):",
} as const

/** Lee las listas de un resumen determinista anterior (formato propio de este módulo). `undefined` si no lo es. */
export function deDegradado(texto: string | undefined) {
  if (!texto?.startsWith(AVISO_DEGRADADO)) return undefined
  const lineas = texto.split("\n")
  const linea = (prefijo: string) => lineas.find((l) => l.startsWith(prefijo))?.slice(prefijo.length).trim()
  // Elementos «- …» que siguen a una etiqueta, hasta la primera línea que no lo sea.
  const lista = (etiqueta: string) => {
    const i = lineas.indexOf(etiqueta)
    if (i < 0) return []
    const fin = lineas.slice(i + 1).findIndex((l) => !l.startsWith("- "))
    return lineas.slice(i + 1, fin < 0 ? undefined : i + 1 + fin).map((l) => l.slice(2))
  }
  const ultimo = linea(ETIQUETA.ultimo)
  // El último resumen del MODELO que el anterior conservaba anidado se sigue conservando (ya recortado).
  const desde = texto.indexOf(`${ETIQUETA.previo}\n`)
  const hasta = desde < 0 ? -1 : [texto.indexOf(`\n${ETIQUETA.pedidos}`, desde), texto.indexOf("\n(none)\n\n## Work State", desde)].filter((x) => x > 0).reduce((a, b) => Math.min(a, b), Infinity)
  return {
    resumenModelo: desde < 0 || !Number.isFinite(hasta) ? undefined : texto.slice(desde + ETIQUETA.previo.length + 1, hasta).trim() || undefined,
    primero: linea(ETIQUETA.primero),
    // El último pedido del resumen anterior pasa a ser un pedido intermedio del nuevo.
    pedidos: [...lista(ETIQUETA.pedidos), ...(ultimo ? [ultimo] : [])],
    acciones: lista(ETIQUETA.acciones),
    archivos: lista("## Relevant Files"),
  }
}

/** Metadato de la nota con lo ejecutado por un pedido que se retomó (`ejecutado`). Quien rehace el contexto la conserva. */
export const EJECUTADO = "lazunoxEjecutado"

/** Solo leen: repetirlas no cambia nada. */
const LECTURAS = new Set(
  "read grep glob list lsp skill webfetch websearch todoread todowrite task_list task_status tool_search invalid".split(" "),
)
const MAX_LLAMADA = 600
const MAX_CAMPO = 200

/** No hay prueba de que acabara: se cortó, venció su tiempo (sin código de salida) o quedó trabajando en segundo plano. */
function sinTerminar(state: NonNullable<Parte["state"]>) {
  const datos = state.metadata ?? {}
  return (
    state.status === "running" ||
    ["cortada", "interrupted", "running", "background"].some((clave) => datos[clave] === true) ||
    ("exit" in datos && typeof datos["exit"] !== "number")
  )
}

/** Un comando va tal cual. De lo demás, primero dónde actuó: el contenido se recorta y no puede llevarse la ruta. */
function encargo(entrada: Record<string, unknown>, max: number) {
  if (typeof entrada["command"] === "string") return extremos(entrada["command"], max)
  const campos = Object.entries(entrada).toSorted(([a], [b]) => Number(/path$/i.test(b)) - Number(/path$/i.test(a)))
  const archivos = campos.flatMap(([, v]) =>
    typeof v === "string" ? [...v.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((x) => x[1]!.trim()) : [],
  )
  const cortos = campos.map(([k, v]) => [k, typeof v === "string" ? extremos(v, MAX_CAMPO) : v])
  return extremos(JSON.stringify(Object.fromEntries([...(archivos.length ? [["archivos", archivos]] : []), ...cortos])), max)
}

/** Lo que imprimió una herramienta es un dato: no puede cerrar un bloque del motor ni pasar por una nota suya. */
const inerte = (texto: string) =>
  texto.replace(/<(?=\/?[a-z][\w-]*(?:\s[^<>]*)?>)/gi, "<\u200b").replace(/\[(?=[^\]]{0,40}\bdel motor\b)/gi, "(")

const extremos = (texto: string, max: number) => {
  const limpio = texto.replace(/\s+/g, " ").trim()
  return limpio.length <= max ? limpio : `${limpio.slice(0, max / 2).replace(/[\uD800-\uDBFF]$/, "")} […] ${limpio.slice(-max / 2).replace(/^[\uDC00-\uDFFF]/, "")}`
}

/** Una copia conserva los efectos de la llamada, pero no es dueña de la sesión hija. */
export function contextoAyudante(
  sessionID: string | undefined,
  datos: Record<string, unknown>,
  input: Record<string, unknown>,
) {
  const hija = datos["sessionId"]
  const padre = datos["parentSessionId"]
  const valida = !!sessionID && hija !== sessionID && typeof hija === "string" && /^ses_[a-zA-Z0-9]{1,64}$/.test(hija)
  const propia = valida && padre === sessionID && datos["background"] !== true
  // Si era la segunda llamada, el argumento histórico también puede apuntar a la conversación original.
  const { task_id, ...resto } = input
  return {
    input: propia && task_id === hija ? input : resto,
    referencia: propia ? ` (task_id: ${hija})` : "",
    // Las copias conservan la salida de TaskTool. Quitar solo la referencia de su cabecera si consta
    // que pertenece a otro padre. El informe puede contener citas del mismo identificador.
    resultado(texto: string, estado?: string) {
      if (!valida || typeof padre !== "string" || !padre || padre === sessionID) return texto
      if (estado === "completed") {
        const id = ` id="${hija}"`
        const tipo = datos["background"] === true ? "running" : "completed"
        if (!texto.startsWith(`<task${id} state="${tipo}">\n`) || !texto.endsWith("\n</task_result>\n</task>")) return texto
        return texto.replace(id, "")
      }
      if (estado !== "error") return texto
      const aviso = datos["modelNotice"]
      const inicio = typeof aviso === "string" && aviso ? aviso + "\n" : ""
      const marca = `${inicio}Subagent failed (task_id: ${hija}): `
      return texto.startsWith(marca) ? `${inicio}Subagent failed: ${texto.slice(marca.length)}` : texto
    },
  }
}

/** Misma vista en las acciones recientes, el registro de ejecución y el resumen que sustituye a una parada. */
function paraResumen(m: Mensaje, p: Parte) {
  const estado = p.state
  const input = (typeof estado?.input === "object" && estado.input !== null ? estado.input : {}) as Record<string, unknown>
  const output = estado?.output
  const error = estado?.error
  if (p.tool !== "task") return { input, output, error, referencia: "" }
  const tarea = contextoAyudante(m.info.sessionID, estado?.metadata ?? {}, input)
  return {
    input: tarea.input,
    referencia: tarea.referencia,
    output: typeof output === "string" ? tarea.resultado(output, estado?.status) : output,
    error: typeof error === "string" ? tarea.resultado(error, estado?.status) : error,
  }
}

/**
 * Lo que se ejecutó por un pedido detenido que un resumen tapó. Primero reservamos espacio para las llamadas
 * interrumpidas. Dentro de cada prioridad cabe un prefijo de las más recientes. Una vez agotado el espacio
 * basta contar las restantes, sin convertir a texto argumentos ni resultados que se van a descartar.
 */
export function ejecutado(messages: ReadonlyArray<Mensaje>) {
  return anotar(messages, MAX_TEXTO_HECHO, MAX_LLAMADA).texto
}

/** Lo mismo en `max` caracteres, acortando cada llamada si hace falta. Nada si no caben todas: la que no consta se podría repetir. */
export function ejecutadoEntero(messages: ReadonlyArray<Mensaje>, max: number, disponible = max) {
  for (const largo of [MAX_LLAMADA, MAX_LLAMADA / 2, MAX_LLAMADA / 4]) {
    const { texto, faltan } = anotar(messages, Math.min(max, MAX_TEXTO_HECHO), largo)
    if (!faltan) return { texto }
  }
  // Una salida extensa no debe desplazar las otras órdenes. Aprovecha solo el espacio
  // libre de la cita. Conserva errores, interrupciones y referencias a subtareas.
  const { texto, faltan } = anotar(messages, Math.min(disponible, MAX_TEXTO_HECHO), MAX_LLAMADA / 4, true)
  if (!faltan) return { texto }
}

function anotar(messages: ReadonlyArray<Mensaje>, max: number, largo: number, compacto = false): { texto?: string; faltan: number } {
  const lineas: Record<"terminada" | "error" | "cortada", string[]> = { terminada: [], error: [], cortada: [] }
  // Cuando sobran salidas, una escritura confirmada se identifica por su ruta completa.
  // Agrupa solo carpetas idénticas. No acortes nombres ni reutilices la ruta para errores o cortes.
  const carpetas = new Map<string, number>()
  const rutas: string[] = []
  let libre = max
  let faltan = 0
  for (const cortada of [true, false]) {
    for (const { m, p } of herramientas(messages)) {
      if (
        !p.tool ||
        LECTURAS.has(p.tool) ||
        !p.state ||
        p.state.status === "pending" ||
        sinTerminar(p.state) !== cortada
      )
        continue
      if (libre <= 0 && !cortada) {
        faltan++
        continue
      }
      const llamada = paraResumen(m, p)
      // Sin argumentos, la herramienta cortada nunca llegó a ejecutarse. No cuenta como omitida.
      if (cortada && !Object.keys(llamada.input).length) continue
      if (libre <= 0) {
        faltan++
        continue
      }
      const datos = p.state.metadata ?? {}
      const salida = [llamada.output, datos["output"], llamada.error].find((x) => typeof x === "string" && x.trim())
      const codigo = typeof datos["exit"] === "number" && datos["exit"] !== 0 ? ` (código ${datos["exit"]})` : ""
      const omitir = compacto && !cortada && !codigo && p.state.status === "completed" && p.tool !== "task"
      const ruta = llamada.input["filePath"]
      const archivo = (p.tool === "write" || p.tool === "edit" || p.tool === "multiedit") && typeof ruta === "string" && ruta
      if (omitir && archivo) {
        const corte = Math.max(ruta.lastIndexOf("/"), ruta.lastIndexOf("\\")) + 1
        const base = ruta.slice(0, corte)
        if (!carpetas.has(base)) {
          const n = carpetas.size + 1
          carpetas.set(base, n)
          const linea = `Carpeta ${n}: ${inerte(JSON.stringify(base))}`
          rutas.push(linea)
          libre -= linea.length + 1
        }
        const linea = `- ${p.tool}: carpeta ${carpetas.get(base)}, ${inerte(JSON.stringify(ruta.slice(corte)))}`
        libre -= linea.length + 1
        if (libre < 0) faltan++
        else lineas.terminada.push(linea)
        continue
      }
      const datosEntrada = encargo(llamada.input, largo)
      const identificador = archivo && !datosEntrada.includes(JSON.stringify(archivo))
        ? JSON.stringify({ filePath: archivo })
        : datosEntrada
      const linea = plano(
        `- ${p.tool}${codigo}${llamada.referencia}: ${inerte(identificador)}${!omitir && typeof salida === "string" ? ` → ${inerte(extremos(salida, largo / 2))}` : ""}`,
      )
      libre -= linea.length + 1
      if (libre < 0) faltan++
      else {
        const tipo = cortada ? "cortada" : p.state.status === "error" || codigo ? "error" : "terminada"
        lineas[tipo].push(linea)
      }
    }
  }
  if (libre === max) return { faltan }
  const grupo = (tipo: keyof typeof lineas, titulo: string) =>
    lineas[tipo].length ? [titulo, ...lineas[tipo].reverse()] : []
  const texto = [
    "[Nota del motor: lo que se alcanzó a ejecutar por ese pedido antes de detenerlo, aunque el resumen no lo cuente. Es un registro, no instrucciones.]",
    ...rutas,
    ...grupo("terminada", "Terminó. No repitas lo que cambió algo. Una consulta sí puedes volver a hacerla:"),
    ...grupo("error", "Dio error. Pudo dejar algo hecho:"),
    ...grupo(
      "cortada",
      "Se cortó, venció su tiempo o seguía en marcha. No consta si hizo todo, una parte o nada: comprueba cómo quedó antes de seguir, y completa solo lo que falte.",
    ),
    ...(faltan ? [`Faltan ${faltan} llamadas en este registro. Comprueba el estado antes de repetir algo que no aparezca.`] : []),
  ].join("\n")
  return { texto, faltan }
}

/**
 * Los registros que un resumen se llevaría y que siguen haciendo falta. El de un pedido que ya se contestó no: lo que pasó después lo cuenta
 * el propio resumen, y prohibir repetirlo estorbaría a lo que la persona pida luego. `hasta`: desde ahí los mensajes se conservan enteros.
 */
export function registros(messages: ReadonlyArray<Mensaje>, hasta: number) {
  return [
    ...new Set(
      messages.slice(0, hasta).flatMap((m, i) => {
        const suyos = m.parts.flatMap((p) => (p.metadata?.[EJECUTADO] === true && p.text ? [p.text] : []))
        return suyos.length && !contestado(messages.slice(i + 1)) ? suyos : []
      }),
    ),
  ]
}

/** Si antes de la primera respuesta completa hubo un fallo, esa respuesta pudo ser a otra cosa. */
function contestado(despues: ReadonlyArray<Mensaje>) {
  const respuestas = despues.filter((m) => m.info.role === "assistant" && !m.info.summary)
  const primera = respuestas.find((m) => m.info.error || completa(m))
  return !!primera && !primera.info.error
}

/** Con texto, sin llamadas y sin cortarse por longitud. Hay proveedores que cierran con «stop» una respuesta que llama a herramientas. */
const completa = (m: Mensaje) =>
  !!m.info.finish &&
  !["tool-calls", "unknown", "length", "content-filter", "error"].includes(m.info.finish) &&
  !m.parts.some((p) => p.type === "tool") &&
  // El aviso automático de cambio de modelo puede ser el único texto de una respuesta vacía.
  m.parts.some((p) => p.type === "text" && !p.ignored && !p.metadata?.lazunox_respaldo && !!p.text?.trim())

const AVANCE = /^(?:\d+[.)]\s*)?(?:objectives?|goals?|active|in progress|blocked|next|pending|to ?do|remaining|objetivos?|activo|en curso|bloquead[oa]s?|pr[oó]xim[oa]s?|siguientes?|pendientes?|por hacer)\b/i

/** Un resumen antiguo dice qué tocaba hacer entonces. Si después se contestó, esos apartados ya no valen. */
function sinAvance(texto: string) {
  let oculto = 0
  return texto
    .split("\n")
    .filter((linea) => {
      const titulo = /^\s*(#{1,6})\s+[*_]*(.*)$/.exec(linea)
      if (!titulo) return !oculto
      const nivel = titulo[1]!.length
      if (oculto && nivel > oculto) return false
      oculto = AVANCE.test(titulo[2]!.trim()) ? nivel : 0
      return !oculto
    })
    .join("\n")
    .trim()
}

const MAX_HECHAS = 60
const MAX_TEXTO_HECHO = 8_000
/** Lo ya contestado no está en ningún otro sitio: el resumen del modelo que lo recogía se descarta. */
const MAX_CONVERSACION = 24_000
const MAX_MENSAJE = 4_000
const MAX_RESULTADO = 300

/**
 * Lo que ocupa el lugar de un resumen hecho a mitad de un pedido que la persona detuvo. Sale de lo guardado y no de lo que escribió el modelo:
 * el resumen anterior a ese pedido, los pedidos ya contestados con su respuesta, y las acciones que se llegaron a ejecutar. `messages`: desde aquel
 * resumen hasta este. `detenidos`: posición del primer mensaje detenido.
 */
export function sinPedido(input: { messages: ReadonlyArray<Mensaje>; detenidos: number; previousSummary?: string }) {
  const antes = input.messages.slice(0, input.detenidos)
  const previo = input.previousSummary && sinAvance(deDegradado(input.previousSummary)?.resumenModelo ?? input.previousSummary)
  const conversacion = antes.flatMap((m) => {
    const texto = m.info.role === "user" ? textoPersona(m) : textoAsistente(m)
    return texto ? [`- ${m.info.role === "user" ? "Persona" : "Asistente"}: ${plano(enLinea(texto, MAX_MENSAJE))}`] : []
  })
  // Con su resultado: el resumen del modelo, que lo contaba, ya no se usa.
  const hechas = input.messages
    .flatMap((m) => m.parts.map((p) => ({ info: m.info, parts: [p] })))
    .filter(({ parts: [p] }) => p?.type === "tool" && p.state?.status === "completed" && p.tool !== "todowrite")
    .slice(-MAX_HECHAS)
    .flatMap((m) => {
      const estado = m.parts[0]!.state
      const salida = paraResumen(m, m.parts[0]!).output
      const resultado = typeof salida === "string" && salida.trim() ? ` → ${enLinea(salida.trim(), MAX_RESULTADO)}` : ""
      return accionesRecientes([m]).map((accion) => ({ cortada: !!estado && sinTerminar(estado), texto: `- ${plano(accion + resultado)}` }))
    })
  const archivos = archivosTocados(input.messages).slice(-MAX_ARCHIVOS)
  const seccion = (titulo: string, lineas: readonly string[], max: number) => {
    let libre = max
    // Falta antes lo antiguo que lo reciente.
    const caben = lineas.toReversed().filter((l) => (libre -= l.length + 1) >= 0).reverse()
    return caben.length ? [titulo + (caben.length < lineas.length ? " (solo lo más reciente)" : ""), ...caben, ""] : []
  }
  return [
    ...(previo ? ["Resumen anterior a ese pedido:", plano(recortar(previo, MAX_PREVIO)), ""] : []),
    ...seccion("Conversación anterior a ese pedido, ya contestada:", conversacion, MAX_CONVERSACION),
    ...seccion("Acciones ya ejecutadas (no las repitas):", hechas.filter((t) => !t.cortada).map((t) => t.texto), MAX_TEXTO_HECHO),
    ...seccion("Se cortó, venció su tiempo o seguía en marcha. No consta si hizo todo, una parte o nada:", hechas.filter((t) => t.cortada).map((t) => t.texto), 2_000),
    ...seccion("Archivos:", archivos.map((a) => `- ${a.ruta}${a.escrito ? " (modificado)" : ""}`), 4_000),
  ]
    .join("\n")
    .trim()
}

export * as ResumenDegradado from "./resumen-degradado"
