import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { Bucles } from "./bucles"
import { MessageV2 } from "./message-v2"
import { SessionReminders } from "./reminders"
import { RespuestaVacia } from "./respuesta-vacia"
import { activo, cuenta, ERROR_ENTREGAS, errorRacha, MARCA, MAX_ENTREGAS, MAX_RACHA, racha } from "./salida-cortada"
import type { Session } from "./session"

/** Decide sobre la historia ya compactada. El bucle conserva los efectos, incluidos los avisos y la publicación de errores. */
export function antesDelPaso(msgs: SessionV1.WithParts[], closeTodo: boolean, env?: NodeJS.ProcessEnv) {
  const { user, assistant, finished, tasks } = MessageV2.latest(msgs)
  if (!user) throw new Error("No user message found in stream. This should never happen.")

  // La tercera salida cortada sin avance tiene prioridad incluso si hay herramientas o se está cerrando el plan.
  if (activo(env) && assistant?.finish === "length" && !assistant.error && racha(msgs) >= MAX_RACHA)
    return { accion: "error-racha", assistant, mensaje: errorRacha(msgs) } as const
  if (assistant && !assistant.error && sinCierre(msgs, user.id) >= MAX_SIN_CIERRE)
    return {
      accion: "error-racha",
      assistant,
      mensaje: sinLlamada(msgs.at(-1)) ? ERROR_SIN_LLAMADA : ERROR_SIN_CIERRE,
    } as const
  // Un cierre vacío lo decide `despuesDelBucle`, que sabe si hubo un rechazo o si solo se reabrió un turno ya terminado.
  const parado = clase(msgs.at(-1), env) === "vacia" ? undefined : sinAvance(msgs, env)
  if (assistant && !assistant.error && parado) return { accion: "error-racha", assistant, mensaje: parado } as const

  // Un resumen que se cerró sin contenido no termina el turno: su compactación sigue pendiente.
  if (
    assistant &&
    assistant === finished &&
    finalizo(assistant.finish) &&
    assistant.parentID === user.id &&
    !closeTodo
  ) {
    const parts = msgs.findLast((msg) => msg.info.role === "assistant" && msg.info.id === assistant.id)?.parts
    // Algunos proveedores devuelven stop con llamadas locales. El modelo debe recibir sus resultados.
    const pendientes = parts?.some(
      (part) => part.type === "tool" && !part.metadata?.providerExecuted && !interrumpida(part),
    )
    if (!pendientes) {
      const orphan = parts?.find((part): part is SessionV1.ToolPart => part.type === "tool" && interrumpida(part))
      return { accion: "cerrar", assistant, orphan } as const
    }
  }
  return { accion: "continuar", user, assistant, finished, tasks } as const
}

export function interrumpida(part: SessionV1.ToolPart) {
  // cleanup() marca así las llamadas abandonadas tras reintentos o cancelaciones. No requieren otra petición.
  return part.state.status === "error" && part.state.metadata?.interrupted === true
}

/**
 * Respuestas seguidas de este pedido que el proveedor dio por terminadas sin cierre, o anunciando una herramienta que no llegó. Volver a pedir
 * el paso tiene sentido una vez o dos; un proveedor que siempre corta así repetiría la petición sin fin. Ejecutar algo rompe la cuenta,
 * y un error ya mostrado también: reanudar después empieza de nuevo.
 */
export const MAX_SIN_CIERRE = 3
export const ERROR_SIN_CIERRE =
  "El proveedor cortó la respuesta 3 veces seguidas sin terminarla. Lo recibido está guardado. Pide que continúe o prueba con otro modelo."
export const ERROR_SIN_LLAMADA =
  "El modelo anunció 3 veces seguidas que usaría una herramienta y no llegó a pedir ninguna. Lo recibido está guardado. Pide que continúe o prueba con otro modelo."

/** El proveedor cerró con «tool-calls», pero la respuesta no trae ninguna llamada. */
function sinLlamada(msg?: SessionV1.WithParts) {
  return (
    msg?.info.role === "assistant" &&
    msg.info.finish === "tool-calls" &&
    !msg.info.error &&
    !msg.parts.some((part) => part.type === "tool")
  )
}

/** Sin esto el modelo recibe la misma petición otra vez y no sabe que su llamada se perdió. */
export function avisoSinLlamada(msgs: SessionV1.WithParts[]) {
  if (!sinLlamada(msgs.at(-1))) return
  return "Aviso del motor. Tu respuesta anterior anunció una herramienta, pero no llegó ninguna llamada. Si la necesitas, envía ahora la llamada completa. Si ya terminaste, responde con el resultado."
}

function sinCierre(msgs: SessionV1.WithParts[], pedido: SessionV1.User["id"]) {
  const otro = msgs.findLastIndex((msg) => {
    if (msg.info.role !== "assistant" || msg.info.parentID !== pedido) return true
    const tipo = clase(msg)
    return tipo !== "anuncio" && tipo !== "abierta"
  })
  return msgs.length - 1 - otro
}

/** Cómo se llama en el error cada respuesta que no trajo nada: una y varias. */
const CLASES = {
  vacia: ["vacía", "vacías"],
  cortada: ["cortada por el límite de salida", "cortadas por el límite de salida"],
  anuncio: ["que anunció una herramienta sin pedirla", "que anunciaron una herramienta sin pedirla"],
  abierta: ["que el proveedor no terminó", "que el proveedor no terminó"],
} as const

/** Una respuesta «cortada» puede traer algo nuevo. Las demás clases nunca hacen avanzar el pedido. */
function clase(msg?: SessionV1.WithParts, env?: NodeJS.ProcessEnv): keyof typeof CLASES | undefined {
  if (msg?.info.role !== "assistant" || msg.info.error || msg.info.summary) return
  if (RespuestaVacia.isEmpty(msg)) return "vacia"
  if (sinLlamada(msg)) return "anuncio"
  if (msg.info.finish === "length") return activo(env) ? "cortada" : undefined
  if (msg.info.finish === "tool-calls" || finalizo(msg.info.finish)) return
  return msg.parts.some((part) => part.type === "tool" && part.tool !== "invalid" && !interrumpida(part))
    ? undefined
    : "abierta"
}

/** El aviso que pide seguir tras una respuesta vacía o cortada. El motor puede haberle añadido otras notas suyas. */
const avisoPropio = (msg: SessionV1.WithParts) =>
  msg.info.role === "user" &&
  msg.parts.every((part) => part.type === "text" && part.synthetic) &&
  msg.parts.some((part) => part.type === "text" && (part.metadata?.[MARCA] ?? part.metadata?.[RespuestaVacia.MARCA]))

/**
 * Por qué hay que dejar de insistir, o nada si se puede seguir. Un solo tope para todas las clases de respuesta que no traen nada, vengan
 * seguidas, mezcladas o entre acciones repetidas: solo un avance real (`avance` en salida-cortada) empieza la cuenta de nuevo. Repetir una
 * acción con el mismo resultado no suma, porque tiene su propio tope en `Bucles`, pero tampoco la borra.
 */
export function sinAvance(msgs: readonly SessionV1.WithParts[], env?: NodeJS.ProcessEnv) {
  const pedido = msgs.slice(msgs.findLastIndex((msg) => msg.info.role === "user" && !avisoPropio(msg)) + 1)
  // Casi siempre basta con esto. Comparar resultados obliga a recorrer todo el pedido.
  if (!clase(pedido.at(-1), env) || pedido.filter((msg) => clase(msg, env)).length < MAX_RACHA) return
  const { nada, entregas } = cuenta(pedido, avisoPropio, (msg, nuevo) => {
    const tipo = clase(msg, env)
    if (tipo && (tipo !== "cortada" || !nuevo)) return "nada"
    if (tipo && nuevo === "texto") return "entrega"
    const espera = msg.parts.some((p) => p.type === "tool" && p.state.status === "completed" && Bucles.espera(p))
    // Un error o un resumen ya empiezan otra cuenta.
    const aparte = msg.info.role === "assistant" && (msg.info.error || msg.info.summary)
    return nuevo || espera || aparte ? "avance" : "igual"
  })
  if (nada.length >= MAX_RACHA) {
    const tipos = nada.flatMap((msg) => clase(msg, env) ?? [])
    const detalle = [...new Set(tipos)].map((tipo) => {
      const veces = tipos.filter((otro) => otro === tipo).length
      return `${veces} ${CLASES[tipo][veces === 1 ? 0 : 1]}`
    })
    return (
      `El modelo dio ${nada.length} respuestas sin avanzar: ${new Intl.ListFormat("es").format(detalle)}. ` +
      "Lo hecho hasta aquí está guardado. Pide que continúe o prueba con otro modelo."
    )
  }
  if (entregas >= MAX_ENTREGAS) return ERROR_ENTREGAS
}

/**
 * El historial sin las respuestas que no traían nada ni los avisos que las siguieron, para que `Bucles` vea seguidas las acciones que lo son.
 * Lo que respondió a un aviso vuelve a colgar del pedido.
 */
export function sinHuecos(msgs: SessionV1.WithParts[]) {
  const padres = new Map<SessionV1.User["id"], SessionV1.User["id"]>()
  return msgs.flatMap((msg, i) => {
    if (msg.info.role === "user") {
      const previo = avisoPropio(msg) ? msgs.slice(0, i).findLast((otro) => otro.info.role === "user") : undefined
      if (!previo) return [msg]
      padres.set(msg.info.id, padres.get(previo.info.id) ?? previo.info.id)
      return []
    }
    const tipo = clase(msg)
    const trae = msg.parts.some((p) => p.type === "tool" || (tipo === "cortada" && p.type === "text" && p.text.trim()))
    if (tipo && !trae) return []
    const parentID = padres.get(msg.info.parentID)
    return parentID ? [{ ...msg, info: { ...msg.info, parentID } }] : [msg]
  })
}

export function finalizo(finish?: string) {
  return !!finish && !["tool-calls", "unknown"].includes(finish)
}

/** Una continuación sintética usa la última respuesta en el orden del historial que recibe el modelo. */
export function paraContinuar(msgs: SessionV1.WithParts[], env?: NodeJS.ProcessEnv) {
  const { user } = MessageV2.latest(msgs)
  const ultimo = msgs.findLast((m) => m.info.role === "assistant")
  if (!user || ultimo?.info.role !== "assistant") return
  const assistant = ultimo.info
  if (assistant.error || assistant.parentID !== user.id || user.format?.type === "json_schema") return
  const cortada = activo(env) && assistant.finish === "length" && racha(msgs) < MAX_RACHA
  return { user, assistant, parts: ultimo.parts, cortada }
}

/** Solo un stop limpio de la petición actual permite consultar el plan para su único turno de cierre. */
export function paraPlan(
  msgs: SessionV1.WithParts[],
  session: Pick<Session.Info, "parentID" | "permission">,
  step: number,
) {
  const { user, assistant } = MessageV2.latest(msgs)
  if (step <= 0 || !user || !assistant || !SessionReminders.tracksTodos(session, user.agent)) return
  if (user.format?.type === "json_schema" || user.tools?.todowrite === false) return
  if (assistant.parentID !== user.id || assistant.finish !== "stop" || assistant.error) return
  // Aquí cualquier herramienta impide el cierre, incluidas las del proveedor y las interrumpidas.
  const final = msgs.findLast((msg) => msg.info.id === assistant.id)
  if (final?.parts.some((part) => part.type === "tool") || huboRechazo(msgs, user.id)) return
  return assistant
}

const RECHAZOS = ["The user rejected permission to use this specific tool call.", "The user dismissed this question"]

/** Un permiso rechazado o una pregunta descartada en cualquier paso del turno impide continuar automáticamente. */
export function huboRechazo(msgs: readonly SessionV1.WithParts[], parentID: SessionV1.User["id"]) {
  return msgs.some(
    (m) =>
      m.info.role === "assistant" &&
      m.info.parentID === parentID &&
      m.parts.some((p) => {
        if (p.type !== "tool" || p.state.status !== "error") return false
        const error = p.state.error
        return p.state.metadata?.lazunoxPermisoRechazado === true || RECHAZOS.some((r) => error.startsWith(r))
      }),
  )
}

export * as CierreTurno from "./cierre-turno"
