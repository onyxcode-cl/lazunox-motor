import { SessionV1 } from "@opencode-ai/core/v1/session"
import { sanitizar } from "@opencode-ai/core/sanitizar"
import { Schema } from "effect"
import { Condiciones } from "./condiciones"
import { Consigna } from "./consigna"
import { Detenido } from "./detenido"

/** SQLite devuelve el formato como objeto plano. El bus exige la instancia del esquema. */
export function contrato(user?: SessionV1.User) {
  return {
    system: user?.system,
    tools: user?.tools,
    format: user?.format ? Schema.decodeUnknownSync(SessionV1.Format)(user.format) : undefined,
  }
}

export function marcador(m: SessionV1.WithParts) {
  return m.info.role === "user" && m.parts.some((p) => p.type === "compaction")
}

/** Cierre genérico de la reanudación. Sobra cuando el pedido todavía no se ha empezado: invita a parar tras un resumen que cuenta todo hecho. */
export const SEGUIR =
  "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed."

export function pedidoReal(m: SessionV1.WithParts) {
  return (
    m.info.role === "user" &&
    !marcador(m) &&
    !Detenido.es(m) &&
    m.parts.some((p) => p.type !== "text" || (!p.synthetic && !p.ignored && p.text.trim().length > 0))
  )
}

export function reanudacion(m: SessionV1.WithParts) {
  return (
    m.info.role === "user" &&
    !pedidoReal(m) &&
    m.parts.some((p) => p.type === "text" && p.synthetic && p.metadata?.compaction_continue === true)
  )
}

/** Marca, en la copia que se reenvía tras un resumen, del mensaje que escribió la persona. */
export const ORIGINAL = "lazunox_pedido_original"

/** Un pedido y sus reenvíos automáticos son el mismo pedido aunque cada copia tenga su propio id. */
export function identidad(m: SessionV1.WithParts): string {
  for (const p of m.parts) {
    const original = p.type === "text" && p.synthetic ? p.metadata?.[ORIGINAL] : undefined
    if (typeof original === "string") return original
  }
  return m.info.id
}

const trabajo = (m: SessionV1.WithParts) =>
  m.info.role === "assistant" &&
  !m.info.summary &&
  m.parts.some((p) => p.type === "tool" || p.type === "subtask" || (p.type === "text" && p.text.trim().length > 0))

/**
 * Pedidos sin una respuesta ni una herramienta propia al llegar `reanudacion`, en orden. Pasa cuando la conversación se compacta justo al
 * llegar: el resumen cuenta trabajo de pedidos anteriores y el modelo puede darlo por hecho también para estos. Espera el historial
 * guardado: en el visible, el resumen puede haber escondido un pedido o su trabajo.
 */
export function sinEmpezar(msgs: SessionV1.WithParts[], reanudacion: SessionV1.WithParts["info"]["id"]) {
  const hasta = msgs.findIndex((m) => m.info.id === reanudacion)
  const previos = hasta < 0 ? msgs : msgs.slice(0, hasta)
  const nuevos = previos.slice(previos.findLastIndex(trabajo) + 1).filter(pedidoReal)
  // De un pedido y su reenvío queda solo la copia, que es la última.
  return nuevos.filter((m, i) => !nuevos.slice(i + 1).some((n) => identidad(n) === identidad(m)))
}

/** Marca de la reanudación que ya trae literal el pedido sin empezar. El pedido sigue guardado delante de ella. */
export const CITADO = "lazunox_pedido_citado"

/**
 * El pedido sin empezar se guarda siempre detrás del resumen, y el modelo lo lee una sola vez: mientras se contesta la reanudación que lo
 * cita, sale de su sitio. Con cualquier otro mensaje detrás la cita ya no se escribe y el pedido vuelve a verse donde está.
 */
export function sinCitados(msgs: SessionV1.WithParts[], ultimo: SessionV1.WithParts["info"]["id"]) {
  const actual = msgs.find((m) => m.info.id === ultimo)
  if (!actual || !reanudacion(actual) || !actual.parts.some((p) => p.type === "text" && p.metadata?.[CITADO] === true))
    return msgs
  const citados = new Set(sinEmpezar(msgs, ultimo).map((m) => m.info.id))
  return citados.size ? msgs.filter((m) => !citados.has(m.info.id)) : msgs
}

/** Para leer el historial guardado de lo más nuevo a lo más viejo: basta con llegar al último pedido y a lo que haya sin empezar antes de él. */
export function hastaPedido(reanudacion: SessionV1.WithParts["info"]["id"]) {
  let pedido = false
  let avance = false
  let antes = false
  return (m: SessionV1.WithParts) => {
    // Tras un reinicio puede haber trabajo posterior a la reanudación: no dice nada de cómo estaba el pedido antes.
    if (!antes) {
      antes = m.info.id === reanudacion
      return false
    }
    if (pedido) return trabajo(m)
    pedido = pedidoReal(m)
    if (!pedido) avance ||= trabajo(m)
    return pedido && avance
  }
}

/** Referencia efímera al pedido, sin archivos, resultados de herramientas ni instrucciones sintéticas. */
export function referencia(m: SessionV1.WithParts) {
  if (m.info.role !== "user" || !pedidoReal(m)) return
  const texto = m.parts
    .filter((p): p is SessionV1.TextPart => p.type === "text" && !p.synthetic && !p.ignored)
    .map((p) => p.text)
    .join("\n")
  return { provider: m.info.model.providerID, agent: m.info.agent, texto: sanitizar(texto.trim()) }
}

/** Varios pedidos seguidos sin empezar se entregan juntos y en orden. Manda el más reciente: los de otro proveedor o agente no se mezclan. */
export function referencias(ms: SessionV1.WithParts[]) {
  const refs = ms.flatMap((m) => referencia(m) ?? [])
  const ultima = refs.at(-1)
  if (!ultima) return
  const propias = refs.filter((r) => r.provider === ultima.provider && r.agent === ultima.agent)
  return { ...ultima, texto: propias.map((r) => r.texto).join("\n\n") }
}

function recortar(s: string, max: number) {
  return s.length <= max ? s : s.slice(0, Math.floor(max / 2)) + " […] " + s.slice(-Math.ceil(max / 2))
}

/** Tope del pedido que `recordar` cita literal al final del turno sintético. */
const topeLiteral = (ventana: number) => Math.min(12_000, Math.floor((ventana || 32_000) / 2))

/** ¿Llegan enteros estos pedidos con la cita literal? Los adjuntos no se citan. */
export function cabeLiteral(ms: SessionV1.WithParts[], ventana: number) {
  if (ms.some((m) => m.parts.some((p) => p.type !== "text"))) return false
  return (referencias(ms)?.texto.length ?? 0) <= topeLiteral(ventana)
}

/** Solo en la copia destinada al modelo, dentro del turno sintético y antes de los filtros de complementos. */
export function recordar(
  m: SessionV1.WithParts,
  origen: ReturnType<typeof referencia>,
  condicion: string | undefined,
  ventana: number,
  /** Primer pedido de la sesión, solo si el resumen no lo cita. Va marcado como antiguo: lo que la persona dijo después lo cambia. */
  inicial?: ReturnType<typeof referencia>,
  /** El último pedido no tenía trabajo propio al reanudar (`sinEmpezar`). */
  pendiente = false,
  /** El pedido va entero en su propio mensaje, justo antes de la reanudación, y no hace falta citarlo. */
  aLaVista = false,
) {
  if (m.info.role !== "user" || !reanudacion(m)) return m
  const provider = m.info.model.providerID
  const agent = m.info.agent
  const propio = (r: ReturnType<typeof referencia>) =>
    r && r.provider === provider && r.agent === agent ? r.texto : ""
  const pedido = propio(origen)
  const primero = propio(inicial)
  const pedidoInicial = primero && primero !== pedido ? primero : ""
  const hayDatos = !!pedido || !!condicion || !!pedidoInicial
  if (!hayDatos && !pendiente) return m
  // Un pedido sin empezar va literal y al final, como lo que es: el mensaje al que hay que responder. Entre los datos, un modelo
  // pequeño lo da por hecho con lo que cuenta el resumen.
  const literal = pendiente && !!pedido
  const max = Math.min(2000, Math.floor((ventana || 32_000) / 10))
  const datos = JSON.stringify({
    pedido_inicial: pedidoInicial ? Consigna.extraer(pedidoInicial, max, Condiciones.importa) : undefined,
    pedido: pedido && !literal ? Consigna.extraer(pedido, max, Condiciones.importa) : undefined,
    objetivo: condicion ? recortar(sanitizar(condicion), max) : undefined,
  }).replaceAll("<", "\\u003c")
  const conDatos = datos !== "{}"
  // «No repitas» se refiere a los pasos del pedido en curso, nunca a lo que la persona pide hacer otra vez.
  const avance = pendiente
    ? "El último pedido de la persona llegó justo antes del resumen y el resumen no lo incluye: hazlo completo, tal como lo pide."
    : "Comprueba qué pasos del pedido en curso ya terminaron y sigue desde ahí, sin rehacerlos."
  const nota =
    (conDatos && (pedido || condicion) ? "Referencia vigente. Si el resumen discrepa, prevalecen estos datos. " : "") +
    (pedidoInicial
      ? "pedido_inicial es el mensaje más antiguo de la persona: no está al día y cualquier cosa que dijera después lo corrige. "
      : "") +
    avance +
    " Si la persona pide repetir, releer o volver a comprobar algo, hazlo de nuevo: un resultado anterior no lo sustituye. No asumas permisos. Si falta un dato esencial, pregunta." +
    (conDatos ? "\n" + datos : "") +
    (literal
      ? "\n\nLo que el resumen da por terminado es de pedidos anteriores. Este es el pedido nuevo de la persona:\n\n" +
        recortar(pedido, topeLiteral(ventana))
      : pendiente && aLaVista
        ? "\n\nLo que el resumen da por terminado es de pedidos anteriores. El pedido nuevo de la persona es su último mensaje, justo antes de este."
        : "")
  return {
    ...m,
    parts: m.parts.map((p) =>
      p.type === "text" && p.synthetic && p.metadata?.compaction_continue === true
        ? { ...p, text: ((pendiente ? p.text.replace(SEGUIR, "").trim() : p.text) + "\n\n" + nota).trim() }
        : p,
    ),
  }
}

/** Vista local para permisos y progreso. Resumir no consume un intento. El historial guardado no cambia. */
export function intentos(historial: SessionV1.WithParts[]) {
  const resultado: SessionV1.WithParts[] = []
  const padres = new Map<SessionV1.User["id"], SessionV1.User["id"]>()
  let inicio: SessionV1.User["id"] | undefined
  for (const m of historial) {
    if (m.info.role === "user") {
      if (marcador(m)) continue
      if (inicio && reanudacion(m)) {
        padres.set(m.info.id, inicio)
        continue
      }
      inicio = m.info.id
      resultado.push(m)
      continue
    }
    if (m.info.summary) continue
    const parentID = padres.get(m.info.parentID)
    resultado.push(parentID ? { ...m, info: { ...m.info, parentID } } : m)
  }
  return resultado
}

export * as Continuidad from "./continuidad"
