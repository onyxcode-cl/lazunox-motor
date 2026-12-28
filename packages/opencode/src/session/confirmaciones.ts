import { isDeepStrictEqual } from "node:util"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { sanitizar, MARCA } from "@opencode-ai/core/sanitizar"
import { Continuidad } from "./continuidad"
import { Detenido } from "./detenido"
import { PedidosJuntos } from "./pedidos-juntos"
import { RecorteResumen } from "./recorte-resumen"

type Seleccion = ReturnType<typeof RecorteResumen.seleccionar>

// El primer «stop» puede ser provisional. Un aviso interno puede exigir corregir esa respuesta.
function finDeTurno(siguiente?: SessionV1.WithParts) {
  return (
    !siguiente ||
    Continuidad.marcador(siguiente) ||
    (siguiente.info.role === "user" && !siguiente.info.noReply && Continuidad.pedidoReal(siguiente))
  )
}

/** Solo el texto final visible. Una respuesta cortada, de herramienta o con secretos no sirve como confirmación. */
function breve(texto: unknown) {
  if (typeof texto !== "string" || !texto.trim() || texto.length > 240) return
  if (
    texto.includes(MARCA) ||
    sanitizar(texto) !== texto ||
    /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(texto)
  )
    return
  return texto.trim()
}

/** Una copia de sesión o un cambio de proveedor no hereda la respuesta literal. */
function leer(m: SessionV1.WithParts | undefined, actual: SessionV1.User) {
  if (
    !m ||
    m.info.role !== "assistant" ||
    !m.info.summary ||
    !m.info.finish ||
    m.info.error ||
    m.info.sessionID !== actual.sessionID ||
    Detenido.vigente(m)
  )
    return
  const p = m.parts.find((p) => p.type === "text" && p.synthetic && !p.ignored && p.metadata?.[Detenido.RESPUESTAS])
  if (p?.type !== "text" || p.sessionID !== actual.sessionID || p.messageID !== m.info.id) return
  const meta = p.metadata
  const pares = meta?.[Detenido.RESPUESTAS]
  const de = meta?.[Detenido.ORIGEN_CITAS]
  const citas = meta?.[Detenido.CITAS]
  if (
    pares?.sesion !== actual.sessionID ||
    pares.agente !== actual.agent ||
    pares.proveedor !== actual.model.providerID ||
    !Array.isArray(de) ||
    de.length > RecorteResumen.MAX_CITAS ||
    !de.length ||
    new Set(de).size !== de.length ||
    !de.every((id) => typeof id === "string" && !!id.trim()) ||
    !Array.isArray(citas) ||
    citas.length !== de.length ||
    !citas.every((x) => typeof x === "string") ||
    !Array.isArray(pares.valores) ||
    pares.valores.length !== de.length
  )
    return
  const huecos = citas.map((_, i) => Number(meta?.lazunoxHuecos?.[i]) || 0)
  const dudosas = citas.map((_, i) => meta?.lazunoxDudosas?.[i] === true)
  if (p.text !== RecorteResumen.redactar({ citas, huecos, dudosas })) return
  const respuestas = citas.map((_, i) => (dudosas[i] ? "" : (breve(pares.valores[i]) ?? "")))
  if (respuestas.filter(Boolean).length > 4) return
  return { p, de, citas, huecos, dudosas, respuestas }
}

/** Solo al enviar al destinatario original. El siguiente resumidor sigue leyendo la versión sin respuestas literales. */
export function vistaConfirmaciones(
  m: SessionV1.WithParts,
  actual: SessionV1.User,
  ventana: number,
): SessionV1.WithParts {
  const datos = leer(m, actual)
  if (!datos || !datos.respuestas.some(Boolean)) return m
  const text = RecorteResumen.redactar(datos)
  if (text.length > Math.min(4000, Math.floor((ventana || 32_000) * 0.15), datos.p.text.length + 1024)) return m
  return { info: m.info, parts: m.parts.map((p) => (p === datos.p ? { ...datos.p, text } : p)) }
}

/** La cita humana tiene prioridad. Solo se añaden pares completos dentro del espacio sobrante,
 * ligados al identificador de origen y al mismo contexto de ejecución, nunca por coincidencia de texto. */
export function confirmaciones(
  seleccion: Seleccion,
  mensajes: SessionV1.WithParts[],
  previo: SessionV1.WithParts | undefined,
  actual: SessionV1.User,
  max: number,
  originales = mensajes,
) {
  const { de, citas, dudosas } = seleccion
  if (!de.length || de.some((id) => !id) || new Set(de).size !== de.length) return
  const limite = Math.min(4000, max)
  const base = RecorteResumen.redactar(seleccion).length
  if (base >= limite) return
  const datos = new Map<string, { cita: string; respuesta: string }>()
  const anterior = leer(previo, actual)
  if (anterior) {
    for (const [i, id] of anterior.de.entries()) {
      const respuesta = anterior.respuestas[i]
      if (respuesta) datos.set(id, { cita: anterior.citas[i], respuesta })
    }
  }
  const elegidos = new Set(de)
  for (const [i, m] of mensajes.entries()) {
    const u = m.info
    if (u.role !== "user") continue
    const id = Continuidad.identidad(m)
    if (!elegidos.has(id)) continue
    datos.delete(id)
    if (
      u.sessionID !== actual.sessionID ||
      u.agent !== actual.agent ||
      u.model.providerID !== actual.model.providerID ||
      u.noReply ||
      m.parts.some(
        (p) =>
          p.type !== "text" ||
          (p.ignored && !p.synthetic) ||
          p.sessionID !== u.sessionID ||
          p.messageID !== u.id ||
          p.metadata?.[PedidosJuntos.MARCA],
      )
    )
      continue
    const cita = Continuidad.referencia(m)?.texto
    if (!cita) continue
    // No atribuir a una pregunta la respuesta de otra ni mezclar pasos de herramientas.
    const r = mensajes[i + 1]
    const a = r?.info
    if (
      !a ||
      a.role !== "assistant" ||
      a.parentID !== u.id ||
      a.sessionID !== u.sessionID ||
      a.agent !== u.agent ||
      a.providerID !== u.model.providerID ||
      a.finish !== "stop" ||
      a.summary ||
      a.error ||
      a.structured !== undefined ||
      Detenido.vigente(r)
    )
      continue
    if (!finDeTurno(mensajes[i + 2]) || !finDeTurno(originales[i + 2])) continue
    if (r.parts.some((p) => p.type === "tool" || p.type === "subtask" || p.type === "file")) continue
    const visibles = r.parts.filter((p) => p.type === "text" && !p.ignored && !p.synthetic)
    const p = visibles[0]
    if (
      visibles.length !== 1 ||
      p?.type !== "text" ||
      p.messageID !== a.id ||
      p.sessionID !== actual.sessionID ||
      p.metadata?.lazunox_continuidad ||
      p.metadata?.lazunox_presupuesto
    )
      continue
    const respuesta = breve(p.text)
    // El historial puede haber pasado por un complemento. No conservar una sustitución ni revertir una redacción.
    if (originales !== mensajes && (!isDeepStrictEqual(originales[i], m) || !isDeepStrictEqual(originales[i + 1], r)))
      continue
    if (respuesta) datos.set(id, { cita, respuesta })
  }

  const valores = citas.map(() => "")
  let cantidad = 0
  for (let i = de.length - 1; i >= 0 && cantidad < 4; i--) {
    const par = datos.get(de[i])
    if (!par || dudosas[i] || par.cita !== citas[i]) continue
    valores[i] = par.respuesta
    // El coste incluye las etiquetas, el escape JSON y la explicación del rol.
    if (RecorteResumen.redactar({ ...seleccion, respuestas: valores }).length > Math.min(limite, base + 1024)) {
      valores[i] = ""
      continue
    }
    cantidad++
  }
  if (!cantidad) return
  return { sesion: actual.sessionID, agente: actual.agent, proveedor: actual.model.providerID, valores }
}
