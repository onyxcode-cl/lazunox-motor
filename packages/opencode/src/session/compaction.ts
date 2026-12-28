import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { Session } from "./session"
import { SessionID, MessageID, PartID } from "./schema"
import { Provider } from "@/provider/provider"
import { admiteAuxiliar, isFree } from "@/provider/free"
import { MessageV2 } from "./message-v2"
import { SessionRetry } from "./retry"
import { Continuidad } from "./continuidad"
import { PedidoPendiente } from "./pedido-pendiente"
import { Permission } from "@/permission"
import { SoloGratis } from "./solo-gratis"
import { Parada } from "./parada"
import { DetenerPedidos } from "./detener-pedidos"
import { Detenido } from "./detenido"
import { PausaCompactacion } from "./pausa-compactacion"
import { Token } from "@/util/token"
import { SessionProcessor } from "./processor"
import { Agent } from "@/agent/agent"
import { Plugin } from "@/plugin"
import { Config } from "@/config/config"
import { NotFoundError } from "@/storage/storage"
import { NamedError } from "@opencode-ai/core/util/error"

import { Effect, Layer, Context, Schema } from "effect"
import path from "node:path"
import fsp from "node:fs/promises"
import { InstanceState } from "@/effect/instance-state"
import {
  anticipadoPermitido,
  isOverflow as overflow,
  preservarPorModelo,
  prefijoDeSesion,
  resolverUmbral,
  usable,
} from "./overflow"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Todo } from "./todo"
import { EventV2Bridge } from "@/event-v2-bridge"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { buildPrompt } from "@opencode-ai/core/session/compaction"
import { SessionCompactionEvent } from "@opencode-ai/schema/session-compaction-event"
import { Database } from "@opencode-ai/core/database/database"
import { Skill } from "@/skill"
import { Instruction } from "./instruction"
import { BackgroundJob } from "@/background/job"
import { SessionStatus } from "./status"
import { Trabajos } from "@/tool/trabajos"
import {
  lineaHerramientas,
  RECORDATORIO_PLANTILLA,
  RECORDATORIO_SIN_ACTIVIDAD,
  resumenRobustoActivo,
  resumenSigueLaPlantilla,
} from "./resumen-robusto"
import { RecorteResumen, contenido } from "./recorte-resumen"
import { confirmaciones } from "./confirmaciones"
import { ResumenDegradado } from "./resumen-degradado"
import { Objetivo } from "./objetivo"
import * as Respaldo from "./respaldo"
import { construirBloque, marcasTarea, presupuestoBloque, reinyectarActivo, type Documento } from "./contexto-vigente"

/** Lazunox (Ola 7, 7.9): resumen vacío = error, reintento con menos conversación si el resumen desborda, y marca de resumen cortado. */
export const compactacionSegura = MessageV2.compactacionSegura
const summaryText = MessageV2.summaryText
/** Marca del pedido reenviado tras un resumen. Su valor es la compactación que lo reenvió. */
const REENVIO = "lazunox_reenvio"
/** Marca del marcador cuando la persona eligió resumir con un modelo sin exigir tarifa cero, aunque su último pedido la exigiera. */
const RESUMEN_ELEGIDO = "lazunox_resumen_elegido"
/** Reintentos del resumen cuando el proveedor rechaza la petición por tamaño; cada uno reduce el presupuesto de la conversación. */
export const REINTENTOS_DESBORDE = 3
const FACTOR_DESBORDE = 0.7

export const Event = SessionCompactionEvent

export const PRUNE_MINIMUM = 20_000
export const PRUNE_PROTECT = 40_000
const TOOL_OUTPUT_MAX_CHARS = 2_000
const PRUNE_PROTECTED_TOOLS = ["skill"]
/** Caracteres de un pedido que caben siempre en la cita de `Continuidad.recordar`. */
const CITA_PEDIDO = 2_000
const MIN_PRESERVE_RECENT_TOKENS = 2_000
const MAX_PRESERVE_RECENT_TOKENS = 15_000
type Turn = {
  start: number
  end: number
  id: MessageID
}

type Tail = {
  start: number
  id: MessageID
}

type CompletedCompaction = {
  userIndex: number
  assistantIndex: number
  summary: string | undefined
}

const truncate = (value: string, max = TOOL_OUTPUT_MAX_CHARS) =>
  value.length <= max ? value : `${value.slice(0, max)}\n[truncated]`

// Lazunox (P03): niveles de recorte de la conversación que se manda a resumir. Cada nivel acorta más las salidas de
// herramientas (y los argumentos de sus llamadas); el último nivel las deja en una marca. Si ni así cabe, se descartan los
// intercambios completos, con reserva para las instrucciones humanas.
export const NIVELES_RECORTE_SALIDAS = [TOOL_OUTPUT_MAX_CHARS, 500, 0] as const
const MARCA_SALIDA_RECORTADA = "[Tool result trimmed to fit the summary request]"
/** Fracción de lo usable que puede ocupar la petición de resumen (el resto es margen de la estimación caracteres/4). */
export const RESUMEN_FRACCION_USABLE = 0.85

const serialize = (message: SessionV1.WithParts, max: number, antigua: (part: SessionV1.Part) => boolean) => {
  if (message.info.role === "user") {
    return message.parts
      .flatMap((part) => {
        if (part.type === "file") return [`[Attached ${contenido(part.mime)}: ${contenido(part.filename ?? "file")}]`]
        if (part.type !== "text" || part.ignored || !part.text) return []
        if (part.synthetic && part.metadata?.compaction_continue === true) return []
        const texto = PedidoPendiente.enviado(part)
        return texto ? [`[${part.synthetic ? "Synthetic context" : "User"}]: ${contenido(texto)}`] : []
      })
      .join("\n")
  }
  return message.parts
    .flatMap((part) => {
      if (part.type === "text") return !part.ignored && part.text ? [`[Assistant]: ${contenido(part.text)}`] : []
      if (part.type === "reasoning") return part.text ? [`[Assistant reasoning]: ${contenido(part.text)}`] : []
      if (part.type !== "tool") return []
      const inputText = JSON.stringify(part.state.input)
      const call = `[Assistant tool call]: ${contenido(part.tool)}(${contenido(max < TOOL_OUTPUT_MAX_CHARS ? truncate(inputText, Math.max(max, 200)) : inputText)})`
      if (part.state.status === "completed") {
        const attachments = (part.state.attachments ?? []).map(
          (item) => `[Attached ${item.mime}: ${item.filename ?? "file"}]`,
        )
        const output = part.state.time.compacted
          ? "[Old tool result content cleared]"
          : max === 0 && (part.state.output.length > 160 || attachments.length > 0)
            ? MARCA_SALIDA_RECORTADA
            : truncate([part.state.output, ...attachments].join("\n"), max || 160)
        return [call, `[Tool result]: ${contenido(output)}`]
      }
      if (part.state.status === "error") return [call, `[Tool error]: ${contenido(truncate(part.state.error, max || 160))}`]
      // El motor se cerró con la llamada en marcha. Quien resume recibe el mismo aviso que el modelo: sin él, la daría por hecha.
      const salida = MessageV2.salidaParcial(part, antigua(part), max || 160)
      return [call, `[Tool error]: ${contenido(MessageV2.avisoInterrumpida(part.state, salida))}`]
    })
    .join("\n")
}

/**
 * Lazunox (P03): serializa la conversación a resumir y, si la petición no cabe en `presupuesto` tokens (estimación
 * caracteres/4), recorta primero las salidas viejas de herramientas y luego selecciona intercambios.
 * `armar` devuelve el texto completo de la petición para un `conversation` dado. Puro: sin servicios.
 */
export function ajustarConversacion(input: {
  messages: SessionV1.WithParts[]
  presupuesto: number
  armar: (conversation: string) => string
  /** Solo si al quitar mensajes iniciales nunca aumenta el tamaño de la petición. */
  longitudMonotona?: boolean
  /** Solo si armar añade una única copia literal de la conversación a una plantilla fija. */
  plantillaFija?: boolean
  /** Ids de las partes anteriores a la poda en toda la conversación visible. La herramienta podada puede estar en la cola, que no se resume. */
  anterioresALaPoda?: ReadonlySet<string>
}) {
  // Token.estimate redondea caracteres/4 al entero más próximo. Se mide la envoltura sin redondearla por separado.
  const limite = input.presupuesto * 4 + 1
  const disponible =
    input.plantillaFija && Number.isSafeInteger(input.presupuesto) && input.presupuesto > 0
      ? limite - input.armar("").length
      : undefined
  const cabe = (conversation: string) =>
    input.presupuesto <= 0 ||
    (disponible === undefined
      ? Token.estimate(input.armar(conversation)) <= input.presupuesto
      : conversation.length <= disponible)
  const ultimo = NIVELES_RECORTE_SALIDAS.length - 1
  const separador = "\n\n"
  const propias = MessageV2.anterioresALaPoda(input.messages)
  const antigua = (part: SessionV1.Part) => propias.has(part) || input.anterioresALaPoda?.has(part.id) === true
  const serializar = (nivel: number) =>
    input.messages.map((m) => serialize(m, NIVELES_RECORTE_SALIDAS[nivel], antigua))
  const unir = (textos: string[]) => textos.filter(Boolean).join(separador)
  // En niveles provisionales podemos abandonar una candidata en cuanto excede el límite.
  // El nivel final necesita todos los textos y sus posiciones para seleccionar turnos.
  const candidata = (nivel: number) => {
    if (disponible === undefined) return unir(serializar(nivel))
    const textos: string[] = []
    let largo = 0
    for (const mensaje of input.messages) {
      const texto = serialize(mensaje, NIVELES_RECORTE_SALIDAS[nivel], antigua)
      if (!texto) continue
      largo += texto.length + (textos.length ? separador.length : 0)
      if (largo > disponible) return
      textos.push(texto)
    }
    return textos.join(separador)
  }
  for (let nivel = 0; nivel < ultimo; nivel++) {
    const conversation = candidata(nivel)
    if (conversation !== undefined && cabe(conversation)) return { conversation, nivel, descartados: 0 }
  }

  const textos = serializar(ultimo)
  const conversation = unir(textos)
  if (cabe(conversation) || textos.length < 2) return { conversation, nivel: ultimo, descartados: 0 }

  const ajuste = RecorteResumen.recortar({
    messages: input.messages,
    textos,
    disponible: disponible ?? limite - input.armar("").length,
    longitudMonotona: input.longitudMonotona,
    cabe,
  })
  return { ...ajuste, nivel: ultimo }
}

/**
 * Lazunox (resumen vacío): variante con el MENOR razonamiento que declara el modelo, para reintentar un resumen que salió sin texto.
 * Genérico: solo mira los nombres de variante del catálogo (`none`, `minimal`, `low`, en ese orden). `undefined` si no hay ninguna.
 */
export function varianteMinima(model: Pick<Provider.Model, "variants">) {
  const variantes = model.variants ?? {}
  return ["none", "minimal", "low"].find((id) => Object.hasOwn(variantes, id))
}

function completedCompactions(messages: SessionV1.WithParts[]) {
  const users = new Map<MessageID, number>()
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.info.role !== "user") continue
    if (!msg.parts.some((part) => part.type === "compaction")) continue
    users.set(msg.info.id, i)
  }

  return messages.flatMap((msg, assistantIndex): CompletedCompaction[] => {
    if (msg.info.role !== "assistant" || !MessageV2.completedSummary(msg)) return []
    const userIndex = users.get(msg.info.parentID)
    if (userIndex === undefined) return []
    return [{ userIndex, assistantIndex, summary: summaryText(msg) }]
  })
}

function preserveRecentBudget(input: { cfg: ConfigV1.Info; model: Provider.Model; global?: ConfigV1.Info }) {
  return (
    // Lazunox (6.2): valor por modelo, solo de la configuración global.
    preservarPorModelo(input.global, input.model) ??
    input.cfg.compaction?.preserve_recent_tokens ??
    Math.min(MAX_PRESERVE_RECENT_TOKENS, Math.max(MIN_PRESERVE_RECENT_TOKENS, Math.floor(usable(input) * 0.25)))
  )
}

function turns(messages: SessionV1.WithParts[]) {
  const result: Turn[] = []
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.info.role !== "user") continue
    if (msg.parts.some((part) => part.type === "compaction")) continue
    result.push({
      start: i,
      end: messages.length,
      id: msg.info.id,
    })
  }
  for (let i = 0; i < result.length - 1; i++) {
    result[i].end = result[i + 1].start
  }
  return result
}

// Mínimo garantizado por toModelMessagesEffect sin toolOutputMaxChars. Solo se suma el
// texto que llega íntegro al JSON, nunca imágenes, metadatos ni herramientas con vista
// propia. Un token menos por parte compensa el redondeo individual de Token.estimate.
function minimoSalida(m: SessionV1.WithParts) {
  if (m.info.role !== "assistant" || m.info.error) return 0
  let tokens = 0
  for (const p of m.parts) {
    if (p.type !== "tool" || p.state.status !== "completed" || p.state.time.compacted) continue
    if (p.tool === "task" || p.tool === "glob" || p.metadata?.providerExecuted) continue
    tokens += Math.max(0, Token.estimate(p.state.output) - 1)
  }
  return tokens
}

export function splitTurn(input: {
  messages: SessionV1.WithParts[]
  turn: Turn
  model: Provider.Model
  budget: number
  /** Solo si quitar respuestas sin adjuntos al principio de la cola nunca aumenta su tamaño. */
  monotonaEntreAdjuntos?: boolean
  /** Solo para Token.estimate del JSON íntegro del conversor del motor. */
  salidasSinRecorte?: boolean
  estimate: (input: { messages: SessionV1.WithParts[]; model: Provider.Model }) => Effect.Effect<number>
}) {
  return Effect.gen(function* () {
    const { end } = input.turn
    let first = input.turn.start + 1
    if (input.budget <= 0 || first >= end) return undefined
    if (input.salidasSinRecorte && end - first > 8) {
      // El reparto de imágenes puede cambiar el coste. Si el texto por sí solo excede
      // el presupuesto, ni este corte ni ninguno más largo pueden ser válidos.
      let minimo = 0
      for (let i = end - 1; i >= first; i--) {
        minimo += minimoSalida(input.messages[i]!)
        if (minimo <= input.budget) continue
        first = i + 1
        if (first === end) return undefined
        break
      }
    }
    const size = (start: number) => input.estimate({ messages: input.messages.slice(start, end), model: input.model })
    const tail = (start: number): Tail => ({ start, id: input.messages[start]!.info.id })
    // El pedido inicial puede ser lo único grande. En ese caso basta medir una vez.
    if ((yield* size(first)) <= input.budget) return tail(first)
    // Los cortes hasta el siguiente adjunto, incluido el que empieza en él, conservan el mismo
    // reparto de imágenes. Solo al quitar ese mensaje puede crecer la cola. Un pedido intercalado
    // puede trasladar texto entre mensajes y exige mantener el recorrido exhaustivo.
    const limites: number[] = []
    const exhaustivo = end - first <= 8 || input.messages.slice(first, end).some((m, i) => {
      if (m.info.role !== "assistant") return true
      const adjunto = m.parts.some(
        (p) =>
          p.type === "file" ||
          (p.type === "tool" && p.state.status === "completed" && p.state.attachments?.length),
      )
      if (!adjunto) return false
      if (!input.monotonaEntreAdjuntos) return true
      if (i > 0) limites.push(first + i)
      return false
    })
    if (exhaustivo) {
      for (let start = first + 1; start < end; start++) {
        if ((yield* size(start)) <= input.budget) return tail(start)
      }
      return undefined
    }
    // Verifica el corte más corto de cada tramo en orden. Busca solo dentro del primero viable.
    // end significa que no cabe ninguna cola.
    let lo = first + 1
    let hi = end
    for (const limite of limites) {
      if ((yield* size(limite)) <= input.budget) {
        hi = limite
        break
      }
      lo = limite + 1
    }
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2)
      if ((yield* size(mid)) > input.budget) lo = mid + 1
      else hi = mid
    }
    return lo === end ? undefined : tail(lo)
  })
}


/** Lazunox: «compactar hasta aquí» no se puede cumplir (mensaje inválido o la cola elegida no cabe). */
export class UpToError extends Schema.TaggedErrorClass<UpToError>()("SessionCompaction.UpToError", {
  razon: Schema.Literals(["invalido", "cola-grande"]),
  message: Schema.String,
}) {}

/** Parte de lo usable que puede ocupar la cola elegida con «compactar hasta aquí». */
export const COLA_MANUAL_MAX = 0.6

/** Quita de la lista los pares compactación + resumen ya terminados (el resumen nuevo los reemplaza). */
function sinCompactadas(history: SessionV1.WithParts[]) {
  const prior = completedCompactions(history)
  const hidden = new Set(prior.flatMap((item) => [item.userIndex, item.assistantIndex]))
  return { prior, visible: history.filter((_, index) => !hidden.has(index)) }
}

const esMarcador = (m: SessionV1.WithParts) => m.parts.some((p) => p.type === "compaction")

/** Tokens reales de la última respuesta terminada que no es un resumen. */
function tokensReales(messages: SessionV1.WithParts[]) {
  const last = messages.findLast((m) => m.info.role === "assistant" && m.info.finish && !m.info.summary && !m.info.error)
  if (!last || last.info.role !== "assistant") return undefined
  const t = last.info.tokens
  const total = t.total || t.input + t.output + t.cache.read + t.cache.write
  return total > 0 ? total : undefined
}

/** Habilidades cargadas (`skill`) y rutas de instrucciones adjuntadas (`read` → metadata.loaded) en los mensajes resumidos. */
function cargadoEn(messages: SessionV1.WithParts[]) {
  const habilidades = new Set<string>()
  const instrucciones = new Set<string>()
  for (const msg of messages) {
    for (const part of msg.parts) {
      if (part.type !== "tool" || part.state.status !== "completed") continue
      if (part.tool === "skill") {
        const nombre = part.state.metadata?.name ?? (part.state.input as { name?: unknown } | undefined)?.name
        if (typeof nombre === "string" && nombre) habilidades.add(nombre)
      }
      // `edit`/`write`/`apply_patch` solo adjuntan reglas por ruta (Lazunox 4D); `read` también AGENTS.md de subcarpetas.
      if (part.tool === "read" || part.tool === "edit" || part.tool === "write" || part.tool === "apply_patch" || part.tool === "cuaderno_editar") {
        const loaded = part.state.metadata?.loaded
        if (Array.isArray(loaded)) for (const p of loaded) if (typeof p === "string" && p) instrucciones.add(p)
      }
    }
  }
  return { habilidades, instrucciones }
}

/** Lo que dejó el bloque de una compactación anterior (para que la segunda no lo pierda). */
function cargadoPrevio(messages: SessionV1.WithParts[]) {
  const habilidades = new Set<string>()
  const instrucciones = new Set<string>()
  for (const msg of messages) {
    if (msg.info.role !== "user" || !esMarcador(msg)) continue
    for (const part of msg.parts) {
      if (part.type !== "text") continue
      const meta = part.metadata?.["lazunoxContextoVigente"] as { habilidades?: unknown; instrucciones?: unknown } | undefined
      if (!meta) continue
      if (Array.isArray(meta.habilidades)) for (const n of meta.habilidades) if (typeof n === "string") habilidades.add(n)
      if (Array.isArray(meta.instrucciones)) for (const n of meta.instrucciones) if (typeof n === "string") instrucciones.add(n)
    }
  }
  return { habilidades, instrucciones }
}

const INSTRUCCION_MAX_BYTES = 64 * 1024
const MAX_DOCUMENTOS = 12

export interface Interface {
  readonly isOverflow: (input: {
    tokens: SessionV1.Assistant["tokens"]
    model: Provider.Model
    /** Lazunox (6.2): con la sesión y sus mensajes se aplica el umbral anticipado global (si está configurado). */
    sessionID?: SessionID
    messages?: SessionV1.WithParts[]
  }) => Effect.Effect<boolean>
  readonly prune: (input: { sessionID: SessionID }) => Effect.Effect<void>
  readonly process: (input: {
    parentID: MessageID
    messages: SessionV1.WithParts[]
    sessionID: SessionID
    auto: boolean
    overflow?: boolean
  }) => Effect.Effect<"continue" | "stop" | "enviar">
  readonly create: (input: {
    sessionID: SessionID
    agent: string
    model: { providerID: ProviderV2.ID; modelID: ModelV2.ID }
    auto: boolean
    overflow?: boolean
    /** Lazunox: «compactar hasta aquí»; ya validado con `validateUpTo`. */
    tail?: MessageID
    /** `true` exige tarifa cero. `false` es la elección expresa de `model` sin ese límite: vale para este resumen y para nada más.
     * Sin el campo se conserva el límite del último pedido. */
    freeOnly?: boolean
  }) => Effect.Effect<void>
  /** Lazunox: comprueba un `upTo` antes de crear la compactación (mensaje de la persona visible y cola que cabe). */
  readonly validateUpTo: (input: {
    sessionID: SessionID
    upTo: MessageID
    model: { providerID: ProviderV2.ID; modelID: ModelV2.ID }
  }) => Effect.Effect<void, UpToError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionCompaction") {}

export const use = serviceUse(Service)

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const session = yield* Session.Service
    const agents = yield* Agent.Service
    const plugin = yield* Plugin.Service
    const processors = yield* SessionProcessor.Service
    const pausas = yield* PausaCompactacion.Service
    const provider = yield* Provider.Service
    const events = yield* EventV2Bridge.Service
    const flags = yield* RuntimeFlags.Service
    const todos = yield* Todo.Service
    const skills = yield* Skill.Service
    const instruction = yield* Instruction.Service
    const background = yield* BackgroundJob.Service
    const statuses = yield* SessionStatus.Service
    const database = yield* Database.Service

    const isOverflow = Effect.fn("SessionCompaction.isOverflow")(function* (input: {
      tokens: SessionV1.Assistant["tokens"]
      model: Provider.Model
      sessionID?: SessionID
      messages?: SessionV1.WithParts[]
    }) {
      const cfg = yield* config.get()
      const base = { cfg, tokens: input.tokens, model: input.model, outputTokenMax: flags.outputTokenMax }
      if (!input.sessionID || !input.messages) return overflow(base)
      // Lazunox (6.2): umbral anticipado, SOLO de la configuración global (nunca del proyecto). Apagado por defecto.
      const global = yield* config.getGlobal()
      const umbral = resolverUmbral({ global, model: input.model, usable: usable(base) })
      if (umbral === undefined) return overflow(base)
      const prefijo = prefijoDeSesion(input.sessionID, input.messages)
      const permiso = anticipadoPermitido({ msgs: input.messages, umbral, prefijo })
      if (!permiso.permitido) {
        const real = overflow(base)
        if (!real && overflow({ ...base, umbral, prefijo }))
          yield* Effect.logInfo("umbral anticipado: no se compacta", { "session.id": input.sessionID, motivo: permiso.motivo })
        return real
      }
      const anticipado = overflow({ ...base, umbral, prefijo })
      if (anticipado && !overflow(base))
        yield* Effect.logInfo("umbral anticipado: se compacta", { "session.id": input.sessionID, umbral, prefijo })
      return anticipado
    })

    const estimate = Effect.fn("SessionCompaction.estimate")(function* (input: {
      messages: SessionV1.WithParts[]
      model: Provider.Model
    }) {
      const msgs = yield* MessageV2.toModelMessagesEffect(input.messages, input.model)
      return Token.estimate(JSON.stringify(msgs))
    })

    const select = Effect.fn("SessionCompaction.select")(function* (input: {
      messages: SessionV1.WithParts[]
      cfg: ConfigV1.Info
      model: Provider.Model
    }) {
      const limit = input.cfg.compaction?.tail_turns
      if (limit !== undefined && limit <= 0) return { head: input.messages, tail_start_id: undefined }
      const budget = preserveRecentBudget({ cfg: input.cfg, model: input.model, global: yield* config.getGlobal() })
      const all = turns(input.messages)
      if (!all.length) return { head: input.messages, tail_start_id: undefined }
      const recent = limit === undefined ? all : all.slice(-limit)

      let total = 0
      let keep: Tail | undefined
      for (let i = recent.length - 1; i >= 0; i--) {
        const turn = recent[i]!
        // estimate lazily so cost stays proportional to the retained tail, not the whole session
        const size = yield* estimate({
          messages: input.messages.slice(turn.start, turn.end),
          model: input.model,
        })
        if (total + size <= budget) {
          total += size
          keep = { start: turn.start, id: turn.id }
          continue
        }
        const remaining = budget - total
        const split = yield* splitTurn({
          messages: input.messages,
          turn,
          model: input.model,
          budget: remaining,
          monotonaEntreAdjuntos: true,
          salidasSinRecorte: true,
          estimate,
        })
        if (split) keep = split
        else if (!keep) {
          yield* Effect.logInfo("tail fallback", { budget, size, total })
        }
        break
      }

      if (!keep) return { head: input.messages, tail_start_id: undefined }
      if (keep.start === 0) return { head: input.messages, tail_start_id: undefined, completo: true }
      return {
        head: input.messages.slice(0, keep.start),
        tail_start_id: keep.id,
      }
    })

    // goes backwards through parts until there are PRUNE_PROTECT tokens worth of tool
    // calls, then erases output of older tool calls to free context space
    const prune = Effect.fn("SessionCompaction.prune")(function* (input: { sessionID: SessionID }) {
      const cfg = yield* config.get()
      // Lazunox (P03): la poda está encendida salvo `compaction.prune: false` (o OPENCODE_DISABLE_PRUNE).
      if (cfg.compaction?.prune === false) return
      yield* Effect.logInfo("pruning")

      const msgs = yield* session
        .messages({ sessionID: input.sessionID })
        .pipe(Effect.catchIf(NotFoundError.isInstance, () => Effect.succeed(undefined)))
      if (!msgs) return

      let total = 0
      let pruned = 0
      const toPrune: SessionV1.ToolPart[] = []
      let turns = 0

      loop: for (let msgIndex = msgs.length - 1; msgIndex >= 0; msgIndex--) {
        const msg = msgs[msgIndex]
        if (msg.info.role === "user") turns++
        if (turns < 2) continue
        if (msg.info.role === "assistant" && msg.info.summary) break loop
        for (let partIndex = msg.parts.length - 1; partIndex >= 0; partIndex--) {
          const part = msg.parts[partIndex]
          if (part.type !== "tool") continue
          if (part.state.status !== "completed") continue
          if (PRUNE_PROTECTED_TOOLS.includes(part.tool)) continue
          if (part.state.time.compacted) break loop
          const estimate = Token.estimate(part.state.output)
          total += estimate
          if (total <= PRUNE_PROTECT) continue
          pruned += estimate
          toPrune.push(part)
        }
      }

      yield* Effect.logInfo("found", { pruned, total })
      if (pruned > PRUNE_MINIMUM) {
        for (const part of toPrune) {
          if (part.state.status === "completed") {
            part.state.time.compacted = Date.now()
            yield* session.updatePart(part)
          }
        }
        yield* Effect.logInfo("pruned", { count: toPrune.length })
      }
    })

    // Lazunox: tras un resumen correcto: estima el tamaño nuevo, avisa a los plugins (`PostCompact`), reinyecta `<contexto-vigente>`
    // y guarda las métricas en la parte `compaction`. Devuelve lo que falta para el evento.
    const finalizar = Effect.fn("SessionCompaction.finalizar")(function* (input: {
      sessionID: SessionID
      parent: SessionV1.WithParts
      compactionPart: SessionV1.CompactionPart | undefined
      summaryID: MessageID
      visible: SessionV1.WithParts[]
      head: SessionV1.WithParts[]
      tailStartID: MessageID | undefined
      history: SessionV1.WithParts[]
      model: Provider.Model
      cfg: ConfigV1.Info
      base: { auto: boolean; parcial: boolean; mensajes: number; tokensAntes: number | undefined }
      /** Lazunox (6.4): mensajes antiguos que `ajustarConversacion` descartó del resumen. */
      descartados?: number
      pedido?: { caracteres: number; ruta?: string }
    }) {
      const resumen = yield* MessageV2.get({ sessionID: input.sessionID, messageID: input.summaryID }).pipe(
        Effect.provideService(Database.Service, database),
        Effect.catchCause(() => Effect.succeed(undefined)),
      )
      const textoResumen = resumen ? (summaryText(resumen) ?? "") : ""
      const inicioCola = input.visible.findIndex((m) => m.info.id === input.tailStartID)
      const cola = input.visible.slice(inicioCola < 0 ? input.head.length : inicioCola)
      const tokensCola = cola.length ? yield* estimate({ messages: cola, model: input.model }) : 0
      const sinBloque = Token.estimate(textoResumen) + tokensCola

      // Gancho de usuario `PostCompact` (también corre con la reinyección apagada: es informativo, pero su salida solo entra al bloque).
      const compactado = yield* plugin.trigger(
        "experimental.session.compacted",
        {
          sessionID: input.sessionID,
          trigger: input.base.auto ? ("auto" as const) : ("manual" as const),
          parcial: input.base.parcial,
          tokensAntes: input.base.tokensAntes,
          tokensDespues: sinBloque,
        },
        { context: [] as string[] },
      )

      let reinyectado: string[] = []
      let tokensDespues = sinBloque
      if (reinyectarActivo() && input.compactionPart) {
        const bloque = yield* armarBloque({ ...input, ganchos: compactado.context })
        if (bloque) {
          reinyectado = bloque.etiquetas
          tokensDespues = sinBloque + Token.estimate(bloque.texto)
          yield* session.updatePart({
            id: PartID.ascending(),
            messageID: input.parent.info.id,
            sessionID: input.sessionID,
            type: "text",
            synthetic: true,
            text: bloque.texto,
            metadata: { lazunoxContextoVigente: { habilidades: bloque.habilidades, instrucciones: bloque.instrucciones } },
            time: { start: Date.now(), end: Date.now() },
          })
        }
      }

      if (input.compactionPart) {
        yield* session.updatePart({
          ...input.compactionPart,
          ...(input.tailStartID ? { tail_start_id: input.tailStartID } : {}),
          lazunox: {
            auto: input.base.auto,
            parcial: input.base.parcial,
            mensajes: input.base.mensajes,
            ...(input.base.tokensAntes !== undefined ? { tokensAntes: input.base.tokensAntes } : {}),
            tokensDespues,
            reinyectado,
          },
        })
      }
      return { reinyectado, tokensDespues }
    })

    // Reúne lo que el resumen puede perder y lo ajusta al presupuesto (ver `contexto-vigente.ts`).
    const armarBloque = Effect.fn("SessionCompaction.armarBloque")(function* (input: {
      sessionID: SessionID
      head: SessionV1.WithParts[]
      history: SessionV1.WithParts[]
      model: Provider.Model
      cfg: ConfigV1.Info
      ganchos: string[]
      descartados?: number
      pedido?: { caracteres: number; ruta?: string }
    }) {
      const tareas = yield* DetenerPedidos.tareas({ db: database.db, todos }, input.sessionID).pipe(Effect.orElseSucceed(() => []))

      const nuevo = cargadoEn(input.head)
      const previo = cargadoPrevio(input.history)
      const nombres = [...new Set([...previo.habilidades, ...nuevo.habilidades])].slice(0, MAX_DOCUMENTOS)
      const habilidades: Documento[] = []
      for (const nombre of nombres) {
        const info = yield* skills.get(nombre).pipe(Effect.orElseSucceed(() => undefined))
        if (info?.content?.trim()) habilidades.push({ nombre, contenido: info.content })
      }

      // Instrucciones de subcarpetas: solo dentro del proyecto, solo archivos de instrucciones reales y que no vayan ya en el sistema.
      const ctx = yield* InstanceState.context
      const raiz =
        previo.instrucciones.size || nuevo.instrucciones.size
          ? yield* Effect.promise(() => fsp.realpath(ctx.directory).catch(() => path.resolve(ctx.directory)))
          : ctx.directory
      // El bloque anterior guarda rutas relativas al proyecto y las herramientas entregan rutas absolutas.
      const rutas = new Set<string>()
      for (const lista of [previo.instrucciones, nuevo.instrucciones]) {
        for (const ruta of lista) {
          if (rutas.size >= MAX_DOCUMENTOS * 2) break
          rutas.add(path.resolve(raiz, ruta))
        }
      }
      // También una guía del sistema puede ser un enlace. Resolver sus destinos una sola vez por bloque.
      const delSistema = new Set<string>()
      if (rutas.size) {
        const sistema = yield* instruction.systemPaths().pipe(Effect.orElseSucceed(() => new Set<string>()))
        yield* Effect.forEach(
          sistema,
          (ruta) => Effect.promise(async () => {
            delSistema.add(ruta)
            delSistema.add(await fsp.realpath(ruta).catch(() => ruta))
          }),
          { concurrency: 4, discard: true },
        )
      }
      const instrucciones = new Map<string, Documento>()
      for (const abs of rutas) {
        if (instrucciones.size >= MAX_DOCUMENTOS) break
        if (delSistema.has(abs)) continue
        // Lazunox (4D): una regla por ruta se vuelve a validar HOY (sigue existiendo, dentro del proyecto, con `paths`).
        const regla = yield* instruction.regla(abs).pipe(Effect.orElseSucceed(() => undefined))
        if (regla) {
          if (regla.contenido.trim() && !delSistema.has(path.resolve(raiz, regla.nombre)))
            instrucciones.set(regla.nombre, regla)
          continue
        }
        const autentico = yield* instruction.find(path.dirname(abs)).pipe(Effect.orElseSucceed(() => undefined))
        if (autentico !== abs) continue
        const real = yield* Effect.promise(() => fsp.realpath(abs).catch(() => undefined))
        if (!real || !real.startsWith(raiz + path.sep) || delSistema.has(real)) continue
        const nombre = path.relative(raiz, real) || real
        if (instrucciones.has(nombre)) continue
        if (real !== abs) {
          const destino = yield* instruction.find(path.dirname(real)).pipe(Effect.orElseSucceed(() => undefined))
          if (destino !== real) continue
        }
        const contenido = yield* Effect.promise(async () => {
          const st = await fsp.stat(real).catch(() => undefined)
          if (!st?.isFile()) return ""
          const fh = await fsp.readFile(real).catch(() => undefined)
          return fh ? fh.subarray(0, INSTRUCCION_MAX_BYTES).toString("utf-8") : ""
        })
        if (contenido.trim()) instrucciones.set(nombre, { nombre, contenido })
      }

      // Ayudantes y trabajos en segundo plano vivos de ESTA sesión.
      const vivos = new Map<string, { id: string; titulo: string; estado: string }>()
      for (const job of yield* background.list()) {
        if (job.status !== "running") continue
        if (job.metadata?.["parentSessionId"] !== input.sessionID) continue
        vivos.set(job.id, { id: job.id, titulo: job.title ?? job.type, estado: "en curso" })
      }
      for (const hija of yield* session.children(input.sessionID).pipe(Effect.orElseSucceed(() => []))) {
        if (vivos.has(hija.id)) continue
        const estado = yield* statuses.get(hija.id)
        if (estado.type !== "idle") vivos.set(hija.id, { id: hija.id, titulo: hija.title, estado: "en curso" })
      }
      const trabajos = yield* Trabajos.listar(background, input.sessionID, ctx.directory).pipe(Effect.orElseSucceed(() => []))
      for (const t of trabajos) if (t.estado === "en_curso" && !vivos.has(t.id)) vivos.set(t.id, { id: t.id, titulo: t.titulo, estado: `en curso (${t.tipo})` })

      return construirBloque({
        tareas,
        habilidades,
        instrucciones: [...instrucciones.values()],
        ayudantes: [...vivos.values()].slice(0, 50),
        ganchos: input.ganchos,
        descartados: input.descartados,
        pedido: input.pedido,
        presupuestoBytes: presupuestoBloque(usable({ cfg: input.cfg, model: input.model, outputTokenMax: flags.outputTokenMax })),
      })
    })

    // Copia íntegra de un texto que ya no viaja entero, solo si el agente del turno puede leerla sin permisos nuevos.
    const copiaLegible = (user: SessionV1.User, texto: string) =>
      DetenerPedidos.copiaLegible({ agents, sessions: session }, user, texto)

    // El pedido sin empezar no se resume: queda entero detrás del resumen y el sitio sale de lo antiguo. Solo si no cabe se acorta, con
    // un aviso para el modelo y otro para la persona.
    const reservarPedido = Effect.fn("SessionCompaction.reservarPedido")(function* (input: {
      parentID: MessageID
      visible: SessionV1.WithParts[]
      selected: { head: SessionV1.WithParts[]; tail_start_id: MessageID | undefined }
      /** Pedido que se reenvía con una copia nueva. Los demás se marcan donde están. */
      replay?: { info: SessionV1.User; parts: SessionV1.Part[] }
      overflow: boolean
      /** Ya hay un resumen delante de lo visible. */
      resumida: boolean
      model: Provider.Model
      cfg: ConfigV1.Info
    }) {
      const { visible, replay } = input
      const igual = { selected: input.selected, replay, aviso: undefined as string | undefined, soloPedido: false }
      const pendientes = replay ? [replay] : Continuidad.sinEmpezar(visible, input.parentID)
      const primero = pendientes[0]
      if (!primero) return igual
      // Uno corto llega entero en la cita que cierra el envío, donde un modelo pequeño no lo confunde con lo que cuenta el resumen.
      if (!replay && Continuidad.cabeLiteral(pendientes, input.model.limit.context)) return igual
      const inicio = replay ? visible.length : visible.findIndex((m) => m.info.id === primero.info.id)
      const cola = visible.findIndex((m) => m.info.id === input.selected.tail_start_id)
      if (!replay && cola >= 0 && cola <= inicio) return igual
      // El proveedor ya rechazó este pedido con su imagen o documento. Repetirlo daría el mismo error.
      if (!replay && input.overflow && pendientes.some((m) => m.parts.some((p) => p.type === "file" && MessageV2.isMedia(p.mime))))
        return igual

      const util = usable({ cfg: input.cfg, model: input.model, outputTokenMax: flags.outputTokenMax })
      const ultimo = visible.findLastIndex((m) => m.info.role === "assistant" && m.info.finish && !m.info.summary && !m.info.error)
      const medido = ultimo < 0 ? undefined : tokensReales(visible.slice(0, ultimo + 1))
      // Sistema y herramientas: lo que midió el proveedor menos lo que pesa la conversación.
      const fijo =
        medido === undefined ? 0 : Math.max(0, medido - (yield* estimate({ messages: visible.slice(0, ultimo + 1), model: input.model })))
      const hueco =
        util === 0 ? Infinity : util - Math.min(fijo, Math.floor(util * 0.4)) - Math.min(12_000, Math.floor(util * 0.2))
      const conjunto = { ...primero, parts: pendientes.flatMap((m) => m.parts) }
      // Si no hay nada antiguo que quitar y aun así lo rechazaron, la estimación se quedó corta.
      const rechazado = input.overflow && !replay
      const marcas = PedidoPendiente.ajustar(
        conjunto,
        rechazado ? Math.min(hueco, Math.floor(PedidoPendiente.peso(pendientes) / 2)) : hueco,
      )
      const nuevas = new Map<string, SessionV1.TextPart>()
      // Un hueco que abarca varias partes tiene una sola copia, la del pedido entero.
      const comun = marcas.some((m) => m.hueco)
        ? { ruta: yield* copiaLegible(primero.info as SessionV1.User, PedidoPendiente.original(conjunto)) }
        : undefined
      for (const { part, max, hueco } of marcas) {
        const ruta = comun ? comun.ruta : yield* copiaLegible(primero.info as SessionV1.User, part.text)
        nuevas.set(part.id, PedidoPendiente.marcar(part, max, ruta, hueco))
      }
      const partes = conjunto.parts.map((p) => nuevas.get(p.id) ?? p)
      const aviso = PedidoPendiente.avisoPersona(partes)
      if (replay) return { ...igual, replay: { ...replay, parts: partes }, aviso }
      // Repetir lo que el proveedor ya rechazó solo tiene sentido si ahora se envía menos.
      const pesoNuevo = PedidoPendiente.peso([{ ...primero, parts: partes }])
      if (rechazado && inicio === 0 && pesoNuevo >= PedidoPendiente.peso(pendientes)) return igual
      if (inicio === 0 && !nuevas.size && !input.resumida) return igual
      for (const part of nuevas.values()) yield* session.updatePart(part)
      if (inicio === 0) return { ...igual, soloPedido: true }
      const con = (m: SessionV1.WithParts) => ({ ...m, parts: m.parts.map((p) => nuevas.get(p.id) ?? p) })
      visible.splice(0, visible.length, ...visible.map(con))
      return { ...igual, selected: { head: visible.slice(0, inicio), tail_start_id: primero.info.id }, aviso }
    })

    // Un pedido sin contestar no puede quedar solo dentro del resumen. La continuación automática lo cita, pero la cita dura lo que ella:
    // si no llega a crearse (la persona pausa y envía otro, o compacta a mano), si el proveedor falla o si el motor se cierra, el pedido
    // siguiente ocuparía su lugar y este se perdería. Lo que la persona detuvo no se recupera, y si configuró cuánto conservar, se respeta.
    const conservarPedido = Effect.fn("SessionCompaction.conservarPedido")(function* (input: {
      parent: SessionV1.User
      visible: SessionV1.WithParts[]
      tail: MessageID | undefined
      model: Provider.Model
    }) {
      const { visible, tail, parent } = input
      const pendientes: SessionV1.WithParts[] = []
      for (const m of Continuidad.sinEmpezar(visible, parent.id)) {
        const origen = { sessionID: parent.sessionID, turno: m.info.id }
        // Retomado vuelve a valer, aunque la parada siga constando.
        if (Detenido.datos(m)?.retomado || (yield* Parada.situacion(database.db, parent.sessionID, origen)) !== "detenido") pendientes.push(m)
      }
      const primero = pendientes[0]?.info.id
      const posicion = (id: MessageID) => visible.findIndex((m) => m.info.id === id)
      if (!primero || (tail && posicion(tail) <= posicion(primero))) return { tail, citado: false }
      return {
        tail: primero,
        // Solo se quita de la vista lo que la cita trae entero.
        citado:
          !tail &&
          Continuidad.cabeLiteral(pendientes, input.model.limit.context) &&
          pendientes.every(
            ({ info }) =>
              info.role === "user" && info.agent === parent.agent && info.model.providerID === parent.model.providerID,
          ),
      }
    })

    // Un pedido largo que ya está en marcha se cita recortado tras el resumen. Dice cuánto mide y dónde leerlo entero.
    const pedidoCitado = Effect.fn("SessionCompaction.pedidoCitado")(function* (head: SessionV1.WithParts[], visible: SessionV1.WithParts[]) {
      const pedido = visible.findLast(Continuidad.pedidoReal)
      if (!pedido || pedido.info.role !== "user" || !head.includes(pedido)) return
      const texto = Continuidad.referencia(pedido)?.texto ?? ""
      if (texto.length <= CITA_PEDIDO) return
      return { caracteres: texto.length, ruta: yield* copiaLegible(pedido.info, texto) }
    })

    // Lazunox: valida «compactar hasta aquí» con lo que el modelo verá hoy (mensajes visibles, sin resúmenes ya hechos).
    const validateUpTo = Effect.fn("SessionCompaction.validateUpTo")(function* (input: {
      sessionID: SessionID
      upTo: MessageID
      model: { providerID: ProviderV2.ID; modelID: ModelV2.ID }
    }) {
      const msgs = yield* MessageV2.filterCompactedEffect(input.sessionID).pipe(Effect.provideService(Database.Service, database), Effect.orElseSucceed(() => [] as SessionV1.WithParts[]))
      const { visible } = sinCompactadas(msgs)
      const idx = visible.findIndex((m) => m.info.id === input.upTo)
      const objetivo = visible[idx]
      if (!objetivo || objetivo.info.role !== "user" || esMarcador(objetivo))
        return yield* new UpToError({ razon: "invalido", message: "El mensaje elegido no es un mensaje tuyo de esta conversación (o ya se resumió)." })
      const antes = visible.slice(0, idx).filter((m) => m.info.role === "user" && !esMarcador(m))
      if (idx === 0 || antes.length === 0)
        return yield* new UpToError({ razon: "invalido", message: "No hay nada anterior a ese mensaje que resumir; elige un mensaje más reciente." })
      const model = yield* provider.getModel(input.model.providerID, input.model.modelID).pipe(Effect.orDie)
      const cfg = yield* config.get()
      const tope = Math.floor(usable({ cfg, model, outputTokenMax: flags.outputTokenMax }) * COLA_MANUAL_MAX)
      const tamano = yield* estimate({ messages: visible.slice(idx), model })
      if (tamano > tope)
        return yield* new UpToError({ razon: "cola-grande", message: "Lo que quieres conservar ya no cabe; elige un mensaje más reciente." })
    })

    const processCompaction = Effect.fn("SessionCompaction.process")(function* (input: {
      parentID: MessageID
      messages: SessionV1.WithParts[]
      sessionID: SessionID
      auto: boolean
      overflow?: boolean
    }, pausa: PausaCompactacion.Turno) {
      const index = input.messages.findLastIndex((m) => m.info.id === input.parentID)
      const parent = input.messages[index]
      if (!parent || parent.info.role !== "user") {
        throw new Error(`Compaction parent must be a user message: ${input.parentID}`)
      }
      const userMessage = parent.info
      // Los resúmenes y sus reintentos se ordenan dentro de esta sesión. El historial puede estar reordenado.
      let ultimaFecha = input.messages.reduce((hora, m) => Math.max(hora, m.info.time.created), userMessage.time.created)
      const limite = SoloGratis.activo(input.messages, userMessage.id)
      // Un resumen que falló o se cortó queda pendiente y se hace antes del pedido siguiente. Entonces mandan el modelo y el límite de ese
      // pedido: con los del marcador cobraría a quien ya volvió a «solo gratis», o detendría cada envío aunque se elija otro modelo.
      const siguiente = input.messages.slice(index + 1).findLast(Continuidad.pedidoReal)?.info
      const eleccion = siguiente?.role === "user" ? siguiente.model : userMessage.model
      const posterior = SoloGratis.activo(input.messages.slice(index + 1))
      const pagoElegido =
        !siguiente && parent.parts.some((part) => part.type === "text" && part.metadata?.[RESUMEN_ELEGIDO] === true)
      const freeOnly = posterior || (limite && !pagoElegido && !siguiente)
      const compactionPart = parent.parts.find((part): part is SessionV1.CompactionPart => part.type === "compaction")

      // El marcador solo lleva agente y modelo. El contrato pertenece al turno activo, nunca al resumen.
      const before = input.messages.slice(0, index)
      const start = before.findLastIndex((msg) => msg.info.role === "user")
      const turn = before[start]
      const active = turn?.info.role === "user" && !esMarcador(turn) ? turn.info : undefined
      const actions =
        input.overflow && active && before.slice(start).some((msg) => msg.parts.some((p) => p.type === "tool" || p.type === "subtask"))
      // Repetir solo una solicitud aún sin ejecutar. Una herramienta fallida también pudo tener efectos.
      const reenvio =
        input.overflow &&
        input.auto &&
        active &&
        !actions &&
        !Detenido.es(turn) &&
        turn.parts.some((p) => p.type === "file" || (p.type === "text" && !p.synthetic && !p.ignored && p.text.trim())) &&
        before.slice(0, start).some((msg) => msg.info.role === "user" && !esMarcador(msg))
          ? { info: active, parts: turn.parts }
          : undefined

      const agent = yield* agents.get("compaction")
      // También al compactar a mano, el modelo elegido va en el marcador. El del agente es una preferencia auxiliar.
      const parentModel = yield* provider.getModel(eleccion.providerID, eleccion.modelID).pipe(Effect.orDie)
      // Sin límite solo se eligió ese modelo. El del agente podría ser otro de pago.
      const model = agent.model && !pagoElegido
        ? yield* provider.getModel(agent.model.providerID, agent.model.modelID).pipe(
            Effect.map((candidate) => (admiteAuxiliar(parentModel, candidate) ? candidate : parentModel)),
            Effect.catchTag("ProviderModelNotFoundError", (error) =>
              isFree(parentModel.cost) ? Effect.succeed(parentModel) : Effect.die(error),
            ),
          )
        : parentModel
      const cfg = yield* config.get()
      const history = reenvio ? before.slice(0, start) : compactionPart ? before : input.messages
      const { prior, visible } = sinCompactadas(history)
      const anterior = prior.at(-1)
      const previousSummary = anterior?.summary
      // Los que ya no están en `history` los tapó el resumen anterior, que tampoco los contaba si siguen anulados.
      const heredados = anterior
        ? Detenido.noCuenta(history[anterior.assistantIndex]!, history[anterior.userIndex]!)
        : []
      const anulados = new Set<string>(
        heredados.length ? yield* DetenerPedidos.anulados(database.db, input.sessionID) : [],
      )
      const sinContar = new Set([
        ...history.filter((m) => m.info.role === "user" && Detenido.vigente(m)).map((m) => m.info.id),
        ...heredados.filter((id) => anulados.has(id)),
      ])
      // Lazunox: «compactar hasta aquí»: la cola la eligió la persona; no se llama a `select`.
      const manualIdx =
        compactionPart?.manual_tail && compactionPart.tail_start_id
          ? visible.findIndex((m) => m.info.id === compactionPart.tail_start_id)
          : -1
      const elegido =
        manualIdx > 0
          ? { head: visible.slice(0, manualIdx), tail_start_id: compactionPart!.tail_start_id }
          : input.overflow
            // Una cola llega hasta el marcador. Incluiría de nuevo el adjunto excesivo o la orden reintentada.
            ? { head: visible, tail_start_id: undefined }
            : yield* select({ messages: visible, cfg, model })
      const { selected, replay, aviso, soloPedido } =
        input.auto && manualIdx <= 0
          ? yield* reservarPedido({
              parentID: input.parentID,
              visible,
              selected: elegido,
              replay: reenvio,
              overflow: input.overflow === true,
              resumida: anterior !== undefined,
              model: parentModel,
              cfg,
            })
          : { selected: elegido, replay: reenvio, aviso: undefined, soloPedido: false }
      // Delante del pedido no hay nada que resumir. Ya acortado, se vuelve a enviar sin gastar una petición de resumen.
      if (soloPedido) {
        yield* session.removeMessage({ sessionID: input.sessionID, messageID: input.parentID })
        return "continue"
      }
      const limitada = cfg.compaction?.tail_turns !== undefined || cfg.compaction?.preserve_recent_tokens !== undefined
      const completo = "completo" in elegido && elegido.completo === true
      // Un pedido que el proveedor rechazó por su tamaño no se repite, y donde cortar a mano lo eligió la persona.
      const conservado =
        input.overflow || manualIdx > 0 || (limitada && !completo)
          ? { tail: selected.tail_start_id, citado: false }
          : yield* conservarPedido({
              parent: userMessage,
              visible,
              tail: selected.tail_start_id,
              model: parentModel,
            })
      // La cola se guarda antes que el resumen. Si el motor se cierra justo al terminarlo, no se pierde lo que quedó sin resumir.
      const marcador = compactionPart && { ...compactionPart, tail_start_id: conservado.tail }
      if (marcador && compactionPart.tail_start_id !== marcador.tail_start_id) yield* session.updatePart(marcador)
      // Allow plugins to inject context or replace compaction prompt.
      const compacting = yield* plugin.trigger(
        "experimental.session.compacting",
        { sessionID: input.sessionID },
        { context: [], prompt: undefined },
      )
      // Lazunox: el plan (lista de tareas) vive fuera de los mensajes; si no se le dice al resumen, se pierde al compactar.
      const pendientes = yield* DetenerPedidos.tareas({ db: database.db, todos }, input.sessionID).pipe(Effect.orElseSucceed(() => []))
      const planContext: string[] = []
      const objetivo = Objetivo.activo(input.sessionID)
      if (objetivo) planContext.push(`Session goal (data): ${contenido(objetivo.condicion)}`)
      if (pendientes.length > 0) {
        planContext.push(
          "Lista de tareas de la sesión (consérvala en el resumen tal cual, con el estado de cada una):\n" +
            pendientes.map((t) => `- [${t.status}] ${marcasTarea(t)}${contenido(t.content)}`).join("\n"),
        )
      }
      // Se calcula con la cola incluida, igual que al enviar al modelo, y por id: la copia de abajo pierde la identidad de las partes.
      const anterioresALaPoda = new Set([...MessageV2.anterioresALaPoda(visible)].map((part) => part.id))
      const msgs = structuredClone(selected.head)
      yield* plugin.trigger("experimental.chat.messages.transform", {}, { messages: msgs })
      // Lazunox (6.4): apagado por defecto. Con un prompt de plugin no se valida la plantilla (no es la nuestra).
      const robusto = resumenRobustoActivo()
      const lineaDeHerramientas = robusto ? lineaHerramientas(msgs) : undefined
      const resumenPrevio = compacting.prompt == null && previousSummary ? contenido(previousSummary) : undefined
      const armar = (conversation: string) =>
        compacting.prompt ??
        [
          buildPrompt({
            previousSummary: resumenPrevio,
            context: [conversation],
          }),
          RecorteResumen.REGLA,
          ...compacting.context,
          ...planContext,
          ...(robusto && lineaDeHerramientas ? [lineaDeHerramientas] : []),
        ]
          .filter(Boolean)
          .join("\n\n")
      // Lazunox (P03): si la petición de resumen no cabe en el modelo, se recortan las salidas viejas (y, al final, los mensajes
      // más antiguos) en vez de fallar con desbordamiento.
      const usableTokens = usable({ cfg, model, outputTokenMax: flags.outputTokenMax })
      const ajustar = (presupuesto: number) =>
        ajustarConversacion({
          messages: msgs,
          presupuesto,
          // Si un complemento sustituye la plantilla, seguimos midiendo la petición completa.
          longitudMonotona: true,
          plantillaFija: compacting.prompt == null,
          anterioresALaPoda,
          armar: (conversation) => [armar(conversation), ...(compacting.prompt ? ["The following is the conversation history:", conversation] : [])].join("\n\n"),
        })
      let ajuste = ajustar(Math.floor(usableTokens * RESUMEN_FRACCION_USABLE))
      if (ajuste.nivel > 0 || ajuste.descartados > 0) {
        yield* Effect.logInfo("compaction request trimmed", { nivel: ajuste.nivel, descartados: ajuste.descartados })
      }
      let conversation = ajuste.conversation
      let nextPrompt = armar(conversation)
      let incompleto = false
      let degradado = false
      const ctx = yield* InstanceState.context

      // Mensajes de la persona (o continuaciones) posteriores al marcador. Solo se leen encabezados, sin imágenes ni salidas.
      const posteriores = Effect.fnUntraced(
        function* () {
          const ids: MessageID[] = []
          let before: string | undefined
          while (true) {
            const pagina = yield* MessageV2.page({ sessionID: input.sessionID, limit: 8, before, partType: "compaction" })
            for (const m of pagina.items.toReversed()) {
              if (m.info.id === userMessage.id) return ids
              if (m.info.role === "user") ids.push(m.info.id)
            }
            if (!pagina.cursor) return ids
            before = pagina.cursor
          }
        },
        Effect.provideService(Database.Service, database),
        // La persona pudo borrar la conversación mientras se resumía. Entonces no queda nada que añadir.
        Effect.orElseSucceed(() => undefined),
      )

      // El pedido que no llegó a ejecutarse queda fuera del resumen y se reenvía completo. Si entretanto llegó otro mensaje,
      // va antes que él: la corrección posterior sigue siendo lo último que lee el modelo.
      const reenviar = Effect.fnUntraced(function* (pedido: NonNullable<typeof replay>) {
        // Se fijan antes de mirar: lo que la persona escriba desde aquí queda detrás aunque la lectura no llegue a verlo.
        const propio = { id: MessageID.ascending(), created: MessageV2.despuesDe(ultimaFecha) }
        const ids = yield* posteriores()
        if (!ids) return
        let hayNuevos = false
        for (const id of ids) {
          const partes = yield* MessageV2.parts(id).pipe(Effect.provideService(Database.Service, database))
          // Un cierre brusco pudo dejar la copia a medias. Se rehace para que llegue una sola vez y entera.
          if (partes.some((p) => p.type === "text" && p.metadata?.[REENVIO] === userMessage.id))
            yield* session.removeMessage({ sessionID: input.sessionID, messageID: id })
          else hayNuevos = true
        }
        const original = pedido.info
        const copia = yield* session.updateMessage({
          // A igual instante decide el identificador. Este va justo detrás del marcador: un pedido llegado en ese mismo
          // milisegundo tiene uno mayor, y con uno recién creado la copia quedaría como lo último que pidió la persona.
          id: hayNuevos ? MessageID.make(userMessage.id + "0") : propio.id,
          role: "user",
          sessionID: input.sessionID,
          time: { created: hayNuevos ? userMessage.time.created : propio.created },
          agent: original.agent,
          model: original.model,
          ...Continuidad.contrato(original),
        })
        const base = SoloGratis.marcador()
        yield* session.updatePart({
          ...base,
          metadata: { ...(limite ? base.metadata : {}), [REENVIO]: userMessage.id, [MessageV2.DE_COMPACTACION]: userMessage.id, [Continuidad.ORIGINAL]: Continuidad.identidad(pedido) },
          id: PartID.ascending(),
          sessionID: input.sessionID,
          messageID: copia.id,
        })
        // El contenido de un archivo de texto adjunto viaja en las partes sintéticas que lo preceden. Sin ellas solo llegaría su nombre.
        const adjuntos = new Set<string>()
        pedido.parts.forEach((part, i) => {
          if (part.type !== "file" || MessageV2.isMedia(part.mime)) return
          for (let j = i - 1; j >= 0; j--) {
            const previa = pedido.parts[j]!
            if (previa.type !== "text" || !previa.synthetic) break
            adjuntos.add(previa.id)
          }
        })
        for (const part of pedido.parts) {
          if (part.type !== "file" && (part.type !== "text" || part.ignored || (part.synthetic && !adjuntos.has(part.id) && !part.metadata?.[ResumenDegradado.EJECUTADO]))) continue
          const parte =
            part.type === "file" && MessageV2.isMedia(part.mime)
              ? { type: "text" as const, text: `[Attached ${part.mime}: ${part.filename ?? "file"}]` }
              : part
          yield* session.updatePart({
            ...parte,
            id: PartID.ascending(),
            messageID: copia.id,
            sessionID: input.sessionID,
          })
        }
      })

      // El cierre del resumen es lo que sustituye al historial, así que se escribe al final. Si el motor se corta antes, la
      // compactación sigue pendiente con la conversación completa. Si se corta después, el pedido y las citas ya están guardados.
      const aceptados = new Set<MessageID>()
      const aceptar = Effect.fnUntraced(function* (resumen: SessionV1.Assistant) {
        if (aceptados.has(resumen.id)) return
        if (replay && aceptados.size === 0) yield* reenviar(replay)
        const previo = anterior && history[anterior.assistantIndex]
        const presupuesto = model.limit.context === 0 ? Infinity : Math.floor(usableTokens * 0.15)
        const seleccion = RecorteResumen.seleccionar(previo, msgs, presupuesto, ajuste.descartados > 0)
        const { citas, huecos, dudosas, de } = seleccion
        if (citas.length && compactionPart && resumen.finish) {
          const actual = siguiente?.role === "user" ? siguiente : userMessage
          // La cola puede empezar con una petición automática de rectificar la última respuesta.
          const pares = confirmaciones(seleccion, msgs, previo, actual, presupuesto, visible)
          yield* session.updatePart({
            id: PartID.ascending(),
            messageID: resumen.id,
            sessionID: input.sessionID,
            type: "text",
            synthetic: true,
            metadata: {
              [Detenido.CITAS]: citas,
              [Detenido.ORIGEN_CITAS]: de,
              ...(pares ? { [Detenido.RESPUESTAS]: pares } : {}),
              ...(huecos.some(Boolean) ? { lazunoxHuecos: huecos } : {}),
              ...(dudosas.some(Boolean) ? { lazunoxDudosas: dudosas } : {}),
            },
            text: RecorteResumen.redactar({ citas, huecos, dudosas }),
          })
        }
        if (compactionPart && resumen.finish) {
          const cola = history.findIndex((m) => m.info.id === conservado.tail)
          // El pedido retomado se sigue citando después del resumen: lo que ya se había ejecutado por él va con él.
          for (const text of ResumenDegradado.registros(history, cola < 0 ? history.length : cola))
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: resumen.id,
              sessionID: input.sessionID,
              type: "text",
              synthetic: true,
              metadata: { [ResumenDegradado.EJECUTADO]: true },
              text,
            })
        }
        if (sinContar.size)
          yield* session.updatePart({
            ...Detenido.sinPedidos([...sinContar]),
            id: PartID.ascending(),
            messageID: resumen.id,
            sessionID: input.sessionID,
          })
        yield* session.updateMessage(resumen)
        aceptados.add(resumen.id)
      })

      // Por identificador: entre los últimos mensajes puede no estar, si la persona siguió escribiendo. Sin lectura no hay nada que validar.
      const leer = (id: MessageID) =>
        MessageV2.get({ sessionID: input.sessionID, messageID: id }).pipe(
          Effect.provideService(Database.Service, database),
          Effect.catchCause(() => Effect.succeed(undefined)),
        )
      const sirve = (m: SessionV1.WithParts | undefined) => !!m && !!summaryText(m) && !MessageV2.resumenInventado(m)

      // El marcador no tiene parentID. Solo la respuesta del turno acredita a quién estaba contestando el motor.
      const pedidoDelTurno = Effect.fnUntraced(function* () {
        const sessionID = input.sessionID
        if (
          !compactionPart?.auto ||
          compactionPart.manual_tail ||
          parent.info.sessionID !== sessionID ||
          Detenido.vigente(parent) ||
          !active ||
          active.noReply ||
          active.sessionID !== sessionID ||
          Detenido.vigente(turn) ||
          siguiente
        ) return
        const pasos = before.slice(start + 1)
        if (!pasos.length || pasos.some((m) =>
          m.info.role !== "assistant" || m.info.summary || m.info.sessionID !== sessionID ||
          m.info.parentID !== active.id || m.info.error?.name === "MessageAbortedError" || Detenido.vigente(m)
        )) return

        // Un pedido pudo guardarse tarde, incluso antes del marcador. Verificar solo las cabeceras de este tramo.
        const tramo = yield* MessageV2.page({
          sessionID,
          before: MessageV2.cursor.encode({ id: userMessage.id, time: userMessage.time.created }),
          limit: pasos.length + 1,
          partType: "compaction",
        }).pipe(Effect.provideService(Database.Service, database))
        if (tramo.items.length !== pasos.length + 1 || tramo.items.some((m, i) => m.info.id !== before[start + i]?.info.id)) return

        const id = Continuidad.identidad(turn)
        if (!Schema.is(MessageID)(id)) return
        if (id !== active.id) {
          // Una continuación o un reenvío conserva el enlace del resumen anterior, nunca el de un aviso cualquiera.
          const parte = turn.parts.find((p) => p.type === "text" && p.synthetic && p.metadata?.[Continuidad.ORIGINAL] === id)
          const meta = parte?.type === "text" ? parte.metadata : undefined
          const de = meta?.[MessageV2.DE_COMPACTACION]
          if (typeof de !== "string" || !(meta?.[REENVIO] === de || (meta?.compaction_continue === true && Continuidad.reanudacion(turn)))) return
          const previo = before.find((m) => m.info.id === de)
          if (!previo || previo.info.sessionID !== sessionID || Detenido.vigente(previo) ||
            !previo.parts.some((p) => p.type === "compaction" && p.auto && !p.manual_tail)) return
        }
        const pedido = id === active.id ? turn : yield* leer(id)
        if (!pedido || pedido.info.role !== "user" || pedido.info.noReply || !Continuidad.pedidoReal(pedido) ||
          !pedido.parts.some((p) => p.type === "file" || (p.type === "text" && !p.synthetic && !p.ignored && p.text.trim()))) return
        const avisos = yield* Parada.mensajesDeAviso(database.db, sessionID)
        if (avisos.has(id) || avisos.has(active.id)) return
        if ((yield* Parada.situacion(database.db, sessionID, { sessionID, turno: id })) === "vivo") return id
      })

      // Si el proveedor vuelve a rechazar el formato de un resumen manual, atender el pedido
      // posterior con su propio modelo y el historial completo. No dar por terminado el turno.
      let continuarTrasRechazo = false
      const recuperarResumen = Effect.fnUntraced(function* (error: NonNullable<SessionV1.Assistant["error"]>) {
        if (
          input.auto ||
          input.overflow ||
          !siguiente ||
          !SessionV1.APIError.isInstance(error) ||
          error.data.isRetryable ||
          ![400, 415, 422].includes(error.data.statusCode ?? 0) ||
          SessionRetry.isQuota(error) ||
          !input.messages.some(
            (m) => m.info.role === "assistant" && m.info.summary && m.info.parentID === input.parentID && m.info.error,
          )
        ) {
          return false
        }
        // Un envío desde la pausa exige un resumen válido. Si falló, el editor conserva el borrador.
        if (yield* pausa.confirmar) return false
        continuarTrasRechazo = true
        return true
      })

      const generar = Effect.fn("SessionCompaction.generar")(function* (opciones: {
        recordatorio?: string
        variante?: string
        recuperar?: typeof recuperarResumen
      } = {}) {
      const { recordatorio, variante } = opciones
      yield* pausa.esperar
      // Lazunox (resumen vacío): el reintento puede pedir otra variante de razonamiento (la mínima que admita el modelo).
      const user = { ...userMessage, model: variante === undefined ? eleccion : { ...eleccion, variant: variante } }
      ultimaFecha = MessageV2.despuesDe(ultimaFecha)
      const msg: SessionV1.Assistant = {
        id: MessageID.ascending(),
        role: "assistant",
        parentID: input.parentID,
        sessionID: input.sessionID,
        mode: "compaction",
        agent: "compaction",
        variant: user.model.variant,
        summary: true,
        path: {
          cwd: ctx.directory,
          root: ctx.worktree,
        },
        cost: 0,
        tokens: {
          output: 0,
          input: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        modelID: model.id,
        providerID: model.providerID,
        time: { created: ultimaFecha },
      }
      yield* session.updateMessage(msg)
      const processor = yield* processors.create({
        assistantMessage: msg,
        sessionID: input.sessionID,
        model,
        // Sin respaldo, un modelo sin cuota dejaría la sesión llena aunque el turno ya siga con otro gratuito.
        respaldo: Respaldo.resolutor({ config, provider }),
        pausa,
        recuperarResumen: opciones.recuperar,
      })
      const result = yield* processor.process({
        user,
        freeOnly,
        agent,
        sessionID: input.sessionID,
        tools: {},
        system: [],
        messages: RecorteResumen.mensajes(
          [nextPrompt, recordatorio, ...(compacting.prompt ? ["The following is the conversation history:", conversation] : [])]
            .filter(Boolean)
            .join("\n\n"),
          compacting.prompt ? "" : conversation,
          model.api.npm,
        ),
        model,
      })
      return { processor, result }
      })
      const primero = yield* generar({ recuperar: recuperarResumen })
      if (continuarTrasRechazo) return "continue"
      let processor = primero.processor
      let result = primero.result

      // Lazunox (7.9, Codex/OpenCode 2.x): si el proveedor rechaza la petición de resumen por tamaño, se retira ese intento y se reintenta con
      // menos conversación (cada intento pide el 70 % de lo que pesó el anterior; primero se recortan salidas viejas y luego sale lo más
      // antiguo). Máx. REINTENTOS_DESBORDE. Con un prompt de plugin no.
      if (compactacionSegura() && !compacting.prompt) {
        for (let intento = 1; intento <= REINTENTOS_DESBORDE && result === "compact"; intento++) {
          const menor = ajustar(Math.floor(Token.estimate(nextPrompt) * FACTOR_DESBORDE))
          // Si ya no se puede acortar más (queda un solo mensaje y salidas mínimas), no tiene sentido repetir la misma petición.
          if (menor.conversation.length >= conversation.length) break
          yield* Effect.logWarning("compaction summary overflowed; retrying with a shorter conversation", { intento })
          yield* session.removeMessage({ sessionID: input.sessionID, messageID: processor.message.id }).pipe(Effect.catchCause(() => Effect.void))
          ajuste = menor
          conversation = menor.conversation
          nextPrompt = armar(conversation)
          const otro = yield* generar()
          processor = otro.processor
          result = otro.result
        }
      }

      // Lazunox (6.4, H7): si el resumen no sigue la plantilla, UN solo reintento con un recordatorio fijo. Nunca peor que antes:
      // si el reintento falla o también sale mal, se conserva el primer resumen (y se marca como incompleto).
      if (robusto && !compacting.prompt && result === "continue" && !processor.message.error) {
        const primera = yield* leer(processor.message.id)
        // Un resumen VACÍO o con actividad inventada no se acepta ni se reintenta aquí: lo trata la comprobación de más abajo.
        if (primera && sirve(primera) && !resumenSigueLaPlantilla(summaryText(primera) ?? "")) {
          yield* Effect.logInfo("resumen robusto: el resumen no sigue la plantilla, un reintento")
          // El primero ya sirve. Se acepta antes de pedir otro, y un corte en el reintento no lo descarta.
          yield* aceptar(processor.message)
          const segundo = yield* generar({ recordatorio: RECORDATORIO_PLANTILLA }).pipe(Effect.catchCause(() => Effect.succeed(undefined)))
          const t2 = segundo && segundo.result === "continue" && !segundo.processor.message.error ? yield* leer(segundo.processor.message.id) : undefined
          const quitar = (id: MessageID) =>
            session.removeMessage({ sessionID: input.sessionID, messageID: id }).pipe(Effect.catchCause(() => Effect.void))
          if (segundo && t2 && sirve(t2) && resumenSigueLaPlantilla(summaryText(t2) ?? "")) {
            yield* aceptar(segundo.processor.message)
            yield* quitar(processor.message.id)
            processor = segundo.processor
          } else {
            if (segundo) yield* quitar(segundo.processor.message.id)
            yield* Effect.logWarning("resumen robusto: se acepta el resumen sin la plantilla completa")
            incompleto = true
          }
        }
      }

      if (result === "compact") {
        processor.message.error = new SessionV1.ContextOverflowError({
          message: replay
            ? "Conversation history too large to compact - exceeds model context limit"
            : "Session too large to compact - context exceeds model limit even after stripping media",
        }).toObject()
        processor.message.finish = "error"
        yield* session.updateMessage(processor.message)
        return "stop"
      }

      // Lazunox (7.9, Codex): un resumen vacío NUNCA reemplaza el historial. Un resumen cortado por el límite de salida se acepta (dejar la
      // sesión atascada en desbordamiento es peor) pero se marca como incompleto.
      // Lazunox (19-12-2026, resumen vacío): un modelo con razonamiento puede gastar la llamada en pensar y no escribir texto (cierre por
      // longitud o «solo razonamiento»). Entonces: UN reintento con la variante de razonamiento mínima que admita el modelo; si también sale
      // vacío, la compactación AUTOMÁTICA acepta un resumen determinista (marcado como incompleto) en vez de dejar la sesión atascada.
      // La manual sigue terminando en error (la persona puede repetirla). Como mucho, 1 petición más por compactación.
      // Lazunox (23-12-2026): lo mismo si el resumen trae herramientas que nadie ejecutó. Un modelo de respaldo inventó así los totales de
      // tres archivos, y el resto de la conversación los habría tomado por ciertos.
      if (result === "continue" && compactacionSegura() && !processor.message.error && processor.message.finish !== undefined) {
        const quitar = (id: MessageID) =>
          session.removeMessage({ sessionID: input.sessionID, messageID: id }).pipe(Effect.catchCause(() => Effect.void))
        let guardado = yield* leer(processor.message.id)
        const inventado = !!guardado && MessageV2.resumenInventado(guardado)
        if (guardado && !sirve(guardado) && !compacting.prompt) {
          const variante = varianteMinima(model)
          yield* Effect.logWarning("compaction summary empty or with invented tool activity; one retry with minimal reasoning", {
            inventado,
            finish: processor.message.finish,
            reasoning: processor.message.tokens.reasoning,
            output: processor.message.tokens.output,
            variante: variante ?? "(sin variantes)",
          })
          const otro = yield* generar({ recordatorio: inventado ? RECORDATORIO_SIN_ACTIVIDAD : undefined, variante }).pipe(Effect.catchCause(() => Effect.succeed(undefined)))
          const t2 =
            otro && otro.result === "continue" && !otro.processor.message.error && otro.processor.message.finish !== undefined
              ? yield* leer(otro.processor.message.id)
              : undefined
          if (otro && sirve(t2)) {
            yield* quitar(processor.message.id)
            processor = otro.processor
            result = "continue"
            guardado = t2
          } else if (otro) {
            yield* quitar(otro.processor.message.id)
          }
        }
        if (guardado && !sirve(guardado) && input.auto && !compacting.prompt) {
          yield* Effect.logWarning("compaction summary still unusable; accepting a deterministic summary marked as incomplete")
          // Se retiran las partes de texto vacías y el razonamiento del intento fallido: el resumen pasa a ser solo el texto determinista.
          for (const parte of guardado.parts) {
            if (parte.type !== "text" && parte.type !== "reasoning") continue
            yield* session.removePart({ sessionID: input.sessionID, messageID: processor.message.id, partID: parte.id }).pipe(Effect.catchCause(() => Effect.void))
          }
          const ahora = Date.now()
          yield* session.updatePart({
            id: PartID.ascending(),
            messageID: processor.message.id,
            sessionID: input.sessionID,
            type: "text",
            text: ResumenDegradado.construir({
              messages: selected.head,
              previousSummary,
              objetivo: Objetivo.activo(input.sessionID)?.condicion,
              tareas: pendientes,
              presupuesto: Math.floor(usableTokens * 0.25) * 4,
            }),
            time: { start: ahora, end: ahora },
            metadata: { lazunox_resumen: ResumenDegradado.MARCA_DEGRADADO },
          })
          processor.message.finish = "stop"
          degradado = true
          guardado = yield* leer(processor.message.id)
        }
        // Un plugin con su propia plantilla decide qué cita su resumen. Se marca para que la lectura posterior lo respete.
        if (guardado && compacting.prompt && MessageV2.resumenInventado(guardado)) {
          for (const parte of guardado.parts)
            if (parte.type === "text" && !parte.synthetic) yield* session.updatePart({ ...parte, metadata: { ...parte.metadata, lazunox_resumen: "plugin" } })
          guardado = yield* leer(processor.message.id)
        }
        if (!sirve(guardado)) {
          const motivo = !guardado ? "que no se pudo leer" : summaryText(guardado) ? "con resultados inventados" : "vacío"
          processor.message.error = new NamedError.Unknown({
            message: `La compactación produjo un resumen ${motivo}; se descartó y la conversación quedó como estaba. Vuelve a intentarlo o sigue en una sesión nueva.`,
          }).toObject()
          processor.message.finish = "error"
          yield* session.updateMessage(processor.message)
          return "stop"
        }
        if (processor.message.finish === "length") incompleto = true
      }

      if (processor.message.error) return "stop"

      // Desde este punto ya no se admite pausar. Sólo el resumen validado y guardado puede ceder el turno.
      const enviar = yield* pausa.confirmar
      if (enviar) {
        if (result !== "continue" || !processor.message.finish) return "stop"
        const m = yield* leer(processor.message.id)
        const valido = compactacionSegura() ? sirve(m) : !!m && !!summaryText(m)
        if (!valido) return "stop"
      }

      if (result === "continue" && input.auto) {
        const contract = Continuidad.contrato(active)
        // El replay contiene el pedido original que se excluyó del resumen. Se conserva como contexto.
        // La continuación sintética, en cambio, no debe adelantarse al nuevo pedido.
        if (!replay && !enviar) {
          const info = yield* provider.getProvider(userMessage.model.providerID)
          // Como en `reenviar`: la continuación nunca queda detrás de un pedido que llegó después de mirar.
          const propio = { id: MessageID.ascending(), created: MessageV2.despuesDe(ultimaFecha) }
          if (
            (yield* plugin.trigger(
              "experimental.compaction.autocontinue",
              {
                sessionID: input.sessionID,
                agent: userMessage.agent,
                model: parentModel,
                provider: {
                  source: info.source,
                  info,
                  options: info.options,
                },
                message: userMessage,
                overflow: input.overflow === true,
              },
              { enabled: true },
            )).enabled && (yield* posteriores())?.length === 0
          ) {
            const original = yield* pedidoDelTurno().pipe(Effect.catchCause(() => Effect.succeed(undefined)))
            const continueMsg = yield* session.updateMessage({
              id: propio.id,
              role: "user",
              sessionID: input.sessionID,
              time: { created: propio.created },
              agent: userMessage.agent,
              model: userMessage.model,
              ...contract,
            })
            const text =
              (actions
                ? "Some actions may already have taken effect. Verify their results before continuing and do not redo steps of the current request that already finished.\n\n"
                : input.overflow
                  ? "The previous request exceeded the provider's size limit. If a needed attachment is missing, ask for a smaller version.\n\n"
                  : "") +
              Continuidad.SEGUIR
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: continueMsg.id,
              sessionID: input.sessionID,
              type: "text",
              // Internal marker for auto-compaction followups so provider plugins
              // can distinguish them from manual post-compaction user prompts.
              // This is not a stable plugin contract and may change or disappear.
              metadata: {
                compaction_continue: true,
                [MessageV2.DE_COMPACTACION]: userMessage.id,
                ...(original ? { [Continuidad.ORIGINAL]: original } : {}),
                ...(aviso ? { [PedidoPendiente.AVISO]: aviso } : {}),
                ...(conservado.citado ? { [Continuidad.CITADO]: true } : {}),
                ...(limite ? SoloGratis.marca : {}),
              },
              synthetic: true,
              text,
              time: {
                start: Date.now(),
                end: Date.now(),
              },
            })
          }
        }
      }

      if (result === "continue" || !replay) yield* aceptar(processor.message)
      // Un tope agotado no reenvía nada: el historial, que es donde sigue el pedido, no se sustituye.
      else yield* session.updateMessage({ ...processor.message, finish: undefined })

      if (result === "continue" && incompleto && !degradado) {
        // Marca (solo informativa) en el texto del resumen aceptado sin plantilla completa.
        yield* Effect.gen(function* () {
          const m = yield* leer(processor.message.id)
          const parte = m?.parts.find((p): p is SessionV1.TextPart => p.type === "text")
          if (parte && !parte.metadata?.lazunox_resumen)
            yield* session.updatePart({ ...parte, metadata: { ...parte.metadata, lazunox_resumen: "incompleto" } })
        }).pipe(Effect.catchCause(() => Effect.void))
      }
      if (result === "continue") {
        const base = {
          auto: input.auto,
          parcial: compactionPart?.manual_tail === true,
          mensajes: selected.head.length,
          tokensAntes: tokensReales(input.messages),
        }
        // La reinyección y las métricas nunca hacen fallar una compactación que ya salió bien.
        const extra = yield* finalizar({
          sessionID: input.sessionID,
          parent,
          compactionPart: marcador,
          summaryID: processor.message.id,
          visible,
          head: selected.head,
          tailStartID: conservado.tail,
          history,
          model,
          cfg,
          base,
          descartados: robusto ? ajuste.descartados : 0,
          pedido: input.auto ? yield* pedidoCitado(selected.head, visible) : undefined,
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("compaction finalize failed", { cause }).pipe(Effect.as({ reinyectado: [] as string[], tokensDespues: undefined as number | undefined })),
          ),
        )
        const metricas = { ...base, tokensDespues: extra.tokensDespues, reinyectado: extra.reinyectado }
        yield* events.publish(Event.Compacted, {
          sessionID: input.sessionID,
          ...Object.fromEntries(Object.entries(metricas).filter(([, v]) => v !== undefined)),
        })
      }
      return enviar ? "enviar" : result
    })

    const create = Effect.fn("SessionCompaction.create")(function* (input: {
      sessionID: SessionID
      agent: string
      model: { providerID: ProviderV2.ID; modelID: ModelV2.ID }
      auto: boolean
      overflow?: boolean
      tail?: MessageID
      freeOnly?: boolean
    }) {
      const gratis = input.freeOnly || (yield* SoloGratis.enSesion(session, input.sessionID))
      const msg = yield* session.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        model: input.model,
        sessionID: input.sessionID,
        agent: input.agent,
        time: { created: MessageV2.despuesDe(yield* MessageV2.ultimaFecha(database.db, input.sessionID)) },
      })
      yield* session.updatePart({
        id: PartID.ascending(),
        messageID: msg.id,
        sessionID: msg.sessionID,
        type: "compaction",
        auto: input.auto,
        overflow: input.overflow,
        ...(input.tail ? { tail_start_id: input.tail, manual_tail: true } : {}),
      })
      // El modelo elegido vale solo para este resumen. El límite que hereda la continuación es independiente.
      const elegido = input.freeOnly === false
      if (gratis || elegido) {
        const base = SoloGratis.marcador()
        yield* session.updatePart({
          ...base,
          metadata: { ...(gratis ? base.metadata : {}), ...(elegido ? { [RESUMEN_ELEGIDO]: true } : {}) },
          id: PartID.ascending(),
          messageID: msg.id,
          sessionID: msg.sessionID,
        })
      }
    })

    return Service.of({
      isOverflow,
      prune,
      process: (input) => pausas.procesar(input.sessionID, input.parentID, (pausa) => processCompaction(input, pausa)),
      create,
      validateUpTo,
    })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    Config.node,
    Session.node,
    Agent.node,
    Plugin.node,
    SessionProcessor.node,
    PausaCompactacion.node,
    Provider.node,
    EventV2Bridge.node,
    RuntimeFlags.node,
    Todo.node,
    Skill.node,
    Instruction.node,
    BackgroundJob.node,
    SessionStatus.node,
    Database.node,
  ],
})

export * as SessionCompaction from "./compaction"
