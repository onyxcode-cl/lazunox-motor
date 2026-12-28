import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Image } from "@/image/image"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Cause, Deferred, Effect, Exit, Layer, Context, Scope, Schema, Semaphore } from "effect"
import * as Stream from "effect/Stream"
import { Agent } from "@/agent/agent"
import { BackgroundJob } from "@/background/job"
import { Config } from "@/config/config"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { Snapshot } from "@/snapshot"
import { ShellBackground } from "@/tool/shell/background"
import { Session } from "./session"
import { LLM } from "./llm"
import { MessageV2 } from "./message-v2"
import { isOverflow } from "./overflow"
import { PartID } from "./schema"
import type { SessionID } from "./schema"
import { SessionRetry } from "./retry"
import { CorteRed } from "./corte-red"
import * as Respaldo from "./respaldo"
import * as Presupuesto from "./presupuesto"
import type { PausaCompactacion } from "./pausa-compactacion"
import * as SalidaCortada from "./salida-cortada"
import * as Uso from "./uso"
import { estaBloqueada } from "../agent/parcial"
import { PedidoPendiente } from "./pedido-pendiente"
import { Continuidad } from "./continuidad"
import { entradaGuardada, metadatosGuardados, textoParaElModelo, textoGuardado } from "./sanitizar-partes"
import { SessionStatus } from "./status"
import { SessionSummary } from "./summary"
import type { Provider } from "@/provider/provider"
import { Question } from "@/question"
import { errorMessage } from "@/util/error"
import { isRecord } from "@/util/record"
import { LatenciaMotor } from "@/util/latencia-motor"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Database } from "@opencode-ai/core/database/database"
import { Usage, type LLMEvent } from "@opencode-ai/llm"

import { Bucles } from "./bucles"
import { HistorialSeguro } from "./historial-seguro"
import { Objetivo } from "./objetivo"
import { VIGENCIA, vigenciaEdicion } from "./vigencia-edicion"

const DOOM_LOOP_THRESHOLD = 3
const largo = (texto: SessionV1.TextPart | undefined) => texto?.text.length ?? 0
export type Result = "compact" | "stop" | "continue"

export interface Handle {
  readonly message: SessionV1.Assistant
  readonly vigencia?: ReturnType<typeof vigenciaEdicion>
  readonly alEjecutar?: (id: string, herramienta: string) => (() => void) | undefined
  readonly alGuardarSalida?: (id: string, confirmar: (guardada: boolean) => void) => void
  readonly updateToolCall: (
    toolCallID: string,
    update: (part: SessionV1.ToolPart) => SessionV1.ToolPart,
  ) => Effect.Effect<SessionV1.ToolPart | undefined>
  readonly completeToolCall: (
    toolCallID: string,
    output: {
      title: string
      metadata: Record<string, any>
      output: string
      attachments?: SessionV1.FilePart[]
    },
  ) => Effect.Effect<void>
  readonly process: (streamInput: LLM.StreamInput) => Effect.Effect<Result>
}

type Input = {
  assistantMessage: SessionV1.Assistant
  sessionID: SessionID
  model: Provider.Model
  /** Exclusivo del resumen. Una pausa conserva el intento y no cancela el trabajo de la sesión. */
  pausa?: Pick<PausaCompactacion.Turno, "esperar" | "plazo">
  /** Un rechazo recuperado pertenece al intento de resumen, no termina el pedido de la persona. */
  recuperarResumen?: (error: NonNullable<SessionV1.Assistant["error"]>) => Effect.Effect<boolean>
  /** Lazunox (6.10): respaldos válidos (solo config GLOBAL, coste cero). Sin él no hay respaldo. */
  respaldo?: Respaldo.Resolutor
}

export interface Interface {
  readonly create: (input: Input) => Effect.Effect<Handle>
}

type ToolCall = {
  partID: SessionV1.ToolPart["id"]
  messageID: SessionV1.ToolPart["messageID"]
  sessionID: SessionV1.ToolPart["sessionID"]
  done: Deferred.Deferred<void>
}

interface ProcessorContext extends Input {
  toolcalls: Record<string, ToolCall>
  shouldBreak: boolean
  // Lazunox: alguna herramienta llegó a ejecutarse. Se marca en la propia ejecución: su evento puede quedarse en la cola al detener.
  ejecuto: boolean
  // Lazunox: el texto visible más largo de los intentos cortados. Solo se guarda si el paso acaba en error; si un reintento responde, lo sustituye.
  textoCortado: SessionV1.TextPart | undefined
  snapshot: string | undefined
  blocked: boolean
  needsCompaction: boolean
  currentText: SessionV1.TextPart | undefined
  reasoningMap: Record<string, SessionV1.ReasoningPart>
  // Lazunox (3B): presupuesto de la sesión (metadata.presupuesto). Sin él, todo esto queda inerte.
  presupuesto: { cfg: Presupuesto.Config; est: Presupuesto.Estado } | undefined
  agotado: Presupuesto.Dimension | undefined
  textoPaso: string
  // Lazunox (7.4): argumentos tal como llegaron en la transmisión, por llamada, del paso en curso.
  crudo: Record<string, { name: string; raw: string }>
  // Lazunox (7.6): llamadas del paso en curso que ya tienen resultado (para el gancho `PostToolBatch`).
  lote: { tool: string; callID: string; status: "completed" | "error" }[]
  // El pedido no cupo entero. Se dice a la persona delante de lo primero que haga el modelo.
  avisoPedido: { id: PartID; texto: string } | undefined
}

type StreamEvent = LLMEvent

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionProcessor") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const session = yield* Session.Service
    const config = yield* Config.Service
    const snapshot = yield* Snapshot.Service
    const agents = yield* Agent.Service
    const llm = yield* LLM.Service
    const permission = yield* Permission.Service
    const plugin = yield* Plugin.Service
    const summary = yield* SessionSummary.Service
    const scope = yield* Scope.Scope
    const status = yield* SessionStatus.Service
    const image = yield* Image.Service
    const events = yield* EventV2Bridge.Service
    const database = yield* Database.Service
    const background = yield* BackgroundJob.Service

    const create = Effect.fn("SessionProcessor.create")(function* (input: Input) {
      // Pre-capture snapshot before the LLM stream starts. The AI SDK
      // may execute tools internally before emitting start-step events,
      // so capturing inside the event handler can be too late.
      // Los trabajos en segundo plano usan hora física. La fecha lógica del mensaje puede quedar por delante.
      const inicio = Date.now()
      const initialSnapshot = yield* snapshot.track()
      const ctx: ProcessorContext = {
        assistantMessage: input.assistantMessage,
        sessionID: input.sessionID,
        model: input.model,
        toolcalls: {},
        shouldBreak: false,
        ejecuto: false,
        textoCortado: undefined,
        snapshot: initialSnapshot,
        blocked: false,
        needsCompaction: false,
        currentText: undefined,
        reasoningMap: {},
        presupuesto: undefined,
        agotado: undefined,
        lote: [],
        textoPaso: "",
        crudo: {},
        avisoPedido: undefined,
      }
      let aborted = false
      let herramientas: LLM.StreamInput["tools"] = {}

      // task_wait cede sus avisos solo cuando su parte completada queda en disco. Si Detener llega durante el
      // gancho posterior, al acabar el plazo se sueltan los lectores sin consumir el informe.
      const lecturas = new Map<string, (guardada: boolean) => void>()
      const guardarLectura = Semaphore.makeUnsafe(1)
      let cerrado = false
      // El SDK puede ejecutar antes de procesar el evento de inicio y publicar el resultado después
      // de soltar el candado. El intervalo de la herramienta se mide dentro de su turno exclusivo.
      type Tramo = { herramienta: string; start: number; end?: number }
      const vigencia = vigenciaEdicion(ctx.assistantMessage.path.cwd)
      const origenes = new Map<string, PartID>()
      const intervalos = new Map<string, Tramo | undefined>()
      const llamadas = new Map<string, "unica" | "repetida">()
      const retirarTramo = (id: string) => {
        if (intervalos.has(id)) intervalos.set(id, undefined)
      }
      const alEjecutar = (id: string, herramienta: string) => {
        if (cerrado || !id) return
        // Si se repite el identificador dentro de la respuesta, no atribuir el reloj de una llamada a otra.
        if (intervalos.has(id)) {
          retirarTramo(id)
          return
        }
        if (!/^(edit|write|multiedit|apply_patch|bash|shell|shell_wait)$/.test(herramienta)) return
        const tramo: Tramo = { herramienta, start: Date.now() }
        intervalos.set(id, tramo)
        return () => {
          tramo.end = Date.now()
        }
      }
      const tiempo = (id: string, herramienta: string, llegada: number) => {
        const tramo = intervalos.get(id)
        if (tramo?.herramienta === herramienta && tramo.end !== undefined && tramo.end >= tramo.start)
          return { start: tramo.start, end: tramo.end }
        return { start: llegada, end: Date.now() }
      }
      const alGuardarSalida = (id: string, confirmar: (guardada: boolean) => void) => {
        if (cerrado || lecturas.has(id)) return confirmar(false)
        lecturas.set(id, confirmar)
      }
      const confirmarLectura = (id: string, guardada: boolean) => {
        const confirmar = lecturas.get(id)
        lecturas.delete(id)
        confirmar?.(guardada)
      }
      const cerrarLecturas = guardarLectura.withPermits(1)(Effect.sync(() => {
        cerrado = true
        for (const id of lecturas.keys()) confirmarLectura(id, false)
      }))

      const parse = (e: unknown) =>
        MessageV2.fromError(e, {
          providerID: ctx.model.providerID,
          aborted,
        })

      const settleToolCall = Effect.fn("SessionProcessor.settleToolCall")(function* (toolCallID: string) {
        retirarTramo(toolCallID)
        const done = ctx.toolcalls[toolCallID]?.done
        delete ctx.toolcalls[toolCallID]
        if (done) yield* Deferred.succeed(done, undefined).pipe(Effect.ignore)
      })

      const readToolCall = Effect.fn("SessionProcessor.readToolCall")(function* (toolCallID: string) {
        const call = ctx.toolcalls[toolCallID]
        if (!call) return undefined
        const part = yield* session.getPart({
          partID: call.partID,
          messageID: call.messageID,
          sessionID: call.sessionID,
        })
        if (!part || part.type !== "tool") {
          retirarTramo(toolCallID)
          delete ctx.toolcalls[toolCallID]
          return undefined
        }
        return { call, part }
      })

      // Lazunox (7.5, nivel 1): lo que se muestra y se guarda de la llamada (comando, título, metadatos) sale sin secretos.
      const limpiarParte = (part: SessionV1.ToolPart): SessionV1.ToolPart => {
        const state = part.state
        if (state.status === "pending") return part
        const input = entradaGuardada(part.tool, state.input)
        const metadata = state.metadata && metadatosGuardados(state.metadata)
        if (state.status === "error") return { ...part, state: { ...state, input, metadata } }
        return {
          ...part,
          state: { ...state, input, metadata, title: state.title && textoGuardado(state.title) },
        } as SessionV1.ToolPart
      }

      const actualizar = Effect.fn("SessionProcessor.updateToolCall")(function* (
        toolCallID: string,
        update: (part: SessionV1.ToolPart) => SessionV1.ToolPart,
      ) {
        const match = yield* readToolCall(toolCallID)
        if (!match) return undefined
        const part = yield* session.updatePart(limpiarParte(update(match.part)))
        ctx.toolcalls[toolCallID] = {
          ...match.call,
          partID: part.id,
          messageID: part.messageID,
          sessionID: part.sessionID,
        }
        return part
      })
      // Un avance que ya leyó la parte no puede escribirla «en marcha» después del cierre.
      const updateToolCall: Handle["updateToolCall"] = (id, update) =>
        guardarLectura.withPermits(1)(actualizar(id, update))

      const guardarSalida = Effect.fn("SessionProcessor.completeToolCall")(function* (
        toolCallID: string,
        output: {
          title: string
          metadata: Record<string, any>
          output: string
          attachments?: SessionV1.FilePart[]
        },
      ) {
        const match = yield* readToolCall(toolCallID)
        if (!match || match.part.state.status !== "running") return
        if (cerrado && match.part.tool === "task_wait") return
        yield* session.updatePart(
          limpiarParte({
            ...match.part,
            state: {
              status: "completed",
              input: match.part.state.input,
              output: textoParaElModelo(match.part.tool, output.output),
              metadata: vigencia.metadatos(toolCallID, output.metadata, llamadas.get(toolCallID) === "repetida"),
              title: output.title,
              time: tiempo(toolCallID, match.part.tool, match.part.state.time.start),
              attachments: output.attachments,
            },
          }),
        )
        if (vigencia.tiene(toolCallID)) origenes.set(toolCallID, match.part.id)
        confirmarLectura(toolCallID, true)
        ctx.lote.push({ tool: match.part.tool, callID: toolCallID, status: "completed" })
        yield* settleToolCall(toolCallID)
      })

      // El cierre y una escritura ya iniciada no pueden decidir a la vez sobre la misma llamada.
      const completeToolCall: Handle["completeToolCall"] = (id, output) => {
        const guardar = guardarLectura.withPermits(1)(guardarSalida(id, output))
        return lecturas.has(id) ? guardar.pipe(Effect.uninterruptible) : guardar
      }

      const guardarFallo = Effect.fn("SessionProcessor.failToolCall")(function* (toolCallID: string, error: unknown) {
        const match = yield* readToolCall(toolCallID)
        if (!match || match.part.state.status !== "running") return false
        yield* session.updatePart(
          limpiarParte({
            ...match.part,
            state: {
              status: "error",
              input: match.part.state.input,
              error: textoParaElModelo(match.part.tool, errorMessage(error)),
              // Keep metadata streamed while running so failures retain progress detail (e.g. execute's child calls).
              metadata: {
                ...vigencia.metadatos(
                  toolCallID,
                  match.part.state.metadata ?? {},
                  llamadas.get(toolCallID) === "repetida",
                ),
                ...(error instanceof PermissionV1.CorrectedError ? { lazunoxPermisoRechazado: true } : {}),
              },
              time: tiempo(toolCallID, match.part.tool, match.part.state.time.start),
            },
          }),
        )
        confirmarLectura(toolCallID, false)
        ctx.lote.push({ tool: match.part.tool, callID: toolCallID, status: "error" })
        if (error instanceof PermissionV1.RejectedError || error instanceof Question.RejectedError) {
          ctx.blocked = ctx.shouldBreak
        }
        // Permission feedback may continue ordinary chats, but an active goal must return to its pause boundary.
        if (error instanceof PermissionV1.CorrectedError && Objetivo.activo(ctx.sessionID)) ctx.blocked = true
        yield* settleToolCall(toolCallID)
        return true
      })
      // Un guion que cedió el control puede seguir guardando avances de la llamada que falla.
      const failToolCall = (id: string, error: unknown) => guardarLectura.withPermits(1)(guardarFallo(id, error))

      const finishReasoning = Effect.fn("SessionProcessor.finishReasoning")(function* (reasoningID: string) {
        if (!(reasoningID in ctx.reasoningMap)) return
        // oxlint-disable-next-line no-self-assign -- reactivity trigger
        ctx.reasoningMap[reasoningID].text = ctx.reasoningMap[reasoningID].text
        ctx.reasoningMap[reasoningID].time = { ...ctx.reasoningMap[reasoningID].time, end: Date.now() }
        yield* session.updatePart(ctx.reasoningMap[reasoningID])
        delete ctx.reasoningMap[reasoningID]
      })

      const ensureToolCall = Effect.fn("SessionProcessor.ensureToolCall")(function* (input: {
        id: string
        name: string
        providerExecuted?: boolean
      }) {
        const existing = yield* readToolCall(input.id)
        if (existing) {
          if (!input.providerExecuted || existing.part.metadata?.providerExecuted) return existing
          const part = yield* session.updatePart({
            ...existing.part,
            metadata: { ...existing.part.metadata, providerExecuted: true },
          })
          ctx.toolcalls[input.id] = {
            ...existing.call,
            partID: part.id,
            messageID: part.messageID,
            sessionID: part.sessionID,
          }
          return { call: ctx.toolcalls[input.id], part }
        }
        const part = yield* session.updatePart({
          id: PartID.ascending(),
          messageID: ctx.assistantMessage.id,
          sessionID: ctx.assistantMessage.sessionID,
          type: "tool",
          tool: input.name,
          callID: input.id,
          state: { status: "pending", input: {}, raw: "" },
          metadata: input.providerExecuted ? { providerExecuted: true } : undefined,
        } satisfies SessionV1.ToolPart)
        ctx.toolcalls[input.id] = {
          done: yield* Deferred.make<void>(),
          partID: part.id,
          messageID: part.messageID,
          sessionID: part.sessionID,
        }
        return { call: ctx.toolcalls[input.id], part }
      })

      const isFilePart = (value: unknown): value is SessionV1.FilePart => Schema.is(SessionV1.FilePart)(value)

      const toolResultOutput = (
        value: Extract<StreamEvent, { type: "tool-result" }>,
      ): { title: string; metadata: Record<string, any>; output: string; attachments?: SessionV1.FilePart[] } => {
        if (isRecord(value.result.value) && typeof value.result.value.output === "string") {
          return {
            title: typeof value.result.value.title === "string" ? value.result.value.title : value.name,
            metadata: isRecord(value.result.value.metadata) ? value.result.value.metadata : {},
            output: value.result.value.output,
            attachments: Array.isArray(value.result.value.attachments)
              ? value.result.value.attachments.filter(isFilePart)
              : undefined,
          }
        }
        return {
          title: value.name,
          metadata: value.result.type === "json" && isRecord(value.result.value) ? value.result.value : {},
          output:
            typeof value.result.value === "string" ? value.result.value : (JSON.stringify(value.result.value) ?? ""),
        }
      }

      // Lazunox (3B): texto visible de la propia sesión (aviso al 80 % y «presupuesto agotado»), marcado en metadata para que la app lo pinte.
      // Un resumen con cierre sustituye al historial. Aquí se guarda abierto y lo cierra la compactación, cuando ya lo validó y dejó a
      // salvo el pedido pendiente. Así un corte entre medio no deja una conversación sin instrucciones.
      const guardar = () => {
        const msg = ctx.assistantMessage
        return session.updateMessage(
          msg.summary && !msg.error ? { ...msg, finish: undefined, time: { created: msg.time.created } } : msg,
        )
      }

      const textoPresupuesto = Effect.fn("SessionProcessor.textoPresupuesto")(function* (
        texto: string,
        tipo: "aviso" | "agotado",
      ) {
        const now = Date.now()
        yield* session.updatePart({
          id: PartID.ascending(),
          messageID: ctx.assistantMessage.id,
          sessionID: ctx.assistantMessage.sessionID,
          type: "text",
          text: texto,
          time: { start: now, end: now },
          metadata: { lazunox_presupuesto: tipo },
        })
      })

      /** Aviso pendiente para la persona, solo mientras nadie haya respondido. El id se reserva ya para que salga delante. */
      const leerAvisoPedido = Effect.fn("SessionProcessor.leerAvisoPedido")(function* () {
        if (ctx.assistantMessage.summary) return undefined
        const { items } = yield* MessageV2.page({ sessionID: ctx.sessionID, limit: 20 })
        // Tras una caída, el pedido recortado puede no ser el último mensaje: la persona escribió otro detrás.
        const pendientes = Continuidad.sinEmpezar(items, ctx.assistantMessage.id)
        if (!pendientes.length) return undefined
        const partes = [...pendientes, ...items.filter((m) => m.info.id === ctx.assistantMessage.parentID)].flatMap(
          (m) => m.parts,
        )
        const texto =
          PedidoPendiente.avisoPersona(partes) ??
          partes
            .map((p) => (p.type === "text" ? p.metadata?.[PedidoPendiente.AVISO] : undefined))
            .find((a): a is string => typeof a === "string")
        return texto ? { id: PartID.ascending(), texto } : undefined
      }, Effect.provideService(Database.Service, database), Effect.orElseSucceed(() => undefined))

      const avisarPedido = Effect.fnUntraced(function* () {
        const aviso = ctx.avisoPedido
        if (!aviso) return
        ctx.avisoPedido = undefined
        const now = Date.now()
        yield* session.updatePart({
          id: aviso.id,
          messageID: ctx.assistantMessage.id,
          sessionID: ctx.assistantMessage.sessionID,
          type: "text",
          text: aviso.texto,
          time: { start: now, end: now },
          metadata: { [PedidoPendiente.AVISO]: true },
        })
      })

      /** Descuenta un paso del presupuesto. Solo se corta o se avisa si la ejecución iba a seguir (otro paso o continuación por longitud). */
      const contarPaso = Effect.fn("SessionProcessor.contarPaso")(function* (tokens: number, seguiria: boolean) {
        if (!ctx.presupuesto) return
        const { cfg, est } = ctx.presupuesto
        const nuevas = Presupuesto.registrarPaso(est, cfg, tokens)
        const dim = seguiria ? Presupuesto.agotada(est, cfg) : undefined
        if (dim) ctx.agotado = dim
        else if (seguiria && nuevas.length)
          yield* textoPresupuesto(Presupuesto.textoAviso(est, cfg, nuevas), "aviso")
      })

      // Lazunox (6.10): aviso visible de que este turno se hizo con el modelo de respaldo; la app lo pinta con `lazunox_respaldo`.
      const avisoRespaldo = Effect.fn("SessionProcessor.avisoRespaldo")(function* (
        de: Provider.Model,
        a: Provider.Model,
        motivo: Respaldo.Motivo,
      ) {
        const now = Date.now()
        // El texto de un resumen pasa a ser memoria del modelo. El aviso no forma parte de ella.
        if (!ctx.assistantMessage.summary)
          yield* session.updatePart({
            id: PartID.ascending(),
            messageID: ctx.assistantMessage.id,
            sessionID: ctx.assistantMessage.sessionID,
            type: "text",
            text: Respaldo.textoAviso(de, a),
            time: { start: now, end: now },
            metadata: {
              lazunox_respaldo: { de: `${de.providerID}/${de.id}`, a: `${a.providerID}/${a.id}`, motivo },
            },
          })
        yield* guardar()
      })

      // Lazunox (7.4): el paso terminó por límite de salida. Cada llamada cuyos argumentos quedaron incompletos se cierra como ERROR con un
      // mensaje que pide dividir el trabajo (con un extracto de lo recibido). Solo cambia el estado de la llamada: nada se reejecuta, y
      // una llamada con argumentos completos (y su resultado) no se toca.
      const cerrarLlamadasCortadas = Effect.fn("SessionProcessor.cerrarLlamadasCortadas")(function* () {
        const parts = yield* MessageV2.parts(ctx.assistantMessage.id).pipe(
          Effect.provideService(Database.Service, database),
        )
        for (const part of parts) {
          if (part.type !== "tool" || part.metadata?.providerExecuted) continue
          const visto = ctx.crudo[part.callID]
          if (!visto) continue
          const estado = part.state.status
          if (estado === "completed" && part.tool !== "invalid") continue
          const incompleta = estado === "pending" ? true : SalidaCortada.argumentosIncompletos(visto.raw)
          if (!incompleta) continue
          const tool = part.tool === "invalid" ? visto.name : part.tool
          const end = Date.now()
          yield* session.updatePart({
            ...part,
            tool,
            state: {
              status: "error",
              input: {},
              error: textoGuardado(SalidaCortada.mensajeHerramienta(tool, visto.raw)),
              metadata: { lazunox_salida_cortada: true },
              time: { start: "time" in part.state ? part.state.time.start : end, end },
            },
          })
          yield* settleToolCall(part.callID)
        }
      })

      // Lazunox (motor-18, J): revisión de texto repetido por parte de texto.
      const bucleTexto = new Map<string, { visto: number; avisado: boolean }>()
      const handleEvent = Effect.fnUntraced(function* (value: StreamEvent) {
        switch (value.type) {
          case "reasoning-start":
            if (value.id in ctx.reasoningMap) return
            ctx.reasoningMap[value.id] = {
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "reasoning",
              text: "",
              time: { start: Date.now() },
              metadata: value.providerMetadata,
            }
            yield* session.updatePart(ctx.reasoningMap[value.id])
            return

          case "reasoning-delta":
            // Match dev: silently drop orphan deltas (no preceding reasoning-start).
            if (!(value.id in ctx.reasoningMap)) return
            ctx.reasoningMap[value.id].text += value.text
            if (value.providerMetadata) ctx.reasoningMap[value.id].metadata = value.providerMetadata
            yield* session.updatePartDelta({
              sessionID: ctx.reasoningMap[value.id].sessionID,
              messageID: ctx.reasoningMap[value.id].messageID,
              partID: ctx.reasoningMap[value.id].id,
              field: "text",
              delta: value.text,
            })
            return

          case "reasoning-end":
            if (value.providerMetadata && value.id in ctx.reasoningMap) {
              ctx.reasoningMap[value.id].metadata = value.providerMetadata
            }
            yield* finishReasoning(value.id)
            return

          case "tool-input-start":
            if (ctx.assistantMessage.summary) {
              throw new Error(`Tool call not allowed while generating summary: ${value.name}`)
            }
            ctx.crudo[value.id] = { name: value.name, raw: "" }
            yield* ensureToolCall(value)
            return

          case "tool-input-delta":
            if (ctx.crudo[value.id]) ctx.crudo[value.id].raw += value.text
            // Lazunox: un fragmento solo trae texto. La llamada ya se guardó al empezar y se vuelve a leer al terminar los argumentos y
            // al ejecutarla; buscarla también aquí costaba una consulta a SQLite por fragmento.
            if (!ctx.toolcalls[value.id]) yield* ensureToolCall(value)
            return

          case "tool-input-end": {
            yield* ensureToolCall(value)
            return
          }

          case "tool-call": {
            if (ctx.assistantMessage.summary) {
              throw new Error(`Tool call not allowed while generating summary: ${value.name}`)
            }
            // El segundo evento puede llegar antes de que la primera ejecución entre al candado.
            // Conservamos los argumentos originales y la salida, sin atribuirles un intervalo fiable.
            const repetida = llamadas.has(value.id)
            llamadas.set(value.id, repetida ? "repetida" : "unica")
            if (repetida) intervalos.set(value.id, undefined)
            yield* avisarPedido()
            const actual = yield* ensureToolCall(value)
            if (repetida && actual.part.state.status === "running") return
            const input = isRecord(value.input) ? value.input : { value: value.input }
            yield* updateToolCall(value.id, (match) => ({
              ...match,
              tool: value.name,
              state:
                match.state.status === "running"
                  ? { ...match.state, input }
                  : {
                      status: "running",
                      input,
                      time: { start: Date.now() },
                    },
              metadata: match.metadata?.providerExecuted
                ? { ...value.providerMetadata, providerExecuted: true }
                : value.providerMetadata,
            }))

            const parts = yield* MessageV2.parts(ctx.assistantMessage.id).pipe(
              Effect.provideService(Database.Service, database),
            )
            const recentParts = parts.slice(-DOOM_LOOP_THRESHOLD)

            const identicas =
              recentParts.length === DOOM_LOOP_THRESHOLD &&
              recentParts.every(
                (part) =>
                  part.type === "tool" &&
                  part.tool === value.name &&
                  part.state.status !== "pending" &&
                  JSON.stringify(part.state.input) === JSON.stringify(input),
              )
            // Lazunox (motor-18, J): también ciclos de 2 a 5 llamadas (A-B-A-B…), comparando herramienta + argumentos.
            const largo =
              !identicas && Bucles.activo()
                ? Bucles.ciclo(
                    parts
                      .filter((part) => part.type === "tool" && part.state.status !== "pending")
                      .map((part) => (part.type === "tool" ? Bucles.firma(part.tool, part.state.input) : "")),
                  )
                : undefined
            if ((!identicas && largo === undefined) || estaBloqueada(herramientas[value.name])) return

            const agent = yield* agents.get(ctx.assistantMessage.agent)
            yield* permission.ask({
              permission: "doom_loop",
              patterns: [value.name],
              sessionID: ctx.assistantMessage.sessionID,
              metadata: { tool: value.name, input, ...(largo ? { ciclo: largo } : {}) },
              always: [value.name],
              ruleset: agent.permission,
            })
            return
          }

          case "tool-result": {
            const toolCall = yield* readToolCall(value.id)
            if (!toolCall && value.result.type === "error") return
            if (value.result.type === "error") {
              yield* failToolCall(value.id, value.result.value)
              return
            }
            const rawOutput = toolResultOutput(value)
            const normalized = yield* Effect.forEach(rawOutput.attachments ?? [], (attachment) =>
              attachment.mime.startsWith("image/")
                ? image.normalize(attachment).pipe(
                    Effect.catchIf(
                      (error) => error instanceof Image.ResizerUnavailableError,
                      () => Effect.succeed(attachment),
                    ),
                    Effect.exit,
                  )
                : Effect.succeed(Exit.succeed<SessionV1.FilePart>(attachment)),
            )
            const omitted = normalized.filter(Exit.isFailure).length
            const attachments = normalized.filter(Exit.isSuccess).map((item) => item.value)
            const output = {
              ...rawOutput,
              output:
                omitted === 0
                  ? rawOutput.output
                  : `${rawOutput.output}\n\n[${omitted} image${omitted === 1 ? "" : "s"} omitted: could not be resized below the image size limit.]`,
              attachments: attachments.length ? attachments : undefined,
            }
            yield* completeToolCall(value.id, output)
            return
          }

          case "tool-error": {
            yield* failToolCall(value.id, value.error ?? new Error(value.message))
            return
          }

          case "provider-error":
            throw new Error(value.message)

          case "step-start":
            if (!ctx.snapshot) ctx.snapshot = yield* snapshot.track()
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.sessionID,
              snapshot: ctx.snapshot,
              type: "step-start",
            })
            return

          case "step-finish": {
            // Lazunox (7.6): gancho `PostToolBatch` (informativo) con las llamadas de este paso que ya tienen resultado.
            if (ctx.lote.length > 0) {
              const tools = ctx.lote.splice(0)
              yield* plugin
                .trigger(
                  "session.tool-batch",
                  { sessionID: String(ctx.sessionID), messageID: String(ctx.assistantMessage.id), tools },
                  {},
                )
                .pipe(Effect.catchCause(() => Effect.void))
            }
            const final = yield* snapshot.capturar()
            if (origenes.size) {
              const cambios = yield* Effect.promise(() => vigencia.alCierre())
              for (const [id, marcas] of cambios) {
                const partID = origenes.get(id)
                if (!partID || llamadas.get(id) !== "unica") continue
                const parte = yield* session.getPart({
                  partID,
                  messageID: ctx.assistantMessage.id,
                  sessionID: ctx.sessionID,
                })
                if (parte?.type !== "tool" || parte.callID !== id || parte.state.status !== "completed") continue
                const meta = parte.state.metadata
                const previas = Array.isArray(meta?.[VIGENCIA]) ? meta[VIGENCIA] : []
                yield* session.updatePart(
                  limpiarParte({
                    ...parte,
                    state: { ...parte.state, metadata: { ...meta, [VIGENCIA]: [...previas, ...marcas] } },
                  }),
                )
              }
            }
            yield* Effect.forEach(Object.keys(ctx.reasoningMap), finishReasoning)
            // Anthropic reports thinking blocks it removed before the model saw the
            // prompt. Prefix mismatches mean opencode changed history behind a signed
            // block; log them so the churn can be tracked down.
            const dropped = isRecord(value.providerMetadata?.anthropic)
              ? value.providerMetadata.anthropic.inputTransformations
              : undefined
            if (Array.isArray(dropped) && dropped.length > 0) {
              yield* Effect.logWarning("thinking blocks dropped by provider", {
                sessionID: ctx.sessionID,
                messageID: ctx.assistantMessage.id,
                model: ctx.model.id,
                transformations: JSON.stringify(dropped),
              })
            }
            const usage = Session.getUsage({
              model: ctx.model,
              usage: value.usage ?? new Usage({}),
              metadata: value.providerMetadata,
            })
            // Lazunox: el proveedor rechazó el formato del historial y la capa común lo reenvió con las herramientas como texto.
            const recuperado = HistorialSeguro.recuperacionDe(value.providerMetadata)
            // El texto de un resumen pasa a ser memoria del modelo. El aviso no forma parte de ella.
            if (recuperado && !ctx.assistantMessage.summary) {
              const now = Date.now()
              yield* session.updatePart({
                id: PartID.ascending(),
                messageID: ctx.assistantMessage.id,
                sessionID: ctx.assistantMessage.sessionID,
                type: "text",
                text: HistorialSeguro.textoAviso(recuperado),
                time: { start: now, end: now },
                metadata: { lazunox_historial: { partes: recuperado.partes } },
              })
            }
            ctx.assistantMessage.finish = value.reason
            ctx.assistantMessage.cost += usage.cost
            ctx.assistantMessage.tokens = usage.tokens
            yield* session.updatePart({
              id: PartID.ascending(),
              reason: value.reason,
              snapshot: final.hash,
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "step-finish",
              tokens: usage.tokens,
              cost: usage.cost,
            })
            yield* guardar()
            if (ctx.snapshot) {
              // Lazunox: la captura final de este paso se acaba de tomar; se comparan los dos árboles en vez de barrer otra vez.
              const patch = yield* snapshot.patchHasta(ctx.snapshot, final)
              if (patch.files.length) {
                yield* session.updatePart({
                  id: PartID.ascending(),
                  messageID: ctx.assistantMessage.id,
                  sessionID: ctx.sessionID,
                  type: "patch",
                  hash: patch.hash,
                  files: patch.files,
                })
              }
              ctx.snapshot = undefined
            }
            if (value.reason === "length" && SalidaCortada.activo()) yield* cerrarLlamadasCortadas()
            ctx.crudo = {}
            yield* summary
              .summarize({
                sessionID: ctx.sessionID,
                messageID: ctx.assistantMessage.parentID,
              })
              .pipe(Effect.ignore, Effect.forkIn(scope))
            yield* contarPaso(
              Presupuesto.tokensDelPaso(usage.tokens),
              value.reason === "tool-calls" || (value.reason === "length" && ctx.presupuesto?.cfg.continuar === true),
            )
            if (
              !ctx.assistantMessage.summary &&
              isOverflow({ cfg: yield* config.get(), tokens: usage.tokens, model: ctx.model })
            ) {
              ctx.needsCompaction = true
            }
            return
          }

          case "text-start":
            ctx.currentText = {
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "text",
              text: "",
              time: { start: Date.now() },
              metadata: value.providerMetadata,
            }
            yield* session.updatePart(ctx.currentText)
            return

          case "text-delta":
            if (!ctx.currentText) return
            if (ctx.avisoPedido && value.text.trim()) yield* avisarPedido()
            ctx.currentText.text += value.text
            if (value.providerMetadata) ctx.currentText.metadata = value.providerMetadata
            yield* session.updatePartDelta({
              sessionID: ctx.currentText.sessionID,
              messageID: ctx.currentText.messageID,
              partID: ctx.currentText.id,
              field: "text",
              delta: value.text,
            })
            // Lazunox (motor-18, J): texto repetido del asistente (se revisa cada ~500 caracteres nuevos; una vez por parte).
            if (Bucles.activo()) {
              const marca = bucleTexto.get(ctx.currentText.id) ?? { visto: 0, avisado: false }
              if (!marca.avisado && ctx.currentText.text.length - marca.visto >= 500) {
                marca.visto = ctx.currentText.text.length
                if (Bucles.textoRepetido(ctx.currentText.text)) {
                  marca.avisado = true
                  bucleTexto.set(ctx.currentText.id, marca)
                  const agent = yield* agents.get(ctx.assistantMessage.agent)
                  yield* permission
                    .ask({
                      permission: "doom_loop",
                      patterns: ["texto-repetido"],
                      sessionID: ctx.assistantMessage.sessionID,
                      metadata: { motivo: "texto-repetido" },
                      always: ["texto-repetido"],
                      ruleset: agent.permission,
                    })
                    .pipe(
                      Effect.catchIf(
                        (error) =>
                          error instanceof PermissionV1.DeniedError ||
                          error instanceof PermissionV1.RejectedError ||
                          error instanceof PermissionV1.CorrectedError,
                        () =>
                          Effect.fail(
                            new Error(
                              "La respuesta se detuvo porque estaba repitiendo lo mismo sin avanzar. Pide que continúe desde el último punto útil.",
                            ),
                          ),
                      ),
                    )
                }
              }
              bucleTexto.set(ctx.currentText.id, marca)
            }
            return

          case "text-end":
            if (!ctx.currentText) return
            // oxlint-disable-next-line no-self-assign -- reactivity trigger
            ctx.currentText.text = ctx.currentText.text
            ctx.currentText.text = (yield* plugin.trigger(
              "experimental.text.complete",
              {
                sessionID: ctx.sessionID,
                messageID: ctx.assistantMessage.id,
                partID: ctx.currentText.id,
              },
              { text: ctx.currentText.text },
            )).text
            {
              const end = Date.now()
              ctx.currentText.time = { start: ctx.currentText.time?.start ?? end, end }
            }
            if (value.providerMetadata) ctx.currentText.metadata = value.providerMetadata
            yield* session.updatePart(ctx.currentText)
            ctx.textoPaso += ctx.currentText.text
            ctx.currentText = undefined
            return

          case "finish":
            return
        }
      })

      // Lazunox: lo que siga en segundo plano (o acabara durante el paso) sí puede haber cambiado archivos mientras se esperaba.
      const enSegundoPlano = Effect.fnUntraced(function* () {
        const desde = Math.min(ctx.assistantMessage.time.created, inicio)
        if (ShellBackground.all().some((job) => job.running || (job.finishedAt ?? 0) >= desde)) return true
        return (yield* background.list()).some((job) => job.status === "running" || (job.completed_at ?? 0) >= desde)
      })

      const cleanup = Effect.fn("SessionProcessor.cleanup")(function* () {
        if (ctx.assistantMessage.error && largo(ctx.textoCortado) > largo(ctx.currentText))
          ctx.currentText = ctx.textoCortado
        ctx.textoCortado = undefined
        if (ctx.currentText) {
          const end = Date.now()
          ctx.currentText.time = { start: ctx.currentText.time?.start ?? end, end }
          yield* session.updatePart(ctx.currentText)
          ctx.currentText = undefined
        }

        for (const part of Object.values(ctx.reasoningMap)) {
          const end = Date.now()
          yield* session.updatePart({
            ...part,
            time: { start: part.time.start ?? end, end },
          })
        }
        ctx.reasoningMap = {}

        // Lazunox: solo se espera a lo que se ejecuta. Una llamada cuyos argumentos no terminaron de llegar nunca va a acabar.
        yield* Effect.forEach(
          Object.keys(ctx.toolcalls),
          Effect.fnUntraced(function* (toolCallID) {
            const match = yield* readToolCall(toolCallID)
            if (match?.part.state.status !== "running") return
            yield* Deferred.await(match.call.done).pipe(Effect.timeout("250 millis"), Effect.ignore)
          }),
          { concurrency: "unbounded" },
        )

        yield* cerrarLecturas
        yield* guardarLectura.withPermits(1)(
          Effect.gen(function* () {
            for (const toolCallID of Object.keys(ctx.toolcalls)) {
              const match = yield* readToolCall(toolCallID)
              // Detener pudo llegar entre guardar el resultado y retirar la llamada.
              if (!match || match.part.state.status === "completed" || match.part.state.status === "error") continue
              const part = match.part
              const end = Date.now()
              const metadata = "metadata" in part.state && isRecord(part.state.metadata) ? part.state.metadata : {}
              yield* session.updatePart({
                ...part,
                state: {
                  ...part.state,
                  status: "error",
                  error: "Tool execution aborted",
                  metadata: { ...metadata, interrupted: true },
                  time: { start: "time" in part.state ? part.state.time.start : end, end },
                },
              })
            }
            ctx.toolcalls = {}
          }),
        )
        vigencia.cerrar()
        origenes.clear()
        intervalos.clear()
        llamadas.clear()
        ctx.assistantMessage.time.completed = Math.max(Date.now(), ctx.assistantMessage.time.created)
        yield* guardar()

        // Lazunox: lo último, con todo lo recibido ya guardado. Comparar la carpeta lanza varios procesos de git y Detener los espera; con el
        // equipo sin memoria tardaron minutos. Si no se ejecutó ninguna herramienta no hay cambios del asistente que buscar.
        if (!ctx.ejecuto && !(yield* enSegundoPlano())) ctx.snapshot = undefined
        if (!ctx.snapshot) return
        const patch = yield* snapshot.patch(ctx.snapshot)
        ctx.snapshot = undefined
        if (!patch.files.length) return
        yield* session.updatePart({
          id: PartID.ascending(),
          messageID: ctx.assistantMessage.id,
          sessionID: ctx.sessionID,
          type: "patch",
          hash: patch.hash,
          files: patch.files,
        })
      })

      const halt = Effect.fn("SessionProcessor.halt")(function* (e: unknown) {
        yield* Effect.logError("process", {
          "session.id": input.sessionID,
          messageID: input.assistantMessage.id,
          error: errorMessage(e),
          stack: e instanceof Error ? e.stack : undefined,
        })
        const parsed = parse(e)
        // A fallback's stop predicate can bypass the retry policy's terminal error conversion.
        const quota = SessionRetry.isQuota(parsed) ? SessionRetry.retryable(parsed, ctx.model.providerID) : undefined
        const error = quota ? SessionRetry.terminalError(parsed, quota) : parsed
        if (SessionV1.ContextOverflowError.isInstance(error)) {
          if ((yield* config.get()).compaction?.auto === false && !ctx.assistantMessage.summary) {
            ctx.assistantMessage.error = error
            ctx.assistantMessage.finish = "error"
            yield* events.publish(Session.Event.Error, { sessionID: ctx.sessionID, error })
            yield* status.set(ctx.sessionID, { type: "idle" })
            return
          }
          ctx.needsCompaction = true
          yield* events.publish(Session.Event.Error, { sessionID: ctx.sessionID, error })
          return
        }
        ctx.assistantMessage.error = error
        if (ctx.assistantMessage.summary && input.recuperarResumen && (yield* input.recuperarResumen(error))) {
          // cleanup conserva el fallo en el historial. El diálogo sigue ocupado y puede responder.
          ctx.assistantMessage.finish = "error"
          return
        }
        yield* events.publish(Session.Event.Error, {
          sessionID: ctx.assistantMessage.sessionID,
          error: ctx.assistantMessage.error,
        })
        yield* status.set(ctx.sessionID, { type: "idle" })
      })

      const process = Effect.fn("SessionProcessor.process")(function* (streamInput: LLM.StreamInput) {
        yield* Effect.logInfo("process", {
          "session.id": input.sessionID,
          messageID: input.assistantMessage.id,
        })
        ctx.needsCompaction = false
        herramientas = streamInput.tools
        for (const herramienta of Object.values(herramientas)) {
          const ejecutar = herramienta.execute
          // Una bloqueada no hace nada y se reconoce por su propia función: envuelta, tres iguales pedirían un permiso que nadie espera.
          if (!ejecutar || estaBloqueada(herramienta)) continue
          herramienta.execute = (args, opciones) => {
            ctx.ejecuto = true
            return ejecutar(args, opciones)
          }
        }
        ctx.avisoPedido = yield* leerAvisoPedido()
        // Lazunox (7.18): huella de herramientas y sistema de esta petición, para explicar fallos de caché (solo en memoria).
        Uso.registrarHuella(
          String(ctx.assistantMessage.id),
          Uso.huellaDe({ system: streamInput.system, tools: streamInput.tools }),
        )
        ctx.agotado = undefined
        ctx.presupuesto = undefined
        {
          const cfg = Presupuesto.leer(
            (yield* session.get(ctx.sessionID).pipe(Effect.catch(() => Effect.succeed(undefined))))?.metadata,
          )
          if (cfg) ctx.presupuesto = { cfg, est: Presupuesto.estado(ctx.sessionID, cfg) }
        }
        ctx.shouldBreak = (yield* config.get()).experimental?.continue_loop_on_deny !== true

        // Lazunox (6.10): respaldos válidos (config GLOBAL, coste cero). Si ya hubo un cambio en este turno de la persona,
        // los pasos siguientes siguen con ese modelo y no hay un segundo cambio.
        let candidatos: Provider.Model[] = []
        let consentido = false
        let configurado = false
        const previo = input.respaldo ? Respaldo.modeloVigente(ctx.sessionID, streamInput.user.id) : undefined
        if (input.respaldo) {
          const r = yield* input.respaldo(ctx.model, {
            captura: Respaldo.hayCapturaControl(streamInput.visualHistory?.messages),
            vigente: previo,
          })
          const herramientas = Object.keys(streamInput.tools).length > 0
          candidatos = r.modelos.filter((m) => m.status !== "deprecated" && (!herramientas || m.capabilities.toolcall))
          consentido = r.otroProveedor
          configurado = r.configurado
        }
        // Lazunox (motor-respaldo): si este paso ya va con el respaldo del turno y falla, el error final lo dice («agotado»).
        let enRespaldo = false
        if (previo) {
          const cand = candidatos.find((m) => `${m.providerID}/${m.id}` === previo)
          if (cand && Respaldo.admitir(cand, ctx.model, consentido)) {
            ctx.model = cand
            ctx.assistantMessage.providerID = cand.providerID
            ctx.assistantMessage.modelID = cand.id
            streamInput = { ...streamInput, model: cand, freeOnly: true }
            enRespaldo = true
          }
          candidatos = []
        }

        return yield* Effect.gen(function* () {
          const budget = SessionRetry.budget()
          // Una herramienta puede haber modificado el proyecto incluso si el proveedor se corta antes del resultado.
          // Repetir todo el paso, también con otro modelo, podría ejecutar la misma operación una segunda vez.
          let herramientaEnviada = false
          let respuestaIniciada = false
          const herramientas = CorteRed.seguimiento()
          // Lazunox: la conexión se cortó cuando todas las herramientas del paso ya habían terminado. Sus resultados están guardados,
          // así que el turno sigue con ellos en la petición siguiente en vez de acabar en error. Nada se ejecuta otra vez.
          const recuperarCorte = Effect.fnUntraced(function* (e: unknown) {
            if (
              aborted ||
              ctx.blocked ||
              ctx.needsCompaction ||
              ctx.assistantMessage.summary ||
              !herramientas.completo() ||
              !CorteRed.continuar(ctx.sessionID, parse(e), ctx.model.providerID)
            )
              return yield* Effect.fail(e)
            yield* Effect.logWarning("corte de red tras las herramientas; el turno sigue", {
              "session.id": ctx.sessionID,
              messageID: ctx.assistantMessage.id,
              error: errorMessage(e),
            })
            // El paso ocurrió aunque no llegara su cierre. Su uso de tokens no se conoce y no se inventa.
            if (!herramientas.cerrado()) yield* contarPaso(0, true)
            ctx.assistantMessage.finish = "tool-calls"
            yield* cerrarPorPresupuesto()
          })
          const cerrarPorPresupuesto = Effect.fnUntraced(function* () {
            if (!ctx.agotado || !ctx.presupuesto) return
            yield* textoPresupuesto(
              Presupuesto.textoAgotado(ctx.presupuesto.est, ctx.presupuesto.cfg, ctx.agotado),
              "agotado",
            )
            ctx.assistantMessage.finish = "stop"
          })
          // Lazunox (motor-respaldo): con respaldo disponible, un intento que no da NINGUNA señal (texto, razonamiento o llamada) en
          // `esperaPrimeraRespuesta()` se corta como «sin respuesta» y pasa al respaldo. Solo antes de la primera señal del paso.
          const espera = Respaldo.esperaPrimeraRespuesta()
          const conVigia = <A, E, R>(flujo: Effect.Effect<A, E, R>, vigilar: boolean) =>
            vigilar
              ? flujo.pipe(
                  Effect.raceFirst(
                    (input.pausa ? input.pausa.plazo(espera) : Effect.sleep(espera)).pipe(
                      Effect.andThen(() =>
                        respuestaIniciada || herramientaEnviada
                          ? Effect.never
                          : Effect.fail(Respaldo.errorSinRespuesta(espera)),
                      ),
                    ),
                  ),
                )
              : flujo
          const intento = (parar: (e: SessionRetry.Err) => boolean, vigilar: boolean) =>
            Effect.gen(function* () {
              if (largo(ctx.currentText) > largo(ctx.textoCortado)) ctx.textoCortado = ctx.currentText
              ctx.currentText = undefined
              ctx.reasoningMap = {}
              herramientas.reiniciar()
              yield* status.set(ctx.sessionID, { type: "busy" })
              // Lazunox (3B): si el presupuesto ya estaba agotado, ni se llama al modelo.
              if (ctx.presupuesto) ctx.agotado = Presupuesto.agotada(ctx.presupuesto.est, ctx.presupuesto.cfg)
              let entrada = streamInput
              let continuaciones = 0
              let escrito = ""
              while (!ctx.agotado) {
                ctx.textoPaso = ""
                if (input.pausa) yield* input.pausa.esperar
                const medida = LatenciaMotor.abrir(entrada, ctx.assistantMessage)
                const flujo = llm.stream(medida ? { ...entrada, medida } : entrada).pipe(
                  Stream.tap((event) => {
                    medida?.evento(event, entrada.tools)
                    if (
                      event.type === "tool-input-start" ||
                      event.type === "tool-input-delta" ||
                      event.type === "tool-input-end" ||
                      ((event.type === "text-delta" || event.type === "reasoning-delta") && event.text.length > 0)
                    )
                      respuestaIniciada = true
                    if (event.type === "tool-call" || event.type === "tool-result" || event.type === "tool-error")
                      herramientaEnviada = true
                    herramientas.evento(event)
                    if (event.type === "step-finish") CorteRed.limpio(ctx.sessionID)
                    return input.pausa
                      ? Effect.andThen(input.pausa.esperar, () => handleEvent(event))
                      : handleEvent(event)
                  }),
                  Stream.takeUntil(() => ctx.needsCompaction || ctx.agotado !== undefined),
                  Stream.runDrain,
                )
                yield* conVigia(flujo, vigilar && !respuestaIniciada && !herramientaEnviada).pipe(LatenciaMotor.cerrar(medida))
                // Lazunox (3B, P11): respuesta cortada por longitud -> continuar (máx. 2) con un mensaje fijo.
                if (
                  !ctx.presupuesto?.cfg.continuar ||
                  ctx.assistantMessage.finish !== "length" ||
                  ctx.agotado ||
                  ctx.needsCompaction ||
                  ctx.assistantMessage.error ||
                  Object.keys(ctx.toolcalls).length > 0 ||
                  // Sin texto no hay de dónde seguir: el bucle vuelve a pedir el paso con el razonamiento ya guardado en la historia.
                  (SalidaCortada.activo() &&
                    !(ctx.textoPaso + ((ctx.currentText as SessionV1.TextPart | undefined)?.text ?? "")).trim()) ||
                  continuaciones >= Presupuesto.MAX_CONTINUACIONES
                )
                  break
                continuaciones++
                const abierto = ctx.currentText as SessionV1.TextPart | undefined
                if (abierto) {
                  const end = Date.now()
                  abierto.time = { start: abierto.time?.start ?? end, end }
                  yield* session.updatePart(abierto)
                  ctx.textoPaso += abierto.text
                  ctx.currentText = undefined
                }
                escrito += ctx.textoPaso
                entrada = {
                  ...streamInput,
                  messages: [
                    ...streamInput.messages,
                    ...(escrito ? [{ role: "assistant" as const, content: escrito }] : []),
                    { role: "user" as const, content: Presupuesto.MENSAJE_CONTINUACION },
                  ],
                }
              }
              yield* cerrarPorPresupuesto()
            }).pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) => Effect.fail(Cause.squash(cause)),
              ),
              Effect.retry(
                SessionRetry.policy({
                  provider: ctx.model.providerID,
                  parse,
                  budget,
                  stop: (error) => herramientaEnviada || parar(error),
                  set: (info) =>
                    status.set(ctx.sessionID, {
                      type: "retry",
                      attempt: info.attempt,
                      message: info.message,
                      action: info.action,
                      next: info.next,
                    }),
                }),
              ),
              Effect.catch(recuperarCorte),
            )
          // Solo una respuesta por turno. Agotar la cuota antes de responder no consume la lista de respaldos.
          // Con respaldo, la cuota y el «sin respuesta» no se reintentan con el mismo modelo: se pasa directamente al respaldo.
          const pasarYa = (e: SessionRetry.Err, provider: string) => Respaldo.esCuota(e, provider) || Respaldo.esSinRespuesta(e)
          yield* intento((e) => candidatos.length > 0 && pasarYa(e, ctx.model.providerID), candidatos.length > 0).pipe(
            Effect.catch((e) =>
              Effect.gen(function* () {
                if (aborted || herramientaEnviada || respuestaIniciada) return yield* Effect.fail(e)
                const original = ctx.model
                const motivo = Respaldo.motivoDe(parse(e), original.providerID)
                // Respaldo encendido pero sin candidato (o ya era el respaldo del turno): el error lo dice para que la app no mienta.
                if (!candidatos.length)
                  return yield* Effect.fail(
                    motivo && configurado
                      ? Respaldo.marcar(parse(e), enRespaldo ? "agotado" : "sin-candidatos", enRespaldo ? [ctx.model] : [])
                      : e,
                  )
                if (!motivo) return yield* Effect.fail(e)
                let ultimo = e
                const probados: Provider.Model[] = []
                let lentos = 0
                for (const otro of candidatos) {
                  if (!Respaldo.admitir(otro, original, consentido)) continue
                  if (Respaldo.enPausa(ctx.sessionID, otro)) continue
                  // El consentimiento permite un servicio alternativo, nunca redistribuir el turno a varios.
                  if (ctx.model.providerID !== original.providerID && otro.providerID !== ctx.model.providerID) continue
                  yield* Effect.logWarning("respaldo de modelo", {
                    "session.id": ctx.sessionID,
                    de: `${original.providerID}/${original.id}`,
                    a: `${otro.providerID}/${otro.id}`,
                    motivo,
                  })
                  ctx.model = otro
                  ctx.assistantMessage.providerID = otro.providerID
                  ctx.assistantMessage.modelID = otro.id
                  streamInput = { ...streamInput, model: otro, freeOnly: true }
                  probados.push(otro)
                  const result = yield* intento((er) => pasarYa(er, otro.providerID), true).pipe(
                    Effect.match({ onFailure: (error) => ({ error }), onSuccess: () => undefined }),
                  )
                  if (!result) {
                    if (ctx.assistantMessage.error) return
                    // El presupuesto venció antes de que este modelo contestara: el mensaje no es suyo y no hay cambio que anunciar.
                    if (ctx.agotado && !respuestaIniciada && !herramientaEnviada && !herramientas.cerrado()) {
                      ctx.model = original
                      ctx.assistantMessage.providerID = original.providerID
                      ctx.assistantMessage.modelID = original.id
                      return yield* guardar()
                    }
                    Respaldo.recordar(ctx.sessionID, streamInput.user.id, otro)
                    return yield* avisoRespaldo(original, otro, motivo)
                  }
                  ultimo = result.error
                  const error = parse(ultimo)
                  // Se sigue con el siguiente solo si este tampoco empezó a responder (cuota, caída o sin respuesta).
                  const causa = Respaldo.motivoDe(error, otro.providerID)
                  if (aborted || herramientaEnviada || respuestaIniciada || !causa) break
                  Respaldo.pausar(ctx.sessionID, otro, error)
                  if (causa !== "cuota" && ++lentos >= Respaldo.MAX_MODELOS) break
                }
                return yield* Effect.fail(
                  probados.length ? Respaldo.marcar(parse(ultimo), "agotado", probados) : parse(ultimo),
                )
              }),
            ),
            // Un resumen que el proveedor corta sin cerrar no cuenta. Sin error, el turno lo volvería a pedir una y otra vez.
            Effect.andThen(() =>
              ctx.assistantMessage.summary && !ctx.assistantMessage.finish && !ctx.assistantMessage.error && !ctx.agotado
                ? Effect.fail(new Error("El modelo cortó el resumen antes de terminarlo. La conversación quedó como estaba; vuelve a intentarlo."))
                : Effect.void,
            ),
            Effect.catch(halt),
            // Lazunox: cubre también la espera entre reintentos. Dentro del intento, cancelar ahí dejaba el mensaje cerrado sin decir nada.
            Effect.onInterrupt(() =>
              Effect.gen(function* () {
                aborted = true
                if (!ctx.assistantMessage.error) yield* halt(new DOMException("Aborted", "AbortError"))
              }),
            ),
            Effect.ensuring(cleanup().pipe(Effect.ensuring(cerrarLecturas))),
          )

          if (ctx.agotado) return "stop"
          if (ctx.needsCompaction) return "compact"
          if (ctx.blocked || ctx.assistantMessage.error) return "stop"
          return "continue"
        })
      })

      return {
        get message() {
          return ctx.assistantMessage
        },
        updateToolCall,
        vigencia,
        alEjecutar,
        alGuardarSalida,
        completeToolCall,
        process,
      } satisfies Handle
    })

    return Service.of({ create })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    Session.node,
    Config.node,
    Snapshot.node,
    Agent.node,
    LLM.node,
    Permission.node,
    Plugin.node,
    SessionSummary.node,
    SessionStatus.node,
    Image.node,
    EventV2Bridge.node,
    Database.node,
    BackgroundJob.node,
  ],
})

export * as SessionProcessor from "./processor"
