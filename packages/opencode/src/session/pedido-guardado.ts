// Guardar el pedido de la persona antes de confirmarlo: el turno de cada envío, el reenvío con el mismo id y qué quedó sin contestar.
// Contrato adaptado de OpenCode v2.6.7, packages/core/src/session/inbox.ts `reconcile` y `admit` (MIT): la primera admisión de un id manda y
// repetirla no vuelve a poner en marcha una sesión detenida. Aquí no hay bandeja aparte: el pedido es ya un mensaje del historial.
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { NamedError } from "@opencode-ai/core/util/error"
import { Cause, Deferred, Effect } from "effect"
import { Image } from "@/image/image"
import { GanchoRechazoError } from "@/plugin/lazunox-rechazo"
import { Continuidad } from "./continuidad"

/** Un pedido confirmado en disco y lo que falta para contestarlo. */
export interface Admitido<E = never> {
  readonly mensaje: SessionV1.WithParts
  readonly turno: Effect.Effect<SessionV1.WithParts, E>
  /** Para quien no vaya a esperar `turno` hasta el final. */
  readonly soltar?: Effect.Effect<void>
}

/** Leer los adjuntos no puede retener la confirmación más que esto. El pedido incompleto no se guarda. */
export const PLAZO_ADJUNTOS = 30_000
/** Lo mismo para los complementos que revisan el pedido. Cada gancho de la persona tiene además su propio límite, de 60 s como mucho. */
export const PLAZO_COMPLEMENTOS = 120_000
/** Lo que un envío espera al anterior de su sesión. Al vencer se rechaza: nunca pasa delante ni escribe a la vez. */
export const PLAZO_ANTERIOR = 45_000

/** El pedido no quedó guardado y el cliente puede decir por qué. Repetirlo con el mismo id no lo duplica. */
export class NoGuardadoError extends Error {
  override readonly name = "NoGuardadoError"
  constructor(
    motivo: string,
    readonly status: 400 | 409 | 503 | 504,
    options?: ErrorOptions,
  ) {
    super(`${motivo} El mensaje no se guardó ni se envió.`, options)
  }
  toObject() {
    return desconocido(this.message)
  }
}

export const adjuntosTarde = () =>
  new NoGuardadoError(`Un archivo o recurso adjunto tardó más de ${PLAZO_ADJUNTOS / 1000} segundos en leerse.`, 504)
export const complementosTarde = () =>
  new NoGuardadoError(`Un complemento tardó más de ${PLAZO_COMPLEMENTOS / 1000} segundos en revisarlo.`, 504)
export const adjuntoIlegible = (nombre: string | undefined, cause: unknown) =>
  new NoGuardadoError(`No se pudo leer el adjunto «${nombre ?? "sin nombre"}».`, 400, { cause })
export const idOcupado = () => new NoGuardadoError("El identificador de este mensaje ya pertenece a otro.", 409)
export const anteriorOcupado = () =>
  new NoGuardadoError("El mensaje anterior de esta conversación todavía se está preparando. Vuelve a intentarlo en un momento.", 503)

/**
 * Los envíos de una sesión se preparan de uno en uno, en su orden de llegada: un adjunto lento del primero no deja pasar delante al segundo.
 * El puesto solo pasa a otro cuando quien lo ocupa ha terminado del todo. Quien se cansa de esperar o se cancela sale de la fila sin moverla.
 * No reentrante.
 */
export function cola(plazo = PLAZO_ANTERIOR, filas = new Map<string, Deferred.Deferred<void>[]>()) {
  return <A, E, R>(clave: string, efecto: Effect.Effect<A, E, R>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        const fila = filas.get(clave) ?? []
        filas.set(clave, fila)
        const puesto = Deferred.makeUnsafe<void>()
        const primero = fila.push(puesto) === 1
        const espera = primero
          ? Effect.void
          : Deferred.await(puesto).pipe(
              Effect.timeoutOrElse({ duration: plazo, orElse: () => Effect.die(anteriorOcupado()) }),
            )
        const salir = Effect.suspend(() => {
          const ocupaba = fila[0] === puesto
          fila.splice(fila.indexOf(puesto), 1)
          if (fila.length === 0) filas.delete(clave)
          return ocupaba && fila[0] ? Deferred.succeed(fila[0], undefined) : Effect.void
        })
        return restore(Effect.andThen(espera, efecto)).pipe(Effect.ensuring(salir))
      }),
    )
}

/** Mensaje que acompaña a la salida de una orden que lanzó la persona. No abre un turno del modelo. */
export const ORDEN = "The following tool was executed by the user"
export const orden = (m: SessionV1.WithParts) =>
  m.parts.some((p) => p.type === "text" && p.synthetic === true && p.text === ORDEN)

/**
 * Pedidos de la persona guardados que ningún turno llegó a empezar, en orden. Contestar a un mensaje contesta también a los anteriores,
 * porque el modelo los recibió juntos. Un resumen y la salida de una orden manual no contestan nada. Espera el historial guardado.
 */
export function pendientes(msgs: readonly SessionV1.WithParts[]) {
  const padres = new Set<string>(
    msgs.flatMap((m) => (m.info.role === "assistant" && m.info.summary !== true ? [m.info.parentID] : [])),
  )
  const contestado = msgs.findLastIndex((m) => m.info.role === "user" && padres.has(m.info.id) && !orden(m))
  return msgs
    .slice(contestado + 1)
    .filter((m) => Continuidad.pedidoReal(m) && !(m.info.role === "user" && m.info.noReply === true))
}

/** Lo que recibe el cliente cuando el pedido no quedó guardado. Un fallo interno no enseña rutas ni pilas: van al registro. */
export function rechazo(cause: Cause.Cause<Image.Error>) {
  const defecto = cause.reasons.find(Cause.isDieReason)?.defect
  const fallo = cause.reasons.find(Cause.isFailReason)?.error
  if (GanchoRechazoError.isInstance(defecto)) return { status: 400, error: desconocido(defecto.message) }
  if (NamedError.Unknown.isInstance(defecto)) return { status: 400, error: defecto.toObject() }
  if (defecto instanceof NoGuardadoError) return { status: defecto.status, error: defecto.toObject() }
  if (fallo) return { status: 400, error: desconocido(fallo.message) }
  return { status: 500, error: desconocido("No se pudo guardar el mensaje, así que no se envió. Inténtalo otra vez.") }
}

function desconocido(message: string) {
  return new NamedError.Unknown({ message }).toObject()
}

export * as PedidoGuardado from "./pedido-guardado"
