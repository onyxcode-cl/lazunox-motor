import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { isDeepStrictEqual } from "node:util"
import { isRecord } from "@/util/record"
import { VistazoCarpeta } from "./vistazo-carpeta"

export * as Bucles from "./bucles"

// Lazunox (motor-18, J): detectores de bucle que complementan el de siempre (3 llamadas idénticas seguidas, processor.ts).
// Idea de Gemini CLI (services/loopDetectionService.ts: ciclos de largo 1-5 y texto repetido); código y umbrales propios, no copiados.
//  - Ciclos de 2 a 5 llamadas que se repiten (A-B-A-B…): se compara herramienta + argumentos, así que leer muchos archivos distintos
//    con la misma herramienta NO cuenta. Umbral conservador: el ciclo completo repetido 4 veces si es de largo 2 (8 llamadas) y 3 veces
//    si es de largo 3 a 5 (9 a 15 llamadas), todas seguidas al final del turno.
//  - Texto repetido del asistente: un ciclo idéntico repetido 8 veces seguidas al final de los últimos 6000 caracteres, sin contar bloques de
//    código, tablas, listas, encabezados ni citas (donde repetir es normal).
// Al detectar, el procesador hace lo mismo que el detector de siempre: pide el permiso `doom_loop` (la persona decide si seguir).
// LAZUNOX_BUCLES_AMPLIADOS=0 apaga los detectores ampliados y el aviso entre mensajes.

export const activo = (env: NodeJS.ProcessEnv = process.env) => env.LAZUNOX_BUCLES_AMPLIADOS !== "0"

/** Firma de una llamada: herramienta + argumentos (JSON). */
export const firma = (tool: string, input: unknown) => `${tool}\u0000${JSON.stringify(input ?? null)}`

const MAX_CICLO = 5
const repeticionesPara = (largo: number) => (largo === 2 ? 4 : 3)

/**
 * ¿Las últimas llamadas son un ciclo de largo 2 a 5 repetido? Devuelve el largo o `undefined`. Un ciclo de llamadas todas iguales (largo
 * 1) lo cubre el detector de siempre y aquí no se cuenta.
 */
export function ciclo(firmas: readonly string[]): number | undefined {
  for (let largo = 2; largo <= MAX_CICLO; largo++) {
    const veces = repeticionesPara(largo)
    const total = largo * veces
    if (firmas.length < total) continue
    const cola = firmas.slice(-total)
    const patron = cola.slice(0, largo)
    if (new Set(patron).size < 2) continue
    if (cola.every((f, i) => f === patron[i % largo])) return largo
  }
  return undefined
}

type Paso = NonNullable<ReturnType<typeof observable>>

const AVISO =
  "Aviso del motor. Se repiten las mismas acciones con los mismos resultados. Cambia de estrategia. " +
  "Antes de repetir una escritura, comprueba su efecto en el destino correcto. Respeta los permisos y los límites. " +
  "Si no puedes avanzar con seguridad, explica el bloqueo y detente."

/**
 * Aviso efímero entre pasos del modelo. Solo compara referencias del historial visible, sin guardar argumentos
 * ni resultados. El control de permisos dentro de cada mensaje sigue en processor.ts.
 */
export function avisoSinCambios(msgs: readonly SessionV1.WithParts[]) {
  const ultimo = msgs.at(-1)?.info
  if (!ultimo || !activo()) return
  const pasos: Paso[] = []
  let partes = 0
  let padre: string | undefined
  let reciente: string | undefined
  for (let i = msgs.length - 1; i >= Math.max(0, msgs.length - 32); i--) {
    const m = msgs[i]
    partes += m.parts.length
    if (partes > 256 || m.info.sessionID !== ultimo.sessionID || m.info.agent !== ultimo.agent) return
    if (m.info.role === "user") {
      // Solo una continuación explícita del objetivo puede unir dos turnos. Un resumen también corta la serie.
      if (padre && padre !== m.info.id) return
      if (
        !m.parts.length ||
        !m.parts.every(
          (p) =>
            p.type === "text" && p.synthetic && (p.metadata?.lazunox_objetivo === "continuar" || VistazoCarpeta.es(p)),
        )
      )
        return
      padre = undefined
      continue
    }
    if (m.info.summary || m.info.error || (padre && m.info.parentID !== padre)) return
    padre = m.info.parentID
    if (m.parts.some((p) => p.type === "patch" && p.files.length)) return
    for (let j = m.parts.length - 1; j >= 0; j--) {
      const p = m.parts[j]
      if (p.type !== "tool") continue
      const paso = observable(p)
      if (!paso) return
      reciente ??= m.info.id
      pasos.push(paso)
      // La cola se recorre al revés. Solo importa el sufijo repetido, nunca coincidencias dispersas.
      if (m.info.id !== reciente && seRepite(pasos)) return AVISO
      if (pasos.length === MAX_CICLO * repeticionesPara(MAX_CICLO)) return
    }
  }
}

// Para cortar hacen falta muchos cambios sin efecto Y varios pasos del modelo con el aviso delante: un solo paso puede traer un lote entero.
const MARCAS_SIN_EFECTO = { aviso: 3, corte: 8, pasosAvisados: 3 } as const
const CAMBIAN_ARCHIVOS = new Set(["write", "edit", "apply_patch"])

/**
 * Escrituras y ediciones seguidas que no cambiaron nada, agrupadas por paso del modelo y en orden: archivo que ya estaba igual o reemplazo
 * que no se pudo aplicar. Leer entre medio no corta la serie, y los argumentos pueden variar. La corta cualquier cambio real, otro pedido o
 * un resumen. Vacía si el último mensaje hizo otra cosa: el modelo ya cambió de estrategia.
 */
function pasosSinEfecto(msgs: readonly SessionV1.WithParts[]) {
  const pasos: SessionV1.ToolPart[][] = []
  if (!activo()) return pasos
  let padre: string | undefined
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]
    if (m.info.role === "user" || m.info.summary || m.info.error || (padre && m.info.parentID !== padre)) return pasos
    padre = m.info.parentID
    if (m.parts.some((p) => p.type === "patch" && p.files.length)) return pasos
    const paso: SessionV1.ToolPart[] = []
    let sigue = true
    for (let j = m.parts.length - 1; j >= 0 && sigue; j--) {
      const p = m.parts[j]
      if (p.type !== "tool" || !CAMBIAN_ARCHIVOS.has(p.tool)) continue
      const s = p.state
      sigue =
        s.status === "error"
          ? !s.metadata?.interrupted && !s.metadata?.lazunoxPermisoRechazado
          : s.status === "completed" && s.metadata?.sinCambios === true
      if (sigue) paso.push(p)
    }
    if (paso.length) pasos.unshift(paso)
    if (!sigue || (i === msgs.length - 1 && !paso.length)) return pasos
  }
  return pasos
}

/** Comprobar que cada archivo de una lista ya está al día es avanzar. No lo es volver sobre el mismo archivo ni un cambio que falla. */
function cuentaSinEfecto(pasos: readonly SessionV1.ToolPart[][]) {
  let total = 0
  const iguales = new Map<unknown, number>()
  for (const p of pasos.flat()) {
    const archivo = p.state.input.filePath
    if (p.state.status === "error" || typeof archivo !== "string") total++
    else iguales.set(archivo, (iguales.get(archivo) ?? 0) + 1)
  }
  for (const veces of iguales.values()) if (veces > 1) total += veces
  return total
}

export function avisoSinEfecto(msgs: readonly SessionV1.WithParts[]) {
  const veces = cuentaSinEfecto(pasosSinEfecto(msgs))
  if (veces >= MARCAS_SIN_EFECTO.aviso)
    return (
      `Aviso del motor. Tus últimos ${veces} intentos de cambiar archivos no cambiaron nada. No repitas lo mismo. ` +
      "Lee el archivo, compara línea por línea con lo que quieres dejar y usa otra vía. Si no puedes, explica qué falta y detente."
    )
}

/** Tras avisarlo en varios pasos, seguir solo gasta la cuota de la persona. */
export function atascado(msgs: readonly SessionV1.WithParts[]) {
  const pasos = pasosSinEfecto(msgs)
  if (cuentaSinEfecto(pasos) < MARCAS_SIN_EFECTO.corte) return false
  const avisados = pasos.filter((_, i) => cuentaSinEfecto(pasos.slice(0, i)) >= MARCAS_SIN_EFECTO.aviso)
  return avisados.length >= MARCAS_SIN_EFECTO.pasosAvisados
}

export const ERROR_ATASCADO =
  "La tarea se detuvo porque el modelo repetía cambios de archivos que no tenían efecto. Lo hecho hasta aquí se conserva. Pide que continúe explicando qué falta, o prueba con otro modelo."

// Pasos idénticos seguidos, con el mismo resultado, antes de detener el turno. El aviso llega mucho antes (`avisoSinCambios`).
const TOPE_IDENTICOS = { fallan: 8, salen: 16 } as const
// Repetir una acción que sale bien puede ser el trabajo mismo (pulsar varias veces un botón). Solo se corta con estas.
const LOCALES = new Set(["bash", "shell", "read", "glob", "grep"])

/**
 * El modelo lleva muchos pasos haciendo exactamente lo mismo y recibiendo exactamente lo mismo, solo o alternando hasta 5 pasos. Un cambio
 * de archivos, un argumento distinto, otra salida, un permiso rechazado, una espera u otro pedido rompen la serie.
 */
export function insiste(msgs: readonly SessionV1.WithParts[]) {
  if (!activo()) return false
  const pasos: Paso[][] = []
  const padre = msgs.at(-1)?.info
  if (padre?.role !== "assistant") return false
  for (let i = msgs.length - 1; i >= 0 && pasos.length < MAX_CICLO * repeticionesPara(MAX_CICLO) + 3; i--) {
    const m = msgs[i]
    if (m.info.role === "user" || m.info.parentID !== padre.parentID || m.info.summary || m.info.error) break
    if (m.parts.some((p) => p.type === "patch" && p.files.length)) break
    const acciones = m.parts.filter((p) => p.type === "tool").map(observable)
    const vistas = acciones.filter((a) => a !== undefined)
    if (!vistas.length || vistas.length < acciones.length || vistas.every((a) => a.consulta)) break
    pasos.push(vistas)
  }
  return Array.from({ length: MAX_CICLO }, (_, i) => i + 1).some((largo) => {
    const patron = pasos.slice(0, largo).flat()
    const tope = patron.every(fallo)
      ? TOPE_IDENTICOS.fallan
      : patron.every((a) => fallo(a) || LOCALES.has(a.datos.tool))
        ? TOPE_IDENTICOS.salen
        : Infinity
    // Siempre quedan tres pasos con el aviso delante para cambiar de vía.
    const total = Math.max(tope, largo * repeticionesPara(largo) + 3)
    if (pasos.length < total) return false
    return pasos.slice(largo, total).every((p, k) => isDeepStrictEqual(p, pasos[k % largo]))
  })
}

const fallo = (a: Paso) =>
  a.estado === "error" || a.datos.tool === "invalid" || (typeof a.datos.exit === "number" && a.datos.exit !== 0)

export const ERROR_INSISTE =
  "La tarea se detuvo porque el modelo repetía la misma acción con el mismo resultado, incluso después de avisarle. Lo hecho hasta aquí se conserva. Pide que continúe por otra vía, o prueba con otro modelo."

function seRepite(pasos: readonly Paso[]) {
  for (let largo = 1; largo <= MAX_CICLO; largo++) {
    if (pasos.length !== largo * repeticionesPara(largo)) continue
    if (pasos.every((p) => p.consulta)) return false
    return pasos.every((p, k) => k < largo || isDeepStrictEqual(p, pasos[k % largo]))
  }
  return false
}

const ESPERA = /(^|_)(wait|sleep|poll)(_|$)/i

/** Esperar a la persona, a un trabajo o al reloj. Que el resultado sea el mismo no significa que el modelo esté parado. */
export function espera(p: SessionV1.ToolPart) {
  const tool: unknown = p.tool === "mcp_call" ? p.state.input.tool : p.tool
  const args: unknown = p.tool === "mcp_call" ? (p.state.input.arguments ?? {}) : p.state.input
  if (typeof tool !== "string" || !isRecord(args)) return false
  if (tool === "question" || ESPERA.test(tool)) return true
  if (tool === "computer_batch")
    return (
      Array.isArray(args.actions) &&
      args.actions.some((a) => isRecord(a) && typeof a.tool === "string" && ESPERA.test(a.tool))
    )
  return (
    (tool === "bash" || tool === "shell") &&
    typeof args.command === "string" &&
    /(^|[;&|]\s*)(sleep|wait|start-sleep)\b/i.test(args.command.trim())
  )
}

/** Lo mínimo de una herramienta para saber qué dejó. */
export type Herramienta = {
  tool?: string
  state?: {
    status: string
    input?: unknown
    output?: string
    error?: string
    metadata?: Record<string, unknown>
    attachments?: ReadonlyArray<{ mime: string; url: string }>
  }
}

/**
 * Qué hizo una herramienta y qué dejó a la vista, sin identificadores ni horas. Es la única definición de resultado: la usan los detectores de
 * este archivo y `avance` en salida-cortada. El motor guarda lo que no cabe y los binarios con un nombre al azar. Esas rutas se quitan
 * del texto, porque dos resultados iguales parecerían distintos. De un binario que no se adjuntó queda su tamaño.
 */
export function resultado({ tool, state }: Herramienta) {
  const meta = state?.metadata
  const input = state?.input
  const diferida = tool === "mcp_call" && isRecord(input) ? input : undefined
  const guardados: unknown = meta?.lazunoxBinarios
  const binarios = Array.isArray(guardados) ? guardados.filter(isRecord) : []
  const rutas = [meta?.outputPath, ...binarios.map((b) => b.path)].flatMap((r) =>
    typeof r === "string" && r ? [r] : [],
  )
  return {
    datos: {
      tool: diferida ? diferida.tool : tool,
      args: diferida ? (diferida.arguments ?? {}) : input,
      exit: meta?.exit,
      campo: meta?.lazunoxControl,
      tareas: meta?.todos,
      fallos: meta?.verificacionesFallidas,
      binarios: binarios.map((b) => [b.mime, b.bytes]),
    },
    estado: state?.status,
    salida: rutas.reduce((texto, ruta) => texto.replaceAll(ruta, ""), state?.output ?? state?.error ?? ""),
    adjuntos: (state?.attachments ?? []).map((a) => ({ mime: a.mime, url: a.url })),
  }
}

function observable(p: SessionV1.ToolPart) {
  const s = p.state
  if (p.metadata?.providerExecuted || (s.status !== "completed" && s.status !== "error")) return
  const meta = s.metadata
  if (meta?.running || meta?.interrupted || meta?.truncated || meta?.lazunoxPermisoRechazado) return
  if (s.status === "completed" && s.time.compacted !== undefined) return
  const { datos, estado, salida, adjuntos } = resultado(p)
  const { tool, args } = datos
  if (typeof tool !== "string" || !isRecord(args)) return
  if (!acotado(datos)) return
  // Una espera explícita rompe la secuencia. Una observación solo cuenta si se intercala con acciones.
  if (espera(p)) return
  const consulta =
    /(^|_)(status|state|observe|screenshot|list|progress)(_|$)/i.test(tool) ||
    (tool === "computer_batch" && args.status === true)
  if (salida.length > 65536) return
  if (adjuntos.length > 1 || adjuntos.some((a) => !a.url.startsWith("data:") || a.url.length > 1048576)) return
  return { consulta, datos: { ...datos, tool }, estado, salida, adjuntos }
}

// Si no cabe la comparación completa, se descarta la muestra en vez de comparar dos prefijos.
function acotado(objeto: unknown) {
  let nodos = 256
  let caracteres = 16384
  function cabe(valor: unknown, profundidad: number): boolean {
    if (--nodos < 0 || profundidad > 10) return false
    if (typeof valor === "string") return (caracteres -= valor.length) >= 0
    if (Array.isArray(valor)) return valor.length <= nodos && valor.every((v) => cabe(v, profundidad + 1))
    if (!isRecord(valor)) return true
    for (const k in valor) {
      if ((caracteres -= k.length) < 0 || !cabe(valor[k], profundidad + 1)) return false
    }
    return true
  }
  return cabe(objeto, 0)
}

const TROZO = 64
const VENTANA = 6000
const MIN_VECES = 8

/** Quita lo que suele repetirse sin ser un bucle: bloques de código, tablas, listas, encabezados, citas y líneas vacías. */
export function sinEstructura(texto: string): string {
  // Se conserva el contexto desde el inicio: cortar antes a 12 kB perdía la apertura de la cerca.
  const lineas: string[] = []
  let cerca: string | undefined
  for (const linea of texto.split("\n")) {
    const marca = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(linea)
    if (cerca) {
      if (marca && marca[1][0] === cerca[0] && marca[1].length >= cerca.length && !marca[2].trim()) cerca = undefined
      continue
    }
    if (marca) {
      cerca = marca[1]
      continue
    }
    const t = linea.trim()
    if (!t || /^(\||[-*+]\s|\d+[.)]\s|#|>)/.test(t)) continue
    lineas.push(linea)
  }
  return lineas.join("\n")
}

/** ¿El asistente está repitiendo el mismo trozo de texto una y otra vez? */
export function textoRepetido(texto: string): boolean {
  const limpio = sinEstructura(texto).slice(-VENTANA)
  if (limpio.length < TROZO * MIN_VECES) return false
  const trozo = limpio.slice(-TROZO)
  if ((trozo.match(/\p{L}/gu) ?? []).length < 24) return false
  // Repetir una clase CSS, cabecera o pie no basta: TODO el ciclo debe ser idéntico,
  // sin texto nuevo entre las coincidencias. Así una lámina nueva cuenta como avance.
  for (let largo = 1; largo <= Math.floor(limpio.length / MIN_VECES); largo++) {
    const patron = limpio.slice(-largo)
    if (limpio.endsWith(patron.repeat(MIN_VECES))) return true
  }
  return false
}
