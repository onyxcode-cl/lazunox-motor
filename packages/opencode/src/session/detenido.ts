import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { VistazoCarpeta } from "./vistazo-carpeta"

/**
 * Un pedido que la persona detuvo sigue en el historial que ella ve, pero deja de ser una orden. Al anotar la parada, cada mensaje de ese turno
 * recibe una marca guardada, y todo lo que lee el modelo (turno, resumen, título, revisión de permisos) pasa por `vista`, que cambia el
 * texto del pedido por un aviso. Así no depende de que el modelo haga caso de una nota ni de lo que recuerde el motor tras reiniciar.
 * Lo ya hecho se conserva: las respuestas, las herramientas ejecutadas y sus resultados.
 */
export const MARCA = "lazunox_detenido"

export interface Datos {
  /**
   * `pedido`: lo escribió la persona. `aviso`: lo puso el motor para seguir trabajando. `resumen`: se hizo a mitad de ese turno.
   * `respuesta`: el modelo dejó en ella la lista de tareas o el encargo a un ayudante, que repiten la orden.
   */
  readonly tipo: "pedido" | "aviso" | "resumen" | "respuesta"
  /** Mensaje con el que la persona pidió continuarlo: vuelve a valer tal como lo escribió, mientras ese mensaje exista. */
  readonly retomado?: string
  /** Copia de lo escrito, por si un mensaje posterior se apoya en ello. Solo si el agente puede leerla. */
  readonly ruta?: string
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

/** Todo lo que el pedido decía, con el contenido de los archivos de texto que adjuntó. */
export function original(m: SessionV1.WithParts) {
  return m.parts
    .flatMap((p) => {
      if (p.type === "text") return p.ignored || !p.text.trim() ? [] : [p.text]
      if (p.type === "subtask") return [p.prompt]
      if (p.type === "file") return [`[Adjunto: ${p.filename ?? p.mime}]`]
      return []
    })
    .join("\n\n")
}

function nota(d: Datos, adjuntos: boolean) {
  return (
    "[Nota del motor: aquí la persona envió un pedido y después lo detuvo. Está anulado: no lo hagas, no lo termines y no lo cuentes como pendiente. " +
    "Lo que se alcanzó a hacer antes de detenerlo sigue hecho y no hay que repetirlo. " +
    (adjuntos ? "Traía archivos adjuntos que no se vuelven a enviar. " : "") +
    (d.ruta
      ? `Si un mensaje posterior de la persona se apoya en él o pide retomarlo, su texto está en \`${d.ruta}\`: léelo solo en ese caso.]`
      : "Si un mensaje posterior de la persona se apoya en él y no se entiende sin leerlo, pídele que lo repita.]")
  )
}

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

/** Metadato del texto que un agente encarga a un ayudante: no lo escribió la persona, así que nunca retoma lo que ella detuvo. */
export const DE_AGENTE = "lazunoxDeAgente"

const ENCARGO = "[Encargo de un pedido que la persona detuvo]"
const LISTA = "[Lista de tareas de un pedido que la persona detuvo. Está anulada.]"

/** Párrafo que `SessionReminders` y `completeWrittenTask` pegan al resultado de otra herramienta, con el texto de las tareas. */
const PLAN_PEGADO = /\n\nPlan: (?:si|marqué) «[^\n]*$/

/** Las llamadas que solo repiten la orden: su lista de tareas y lo que se le encargó a un ayudante. Lo demás son hechos y se queda. */
export function sinOrden(p: Parte): Parte {
  if (p.type !== "tool") return p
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
export const repiteOrden = (p: Parte) =>
  p.type === "tool" &&
  (p.tool === "todowrite" || p.tool === "task" || (p.state.status === "completed" && PLAN_PEGADO.test(p.state.output)))

const NOTA_RESUMEN =
  "[Nota del motor: el resumen de esta parte se hizo a mitad de un pedido que la persona detuvo después. Ese pedido está anulado. Lo que sigue se armó con lo guardado: lo anterior a ese pedido y lo que se alcanzó a ejecutar.]"

/** Metadatos de las citas literales de un resumen: textos y, en paralelo, el pedido del que sale cada uno. */
export const CITAS = "lazunoxPedidos"
export const ORIGEN_CITAS = "lazunoxPedidosDe"

export type Redactar = (citas: { citas: string[]; huecos: number[]; dudosas: boolean[] }) => string

function sinCitas(p: SessionV1.TextPart, pedidos: readonly string[], redactar: Redactar): SessionV1.TextPart[] {
  const lista = (clave: string): unknown[] => {
    const valor: unknown = p.metadata?.[clave]
    return Array.isArray(valor) ? valor : []
  }
  const de = lista(ORIGEN_CITAS)
  const citas = lista(CITAS)
  // Un resumen anterior a esta versión no dice de quién es cada cita. La última es siempre la del pedido que estaba en curso.
  const quedan = citas.flatMap((_, i) =>
    (de.length ? pedidos.includes(String(de[i])) : i === citas.length - 1) ? [] : [i],
  )
  if (quedan.length === citas.length) return [p]
  if (!quedan.length) return []
  const nuevas = {
    citas: quedan.map((i) => String(citas[i])),
    huecos: quedan.map((i) => Number(lista("lazunoxHuecos")[i]) || 0),
    dudosas: quedan.map((i) => lista("lazunoxDudosas")[i] === true),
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

/** La marca, en una copia de la conversación. Si el mensaje que lo retomó no se copió, allí sigue detenido. */
export function trasladada(p: Parte, id: (id: string) => string | undefined): Parte {
  const d = datos({ parts: [p] })
  if (p.type !== "text" || !d?.retomado) return p
  return { ...p, metadata: { ...p.metadata, [MARCA]: { ...d, retomado: id(d.retomado) } } }
}

/** El mensaje tal como lo lee el modelo. Lo que no está detenido vuelve intacto, el mismo objeto. */
export function vista(m: SessionV1.WithParts, redactar: Redactar): SessionV1.WithParts {
  const d = vigente(m)
  if (!d) return m
  const propia = parte(m)!
  // El límite «solo gratis» y las demás marcas invisibles del mensaje siguen valiendo.
  const invisibles = m.parts.filter((p) => (p.type === "text" && p.ignored) || deEstado(p))
  if (d.tipo === "respuesta") return { ...m, parts: m.parts.map(sinOrden) }
  if (d.tipo === "aviso" || d.tipo === "pedido")
    return {
      ...m,
      parts: [
        {
          ...propia,
          ignored: false,
          text:
            d.tipo === "aviso"
              ? NOTA_AVISO
              : nota(
                  d,
                  m.parts.some((p) => p.type === "file"),
                ),
        },
        ...invisibles.filter((p) => p !== propia),
      ],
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

const llano = (texto: string) =>
  texto
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? []

const SEGUIR =
  /^(?:(?:continua|sigue|retoma|reanuda|prosigue)(?:lo|la)?|continuar|seguir|retomar(?:lo|la)?|reanudar(?:lo|la)?|continue)$/
/** Palabras que no piden nada por sí mismas: cortesía, artículos y las que señalan a lo detenido. */
const SIN_CONTENIDO = new Set(
  (
    "ok okey okay vale si ya dale bueno bien oye pues pos po perdon por favor porfa gracias nomas yes please thanks " +
    "con en de desde donde el la lo eso ello esto que the with it that where from " +
    "pedido tarea encargo trabajo mensaje proceso task request work anterior previous " +
    "detuve pare cancele corte interrumpi quedaste ibas estabas haciendo dejaste quedamos te you left off"
  ).split(" "),
)

/**
 * ¿Es una orden de seguir con lo que se detuvo, y nada más? Hace falta el verbo en imperativo y que ninguna otra palabra añada contenido. Una
 * pregunta, una negación o un pedido nuevo que empiece por «continúa…» no lo son: el modelo los lee con el aviso y decide.
 */
export function pideRetomar(texto: string) {
  if (texto.length > 120 || /[?¿]/.test(texto)) return false
  const palabras = llano(texto)
  return (
    palabras.filter((p) => SEGUIR.test(p)).length === 1 && palabras.every((p) => SEGUIR.test(p) || SIN_CONTENIDO.has(p))
  )
}

export * as Detenido from "./detenido"
