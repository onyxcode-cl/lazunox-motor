import type { SessionV1 } from "@opencode-ai/core/v1/session"
import type { Provider } from "@/provider/provider"
import { Token } from "@/util/token"
import { ComprobacionCambio } from "./comprobacion-cambio"
import { PedidoPendiente } from "./pedido-pendiente"

type Uso = SessionV1.Assistant["tokens"]

// La medida de un paso termina al emitir las llamadas. Sus resultados llegan después.
// No volver a serializar la conversación ni contar dos veces el texto que generó el modelo.
function peso(msg: SessionV1.WithParts, medido: boolean) {
  if (msg.info.role === "assistant" && msg.info.error && !msg.parts.some((p) => p.type === "tool")) return 0
  let n = 0
  for (const part of msg.parts) {
    if (part.type === "text" && !medido && !part.ignored) n += Token.estimate(msg.info.role === "user" ? PedidoPendiente.enviado(part) : part.text)
    if (part.type !== "tool") continue
    const state = part.state
    if (!medido) n += Token.estimate(JSON.stringify(state.input)) + Token.estimate(part.tool)
    if (medido && part.metadata?.providerExecuted) continue
    if (state.status === "completed")
      n += Token.estimate(state.time.compacted ? "[Old tool result content cleared]" : state.output + ComprobacionCambio.textoNota(part))
    if (state.status === "error") {
      const partial = state.metadata?.interrupted === true ? state.metadata.output : undefined
      n += Token.estimate(typeof partial === "string" ? partial : state.error)
    }
  }
  return n
}

/** Estimación del texto visible para decidir si compactar. No se contabiliza ni factura como consumo.
 * Las imágenes tienen su propio presupuesto, por lo que nunca se tokeniza aquí su base64. */
export function proximaEntrada(
  msgs: readonly SessionV1.WithParts[],
  ultimo: SessionV1.Assistant,
  model: Pick<Provider.Model, "id" | "providerID">,
): Uso {
  const t = ultimo.tokens
  const entrada = t.input + t.cache.read + t.cache.write
  const base = t.total || entrada + t.output
  // Un respaldo responde al pedido de este modelo con la misma conversación. Su medida incluye el sistema y las herramientas.
  const respaldo = msgs.some(
    ({ info }) =>
      info.role === "user" &&
      info.id === ultimo.parentID &&
      info.model?.providerID === model.providerID &&
      info.model.modelID === model.id,
  )
  const compatible =
    !ultimo.error && (respaldo || (ultimo.providerID === model.providerID && ultimo.modelID === model.id))
  if (compatible && Number.isFinite(base) && base > 0 && (entrada > 0 || base > t.output)) {
    let extra = 0
    for (let i = msgs.length - 1; i >= 0; i--) {
      const msg = msgs[i]!
      const medido = msg.info.id === ultimo.id
      extra += peso(msg, medido)
      if (medido) return extra ? { ...t, total: base + extra } : t
    }
  }
  // Otro modelo elegido por la persona, falta la referencia o el proveedor no informó consumo de entrada.
  // Recalcular solo desde los mensajes visibles tras la última compactación.
  const visible = msgs.reduce((n, msg) => n + peso(msg, false), 0)
  return { input: visible, total: visible, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
}
