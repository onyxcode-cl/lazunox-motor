import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { PedidoPendiente } from "./pedido-pendiente"
import * as PideRetomar from "./pide-retomar"
import { ResumenDegradado } from "./resumen-degradado"
import { VistazoCarpeta } from "./vistazo-carpeta"

/**
 * Un pedido que la persona detuvo sigue en el historial que ella ve, pero deja de ser una orden. Al anotar la parada, cada mensaje de ese turno
 * recibe una marca guardada, y todo lo que lee el modelo (turno, resumen, título, revisión de permisos) pasa por `vista`, que cambia el
 * texto del pedido por un aviso. Así no depende de que el modelo haga caso de una nota ni de lo que recuerde el motor tras reiniciar.
 * Lo ya hecho se conserva: las herramientas ejecutadas y sus resultados. Lo que el modelo alcanzó a escribir o razonar no: cita el pedido o lo
 * da por empezado, y basta un trozo para que lo termine.
 */
export const MARCA = "lazunox_detenido"

export interface Datos {
  /**
   * `pedido`: lo escribió la persona. `aviso`: lo puso el motor para seguir trabajando. `resumen`: se hizo a mitad de ese turno.
   * `respuesta`: lo que el modelo hizo por ese pedido.
   */
  readonly tipo: "pedido" | "aviso" | "resumen" | "respuesta"
  /** Mensaje con el que la persona pidió continuarlo: vuelve a valer tal como lo escribió, mientras ese mensaje exista. */
  readonly retomado?: string
  /** Copias que había en disco para el agente, con su texto. Se retiran al detener y vuelven al retomar: leerlas era recuperar la orden. */
  readonly copias?: Readonly<Record<string, string>>
  /** Tareas que quedaron a medias, para devolverlas a su estado si se retoma. */
  readonly tareas?: readonly { readonly content: string; readonly id?: string; readonly status: string }[]
  /** En un resumen: los pedidos detenidos que pudo contar y el texto que ocupa su lugar, armado con lo guardado (`ResumenDegradado.sinPedido`). */
  readonly pedidos?: readonly string[]
  readonly texto?: string
  /** Hora de la parada. Al retomar solo vuelve lo que se detuvo la última vez. */
  readonly hora?: number
}

type Parte = SessionV1.Part

export function parte(m: { parts: readonly Parte[] }) {
  return m.parts.find((p): p is SessionV1.TextPart => p.type === "text" && !!p.metadata?.[MARCA])
}

export function datos(m: { parts: readonly Parte[] }): Datos | undefined {
  const valor: unknown = parte(m)?.metadata?.[MARCA]
  if (!valor || typeof valor !== "object" || !("tipo" in valor)) return
  return valor as Datos
}

export function vigente(m: { parts: readonly Parte[] }) {
  const d = datos(m)
  return d && !d.retomado ? d : undefined
}

/** ¿Es un pedido detenido y no retomado? */
export const es = (m: { parts: readonly Parte[] }) => vigente(m)?.tipo === "pedido"

/** La forma de `SoloGratis.marcador`: ni la app la muestra ni llega al modelo. */
export const marca = (d: Datos) =>
  ({ type: "text", text: "", synthetic: true, ignored: true, metadata: { [MARCA]: d } }) as const

/** Metadato de la copia del pedido que acompaña al mensaje que lo retoma. La app no la repite, y para el modelo es texto de la persona. */
export const RETOMADO = "lazunox_retomado"
const esRetomado = (p: Parte) => p.type === "text" && p.metadata?.[RETOMADO] === true
/** La nota con lo que se ejecutó por él. Es del motor: no pasa por texto de la persona. */
const esEjecutado = (p: Parte) => p.type === "text" && p.metadata?.[ResumenDegradado.EJECUTADO] === true

/** Todo lo que el pedido decía, con el contenido de los archivos de texto que adjuntó. */
export function original(m: SessionV1.WithParts) {
  return m.parts
    .flatMap((p) => {
      if (esRetomado(p) || esEjecutado(p)) return []
      if (p.type === "text") return p.ignored || !p.text.trim() ? [] : [p.text]
      if (p.type === "subtask") return [p.prompt]
      if (p.type === "file") return [`[Adjunto: ${p.filename ?? p.mime}]`]
      return []
    })
    .join("\n\n")
}

/** No dice dónde encontrar el pedido: un modelo que puede leer archivos iría a buscarlo y lo haría. */
const nota = (adjuntos: boolean) =>
  "[Nota del motor: aquí la persona envió un pedido y después lo detuvo. Está anulado: no lo hagas, no lo termines, no lo busques y no lo cuentes como pendiente. " +
  "Lo que se alcanzó a hacer antes de detenerlo sigue hecho y no hay que repetirlo. " +
  (adjuntos ? "Traía archivos adjuntos que no se vuelven a enviar. " : "") +
  "Ni su texto ni la respuesta que quedó a medias están aquí, aunque la persona sí los ve. Si un mensaje posterior se apoya en ellos y no se entiende sin leerlos, pídele que los repita o que te pida retomarlo.]"

const NOTA_AVISO =
  "[Nota del motor: aquí el trabajo siguió sin un mensaje nuevo de la persona, y la persona lo detuvo. No sigas con él.]"

/**
 * Avisos del motor que informan del estado (archivos, instrucciones, modo) y se guardan dentro del mensaje que estuviera en curso. No son parte
 * del pedido y no se repiten: sin ellos el modelo trabajaría con reglas viejas.
 */
export const ESTADO = "lazunoxEstado"
const ESTADOS = [ESTADO, "lazunox_instrucciones_diff", "lazunox_avisos_cambios", VistazoCarpeta.MARCA]
const deEstado = (p: Parte) =>
  p.type === "text" && !!p.synthetic && ESTADOS.some((clave) => p.metadata?.[clave] !== undefined)

/** Metadato de los mensajes con los que el motor ordena trabajar por su cuenta: una tarea programada, un plan aprobado, un cambio de agente. */
export const SIGUE = "lazunoxSigue"

/** Metadato del texto que no escribió la persona (lo que un agente encarga a un ayudante, la plantilla de un comando): nunca retoma lo que ella detuvo. */
export const DE_AGENTE = "lazunoxDeAgente"

const ENCARGO = "[Encargo de un pedido que la persona detuvo]"
const LISTA = "[Lista de tareas de un pedido que la persona detuvo. Está anulada.]"
const COPIA = "[Texto de un pedido que la persona detuvo. Está anulado.]"

/** Párrafo que `SessionReminders` y `completeWrittenTask` pegan al resultado de otra herramienta, con el texto de las tareas. */
const PLAN_PEGADO = /\n\nPlan: (?:si|marqué) «[^\n]*$/

/** Las llamadas que solo repiten la orden: su lista de tareas, lo que se le encargó a un ayudante y la lectura del propio pedido. Lo demás son hechos. */
export function sinOrden(p: Parte): Parte {
  if (p.type !== "tool") return p
  if (p.state.status === "completed") {
    if (PedidoPendiente.nombraCopia(JSON.stringify(p.state.input)))
      return { ...p, state: { ...p.state, input: {}, output: COPIA } }
    // Una búsqueda en la carpeta de salidas también la encuentra.
    if (PedidoPendiente.nombraCopia(p.state.output)) return { ...p, state: { ...p.state, output: COPIA } }
  }
  if (p.tool === "todowrite") {
    const state = { ...p.state, input: { todos: [] } }
    return { ...p, state: state.status === "completed" ? { ...state, output: LISTA } : state }
  }
  const estado =
    p.state.status === "completed" ? { ...p.state, output: p.state.output.replace(PLAN_PEGADO, "") } : p.state
  return {
    ...p,
    state:
      p.tool === "task" ? { ...estado, input: { ...estado.input, description: ENCARGO, prompt: ENCARGO } } : estado,
  }
}

const CORTADA = "[Comando que se cortó al detener. Pudo quedar a medias.]"

/**
 * Lo que llegó a pasar en esa respuesta. Una llamada que se cortó pudo hacer algo, así que queda, con lo que alcanzó a imprimir pero sin el
 * comando ni el contenido: leerlos es leer lo que faltaba por hacer.
 */
export function hechos(p: Parte): Parte[] {
  if (p.type === "reasoning" || (p.type === "text" && !p.metadata?.[MARCA])) return []
  if (p.type !== "tool") return [p]
  if (p.state.status === "pending") return []
  if (p.state.status === "completed" && !p.state.metadata?.cortada) return [sinOrden(p)]
  if (p.tool === "bash") return [{ ...p, state: { ...p.state, input: { command: CORTADA } } }]
  const donde = Object.entries(p.state.input).filter(([clave]) => /path$/i.test(clave))
  return [sinOrden({ ...p, state: { ...p.state, input: Object.fromEntries(donde) } })]
}

const NOTA_RESUMEN =
  "[Nota del motor: el resumen de esta parte se hizo a mitad de un pedido que la persona detuvo después. Ese pedido está anulado. Lo que sigue se armó con lo guardado: lo anterior a ese pedido y lo que se alcanzó a ejecutar.]"

/** Metadatos de las citas literales de un resumen: textos y, en paralelo, el pedido del que sale cada uno. */
export const CITAS = "lazunoxPedidos"
export const ORIGEN_CITAS = "lazunoxPedidosDe"

export type Redactar = (citas: { citas: string[]; huecos: number[]; dudosas: boolean[] }) => string

function sinCitas(p: SessionV1.TextPart, pedidos: readonly string[], redactar: Redactar): SessionV1.TextPart[] {
  const de = lista(p, ORIGEN_CITAS)
  const citas = lista(p, CITAS)
  // Un resumen anterior a esta versión no dice de quién es cada cita. La última es siempre la del pedido que estaba en curso.
  const quedan = citas.flatMap((_, i) =>
    (de.length ? pedidos.includes(String(de[i])) : i === citas.length - 1) ? [] : [i],
  )
  if (quedan.length === citas.length) return [p]
  if (!quedan.length) return []
  const nuevas = {
    citas: quedan.map((i) => String(citas[i])),
    huecos: quedan.map((i) => Number(lista(p, "lazunoxHuecos")[i]) || 0),
    dudosas: quedan.map((i) => lista(p, "lazunoxDudosas")[i] === true),
  }
  return [
    {
      ...p,
      text: redactar(nuevas),
      metadata: {
        ...p.metadata,
        [CITAS]: nuevas.citas,
        [ORIGEN_CITAS]: quedan.map((i) => de[i] ?? ""),
        lazunoxHuecos: nuevas.huecos,
        lazunoxDudosas: nuevas.dudosas,
      },
    },
  ]
}

/** El bloque que acompaña a un resumen, sin el pedido en curso ni la lista de tareas de entonces. */
const sinPendientes = (texto: string) =>
  texto.replace(/^## (?:Pedido en curso|Lista de tareas)\n[\s\S]*?(?=^## |^<\/contexto-vigente>)/gm, "")

/** Marca del mensaje que pide un resumen: los pedidos que estaban detenidos al hacerlo, y que por eso no cuenta. */
const SIN_PEDIDOS = "lazunox_sin_pedidos"

export const sinPedidos = (ids: readonly string[]) =>
  ({ type: "text", text: "", synthetic: true, ignored: true, metadata: { [SIN_PEDIDOS]: ids } }) as const

/** ¿Se hizo ese resumen con este pedido ya detenido? Sin la marca, no consta y se toma por uno que lo cuenta. */
export const resumidoSin = (marcador: { parts: readonly Parte[] }, id: string) =>
  marcador.parts.some((p) => p.type === "text" && lista(p, SIN_PEDIDOS).includes(id))

/** Una cita puede mencionar otro pedido o aparecer recortada. Solo cuenta si trae la orden de ese origen. */
export const citas = (m: { parts: readonly Parte[] }) =>
  m.parts.flatMap((p) => {
    if (p.type !== "text") return []
    const origen = lista(p, ORIGEN_CITAS)
    return lista(p, CITAS).map((texto, i) => ({ texto: String(texto), origen: origen[i] }))
  })

function lista(p: SessionV1.TextPart, clave: string): unknown[] {
  const valor: unknown = p.metadata?.[clave]
  return Array.isArray(valor) ? valor : []
}

/** La marca, en una copia de la conversación. Si el mensaje que lo retomó no se copió, allí sigue detenido. */
export function trasladada(p: Parte, id: (id: string) => string | undefined): Parte {
  if (p.type === "text" && p.metadata?.[SIN_PEDIDOS])
    return {
      ...p,
      metadata: { ...p.metadata, [SIN_PEDIDOS]: lista(p, SIN_PEDIDOS).flatMap((x) => id(String(x)) ?? []) },
    }
  const d = datos({ parts: [p] })
  if (p.type !== "text" || !d?.retomado) return p
  return { ...p, metadata: { ...p.metadata, [MARCA]: { ...d, retomado: id(d.retomado) } } }
}

/** El mensaje tal como lo lee el modelo. Lo que no está detenido vuelve intacto, el mismo objeto. */
export function vista(m: SessionV1.WithParts, redactar: Redactar): SessionV1.WithParts {
  const d = vigente(m)
  // Como texto interno, un resumen hecho a mitad no lo contaría entre lo que pidió la persona, y lo que falta se perdería.
  // Si este mensaje también se detuvo y se retomó, el pedido va con el que lo retomó a él.
  if (!d)
    return m.parts.some((p) => esRetomado(p) || esEjecutado(p))
      ? {
          ...m,
          parts: m.parts.flatMap((p) =>
            datos(m)?.retomado && (esRetomado(p) || esEjecutado(p))
              ? []
              : [p.type === "text" && esRetomado(p) ? { ...p, synthetic: false } : p],
          ),
        }
      : m
  const propia = parte(m)!
  // El límite «solo gratis» y las demás marcas invisibles del mensaje siguen valiendo.
  const invisibles = m.parts.filter((p) => (p.type === "text" && p.ignored) || deEstado(p))
  if (d.tipo === "respuesta") return { ...m, parts: m.parts.flatMap(hechos) }
  if (d.tipo === "aviso" || d.tipo === "pedido") {
    // El escritorio marca el primer texto visible. Al quitar la orden, conserva solo su límite de gasto.
    const gratis = m.parts.some((p) => p.type === "text" && !p.ignored && p.metadata?.lazunox_free_only === true)
    return {
      ...m,
      parts: [
        {
          ...propia,
          ...(gratis ? { metadata: { ...propia.metadata, lazunox_free_only: true } } : {}),
          ignored: false,
          text: d.tipo === "aviso" ? NOTA_AVISO : nota(m.parts.some((p) => p.type === "file")),
        },
        ...invisibles.filter((p) => p !== propia),
      ],
    }
  }
  if (m.info.role === "user")
    return {
      ...m,
      parts: m.parts.map((p) => (p.type === "text" && !p.ignored ? { ...p, text: sinPendientes(p.text) } : p)),
    }
  return {
    ...m,
    parts: m.parts.flatMap((p): Parte[] => {
      if (p === propia) return [{ ...p, ignored: false, text: [NOTA_RESUMEN, d.texto].filter(Boolean).join("\n\n") }]
      if (p.type === "reasoning") return []
      if (p.type !== "text" || p.ignored) return [p]
      if (p.metadata?.[CITAS]) return sinCitas(p, d.pedidos ?? [], redactar)
      // Cuenta el pedido detenido con las palabras del modelo: ningún título ni frase permite separarlo con seguridad.
      return []
    }),
  }
}

/**
 * ¿Es este envío, entero, una orden escrita por la persona de seguir con lo que detuvo? Se miran las partes tal como llegaron: un archivo o un
 * elemento de una página que la acompañe es contenido nuevo, aunque luego no se pueda leer o la app lo mande como texto interno.
 */
export function retoma(
  partes: readonly {
    type: string
    text?: string
    synthetic?: boolean
    ignored?: boolean
    metadata?: Record<string, unknown>
  }[],
) {
  const visibles = partes.filter((p) => !(p.type === "text" && p.ignored))
  const unica = visibles.length === 1 ? visibles[0]! : undefined
  return (
    unica?.type === "text" &&
    !unica.synthetic &&
    !unica.metadata?.[DE_AGENTE] &&
    PideRetomar.pideRetomar(unica.text ?? "")
  )
}

export const pideRetomar = PideRetomar.pideRetomar
export const senalaLoDetenido = PideRetomar.senalaLoDetenido

export * as Detenido from "./detenido"
