// Lazunox: el listado de la carpeta no cambia el texto de sistema a mitad de conversación.
//
// Antes: cada turno releía la carpeta y ponía el listado en el sistema. Si el turno anterior había creado un archivo, el sistema cambiaba y
// el proveedor volvía a procesar toda la conversación: en las cuatro continuaciones medidas en Overdrive, 0 de unos 16.000 tokens en caché.
// Ahora el sistema conserva el primer listado y cada cambio se avisa una vez, en el pedido en curso, con el listado completo que lo sustituye.
//
// El estado vive en el historial, como partes del mensaje de la persona. Así sobrevive a un reinicio o a una bifurcación; si se rebobina
// el aviso, se repite. La compactación puede retirar el primer listado y dejar a la vista un aviso posterior: entonces ese aviso pasa a ser el
// listado del sistema. Si se tomara la carpeta actual, el aviso viejo, que va después, la dejaría sin efecto.
import type { SessionV1 } from "@opencode-ai/core/v1/session"

export const MARCA = "lazunox_carpeta"
type Marca = { tipo: "base" | "cambio"; lista: string }

const marcaDe = (part: SessionV1.Part): Marca | undefined => {
  if (part.type !== "text" || !part.synthetic) return
  const m = part.metadata?.[MARCA] as Partial<Marca> | undefined
  if ((m?.tipo === "base" || m?.tipo === "cambio") && typeof m.lista === "string") return m as Marca
}

type Parte = Pick<SessionV1.TextPart, "type" | "text" | "synthetic" | "ignored" | "metadata">

/** Un aviso de la app dentro de un mensaje no lo convierte en un pedido de la persona. */
export const es = (part: { type: string; metadata?: Record<string, unknown> }) =>
  part.type === "text" && part.metadata?.[MARCA] !== undefined

/** La base va oculta: el modelo ya la recibe en el sistema. */
const base = (lista: string): Parte => ({
  type: "text",
  text: "",
  synthetic: true,
  ignored: true,
  metadata: { [MARCA]: { tipo: "base", lista } satisfies Marca },
})

const cambio = (lista: string): Parte => ({
  type: "text",
  text: [
    "<directory-snapshot>",
    "Automatic notice, not written by the user: the working directory changed. This snapshot replaces any earlier one. Verify later changes with tools before relying on it.",
    lista,
    "</directory-snapshot>",
  ].join("\n"),
  synthetic: true,
  metadata: { [MARCA]: { tipo: "cambio", lista } satisfies Marca },
})

/**
 * `lista`: la carpeta al empezar. `pedido`: el mensaje de la persona en curso. Devuelve el listado que lleva el sistema y, si hace falta, la
 * parte que hay que guardar en ese mensaje.
 *
 * Con la respuesta ya empezada, un cambio espera al siguiente pedido: añadirlo antes de lo ya enviado también rompería la caché.
 */
export function paso(
  msgs: readonly SessionV1.WithParts[],
  lista: string,
  pedido: string,
): { sistema: string; parte?: Parte } {
  const marcas = msgs.flatMap((m) => (m.info.role === "user" ? m.parts.flatMap((p) => marcaDe(p) ?? []) : []))
  if (!marcas.length) return { sistema: lista, parte: base(lista) }
  const sistema = marcas[0]!.lista
  const conocida = marcas.at(-1)!.lista
  const empezado = msgs.some((m) => m.info.role === "assistant" && m.info.parentID === pedido && m.parts.length > 0)
  return conocida === lista || empezado ? { sistema } : { sistema, parte: cambio(lista) }
}

export * as VistazoCarpeta from "./vistazo-carpeta"
