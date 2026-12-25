import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect, Option } from "effect"
import { Detenido } from "./detenido"
import type { Session } from "./session"

export const marca = { lazunox_free_only: true } as const

/** También sirve para envíos sin texto. No añade contenido al contexto del modelo. */
export function marcador() {
  return { type: "text", text: "", synthetic: true, ignored: true, metadata: { ...marca } } as const
}

export function marcado(parts: readonly { type: string; metadata?: Record<string, unknown> }[]) {
  return parts.some((part) => part.type === "text" && part.metadata?.lazunox_free_only === true)
}

function limite(msg: SessionV1.WithParts) {
  if (msg.info.role !== "user") return
  if (marcado(msg.parts)) return true
  // Lo escribió la persona aunque el modelo ya no lea su texto: la elección que hizo entonces era suya.
  if (Detenido.es(msg)) return false
  if (msg.parts.some((part) => part.type !== "compaction" && (part.type !== "text" || !part.synthetic))) return false
}

/** Al recuperar un ayudante tras un reinicio, leer solo hasta la última decisión del turno. */
export const enSesion = Effect.fnUntraced(function* (sessions: Session.Interface, id: SessionV1.User["sessionID"]) {
  const match = yield* sessions.findMessage(id, (msg) => limite(msg) !== undefined).pipe(Effect.orDie)
  return Option.isSome(match) && marcado(match.value.parts)
})

/** Historial en orden de conversación. Una continuación sintética conserva el límite del pedido
 * que la originó. El siguiente envío humano tiene su propia elección, incluso si solo lleva archivos. */
export function activo(messages: readonly SessionV1.WithParts[], id?: SessionV1.User["id"]) {
  const end = id ? messages.findLastIndex((msg) => msg.info.id === id) : messages.length - 1
  for (let i = end; i >= 0; i--) {
    const result = limite(messages[i]!)
    if (result !== undefined) return result
  }
  return false
}

export * as SoloGratis from "./solo-gratis"
