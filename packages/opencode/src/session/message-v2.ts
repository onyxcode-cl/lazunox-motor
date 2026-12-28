import { SessionID, MessageID } from "./schema"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { ProviderV2 } from "@opencode-ai/core/provider"
import {
  APIError,
  AbortedError,
  Assistant,
  AuthError,
  CompactionPart,
  ContextOverflowError,
  Info,
  OutputLengthError,
  Part,
  SubtaskPart,
  User,
  WithParts,
} from "@opencode-ai/core/v1/session"

import { NamedError } from "@opencode-ai/core/util/error"
import { APICallError, convertToModelMessages, LoadAPIKeyError, type ModelMessage, type UIMessage } from "ai"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { NotFoundError } from "@/storage/storage"
import { and } from "drizzle-orm"
import { asc } from "drizzle-orm"
import { desc } from "drizzle-orm"
import { eq } from "drizzle-orm"
import { inArray } from "drizzle-orm"
import { or } from "drizzle-orm"
import { sql } from "drizzle-orm"
import { MessageTable, PartTable, SessionTable } from "@opencode-ai/core/session/sql"
import { ProviderError } from "@/provider/error"
import { generaCuadros, REVISION_SIN_VISION } from "@/mcp/video"
import { recorteActivo } from "@/tool/ahorro-tokens"
import { iife } from "@/util/iife"
import { errorMessage } from "@/util/error"
import { isMedia } from "@/util/media"
import { finalUtf8, MARCA_RECORTE, principioUtf8 } from "@/util/recorte-utf8"
import type { SystemError } from "bun"
import type { Provider } from "@/provider/provider"
import { Effect, Schema } from "effect"
import { ComprobacionCambio } from "./comprobacion-cambio"
import { Detenido } from "./detenido"
import { Vuelta } from "./vuelta"
import { ResumenDegradado } from "./resumen-degradado"
import { RecorteResumen } from "./recorte-resumen"
import { PedidoPendiente } from "./pedido-pendiente"
import { inventaActividad } from "./resumen-robusto"
import { imagenesOmitidas, limiteImagenes, type ImagenesOmitidas } from "./presupuesto-imagenes"

/** Error shape thrown by Bun's fetch() when gzip/br decompression fails mid-stream */
interface FetchDecompressionError extends Error {
  code: "ZlibError"
  errno: number
  path: string
}

export const SYNTHETIC_ATTACHMENT_PROMPT = "Attached media from tool result:"
export { isMedia }

const avisoOmitido = (chars: number) => `\n[Tool output truncated for compaction: omitted ${chars} chars]`

/** Solo se comparte el prefijo literal de la salida ya saneada. No resolver rutas ni consultar el disco al reenviar. */
function vistaGlob(state: SessionV1.ToolStateCompleted) {
  const original = state.output
  const count = state.metadata?.count
  if (
    !Number.isInteger(count) ||
    count < 10 ||
    count > 100 ||
    state.metadata.truncated !== (count === 100) ||
    state.metadata.outputPath !== undefined ||
    state.metadata.interrupted ||
    state.attachments?.length ||
    !recorteActivo("herramientas")
  )
    return original

  const aviso =
    count === 100
      ? "\n\n(Results are truncated: showing first 100 results. Consider using a more specific path or pattern.)"
      : ""
  if (!original.endsWith(aviso)) return original
  const rutas = original.slice(0, original.length - aviso.length).split("\n", count + 1)
  if (rutas.length !== count) return original

  // Una sesión puede haberse creado en otro sistema. Admitir solo las rutas absolutas sin ambigüedad.
  const primera = rutas[0]!
  const sep = primera.startsWith("/") ? "/" : /^[A-Za-z]:\\/.test(primera) ? "\\" : undefined
  if (!sep) return original
  const comunes = primera.split(sep).slice(0, -1)
  for (const ruta of rutas) {
    if (/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}<>]/u.test(ruta) || ruta.includes(sep === "/" ? "\\" : "/"))
      return original
    const partes = ruta.split(sep)
    if (partes.slice(1).some((p) => !p || p === "." || p === ".." || p.trim() !== p || p.includes(":"))) return original
    let i = 0
    while (i < partes.length - 1 && i < comunes.length && partes[i] === comunes[i]) i++
    if (i < 2) return original
    comunes.length = i
  }

  const base = comunes.join(sep) + sep
  const vista = `Paths relative to ${base}\n${rutas.map((ruta) => ruta.slice(base.length)).join("\n")}${aviso}`
  return original.length - vista.length >= 256 && vista.length <= original.length * 0.8 ? vista : original
}

/** Con `maxBytes`, el aviso cuenta dentro de ese tope. */
function truncateToolOutput(text: string, maxChars?: number, maxBytes?: number) {
  if (!maxChars || text.length <= maxChars) return text
  // Puntos de código, para no partir un emoji. Adaptado de OpenCode v2.6.7, packages/core/src/session/recent-text.ts (MIT).
  let end = 0
  let kept = 0
  for (const char of text) {
    if (kept === maxChars) break
    end += char.length
    kept++
  }
  if (end === text.length) return text
  const inicio = text.slice(0, end)
  // El hueco se mide con el mayor número posible: recortar más puede añadirle cifras.
  const cabe = maxBytes === undefined ? inicio : principioUtf8(inicio, maxBytes - avisoOmitido(text.length).length)
  return cabe + avisoOmitido(text.length - cabe.length)
}

const SALIDA_ANTIGUA = "[Old tool result content cleared]"
/** Los topes en bytes de `Truncate`. Importarlo desde aquí cierra un ciclo de módulos y el motor no arranca. */
export const topeSalida = (tool: string) => (tool === "bash" ? 30_000 : 50 * 1024)
const CORTE_PARCIAL = "[Partial tool output truncated]"

/**
 * Lo que imprimió una herramienta interrumpida, que no pasó por el recorte de `Truncate`: lleva aquí los mismos topes que una terminada.
 * Bash guarda ya el final de una salida larga (`MARCA_RECORTE`). Volver a cortar por ese lado perdería lo último que imprimió, donde
 * suele estar el error: se quita del principio y un solo aviso sustituye a la marca.
 */
export function salidaParcial(part: SessionV1.ToolPart, antigua: boolean, maxChars?: number) {
  if (part.state.status !== "running" && part.state.status !== "error") return
  const output = part.state.metadata?.output
  if (typeof output !== "string") return
  if (antigua && output) return SALIDA_ANTIGUA
  const tope = topeSalida(part.tool)
  const entera = principioUtf8(output, tope)
  const hueco = tope - CORTE_PARCIAL.length - 1
  if (output.startsWith(MARCA_RECORTE)) {
    const final = output.slice(MARCA_RECORTE.length)
    const puntos = maxChars ? Array.from(final) : []
    const sobran = !!maxChars && puntos.length > maxChars
    if (!sobran && entera.length === output.length) return entera
    return `${CORTE_PARCIAL}\n${finalUtf8(sobran ? puntos.slice(-maxChars).join("") : final, hueco)}`
  }
  const porCaracteres = truncateToolOutput(output, maxChars, tope)
  if (porCaracteres !== output) return porCaracteres
  if (entera.length === output.length) return entera
  return `${principioUtf8(output, hueco)}\n${CORTE_PARCIAL}`
}

/** Partes anteriores a la última salida que la poda ya retiró: su salida también es antigua. */
export function anterioresALaPoda(input: WithParts[]) {
  const partes = input.flatMap((msg) => msg.parts)
  return new Set(
    partes.slice(
      0,
      Math.max(
        0,
        partes.findLastIndex(
          (part) => part.type === "tool" && part.state.status === "completed" && !!part.state.time.compacted,
        ),
      ),
    ),
  )
}

/**
 * Una llamada guardada en marcha solo queda así si el motor se cerró de golpe. El comando pudo terminar igualmente después: sin decirlo, el
 * modelo lo da por no hecho y lo repite. Una llamada pendiente no llegó a ejecutarse.
 */
export function avisoInterrumpida(state: SessionV1.ToolPart["state"], output?: string) {
  const aviso = "[Tool execution was interrupted]"
  if (state.status !== "running") return aviso
  return [
    aviso,
    "The engine stopped while this tool was running, so its final result is unknown. Its effects may be missing, partial, complete or still in progress. Check the current state before running it again.",
    ...(output?.trim() ? ["Output received before the interruption:\n" + output] : []),
  ].join("\n")
}

function tieneCuadros(part: Part) {
  if (part.type !== "tool" || part.state.status !== "completed" || part.state.time.compacted) return false
  const tool = part.tool === "mcp_call" ? part.state.input.tool : part.tool
  return generaCuadros(tool) && part.state.attachments?.some((file) => file.mime.startsWith("image/"))
}

export const Event = {
  Updated: SessionV1.Event.MessageUpdated,
  Removed: SessionV1.Event.MessageRemoved,
  PartUpdated: SessionV1.Event.PartUpdated,
  PartDelta: SessionV1.Event.PartDelta,
  PartRemoved: SessionV1.Event.PartRemoved,
}

const Cursor = Schema.Struct({
  id: MessageID,
  time: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
})
type Cursor = typeof Cursor.Type

const decodeCursor = Schema.decodeUnknownSync(Cursor)

export const cursor = {
  encode(input: Cursor) {
    return Buffer.from(JSON.stringify(input)).toString("base64url")
  },
  decode(input: string) {
    return decodeCursor(JSON.parse(Buffer.from(input, "base64url").toString("utf8")))
  },
}

const info = (row: typeof MessageTable.$inferSelect) =>
  ({
    ...row.data,
    id: row.id,
    sessionID: row.session_id,
  }) as Info

const part = (row: typeof PartTable.$inferSelect) =>
  ({
    ...row.data,
    id: row.id,
    sessionID: row.session_id,
    messageID: row.message_id,
  }) as Part

// La comparación por pares permite continuar desde el cursor en el índice de sesión, fecha e id.
// Dos ramas con OR vuelven a recorrer el prefijo de la sesión en cada página.
const older = (row: Cursor) => sql`(${MessageTable.time_created}, ${MessageTable.id}) < (${row.time}, ${row.id})`

const newer = (row: Cursor) => sql`(${MessageTable.time_created}, ${MessageTable.id}) > (${row.time}, ${row.id})`

function hydrate(
  db: Database.Interface["db"],
  rows: (typeof MessageTable.$inferSelect)[],
  partType?: Part["type"] | Part["type"][],
) {
  const ids = rows.map((row) => row.id)
  const partByMessage = new Map<string, Part[]>()
  const tipos = partType && (Array.isArray(partType) ? partType : [partType])
  return Effect.gen(function* () {
    if (ids.length > 0) {
      // La página y su cursor dependen de los mensajes. Solo se filtran las partes que SQLite devuelve a JS.
      const messages = inArray(PartTable.message_id, ids)
      const type = sql`json_extract(${PartTable.data}, '$.type')`
      const partRows = yield* db
        .select()
        .from(PartTable)
        .where(tipos ? and(messages, inArray(type, tipos)) : messages)
        .orderBy(PartTable.message_id, PartTable.id)
        .all()
        .pipe(Effect.orDie)
      for (const row of partRows) {
        const next = part(row)
        const list = partByMessage.get(row.message_id)
        if (list) list.push(next)
        else partByMessage.set(row.message_id, [next])
      }
      if (!tipos) for (const [id, list] of partByMessage) partByMessage.set(id, Vuelta.originales(list))
      // Lo detenido se guarda con otros tipos: para esos mensajes hay que leerlo todo antes de elegir.
      else if (tipos.some((t) => Vuelta.CAMBIAN.has(t))) {
        const detenidos = yield* db
          .select({ id: PartTable.message_id })
          .from(PartTable)
          .where(and(messages, sql`instr(${PartTable.data}, ${`"${Vuelta.ORIGINALES}"`}) > 0`))
          .all()
          .pipe(Effect.orDie)
        for (const { id } of detenidos)
          partByMessage.set(
            id,
            (yield* Vuelta.leerOriginales(db, id)).filter((p) => tipos.includes(p.type)),
          )
      }
    }

    return rows.map((row) => ({
      info: info(row),
      parts: partByMessage.get(row.id) ?? [],
    }))
  })
}

function providerMeta(metadata: Record<string, any> | undefined) {
  if (!metadata) return undefined
  const { providerExecuted: _, ...rest } = metadata
  return Object.keys(rest).length > 0 ? rest : undefined
}

/**
 * Lazunox: `providerMetadata` del AI SDK es `Record<proveedor, Record<clave, JSON>>`. Las partes de texto que marca el motor llevan en `metadata`
 * valores simples (`lazunox_presupuesto: "aviso"`, `lazunox_objetivo: "cumplido"`, `lazunox_resumen: "incompleto"`…): pasarlos tal cual hace que la
 * siguiente petición falle con «Invalid prompt: The messages do not match the ModelMessage[] schema». Solo viajan las entradas cuyo valor es un objeto.
 */
export function soloMetadataDeProveedor(metadata: Record<string, any> | undefined) {
  if (!metadata) return undefined
  const limpio = Object.fromEntries(
    Object.entries(metadata).filter(([, v]) => v !== null && typeof v === "object" && !Array.isArray(v)),
  )
  return Object.keys(limpio).length > 0 ? limpio : undefined
}

// OpenAI-compatible APIs need media in a separate user message. Some SDKs accept only certain types in tool results.
function supportsMediaInToolResult(model: Provider.Model, attachment: { mime: string }) {
  if (model.api.npm === "@ai-sdk/anthropic") return true
  if (model.api.npm === "@ai-sdk/openai") return true
  if (model.api.npm === "@ai-sdk/amazon-bedrock/mantle") return true
  if (model.api.npm === "@ai-sdk/amazon-bedrock") {
    if (!attachment.mime.startsWith("image/")) return false
    const id = model.api.id.toLowerCase()
    return id.includes("anthropic.") || id.includes("nova") || id.includes("llama4") || id.includes("llama-4")
  }
  if (model.api.npm === "@ai-sdk/xai") return attachment.mime.startsWith("image/")
  if (model.api.npm === "@ai-sdk/google-vertex/anthropic") return true
  if (model.api.npm === "@ai-sdk/google") {
    const id = model.api.id.toLowerCase()
    return id.includes("gemini-3") && !id.includes("gemini-2")
  }
  return false
}

// xAI rejects any other image format (e.g. GIF) with invalid_image, failing the whole request.
const rejectedByProvider = (model: Provider.Model, attachment: { mime: string }) =>
  model.api.npm === "@ai-sdk/xai" &&
  attachment.mime.startsWith("image/") &&
  !["image/png", "image/jpeg", "image/webp"].includes(attachment.mime)

const assistantVisible = (msg: WithParts) =>
  msg.info.role === "assistant" &&
  (!msg.info.error ||
    (AbortedError.isInstance(msg.info.error) && msg.parts.some((p) => p.type !== "step-start" && p.type !== "reasoning")))

const tieneDatosInline = (attachment: { url: string }) =>
  attachment.url.startsWith("data:") && attachment.url.includes(",")

function planImagenes(input: WithParts[], model: Provider.Model, limite = limiteImagenes(model)) {
  return imagenesOmitidas(
    input,
    limite,
    assistantVisible,
    (file) => !rejectedByProvider(model, file) && (!supportsMediaInToolResult(model, file) || tieneDatosInline(file)),
  )
}

export const toModelMessagesEffect = Effect.fnUntraced(function* (
  input: WithParts[],
  model: Provider.Model,
  options?: { stripMedia?: boolean; toolOutputMaxChars?: number; omitirImagenes?: ImagenesOmitidas },
) {
  const result: UIMessage[] = []
  const toolNames = new Set<string>()
  const omitidas =
    options?.omitirImagenes ??
    (!options?.stripMedia && model.capabilities?.input?.image !== false ? planImagenes(input, model) : undefined)
  const toModelOutput = (options: { toolCallId: string; input: unknown; output: unknown }) => {
    const output = options.output
    if (typeof output === "string") {
      return { type: "text", value: output }
    }

    if (typeof output === "object") {
      const outputObject = output as {
        text: string
        attachments?: Array<{ mime: string; url: string }>
      }
      const attachments = (outputObject.attachments ?? []).filter(tieneDatosInline)

      return {
        type: "content",
        value: [
          ...(outputObject.text ? [{ type: "text", text: outputObject.text }] : []),
          ...attachments.map((attachment) => ({
            type: "media",
            mediaType: attachment.mime,
            data: iife(() => {
              const commaIndex = attachment.url.indexOf(",")
              return commaIndex === -1 ? attachment.url : attachment.url.slice(commaIndex + 1)
            }),
          })),
        ],
      }
    }

    return { type: "json", value: output as never }
  }

  const antiguas = anterioresALaPoda(input)
  // Solo si el mensaje que retoma trae el texto íntegro en este contexto. Una vista recortada
  // sin esa copia debe seguir enviando el original. Los adjuntos conservan su lugar.
  let porID: Map<string, WithParts> | undefined

  for (const msg of input) {
    if (msg.parts.length === 0) continue

    if (msg.info.role === "user") {
      const marca = Detenido.datos(msg)
      const copia =
        marca?.tipo === "pedido" && marca.retomado
          ? (porID ??= new Map(input.map((m) => [m.info.id, m]))).get(marca.retomado)
          : undefined
      const texto = copia ? Detenido.original(msg) : ""
      const trasladado =
        texto.length > 0 &&
        copia?.info.role === "user" &&
        copia.info.sessionID === msg.info.sessionID &&
        copia.parts.some(
          (p) =>
            p.type === "text" &&
            !p.ignored &&
            p.metadata?.[Detenido.RETOMADO] === true &&
            PedidoPendiente.enviado(p).includes(texto),
        )
      const userMessage: UIMessage = {
        id: msg.info.id,
        role: "user",
        parts: trasladado ? [{ type: "text", text: "[El pedido está en el mensaje que lo reanuda más adelante.]" }] : [],
      }
      for (const part of msg.parts) {
        // User message parts should never be empty
        if (!trasladado && part.type === "text" && !part.ignored && PedidoPendiente.enviado(part) !== "")
          userMessage.parts.push({
            type: "text",
            text: PedidoPendiente.enviado(part),
          })
        // text/plain and directory files are converted into text parts, ignore them
        if (part.type === "file" && part.mime !== "text/plain" && part.mime !== "application/x-directory") {
          if (options?.stripMedia && isMedia(part.mime)) {
            userMessage.parts.push({
              type: "text",
              text: `[Attached ${part.mime}: ${part.filename ?? "file"}]`,
            })
          } else {
            userMessage.parts.push({
              type: "file",
              url: part.url,
              mediaType: part.mime,
              filename: part.filename,
            })
          }
        }

        if (part.type === "compaction") {
          userMessage.parts.push({
            type: "text",
            text: "What did we do so far?",
          })
        }
        if (part.type === "subtask") {
          userMessage.parts.push({
            type: "text",
            text: "The following tool was executed by the user",
          })
        }
      }
      if (userMessage.parts.length > 0) result.push(userMessage)
    }

    if (msg.info.role === "assistant") {
      const differentModel = `${model.providerID}/${model.id}` !== `${msg.info.providerID}/${msg.info.modelID}`
      const media: Array<{ mime: string; url: string; filename?: string }> = []

      if (!assistantVisible(msg)) continue
      const assistantMessage: UIMessage = {
        id: msg.info.id,
        role: "assistant",
        parts: [],
      }
      // Anthropic adaptive thinking can persist assistant turns like:
      // step-start, reasoning(signature), text(""), step-start,
      // reasoning(signature). The empty text part is a structural separator,
      // but it does not carry the signature metadata itself. Dropping it shifts
      // signed thinking positions after step-start splitting/provider regrouping;
      // keeping it as "" is filtered by the AI SDK and rejected by Anthropic.
      // It is unclear whether this shape originates in our stream processing,
      // a proxy, or a lower-level library, but preserving a non-empty separator
      // here is the only safe replay point we have.
      // Use a single space so the separator survives replay without changing
      // the neighboring signed reasoning blocks.
      // How a summary was reasoned is not part of the conversation and can be larger than the summary itself. Provider
      // metadata goes with it: it would reference a reasoning item that is no longer sent.
      const isSummary = msg.info.summary === true
      const hasSignedReasoning = msg.parts.some((part) => {
        if (isSummary || part.type !== "reasoning") return false
        return part.metadata?.anthropic?.signature != null
      })
      for (const part of msg.parts) {
        // La marca de «detenido» es una nota interna: ni siquiera como texto vacío forma parte de la respuesta.
        if (part.type === "text" && !Detenido.soloMarca(part)) {
          const text = part.text === "" && hasSignedReasoning ? " " : part.text
          assistantMessage.parts.push({
            type: "text",
            text,
            ...(differentModel || isSummary ? {} : { providerMetadata: soloMetadataDeProveedor(part.metadata) }),
          })
        }
        if (part.type === "step-start")
          assistantMessage.parts.push({
            type: "step-start",
          })
        if (part.type === "tool") {
          toolNames.add(part.tool)
          const tarea =
            part.tool === "task"
              ? ResumenDegradado.contextoAyudante(
                  msg.info.sessionID,
                  ("metadata" in part.state && part.state.metadata) || {},
                  part.state.input,
                )
              : undefined
          const args = tarea?.input ?? modelToolInput(part.tool, part.state.input)
          if (part.state.status === "completed") {
            // Un turno anterior pudo usar un modelo visual. Filtra antes de convertir los cuadros en
            // adjuntos sintéticos del usuario, cuando aún conocemos la herramienta que los generó.
            const sinCuadros = !options?.stripMedia && model.capabilities?.input?.image === false && tieneCuadros(part)
            const text = part.state.time.compacted
              ? SALIDA_ANTIGUA
              : truncateToolOutput(
                  part.tool === "glob" && !part.metadata?.providerExecuted
                    ? vistaGlob(part.state)
                    : (tarea?.resultado(part.state.output, part.state.status) ?? part.state.output),
                  options?.toolOutputMaxChars,
                )
            const recorte = omitidas?.get(part)
            const outputText =
              text +
              (part.state.time.compacted ? "" : ComprobacionCambio.textoNota(part)) +
              (sinCuadros ? "\n\n" + REVISION_SIN_VISION : "") +
              (recorte?.size ? `\n\n[El límite de imágenes de esta petición dejó fuera ${recorte.size} del resultado.]` : "")
            const attachments =
              part.state.time.compacted || options?.stripMedia
                ? []
                : (part.state.attachments ?? []).filter(
                    (a, i) => !recorte?.has(i) && !(sinCuadros && a.mime.startsWith("image/")) && !rejectedByProvider(model, a),
                  )

            // For providers that don't support media in tool results, extract media files
            // (images, PDFs) to be sent as a separate user message
            const mediaAttachments = attachments.filter((a) => isMedia(a.mime))
            const extractedMedia = mediaAttachments.filter((a) => !supportsMediaInToolResult(model, a))
            if (extractedMedia.length > 0) {
              media.push(...extractedMedia)
            }
            const finalAttachments = attachments.filter((a) => !isMedia(a.mime) || supportsMediaInToolResult(model, a))

            const output =
              finalAttachments.length > 0
                ? {
                    text: outputText,
                    attachments: finalAttachments,
                  }
                : outputText

            assistantMessage.parts.push({
              type: ("tool-" + part.tool) as `tool-${string}`,
              state: "output-available",
              toolCallId: part.callID,
              input: args,
              output,
              ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
              ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
            })
          }
          if (part.state.status === "error") {
            // Sin compactar, el modelo recibe este resultado en lugar del registro de acciones.
            // Al detener no se ofrece el ayudante hasta que la persona retome su pedido.
            const ayudante =
              tarea && part.state.metadata?.interrupted === true && Detenido.datos(msg)?.retomado
                ? tarea.referencia
                : ""
            const output =
              part.state.metadata?.interrupted === true
                ? salidaParcial(part, antiguas.has(part), options?.toolOutputMaxChars)
                : undefined
            if (output !== undefined) {
              assistantMessage.parts.push({
                type: ("tool-" + part.tool) as `tool-${string}`,
                state: "output-available",
                toolCallId: part.callID,
                input: args,
                output: output + ayudante,
                ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
                ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
              })
            } else {
              assistantMessage.parts.push({
                type: ("tool-" + part.tool) as `tool-${string}`,
                state: "output-error",
                toolCallId: part.callID,
                input: args,
                errorText: (tarea?.resultado(part.state.error, part.state.status) ?? part.state.error) + ayudante,
                ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
                ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
              })
            }
          }
          // Handle pending/running tool calls to prevent dangling tool_use blocks
          // Anthropic/Claude APIs require every tool_use to have a corresponding tool_result
          if (part.state.status === "pending" || part.state.status === "running")
            assistantMessage.parts.push({
              type: ("tool-" + part.tool) as `tool-${string}`,
              state: "output-error",
              toolCallId: part.callID,
              input: args,
              errorText: avisoInterrumpida(
                part.state,
                salidaParcial(part, antiguas.has(part), options?.toolOutputMaxChars),
              ),
              ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
              ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
            })
        }
        if (part.type === "reasoning") {
          if (isSummary) continue
          if (differentModel) {
            if (part.text.trim().length > 0)
              assistantMessage.parts.push({
                type: "text",
                text: part.text,
              })
            continue
          }
          assistantMessage.parts.push({
            type: "reasoning",
            text: part.text,
            providerMetadata: soloMetadataDeProveedor(part.metadata),
          })
        }
      }
      if (assistantMessage.parts.length > 0) {
        result.push(assistantMessage)
        // Inject pending media as a user message for providers that don't support
        // media (images, PDFs) in tool results
        if (media.length > 0) {
          result.push({
            id: MessageID.ascending(),
            role: "user",
            parts: [
              {
                type: "text" as const,
                text: SYNTHETIC_ATTACHMENT_PROMPT,
              },
              ...media.map((attachment) => ({
                type: "file" as const,
                url: attachment.url,
                mediaType: attachment.mime,
                filename: attachment.filename,
              })),
            ],
          })
        }
      }
    }
  }

  const tools = Object.fromEntries(Array.from(toolNames).map((toolName) => [toolName, { toModelOutput }]))

  return yield* Effect.promise(() =>
    convertToModelMessages(
      // Si el motor se cerró mientras llegaba el texto, el mensaje guardado queda vacío. Varios proveedores rechazan un asistente sin contenido.
      result.filter((msg) =>
        msg.parts.some(
          (part) =>
            part.type !== "step-start" &&
            !(msg.role === "assistant" && part.type === "text" && part.text === "") &&
            !(part.type === "reasoning" && part.text === "" && !part.providerMetadata),
        ),
      ),
      {
        //@ts-expect-error (convertToModelMessages expects a ToolSet but only actually needs tools[name]?.toModelOutput)
        tools,
      },
    ),
  )
})

export function toModelMessages(
  input: WithParts[],
  model: Provider.Model,
  options?: { stripMedia?: boolean; toolOutputMaxChars?: number },
): Promise<ModelMessage[]> {
  return Effect.runPromise(toModelMessagesEffect(input, model, options))
}

export type VisualHistory = { messages: WithParts[]; convertedLength: number; model?: Provider.Model; conPares?: boolean }

// El procesador puede cambiar de modelo después de serializar el historial. Reconstruirlo desde las
// partes originales evita confundir una foto del usuario con un cuadro de video. Conservar las
// instrucciones de final de paso y las continuaciones que se añadieron tras la conversión.
export const mensajesConRespaldo = Effect.fnUntraced(function* (
  model: Provider.Model,
  messages: ModelMessage[],
  history: VisualHistory,
) {
  const sinVision =
    model.capabilities?.input?.image === false && history.messages.some((msg) => msg.parts.some(tieneCuadros))
  if (!history.model) {
    if (!sinVision) return messages
    return [...(yield* toModelMessagesEffect(history.messages, model)), ...messages.slice(history.convertedLength)]
  }
  const anterior = limiteImagenes(history.model)
  const actual = limiteImagenes(model)
  const restringir =
    model.capabilities?.input?.image !== false &&
    (actual.cantidad < anterior.cantidad || actual.inline < anterior.inline || actual.porImagen < anterior.porImagen)
  // Al cambiar de proveedor el historial de origen conserva solo las citas humanas.
  // No trasladar al respaldo las respuestas literales añadidas para el proveedor principal.
  const sinPares = history.conPares && history.model.providerID !== model.providerID
  if (!sinVision && !restringir) {
    if (!sinPares) return messages
    return [...(yield* toModelMessagesEffect(history.messages, history.model)), ...messages.slice(history.convertedLength)]
  }

  const omitidas = planImagenes(history.messages, history.model, anterior)
  let reconvertir = sinVision
  if (restringir) {
    const limite = {
      cantidad: Math.min(anterior.cantidad, actual.cantidad),
      inline: Math.min(anterior.inline, actual.inline),
      porImagen: Math.min(anterior.porImagen, actual.porImagen),
    }
    for (const [part, indices] of planImagenes(history.messages, model, limite)) {
      const previas = omitidas.get(part) ?? new Set<number>()
      for (const i of indices) {
        if (!previas.has(i)) reconvertir = true
        previas.add(i)
      }
      omitidas.set(part, previas)
    }
  }
  if (!reconvertir && !sinPares) return messages
  return [
    ...(yield* toModelMessagesEffect(history.messages, model, { omitirImagenes: omitidas })),
    ...messages.slice(history.convertedLength),
  ]
})

/** Solo la última fecha del índice de esta sesión, sin cargar mensajes, adjuntos ni salidas. */
export const ultimaFecha = Effect.fnUntraced(function* (db: Database.Interface["db"], sessionID: SessionID) {
  const fila = yield* db
    .select({ creada: MessageTable.time_created })
    .from(MessageTable)
    .where(eq(MessageTable.session_id, sessionID))
    .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return fila?.creada ?? 0
})

/** El orden persistido manda aunque el reloj retroceda. Una respuesta anterior que quedara como la última
 * impediría cerrar el turno y provocaría otra petición al proveedor por la misma respuesta. */
export const despuesDe = (fecha: number) => Math.max(Date.now(), fecha + 1)

const requireSession = Effect.fnUntraced(function* (db: Database.Interface["db"], sessionID: SessionID) {
  const row = yield* db
    .select({ id: SessionTable.id })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(Effect.orDie)
  if (!row) return yield* new NotFoundError({ message: `Session not found: ${sessionID}` })
})

/** Igual orden que page, sin buscar otra coincidencia para un cursor que el cierre no usa. */
export const latestByRole = Effect.fn("MessageV2.latestByRole")(function* (sessionID: SessionID, role: Info["role"]) {
  const { db } = yield* Database.Service
  const row = yield* db
    .select()
    .from(MessageTable)
    .where(and(eq(MessageTable.session_id, sessionID), sql`json_extract(${MessageTable.data}, '$.role') = ${role}`))
    .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (!row) {
    yield* requireSession(db, sessionID)
    return
  }
  return { info: info(row), parts: yield* parts(row.id) }
})

export const page = Effect.fn("MessageV2.page")(function* (input: {
  sessionID: SessionID
  limit: number
  before?: string
  partType?: Part["type"]
}) {
  const { db } = yield* Database.Service
  const before = input.before ? cursor.decode(input.before) : undefined
  const where = before
    ? and(eq(MessageTable.session_id, input.sessionID), older(before))
    : eq(MessageTable.session_id, input.sessionID)
  const rows = yield* db
    .select()
    .from(MessageTable)
    .where(where)
    .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
    .limit(input.limit + 1)
    .all()
    .pipe(Effect.orDie)
  if (rows.length === 0) {
    yield* requireSession(db, input.sessionID)
    return {
      items: [] as WithParts[],
      more: false,
    }
  }

  const more = rows.length > input.limit
  const slice = more ? rows.slice(0, input.limit) : rows
  const items = yield* hydrate(db, slice, input.partType)
  items.reverse()
  const tail = slice.at(-1)
  return {
    items,
    more,
    cursor: more && tail ? cursor.encode({ id: tail.id, time: tail.time_created }) : undefined,
  }
})

/** Lo que lee el motor. Un pedido que la persona detuvo no llega como orden a ningún lector; la app usa el historial guardado. */
const vigente = (msg: WithParts) => Detenido.vista(msg, RecorteResumen.redactar)

// Newest first. Include the matching message, then stop fetching older pages.
export function stream(sessionID: SessionID, hasta?: (msg: WithParts) => boolean) {
  const size = 50
  return Effect.gen(function* () {
    const result = [] as WithParts[]
    let before: string | undefined
    while (true) {
      const next = yield* page({ sessionID, limit: size, before }).pipe(
        Effect.catchIf(NotFoundError.isInstance, () =>
          Effect.succeed({ items: [] as WithParts[], more: false, cursor: undefined }),
        ),
      )
      if (next.items.length === 0) break
      for (let i = next.items.length - 1; i >= 0; i--) {
        const guardado = next.items[i]
        if (!guardado) continue
        const item = vigente(guardado)
        result.push(item)
        if (hasta?.(item)) return result
      }
      if (!next.more || !next.cursor) break
      before = next.cursor
    }
    return result
  })
}

/** El mensaje más antiguo que cumple `vale`. Lee desde el principio y se detiene ahí: la conversación completa puede tener miles. */
export function primero(sessionID: SessionID, vale: (msg: WithParts) => boolean) {
  return Effect.gen(function* () {
    const { db } = yield* Database.Service
    let desde: Cursor | undefined
    // El primer pedido suele ser el primer mensaje. Las páginas crecen por si delante hay mensajes sintéticos o importados.
    for (let size = 4; ; size = Math.min(50, size * 4)) {
      const rows = yield* db
        .select()
        .from(MessageTable)
        .where(desde ? and(eq(MessageTable.session_id, sessionID), newer(desde)) : eq(MessageTable.session_id, sessionID))
        .orderBy(asc(MessageTable.time_created), asc(MessageTable.id))
        .limit(size)
        .all()
        .pipe(Effect.orDie)
      const hallado = (yield* hydrate(db, rows)).map(vigente).find(vale)
      const ultimo = rows.at(-1)
      if (hallado || !ultimo || rows.length < size) return hallado
      desde = { id: ultimo.id, time: ultimo.time_created }
    }
  })
}

export function parts(messageID: MessageID) {
  return Effect.gen(function* () {
    const { db } = yield* Database.Service
    const rows = yield* db
      .select()
      .from(PartTable)
      .where(eq(PartTable.message_id, messageID))
      .orderBy(PartTable.id)
      .all()
      .pipe(Effect.orDie)
    return Vuelta.originales(rows.map(part))
  })
}

type TurnoGuardado = { sessionID: SessionID; messageID: MessageID }

/** El pedido y todas sus respuestas directas, por fecha e ID aunque estén intercaladas con otros pedidos. */
const leerTurno = Effect.fn("MessageV2.leerTurno")(function* (input: TurnoGuardado, tipos?: Part["type"][]) {
  const { db } = yield* Database.Service
  const rows = yield* db
    .select()
    .from(MessageTable)
    .where(
      and(
        eq(MessageTable.session_id, input.sessionID),
        or(
          eq(MessageTable.id, input.messageID),
          sql`json_extract(${MessageTable.data}, '$.parentID') = ${input.messageID} AND json_extract(${MessageTable.data}, '$.role') = 'assistant'`,
        ),
      ),
    )
    .orderBy(asc(MessageTable.time_created), asc(MessageTable.id))
    .all()
    .pipe(Effect.orDie)
  if (!rows.some((row) => row.id === input.messageID && row.data.role === "user")) return []
  const result: WithParts[] = []
  for (let i = 0; i < rows.length; i += 100) {
    result.push(...(yield* hydrate(db, rows.slice(i, i + 100), tipos)))
  }
  return result
})

/** Solo las partes necesarias para conservar instantáneas. */
export const snapshotTurn = (input: TurnoGuardado) => leerTurno(input, ["step-start", "step-finish", "patch"])

/** En un reenvío se devuelve lo guardado, con las mismas partes que en el historial. */
export const turnoGuardado = (input: TurnoGuardado) => leerTurno(input)

export const getInfo = Effect.fn("MessageV2.getInfo")(function* (input: { sessionID: SessionID; messageID: MessageID }) {
  const { db } = yield* Database.Service
  const row = yield* db
    .select()
    .from(MessageTable)
    .where(and(eq(MessageTable.id, input.messageID), eq(MessageTable.session_id, input.sessionID)))
    .get()
    .pipe(Effect.orDie)
  if (!row) return yield* new NotFoundError({ message: `Message not found: ${input.messageID}` })
  return info(row)
})

export const get = Effect.fn("MessageV2.get")(function* (input: { sessionID: SessionID; messageID: MessageID }) {
  return {
    info: yield* getInfo(input),
    parts: yield* parts(input.messageID),
  }
})

/** Lazunox (Ola 7, 7.9): un resumen sin contenido nunca sustituye al historial. `LAZUNOX_COMPACTACION_SEGURA=0` lo apaga. */
export const compactacionSegura = () => process.env.LAZUNOX_COMPACTACION_SEGURA !== "0"

/** Lo que escribió el modelo. El aviso de presupuesto lo pone el motor y no resume nada. */
export function summaryText(msg: WithParts) {
  const text = msg.parts
    .flatMap((part) => (part.type === "text" && !part.ignored && !part.metadata?.lazunox_presupuesto && !part.metadata?.[ResumenDegradado.EJECUTADO] ? [part.text.trim()] : []))
    .filter(Boolean)
    .join("\n\n")
  return text || undefined
}

/** Marca de un texto que el motor ya aceptó aunque cite herramientas: el que armó él mismo o el de un plugin con su propia plantilla. */
const RESUMEN_REVISADO = new Set<unknown>(["degradado", "plugin"])

/** ¿El modelo que resumió inventó herramientas? Solo se mira lo que escribió él: las citas de la persona pueden traer un registro pegado. */
export const resumenInventado = (msg: WithParts) =>
  inventaActividad(
    msg.parts
      .flatMap((p) => (p.type === "text" && !p.synthetic && !p.ignored && !RESUMEN_REVISADO.has(p.metadata?.lazunox_resumen) ? [p.text] : []))
      .join("\n\n"),
  )

/**
 * El proveedor puede cerrar un intento vacío o con resultados inventados, y ese cierre se guarda antes de validarlo. El contenido se
 * comprueba también al leer: si el motor se corta en ese instante, sigue valiendo el resumen anterior o el historial completo.
 */
export const completedSummary = (msg: WithParts) =>
  msg.info.role === "assistant" &&
  !!msg.info.summary &&
  !!msg.info.finish &&
  !msg.info.error &&
  (!compactacionSegura() || (!!summaryText(msg) && !resumenInventado(msg)))

// One cursor per traversal, shared by the iterable and paginated readers.
function compactionBoundary() {
  const completed = new Set<MessageID>()
  let retain: MessageID | undefined
  // A replay ranks immediately after its marker, not where its row happened to land. If the cut
  // separates them, include that marker so we can place the replay on the right side of the cut.
  let owner: string | undefined
  let reached = false
  return (msg: WithParts) => {
    if (msg.info.role === "assistant" && completedSummary(msg)) completed.add(msg.info.parentID)
    if (retain) {
      // Older forks may still reference an ID from the parent. Do not scan past a whole
      // previous completed compaction looking for an ID that can never occur here.
      if (owner && (msg.info.id === owner || completed.has(msg.info.id)) && msg.parts.some((p) => p.type === "compaction"))
        owner = undefined
      const marker = compactacionDe(msg)
      if (typeof marker === "string") owner = marker
      if (msg.info.id === retain) reached = true
      return reached && !owner
    }
    if (msg.info.role !== "user" || !completed.has(msg.info.id)) return false
    const part = msg.parts.find((item): item is CompactionPart => item.type === "compaction")
    if (!part) return false
    retain = part.tail_start_id
    return !retain || msg.info.id === retain
  }
}

export function filterCompacted(msgs: Iterable<WithParts>) {
  const result = [] as WithParts[]
  const stop = compactionBoundary()
  for (const msg of msgs) {
    result.push(msg)
    if (stop(msg)) break
  }
  return orderCompacted(result)
}

// Rebuild the previous logical tail before slicing. A correction may sort before a replay
// in storage but after it for the model. A missing marker leaves the stored order intact.
function retainedTail(rows: WithParts[], start: number, end: number) {
  if (start === end) return []
  const copies = new Map<string, WithParts[]>()
  const retained: WithParts[] = []
  for (let i = 0; i < end; i++) {
    const msg = rows[i]!
    if (msg.info.role === "assistant" && msg.info.summary) continue
    if (msg.parts.some((p) => p.type === "compaction")) {
      copies.set(msg.info.id, [])
      retained.push(msg)
      continue
    }
    const owner = compactacionDe(msg)
    const group = typeof owner === "string" && copies.get(owner)
    if (group) group.push(msg)
    else retained.push(msg)
  }
  const ordered = copies.size ? retained.flatMap((msg) => copies.get(msg.info.id) ?? [msg]) : retained
  const id = rows[start]!.info.id
  const first = ordered.findIndex((msg) => msg.info.id === id)
  if (first !== -1) return ordered.slice(first)
  // Legacy cuts can point at a marker or a summary instead of a retained message.
  return rows.slice(start, end).filter((msg) =>
    !(msg.info.role === "assistant" ? msg.info.summary : msg.parts.some((part) => part.type === "compaction")),
  )
}

function orderCompacted(result: WithParts[]) {
  result.reverse()
  // Only a completed summary replaces history. A pending marker or a failed attempt does not change the order.
  const summaries = new Map(
    result.flatMap((msg, index) =>
      msg.info.role === "assistant" && completedSummary(msg) ? [[msg.info.parentID, index] as const] : [],
    ),
  )
  const compactionIndex = result.findLastIndex(
    (msg) => summaries.has(msg.info.id) && msg.parts.some((item) => item.type === "compaction"),
  )
  const compaction = result[compactionIndex]
  if (!compaction) return result
  const summary = result[summaries.get(compaction.info.id)!]!
  const tail = compaction.parts.find((item): item is CompactionPart => item.type === "compaction")?.tail_start_id
  const tailIndex = tail ? result.findIndex((msg) => msg.info.id === tail) : compactionIndex
  if (tailIndex < 0 || tailIndex > compactionIndex) return result
  return [
    compaction,
    summary,
    // The retained tail can start before an earlier compaction. The new summary already absorbed that one: replaying its
    // marker and summary here would stack every previous summary and grow the context with each compaction.
    ...retainedTail(result, tailIndex, compactionIndex),
    // The request resent by the compaction, or its continuation, goes before anything the person wrote after the marker,
    // even if that message was stored later.
    ...result.slice(compactionIndex + 1).filter((msg) => compactacionDe(msg) === compaction.info.id),
    // A correction received while summarizing is newer than the retained tail. Earlier attempts at this summary are not
    // part of the conversation.
    ...result
      .slice(compactionIndex + 1)
      .filter(
        (msg) =>
          compactacionDe(msg) !== compaction.info.id &&
          !(msg.info.role === "assistant" && msg.info.summary && msg.info.parentID === compaction.info.id),
      ),
  ]
}

/** Metadato de los mensajes que añade una compactación en nombre de la persona. Su valor es el marcador que los originó. */
export const DE_COMPACTACION = "lazunox_compactacion"

function compactacionDe(msg: WithParts) {
  if (msg.info.role !== "user") return
  const marca = msg.parts.find((p) => p.type === "text" && p.synthetic && p.metadata?.[DE_COMPACTACION])
  return marca?.type === "text" ? marca.metadata?.[DE_COMPACTACION] : undefined
}

export const filterCompactedEffect = Effect.fnUntraced(function* (sessionID: SessionID) {
  return orderCompacted(yield* stream(sessionID, compactionBoundary()))
})

// filterCompacted reorders messages for model consumption
// ([compaction-user, summary, ...retained tail..., continue-user]), so array
// position is not chronological. IDs are only a deterministic tie-breaker
// because imported messages do not necessarily have monotonic IDs.
// A message added by a compaction ranks as its marker: it stands for an earlier request, so it never hides a real one that
// was still being prepared (attachments, hooks) when the compaction looked for newer messages.
export function latest(msgs: WithParts[]) {
  let user: User | undefined
  let lugar: Info | undefined
  let assistant: Assistant | undefined
  let finished: Assistant | undefined
  for (const msg of msgs) {
    const info = msg.info
    if (info.role === "user") {
      const marcador = compactacionDe(msg)
      const propio = (marcador && msgs.find((m) => m.info.id === marcador)?.info) || info
      // Con el mismo lugar que su marcador, gana el mensaje añadido.
      if (propio === lugar ? propio !== info : isAfter(propio, lugar)) {
        user = info
        lugar = propio
      }
    }
    if (info.role === "assistant" && isAfter(info, assistant)) assistant = info
    if (
      info.role === "assistant" &&
      info.finish &&
      (!info.summary || info.error || completedSummary(msg)) &&
      isAfter(info, finished)
    )
      finished = info
  }
  const tasks = msgs.flatMap((m) =>
    finished && !isAfter(m.info, finished)
      ? []
      : m.parts.filter((p): p is CompactionPart | SubtaskPart => p.type === "compaction" || p.type === "subtask"),
  )
  return { user, assistant, finished, tasks }
}

function isAfter(info: Info, other?: Info) {
  if (!other) return true
  if (info.time.created !== other.time.created) return info.time.created > other.time.created
  return info.id > other.id
}

export function fromError(
  e: unknown,
  ctx: { providerID: ProviderV2.ID; aborted?: boolean },
): NonNullable<Assistant["error"]> {
  switch (true) {
    case APIError.isInstance(e):
      return e
    // Converted by a previous call, for example when the fallback model fails. Converting it again would hide the overflow.
    case ContextOverflowError.isInstance(e):
    case AuthError.isInstance(e):
      return e
    case e instanceof DOMException && e.name === "AbortError":
      return new AbortedError(
        { message: e.message },
        {
          cause: e,
        },
      ).toObject()
    case OutputLengthError.isInstance(e):
      return e
    case LoadAPIKeyError.isInstance(e):
      return new AuthError(
        {
          providerID: ctx.providerID,
          message: e.message,
        },
        { cause: e },
      ).toObject()
    case (e as SystemError)?.code === "ECONNRESET":
      return new APIError(
        {
          message: "Connection reset by server",
          isRetryable: true,
          metadata: {
            code: (e as SystemError).code ?? "",
            syscall: (e as SystemError).syscall ?? "",
            message: (e as SystemError).message ?? "",
          },
        },
        { cause: e },
      ).toObject()
    case e instanceof Error && (e as FetchDecompressionError).code === "ZlibError":
      if (ctx.aborted) {
        return new AbortedError({ message: e.message }, { cause: e }).toObject()
      }
      return new APIError(
        {
          message: "Response decompression failed",
          isRetryable: true,
          metadata: {
            code: (e as FetchDecompressionError).code,
            message: e.message,
          },
        },
        { cause: e },
      ).toObject()
    case e instanceof ProviderError.HeaderTimeoutError:
      return new APIError(
        {
          message: e.message,
          isRetryable: true,
          metadata: {
            code: e.name,
            timeoutMs: String(e.ms),
          },
        },
        { cause: e },
      ).toObject()
    case e instanceof ProviderError.ResponseStreamError:
      return new APIError(
        {
          message: e.message,
          isRetryable: true,
          metadata: {
            code: e.name,
          },
        },
        { cause: e },
      ).toObject()
    case APICallError.isInstance(e):
      const parsed = ProviderError.parseAPICallError({
        providerID: ctx.providerID,
        error: e,
      })
      if (parsed.type === "context_overflow") {
        return new ContextOverflowError(
          {
            message: parsed.message,
            responseBody: parsed.responseBody,
          },
          { cause: e },
        ).toObject()
      }

      return new APIError(
        {
          message: parsed.message,
          statusCode: parsed.statusCode,
          isRetryable: parsed.isRetryable,
          responseHeaders: parsed.responseHeaders,
          responseBody: parsed.responseBody,
          metadata: parsed.metadata,
        },
        { cause: e },
      ).toObject()
    case e instanceof Error:
      return new NamedError.Unknown({ message: errorMessage(e) }, { cause: e }).toObject()
    default:
      try {
        const parsed = ProviderError.parseStreamError(e)
        if (parsed) {
          if (parsed.type === "context_overflow") {
            return new ContextOverflowError(
              {
                message: parsed.message,
                responseBody: parsed.responseBody,
              },
              { cause: e },
            ).toObject()
          }
          return new APIError(
            {
              message: parsed.message,
              isRetryable: parsed.isRetryable,
              responseBody: parsed.responseBody,
            },
            {
              cause: e,
            },
          ).toObject()
        }
      } catch {}
      return new NamedError.Unknown({ message: JSON.stringify(e) }, { cause: e }).toObject()
  }
}

export * as MessageV2 from "./message-v2"
export const node = LayerNode.group([Database.node])

// `lazunox_session` lo añade el plugin de la app, no el modelo. Se conserva en disco y en la ejecución
// para atribuir el trabajo, pero nunca se reproduce como argumento del modelo (tampoco en historiales antiguos).
function modelToolInput(tool: string, input: Record<string, unknown>): Record<string, unknown> {
  if (tool.startsWith("bgshell_")) {
    const { lazunox_session: _, ...args } = input
    return args
  }
  if (
    tool === "mcp_call" &&
    typeof input.tool === "string" &&
    input.tool.startsWith("bgshell_") &&
    input.arguments &&
    typeof input.arguments === "object" &&
    !Array.isArray(input.arguments)
  ) {
    return { ...input, arguments: modelToolInput(input.tool, input.arguments as Record<string, unknown>) }
  }
  return input
}
