import { SessionRetry } from "./retry"

/** Pasos seguidos que se pueden dar por cerrados tras un corte. Con un paso limpio entre medio, la cuenta vuelve a cero. */
export const MAX_SEGUIDOS = 3
const SESIONES_MAX = 256
const seguidos = new Map<string, number>()

/** Herramientas de un paso, según lo leído de la respuesta en orden: el corte llega después de los resultados que ya estaban. */
export function seguimiento() {
  const enMarcha = new Set<string>()
  let terminadas = 0
  let delProveedor = false
  let cerrado = false
  return {
    evento(event: { type: string; id?: string; providerExecuted?: boolean }) {
      if (event.providerExecuted) delProveedor = true
      if (event.type === "step-finish") cerrado = true
      if (event.id === undefined) return
      if (event.type === "tool-input-start" || event.type === "tool-call") enMarcha.add(event.id)
      if ((event.type === "tool-result" || event.type === "tool-error") && enMarcha.delete(event.id)) terminadas++
    },
    /** Empieza otro intento del mismo paso. Las llamadas a medias del anterior nunca se ejecutaron: con una enviada no se reintenta. */
    reiniciar: () => enMarcha.clear(),
    /** Hay trabajo hecho y ninguna llamada a medias: el modelo puede seguir desde los resultados guardados. */
    completo: () => terminadas > 0 && enMarcha.size === 0 && !delProveedor,
    /** Llegó el cierre del paso: ya se contó. */
    cerrado: () => cerrado,
  }
}

/**
 * ¿Se puede cerrar este paso y seguir el turno? Solo ante una caída pasajera; la cuota, un rechazo o un error del pedido se muestran.
 * Seguir no repite nada: la petición siguiente lleva el historial completo, con los resultados de lo que ya se ejecutó.
 */
export function continuar(sessionID: string, error: SessionRetry.Err, provider: string) {
  if (SessionRetry.isQuota(error) || !SessionRetry.retryable(error, provider)) return false
  const n = (seguidos.get(sessionID) ?? 0) + 1
  if (n > MAX_SEGUIDOS) {
    seguidos.delete(sessionID)
    return false
  }
  if (!seguidos.has(sessionID) && seguidos.size >= SESIONES_MAX) seguidos.delete(seguidos.keys().next().value as string)
  seguidos.set(sessionID, n)
  return true
}

export const limpio = (sessionID: string) => void seguidos.delete(sessionID)

export * as CorteRed from "./corte-red"
