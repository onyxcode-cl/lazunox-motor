import { SessionV1 } from "@opencode-ai/core/v1/session"
import { sanitizar } from "@opencode-ai/core/sanitizar"
import { Schema } from "effect"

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

export function pedidoReal(m: SessionV1.WithParts) {
  return (
    m.info.role === "user" &&
    !marcador(m) &&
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

/**
 * ¿El último pedido sigue sin una sola respuesta ni herramienta? Pasa cuando la conversación se compacta justo al llegar: el resumen cuenta
 * trabajo de pedidos anteriores y el modelo puede darlo por hecho también para este. Espera el historial guardado, en orden: en el visible,
 * el resumen puede haber escondido el pedido o su trabajo.
 */
export function sinEmpezar(msgs: SessionV1.WithParts[]) {
  const indice = msgs.findLastIndex(pedidoReal)
  if (indice < 0) return false
  return !msgs
    .slice(indice + 1)
    .some(
      (m) =>
        m.info.role === "assistant" &&
        !m.info.summary &&
        m.parts.some(
          (p) => p.type === "tool" || p.type === "subtask" || (p.type === "text" && p.text.trim().length > 0),
        ),
    )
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

/** Solo en la copia destinada al modelo, dentro del turno sintético y antes de los filtros de complementos. */
export function recordar(
  m: SessionV1.WithParts,
  origen: ReturnType<typeof referencia>,
  condicion: string | undefined,
  ventana: number,
  /** Primer pedido de la sesión cuando ya no está en el historial visible: suele llevar el objetivo y las decisiones. */
  inicial?: ReturnType<typeof referencia>,
  /** El último pedido todavía no tiene trabajo propio (`sinEmpezar`). */
  pendiente = false,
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
  const max = Math.min(2000, Math.floor((ventana || 32_000) / 10))
  const acotar = (s: string) =>
    s.length <= max ? s : s.slice(0, Math.floor(max / 2)) + " […] " + s.slice(-Math.ceil(max / 2))
  const datos = JSON.stringify({
    pedido_inicial: pedidoInicial ? acotar(pedidoInicial) : undefined,
    pedido: pedido ? acotar(pedido) : undefined,
    objetivo: condicion ? acotar(sanitizar(condicion)) : undefined,
  }).replaceAll("<", "\\u003c")
  // «No repitas» se refiere a los pasos del pedido en curso, nunca a lo que la persona pide hacer otra vez.
  const avance = pendiente
    ? "El último pedido de la persona llegó justo antes del resumen y todavía no se ha empezado: hazlo completo ahora, tal como lo pide."
    : "Comprueba qué pasos del pedido en curso ya terminaron y sigue desde ahí, sin rehacerlos."
  const nota =
    (hayDatos ? "Referencia vigente. Si el resumen discrepa, prevalecen estos datos. " : "") +
    avance +
    " Si la persona pide repetir, releer o volver a comprobar algo, hazlo de nuevo: un resultado anterior no lo sustituye. No asumas permisos. Si falta un dato esencial, pregunta." +
    (hayDatos ? "\n" + datos : "")
  return {
    ...m,
    parts: m.parts.map((p) =>
      p.type === "text" && p.synthetic && p.metadata?.compaction_continue === true
        ? { ...p, text: p.text + "\n\n" + nota }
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
