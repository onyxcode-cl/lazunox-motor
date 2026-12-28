import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Politica } from "@/permission/politica"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import path from "path"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import os from "os"
import { SessionID, MessageID, PartID } from "./schema"
import { MessageV2 } from "./message-v2"
import { isDeepStrictEqual } from "node:util"
import { EventV2 } from "@opencode-ai/core/event"
import { SessionRevert } from "./revert"
import { Session } from "./session"
import { Agent } from "../agent/agent"
import { Provider } from "@/provider/provider"
import { admiteAuxiliar, isFree } from "@/provider/free"

import { type Tool as AITool, tool, jsonSchema } from "ai"
import type { JSONSchema7 } from "@ai-sdk/provider"
import { SessionCompaction } from "./compaction"
import { SystemPrompt } from "./system"
import { Instruction } from "./instruction"
import { Plugin } from "../plugin"
import { MAX_STEPS_PROMPT } from "@opencode-ai/core/session/runner/max-steps"
import { ToolRegistry } from "@/tool/registry"
import { MCP } from "../mcp"
import { McpCatalog } from "../mcp/catalog"
import { McpElicitation } from "../mcp/elicitation"
import * as McpEspera from "../mcp/espera"
import { LSP } from "@/lsp/lsp"
import { ulid } from "ulid"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import * as Stream from "effect/Stream"
import { Command } from "../command"
import { pathToFileURL, fileURLToPath } from "url"
import { Config } from "@/config/config"
import { ConfigMarkdown } from "@/config/markdown"
import { SessionSummary } from "./summary"
import { NamedError } from "@opencode-ai/core/util/error"
import * as Respaldo from "./respaldo"
import { SessionProcessor } from "./processor"
import { Tool } from "@/tool/tool"
import { Permission } from "@/permission"
import { SessionStatus } from "./status"
import { LLM } from "./llm"
import { Shell } from "@opencode-ai/core/shell"
import { ShellID } from "@/tool/shell/id"
import { decodeOutput, preview } from "@/tool/shell"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { KeyedMutex } from "@opencode-ai/core/effect/keyed-mutex"
import { Truncate } from "@/tool/truncate"
import { Image } from "@/image/image"
import { decodeDataUrl } from "@/util/data-url"
import { Process } from "@/util/process"
import { Cause, Deferred, Effect, Exit, Fiber, Latch, Layer, Option, Schedule, Scope, Context, Schema, Types } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { TaskTool, type TaskPromptOps } from "@/tool/task"
import { LazunoxWake } from "@/tool/lazunox-wake"
import { Programadas } from "./programadas"
import { SessionRunState } from "./run-state"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Database } from "@opencode-ai/core/database/database"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { eq } from "drizzle-orm"
import { MessageTable, SessionTable } from "@opencode-ai/core/session/sql"
import { SessionReminders } from "./reminders"
import { CierreTurno } from "./cierre-turno"
import { Bucles } from "./bucles"
import { proximaEntrada } from "./proxima-entrada"
import { PedidoGuardado } from "./pedido-guardado"
import { vistaConfirmaciones } from "./confirmaciones"
import { Continuidad } from "./continuidad"
import { Parada } from "./parada"
import { DetenerPedidos } from "./detener-pedidos"
import { Detenido } from "./detenido"
import { ResumenDegradado } from "./resumen-degradado"
import { PedidosJuntos } from "./pedidos-juntos"
import { SoloGratis } from "./solo-gratis"
import { Afirmaciones } from "./afirmaciones"
import { ComprobacionCambio } from "./comprobacion-cambio"
import { Snapshot } from "@/snapshot"
import { terminarGrupo } from "@/util/grupo-procesos"
import { EvidenciaTurno } from "./evidencia-turno"
import { Todo } from "./todo"
import { finalTitle, tituloBreve } from "./title"
import { SessionTools } from "./tools"
import { Objetivo } from "./objetivo"
import { ObjetivoLocal } from "./objetivo-local"
import { Storage } from "@/storage/storage"
import * as Presupuesto from "./presupuesto"
import * as SalidaCortada from "./salida-cortada"
import { RespuestaVacia } from "./respuesta-vacia"
import { SessionProgreso } from "./progreso"
import { marcaModoPlan } from "./plan-modo"
import { ContextoMinimo } from "./contexto-minimo"
import { InstruccionesDiff } from "./instrucciones-diff"
import { VistazoCarpeta } from "./vistazo-carpeta"
import { sinEjecutar, ultimoPasoSinHerramientas } from "../agent/parcial"
import { AvisosCambios } from "./avisos-cambios"
import * as ExhaustividadExplore from "../agent/exhaustividad"
import { SessionTurnos } from "./turnos"
import { LLMEvent } from "@opencode-ai/llm"

// @ts-ignore
globalThis.AI_SDK_LOG_WARNINGS = false

const decodeMessageInfo = Schema.decodeUnknownExit(SessionV1.Info)
const decodeMessagePart = Schema.decodeUnknownExit(SessionV1.Part)
const MAX_MCP_RESOURCE_BLOB_BYTES = 10 * 1024 * 1024
const SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES = new Set([
  "application/pdf",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
])

const STRUCTURED_OUTPUT_DESCRIPTION = `Use this tool to return your final response in the requested structured format.

IMPORTANT:
- You MUST call this tool exactly once at the end of your response
- The input must be valid JSON matching the required schema
- Complete all necessary research and tool calls BEFORE calling this tool
- This tool provides your final answer - no further actions are taken after calling it`

const STRUCTURED_OUTPUT_SYSTEM_PROMPT = `IMPORTANT: The user has requested structured output. You MUST use the StructuredOutput tool to provide your final response. Do NOT respond with plain text - you MUST call the StructuredOutput tool with your answer formatted according to the schema.`

/** Archivos y tamaño que se miran al cerrar un turno para saber si cambió la lógica. */
const MAX_PARCHES = 20
const MAX_PARCHE_BYTES = 200_000
/** Lo que espera quien pulsa Detener a que conste en la base. El turno ya está interrumpido y la escritura sigue intentándolo. */
const PLAZO_PARADA = "2 seconds"
const ANTES_DE_ANOTAR = "10 millis"

/** Quién pidió detener. Lo automático (un límite, un relevo, un ayudante que se corta) no cuenta como decisión de la persona. */
export type MotivoParada = "persona" | "automatico"

const COMPACTACION_SIN_PROGRESO =
  "La compactación automática no avanza: después del resumen se repitieron las mismas acciones y el contexto volvió a llenarse. Se detuvo para no gastar cuota ni repetir herramientas. Reformula el pedido, divídelo o usa un modelo con más contexto."

/**
 * Firma de lo que hizo el asistente después del último resumen visible: herramientas (nombre y entrada) junto al pedido al que sirven. Repetir
 * porque la persona lo pide otra vez no es un bucle. Un reenvío automático conserva la identidad del pedido, así que no lo disimula.
 * `recientes` es el historial guardado desde el último pedido. El dueño de una acción sale de su mensaje padre: los ids los puede poner el
 * cliente y no siempre siguen el orden de llegada.
 */
function accionesTrasResumen(msgs: SessionV1.WithParts[], recientes: SessionV1.WithParts[]) {
  const pedido = recientes.find(Continuidad.pedidoReal)
  const turnos = new Set<string>(recientes.flatMap((m) => (m.info.role === "user" ? [m.info.id] : [])))
  const desde = msgs.findLastIndex((m) => m.info.role === "assistant" && m.info.summary === true)
  const acciones = (propias: boolean) =>
    msgs
      .slice(desde + 1)
      .filter((m) => m.info.role === "assistant" && (!propias || turnos.has(m.info.parentID)))
      .flatMap((m) => m.parts.flatMap((p) => (p.type === "tool" ? [[p.tool, p.state.input]] : [])))
  const propias = acciones(true)
  // Sin acciones propias cuentan las visibles, con otra etiqueta: sirven para notar que ni resumiendo cabe el pedido.
  const etiqueta = [pedido && Continuidad.identidad(pedido), propias.length > 0]
  return [etiqueta, ...(propias.length ? propias : acciones(false)).map((a) => [...etiqueta, a])].map((x) => JSON.stringify(x))
}

function mcpResourceBase64Size(value: string) {
  const trimmed = value.replace(/\s/g, "")
  const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding)
}

function formatMcpResourceBytes(value: number) {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${Math.ceil(value / 1024)} KB`
  return `${Math.ceil(value / (1024 * 1024))} MB`
}

export interface Interface {
  /** Detiene lo que esté en marcha. `persona` deja constancia de que lo detuvo ella, y sus trabajos de fondo ya no despiertan la sesión. */
  readonly cancel: (sessionID: SessionID, motivo?: MotivoParada) => Effect.Effect<void>
  /** Detiene solo ese turno. `false`: ya no era el que estaba en marcha y no se tocó nada. */
  readonly cancelarTurno: (sessionID: SessionID, turno: MessageID, motivo: MotivoParada) => Effect.Effect<boolean>
  /** Entrega el aviso de un trabajo de fondo. Vuelve cuando la decisión ya está guardada; si abre un turno, sigue por su cuenta. */
  readonly avisar: (input: AvisoInput) => Effect.Effect<AvisoRespuesta, AvisoAjenoError>
  /** Guarda el pedido y vuelve cuando ya está en disco, sin empezar a contestarlo. `turno` lo contesta. */
  readonly admitir: (input: PromptInput) => Effect.Effect<PedidoGuardado.Admitido, Image.Error>
  /** `admitir` y, después, su turno. */
  readonly prompt: (input: PromptInput) => Effect.Effect<SessionV1.WithParts, Image.Error>
  readonly loop: (input: LoopInput) => Effect.Effect<SessionV1.WithParts>
  readonly shell: (input: ShellInput) => Effect.Effect<SessionV1.WithParts, Session.BusyError>
  readonly command: (input: CommandInput) => Effect.Effect<SessionV1.WithParts, Image.Error>
  readonly resolvePromptParts: (template: string) => Effect.Effect<PromptInput["parts"]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionPrompt") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const status = yield* SessionStatus.Service
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const provider = yield* Provider.Service
    const processor = yield* SessionProcessor.Service
    const compaction = yield* SessionCompaction.Service
    const plugin = yield* Plugin.Service
    const commands = yield* Command.Service
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    const fsys = yield* FSUtil.Service
    const mcp = yield* MCP.Service
    const elicitation = yield* McpElicitation.Service
    const lsp = yield* LSP.Service
    const registry = yield* ToolRegistry.Service
    const truncate = yield* Truncate.Service
    const image = yield* Image.Service
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const scope = yield* Scope.Scope
    const instruction = yield* Instruction.Service
    const state = yield* SessionRunState.Service
    const revert = yield* SessionRevert.Service
    const summary = yield* SessionSummary.Service
    const sys = yield* SystemPrompt.Service
    const llm = yield* LLM.Service
    const events = yield* EventV2Bridge.Service
    const flags = yield* RuntimeFlags.Service
    const database = yield* Database.Service
    const todos = yield* Todo.Service
    const storage = yield* Storage.Service
    const snapshot = yield* Snapshot.Service
    const { db } = database
    const enCurso = Parada.registro()
    const detenidos = DetenerPedidos.crear({ database, sessions, todos, agents })
    /** Lo que un pedido escribe, sin nada lento dentro. Las notas no hacen fila y también pasan por aquí. */
    const escrituras = KeyedMutex.makeUnsafe<SessionID>()
    /** Lo escribe el agente, no la persona: un «sigue» suyo no retoma lo que ella detuvo. */
    const delAgente = (input: PromptInput, freeOnly: boolean) => {
      const parts = input.parts.map((p) =>
        p.type === "text" && !p.synthetic ? { ...p, metadata: { ...p.metadata, [Detenido.DE_AGENTE]: true } } : p,
      )
      return { ...input, parts: freeOnly ? [...parts, SoloGratis.marcador()] : parts }
    }
    const ops = Effect.fn("SessionPrompt.ops")(function* (freeOnly: boolean) {
      return {
        // Cortar a un ayudante no es que la persona lo detenga: si fue ella, consta en la conversación desde la que lo hizo.
        cancel: (sessionID: SessionID) => cancel(sessionID, "automatico"),
        resolvePromptParts: (template: string) => resolvePromptParts(template),
        // El mismo canal sirve para task, skills y avisos de ayudantes en segundo plano.
        prompt: (input: PromptInput) => prompt(delAgente(input, freeOnly)).pipe(Effect.catch(Effect.die)),
        admitir: (input: PromptInput) =>
          admitir(delAgente(input, freeOnly)).pipe(
            Effect.catch(Effect.die),
            Effect.map((admitido) => ({
              turno: admitido.turno.pipe(Effect.catch(Effect.die)),
              soltar: admitido.soltar ?? Effect.void,
            })),
          ),
      } satisfies TaskPromptOps
    })

    const cancel = Effect.fn("SessionPrompt.cancel")(function* (sessionID: SessionID, motivo: MotivoParada = "persona") {
      yield* Effect.logInfo("cancel", { "session.id": sessionID })
      LazunoxWake.markStopped(String(sessionID)) // Lazunox: un aviso de un trabajo anterior no reanuda una sesión detenida
      Programadas.borrarTodas(String(sessionID)) // Lazunox (7.12): Detener también borra las tareas programadas de la sesión (nada sigue solo)
      // Lazunox: Detener cierra los formularios MCP abiertos de la sesión (publica rejected/abort y contesta cancel al servidor).
      yield* elicitation.cancelSession(sessionID, "abort")
      yield* aparte(
        state.cancel(sessionID, motivo === "persona" ? () => anotarParada(enCurso.detener(sessionID)) : undefined),
      )
      // Lazunox (7.6): gancho de usuario `Interrupt` (informativo: ningún fallo suyo impide la detención).
      yield* plugin
        .trigger("session.interrupt", { sessionID: String(sessionID) }, {})
        .pipe(Effect.catchCause(() => Effect.void))
    })

    /** Sigue hasta el final aunque el cliente que lo pidió se vaya: una parada a medias no quedaría guardada. */
    const aparte = <A, E>(efecto: Effect.Effect<A, E>) =>
      Effect.flatMap(efecto.pipe(Effect.forkIn(scope, { startImmediately: true })), (fibra) => Fiber.join(fibra))

    /** La parada y los pedidos que deja sin efecto se guardan a la vez: nunca consta una cosa sin la otra. */
    const anotarYMarcar = Effect.fnUntraced(function* (marca: Parada.Marca) {
      const corte = yield* Parada.anotar(db, marca)
      return corte === undefined ? [] : yield* detenidos.marcar(marca, corte)
    })

    /** Un pedido o resumen nuevo puede adelantarse al reintento de la parada. Se llama dentro de su transacción. */
    const aplicarParadas = Effect.fnUntraced(function* (sessionID: SessionID) {
      const cambiados: SessionV1.Info[] = []
      for (const marca of enCurso.sinAnotar(sessionID)) {
        const corte = yield* Parada.corteDe(db, marca)
        if (corte !== undefined) cambiados.push(...(yield* detenidos.marcar(marca, corte)))
      }
      return cambiados
    })

    const ajustarCopias = (mensajes: readonly SessionV1.Info[]) =>
      detenidos.ajustarCopias(mensajes).pipe(
        Effect.catchCause((cause) => Effect.logWarning("no se pudieron ajustar las copias de un pedido", { cause })),
      )

    // Copiar o resumir manualmente no escribe un pedido nuevo. También aquí se respetan las
    // paradas pendientes y los mensajes borrados que antes autorizaban reanudar una tarea.
    const prepararHistorial = Effect.fnUntraced(function* (sessionID: SessionID) {
      const cambios = yield* db
        .transaction(
          () =>
            Effect.gen(function* () {
              const previos = yield* detenidos.deshacerRetomados(sessionID)
              return previos.concat(yield* aplicarParadas(sessionID))
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie)
      if (cambios.length) yield* ajustarCopias(cambios)
    })
    yield* sessions.antesDeCopiar(prepararHistorial)

    /** Guarda la parada por su cuenta y con insistencia: no puede fallar para quien detiene. Mientras falte, los avisos esperan. */
    const guardarParada = (marca: Parada.Marca) =>
      db
        .transaction(() => anotarYMarcar(marca), { behavior: "immediate" })
        .pipe(
          // Con la base bloqueada por otro proceso, SQLite para el motor entero hasta 5 s. Antes tiene que salir el corte hacia el proveedor.
          Effect.delay(ANTES_DE_ANOTAR),
          Effect.sandbox,
          Effect.tapError((cause) => Effect.logError("no se pudo anotar la parada", { sessionID: marca.sessionID, cause })),
          // Cada intento contra una base bloqueada vuelve a parar el motor, y la copia en disco ya vale: sin prisa.
          Effect.retry(Schedule.exponential("500 millis", 3).pipe(Schedule.either(Schedule.spaced("30 seconds")))),
          // Solo si se logró: si el motor se cierra antes, la copia en disco la anota al volver a abrir.
          Effect.tap(ajustarCopias),
          Effect.tap(() => Effect.sync(() => enCurso.anotada(marca))),
          Effect.forkIn(scope, { startImmediately: true }),
        )

    yield* Effect.forEach(enCurso.recuperar(), guardarParada, { discard: true })

    /** Quien detuvo recibe la confirmación con la parada ya guardada o, pasado `PLAZO_PARADA`, el aviso de que aún no consta. */
    const anotarParada = Effect.fnUntraced(function* (marca: Parada.Marca) {
      const escrita = yield* Fiber.await(yield* guardarParada(marca)).pipe(Effect.timeoutOption(PLAZO_PARADA))
      if (Option.isSome(escrita)) return
      yield* events.publish(Session.Event.Error, {
        sessionID: marca.sessionID,
        error: new NamedError.Unknown({
          message:
            "La tarea se detuvo, pero la base de datos está ocupada y todavía no se pudo guardar que la detuviste. Se sigue intentando.",
        }).toObject(),
      })
    })

    const cancelarTurno = Effect.fn("SessionPrompt.cancelarTurno")(function* (
      sessionID: SessionID,
      turno: MessageID,
      motivo: MotivoParada,
    ) {
      const trabajo = yield* state.current(sessionID)
      // Antes de leer el historial: lo que se registre después es más nuevo que `turno` y sigue en pie.
      const pendientes = yield* state.pending(sessionID)
      const abiertos = enCurso.de(sessionID).filter((p) => p.guardado)
      if (!trabajo) return false
      const recientes = yield* MessageV2.stream(sessionID, (m) => m.info.id === turno).pipe(
        Effect.provideService(Database.Service, database),
      )
      const pedido = recientes.at(-1)
      if (pedido?.info.id !== turno || pedido.info.role !== "user") return false
      // Un pedido que espera a que termine una orden manual todavía no está en marcha.
      if (trabajo.shell && !PedidoGuardado.orden(pedido)) return false
      const posteriores = recientes.slice(0, -1)
      // Las copias que deja una compactación son el mismo pedido. Un mensaje nuevo, una orden manual o un resumen a mano son otra cosa.
      const propio = (id: string | undefined) => id === turno || id === Continuidad.identidad(pedido)
      const nuevos = new Set<string>(posteriores.map((m) => m.info.id))
      // El turno pudo empezar leyendo el aviso de un ayudante y después incorporar el pedido que se detiene.
      // Su aviso ya está guardado. Los pedidos reales anteriores sí conservan el derecho a su respuesta.
      const previos = abiertos.filter((p) => p.origen !== undefined && p.guardado && !nuevos.has(p.guardado))
      if (pendientes.some((id) => !propio(id) && !nuevos.has(id) && !previos.some((p) => p.guardado === id))) return false
      const otro = posteriores.some(
        (m) =>
          (Continuidad.pedidoReal(m) && Continuidad.identidad(m) !== Continuidad.identidad(pedido)) ||
          PedidoGuardado.orden(m) ||
          (m.info.role === "user" && m.parts.some((p) => p.type === "compaction" && !p.auto)),
      )
      if (otro) return false
      const corte = pedido.info.time.created
      const marca = yield* Deferred.make<Parada.Marca | undefined>()
      // El resultado de un ayudante que lanzó este pedido, esté guardado o a medio guardar, queda en la conversación para el
      // siguiente turno, pero no abre uno por su cuenta. Se miran en el mismo paso que corta, para que ninguno se cuele.
      const avisos = () => enCurso.de(sessionID).filter((p) => p.origen !== undefined && (propio(p.origen) || previos.includes(p)))
      const cortar = state.cancelIf(sessionID, {
        work: trabajo.work,
        requests: pendientes.filter(propio),
        dependents: () => avisos().flatMap((p) => (p.guardado ? [p.guardado] : [])),
        onStop: () => {
          for (const p of abiertos) if (propio(p.guardado)) p.detenido = true
          for (const p of avisos()) p.sinTurno = true
          if (motivo === "persona") Deferred.doneUnsafe(marca, Effect.succeed(enCurso.marcar(sessionID, corte)))
        },
      })
      const anotar = Effect.flatMap(Deferred.await(marca), (m) => (m ? anotarParada(m) : Effect.void))
      const [detenido] = yield* aparte(
        Effect.all([cortar.pipe(Effect.ensuring(Deferred.succeed(marca, undefined))), anotar], { concurrency: "unbounded" }),
      )
      return detenido
    })

    const resolvePromptParts = Effect.fn("SessionPrompt.resolvePromptParts")(function* (template: string) {
      const ctx = yield* InstanceState.context
      const parts: Types.DeepMutable<PromptInput["parts"]> = [{ type: "text", text: template }]
      const files = ConfigMarkdown.files(template)
      const seen = new Set<string>()
      yield* Effect.forEach(
        files,
        Effect.fnUntraced(function* (match) {
          const name = match[1]
          if (!name) return
          if (seen.has(name)) return
          seen.add(name)

          const filepath = name.startsWith("~/")
            ? path.join(os.homedir(), name.slice(2))
            : path.resolve(ctx.worktree === "/" ? ctx.directory : ctx.worktree, name)

          const info = yield* fsys.stat(filepath).pipe(Effect.option)
          if (Option.isNone(info)) {
            const found = yield* agents.get(name)
            if (found) parts.push({ type: "agent", name: found.name })
            return
          }
          const stat = info.value
          parts.push({
            type: "file",
            url: pathToFileURL(filepath).href,
            filename: name,
            mime: stat.type === "Directory" ? "application/x-directory" : "text/plain",
          })
        }),
        { concurrency: "unbounded", discard: true },
      )
      return parts
    })

    const titulosEnCurso = yield* InstanceState.make(() => Effect.sync(() => new Set<SessionID>()))
    const title = Effect.fn("SessionPrompt.ensureTitle")(function* (input: {
      session: Session.Info
      history: SessionV1.WithParts[]
      providerID: ProviderV2.ID
      modelID: ModelV2.ID
    }) {
      if (input.session.parentID) return
      if (!Session.isDefaultTitle(input.session.title)) return

      const real = (m: SessionV1.WithParts) =>
        m.info.role === "user" && !m.parts.every((p) => "synthetic" in p && p.synthetic)
      const idx = input.history.findIndex(real)
      if (idx === -1) return
      if (input.history.filter(real).length !== 1) return

      const context = input.history.slice(0, idx + 1)
      const firstUser = context[idx]
      if (!firstUser || firstUser.info.role !== "user") return
      const firstInfo = firstUser.info

      const subtasks = firstUser.parts.filter((p): p is SessionV1.SubtaskPart => p.type === "subtask")
      const onlySubtasks = subtasks.length > 0 && firstUser.parts.every((p) => p.type === "subtask")

      const ag = yield* agents.get("title")
      if (!ag) return
      const principal = yield* provider.getModel(input.providerID, input.modelID)
      const fallback = firstUser.parts
        .flatMap((part) => (part.type === "text" && !part.synthetic && !part.ignored ? [part.text] : []))
        .join(" ")
      const guardar = Effect.fn("SessionPrompt.saveTitle")(function* (texto: string) {
        if (!texto) return
        const actual = yield* sessions.get(input.session.id)
        if (!Session.isDefaultTitle(actual.title)) return
        yield* sessions.setTitle({ sessionID: input.session.id, title: texto })
      })
      const gratis = isFree(principal.cost)
      const freeOnly = SoloGratis.activo(context) || SoloGratis.activo(input.history)
      if (freeOnly && !gratis) return
      // Una frase breve evita otra llamada al empezar. En pago conservamos cualquier selección de título o auxiliar.
      if (!ag.model && tituloBreve(fallback) && firstUser.parts.filter((p) => p.type !== "text" || !p.ignored).length === 1) {
        const cfg = yield* config.get()
        if (!cfg.small_model && (gratis || (!cfg.agent?.title && !cfg.small_model_por_servicio?.[input.providerID])))
          return yield* guardar(fallback.trim())
      }
      // Al recuperar una respuesta vacía o cerrar el plan, el bucle vuelve a su primer paso.
      // Solo la fibra que reservó el título puede soltarlo, también al interrumpirse o fallar.
      const pendientes = yield* InstanceState.get(titulosEnCurso)
      const id = input.session.id
      const reservado = yield* Effect.acquireRelease(
        Effect.sync(() => {
          if (pendientes.has(id)) return false
          pendientes.add(id)
          return true
        }),
        (propio) =>
          Effect.sync(() => {
            if (propio) pendientes.delete(id)
          }),
      )
      // El título puede haberse guardado desde que el bucle leyó la sesión.
      if (!reservado || !Session.isDefaultTitle((yield* sessions.get(id)).title)) return
      const candidato = ag.model
        ? yield* modeloDisponible(ag.model)
        : yield* provider.getSmallModel(input.providerID, input.modelID)
      const mdl = candidato && admiteAuxiliar(principal, candidato) ? candidato : principal
      const msgs = onlySubtasks
        ? [{ role: "user" as const, content: subtasks.map((p) => p.prompt).join("\n") }]
        : yield* MessageV2.toModelMessagesEffect(context, mdl)
      const text = yield* llm
        .stream({
          agent: ag,
          user: firstInfo,
          freeOnly,
          small: true,
          tools: {},
          model: mdl,
          sessionID: input.session.id,
          retries: 2,
          messages: msgs,
          system: [
            "Generate only the final conversation title in the language of the user's message. Return it inside <title>...</title>, with no reasoning or explanation.",
          ],
        })
        .pipe(
          Stream.filter(LLMEvent.is.textDelta),
          Stream.map((e) => e.text),
          Stream.mkString,
          Effect.orDie,
        )
      yield* guardar(finalTitle(text, fallback))
    }, Effect.scoped)

    const handleSubtask = Effect.fn("SessionPrompt.handleSubtask")(function* (input: {
      task: SessionV1.SubtaskPart
      model: Provider.Model
      lastUser: SessionV1.User
      sessionID: SessionID
      session: Session.Info
      msgs: SessionV1.WithParts[]
      ultimaFecha: number
    }) {
      const { task, model, lastUser, sessionID, session, msgs } = input
      const ctx = yield* InstanceState.context
      const freeOnly = SoloGratis.activo(msgs, lastUser.id)
      const promptOps = yield* ops(freeOnly)
      const { task: taskTool } = yield* registry.named()
      const taskModel = task.model ? yield* getModel(task.model.providerID, task.model.modelID, sessionID) : model
      const assistantMessage: SessionV1.Assistant = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        role: "assistant",
        parentID: lastUser.id,
        sessionID,
        mode: task.agent,
        agent: task.agent,
        variant: lastUser.model.variant,
        path: { cwd: ctx.directory, root: ctx.worktree },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: taskModel.id,
        providerID: taskModel.providerID,
        time: { created: MessageV2.despuesDe(input.ultimaFecha) },
      })
      let part: SessionV1.ToolPart = yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistantMessage.id,
        sessionID: assistantMessage.sessionID,
        type: "tool",
        callID: ulid(),
        tool: TaskTool.id,
        state: {
          status: "running",
          input: {
            prompt: task.prompt,
            description: task.description,
            subagent_type: task.agent,
            command: task.command,
          },
          time: { start: Date.now() },
        },
      })
      const taskArgs = {
        prompt: task.prompt,
        description: task.description,
        subagent_type: task.agent,
        command: task.command,
      }
      yield* plugin.trigger(
        "tool.execute.before",
        { tool: TaskTool.id, sessionID, callID: part.id },
        { args: taskArgs },
      )

      const taskAgent = yield* agents.get(task.agent)
      if (!taskAgent) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${task.agent}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID, error: error.toObject() })
        throw error
      }

      let error: Error | undefined
      const taskAbort = new AbortController()
      const result = yield* taskTool
        .execute(taskArgs, {
          // B3: el «padre» del ayudante es el agente de la conversación (el del mensaje de la persona), NO el agente de la subtarea.
          // Con `task.agent` el revisor se comparaba contra sí mismo (su `"*": deny` + las reglas de la sesión) y `tope del padre`
          // le cerraba todo; así se calcula igual que cuando el modelo lanza el ayudante con `task`.
          agent: lastUser.agent,
          messageID: assistantMessage.id,
          sessionID,
          abort: taskAbort.signal,
          callID: part.callID,
          extra: { bypassAgentCheck: true, promptOps },
          messages: msgs,
          metadata: (val: { title?: string; metadata?: Record<string, any> }) =>
            Effect.gen(function* () {
              part = yield* sessions.updatePart({
                ...part,
                type: "tool",
                state: { ...part.state, ...val },
              } satisfies SessionV1.ToolPart)
            }),
          ask: (req: any) =>
            permission
              .ask({
                ...req,
                sessionID,
                ...((e) => ({ ruleset: e.ruleset, efectivo: e }))(Permission.efectivo({ agent: taskAgent, session })),
              })
              .pipe(Effect.orDie),
        })
        .pipe(
          Effect.catchCause((cause) => {
            const defect = Cause.squash(cause)
            error = defect instanceof Error ? defect : new Error(String(defect))
            return Effect.logError("subtask execution failed", {
              error,
              agent: task.agent,
              description: task.description,
            })
          }),
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              taskAbort.abort()
              assistantMessage.finish = "tool-calls"
              assistantMessage.time.completed = Math.max(Date.now(), assistantMessage.time.created)
              yield* sessions.updateMessage(assistantMessage)
              if (part.state.status === "running") {
                yield* sessions.updatePart({
                  ...part,
                  state: {
                    status: "error",
                    error: "Cancelled",
                    time: { start: part.state.time.start, end: Date.now() },
                    metadata: part.state.metadata,
                    input: part.state.input,
                  },
                } satisfies SessionV1.ToolPart)
              }
            }),
          ),
        )

      const attachments = result?.attachments?.map((attachment) => ({
        ...attachment,
        id: PartID.ascending(),
        sessionID,
        messageID: assistantMessage.id,
      }))

      yield* plugin.trigger(
        "tool.execute.after",
        { tool: TaskTool.id, sessionID, callID: part.id, args: taskArgs },
        result,
      )

      assistantMessage.finish = "tool-calls"
      assistantMessage.time.completed = Math.max(Date.now(), assistantMessage.time.created)
      yield* sessions.updateMessage(assistantMessage)

      if (result && part.state.status === "running") {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "completed",
            input: part.state.input,
            title: result.title,
            metadata: result.metadata,
            output: result.output,
            attachments,
            time: { ...part.state.time, end: Date.now() },
          },
        } satisfies SessionV1.ToolPart)
      }

      if (!result) {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "error",
            error: error ? `Tool execution failed: ${error.message}` : "Tool execution failed",
            time: {
              start: part.state.status === "running" ? part.state.time.start : Date.now(),
              end: Date.now(),
            },
            metadata: part.state.status === "pending" ? undefined : part.state.metadata,
            input: part.state.input,
          },
        } satisfies SessionV1.ToolPart)
      }

      if (!task.command) return

      const summaryUserMsg: SessionV1.User = {
        id: MessageID.ascending(),
        sessionID,
        role: "user",
        time: { created: MessageV2.despuesDe(assistantMessage.time.created) },
        agent: lastUser.agent,
        model: lastUser.model,
      }
      yield* sessions.updateMessage(summaryUserMsg)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: summaryUserMsg.id,
        sessionID,
        type: "text",
        text: "Summarize the task tool output above and continue with your task.",
        synthetic: true,
        metadata: { [Detenido.SIGUE]: true, ...(freeOnly ? SoloGratis.marca : {}) },
      } satisfies SessionV1.TextPart)
    })

    // Una nota puede confirmar el mismo recorte mientras se preparan una orden o un mensaje.
    // Recordar solo las preparaciones solapadas de esa sesión y con esa misma marca.
    type Preparacion = { session: Session.Info; confirmada: boolean }
    const preparando = new Set<Preparacion>()
    const abrirPreparacion = (sessionID: SessionID) =>
      Effect.acquireRelease(
        sessions.get(sessionID).pipe(
          Effect.orDie,
          Effect.map((session): Preparacion => {
            const preparacion = { session, confirmada: false }
            if (session.revert) preparando.add(preparacion)
            return preparacion
          }),
          escrituras.withLock(sessionID),
        ),
        (preparacion) => Effect.sync(() => preparando.delete(preparacion)),
      )

    const sesionParaEscribir = Effect.fnUntraced(function* (preparacion: Preparacion) {
      const actual = yield* sessions.get(preparacion.session.id).pipe(Effect.orDie)
      if (!isDeepStrictEqual(actual.revert, preparacion.confirmada ? undefined : preparacion.session.revert))
        return yield* Effect.die(
          new PedidoGuardado.NoGuardadoError(
            "Cambió el recorte de la conversación. Revisa el historial e inténtalo de nuevo.",
            409,
          ),
        )
      return actual
    })

    const confirmarRecorte = Effect.fnUntraced(function* (preparacion: Preparacion) {
      const { id, revert: marca } = preparacion.session
      if (!marca || preparacion.confirmada) return
      for (const otra of preparando) {
        if (otra.session.id === id && isDeepStrictEqual(otra.session.revert, marca)) otra.confirmada = true
      }
      yield* revert.soltarReferencias(id)
    })

    // Una transacción puede fallar incluso al hacer COMMIT. Deshacer también el registro de Detener en memoria.
    const descartarRegistro = (sessionID: SessionID, pedido: Parada.EnCurso) =>
      Effect.sync(() => {
        if (!pedido.guardado) return
        for (const marca of enCurso.sinAnotar(sessionID)) marca.posteriores.delete(pedido.guardado)
        delete pedido.guardado
      })

    const shellImpl = Effect.fn("SessionPrompt.shellImpl")(function* (
      input: ShellInput,
      pedido: Parada.EnCurso,
      ready: Latch.Latch,
      parado: () => boolean,
    ) {
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const markReady = ready.open.pipe(Effect.asVoid)
          const { msg, part, cwd, creado, sh, args } = yield* Effect.gen(function* () {
            const ctx = yield* InstanceState.context
            // La preparación y las validaciones no confirman el recorte ni dejan una orden a medias.
            const preparacion = yield* abrirPreparacion(input.sessionID)
            const session = preparacion.session
            const agent = yield* agents.get(input.agent)
            if (!agent) {
              const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
              const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
              const error = new NamedError.Unknown({ message: `Agent not found: "${input.agent}".${hint}` })
              yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
              throw error
            }
            const denegada = (actual: Session.Info) =>
              Permission.capasActivas() &&
              Permission.decidir(Permission.efectivo({ agent, session: actual }), "bash", input.command).action === "deny"
            const rechazar = Effect.gen(function* () {
              const error = new NamedError.Unknown({
                message: "Bloqueado: un permiso `bash: deny` de la configuración o de la política de la organización lo impide.",
              })
              yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
              throw error
            })
            if (denegada(session)) return yield* rechazar
            const model = input.model ?? (yield* currentModel(input.sessionID, agent.model, false, session.revert))
            const cfg = yield* config.get()
            const sh = Shell.preferred(cfg.shell)
            const args = Shell.args(sh, input.command, ctx.directory)
            const cambios: SessionV1.Info[] = []
            const escribir = Effect.gen(function* () {
              // Ni una retransmisión ni un id ocupado pueden sobrescribir un mensaje o ejecutar dos veces la orden.
              if (input.messageID && (yield* mensajeGuardado(input.messageID))) return yield* Effect.die(PedidoGuardado.idOcupado())
              const actual = yield* sesionParaEscribir(preparacion)
              if (denegada(actual)) return
              if (actual.revert) {
                yield* revert.limpiarHistorial(actual)
                cambios.push(...(yield* detenidos.deshacerRetomados(input.sessionID)))
              }
              const userMsg: SessionV1.User = {
                id: input.messageID ?? MessageID.ascending(),
                sessionID: input.sessionID,
                time: {
                  created: Math.max(
                    MessageV2.despuesDe(yield* MessageV2.ultimaFecha(db, input.sessionID)),
                    yield* Parada.siguiente(db, input.sessionID, enCurso.porAnotar(input.sessionID)),
                  ),
                },
                role: "user",
                agent: input.agent,
                model,
              }
              yield* sessions.updateMessage(userMsg)
              const userPart: SessionV1.Part = {
                type: "text",
                id: PartID.ascending(),
                messageID: userMsg.id,
                sessionID: input.sessionID,
                text: PedidoGuardado.ORDEN,
                synthetic: true,
              }
              yield* sessions.updatePart(userPart)

              const msg: SessionV1.Assistant = {
                id: MessageID.ascending(),
                sessionID: input.sessionID,
                parentID: userMsg.id,
                mode: input.agent,
                agent: input.agent,
                cost: 0,
                path: { cwd: ctx.directory, root: ctx.worktree },
                time: { created: MessageV2.despuesDe(userMsg.time.created) },
                role: "assistant",
                tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                modelID: model.modelID,
                providerID: model.providerID,
              }
              yield* sessions.updateMessage(msg)
              const started = Date.now()
              const part: SessionV1.ToolPart = {
                type: "tool",
                id: PartID.ascending(),
                messageID: msg.id,
                sessionID: input.sessionID,
                tool: ShellID.ToolID,
                callID: ulid(),
                state: {
                  status: "running",
                  time: { start: started },
                  input: { command: input.command },
                },
              }
              yield* sessions.updatePart(part)
              enCurso.guardar(input.sessionID, pedido, userMsg.id)
              return { msg, part, cwd: ctx.directory, creado: userMsg.time.created, sh, args }
            })
            const orden = yield* EventV2.transaccionConAvisos(db, escribir).pipe(
              Effect.onError(() => descartarRegistro(input.sessionID, pedido)),
              Effect.orDie,
              Effect.tap((resultado) => (resultado ? confirmarRecorte(preparacion) : Effect.void)),
              (efecto) => revert.conCandado(input.sessionID, efecto),
              escrituras.withLock(input.sessionID),
            )
            if (!orden) return yield* rechazar
            if (cambios.length) yield* ajustarCopias(cambios)
            return orden
          }).pipe(Effect.scoped, Effect.ensuring(markReady))

          let output = ""
          let vista = ""
          let aborted = false
          let pid: number | undefined

          const finish = Effect.uninterruptible(
            Effect.gen(function* () {
              // Los topes de la herramienta: lo que lanza la persona también va al modelo. El texto entero queda en un archivo.
              const recorte = yield* truncate.output(output, { tool: ShellID.ToolID, direction: "tail" })
              const nota = aborted
                ? "\n\n" +
                  ["<metadata>", "User aborted the command" + (pid === undefined ? " before it started" : ""), "</metadata>"].join("\n")
                : ""
              const completed = Date.now()
              if (!msg.time.completed) {
                msg.time.completed = Math.max(completed, msg.time.created)
                yield* sessions.updateMessage(msg)
              }
              if (part.state.status === "running") {
                part.state = {
                  status: "completed",
                  time: { ...part.state.time, end: completed },
                  input: part.state.input,
                  title: "",
                  metadata: { output: vista + nota },
                  output: recorte.content + nota,
                }
                yield* sessions.updatePart(part)
              }
            }),
          )

          const exit = yield* restore(
            Effect.gen(function* () {
              // Quien detuvo mientras se preparaba esperaba a que quedara guardada: la interrupción aún viene y la orden no debe adelantarse.
              if (parado()) return yield* Effect.interrupt
              const shellEnv = yield* plugin.trigger(
                "shell.env",
                { cwd, sessionID: input.sessionID, callID: part.callID },
                { env: {} },
              )
              const cmd = ChildProcess.make(sh, args, {
                cwd,
                extendEnv: true,
                env: { ...shellEnv.env, TERM: "dumb" },
                stdin: "ignore",
                forceKillAfter: "3 seconds",
              })
              // Antes de lanzarlo, para que corra después de que el lanzador haya cerrado la shell.
              yield* Effect.addFinalizer((exit) =>
                Exit.isFailure(exit) && pid !== undefined ? terminarGrupo(pid) : Effect.void,
              )
              const handle = yield* spawner.spawn(cmd)
              pid = handle.pid
              yield* Stream.runForEach(decodeOutput(handle), (chunk) =>
                Effect.gen(function* () {
                  output += chunk
                  vista = preview(output)
                  if (part.state.status === "running") {
                    part.state.metadata = { output: vista }
                    yield* sessions.updatePart(part)
                  }
                }),
              )
              yield* handle.exitCode
            }).pipe(Effect.scoped, Effect.orDie),
          ).pipe(Effect.exit)

          if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause) && !Cause.hasDies(exit.cause)) {
            aborted = true
          }
          // Pudo detenerse antes de que existiera su mensaje: la parada se anotó sin él.
          const parada = aborted && pedido.detenido ? yield* guardarParada(enCurso.marcar(input.sessionID, creado)) : undefined
          yield* finish
          if (parada) yield* Fiber.await(parada).pipe(Effect.timeoutOption(PLAZO_PARADA))

          if (Exit.isFailure(exit) && !aborted && !Cause.hasInterruptsOnly(exit.cause)) {
            return yield* Effect.failCause(exit.cause)
          }

          return { info: msg, parts: [part] }
        }),
      )
    })

    const getModel = Effect.fn("SessionPrompt.getModel")(function* (
      providerID: ProviderV2.ID,
      modelID: ModelV2.ID,
      sessionID: SessionID,
    ) {
      const exit = yield* provider.getModel(providerID, modelID).pipe(Effect.exit)
      if (Exit.isSuccess(exit)) return exit.value
      const err = Cause.squash(exit.cause)
      if (Provider.ModelNotFoundError.isInstance(err)) {
        const hint = err.suggestions?.length ? ` Did you mean: ${err.suggestions.join(", ")}?` : ""
        yield* events.publish(Session.Event.Error, {
          sessionID,
          error: new NamedError.Unknown({
            message: `Model not found: ${err.providerID}/${err.modelID}.${hint}`,
          }).toObject(),
        })
      }
      return yield* Effect.die(err)
    })

    const storedModel = Effect.fnUntraced(function* (sessionID: SessionID, recorte?: Session.Info["revert"]) {
      const current = yield* db
        .select({ model: SessionTable.model })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      if (current?.model) {
        return {
          providerID: ProviderV2.ID.make(current.model.providerID),
          modelID: ModelV2.ID.make(current.model.id),
          ...(current.model.variant && current.model.variant !== "default" ? { variant: current.model.variant } : {}),
        }
      }
      // Se busca desde el final. La parte que va a reemplazarse todavía existe hasta confirmar la escritura.
      let visible = !recorte
      const match = yield* sessions
        .findMessage(sessionID, (m) => {
          if (m.info.id === recorte?.messageID) {
            visible = true
            if (!recorte.partID) return false
          }
          return visible && m.info.role === "user" && !!m.info.model
        })
        .pipe(Effect.orDie)
      if (Option.isSome(match) && match.value.info.role === "user") return match.value.info.model
    })

    const modeloDisponible = (model: SessionV1.User["model"]) =>
      provider
        .getModel(model.providerID, model.modelID)
        .pipe(Effect.catchIf(Provider.ModelNotFoundError.isInstance, () => Effect.succeed(undefined)))

    const supportedVariant = Effect.fnUntraced(function* (model: SessionV1.User["model"], variant?: string) {
      if (!variant || variant === "default") return
      const full = yield* modeloDisponible(model)
      return full?.variants && Object.hasOwn(full.variants, variant) ? variant : undefined
    })

    // Una preferencia del proyecto no equivale a que la persona haya elegido gastar saldo.
    const modeloConfigurado = Effect.fnUntraced(function* (
      base: SessionV1.User["model"],
      preferido?: SessionV1.User["model"],
    ) {
      if (!preferido || (base.modelID === preferido.modelID && base.providerID === preferido.providerID)) return base
      const principal = yield* modeloDisponible(base)
      if (!principal) return isFree((yield* modeloDisponible(preferido))?.cost) ? preferido : base
      if (!isFree(principal.cost)) return preferido
      return admiteAuxiliar(principal, yield* modeloDisponible(preferido)) ? preferido : base
    })

    const currentModel = Effect.fnUntraced(function* (
      sessionID: SessionID,
      preferido?: SessionV1.User["model"],
      freeOnly = false,
      recorte?: Session.Info["revert"],
    ) {
      // Una sesión derivada puede tener historial con modelo, aunque aún falte el campo de la sesión.
      const previo: SessionV1.User["model"] | undefined = yield* storedModel(sessionID, recorte)
      if (!previo) return preferido ?? (yield* provider.defaultModel(freeOnly).pipe(Effect.orDie))
      const model = yield* modeloConfigurado(previo, preferido)
      return { ...model, variant: yield* supportedVariant(model, model.variant) }
    })

    const createUserMessage = Effect.fn("SessionPrompt.createUserMessage")(function* (
      input: PromptInput,
      pedido: Parada.EnCurso,
    ) {
      const preparacion = yield* abrirPreparacion(input.sessionID)
      const current = preparacion.session
      const agentName = input.agent
      const ag = agentName ? yield* agents.get(agentName) : yield* agents.defaultInfo()
      if (!ag) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        // Lazunox (7.20): si el agente existe pero la política de la organización lo niega, el mensaje lo dice.
        const bloqueado = agentName !== undefined && Politica.agenteDenegado(agentName)
        const error = new NamedError.Unknown({
          message: bloqueado
            ? `El agente "${agentName}" no está disponible: ${Politica.descripcion()}`
            : `Agent not found: "${agentName}".${hint}`,
        })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }

      // An explicit model without a variant resets the session to automatic.
      const model: SessionV1.User["model"] =
        input.model ?? (yield* currentModel(input.sessionID, ag.model, SoloGratis.marcado(input.parts), current.revert))
      const same = ag.model && model.providerID === ag.model.providerID && model.modelID === ag.model.modelID
      const variant = input.variant ?? model.variant ?? (same ? yield* supportedVariant(model, ag.variant) : undefined)

      const info: SessionV1.User = {
        id: input.messageID ?? MessageID.ascending(),
        role: "user",
        sessionID: input.sessionID,
        time: { created: Date.now() },
        tools: input.tools,
        agent: ag.name,
        model: {
          providerID: model.providerID,
          modelID: model.modelID,
          variant,
        },
        system: input.system,
        format: input.format,
        noReply: input.noReply === true ? true : undefined,
      }

      yield* Effect.addFinalizer(() => instruction.clear(info.id))

      type Draft<T> = T extends SessionV1.Part ? Omit<T, "id"> & { id?: string } : never
      const assign = (part: Draft<SessionV1.Part>): SessionV1.Part => ({
        ...part,
        id: part.id ? PartID.make(part.id) : PartID.ascending(),
      })

      const resolvePart: (part: PromptInput["parts"][number]) => Effect.Effect<Draft<SessionV1.Part>[]> = Effect.fn(
        "SessionPrompt.resolveUserPart",
      )(function* (part) {
        if (part.type === "file") {
          if (part.source?.type === "resource") {
            const { clientName, uri } = part.source
            yield* Effect.logInfo("mcp resource", { clientName, uri, mime: part.mime })
            const pieces: Draft<SessionV1.Part>[] = [
              {
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Reading MCP resource: ${part.filename} (${uri})`,
              },
            ]
            const exit = yield* mcp.readResource(clientName, uri).pipe(Effect.exit)
            if (Exit.isSuccess(exit)) {
              const content = exit.value
              if (!content) throw new Error(`Resource not found: ${clientName}/${uri}`)
              const items = Array.isArray(content.contents) ? content.contents : [content.contents]
              for (const c of items) {
                if (!c || typeof c !== "object") continue
                if ("text" in c && typeof c.text === "string" && c.text) {
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: c.text,
                  })
                } else if ("blob" in c && typeof c.blob === "string" && c.blob) {
                  const mime = "mimeType" in c && typeof c.mimeType === "string" ? c.mimeType : part.mime
                  const filename = "uri" in c && typeof c.uri === "string" ? c.uri : part.filename
                  const size = mcpResourceBase64Size(c.blob)
                  if (!SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES.has(mime)) {
                    pieces.push({
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `[Binary MCP resource omitted: ${filename ?? uri} (${mime}, ${formatMcpResourceBytes(size)}) is not a supported attachment type]`,
                    })
                    continue
                  }
                  if (size > MAX_MCP_RESOURCE_BLOB_BYTES) {
                    pieces.push({
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `[Binary MCP resource omitted: ${filename ?? uri} (${mime}, ${formatMcpResourceBytes(size)}) exceeds ${formatMcpResourceBytes(MAX_MCP_RESOURCE_BLOB_BYTES)}]`,
                    })
                    continue
                  }
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `[Binary MCP resource attached: ${filename ?? uri} (${mime})]`,
                  })
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "file",
                    mime,
                    filename,
                    url: `data:${mime};base64,${c.blob}`,
                  })
                }
              }
            } else {
              const error = Cause.squash(exit.cause)
              yield* Effect.logError("failed to read MCP resource", { error, clientName, uri })
              const message = error instanceof Error ? error.message : String(error)
              pieces.push({
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Failed to read MCP resource ${part.filename}: ${message}`,
              })
            }
            return pieces
          }
          const url = new URL(part.url)
          switch (url.protocol) {
            case "data:":
              if (part.mime === "text/plain") {
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify({ filePath: part.filename })}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: decodeDataUrl(part.url),
                  },
                  { ...part, messageID: info.id, sessionID: input.sessionID },
                ]
              }
              break
            case "file:": {
              yield* Effect.logInfo("file", { mime: part.mime })
              const filepath = fileURLToPath(part.url)
              const mime = (yield* fsys.isDir(filepath)) ? "application/x-directory" : part.mime

              const { read } = yield* registry.named()
              const execRead = (args: Parameters<typeof read.execute>[0], extra?: Tool.Context["extra"]) => {
                const controller = new AbortController()
                return read
                  .execute(args, {
                    sessionID: input.sessionID,
                    abort: controller.signal,
                    agent: input.agent!,
                    messageID: info.id,
                    extra: { bypassCwdCheck: true, ...extra },
                    messages: [],
                    metadata: () => Effect.void,
                    ask: () => Effect.void,
                  })
                  .pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())))
              }

              if (mime === "text/plain") {
                let offset: number | undefined
                let limit: number | undefined
                const range = { start: url.searchParams.get("start"), end: url.searchParams.get("end") }
                if (range.start != null) {
                  const filePathURI = part.url.split("?")[0]
                  let start = parseInt(range.start)
                  let end = range.end ? parseInt(range.end) : undefined
                  if (start === end) {
                    const symbols = yield* lsp.documentSymbol(filePathURI).pipe(Effect.catch(() => Effect.succeed([])))
                    for (const symbol of symbols) {
                      let r: LSP.Range | undefined
                      if ("range" in symbol) r = symbol.range
                      else if ("location" in symbol) r = symbol.location.range
                      if (r?.start?.line && r?.start?.line === start) {
                        start = r.start.line
                        end = r?.end?.line ?? start
                        break
                      }
                    }
                  }
                  offset = Math.max(start, 1)
                  if (end) limit = end - (offset - 1)
                }
                const args = { filePath: filepath, offset, limit }
                const pieces: Draft<SessionV1.Part>[] = [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                ]
                const exit = yield* provider.getModel(info.model.providerID, info.model.modelID).pipe(
                  Effect.flatMap((mdl) => execRead(args, { model: mdl })),
                  Effect.exit,
                )
                if (Exit.isSuccess(exit)) {
                  const result = exit.value
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: result.output,
                  })
                  if (result.attachments?.length) {
                    pieces.push(
                      ...result.attachments.map((a) => ({
                        ...a,
                        synthetic: true,
                        filename: a.filename ?? part.filename,
                        messageID: info.id,
                        sessionID: input.sessionID,
                      })),
                    )
                  } else {
                    pieces.push({ ...part, mime, messageID: info.id, sessionID: input.sessionID })
                  }
                } else {
                  const error = Cause.squash(exit.cause)
                  yield* Effect.logError("failed to read file", { error, filepath })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* events.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                  })
                }
                return pieces
              }

              if (mime === "application/x-directory") {
                const args = { filePath: filepath }
                const exit = yield* execRead(args).pipe(Effect.exit)
                if (Exit.isFailure(exit)) {
                  const error = Cause.squash(exit.cause)
                  yield* Effect.logError("failed to read directory", { error, filepath })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* events.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  return [
                    {
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                    },
                  ]
                }
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: exit.value.output,
                  },
                  { ...part, mime, messageID: info.id, sessionID: input.sessionID },
                ]
              }

              return [
                {
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "text",
                  synthetic: true,
                  text: `Called the Read tool with the following input: {"filePath":"${filepath}"}`,
                },
                {
                  id: part.id,
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "file",
                  url:
                    `data:${mime};base64,` +
                    Buffer.from(yield* fsys.readFile(filepath).pipe(Effect.catch(Effect.die))).toString("base64"),
                  mime,
                  filename: part.filename!,
                  source: part.source,
                },
              ]
            }
          }
        }

        if (part.type === "agent") {
          const perm = Permission.evaluate("task", part.name, ag.permission)
          const hint = perm.action === "deny" ? " . Invoked by user; guaranteed to exist." : ""
          return [
            { ...part, messageID: info.id, sessionID: input.sessionID },
            {
              messageID: info.id,
              sessionID: input.sessionID,
              type: "text",
              synthetic: true,
              text:
                " Use the above message and context to generate a prompt and call the task tool with subagent: " +
                part.name +
                hint,
            },
          ]
        }

        return [{ ...part, messageID: info.id, sessionID: input.sessionID }]
      })

      const freeOnly = SoloGratis.marcado(input.parts)
      const resolvedParts = yield* Effect.forEach(
        input.parts,
        (part) =>
          part.type === "file"
            ? resolvePart(part).pipe(
                Effect.catchDefect((cause) => Effect.die(PedidoGuardado.adjuntoIlegible(part.filename, cause))),
              )
            : resolvePart(part),
        { concurrency: "unbounded" },
      ).pipe(
        Effect.map((x) => x.flat().map(assign)),
        Effect.timeoutOrElse({
          duration: PedidoGuardado.PLAZO_ADJUNTOS,
          orElse: () => Effect.die(PedidoGuardado.adjuntosTarde()),
        }),
      )

      yield* plugin.trigger(
        "chat.message",
        {
          sessionID: input.sessionID,
          agent: input.agent,
          model: input.model,
          messageID: input.messageID,
          variant: input.variant,
        },
        { message: info, parts: resolvedParts },
      ).pipe(
        Effect.timeoutOrElse({
          duration: PedidoGuardado.PLAZO_COMPLEMENTOS,
          orElse: () => Effect.die(PedidoGuardado.complementosTarde()),
        }),
      )
      // Un complemento puede reescribir las partes de texto, pero nunca levantar el límite elegido.
      if (freeOnly && !SoloGratis.marcado(resolvedParts))
        resolvedParts.push(assign({ ...SoloGratis.marcador(), sessionID: input.sessionID, messageID: info.id }))

      const parts = yield* Effect.forEach(resolvedParts, (part) =>
        part.type === "file" && part.mime.startsWith("image/")
          ? image.normalize(part).pipe(
              Effect.catchIf(
                (error) => error instanceof Image.ResizerUnavailableError,
                () => Effect.succeed(part),
              ),
            )
          : Effect.succeed(part),
      )

      const parsed = decodeMessageInfo(info, { errors: "all", propertyOrder: "original" })
      if (Exit.isFailure(parsed)) {
        yield* Effect.logError("invalid user message before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          agent: info.agent,
          model: info.model,
          cause: Cause.pretty(parsed.cause),
        })
      }
      for (const [index, part] of parts.entries()) {
        const p = decodeMessagePart(part, { errors: "all", propertyOrder: "original" })
        if (Exit.isSuccess(p)) continue
        yield* Effect.logError("invalid user part before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          partID: part.id,
          partType: part.type,
          index,
          cause: Cause.pretty(p.cause),
          part,
        })
      }

      const permission = Object.entries(input.tools ?? {}).map(
        ([tool, enabled]): PermissionV1.Rule => ({ permission: tool, action: enabled ? "allow" : "deny", pattern: "*" }),
      )

      // Los adjuntos y los complementos pueden tardar. El pedido ocupa el lugar del momento en que se guarda, detrás de todo lo que ya
      // hay: con la hora de llegada quedaría delante de una compactación empezada entretanto, que lo daría por resumido sin haberlo visto.
      // Idea adaptada de OpenCode v2.6.7, packages/core/src/session/inbox.ts (MIT): el sitio se decide al entregar, no al recibir.
      // Todo en una transacción: una caída no puede dejar el pedido sin una parte ni con los permisos del anterior.
      const cambiados: SessionV1.Info[] = []
      const escribir = Effect.gen(function* () {
        // Un reenvío simultáneo pudo guardarlo mientras se preparaba este.
        if (input.messageID && (yield* mensajeGuardado(input.messageID))) return
        const actual = yield* sesionParaEscribir(preparacion)
        if (actual.revert) yield* revert.limpiarHistorial(actual)
        cambiados.push(...(yield* detenidos.deshacerRetomados(input.sessionID)))
        // Lo que se detuvo antes de escribir este deja de ser una orden antes de que el modelo lea los dos juntos.
        cambiados.push(...(yield* aplicarParadas(input.sessionID)))
        // El trabajo pudo consultar su turno antes de Detener. Al guardar el aviso cuentan también las paradas aún en memoria.
        if (pedido.origen !== undefined && !input.noReply && !pedido.sinTurno) {
          const origen = { sessionID: input.sessionID, turno: MessageID.make(pedido.origen) }
          const estado = yield* Parada.situacion(db, input.sessionID, origen, enCurso.sinAnotar(input.sessionID))
          if (estado === "detenido") pedido.sinTurno = true
        }
        const ultima = yield* MessageV2.ultimaFecha(db, input.sessionID)
        const guardado: SessionV1.User = {
          ...info,
          time: {
            ...info.time,
            created: Math.max(
              MessageV2.despuesDe(ultima),
              yield* Parada.siguiente(db, input.sessionID, enCurso.porAnotar(input.sessionID)),
            ),
          },
        }
        if (
          actual.agent !== info.agent ||
          actual.model?.providerID !== info.model.providerID ||
          actual.model?.id !== info.model.modelID ||
          (actual.model?.variant === "default" ? undefined : actual.model?.variant) !== info.model.variant
        ) {
          yield* sessions.setAgentModel({
            sessionID: input.sessionID,
            agent: info.agent,
            model: {
              id: info.model.modelID,
              providerID: info.model.providerID,
              variant: info.model.variant ?? "default",
            },
            time: info.time.created,
          })
        }
        yield* sessions.updateMessage(guardado)
        for (const part of parts) yield* sessions.updatePart(part)
        yield* sessions.touch(input.sessionID)
        if (permission.length > 0) yield* sessions.setPermission({ sessionID: input.sessionID, permission })
        enCurso.guardar(input.sessionID, pedido, guardado.id)
        // La persona detuvo mientras se preparaba: cuando se anotó la parada este mensaje aún no existía.
        if (pedido.detenido) {
          yield* Parada.cortar(db, input.sessionID, guardado.time.created)
          if (!guardado.noReply)
            yield* sessions.updatePart(
              assign({
                messageID: info.id,
                sessionID: input.sessionID,
                ...Detenido.marca({ tipo: "pedido", hora: pedido.hora ?? Date.now() }),
              }),
            )
          return guardado
        }
        if (!guardado.noReply && Detenido.retoma(input.parts)) {
          const retomado = yield* detenidos.retomar(
            input.sessionID,
            guardado.id,
            input.parts.some((p) => p.type === "text" && !p.ignored && Detenido.senalaLoDetenido(p.text)),
          )
          cambiados.push(...retomado.cambiados)
          if (retomado.texto) {
            const parte = assign({
              messageID: info.id,
              sessionID: input.sessionID,
              type: "text",
              synthetic: true,
              text: `La persona retoma con este mensaje el pedido que había detenido:\n\n${retomado.texto}`,
              metadata: { [Detenido.RETOMADO]: true },
            })
            yield* sessions.updatePart(parte)
            parts.push(parte)
          }
          if (retomado.ejecutado) {
            const parte = assign({
              messageID: info.id,
              sessionID: input.sessionID,
              type: "text",
              synthetic: true,
              text: retomado.ejecutado,
              metadata: { [ResumenDegradado.EJECUTADO]: true },
            })
            yield* sessions.updatePart(parte)
            parts.push(parte)
          }
        }
        return guardado
      })
      const guardado = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // Lazunox: tras «restaurar solo el código» el modelo recibe UNA vez la lista de archivos que cambiaron de estado.
          const nota = yield* revert.consumirNota(input.sessionID)
          if (nota)
            parts.push(
              assign({
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                text: nota,
                synthetic: true,
                metadata: { [Detenido.ESTADO]: true },
              }),
            )

          const confirmado = yield* EventV2.transaccionConAvisos(db, restore(escribir)).pipe(
            Effect.onError(() => descartarRegistro(input.sessionID, pedido)),
            Effect.catchTag("SqlError", Effect.die),
            Effect.onExit((exit) =>
              nota && !(Exit.isSuccess(exit) && exit.value) ? revert.guardarNota(input.sessionID, nota) : Effect.void,
            ),
          )
          if (confirmado) yield* confirmarRecorte(preparacion)
          return confirmado
        }),
      ).pipe((efecto) => revert.conCandado(input.sessionID, efecto), escrituras.withLock(input.sessionID))
      // Antes de que el modelo lea nada: lo que se retoma puede nombrar su copia.
      yield* ajustarCopias(cambiados)

      return guardado && { info: guardado, parts }
    }, Effect.scoped)

    const mensajeGuardado = (messageID: MessageID) =>
      db
        .select({ sessionID: MessageTable.session_id, data: MessageTable.data })
        .from(MessageTable)
        .where(eq(MessageTable.id, messageID))
        .get()
        .pipe(Effect.orDie)

    const enOrden = PedidoGuardado.cola()
    /**
     * Detenciones que había al llegar cada pedido con id del cliente que aún no se contestó. Un reenvío hereda las del original: si la
     * persona lo detuvo entretanto, sigue detenido.
     */
    const llegadas = new Map<MessageID, number>()
    const DETENIDO = -1

    const responder = (sessionID: SessionID, messageID: MessageID, real: boolean, stops: number, pedido: Parada.EnCurso) =>
      Effect.suspend(() =>
        state.ensureRunning(
          sessionID,
          lastAssistant(sessionID),
          runLoop(sessionID),
          // Lazunox: solo un pedido real obliga a otra vuelta si el turno en curso ya no llega a leerlo.
          { id: real ? messageID : undefined, stops: pedido.detenido ? DETENIDO : stops },
        ),
      ).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              if (!llegadas.has(messageID)) return
              if (pedido.detenido || (yield* state.stops(sessionID, lastAssistant(sessionID))) > stops) {
                llegadas.set(messageID, DETENIDO)
                return
              }
              llegadas.delete(messageID)
            }),
          ),
          Effect.flatMap((result) => {
            if (!real || (result.info.role === "assistant" && result.info.parentID === messageID))
              return Effect.succeed(result)
            // Lazunox: el turno pudo seguir con otros pedidos. Cada quien recibe la respuesta que cubre el suyo.
            return MessageV2.stream(sessionID, (msg) => msg.info.id === messageID).pipe(
              Effect.provideService(Database.Service, database),
              Effect.map((recientes) => PedidosJuntos.respuesta(recientes.toReversed(), messageID) ?? result),
            )
          }),
          Effect.ensuring(Effect.sync(() => enCurso.cerrar(sessionID, pedido))),
        )

    const historialDeReenvio = Effect.fn("SessionPrompt.historialDeReenvio")(function* (
      sessionID: SessionID,
      messageID: MessageID,
    ) {
      const resuelto = (mensajes: SessionV1.WithParts[]) =>
        !PedidoGuardado.pendientes(mensajes).some((m) => m.info.id === messageID)
      const grupo = yield* MessageV2.turnoGuardado({ sessionID, messageID }).pipe(
        Effect.provideService(Database.Service, database),
      )
      // El propio turno basta para las notas y las respuestas directas, incluso si hay mensajes intercalados.
      if (grupo.length && resuelto(grupo)) return grupo
      // Sin hijos que puedan quedar fuera de la página, una respuesta posterior también puede probar
      // que se atendió este pedido. La ausencia del usuario o de la respuesta nunca prueba lo contrario.
      if (grupo.length === 1) {
        const recientes = yield* sessions.messages({ sessionID, limit: 50 }).pipe(Effect.orDie)
        if (recientes.some((m) => m.info.id === messageID && m.info.role === "user") && resuelto(recientes))
          return recientes
      }
      return yield* sessions.messages({ sessionID }).pipe(Effect.orDie)
    })

    /**
     * El cliente repite un envío porque no llegó la confirmación. Vale lo que se guardó la primera vez. Solo se contesta si ningún turno lo
     * empezó: con trabajo ya hecho, volver a pedirlo podría repetir acciones. Lo que la persona detuvo sigue detenido tras un reinicio.
     */
    const repetido = Effect.fn("SessionPrompt.repetido")(function* (
      sessionID: SessionID,
      messageID: MessageID,
      stops: number,
      pedido: Parada.EnCurso,
    ) {
      const fila = yield* mensajeGuardado(messageID)
      if (!fila) return
      if (fila.sessionID !== sessionID || fila.data.role !== "user")
        return yield* Effect.die(PedidoGuardado.idOcupado())
      const historial = yield* historialDeReenvio(sessionID, messageID)
      const mensaje = historial.find((m) => m.info.id === messageID)
      if (!mensaje) return
      if (PedidoGuardado.pendientes(historial).some((m) => m.info.id === messageID)) {
        const detenido = (yield* Parada.situacion(db, sessionID, { sessionID, turno: messageID })) === "detenido"
        const llegada = detenido ? DETENIDO : (llegadas.get(messageID) ?? stops)
        llegadas.set(messageID, llegada)
        yield* state.register(sessionID, { id: messageID, stops: llegada })
        return {
          mensaje,
          turno: responder(sessionID, messageID, true, llegada, pedido),
          soltar: Effect.sync(() => enCurso.cerrar(sessionID, pedido)),
        }
      }
      llegadas.delete(messageID)
      enCurso.cerrar(sessionID, pedido)
      const respuesta = historial.findLast((m) => m.info.role === "assistant" && m.info.parentID === messageID)
      return { mensaje, turno: Effect.succeed(respuesta ?? mensaje) }
    })

    const admitir: Interface["admitir"] = Effect.fn("SessionPrompt.admitir")(function* (input: PromptInput) {
      // Lazunox: un Detener posterior a este punto también detiene este pedido, aunque aún se esté guardando. Se guarda igual, para no
      // perder lo escrito, y no se contesta.
      const pedido = enCurso.abrir(input.sessionID)
      // Solo el motor escribe texto sintético: ese aviso queda ligado al pedido que lanzó su trabajo desde que entra.
      const real = input.parts.some((part) => !(part.type === "text" && part.synthetic === true))
      const origen = input.parts
        .flatMap((part) => (part.type === "text" && part.synthetic === true ? [part.metadata?.[LazunoxWake.PIDE_TURNO]] : []))
        .find((turno) => typeof turno === "string")
      if (!real && typeof origen === "string") pedido.origen = origen
      const stops = yield* state.stops(input.sessionID, lastAssistant(input.sessionID))
      const guardar = Effect.gen(function* () {
        const previo = input.messageID ? yield* repetido(input.sessionID, input.messageID, stops, pedido) : undefined
        if (previo) return previo
        // El resultado de un ayudante no lo escribe la persona, pero tampoco puede quedarse sin leer si llega con el turno cerrándose.
        const vuelta = real || pedido.origen !== undefined
        // Lazunox (3A): si la persona escribe (algo que no sea texto sintético), el objetivo de la sesión se reevalúa desde cero.
        if (real) Objetivo.personaEscribio(String(input.sessionID), MessageID.ascending())
        const mensaje = yield* createUserMessage(input, pedido)
        if (!mensaje) {
          const otro = input.messageID && (yield* repetido(input.sessionID, input.messageID, stops, pedido))
          return otro || (yield* Effect.die(PedidoGuardado.idOcupado()))
        }
        if (input.noReply === true || pedido.sinTurno) {
          enCurso.cerrar(input.sessionID, pedido)
          return { mensaje, turno: Effect.succeed(mensaje) }
        }
        // Cuenta como pendiente desde que está guardado: el turno en curso puede leerlo antes de que pida su vuelta.
        yield* state.register(input.sessionID, { id: vuelta ? mensaje.info.id : undefined, stops })
        // Sin id del cliente no hay reenvío posible que recordar.
        if (input.messageID) llegadas.set(input.messageID, stops)
        return {
          mensaje,
          turno: Effect.suspend(() =>
            pedido.sinTurno
              ? Effect.succeed(mensaje)
              : Effect.andThen(
                  real ? state.interruptRetry(input.sessionID) : Effect.void,
                  responder(input.sessionID, mensaje.info.id, vuelta, stops, pedido),
                ),
          ),
          soltar: Effect.sync(() => enCurso.cerrar(input.sessionID, pedido)),
        }
      })
      // Una nota no espera su turno: la puede mandar un complemento mientras prepara el pedido que ocupa la fila. Sí comparte `escrituras`.
      return yield* (input.noReply === true ? guardar : enOrden(input.sessionID, guardar)).pipe(
        Effect.onError(() => Effect.sync(() => enCurso.cerrar(input.sessionID, pedido))),
      )
    })

    /** Si quien esperaba se va entre el guardado y su turno, el pedido deja de contar como en curso. */
    const contestar = <E, R>(admitido: Effect.Effect<PedidoGuardado.Admitido, E, R>) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.flatMap(restore(admitido), ({ turno, soltar }) => restore(turno).pipe(Effect.ensuring(soltar ?? Effect.void))),
      )

    const prompt: (input: PromptInput) => Effect.Effect<SessionV1.WithParts, Image.Error> = Effect.fn(
      "SessionPrompt.prompt",
    )(function* (input: PromptInput) {
      return yield* contestar(admitir(input))
    })

    /**
     * Decide y guarda en un solo paso qué se hace con el aviso de un trabajo de fondo. Dentro de la transacción no puede colarse ni una parada
     * ni otra entrega; el candado de `revert` impide que se deshaga la conversación entre medias. Comparte `escrituras` con los pedidos.
     */
    const avisar: Interface["avisar"] = Effect.fn("SessionPrompt.avisar")(function* (input: AvisoInput) {
      const { sessionID, aviso } = input
      const propio = enCurso.abrir(sessionID)
      const stops = yield* state.stops(sessionID, lastAssistant(sessionID))
      const cerrar = Effect.sync(() => enCurso.cerrar(sessionID, propio))
      const decidir = Effect.gen(function* () {
        // La persona acaba de detener y aún no consta qué: puede ser el turno de este aviso.
        const sesiones = yield* Parada.cadena(db, aviso.sessionID)
        if (sesiones.some((id) => enCurso.porAnotar(id) !== undefined))
          return { estado: "espera" as const, motivo: "ocupada" as const }
        const repetidos = yield* Parada.entregados(db, sessionID, aviso.ids)
        if (aviso.ids.every((id) => repetidos.includes(id))) return { estado: "repetido" as const }
        if (repetidos.length > 0) return { estado: "espera" as const, motivo: "parcial" as const, repetidos }
        // Escribir aquí borraría los mensajes que la persona aún puede recuperar.
        if ((yield* sessions.get(sessionID).pipe(Effect.orDie)).revert)
          return { estado: "espera" as const, motivo: "revertida" as const }
        const origen = aviso.turno
          ? yield* Parada.situacion(db, sessionID, { sessionID: aviso.sessionID, turno: aviso.turno })
          : "borrado"
        if (origen === "ajeno") return yield* new AvisoAjenoError({ sessionID, origen: aviso.sessionID })
        if (origen === "vivo" && !propio.detenido) return { estado: "turno" as const }
        // Dentro de un turno en marcha, el modelo tomaría la nota por otro pedido de la persona.
        const ocupada =
          (yield* state.pending(sessionID)).length > 0 ||
          enCurso.de(sessionID).some((pedido) => pedido !== propio && pedido.guardado) ||
          Exit.isFailure(yield* state.assertNotBusy(sessionID).pipe(Effect.exit))
        if (ocupada) return { estado: "espera" as const, motivo: "ocupada" as const }
        return { estado: "nota" as const, motivo: origen === "borrado" ? ("turno_borrado" as const) : ("detenido" as const) }
      })
      const guardar = Effect.gen(function* () {
        const decision = yield* decidir
        if (decision.estado === "repetido" || decision.estado === "espera") return decision
        const nota = decision.estado === "nota"
        const gratis = SoloGratis.marcado(input.parts) || (yield* SoloGratis.enSesion(sessions, sessionID))
        const previo = Option.getOrUndefined(yield* sessions.findMessage(sessionID, (m) => Continuidad.pedidoReal(m) || Detenido.es(m)).pipe(Effect.orDie))
        const anterior = previo?.info.role === "user" ? previo.info : undefined
        const agente = input.agent ?? anterior?.agent ?? (yield* agents.defaultInfo()).name
        const modelo: SessionV1.User["model"] = input.model ?? anterior?.model ?? (yield* currentModel(sessionID))
        const ultimo = yield* MessageV2.ultimaFecha(db, sessionID)
        const info: SessionV1.User = {
          ...Continuidad.contrato(anterior),
          format: undefined,
          ...(input.system === undefined ? {} : { system: input.system }),
          id: MessageID.ascending(),
          sessionID,
          role: "user",
          noReply: nota ? true : undefined,
          // La nota va pegada a lo último que hay: un pedido que se esté preparando tiene que quedar detrás de ella.
          time: {
            created: nota
              ? Math.max(ultimo, Date.now() - 1)
              : Math.max(MessageV2.despuesDe(ultimo), yield* Parada.siguiente(db, sessionID, enCurso.porAnotar(sessionID))),
          },
          agent: agente,
          model: {
            providerID: modelo.providerID,
            modelID: modelo.modelID,
            variant: input.variant ?? modelo.variant,
          },
        }
        const textos = nota
          ? [
              aviso.nota ?? {
                text: input.parts.map((part) => part.text).join("\n\n"),
                metadata: { ...input.parts[0]?.metadata, note: true },
              },
            ]
          : input.parts
        const parts = textos.map(
          (texto): SessionV1.TextPart => ({
            id: PartID.ascending(),
            messageID: info.id,
            sessionID,
            type: "text",
            text: texto.text,
            ...("synthetic" in texto && texto.synthetic ? { synthetic: true } : {}),
            ...(texto.metadata ? { metadata: { ...texto.metadata } } : {}),
          }),
        )
        yield* sessions.updateMessage(info)
        for (const part of parts) yield* sessions.updatePart(part)
        // El aviso no es una elección nueva de la persona: si su último pedido era solo gratis, este turno y lo que siga también.
        if (gratis) yield* sessions.updatePart({ id: PartID.ascending(), messageID: info.id, sessionID, ...SoloGratis.marcador() })
        yield* Parada.anotarEntrega(db, sessionID, aviso.ids, info.id)
        yield* sessions.touch(sessionID)
        enCurso.guardar(sessionID, propio, info.id)
        return { ...decision, messageID: info.id }
      })
      const turno = (messageID: MessageID) =>
        Effect.suspend(() =>
          state.ensureRunning(
            sessionID,
            lastAssistant(sessionID),
            // Si la persona empezó a deshacer antes de que arrancara, manda lo deshecho.
            revert
              .conCandado(sessionID, sessions.get(sessionID).pipe(Effect.orDie))
              .pipe(Effect.flatMap((session) => (session.revert ? lastAssistant(sessionID) : runLoop(sessionID)))),
            { id: messageID, stops: propio.detenido ? DETENIDO : stops },
          ),
        )
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logError("aviso failed", { sessionID, cause }).pipe(
                Effect.andThen(
                  events.publish(Session.Event.Error, {
                    sessionID,
                    error: new NamedError.Unknown({ message: Cause.pretty(cause) }).toObject(),
                  }),
                ),
              ),
            ),
            Effect.ensuring(cerrar),
          )
      const entrega = Effect.gen(function* () {
        const decision = yield* revert
          .conCandado(sessionID, db.transaction(() => guardar, { behavior: "immediate" }))
          .pipe(escrituras.withLock(sessionID), Effect.catchTag("SqlError", Effect.die))
        if (decision.estado !== "turno") return decision
        yield* state.register(sessionID, { id: decision.messageID, stops })
        yield* turno(decision.messageID).pipe(Effect.forkIn(scope, { startImmediately: true }))
        return decision
      }).pipe(Effect.onExit((exit) => (Exit.isSuccess(exit) && exit.value.estado === "turno" ? Effect.void : cerrar)))
      // Aparte de quien lo pide: si el cliente se va a mitad, un aviso ya guardado no se queda sin su turno.
      return yield* Fiber.join(yield* entrega.pipe(Effect.forkIn(scope, { startImmediately: true })))
    })

    const lastAssistant = Effect.fnUntraced(function* (sessionID: SessionID) {
      const match = yield* sessions.findMessage(sessionID, "assistant").pipe(Effect.orDie)
      if (Option.isSome(match)) return match.value
      const msgs = yield* sessions.messages({ sessionID, limit: 1 }).pipe(Effect.orDie)
      if (msgs.length > 0) return msgs[0]
      throw new Error("Impossible")
    })


    // ------------------------------------------------------------------------------------------ Lazunox (3A): modo objetivo + gancho Stop
    const MAX_CONTINUACIONES_GANCHO = 5
    const MAX_RAZON_GANCHO = 2000

    const mensajeSintetico = Effect.fn("SessionPrompt.mensajeSintetico")(function* (
      sessionID: SessionID,
      lastUser: SessionV1.User,
      asistente: SessionV1.Assistant,
      text: string,
      metadata: Record<string, unknown>,
    ) {
      const gratis = yield* SoloGratis.enSesion(sessions, sessionID)
      const info = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        sessionID,
        time: { created: MessageV2.despuesDe(asistente.time.created) },
        agent: lastUser.agent,
        model: lastUser.model,
        ...Continuidad.contrato(lastUser),
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: info.id,
        sessionID,
        type: "text",
        text,
        synthetic: true,
        metadata: gratis ? { ...metadata, ...SoloGratis.marca } : metadata,
      })
    })

    const fallarRespuesta = Effect.fnUntraced(function* (
      asistente: SessionV1.Assistant,
      error: NonNullable<SessionV1.Assistant["error"]>,
    ) {
      asistente.error = error
      yield* sessions.updateMessage(asistente)
      yield* events.publish(Session.Event.Error, { sessionID: asistente.sessionID, error })
    })

    /**
     * El agente gastó sus pasos y la última respuesta no cerró el pedido. Se dice en vez de terminar en silencio. Si hay texto, un ayudante o un
     * objetivo en marcha lo entregan tal cual: quien los espera ya sabe que llegaron a su límite.
     */
    const cerrarSinPasos = Effect.fn("SessionPrompt.cerrarSinPasos")(function* (
      session: Session.Info,
      asistente: SessionV1.Assistant,
      parts: SessionV1.Part[],
      estructurada = false,
    ) {
      if (estructurada || !parts.some(RespuestaVacia.visibleText)) {
        const message = RespuestaVacia.ERROR_SIN_PASOS
        return yield* fallarRespuesta(
          asistente,
          estructurada
            ? new SessionV1.StructuredOutputError({ message, retries: 0 }).toObject()
            : new NamedError.Unknown({ message }).toObject(),
        )
      }
      if (session.parentID !== undefined || Objetivo.activo(String(session.id))) return
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: asistente.id,
        sessionID: asistente.sessionID,
        type: "text",
        text: "\n\n" + RespuestaVacia.NOTA_SIN_PASOS,
        metadata: { [RespuestaVacia.MARCA]: "sin-pasos" },
      })
    })

    const avisarFalloPlan = (asistente: SessionV1.Assistant) =>
      sessions.updatePart({
        id: PartID.ascending(),
        messageID: asistente.id,
        sessionID: asistente.sessionID,
        type: "text",
        text: "\n\n" + SessionReminders.AVISO_FALLO,
        metadata: { lazunox_verificacion: "fallida" },
      })

    const anotarObjetivo = Effect.fn("SessionPrompt.anotarObjetivo")(function* (
      asistente: SessionV1.Assistant,
      text: string,
      estado: string,
    ) {
      if (!text) return
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: asistente.id,
        sessionID: asistente.sessionID,
        type: "text",
        text,
        metadata: { lazunox_objetivo: estado },
      })
    })

    /** Corre `verificar` con la herramienta shell DEL MISMO agente y con las mismas reglas de permiso (como `todowrite`, 2D). */
    const correrVerificacion = Effect.fn("SessionPrompt.correrVerificacion")(function* (input: {
      session: Session.Info
      lastUser: SessionV1.User
      asistente: SessionV1.Assistant
      msgs: SessionV1.WithParts[]
      comando: string
    }) {
      const { session, lastUser, asistente, msgs } = input
      const agent = yield* agents.get(lastUser.agent)
      if (!agent) return { corrio: false as const, motivo: "el agente de la sesión ya no existe" }
      const model = yield* getModel(lastUser.model.providerID, lastUser.model.modelID, session.id).pipe(Effect.orDie)
      const disponibles = yield* registry.tools({
        modelID: ModelV2.ID.make(model.api.id),
        providerID: model.providerID,
        agent,
        permission: session.permission,
      })
      const shell = disponibles.find((t) => t.id === ShellID.ToolID)
      if (!shell) return { corrio: false as const, motivo: "el agente no tiene la herramienta shell para correr la comprobación" }
      let negado = false
      const ctx: Tool.Context = {
        sessionID: session.id,
        abort: new AbortController().signal,
        messageID: asistente.id,
        agent: agent.name,
        extra: {
          model,
          bypassAgentCheck: false,
          soloLectura:
            agent.name === "revisor" ||
            (flags.lazunoxPlan && (agent.name === "plan" || marcaModoPlan(session.permission))),
        },
        messages: msgs,
        metadata: () => Effect.void,
        ask: (req) =>
          permission
            .ask({
              ...req,
              metadata: { ...req.metadata, lazunox_agente: agent.name, lazunox_objetivo: "verificar" },
              sessionID: session.id,
              ...((e) => ({ ruleset: e.ruleset, efectivo: e }))(
                Permission.efectivo({
                  agent,
                  session,
                  cola: flags.lazunoxPlan && agent.name === "plan" ? [agent.permission.filter((rule) => rule.permission === "edit")] : [],
                }),
              ),
            })
            .pipe(
              Effect.tapError(() => Effect.sync(() => void (negado = true))),
              Effect.orDie,
            ),
      }
      const exit = yield* shell.execute({ command: input.comando }, ctx).pipe(Effect.exit)
      if (Exit.isFailure(exit)) {
        return {
          corrio: false as const,
          motivo: negado
            ? "se negó el permiso para correr la comprobación"
            : `la comprobación no pudo ejecutarse: ${Cause.pretty(exit.cause).slice(0, 300)}`,
        }
      }
      const codigo = (exit.value.metadata as { exit?: number | null }).exit ?? null
      return { corrio: true as const, codigo, salida: exit.value.output }
    })

    /** Juez del mismo proveedor. Recibe contadores y nunca la salida de las herramientas. */
    const juzgar = Effect.fn("SessionPrompt.juzgarObjetivo")(function* (input: {
      session: Session.Info
      lastUser: SessionV1.User
      msgs: SessionV1.WithParts[]
      condicion: string
      evidencia: EvidenciaTurno.Resumen
    }) {
      const ag = (yield* agents.get("title")) ?? (yield* agents.get(input.lastUser.agent))
      if (!ag) return "sigue" as const
      const { providerID, modelID } = input.lastUser.model
      // El juez ve la conversación: solo un modelo pequeño del MISMO proveedor que eligió la persona (un `small_model` de otro proveedor
      // mandaría el texto a un servicio distinto); si no hay, el modelo de la propia sesión.
      // Copilot puede ofrecer un modelo utilitario reservado a títulos. El juez conserva el modelo
      // elegido en la sesión, también cuando su tarifa es gratuita.
      const pequeno = providerID.includes("github-copilot")
        ? undefined
        : yield* provider.getSmallModel(providerID, modelID)
      const mdl =
        pequeno && pequeno.providerID === providerID
          ? pequeno
          : yield* provider.getModel(providerID, modelID).pipe(Effect.orDie)
      const { pedido, respuesta } = Objetivo.extraerParaJuez(input.msgs)
      const texto = yield* llm
        .stream({
          // Los complementos también consultan el nombre del agente para clasificar las solicitudes.
          agent: { ...ag, name: "juez-objetivo", prompt: Objetivo.promptJuez(input.evidencia) },
          user: { ...input.lastUser, system: undefined },
          freeOnly: SoloGratis.activo(input.msgs, input.lastUser.id),
          system: [],
          small: true,
          tools: {},
          model: mdl,
          sessionID: input.session.id,
          retries: 1,
          messages: [{ role: "user", content: Objetivo.entradaJuez({ condicion: input.condicion, pedido, respuesta }) }],
        })
        .pipe(
          Stream.filter(LLMEvent.is.textDelta),
          Stream.map((e) => e.text),
          Stream.mkString,
          Effect.catchCause(() => Effect.succeed("")),
        )
      return Objetivo.leerVeredicto(texto)
    })

    const puedeEjecutar = (agent: Agent.Info, session: Session.Info, lastUser: SessionV1.User, directory: string) =>
      lastUser.tools?.[ShellID.ToolID] !== false &&
      !Permission.disabled([ShellID.ToolID], Permission.efectivo({ agent, session, directory })).has(ShellID.ToolID)

    /** Lee un parche entre dos instantáneas, una sola vez por ejecución del bucle. */
    const lectorParches = Effect.fnUntraced(function* (memoria: ComprobacionCambio.Leidos, pedido: string | undefined) {
      const ctx = yield* InstanceState.context
      const leidos = memoria.de(pedido)
      const raiz = ctx.worktree === "/" ? ctx.directory : ctx.worktree
      return (desde: string, hasta: string, archivo: string) =>
        Effect.gen(function* () {
          const clave = [desde, hasta, archivo].join("\n")
          const previo = leidos.get(clave)
          if (previo) return previo
          const relativo = path.relative(raiz, archivo).replaceAll("\\", "/")
          const diff = yield* snapshot.fileDiff(desde, hasta, relativo, MAX_PARCHE_BYTES)
          if (!diff.fallo) leidos.set(clave, diff)
          return diff
        })
    })
    type LectorParches = Effect.Success<ReturnType<typeof lectorParches>>

    const leerParches = Effect.fnUntraced(function* (
      porLeer: ReturnType<typeof ComprobacionCambio.porResolver>,
      leer: LectorParches,
    ) {
      const pares = yield* Effect.forEach(
        porLeer,
        (c) =>
          leer(c.desde, c.hasta, c.archivo).pipe(
            Effect.map(({ patch }) => [ComprobacionCambio.clave(c.messageID, c.archivo), patch] as const),
          ),
        { concurrency: 4 },
      )
      return new Map(pares.filter(([, patch]) => patch))
    })

    /**
     * Pide comprobar un cambio de lógica junto al resultado que lo dejó ver, antes de que el modelo redacte la respuesta final. No añade turnos
     * ni mensajes. Si después sigue faltando, decide `comprobarCierre`.
     */
    const anotarComprobacion = Effect.fn("SessionPrompt.anotarComprobacion")(function* (input: {
      session: Session.Info
      agent: Agent.Info
      lastUser: SessionV1.User
      msgs: SessionV1.WithParts[]
      restantes: number
      leidos: ComprobacionCambio.Leidos
    }) {
      const { session } = input
      if (!ComprobacionCambio.activo() || session.parentID !== undefined || Objetivo.activo(String(session.id))) return
      // Si el resumen dejó fuera el pedido, mandan sus palabras y lo hecho desde entonces. Solo se lee tras editar o ejecutar algo.
      const oculto = input.msgs.some(Continuidad.marcador) && !input.msgs.some(Continuidad.pedidoReal)
      if (oculto && !ComprobacionCambio.interesa(input.msgs)) return
      const msgs = oculto
        ? (yield* MessageV2.stream(session.id, Continuidad.pedidoReal).pipe(
            Effect.provideService(Database.Service, database),
          ))
            .toReversed()
            // La respuesta de este paso ya está guardada, y todavía vacía.
            .filter((m, i, todos) => i <= todos.findLastIndex((x) => x.info.id === input.msgs.at(-1)?.info.id))
        : input.msgs
      const destino = ComprobacionCambio.anotable(msgs)
      if (!destino) return
      const dadas = ComprobacionCambio.notas(msgs)
      // Con un aviso de cierre ya dado, ahí está dicho todo.
      if (ComprobacionCambio.avisados(msgs).size) return
      const real = msgs.findLast(Continuidad.pedidoReal)
      const pedido = (real && Continuidad.referencia(real)?.texto) ?? ""
      const ctx = yield* InstanceState.context
      if (
        ComprobacionCambio.prohibe(pedido) ||
        Afirmaciones.SIN_HERRAMIENTAS.test(pedido) ||
        !puedeEjecutar(input.agent, session, input.lastUser, ctx.directory) ||
        // Comprobar y responder: dos pasos como mínimo.
        input.restantes < 2
      )
        return
      const porLeer = ComprobacionCambio.porResolver(msgs).slice(-MAX_PARCHES)
      // Si falta una edición, espera su parche antes de analizar los programas. Con toda la
      // información a la vista solo se vuelve a analizar si llega un parche distinto del vacío.
      const conocido = porLeer.every((c) => c.conocido)
      const directo = conocido ? ComprobacionCambio.resumir(msgs, undefined, undefined, "paso") : undefined
      const rapido = directo && ComprobacionCambio.nota(directo, dadas)
      if (conocido && !rapido) return
      const parches = porLeer.length
        ? yield* leerParches(porLeer, yield* lectorParches(input.leidos, real?.info.id))
        : undefined
      const nota =
        parches?.size || !conocido
          ? ComprobacionCambio.nota(
              ComprobacionCambio.alLeer(directo, ComprobacionCambio.resumir(msgs, parches, undefined, "paso")),
              dadas,
            )
          : rapido
      if (!nota) return
      const { part, state } = destino
      const anotada = yield* sessions.updatePart({
        ...part,
        state: { ...state, metadata: { ...state.metadata, [ComprobacionCambio.NOTA]: nota } },
      } satisfies SessionV1.ToolPart)
      const mensaje = input.msgs.find((m) => m.info.id === part.messageID)
      if (mensaje) mensaje.parts = mensaje.parts.map((p) => (p.id === part.id ? anotada : p))
    })

    /**
     * Última mirada antes de cerrar: comprobaciones afirmadas que no se hicieron y cambios de lógica sin contraste posterior. Devuelve un solo
     * aviso para un turno más, o deja dicho el límite en la respuesta cuando no queda oportunidad (ya se usó, se negó un permiso, la persona
     * no quiere pruebas, no hay shell o se llegó al tope de pasos).
     */
    const comprobarCierre = Effect.fn("SessionPrompt.comprobarCierre")(function* (input: {
      session: Session.Info
      lastUser: SessionV1.User
      asistente: SessionV1.Assistant
      parts: SessionV1.Part[]
      historial: SessionV1.WithParts[]
      rechazo: boolean
      leidos: ComprobacionCambio.Leidos
    }) {
      const { session, lastUser, asistente, historial } = input
      const ctx = yield* InstanceState.context
      const real = historial.findLast(Continuidad.pedidoReal)
      const pedido = (real && Continuidad.referencia(real)?.texto) ?? ""
      const afirmacion =
        Afirmaciones.activo() && !input.rechazo && asistente.finish === "stop"
          ? Afirmaciones.aviso(historial, input.parts)
          : undefined
      const noProbar = ComprobacionCambio.prohibe(pedido)
      const dados = ComprobacionCambio.avisados(historial)
      const cambio = yield* Effect.gen(function* () {
        if (!ComprobacionCambio.activo() || dados.has("limite") || noProbar || Afirmaciones.SIN_HERRAMIENTAS.test(pedido))
          return
        // Lo que ya guardó cada herramienta basta casi siempre: sin código cambiado o con todo comprobado no se toca el disco.
        const porLeer = ComprobacionCambio.porResolver(historial).slice(-MAX_PARCHES)
        const directo = porLeer.every((c) => c.conocido) ? ComprobacionCambio.resumir(historial) : undefined
        if (directo && !ComprobacionCambio.falta(directo)) return
        const leer = yield* lectorParches(input.leidos, real?.info.id)
        const pedidos = ComprobacionCambio.porConfirmar(directo, porLeer)
        const parches = pedidos.length ? yield* leerParches(pedidos, leer) : undefined
        const visto =
          directo && !parches?.size
            ? directo
            : ComprobacionCambio.alLeer(directo, ComprobacionCambio.resumir(historial, parches))
        if (!ComprobacionCambio.falta(visto)) return
        // Antes de gastar una petición: lo que quedó igual que al empezar el pedido no hay que comprobarlo.
        const { desde, hasta, vistos } = ComprobacionCambio.extremos(historial)
        const netos = visto.rutas.filter((a) => vistos.has(a)).slice(-MAX_PARCHES)
        const revertidos = new Set(
          netos.length && desde && hasta && (yield* snapshot.hasMany([desde, hasta])).size === new Set([desde, hasta]).size
            ? (yield* Effect.forEach(
                netos,
                (archivo) => leer(desde, hasta, archivo).pipe(Effect.map((neto) => (!neto.patch && !neto.binary && !neto.fallo ? [archivo] : []))),
                { concurrency: 4 },
              )).flat()
            : [],
        )
        if (!revertidos.size) return visto
        const sin = visto === directo ? ComprobacionCambio.resumir(historial, undefined, revertidos) : undefined
        // Sin fallo pendiente solo quedaba una duda que contar: los parches no añaden otro encargo.
        const resultado =
          sin && ComprobacionCambio.soloDuda(visto)
            ? sin
            : ComprobacionCambio.alLeer(sin, ComprobacionCambio.resumir(historial, parches, revertidos))
        return ComprobacionCambio.trasRevertir(visto, resultado, revertidos)
      })
      if (!afirmacion && !cambio) return
      const agent = yield* agents.get(lastUser.agent)
      const sinTurno =
        input.rechazo ||
        noProbar ||
        asistente.finish !== "stop" ||
        !agent ||
        !puedeEjecutar(agent, session, lastUser, ctx.directory) ||
        // El turno extra vuelve a contar desde cero: no se da si el pedido ya gastó los pasos del agente.
        ComprobacionCambio.pasosDados(historial) >= (agent.steps ?? Infinity)
      const aviso = sinTurno || !cambio ? undefined : ComprobacionCambio.siguiente(cambio, dados)
      if (!sinTurno && (afirmacion || aviso))
        return {
          // Un solo encargo: con los dos avisos, el del cambio ya dice cómo comprobar y cómo cerrar.
          texto:
            aviso && cambio
              ? [
                  afirmacion && Afirmaciones.aviso(historial, input.parts, Afirmaciones.JUNTO),
                  ComprobacionCambio.texto(aviso, cambio),
                ]
                  .filter(Boolean)
                  .join("\n\n")
              : (afirmacion ?? ""),
          metadata: {
            ...(afirmacion ? { [Afirmaciones.MARCA]: "aviso" } : {}),
            ...(aviso ? { [ComprobacionCambio.MARCA]: aviso } : {}),
          },
        }
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: asistente.id,
        sessionID: asistente.sessionID,
        type: "text",
        text: "\n\n" + [afirmacion && Afirmaciones.LIMITE, cambio && ComprobacionCambio.limite(cambio)].filter(Boolean).join("\n"),
        metadata: {
          ...(afirmacion ? { [Afirmaciones.MARCA]: "limite" } : {}),
          ...(cambio ? { [ComprobacionCambio.MARCA]: "limite" } : {}),
        },
      })
    })

    /** Si entretanto llegó otro pedido, se atiende ese y no se le pone delante un aviso del anterior. */
    const esUltimoPedido = Effect.fnUntraced(function* (user: SessionV1.User) {
      const recientes = yield* MessageV2.stream(user.sessionID, (m) => m.info.role === "user").pipe(
        Effect.provideService(Database.Service, database),
      )
      return recientes.at(-1)?.info.id === user.id
    })

    /**
     * Se llama cuando el bucle de un turno terminó. Devuelve `true` si dejó un mensaje sintético nuevo y hay que dar otro turno
     * (continuación del objetivo o razón de un gancho `Stop`). Sin objetivo y sin ganchos no hace nada.
     */
    const despuesDelBucle = Effect.fn("SessionPrompt.despuesDelBucle")(function* (
      sessionID: SessionID,
      ganchos: number,
      msgs: SessionV1.WithParts[],
      historial: SessionV1.WithParts[],
      intentos: SessionV1.WithParts[],
      leidos: ComprobacionCambio.Leidos,
      respondio: boolean,
      /** La respuesta con la que el agente gastó sus pasos. */
      ultimo?: MessageID,
    ) {
      const id = String(sessionID)
      const cierre = CierreTurno.paraContinuar(msgs)
      if (!cierre) return { seguir: false }
      const { user: lastUser, assistant: asistente } = cierre
      // Insistir es seguir con el mismo pedido: los pasos ya dados cuentan. Con otro pedido delante se atiende ese, desde cero.
      const insistir = Effect.fnUntraced(function* (texto: string, marca: string) {
        const acumula = yield* esUltimoPedido(lastUser)
        if (acumula) yield* mensajeSintetico(sessionID, lastUser, asistente, texto, { [marca]: "aviso" })
        return { seguir: true, detener: false, ganchos, acumula }
      })
      const inicio = intentos.findLast((m) => m.info.role === "user")
      const rechazo = CierreTurno.huboRechazo(intentos, inicio?.info.id ?? lastUser.id)
      const session = yield* sessions.get(sessionID).pipe(Effect.orDie)
      const agotado = asistente.id === ultimo
      // Lazunox (7.4): la última respuesta se cortó por el límite de salida y no dejó llamadas a herramienta: aviso sintético y otro turno
      // (la racha de 3 se corta en el inicio del bucle). Con `presupuesto.continuar` la continuación de un texto ya la hizo el
      // procesador.
      if (
        cierre.cortada &&
        !rechazo &&
        !cierre.parts.some((p) => p.type === "tool") &&
        !(
          cierre.parts.some((p) => p.type === "text" && p.text.trim()) &&
          Presupuesto.leer(session.metadata)?.continuar
        )
      ) {
        if (!agotado) return yield* insistir(SalidaCortada.AVISO_SINTETICO, SalidaCortada.MARCA)
        yield* cerrarSinPasos(session, asistente, cierre.parts)
        if (asistente.error) return { seguir: false, detener: true }
      }
      // Un cierre sin nada que mostrar no es una respuesta. Tras un rechazo o sin presupuesto no se insiste, y volver a un turno que ya
      // estaba cerrado no lo reabre.
      if (
        respondio &&
        RespuestaVacia.isEmpty({ info: asistente, parts: cierre.parts }) &&
        !rechazo &&
        !Presupuesto.estaAgotado(id, session.metadata)
      ) {
        const agent = yield* agents.get(lastUser.agent)
        const tope = ExhaustividadExplore.topeEfectivo(agent?.steps, ExhaustividadExplore.nivelDe(id)) ?? Infinity
        const sinPasos = agotado || ComprobacionCambio.pasosDados(historial) >= tope
        const parado = RespuestaVacia.exhausted(intentos) ? RespuestaVacia.ERROR : CierreTurno.sinAvance(intentos)
        const mensaje = sinPasos ? RespuestaVacia.ERROR_SIN_PASOS : parado
        if (!mensaje) return yield* insistir(RespuestaVacia.AVISO, RespuestaVacia.MARCA)
        yield* fallarRespuesta(asistente, new NamedError.Unknown({ message: mensaje }).toObject())
        return { seguir: false, detener: true }
      }
      let sinGancho = false

      const obj = Objetivo.activo(id)
      if (obj) {
        const aviso = "No se pudo guardar el estado del objetivo. Al reiniciar podría aparecer una versión anterior."
        const guardar = () =>
          ObjetivoLocal.guardar(session, obj).pipe(
            Effect.provideService(Storage.Service, storage),
            Effect.retry({ times: 1 }),
            Effect.as(true),
            Effect.catch(() => Effect.logWarning(aviso, { sessionID }).pipe(Effect.as(false))),
          )
        const termina = Effect.fnUntraced(function* (estado: Objetivo.Estado, motivo?: string, dim?: Presupuesto.Dimension) {
          if (Objetivo.activo(id) !== obj) return
          Objetivo.finalizar(id, estado, motivo)
          const guardado = yield* guardar()
          if (Objetivo.obtener(id) !== obj || obj.estado !== estado) {
            sinGancho = true
            return
          }
          const texto = Objetivo.textoFinal(estado, { ...obj, motivo }, dim)
          yield* anotarObjetivo(asistente, guardado ? texto : texto + "\n" + aviso, estado)
          if (!guardado) sinGancho = true
          if (estado !== "cumplido") sinGancho = true
        })
        if (rechazo) {
          yield* termina("pausado", "se rechazó un permiso o se descartó una pregunta")
        } else if ((yield* permission.list()).some((p) => p.sessionID === sessionID)) {
          yield* termina("pausado", "hay un permiso pendiente de respuesta")
        } else {
          if (Objetivo.activo(id) !== obj) return { seguir: false }
          let verificacion: { codigo: number | null; salida: string } | undefined
          let decidido = false
          if (obj.verificar) {
            const r = yield* correrVerificacion({ session, lastUser, asistente, msgs, comando: obj.verificar })
            if (Objetivo.activo(id) !== obj) return { seguir: false, detener: true }
            if (!r.corrio) {
              decidido = true
              yield* termina("pausado", r.motivo)
            } else if (r.codigo === 0) {
              decidido = true
              obj.ultimaVerificacion = { codigo: 0, salida: "" }
              yield* termina("cumplido", `\`${obj.verificar}\` salió con código 0`)
            } else {
              verificacion = { codigo: r.codigo, salida: r.salida }
              obj.ultimaVerificacion = { codigo: r.codigo, salida: Objetivo.evidencia(r.salida, 500) }
            }
          }
          const agotada = decidido ? undefined : Presupuesto.estaAgotado(id, session.metadata)
          if (agotada) {
            decidido = true
            yield* termina("presupuesto_agotado", undefined, agotada)
          }
          let veredicto: Objetivo.Veredicto | undefined
          let pendiente: string | undefined
          if (!decidido && !obj.verificar) {
            const evidencia = EvidenciaTurno.resumir(historial, obj.condicion)
            pendiente = SessionReminders.falloPendiente(historial, yield* todos.get(sessionID))
              ? SessionReminders.AVISO_FALLO + " Corrige la causa y comprueba de nuevo la tarea con todowrite."
              : EvidenciaTurno.pendientes(evidencia)
            if (Objetivo.activo(id) !== obj) return { seguir: false }
            veredicto = pendiente
              ? "sigue"
              : yield* juzgar({ session, lastUser, msgs: historial, condicion: obj.condicion, evidencia })
            if (Objetivo.activo(id) !== obj) return { seguir: false, detener: true }
            obj.ultimoVeredicto = veredicto
            if (veredicto === "cumplido") {
              decidido = true
              yield* termina("cumplido", "el revisor lo dio por cumplido")
            } else if (veredicto === "imposible") {
              decidido = true
              yield* termina("imposible")
            }
          }
          if (!decidido) {
            const progreso = SessionProgreso.progresoPorTurno(SessionTurnos.agrupar(intentos))
            if (Objetivo.sinAvance(obj, progreso)) {
              decidido = true
              yield* termina("bloqueado")
            } else if (obj.iteraciones >= obj.tope) {
              decidido = true
              yield* termina("tope")
            }
          }
          if (!decidido && Objetivo.activo(id) === obj) {
            obj.iteraciones += 1
            obj.actualizado = Date.now()
            const guardado = yield* guardar()
            if (Objetivo.activo(id) !== obj) return { seguir: false }
            if (!guardado) {
              obj.iteraciones -= 1
              Objetivo.pausar(id, aviso)
              yield* anotarObjetivo(asistente, "Objetivo en pausa. " + aviso, "pausado")
              return { seguir: false, detener: true }
            }
            yield* mensajeSintetico(
              sessionID,
              lastUser,
              asistente,
              Objetivo.plantillaContinuacion({ info: obj, verificacion, veredicto }) +
                (pendiente ? "\n" + pendiente : ""),
              { lazunox_objetivo: "continuar" },
            )
            return { seguir: true, ganchos: 0 }
          }
        }
      }

      // Gancho Stop (3D): solo si la sesión iba a terminar de verdad; nunca después de agotar el presupuesto ni tras un rechazo.
      // Con objetivo decide su propio revisor; un ayudante responde a quien lo llamó.
      const propio = !obj && session.parentID === undefined
      const comprobar = comprobarCierre({ session, lastUser, asistente, parts: cierre.parts, historial, rechazo, leidos })
      if (sinGancho || rechazo) {
        if (propio) yield* comprobar
        return { seguir: false, detener: true }
      }
      if ((obj && Objetivo.obtener(id) !== obj) || Presupuesto.estaAgotado(id, session.metadata))
        return { seguir: false }
      // Lazunox: un solo turno para hacer o corregir lo que falta por comprobar.
      const aviso = propio && cierre.assistant.finish === "stop" ? yield* comprobar : undefined
      if (aviso) {
        // Mirar las instantáneas tarda.
        if (yield* esUltimoPedido(lastUser)) yield* mensajeSintetico(sessionID, lastUser, asistente, aviso.texto, aviso.metadata)
        return { seguir: true, ganchos }
      }
      if (ganchos >= MAX_CONTINUACIONES_GANCHO) return { seguir: false }
      const salida = yield* plugin.trigger(
        "experimental.session.stop",
        { sessionID: id, subagente: session.parentID !== undefined, agent: lastUser.agent },
        {} as { continuar?: string },
      )
      const razon = typeof salida.continuar === "string" ? salida.continuar.trim().slice(0, MAX_RAZON_GANCHO) : ""
      if (!razon) return { seguir: false }
      yield* mensajeSintetico(sessionID, lastUser, asistente, razon, { lazunox_stop: "continuar" })
      return { seguir: true, ganchos: ganchos + 1 }
    })

    type Continuacion = {
      pasos: number
      pedido: string | undefined
      avisoPendiente: ReturnType<typeof SessionReminders.avisoPendiente>
    }
    const runLoop: (
      sessionID: SessionID,
      ganchos?: number,
      todoProgress?: ReturnType<typeof SessionReminders.todoProgress>,
      closeTodo?: boolean,
      leidos?: ComprobacionCambio.Leidos,
      previos?: Continuacion,
    ) => Effect.Effect<SessionV1.WithParts> = Effect.fn(
      "SessionPrompt.run",
    )(function* (
      sessionID: SessionID,
      ganchos = 0,
      todoProgress = SessionReminders.todoProgress(),
      closeTodo = false,
      leidos = ComprobacionCambio.leidos(),
      previos?: Continuacion,
    ) {
        // Una parada pudo llegar mientras se esperaba el turno. La vía habitual ya revisó
        // las reanudaciones al guardar el pedido y no vuelve a recorrer las partes.
        if (enCurso.porAnotar(sessionID) !== undefined) yield* prepararHistorial(sessionID)
        const ctx = yield* InstanceState.context
        // La fecha y las referencias se fijan al primer paso del turno, por modelo. El listado de la carpeta se lee una vez por turno.
        // Releerlos después de una herramienta cambiaría el bloque de sistema y rompería su caché.
        const environments = new Map<string, Effect.Effect<string[]>>()
        const folder = yield* Effect.cached(sys.folder())
        let origen: ReturnType<typeof Continuidad.referencia>
        let inicial: { id: MessageID; ref: ReturnType<typeof Continuidad.referencia> } | undefined
        // Si el pedido estaba sin empezar cuando se reanudó. Se fija por reanudación: cambiar la nota a mitad del trabajo volvería a
        // esconder el pedido entre los datos y rompería la caché del historial.
        let reanudado: {
          id: MessageID
          pendiente: boolean
          citados: Set<string>
          alcance: string
          texto?: string
          incompleto?: boolean
        } | undefined
        let avisarOmitido = false
        let structured: unknown
        let step = 0
        let cierreDeResumen = false
        // Pasos del agente que lleva gastados el pedido, con los que ya dio antes de insistir, y la respuesta que gastó el último.
        let pasos = previos?.pasos ?? 0
        let pedido = previos?.pedido
        let ultimo: MessageID | undefined
        // Acciones del asistente desde el último resumen en cada compactación automática de este bucle.
        const vueltas: string[][] = []
        let avisoPendiente = previos?.avisoPendiente ?? SessionReminders.avisoPendiente()
        const sinProgreso = Effect.fn("SessionPrompt.sinProgreso")(function* (assistant: SessionV1.Assistant) {
          const recientes = yield* MessageV2.stream(sessionID, Continuidad.pedidoReal).pipe(
            Effect.provideService(Database.Service, database),
          )
          vueltas.push(accionesTrasResumen(
            yield* MessageV2.filterCompactedEffect(sessionID).pipe(Effect.provideService(Database.Service, database)),
            recientes.toReversed(),
          ))
          if (!Continuidad.estancado(vueltas)) return false
          assistant.error = new NamedError.Unknown({ message: COMPACTACION_SIN_PROGRESO }).toObject()
          yield* sessions.updateMessage(assistant)
          yield* events.publish(Session.Event.Error, { sessionID, error: assistant.error })
          return true
        })
        // B4: los permisos de la SESIÓN pueden cambiar entre pasos (p. ej. una skill con `allowed-tools` escribe su bloque al cargarse):
        // se vuelven a leer en cada paso para que las herramientas denegadas desaparezcan desde el SIGUIENTE paso, no al turno siguiente.
        let session: Session.Info

        while (true) {
          session = yield* sessions.get(sessionID).pipe(Effect.orDie)
          yield* status.set(sessionID, { type: "busy" })
          yield* Effect.logInfo("loop", { "session.id": sessionID, step })

          // El aviso junto al JSON es para la persona. No lo atribuyas al modelo en el siguiente paso o resumen.
          let msgs = PedidosJuntos.ordenar(
            yield* MessageV2.filterCompactedEffect(sessionID).pipe(Effect.provideService(Database.Service, database)),
          ).map((m) =>
            m.info.role === "assistant" && m.info.structured !== undefined
              ? { ...m, parts: m.parts.filter((p) => p.type !== "text" || p.metadata?.lazunox_continuidad !== "incompleto") }
              : m,
          )

          const paso = CierreTurno.antesDelPaso(msgs, closeTodo)
          if (paso.accion === "error-racha") {
            paso.assistant.error = new NamedError.Unknown({ message: paso.mensaje }).toObject()
            yield* sessions.updateMessage(paso.assistant)
            yield* events.publish(Session.Event.Error, { sessionID, error: paso.assistant.error })
            break
          }

          if (paso.accion === "cerrar") {
            // El resumen no es una entrega del agente. Solo aquí sabemos que ni una instrucción nueva
            // ni la continuación automática esperan respuesta, incluso con mensajes anteriores conservados.
            cierreDeResumen = paso.assistant.summary === true
            if (paso.orphan) {
              yield* Effect.logWarning("loop exit with orphaned interrupted tool", {
                "session.id": sessionID,
                messageID: paso.assistant.id,
                tool: paso.orphan.tool,
                callID: paso.orphan.callID,
              })
            }
            yield* Effect.logInfo("exiting loop", { "session.id": sessionID })
            break
          }

          const { user: lastUser, assistant: anterior, finished: lastFinished, tasks } = paso
          // No releer la base en cada paso. El historial compacto puede empezar por el resumen más reciente.
          const ultimaFecha = Math.max(lastUser.time.created, anterior?.time.created ?? 0)
          const acciones = CierreTurno.sinHuecos(msgs)
          const atasco = Bucles.atascado(acciones)
            ? Bucles.ERROR_ATASCADO
            : Bucles.insiste(acciones)
              ? Bucles.ERROR_INSISTE
              : undefined
          if (lastFinished && !tasks.length && atasco) {
            lastFinished.error = new NamedError.Unknown({ message: atasco }).toObject()
            yield* sessions.updateMessage(lastFinished)
            yield* events.publish(Session.Event.Error, { sessionID, error: lastFinished.error })
            break
          }
          // Tras el último paso no se pide nada más: ni si no llegó a responder, ni si el proveedor mandó una llamada que ya no tocaba.
          if (anterior && anterior.id === ultimo && anterior.parentID === lastUser.id && !tasks.length) {
            const parts = msgs.findLast((m) => m.info.id === anterior.id)?.parts ?? []
            if (ultimoPasoSinHerramientas() || !parts.some((p) => p.type === "tool")) {
              yield* cerrarSinPasos(session, anterior, parts, lastUser.format?.type === "json_schema")
              break
            }
          }
          const freeOnly = SoloGratis.activo(msgs, lastUser.id)
          // Adaptado de OpenCode v2.6.7, packages/core/src/session/runner/llm.ts (MIT): lo que la persona pide a mitad del trabajo trae sus
          // propios pasos.
          const real = msgs.findLast(Continuidad.pedidoReal)
          const actual = real && Continuidad.identidad(real)
          if (pedido && actual && actual !== pedido) {
            pasos = 0
            // Un pedido nuevo puede quedar citado en una continuación sintética después del resumen.
            avisoPendiente = SessionReminders.avisoPendiente()
          }
          pedido = actual ?? pedido
          pasos++
          step++
          if (step === 1)
            yield* title({
              session,
              modelID: lastUser.model.modelID,
              providerID: lastUser.model.providerID,
              history: msgs,
            }).pipe(Effect.ignore, Effect.forkIn(scope))

          const model = yield* getModel(lastUser.model.providerID, lastUser.model.modelID, sessionID).pipe(
            Effect.map((model) => closeTodo
              ? { ...model, limit: { ...model.limit, output: Math.min(model.limit.output, SessionReminders.TODO_CLOSE_TOKENS) } }
              : model),
          )
          const task = tasks.pop()

          if (task?.type === "subtask") {
            yield* handleSubtask({ task, model, lastUser, sessionID, session, msgs, ultimaFecha })
            continue
          }

          if (task?.type === "compaction") {
            avisoPendiente.compactar(msgs)
            const result = yield* compaction.process({
              messages: msgs,
              // Puede haber llegado otra instrucción mientras se esperaba el resumen.
              parentID: task.messageID,
              sessionID,
              auto: task.auto,
              overflow: task.overflow,
            })
            // El editor enviará el pedido que quedó en pausa. No continuar ni evaluar el pedido anterior.
            if (result === "enviar") return yield* lastAssistant(sessionID)
            if (result === "stop") {
              cierreDeResumen = true
              break
            }
            todoProgress.compactado()
            continue
          }

          if (
            lastFinished &&
            lastFinished.summary !== true &&
            (yield* compaction.isOverflow({
              tokens: proximaEntrada(msgs, lastFinished, model),
              model,
              sessionID,
              messages: msgs,
            }))
          ) {
            // Lazunox: si tras un resumen el modelo repite exactamente las mismas acciones y el contexto vuelve a llenarse,
            // otro resumen no ayuda y el bucle gastaría cuota y repetiría herramientas sin fin.
            if (yield* sinProgreso(lastFinished)) break
            yield* compaction.create({ sessionID, agent: lastUser.agent, model: lastUser.model, auto: true })
            continue
          }

          const agent = yield* agents.get(lastUser.agent)
          if (!agent) {
            const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
            const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
            const error = new NamedError.Unknown({ message: `Agent not found: "${lastUser.agent}".${hint}` })
            yield* events.publish(Session.Event.Error, { sessionID, error: error.toObject() })
            throw error
          }
          // Lazunox (6.3 · H4): nivel de exhaustividad pedido a `explore`; solo puede BAJAR el tope propio del agente.
          const maxSteps = ExhaustividadExplore.topeEfectivo(agent.steps, ExhaustividadExplore.nivelDe(sessionID)) ?? Infinity
          const isLastStep = pasos >= maxSteps
          const trackTodo = SessionReminders.tracksTodos(session, agent.name)
          if (
            closeTodo &&
            Permission.disabled(["todowrite"], Permission.efectivo({ agent, session, directory: ctx.directory })).has("todowrite")
          ) break
          const mostrados = msgs.flatMap((msg) => (msg.info.role === "user" ? [msg.info.id] : []))
          msgs = Continuidad.sinCitados(msgs, lastUser.id)
          const pedidoActual = msgs.findLast((m) => m.info.id === lastUser.id)
          const vivos = yield* state.pending(sessionID)
          const juntos =
            pedidoActual &&
            PedidosJuntos.aviso(
              PedidosJuntos.sinContestar(msgs, vivos, lastUser.id),
              pedidoActual,
            )
          if (juntos && !closeTodo)
            pedidoActual.parts.push(
              yield* sessions.updatePart({ id: PartID.ascending(), messageID: lastUser.id, sessionID, ...juntos }),
            )
          const visible = msgs.findLast(Continuidad.pedidoReal)
          if (visible) origen = undefined
          const sigue = msgs.findLast(Continuidad.reanudacion)?.info.id
          const id = !visible || sigue === lastUser.id ? sigue : undefined
          const alcance = id && JSON.stringify([lastUser.agent, model.providerID, model.id, model.limit.context, lastUser.id, vivos])
          const renovar = id && (reanudado?.id !== id || reanudado.alcance !== alcance || (!visible && !origen))
          const ocultos = msgs.some(Continuidad.marcador) ? PedidosJuntos.ocultos(msgs, vivos) : []
          // Si la continuación ya cita todos los ocultos, sus siguientes pasos no vuelven a cargar todo el historial.
          const faltan = !renovar && id && id === lastUser.id && reanudado?.id === id
            ? ocultos.filter((pedido) => !reanudado?.citados.has(pedido))
            : ocultos
          if (faltan.length || renovar) {
            const cortes = PedidosJuntos.tramos(faltan, renovar ? id : undefined)
            const { guardados, recientes } = cortes.separar(yield* MessageV2.stream(sessionID, cortes.basta).pipe(
              Effect.provideService(Database.Service, database),
            ))
            const registradas = new Set<MessageID>()
            if (faltan.length)
              msgs = PedidosJuntos.conTapados(msgs, guardados, vivos, lastUser, model.limit.context, (incluidas, incompleto) => {
                avisarOmitido ||= incompleto
                for (const m of incluidas) registradas.add(m.info.id)
              })
            if (id && renovar && alcance) {
              const nuevos = Continuidad.sinEmpezar(recientes, id)
              const indice = recientes.findIndex((m) => m.info.id === id)
              const pedido = indice < 0 ? undefined : recientes.slice(0, indice).findLast(Continuidad.pedidoReal)
              if (!visible) origen = nuevos.length ? Continuidad.referencias(nuevos) : pedido && Continuidad.referencia(pedido)
              const registro = !nuevos.length && id === lastUser.id
                ? PedidosJuntos.alRetomar(
                    msgs,
                    recientes.filter((m) => !registradas.has(m.info.id)),
                    lastUser,
                    model.limit.context,
                    origen?.texto.length ?? 0,
                  )
                : undefined
              const citados = new Set(nuevos.map(Continuidad.identidad))
              if (pedido) citados.add(Continuidad.identidad(pedido))
              reanudado = { id, pendiente: nuevos.length > 0, citados, alcance, ...registro }
            }
          }
          // Ya nada impide preguntar al modelo: antes de aquí, un pedido tardío que el turno no llegue a enviar conserva su vuelta.
          yield* state.seen(sessionID, mostrados)
          if (id && reanudado?.id === id) {
            const indice = msgs.findLastIndex((m) => m.info.id === id)
            // Con citas, el resumen ya lo trae en su orden. Repetirlo aquí lo pondría detrás de las correcciones, como si siguiera vigente.
            const citado = msgs.some((m) => m.parts.some((p) => p.type === "text" && p.metadata?.lazunoxPedidos))
            if (!inicial && !citado) {
              const primero = yield* MessageV2.primero(sessionID, Continuidad.pedidoReal).pipe(
                Effect.provideService(Database.Service, database),
              )
              if (primero) inicial = { id: primero.info.id, ref: Continuidad.referencia(primero) }
            }
            // El primer pedido se recuerda solo si el resumen lo dejó fuera del historial visible.
            const primeroOculto = inicial && !citado && !msgs.some((m) => m.info.id === inicial!.id) ? inicial.ref : undefined
            msgs[indice] = Continuidad.recordar(
              msgs[indice]!,
              origen,
              Objetivo.activo(sessionID)?.condicion,
              model.limit.context,
              primeroOculto,
              reanudado?.pendiente,
              !!visible,
            )
            // El registro dura únicamente en la copia para el modelo. No se acumula en la base ni en el próximo resumen.
            if (reanudado.texto && id === lastUser.id)
              msgs[indice]!.parts.push({
                id: PartID.ascending(), messageID: id, sessionID, type: "text", synthetic: true, text: reanudado.texto,
              })
          }
          msgs = yield* SessionReminders.apply({
            messages: msgs,
            agent,
            session,
            todo: closeTodo ? SessionReminders.TODO_CLOSE : trackTodo ? todoProgress.next() : undefined,
          }).pipe(
            Effect.provideService(RuntimeFlags.Service, flags),
            Effect.provideService(FSUtil.Service, fsys),
            Effect.provideService(Session.Service, sessions),
          )
          // Lazunox (6.7 · H9): aviso de archivos leídos que cambiaron por fuera (apagado por defecto; sin la bandera no hace nada).
          msgs = yield* AvisosCambios.aplicar({
            messages: msgs,
            sessionID,
            directory: ctx.directory,
            worktree: ctx.worktree,
          }).pipe(Effect.provideService(Session.Service, sessions))

          const msg: SessionV1.Assistant = {
            id: MessageID.ascending(),
            parentID: lastUser.id,
            role: "assistant",
            mode: agent.name,
            agent: agent.name,
            variant: lastUser.model.variant,
            path: { cwd: ctx.directory, root: ctx.worktree },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            modelID: model.id,
            providerID: model.providerID,
            time: { created: MessageV2.despuesDe(ultimaFecha) },
            sessionID,
          }
          yield* sessions.updateMessage(msg)
          if (reanudado?.id === lastUser.id && reanudado.incompleto) {
            msg.error = new NamedError.Unknown({
              message: "Lazunox pausó este pedido tras resumir la conversación. Falta parte del registro de acciones. Revisa qué quedó hecho antes de continuar para evitar repetir cambios.",
            }).toObject()
            msg.time.completed = Math.max(Date.now(), msg.time.created)
            yield* sessions.updateMessage(msg)
            yield* events.publish(Session.Event.Error, { sessionID, error: msg.error })
            break
          }
          if (isLastStep) ultimo = msg.id

          const finalizeInterruptedAssistant = Effect.gen(function* () {
            if (msg.time.completed) return
            msg.error ??= MessageV2.fromError(new DOMException("Aborted", "AbortError"), {
              providerID: msg.providerID,
              aborted: true,
            })
            msg.time.completed = Math.max(Date.now(), msg.time.created)
            yield* sessions.updateMessage(msg)
          })

          const handle = yield* processor
            .create({
              assistantMessage: msg,
              sessionID,
              model,
              respaldo: Respaldo.resolutor({ config, provider }),
            })
            .pipe(Effect.onInterrupt(() => finalizeInterruptedAssistant))

          const outcome: "break" | "continue" = yield* Effect.gen(function* () {
            const lastUserMsg = msgs.findLast((m) => m.info.id === lastUser.id)
            const bypassAgentCheck = lastUserMsg?.parts.some((p) => p.type === "agent") ?? false
            const promptOps = yield* ops(freeOnly)

            const availableTools = yield* SessionTools.resolve({
              agent,
              session,
              model,
              processor: handle,
              bypassAgentCheck,
              messages: msgs,
              promptOps,
              userTools: lastUser.tools,
              historial: (hasta) =>
                MessageV2.stream(sessionID, hasta).pipe(Effect.provideService(Database.Service, database)),
            }).pipe(
              Effect.provideService(Plugin.Service, plugin),
              Effect.provideService(Permission.Service, permission),
              Effect.provideService(ToolRegistry.Service, registry),
              Effect.provideService(MCP.Service, mcp),
              Effect.provideService(Truncate.Service, truncate),
              Effect.provideService(RuntimeFlags.Service, flags),
            )
            // También se restringe el ejecutor, no solo el catálogo anunciado al proveedor.
            if (closeTodo && !availableTools.todowrite) {
              yield* sessions.removeMessage({ sessionID, messageID: msg.id })
              return "break" as const
            }
            const tools = closeTodo ? { todowrite: availableTools.todowrite } : availableTools

            if (lastUser.format?.type === "json_schema") {
              tools["StructuredOutput"] = createStructuredOutputTool({
                schema: lastUser.format.schema,
                onSuccess(output) {
                  structured = output
                },
              })
            }

            if (step === 1)
              yield* summary.summarize({ sessionID, messageID: lastUser.id }).pipe(Effect.ignore, Effect.forkIn(scope))

            const notaCiclo =
              !isLastStep && !closeTodo && lastUser.format?.type !== "json_schema"
                ? (CierreTurno.avisoSinLlamada(msgs) ?? Bucles.avisoSinEfecto(acciones) ?? Bucles.avisoSinCambios(acciones))
                : undefined
            // Lazunox: el sistema conserva el primer listado de la conversación; un cambio va en el mensaje de la persona. Tiene que ser el
            // pedido guardado: el último de la lista puede ser un aviso que solo existe en memoria.
            const actual = yield* folder
            const vistazo = actual === undefined ? undefined : VistazoCarpeta.paso(msgs, actual, lastUser.id)
            if (vistazo?.parte && lastUserMsg)
              lastUserMsg.parts.push(
                yield* sessions.updatePart({
                  id: PartID.ascending(),
                  messageID: lastUser.id,
                  sessionID,
                  ...vistazo.parte,
                } satisfies SessionV1.TextPart),
              )
            yield* plugin.trigger("experimental.chat.messages.transform", {}, { messages: msgs })

            // Lazunox (6.3): contexto mínimo para ayudantes de solo lectura (apagado por defecto). Solo recorta contexto fijo;
            // los permisos, las rutas protegidas y los topes no pasan por aquí.
            const contexto = ContextoMinimo.decidir({
              agent,
              esHija: session.parentID !== undefined,
              permissionSesion: session.permission,
            })
            if (contexto === "rechazado-edita" || contexto === "rechazado-nunca")
              yield* Effect.logWarning(
                `contexto "minimo" ignorado para el agente ${agent.name} (${contexto === "rechazado-edita" ? "puede editar" : "agente que nunca lo usa"})`,
              )
            const minimo = contexto === "minimo"
            const environmentKey = JSON.stringify([model.providerID, model.api.id, vistazo?.sistema])
            const environment =
              environments.get(environmentKey) ?? (yield* Effect.cached(sys.environment(model, vistazo?.sistema)))
            environments.set(environmentKey, environment)
            const [skillsActual, env, instructionsActual, mcpInstructions] = yield* Effect.all([
              minimo ? Effect.succeed(undefined) : sys.skills(agent),
              environment,
              minimo ? Effect.succeed([] as string[]) : instruction.system().pipe(Effect.orDie),
              minimo ? sys.mcp(agent, session.permission, true) : sys.mcp(agent, session.permission),
            ])
            // Lazunox (Ola 7 · 7.9): línea base fija de instrucciones y habilidades; si cambian a mitad de sesión se persiste UN aviso
            // con solo las diferencias en el mensaje de la persona (el sistema no cambia, así la caché del prompt se conserva).
            let instructions = instructionsActual
            let skills = skillsActual
            if (!minimo && InstruccionesDiff.activo()) {
              const paso = InstruccionesDiff.paso({
                sessionID,
                epoca: msgs[0]?.info.id ?? "",
                instrucciones: instructionsActual,
                habilidades: skillsActual,
                visibles: new Set(msgs.map((m) => m.info.id)),
              })
              instructions = paso.sistema
              // Si este agente no ve habilidades (permiso), no se muestra la lista de la línea base.
              skills = skillsActual === undefined ? undefined : (paso.habilidades ?? skillsActual)
              const user = msgs.findLast((m) => m.info.role === "user")
              if (paso.aviso && user) {
                const part = yield* sessions.updatePart({
                  id: PartID.ascending(),
                  messageID: user.info.id,
                  sessionID: user.info.sessionID,
                  type: "text",
                  text: paso.aviso,
                  synthetic: true,
                  metadata: { lazunox_instrucciones_diff: true },
                } as SessionV1.TextPart)
                user.parts.push(part)
                InstruccionesDiff.anunciadoEn(sessionID, user.info.id)
              }
            }
            if (!closeTodo && lastUser.format?.type !== "json_schema")
              yield* anotarComprobacion({ session, agent, lastUser, msgs, restantes: maxSteps - pasos + 1, leidos })
            const recordar = !closeTodo && !isLastStep && lastUser.format?.type !== "json_schema"
            const esAyudante = SessionReminders.esAyudante(session, agent.name)
            const anotados =
              recordar && trackTodo
                ? todoProgress.anotar(msgs, lastUser.id)
                : recordar && esAyudante
                  ? avisoPendiente.anotarPrecision(msgs, lastUser.id)
                  : msgs
            // Solo en la continuación del mismo pedido. Con uno nuevo sin empezar, el aviso hablaría de otra cosa.
            const entrega =
              recordar && (trackTodo || esAyudante) && reanudado?.id === lastUser.id && !reanudado.pendiente
                ? avisoPendiente.entregar(anotados, lastUser.id)
                : undefined
            if (entrega?.clave) todoProgress.avisada(entrega.clave)
            const history = entrega?.messages ?? anotados
            const destino = model.providerID === lastUser.model.providerID && agent.name === lastUser.agent
              ? history.map((m) => m.info.role === "assistant" && m.info.summary
                  ? vistaConfirmaciones(m, lastUser, model.limit.context)
                  : m)
              : history
            const conPares = destino !== history && destino.some((m, i) => m !== history[i])
            const modelMsgs = yield* MessageV2.toModelMessagesEffect(destino, model)
            // Lazunox (Q1.1): mientras haya conectores MCP conectando, nota efímera al final (no se guarda ni toca el sistema fijo: la caché del inicio se conserva).
            // Solo se nombran los conectores cuyas herramientas el agente podría ver: misma comprobación que oculta las herramientas MCP
            // (`Permission.disabled` con las reglas efectivas del agente y la sesión), sobre un nombre de herramienta de ese conector.
            const pendientesMcp = mcp.pendientes ? yield* mcp.pendientes() : []
            const reglasMcp =
              pendientesMcp.length > 0
                ? Permission.efectivo({ agent, session, directory: (yield* InstanceState.context).directory })
                : undefined
            const notaMcp = McpEspera.nota(
              reglasMcp ? pendientesMcp.filter((n) => Permission.disabled([McpCatalog.toolName(n, "herramienta")], reglasMcp).size === 0) : [],
            )
            // Lazunox (P02): orden estable para la caché; el entorno (con la fecha) va al final.
            const system = SystemPrompt.assemble({ env, instructions, mcp: mcpInstructions, skills })
            const format = lastUser.format ?? { type: "text" as const }
            if (format.type === "json_schema") system.push(STRUCTURED_OUTPUT_SYSTEM_PROMPT)
            // La regla de formato es común a los modos principales. Cambiar entre plan y edición conserva el prefijo.
            else if (!session.parentID && !closeTodo && ["chat", "build", "plan", "tasks"].includes(agent.name))
              system.push(
                "Respect the user's requested output format for final answers. Required tool calls and approvals take precedence. If asked for just a value, return only that value, without labels, Markdown or explanation. Never guess an unverified result.",
              )
            const result = yield* handle.process({
              user: lastUser,
              freeOnly,
              // Sin prompt propio, un ayudante en contexto mínimo usa el corto en vez del base largo del proveedor.
              agent: minimo && !agent.prompt ? { ...agent, prompt: ContextoMinimo.promptCorto } : agent,
              permission: session.permission,
              sessionID,
              parentSessionID: session.parentID,
              system,
              visualHistory: model.capabilities?.input?.image || conPares
                ? { messages: history, convertedLength: modelMsgs.length, model, conPares }
                : undefined,
              messages: [
                ...modelMsgs,
                ...(notaMcp ? [{ role: "user" as const, content: notaMcp }] : []),
                ...(notaCiclo ? [{ role: "user" as const, content: notaCiclo }] : []),
                ...(isLastStep && !closeTodo ? [{ role: "assistant" as const, content: MAX_STEPS_PROMPT }] : []),
              ],
              tools:
                isLastStep && !closeTodo && ultimoPasoSinHerramientas()
                  ? sinEjecutar(tools, format.type === "json_schema" ? "StructuredOutput" : undefined)
                  : tools,
              model,
              toolChoice: closeTodo
                ? "auto"
                : format.type === "json_schema"
                  ? "required"
                  : isLastStep && ultimoPasoSinHerramientas() ? "none" : undefined,
            })

            // Una petición rechazada por su tamaño no llegó al modelo: lo que llevaba sigue pendiente. Si el corte llega con la
            // respuesta empezada, sí la leyó, y lo que ejecutó pasa a ser el último lote.
            const contesto =
              result !== "compact" ||
              handle.message.finish !== undefined ||
              (yield* MessageV2.parts(handle.message.id).pipe(Effect.provideService(Database.Service, database))).some(
                (part) => part.type === "tool" || part.type === "text" || part.type === "reasoning",
              )
            if (contesto)
              avisoPendiente.respondio(handle.message.id, trackTodo ? todoProgress.avisadas : undefined)

            // Un fallo en la última comprobación se comunica sin volver a pedir el cierre al modelo.
            if (closeTodo) {
              const parts = yield* MessageV2.parts(handle.message.id).pipe(Effect.provideService(Database.Service, database))
              const cierre = [{ info: handle.message, parts }]
              if (!handle.message.error && SessionReminders.falloPendiente(cierre, yield* todos.get(sessionID)))
                yield* avisarFalloPlan(handle.message)
              return "break" as const
            }
            if (trackTodo) {
              todoProgress.observe(
                yield* MessageV2.parts(handle.message.id).pipe(Effect.provideService(Database.Service, database)),
                yield* todos.get(sessionID),
              )
            }

            const final = structured !== undefined || CierreTurno.finalizo(handle.message.finish)
            if (structured !== undefined) {
              handle.message.structured = structured
              handle.message.finish = handle.message.finish ?? "stop"
              yield* sessions.updateMessage(handle.message)
            } else if (final && !handle.message.error) {
              // Surface any content-filter finish (e.g. Anthropic stop_reason:
              // refusal) as an error. These turns may have produced no visible
              // output at all — previously the session went idle silently — or
              // partial text that was cut off by the provider's filter.
              if (handle.message.finish === "content-filter") {
                handle.message.error = new SessionV1.ContentFilterError({
                  message: "The response was blocked by the provider's content filter",
                }).toObject()
                yield* sessions.updateMessage(handle.message)
                yield* events.publish(Session.Event.Error, { sessionID, error: handle.message.error })
                return "break" as const
              }
              if (format.type === "json_schema") {
                handle.message.error = new SessionV1.StructuredOutputError({
                  message: "Model did not produce structured output",
                  retries: 0,
                }).toObject()
                yield* sessions.updateMessage(handle.message)
                return "break" as const
              }
            }
            if (avisarOmitido && final && !handle.message.error) {
              yield* sessions.updatePart({
                id: PartID.ascending(),
                messageID: handle.message.id,
                sessionID,
                type: "text",
                text: "\n\nLazunox dejó un pedido anterior sin terminar. Tras resumir la conversación, faltan detalles del pedido o de las acciones realizadas. Revisa el avance antes de retomarlo para evitar repetir cambios.",
                metadata: { lazunox_continuidad: "incompleto" },
              })
              avisarOmitido = false
            }

            if (structured !== undefined || result === "stop") return "break" as const
            // Un stop con la ventana llena ya puede ser la respuesta final. Crear aquí un resumen
            // reabriría el mismo turno. antesDelPaso lo cierra o, si quedan herramientas locales
            // o un nuevo pedido, la comprobación de desborde compacta antes de la siguiente llamada.
            if (result === "compact" && handle.message.finish !== "stop") {
              if (yield* sinProgreso(handle.message)) return "break" as const
              yield* compaction.create({
                sessionID,
                agent: lastUser.agent,
                model: lastUser.model,
                auto: true,
                overflow: !handle.message.finish,
              })
            }
            return "continue" as const
          }).pipe(
            Effect.ensuring(instruction.clear(handle.message.id)),
            Effect.onInterrupt(() => finalizeInterruptedAssistant),
          )
          if (outcome === "break") break
          continue
        }

        // Lazunox (3A): objetivo y gancho Stop. Si dejaron un mensaje sintético, se da otro turno (acotado por los topes de arriba).
        if (!closeTodo && !cierreDeResumen) {
          // El resumen es para el modelo. Para cerrar, verificar y medir progreso cuentan los hechos del pedido real.
          const msgs = yield* MessageV2.filterCompactedEffect(sessionID).pipe(Effect.provideService(Database.Service, database))
          const compacto = msgs.some(Continuidad.marcador)
          const historial = compacto && !msgs.some(Continuidad.pedidoReal)
            ? (yield* MessageV2.stream(sessionID, Continuidad.pedidoReal).pipe(
                Effect.provideService(Database.Service, database),
              )).reverse()
            : msgs
          if (historial !== msgs && historial.at(-1)?.info.id !== msgs.at(-1)?.info.id)
            return yield* lastAssistant(sessionID)
          const intentos = compacto ? Continuidad.intentos(historial) : msgs
          const despues = yield* despuesDelBucle(sessionID, ganchos, msgs, historial, intentos, leidos, step > 0, ultimo)
          // Insistir tras una respuesta vacía o cortada no devuelve pasos. El objetivo, un gancho Stop y el aviso de comprobación piden otro
          // turno a propósito y cada uno trae su propio tope.
          if (despues.seguir)
            return yield* runLoop(sessionID, despues.ganchos, todoProgress, false, leidos, {
              pasos: "acumula" in despues && despues.acumula ? pasos : 0,
              pedido,
              avisoPendiente,
            })

          const asistente = CierreTurno.paraPlan(intentos, session, step)
          if (!despues.detener && asistente && !Presupuesto.estaAgotado(String(sessionID), session.metadata)) {
            const plan = yield* todos.get(sessionID)
            if (SessionReminders.falloPendiente(historial, plan)) yield* avisarFalloPlan(asistente)
            else if (Todo.pendientes(plan)) return yield* runLoop(sessionID, ganchos, todoProgress, true, leidos)
          }
        }

        yield* compaction.prune({ sessionID }).pipe(Effect.ignore, Effect.forkIn(scope))
        return yield* lastAssistant(sessionID)
    })

    const loop: (input: LoopInput) => Effect.Effect<SessionV1.WithParts> = Effect.fn("SessionPrompt.loop")(function* (
      input: LoopInput,
    ) {
      return yield* state.ensureRunning(
        input.sessionID,
        lastAssistant(input.sessionID),
        prepararHistorial(input.sessionID).pipe(Effect.andThen(runLoop(input.sessionID))),
      )
    })

    const shell: (input: ShellInput) => Effect.Effect<SessionV1.WithParts, Session.BusyError> = Effect.fn(
      "SessionPrompt.shell",
    )(function* (input: ShellInput) {
      const ready = yield* Latch.make()
      const pedido = enCurso.abrir(input.sessionID)
      const orden = { parada: false }
      return yield* state
        .startShell(
          input.sessionID,
          lastAssistant(input.sessionID),
          shellImpl(input, pedido, ready, () => orden.parada),
          ready,
          () => void (orden.parada = true),
        )
        .pipe(Effect.ensuring(Effect.sync(() => enCurso.cerrar(input.sessionID, pedido))))
    })

    const command = Effect.fn("SessionPrompt.command")(function* (input: CommandInput) {
      yield* Effect.logInfo("command", {
        "session.id": input.sessionID,
        command: input.command,
        agent: input.agent,
      })
      // Un reenvío no vuelve a ejecutar las órdenes de la plantilla.
      if (input.messageID) {
        const stops = yield* state.stops(input.sessionID, lastAssistant(input.sessionID))
        const pedido = enCurso.abrir(input.sessionID)
        const previo = yield* repetido(input.sessionID, input.messageID, stops, pedido).pipe(
          Effect.onError(() => Effect.sync(() => enCurso.cerrar(input.sessionID, pedido))),
        )
        if (previo) return yield* contestar(Effect.succeed(previo))
        enCurso.cerrar(input.sessionID, pedido)
      }
      const cmd = yield* commands.get(input.command)
      if (!cmd) {
        const available = (yield* commands.list()).map((c) => c.name)
        const hint = available.length ? ` Available commands: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Command not found: "${input.command}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }
      const agentName = cmd.agent ?? input.agent

      const raw = input.arguments.match(argsRegex) ?? []
      const args = raw.map((arg) => arg.replace(quoteTrimRegex, ""))
      const templateCommand = yield* Effect.promise(async () => cmd.template)

      const placeholders = templateCommand.match(placeholderRegex) ?? []
      let last = 0
      for (const item of placeholders) {
        const value = Number(item.slice(1))
        if (value > last) last = value
      }

      const withArgs = templateCommand.replaceAll(placeholderRegex, (_, index) => {
        const position = Number(index)
        const argIndex = position - 1
        if (argIndex >= args.length) return ""
        if (position === last) return args.slice(argIndex).join(" ")
        return args[argIndex]
      })
      const usesArgumentsPlaceholder = templateCommand.includes("$ARGUMENTS")
      let template = withArgs.replaceAll("$ARGUMENTS", input.arguments)

      if (placeholders.length === 0 && !usesArgumentsPlaceholder && input.arguments.trim()) {
        template = template + "\n\n" + input.arguments
      }

      const shellMatches = ConfigMarkdown.shell(template)
      if (shellMatches.length > 0) {
        const cfg = yield* config.get()
        const sh = Shell.preferred(cfg.shell)
        const results = yield* Effect.promise(() =>
          Promise.all(
            shellMatches.map(async ([, cmd]) => (await Process.text([cmd], { shell: sh, nothrow: true })).text),
          ),
        )
        let index = 0
        template = template.replace(bashRegex, () => results[index++])
      }
      template = template.trim()

      const base = input.model
        ? Provider.parseModel(input.model)
        : yield* currentModel(input.sessionID, undefined, input.freeOnly === true)
      // Los comandos no llevan partes de texto del cliente: la elección llega en `freeOnly`. Sin ella, la plantilla y el
      // agente tampoco pueden retirar el límite del último pedido cuando se conserva el modelo de la conversación.
      const previous = input.model ? yield* storedModel(input.sessionID) : base
      const freeOnly =
        input.freeOnly === true ||
        (previous?.providerID === base.providerID &&
          previous.modelID === base.modelID &&
          (yield* SoloGratis.enSesion(sessions, input.sessionID)))
      const preferido = cmd.model ? Provider.parseModel(cmd.model) : cmd.agent ? (yield* agents.get(cmd.agent))?.model : undefined
      const taskModel = freeOnly ? base : yield* modeloConfigurado(base, preferido)

      yield* getModel(taskModel.providerID, taskModel.modelID, input.sessionID)

      const agent = agentName ? yield* agents.get(agentName) : yield* agents.defaultInfo()
      if (!agent) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }

      const templateParts = (yield* resolvePromptParts(template)).map((part) =>
        part.type === "text"
          ? {
              ...part,
              metadata: {
                ...part.metadata,
                [Detenido.DE_AGENTE]: true,
                ...(shellMatches.length ? { permissionReviewExclude: true } : {}),
              },
            }
          : part,
      )
      const inputFiles = new Set(
        input.parts?.filter((part) => new URL(part.url).protocol === "file:").map((part) => fileURLToPath(part.url)),
      )
      const uniqueTemplateParts = templateParts.filter(
        (part) => part.type !== "file" || !inputFiles.has(fileURLToPath(part.url)),
      )
      const isSubtask = (agent.mode === "subagent" && cmd.subtask !== false) || cmd.subtask === true
      const parts = isSubtask
        ? [
            {
              type: "subtask" as const,
              agent: agent.name,
              description: cmd.description ?? "",
              command: input.command,
              model: { providerID: taskModel.providerID, modelID: taskModel.modelID },
              prompt: templateParts.find((y) => y.type === "text")?.text ?? "",
            },
          ]
        : [...uniqueTemplateParts, ...(input.parts ?? [])]

      const userAgent = isSubtask ? (input.agent ?? (yield* agents.defaultInfo()).name) : agent.name
      const userModel: SessionV1.User["model"] = isSubtask ? base : taskModel

      yield* plugin.trigger(
        "command.execute.before",
        { command: input.command, sessionID: input.sessionID, arguments: input.arguments },
        { parts },
      )

      const result = yield* prompt({
        sessionID: input.sessionID,
        messageID: input.messageID,
        model: userModel,
        agent: userAgent,
        parts: freeOnly ? [...parts, SoloGratis.marcador()] : parts,
        variant: input.variant ?? userModel.variant,
      })
      yield* events.publish(Command.Event.Executed, {
        name: input.command,
        sessionID: input.sessionID,
        arguments: input.arguments,
        messageID: result.info.id,
      })
      return result
    })

    return Service.of({
      cancel,
      cancelarTurno,
      avisar,
      admitir,
      prompt,
      loop,
      shell,
      command,
      resolvePromptParts,
    })
  }),
)

const ModelRef = Schema.Struct({
  providerID: ProviderV2.ID,
  modelID: ModelV2.ID,
})

export const PromptInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  model: Schema.optional(ModelRef),
  agent: Schema.optional(Schema.String),
  noReply: Schema.optional(Schema.Boolean),
  tools: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)).annotate({
    description:
      "@deprecated tools and permissions have been merged, you can set permissions on the session itself now",
  }),
  format: Schema.optional(SessionV1.Format),
  system: Schema.optional(Schema.String),
  variant: Schema.optional(Schema.String),
  parts: Schema.Array(
    Schema.Union([
      SessionV1.TextPartInput,
      SessionV1.FilePartInput,
      SessionV1.AgentPartInput,
      SessionV1.SubtaskPartInput,
    ]).annotate({ discriminator: "type" }),
  ),
})
export type PromptInput = Schema.Schema.Type<typeof PromptInput>

/** Aviso de un trabajo de fondo. Lleva de qué turno salió y un identificador por suceso, estable aunque se reintente. */
export const Aviso = Schema.Struct({
  ids: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(200),
  ),
  /** Sesión que lanzó el trabajo: esta o la de uno de sus ayudantes. */
  sessionID: SessionID,
  /** Mensaje de usuario que abrió el turno. Sin él no se puede acreditar que siga en pie y queda como nota. */
  turno: Schema.optional(Schema.NullOr(MessageID)),
  /** Texto para cuando se guarda sin pedir respuesta. */
  nota: Schema.optional(
    Schema.Struct({
      text: Schema.String,
      metadata: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
    }),
  ),
}).annotate({ identifier: "AvisoTrabajo" })

export interface AvisoInput extends Pick<PromptInput, "sessionID" | "agent" | "model" | "system" | "variant"> {
  readonly parts: readonly SessionV1.TextPartInput[]
  readonly aviso: Schema.Schema.Type<typeof Aviso>
}

export const AvisoRespuesta = Schema.Union([
  Schema.Struct({ estado: Schema.Literal("turno"), messageID: MessageID }),
  Schema.Struct({
    estado: Schema.Literal("nota"),
    motivo: Schema.Literals(["detenido", "turno_borrado"]),
    messageID: MessageID,
  }),
  Schema.Struct({ estado: Schema.Literal("repetido") }),
  Schema.Struct({
    estado: Schema.Literal("espera"),
    motivo: Schema.Literals(["revertida", "ocupada", "parcial"]),
    repetidos: Schema.optional(Schema.Array(Schema.String)),
  }),
]).annotate({ identifier: "AvisoRespuesta" })
export type AvisoRespuesta = Schema.Schema.Type<typeof AvisoRespuesta>

/** El turno de origen no es de esta conversación ni de sus ayudantes. */
export class AvisoAjenoError extends Schema.TaggedErrorClass<AvisoAjenoError>()("AvisoAjenoError", {
  sessionID: SessionID,
  origen: SessionID,
}) {}

export class LoopInput extends Schema.Class<LoopInput>("SessionPrompt.LoopInput")({
  sessionID: SessionID,
}) {}

export const ShellInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  agent: Schema.String,
  model: Schema.optional(ModelRef),
  command: Schema.String,
})
export type ShellInput = Schema.Schema.Type<typeof ShellInput>

export const CommandInput = Schema.Struct({
  messageID: Schema.optional(MessageID),
  sessionID: SessionID,
  agent: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  arguments: Schema.String,
  command: Schema.String,
  variant: Schema.optional(Schema.String),
  freeOnly: Schema.optional(Schema.Boolean).annotate({
    description: "Only use models with a verified zero price for this command and everything that follows from it",
  }),
  // Inlined (no identifier annotation) to keep the original SDK output — the
  // PromptInput call site below references FilePartInput by ref via the
  // Schema export in message-v2.ts.
  parts: Schema.optional(
    Schema.Array(
      Schema.Union([
        Schema.Struct({
          id: Schema.optional(PartID),
          type: Schema.Literal("file"),
          mime: Schema.String,
          filename: Schema.optional(Schema.String),
          url: Schema.String,
          source: Schema.optional(SessionV1.FilePartSource),
        }),
      ]).annotate({ discriminator: "type" }),
    ),
  ),
})
export type CommandInput = Schema.Schema.Type<typeof CommandInput>

/** @internal Exported for testing */
export function createStructuredOutputTool(input: {
  schema: Record<string, any>
  onSuccess: (output: unknown) => void
}): AITool {
  // Remove $schema property if present (not needed for tool input)
  const { $schema: _, ...toolSchema } = input.schema

  return tool({
    description: STRUCTURED_OUTPUT_DESCRIPTION,
    inputSchema: jsonSchema(toolSchema as JSONSchema7),
    async execute(args) {
      // AI SDK validates args against inputSchema before calling execute()
      input.onSuccess(args)
      return {
        output: "Structured output captured successfully.",
        title: "Structured Output",
        metadata: { valid: true },
      }
    },
    toModelOutput({ output }) {
      return {
        type: "text",
        value: output.output,
      }
    },
  })
}
const bashRegex = /!`([^`]+)`/g
// Match [Image N] as single token, quoted strings, or non-space sequences
const argsRegex = /(?:\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+)/gi
const placeholderRegex = /\$(\d+)/g
const quoteTrimRegex = /^["']|["']$/g

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    SessionStatus.node,
    Session.node,
    Agent.node,
    Provider.node,
    SessionProcessor.node,
    SessionCompaction.node,
    Plugin.node,
    Command.node,
    Config.node,
    Permission.node,
    FSUtil.node,
    MCP.node,
    McpElicitation.node,
    LSP.node,
    ToolRegistry.node,
    Truncate.node,
    Image.node,
    CrossSpawnSpawner.node,
    Instruction.node,
    SessionRunState.node,
    SessionRevert.node,
    SessionSummary.node,
    SystemPrompt.node,
    LLM.node,
    EventV2Bridge.node,
    RuntimeFlags.node,
    Database.node,
    Todo.node,
    Storage.node,
    Snapshot.node,
  ],
})

export * as SessionPrompt from "./prompt"
