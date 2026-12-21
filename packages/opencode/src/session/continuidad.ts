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
) {
  if (m.info.role !== "user" || !reanudacion(m)) return m
  const provider = m.info.model.providerID
  const agent = m.info.agent
  const propio = (r: ReturnType<typeof referencia>) => (r && r.provider === provider && r.agent === agent ? r.texto : "")
  const pedido = propio(origen)
  const primero = propio(inicial)
  const pedidoInicial = primero && primero !== pedido ? primero : ""
  if (!pedido && !condicion && !pedidoInicial) return m
  const max = Math.min(2000, Math.floor((ventana || 32_000) / 10))
  const acotar = (s: string) =>
    s.length <= max ? s : s.slice(0, Math.floor(max / 2)) + " […] " + s.slice(-Math.ceil(max / 2))
  const datos = JSON.stringify({
    pedido_inicial: pedidoInicial ? acotar(pedidoInicial) : undefined,
    pedido: pedido ? acotar(pedido) : undefined,
    objetivo: condicion ? acotar(sanitizar(condicion)) : undefined,
  }).replaceAll("<", "\\u003c")
  const nota =
    "Referencia vigente. Si el resumen discrepa, prevalecen estos datos. Comprueba lo ya hecho antes de seguir. No repitas acciones ni asumas permisos. Si falta un dato esencial, pregunta.\n" +
    datos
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
