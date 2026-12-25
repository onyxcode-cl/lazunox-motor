import { AbortedError, type SessionV1 } from "@opencode-ai/core/v1/session"
import { CierreTurno } from "./cierre-turno"
import { Continuidad } from "./continuidad"

/**
 * Varios pedidos sin contestar se atienden en la misma vuelta, como hace OpenCode v2.6.7 con los que llegan a mitad del trabajo
 * (packages/core/src/session/inbox.ts `promote` y su prueba «coalesces multiple active steering prompts into one continuation step», MIT).
 * Aquí se decide qué ve el modelo, qué pedidos cubre cada respuesta y cuál recibe quien envió cada uno.
 */

/** Ids de los demás pedidos que la respuesta a este mensaje también tiene que cubrir. */
export const MARCA = "lazunox_pedidos_juntos"

type ID = SessionV1.User["id"]

/**
 * Un pedido guardado entre que el bucle lee el historial y crea la respuesta queda delante de una respuesta que no lo tuvo en cuenta. El
 * modelo lo vería como algo ya atendido, y la petición acabaría en un mensaje del asistente. Va detrás, igual que si hubiera llegado
 * durante la respuesta. `parentID` dice hasta dónde se había leído.
 */
export function ordenar(msgs: SessionV1.WithParts[]) {
  const orden: SessionV1.WithParts[] = []
  let cambio = false
  for (const msg of msgs) {
    const info = msg.info
    const padre = info.role === "assistant" && !info.summary ? orden.findLastIndex((m) => m.info.id === info.parentID) : -1
    const hueco = padre < 0 ? -1 : orden.findIndex((m, i) => i > padre && Continuidad.pedidoReal(m))
    if (hueco < 0) {
      orden.push(msg)
      continue
    }
    orden.splice(hueco, 0, msg)
    cambio = true
  }
  return cambio ? orden : msgs
}

/** Pedido real al que pertenece cada mensaje de usuario: los avisos del motor y las copias de una compactación siguen con el anterior. */
function duenos(msgs: readonly SessionV1.WithParts[]) {
  const mapa = new Map<ID, string>()
  let actual: string | undefined
  for (const m of msgs) {
    if (m.info.role !== "user") continue
    if (Continuidad.pedidoReal(m)) actual = Continuidad.identidad(m)
    if (actual) mapa.set(m.info.id, actual)
  }
  return mapa
}

/** Respuesta final de cada pedido que la tiene. Una parada no lo es: si el pedido sigue vivo, lo contesta la siguiente. */
function finales(msgs: readonly SessionV1.WithParts[]) {
  const de = duenos(msgs)
  const ultimas = new Map<string, SessionV1.WithParts>()
  for (const m of msgs) {
    if (m.info.role !== "assistant" || m.info.summary) continue
    const pedido = de.get(m.info.parentID)
    if (pedido) ultimas.set(pedido, m)
  }
  return new Map(
    [...ultimas].filter(
      ([, { info }]) =>
        info.role === "assistant" &&
        (info.error ? !AbortedError.isInstance(info.error) : CierreTurno.finalizo(info.finish)),
    ),
  )
}

const pedidos = (msgs: readonly SessionV1.WithParts[]) => [
  ...new Set(msgs.filter(Continuidad.pedidoReal).map(Continuidad.identidad)),
]

/** La respuesta que cubre `id`: la suya o, si se atendió junto con otros, la del siguiente pedido contestado. */
export function respuesta(msgs: readonly SessionV1.WithParts[], id: string) {
  const orden = pedidos(msgs)
  const desde = orden.indexOf(id)
  if (desde < 0) return
  const hechas = finales(msgs)
  const cubre = orden.slice(desde).find((pedido) => hechas.has(pedido))
  return cubre === undefined ? undefined : hechas.get(cubre)
}

/**
 * Los pedidos de `vivos` que aún esperan respuesta, si el modelo puede pasar alguno por alto: cuando hay varios, o cuando detrás del
 * único que hay se coló un mensaje del motor antes de empezarlo.
 */
export function sinContestar(msgs: readonly SessionV1.WithParts[], vivos: readonly string[], ultimo: ID) {
  const esperan = pedidos(msgs).filter((id) => vivos.includes(id) && !respuesta(msgs, id))
  if (esperan.length > 1) return esperan
  const de = duenos(msgs)
  const empezado = msgs.some((m) => m.info.role === "assistant" && de.get(m.info.parentID) === esperan[0])
  const tapado = !msgs.some((m) => m.info.id === ultimo && Continuidad.pedidoReal(m))
  return tapado && !empezado ? esperan : []
}

/** Se guarda en el último mensaje, así el historial que recibe el modelo no cambia de un paso a otro ni en el turno siguiente. */
export function aviso(esperan: readonly string[], ultimo: SessionV1.WithParts) {
  if (!esperan.length || ultimo.parts.some((p) => p.type === "text" && p.metadata?.[MARCA])) return
  const cuantos =
    esperan.length > 1
      ? `Los últimos ${esperan.length} mensajes de la persona siguen sin respuesta final.`
      : "El último mensaje de la persona sigue sin respuesta."
  return {
    type: "text" as const,
    synthetic: true,
    text: `[Aviso del motor: ${cuantos} Atiende todo lo que piden, por orden, y que tu respuesta final cubra cada uno. Si uno corrige o anula algo anterior, vale el más reciente.]`,
    metadata: { [MARCA]: esperan },
  }
}

export * as PedidosJuntos from "./pedidos-juntos"
