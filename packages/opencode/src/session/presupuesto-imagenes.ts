import type { SessionV1 } from "@opencode-ai/core/v1/session"
import type { Provider } from "@/provider/provider"

const MIB = 1024 * 1024
const SDK_NATIVOS = new Set([
  "@ai-sdk/anthropic",
  "@ai-sdk/openai",
  "@ai-sdk/google",
  "@ai-sdk/google-vertex/anthropic",
])

export function limiteImagenes(model: Provider.Model) {
  // Límites de Lazunox, con margen para texto y herramientas. Los compatibles pueden tener proxies intermedios.
  const nativo = SDK_NATIVOS.has(model.api?.npm)
  const modelo = model.limit?.input || model.limit?.context || 0
  const tope = nativo ? 12 : 8
  return {
    cantidad: modelo > 0 ? Math.min(tope, Math.max(2, Math.floor(modelo / 4096))) : tope,
    inline: (nativo ? 8 : 4) * MIB,
    // Converse admite hasta 3,75 MB por imagen, equivalentes a 5 MB en base64.
    // https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_Message.html
    porImagen: model.api?.npm === "@ai-sdk/amazon-bedrock" ? 5_000_000 : Infinity,
  }
}

export type ImagenesOmitidas = Map<SessionV1.ToolPart, Set<number>>

function longitudInline(url: string) {
  if (!url.startsWith("data:")) return 0
  const coma = url.indexOf(",")
  return coma < 0 ? 0 : url.length - coma - 1
}

export function imagenesOmitidas(
  mensajes: readonly SessionV1.WithParts[],
  limite: ReturnType<typeof limiteImagenes>,
  puedeReproducir: (msg: SessionV1.WithParts) => boolean,
  adjuntoVisible: (file: SessionV1.FilePart) => boolean,
): ImagenesOmitidas {
  const antiguas: { part: SessionV1.ToolPart; indice: number; inline: number }[] = []
  const omitidas: ImagenesOmitidas = new Map()
  let cantidad = 0
  let inline = 0
  let ultimaPantalla: (typeof antiguas)[number] | undefined

  const omitir = (part: SessionV1.ToolPart, indice: number) => {
    const indices = omitidas.get(part) ?? new Set()
    indices.add(indice)
    omitidas.set(part, indices)
  }

  for (const msg of mensajes) {
    if (msg.info.role === "assistant" && !puedeReproducir(msg)) continue
    for (const part of msg.parts) {
      if (msg.info.role === "user") {
        if (part.type === "file" && part.mime.startsWith("image/")) {
          cantidad++
          inline += longitudInline(part.url)
        }
        continue
      }
      if (part.type !== "tool" || part.state.status !== "completed" || part.state.time.compacted) continue
      const herramienta = part.tool === "mcp_call" ? part.state.input.tool : part.tool
      part.state.attachments?.forEach((file, indice) => {
        if (!file.mime.startsWith("image/") || !adjuntoVisible(file)) return
        const longitud = longitudInline(file.url)
        if (longitud > limite.porImagen) {
          omitir(part, indice)
          return
        }
        const imagen = { part, indice, inline: longitud }
        antiguas.push(imagen)
        cantidad++
        inline += longitud
        if (typeof herramienta === "string" && herramienta.startsWith("computer_")) ultimaPantalla = imagen
      })
    }
  }

  // Si el material protegido supera el límite, solo se retiran los resultados de herramientas más antiguos.
  for (const imagen of antiguas) {
    if (cantidad <= limite.cantidad && inline <= limite.inline) break
    if (imagen === antiguas.at(-1) || imagen === ultimaPantalla) continue
    omitir(imagen.part, imagen.indice)
    cantidad--
    inline -= imagen.inline
  }
  return omitidas
}
