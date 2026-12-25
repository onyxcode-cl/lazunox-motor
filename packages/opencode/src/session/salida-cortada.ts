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

import { isRecord } from "@/util/record"
import { Bucles } from "./bucles"
import { VistazoCarpeta } from "./vistazo-carpeta"

export const EXTRACTO_MAX = 2048
export const MAX_RACHA = 3
/** Entregas de texto nuevo seguidas y cortadas, sin ninguna herramienta en medio. Evita que un modelo que divaga no termine nunca. */
export const MAX_ENTREGAS = 8
/**
 * Último recurso. Veces que un resultado distinto de una llamada ya hecha puede borrar la cuenta de respuestas sin nada, sin que el modelo
 * pida nada nuevo entre medias. Una hora o el cursor de una captura cambian siempre y el turno no acabaría. Es el doble del tope más
 * amplio para pasos idénticos (16 en `Bucles`), porque aquí sí cambia algo. Consultar un proceso sin respuestas vacías en medio no gasta.
 */
export const MAX_RESCATES = 32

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
  info: { role: string; finish?: string; error?: unknown }
  parts: ReadonlyArray<
    {
      type: string
      text?: string
      files?: readonly string[]
      metadata?: Record<string, unknown>
    } & Bucles.Herramienta
  >
}

/** Con menos letras que estas no hay una entrega: es un arranque suelto. */
const MIN_TEXTO = 12

type Resultado = Omit<ReturnType<typeof Bucles.resultado>, "datos"> & { hechos: string }
/** Por cada acción, sus resultados distintos. Los textos y adjuntos se guardan por referencia, sin copiarlos. */
const memoria = () => ({ acciones: new Map<string, Resultado[]>(), lineas: new Set<string>() })
type Memoria = ReturnType<typeof memoria>

/** El orden en que el modelo escribe los argumentos no cambia la acción. */
const clave = (valor: unknown) =>
  JSON.stringify(valor, (_, v: unknown) =>
    isRecord(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  )

/** Comparar textos largos cuesta poco: otra longitud o la primera diferencia lo deciden. Solo dos iguales se recorren enteros. */
const mismo = (a: Resultado, b: Resultado) =>
  a.estado === b.estado &&
  a.hechos === b.hechos &&
  a.salida === b.salida &&
  a.adjuntos.length === b.adjuntos.length &&
  a.adjuntos.every((x, i) => x.mime === b.adjuntos[i].mime && x.url === b.adjuntos[i].url)

/**
 * Qué deja de nuevo una respuesta frente a lo ya `visto` en este pedido. Lo apunta para las siguientes. Es la única definición de avance:
 * una herramienta que termina con un resultado nuevo (`Bucles.resultado`: texto, adjuntos, código de salida, campo o tareas), un archivo, un
 * cambio en la carpeta o texto nuevo. En una respuesta cortada se pide más: la llamada entera tiene que ser nueva y salir bien, porque un
 * error suele ser el propio corte.
 * Es propio: en OpenCode v2.6.7 (runner/llm.ts, `EmptyResponse`) cualquier herramienta corta la racha, y repetir la misma llamada entre
 * cierres vacíos no termina nunca.
 */
function avance({ info, parts }: MensajeMinimo, visto: Memoria) {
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
      const { datos, ...resto } = Bucles.resultado(p)
      const { tool, args, ...hechos } = datos
      const accion = clave([tool, args])
      const actual = { ...resto, hechos: clave(hechos) }
      const previos = visto.acciones.get(accion) ?? []
      const distinto = !previos.some((previo) => mismo(previo, actual))
      const nueva = cortada ? !visto.acciones.has(accion) : distinto
      if (distinto) previos.push(actual)
      visto.acciones.set(accion, previos)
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
  const nuevas = [...new Set(lineas)].filter((l) => !visto.lineas.has(l))
  nuevas.forEach((l) => visto.lineas.add(l))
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
 * herramienta (`entregas`). `efecto` decide qué hace cada respuesta con la cuenta: «igual» ni suma ni la borra. Pasados los
 * `rescates`, un resultado distinto de lo que ya se hizo también es «igual».
 */
export function cuenta<M extends MensajeMinimo>(
  msgs: readonly M[],
  aviso: (m: M) => boolean,
  efecto: (m: M, nuevo: ReturnType<typeof avance>) => "avance" | "entrega" | "nada" | "igual",
  rescates = MAX_RESCATES,
) {
  let nada: M[] = []
  let entregas = 0
  let usados = 0
  let visto = memoria()
  for (const m of msgs) {
    if (m.info.role !== "assistant") {
      if (aviso(m)) continue
      nada = []
      entregas = 0
      usados = 0
      visto = memoria()
      continue
    }
    const conocidas = visto.acciones.size
    const resultado = efecto(m, avance(m, visto))
    // Pedir algo que no se había pedido, o un error ya mostrado, devuelve el margen.
    const otra = visto.acciones.size > conocidas || !!m.info.error
    if (otra) usados = 0
    const rescate =
      !otra && resultado === "avance" && nada.length + entregas > 0 && m.parts.some((p) => p.type === "tool")
    if (rescate) usados++
    if (resultado === "igual" || (rescate && usados > rescates)) continue
    nada = resultado === "nada" ? [...nada, m] : []
    if (resultado === "avance") entregas = 0
    if (resultado !== "avance" && m.info.finish === "length") entregas++
  }
  return { nada, entregas }
}

// Aquí solo se cuentan cortes seguidos. El último recurso lo pone `CierreTurno.sinAvance`, que ve todas las clases.
const cortes = (msgs: readonly MensajeMinimo[]) =>
  cuenta(
    msgs,
    esAviso,
    (m, nuevo) => {
      if (m.info.finish !== "length" || nuevo === "herramienta") return "avance"
      return nuevo ? "entrega" : "nada"
    },
    Infinity,
  )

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
