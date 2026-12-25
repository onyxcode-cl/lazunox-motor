/**
 * El modelo cierra con `stop` sin decir ni hacer nada: nada, solo razonamiento o solo espacios. Antes el turno terminaba en silencio aunque
 * la petición siguiente contestara.
 *
 * Tomado de OpenCode v2.6.7 (MIT, Copyright (c) 2025 opencode; ver LICENSE en la raíz):
 *  - `hasVisibleAssistantOutput`: packages/core/src/session/runner/llm.ts, líneas 57-58.
 *  - `exhausted`: la cuenta de `EmptyResponse`, mismo archivo, líneas 508-517.
 *  - La condición de entrada, `finish === "stop"` sin salida visible: packages/core/src/session/runner/step.ts, línea 423.
 * Adaptado a este motor: `parts` en vez de `content`; los avisos sintéticos aquí son mensajes de usuario y no cuentan como persona; un
 * archivo o un cambio en la carpeta también son salida, y la nota de cambio de modelo no; un error o una cancelación ya mostrados
 * empiezan otra cuenta. Los permisos, el presupuesto y el tope de pasos se miran en `prompt.ts`.
 */
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { VistazoCarpeta } from "./vistazo-carpeta"

export const MARCA = "lazunox_respuesta_vacia"

export const AVISO =
  "Tu respuesta anterior llegó sin nada visible. Continúa y escribe una respuesta visible para la persona, sin repetir lo que ya hiciste."

export const ERROR =
  "El modelo terminó sin escribir una respuesta 3 veces seguidas. Lo hecho hasta aquí está guardado. Vuelve a pedirlo o prueba con otro modelo."
/** Sin margen para insistir: el agente ya gastó sus pasos. */
export const ERROR_SIN_PASOS =
  "El modelo gastó todos sus pasos y terminó sin escribir una respuesta. Lo hecho hasta aquí está guardado. Pide que continúe."
export const ERROR_SIN_TERMINAR =
  "El agente gastó todos sus pasos y la última respuesta quedó sin terminar. Lo recibido está guardado. Pide que continúe."

const visibleText = (part: SessionV1.Part) =>
  part.type === "text" && part.text.trim() !== "" && !part.metadata?.lazunox_respaldo

const hasVisibleAssistantOutput = (message: Pick<SessionV1.WithParts, "parts">) =>
  message.parts.some(
    (part) =>
      part.type === "tool" ||
      part.type === "file" ||
      part.type === "patch" ||
      part.type === "subtask" ||
      visibleText(part),
  )

export const isEmpty = (message: SessionV1.WithParts) =>
  message.info.role === "assistant" &&
  message.info.finish === "stop" &&
  !message.info.error &&
  !message.info.summary &&
  !hasVisibleAssistantOutput(message)

const isNudge = (message: SessionV1.WithParts) =>
  message.info.role === "user" &&
  message.parts.length > 0 &&
  message.parts.every(
    (part) => part.type === "text" && (part.metadata?.[MARCA] !== undefined || VistazoCarpeta.es(part)),
  )

/** `entrega`: alguien recogerá el texto que haya, y decirle que falló lo tiraría (quien llamó a un ayudante, o el objetivo en marcha). */
export function errorSinPasos(parts: readonly SessionV1.Part[], entrega: boolean) {
  if (!parts.some(visibleText)) return ERROR_SIN_PASOS
  return entrega ? undefined : ERROR_SIN_TERMINAR
}

/** The current response is included. User input or any step with visible output breaks the streak. */
export function exhausted(messages: readonly SessionV1.WithParts[]) {
  const recent = messages.filter((message) => !isNudge(message)).slice(-3)
  return recent.length === 3 && recent.every(isEmpty)
}

export * as RespuestaVacia from "./respuesta-vacia"
