// Lazunox (Ola 7, 7.4): respuesta cortada por el límite de salida (`finish = "length"`). Código puro; las llamadas están en
// `processor.ts` (cierra las llamadas a herramienta con argumentos incompletos) y `prompt.ts` (aviso sintético y tope de racha).
//
// Diseño (el de OpenCode 2.x, no un reintento a ciegas):
//  - Una llamada a herramienta con argumentos incompletos FALLA con un mensaje que pide dividir el trabajo y muestra un extracto
//    (2048 caracteres) de lo recibido. Nunca se reejecuta nada: una llamada cortada no tiene argumentos completos y no se ejecutó.
//  - Si la respuesta se cortó sin llamadas a herramienta, se inyecta un aviso sintético en el turno siguiente.
//  - Tras 3 respuestas seguidas cortadas sin nada nuevo la sesión falla con un error propio. Una herramienta nueva terminada o texto nuevo
//    son avance: un encargo largo que se entrega por partes no se detiene. El texto solo tiene además un tope de entregas.
// Interruptor: `LAZUNOX_SALIDA_CORTADA=0` apaga todo (comportamiento anterior).

import { VistazoCarpeta } from "./vistazo-carpeta"

export const EXTRACTO_MAX = 2048
export const MAX_RACHA = 3
/** Entregas de texto nuevo seguidas y cortadas, sin ninguna herramienta en medio. Evita que un modelo que divaga no termine nunca. */
export const MAX_ENTREGAS = 8

/** Marca en `metadata` del mensaje sintético para que la app lo pinte y para contar la racha. */
export const MARCA = "lazunox_salida_cortada"

export const AVISO_SINTETICO =
  "Tu última respuesta llegó al límite de salida y quedó cortada. Divide el trabajo en pasos más pequeños (por ejemplo, un archivo o una sección por vez) y continúa sin repetir lo ya hecho."

export function activo(env: Record<string, string | undefined> = process.env): boolean {
  return env.LAZUNOX_SALIDA_CORTADA !== "0"
}

/** ¿Los argumentos recibidos (texto acumulado de la transmisión) están cortados? Vacío no se considera cortado. */
export function argumentosIncompletos(crudo: string): boolean {
  if (!crudo.trim()) return false
  try {
    JSON.parse(crudo)
    return false
  } catch {
    return true
  }
}

export function mensajeHerramienta(tool: string, crudo: string): string {
  const extracto = crudo.slice(0, EXTRACTO_MAX)
  const cortado = crudo.length > extracto.length ? "\n[recortado]" : ""
  const base =
    `La llamada a ${tool} NO se ejecutó: la respuesta llegó al límite de salida (finish: length) antes de que terminaras los argumentos. ` +
    "Divide el trabajo en llamadas más pequeñas (menos contenido por llamada) y vuelve a emitirlas con los argumentos completos."
  if (!extracto) return base
  return `${base}\n\nExtracto de lo recibido (primeros ${extracto.length} de ${crudo.length} caracteres):\n${extracto}${cortado}`
}

export const ERROR_RACHA =
  "La respuesta del modelo se cortó por el límite de salida 3 veces seguidas, incluso tras pedirle que dividiera el trabajo. " +
  "Pide una tarea más pequeña o usa un modelo con más margen de salida."

export const ERROR_ENTREGAS =
  `La respuesta sigue cortándose por el límite de salida después de ${MAX_ENTREGAS} entregas seguidas. Todo lo recibido está guardado. ` +
  "Pide que continúe desde ahí o divide el encargo."

type MensajeMinimo = {
  info: { role: string; finish?: string }
  parts: ReadonlyArray<{
    type: string
    text?: string
    tool?: string
    files?: readonly string[]
    state?: { status: string; input?: unknown; output?: string; error?: string; metadata?: Record<string, unknown> }
    metadata?: Record<string, unknown>
  }>
}

/** Con menos letras que estas no hay una entrega: es un arranque suelto. */
const MIN_TEXTO = 12

/**
 * Qué deja de nuevo una respuesta frente a lo ya `visto` en este pedido. Lo apunta para las siguientes. Es la única definición de avance:
 * una herramienta que termina con un resultado nuevo, un archivo, un cambio en la carpeta o texto nuevo. En una respuesta cortada se pide
 * más: la llamada entera tiene que ser nueva y salir bien, porque un error suele ser el propio corte.
 */
function avance({ info, parts }: MensajeMinimo, visto: Set<string>) {
  const cortada = info.finish === "length"
  const herramientas = parts.filter((p) => p.type === "tool")
  // Repetir una llamada no avanza, y lo que se diga junto a ella tampoco.
  const utiles = herramientas
    .filter(
      (p) =>
        p.tool !== "invalid" &&
        (p.state?.status === "completed" ||
          (!cortada && p.state?.status === "error" && !p.state.metadata?.interrupted)),
    )
    .map((p) => {
      const accion = JSON.stringify([p.tool, p.state?.input])
      const resultado = JSON.stringify([accion, p.state?.output ?? p.state?.error])
      const nueva = !visto.has(cortada ? accion : resultado)
      visto.add(accion).add(resultado)
      return nueva
    })
  if (utiles.includes(true)) return "herramienta"
  if (!cortada && parts.some((p) => p.type === "file" || (p.type === "patch" && p.files?.length))) return "herramienta"
  if (herramientas.length) return
  const lineas = parts
    .filter((p) => p.type === "text" && !Object.keys(p.metadata ?? {}).some((k) => k.startsWith("lazunox_")))
    .flatMap((p) => (p.text ?? "").split("\n"))
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
  const largo = (ls: readonly string[]) => ls.reduce((n, l) => n + l.length, 0)
  const nuevas = [...new Set(lineas)].filter((l) => !visto.has(l))
  nuevas.forEach((l) => visto.add(l))
  // Volver a empezar la misma respuesta repite casi todas sus líneas.
  return largo(nuevas) >= MIN_TEXTO && largo(nuevas) * 2 >= largo(lineas) ? "texto" : undefined
}

/** Un mensaje que solo trae el aviso de seguir tras un corte. */
const esAviso = (m: MensajeMinimo) =>
  m.info.role === "user" &&
  m.parts.length > 0 &&
  m.parts.every((p) => p.type === "text" && (p.metadata?.[MARCA] !== undefined || VistazoCarpeta.es(p)))

/**
 * Recorre el pedido actual y junta las respuestas que no aportaron `nada` desde el último avance, más las cortadas que siguen sin una
 * herramienta (`entregas`). `efecto` decide qué hace cada respuesta con la cuenta: «igual» ni suma ni la borra.
 */
export function cuenta<M extends MensajeMinimo>(
  msgs: readonly M[],
  aviso: (m: M) => boolean,
  efecto: (m: M, nuevo: ReturnType<typeof avance>) => "avance" | "entrega" | "nada" | "igual",
) {
  let nada: M[] = []
  let entregas = 0
  let visto = new Set<string>()
  for (const m of msgs) {
    if (m.info.role !== "assistant") {
      if (aviso(m)) continue
      nada = []
      entregas = 0
      visto = new Set()
      continue
    }
    const resultado = efecto(m, avance(m, visto))
    if (resultado === "igual") continue
    nada = resultado === "nada" ? [...nada, m] : []
    if (resultado === "avance") entregas = 0
    if (resultado !== "avance" && m.info.finish === "length") entregas++
  }
  return { nada, entregas }
}

const cortes = (msgs: readonly MensajeMinimo[]) =>
  cuenta(msgs, esAviso, (m, nuevo) => {
    if (m.info.finish !== "length" || nuevo === "herramienta") return "avance"
    return nuevo ? "entrega" : "nada"
  })

/**
 * Respuestas seguidas del asistente cortadas por longitud y sin nada nuevo, contando desde la última. La interrumpen otro tipo de cierre, un
 * mensaje de la persona o un avance; los avisos sintéticos propios (con `MARCA`) no. Al llegar al tope de entregas también vale `MAX_RACHA`.
 */
export function racha(msgs: ReadonlyArray<MensajeMinimo>): number {
  const { nada, entregas } = cortes(msgs)
  return entregas >= MAX_ENTREGAS ? MAX_RACHA : nada.length
}

export function errorRacha(msgs: ReadonlyArray<MensajeMinimo>): string {
  return cortes(msgs).nada.length >= MAX_RACHA ? ERROR_RACHA : ERROR_ENTREGAS
}
