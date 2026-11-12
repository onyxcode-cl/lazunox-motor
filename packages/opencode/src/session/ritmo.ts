// Lazunox (v1.21): menos turnos del modelo para gpt-6. En las corridas T44–T50 contra Codex, el 20 % de los turnos de
// Lazunox era una llamada a `todowrite` sola (109 de 547; nunca iba junto con otra herramienta) y 55 turnos eran un parche
// solo seguido de un turno que solo probaba. Cada turno reenvía todo el historial, así que esos turnos cuestan tiempo y
// tokens sin aportar trabajo. Las herramientas de un mismo turno ya se ejecutan en el orden pedido (session/paralelismo.ts),
// así que un parche y la prueba que lo comprueba pueden ir juntos sin riesgo de carrera.
//
// Solo se agrega al texto de sistema de gpt-6 (gpt-astra). `LAZUNOX_MENOS_TURNOS=0` lo apaga; ausente u otro valor, activo.

const lineas = [
  "Every response re-sends the whole conversation, so fewer responses means faster, cheaper work. Plan each response to do all the independent work you already can:",
  "- Never send `todowrite` alone: create the list together with your first exploration calls, and send each update together with the next tool call. To finish, put the final check in the last task's `verificar` (`$ <command>`) and close the list with that single call instead of running the check and then updating the list.",
  "- After a listing, read every file you are likely to need in the same response, not a few at a time.",
  "- Tool calls in one response run in the order given. When an edit is ready, send the patch and the command that checks it in the same response; put edits you have already decided into one patch.",
  "- Do not rerun a check that already passed unless something it depends on changed since.",
]

export const activo = (env: Record<string, string | undefined> = process.env) =>
  (env.LAZUNOX_MENOS_TURNOS ?? "").trim() !== "0"

/** El bloque, con salto inicial y final, o "" si está apagado. Se lee en cada construcción (también en un ejecutable compilado). */
export function bloque(env: Record<string, string | undefined> = process.env) {
  return activo(env) ? "\n" + lineas.join("\n") + "\n" : ""
}

/** Agrega el bloque solo al texto de sistema de modelos gpt-6. */
export function agregar(text: string, modelID: string, env: Record<string, string | undefined> = process.env) {
  return modelID.includes("gpt-6") ? text + bloque(env) : text
}

// Lo mismo dicho donde el modelo decide cada llamada: al final de la descripción de la herramienta (solo gpt-6, mismo interruptor).
// En la primera medición, con el bloque solo en el texto de sistema, gpt-6-luna seguía mandando `todowrite` sola.
const extras: Record<string, string> = {
  todowrite:
    "Send this call in the same response as other tool calls (your first reads, the next edit or check), never as the only call of a response. To finish, give the last task `verificar: \"$ <final check>\"` and close the list in that one call: it runs the check for you.",
  apply_patch:
    "Calls in one response run in the order given: send the patch and the command that checks it (tests or a syntax check) in the same response.",
}

/** Frase extra para la descripción de la herramienta `id`, o undefined. */
export function extraHerramienta(id: string, modelID: string, env: Record<string, string | undefined> = process.env) {
  if (!modelID.includes("gpt-6") || !activo(env)) return undefined
  return extras[id]
}

export * as Ritmo from "./ritmo"
