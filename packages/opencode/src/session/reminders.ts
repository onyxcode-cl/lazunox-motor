import { avisadasVigentes, precisionDelLote } from "./precision"
import { Detenido } from "./detenido"
import path from "path"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect, Schema } from "effect"
import { Agent } from "@/agent/agent"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { InstanceState } from "@/effect/instance-state"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { MessageID, PartID } from "./schema"
import { MessageV2 } from "./message-v2"
import { Session } from "./session"
import PROMPT_PLAN from "./prompt/plan.txt"
import BUILD_SWITCH from "./prompt/build-switch.txt"
import PLAN_MODE from "./prompt/plan-mode.txt"
import PLAN_APP from "./prompt/plan-app.txt"
import COMPROBAR_EDICION from "./prompt/comprobar-edicion.txt"
import { Todo } from "./todo"
import { EvidenciaTurno } from "./evidencia-turno"
import { Continuidad } from "./continuidad"
import { ComandoVerificacion } from "./comando-verificacion"
import { marcaModoPlan } from "./plan-modo"
import { textoParaElModelo } from "./sanitizar-partes"

export const TODO_TOOL_STEPS = 3
export const TODO_CLOSE_TOKENS = 2048
export const AVANCE_AUTOMATICO = "lazunox_avance_automatico"
export const AVISO_FALLO = "Falló una comprobación del plan. Queda trabajo pendiente de verificar."

/** Solo cuenta un fallo de la petición actual que siga pendiente con el mismo criterio. Nunca se interpreta la salida del comando. */
export function falloPendiente(messages: readonly SessionV1.WithParts[], todos: readonly Todo.Info[]) {
  const pendientes = todos.filter((t) => t.verificar && (t.status === "pending" || t.status === "in_progress"))
  if (!pendientes.length) return false
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.info.role === "user") {
      if (Continuidad.pedidoReal(m)) break
      continue
    }
    for (const part of m.parts) {
      if (
        part.type !== "tool" ||
        part.tool !== "todowrite" ||
        part.state.status !== "completed" ||
        part.metadata?.providerExecuted
      )
        continue
      const { verificacionesFallidas, todos: lista } = part.state.metadata
      if (!Array.isArray(verificacionesFallidas) || !Array.isArray(lista)) continue
      for (const index of verificacionesFallidas) {
        if (!Number.isSafeInteger(index) || index < 0) continue
        const item: unknown = lista[index]
        if (
          Schema.is(Todo.Info)(item) &&
          pendientes.some((t) => t.verificar === item.verificar && Todo.mismaTarea(t, item))
        )
          return true
      }
    }
  }
  return false
}

export function avisoAvance(actual: string | undefined, siguiente: string | undefined) {
  if (!actual)
    return `Si ya terminaste alguna tarea, márcala completed y pon «${siguiente}» in_progress junto con tu próxima herramienta; si no, sigue sin llamar a todowrite.`
  if (!siguiente)
    return `Si «${actual}» ya está lista, márcala completed; es la última: ciérrala al terminar. Si no, sigue sin llamar a todowrite.`
  return `Si «${actual}» ya está lista, márcala completed y pon «${siguiente}» in_progress junto con tu próxima herramienta; si no, sigue sin llamar a todowrite.`
}
/** Aviso corto pegado al resultado; no decide por el modelo qué tarea terminó. */
export function avanceEnResultado(todos: ReadonlyArray<Todo.Info>) {
  const actual = todos.find((todo) => todo.status === "in_progress") ?? todos.find((todo) => todo.status === "pending")
  if (!actual) return
  const siguiente = todos.find((todo) => todo !== actual && todo.status === "pending")
  const nombre = (text: string) => text.replace(/\s+/g, " ").slice(0, 120)
  return `Plan: si «${nombre(actual.content)}» quedó lista, márcala completed${siguiente ? ` y pon «${nombre(siguiente.content)}» in_progress` : ""} junto con tu próxima herramienta; si no, sigue sin llamar a todowrite.`
}

type Sugerencia = { id: PartID; texto: string }

/** Solo una repetición de la misma prueba iniciada después del fallo puede resolverlo. */
function falloDelLote(parts: readonly SessionV1.Part[]) {
  const exitos = new Map<string, number>()
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]!
    if (part.type !== "tool" || part.state.status !== "completed" || part.state.time.compacted) continue
    const id = ComandoVerificacion.identificador(part)
    if (!id) continue
    const inicio = exitos.get(id) ?? -Infinity
    if (part.state.metadata.exit !== 0) {
      if (inicio < part.state.time.end) return part
      continue
    }
    exitos.set(id, Math.max(inicio, part.state.time.start))
  }
}

const terminoMal = (codigo: unknown) =>
  `terminó con código ${codigo}. Identifica la causa. Si corriges el producto, repite la misma prueba con los mismos casos y resultados esperados. Si la prueba era incorrecta, justifica el cambio con el requisito y vuelve a ejecutarla.`

/** Estimación acotada para llamadas sin el estado del bucle principal. */
function avisadasAntes(messages: readonly SessionV1.WithParts[], userID: MessageID): ReadonlySet<string> {
  return messages
    .slice(-20, -1)
    .filter((message) => message.info.role === "assistant" && message.info.parentID === userID)
    .reduce((avisadas, message) => {
      const vigentes = avisadasVigentes(avisadas, message.parts)
      const previa = falloDelLote(message.parts) ? undefined : precisionDelLote(message.parts, vigentes)
      return previa ? vigentes.add(previa.clave) : vigentes
    }, new Set<string>())
}

/** Copia para el modelo con una nota al final del resultado de una herramienta. Lo guardado no cambia. */
function conNota(messages: SessionV1.WithParts[], part: SessionV1.ToolPart, nota: string) {
  const last = messages.at(-1)
  if (!last || part.state.status !== "completed") return messages
  const state = { ...part.state, output: part.state.output + "\n\n" + nota }
  const parts = last.parts.map((item) => (item === part ? { ...part, state } : item))
  return [...messages.slice(0, -1), { ...last, parts }]
}

/** Solo anota el resultado de este paso en la copia para el modelo. Nunca abre un turno adicional. */
export function recordarComprobacion(
  messages: SessionV1.WithParts[],
  userID: MessageID,
  plan?: Sugerencia,
  avisadas?: ReadonlySet<string>,
) {
  const last = messages.at(-1)
  if (last?.info.role !== "assistant" || last.info.parentID !== userID || last.info.error) return messages
  const fallo = falloDelLote(last.parts)
  const precision =
    fallo || !precisionDelLote(last.parts)
      ? undefined
      : precisionDelLote(last.parts, avisadasVigentes(avisadas ?? avisadasAntes(messages, userID), last.parts))
  const part =
    fallo ??
    precision?.part ??
    (plan ? last.parts.find((item) => item.id === plan.id) : last.parts.findLast((item) => item.type === "tool"))
  if (
    part?.type !== "tool" ||
    part.metadata?.providerExecuted ||
    part.state.status !== "completed" ||
    part.state.time.compacted
  )
    return messages
  const edicion = process.env.LAZUNOX_COMPROBAR_EDICION === "1" && EvidenciaTurno.edita(part.tool)
  const aviso = fallo
    ? `La comprobación ${terminoMal(part.state.metadata.exit)}`
    : precision
      ? textoParaElModelo(part.tool, precision.aviso)
      : edicion
        ? COMPROBAR_EDICION.trim()
        : plan
          ? textoParaElModelo(part.tool, plan.texto)
          : undefined
  if (!aviso) return messages
  return conNota(messages, part, aviso)
}

const terminales = new Set(["bash", "shell", "shell_wait"])

/** Incluye PowerShell y shell: una comprobación exitosa también puede cerrar la etapa de verificar. */
export function avisaResultado(tool: string, metadata: Record<string, unknown>) {
  if (metadata.running === true || metadata.interrupted === true) return false
  return EvidenciaTurno.edita(tool) || (terminales.has(tool) && metadata.exit === 0)
}

export const TODO_CLOSE =
  "Antes de terminar, actualiza el plan con todowrite: marca completed lo hecho y cancelled lo que no harás, con un motivo breve en el contenido. Conserva los criterios verificar. Este es el único turno de cierre: usa solo todowrite y no añadas explicaciones ni hagas más trabajo."

export function tracksTodos(session: Pick<Session.Info, "parentID" | "permission">, agent: string) {
  return session.parentID === undefined && agent !== "plan" && !marcaModoPlan(session.permission)
}

export function esAyudante(session: Pick<Session.Info, "parentID" | "permission">, agent: string) {
  return session.parentID !== undefined && agent !== "plan" && !marcaModoPlan(session.permission)
}

/** Estado del bucle principal, fuera del historial que puede eliminar la compactación. */
export function todoProgress() {
  let steps = 0
  let aviso: string | undefined
  let resultado: Sugerencia | undefined
  // Las mismas claves deciden aquí si el avance del plan cede y en `anotar` si el aviso de precisión sale.
  let avisadas: ReadonlySet<string> = new Set()
  let precision: string | undefined
  const dadas = () => (precision ? new Set([...avisadas, precision]) : avisadas)
  return {
    get resultado() {
      return resultado
    },
    /** Claves de precisión ya avisadas, con la de la última petición. */
    get avisadas() {
      return dadas()
    },
    /** El aviso de esta clave salió fuera de `anotar`. */
    avisada(clave: string) {
      precision = clave
    },
    /** Anota el lote observado. Si el aviso no llegó a salir (por ejemplo, tras compactar), no cuenta como dado. */
    anotar(messages: SessionV1.WithParts[], userID: MessageID) {
      const anotados = recordarComprobacion(messages, userID, resultado, avisadas)
      if (anotados === messages) precision = undefined
      return anotados
    },
    observe(parts: ReadonlyArray<SessionV1.Part>, todos: ReadonlyArray<Todo.Info>) {
      aviso = undefined
      resultado = undefined
      avisadas = avisadasVigentes(dadas(), parts)
      precision = falloDelLote(parts) ? undefined : precisionDelLote(parts, avisadas)?.clave
      const tools = parts.filter(
        (part): part is SessionV1.ToolPart =>
          part.type === "tool" &&
          !part.metadata?.providerExecuted &&
          !(part.state.status === "error" && part.state.metadata?.interrupted === true),
      )
      // La confirmación del plan o del avance por archivo ya informa de la siguiente etapa.
      if (
        !Todo.pendientes(todos) ||
        tools.some(
          (part) =>
            part.tool === "todowrite" ||
            (part.state.status === "completed" && part.state.metadata[AVANCE_AUTOMATICO] === true),
        )
      ) {
        steps = 0
        return
      }
      // Un lote paralelo cuenta como un paso; los pasos de sesiones hijas nunca llegan aquí.
      steps = tools.length ? steps + 1 : 0
      // Incluso al tercer paso, el aviso de una prueba fallida tiene prioridad sobre el plan.
      if (
        tools.some(
          (part) =>
            part.state.status !== "completed" ||
            (terminales.has(part.tool) && !avisaResultado(part.tool, part.state.metadata)),
        )
      )
        return
      // El aviso de avance añade un mensaje al final que ocultaría la advertencia del resultado.
      if (precision) return
      const actual = todos.find((todo) => todo.status === "in_progress")
      if (
        steps >= TODO_TOOL_STEPS ||
        (actual &&
          tools.some(
            (part) =>
              ["edit", "write", "apply_patch", "multiedit"].includes(part.tool) && part.state.status === "completed",
          ))
      ) {
        aviso = avisoAvance(actual?.content, todos.find((todo) => todo.status === "pending")?.content)
        return
      }
      const last = tools.findLast(
        (part) => part.state.status === "completed" && avisaResultado(part.tool, part.state.metadata),
      )
      if (!last) return
      const texto = avanceEnResultado(todos)
      if (texto) resultado = { id: last.id, texto }
    },
    /** El aviso hablaba de un paso que el resumen ya ocultó. La cuenta sigue: vuelve tras el próximo trabajo, no antes. */
    compactado() {
      aviso = undefined
    },
    next() {
      if (!aviso) return
      const text = aviso
      aviso = undefined
      steps = 0
      return text
    },
  }
}

/**
 * Aviso de precisión o de comprobación fallida de un lote que se compactó antes de que el modelo lo leyera. Vive en memoria
 * dentro de una ejecución del bucle: ni detener el turno ni reanudarlo deja nada.
 */
export function avisoPendiente() {
  // La última respuesta: ninguna petición posterior ha llegado al modelo con sus resultados.
  let respuesta: { id: MessageID; avisadas?: ReadonlySet<string> } | undefined
  let precision: { clave: string; aviso: string } | undefined
  let fallo: string | undefined
  // El ayudante recibe precisión incluso cuando falla una prueba del lote. Solo recordar lo que llegó al modelo.
  let dadas = new Set<string>()
  let ofrecida: string | undefined
  return {
    /** Solo el último lote del ayudante. El trabajo por paso no depende de la longitud de la conversación. */
    anotarPrecision(messages: SessionV1.WithParts[], userID: MessageID) {
      const last = messages.at(-1)
      if (last && Continuidad.pedidoReal(last)) dadas.clear()
      if (last?.info.role !== "assistant" || last.info.parentID !== userID || last.info.error) return messages
      if (dadas.size) dadas = avisadasVigentes(dadas, last.parts)
      const hallada = precisionDelLote(last.parts, dadas)
      ofrecida = hallada?.clave
      return hallada ? conNota(messages, hallada.part, textoParaElModelo(hallada.part.tool, hallada.aviso)) : messages
    },
    /** Un rechazo por tamaño no confirma la entrega. La conversación principal lleva sus propias claves en todoProgress. */
    respondio(id: MessageID, avisadas?: ReadonlySet<string>) {
      if (!avisadas && ofrecida) {
        dadas.delete(ofrecida)
        dadas.add(ofrecida)
        // Ante demasiadas fórmulas distintas se puede repetir la más antigua, nunca silenciar una nueva.
        if (dadas.size > 128) dadas.delete(dadas.values().next().value!)
      }
      ofrecida = undefined
      respuesta = { id, avisadas }
      precision = undefined
      fallo = undefined
    },
    /** Antes de resumir. Si la petición siguiente a otro resumen fue rechazada, lo que llevaba sigue pendiente. */
    compactar(messages: readonly SessionV1.WithParts[]) {
      ofrecida = undefined
      const lote = messages.findLast((message) => message.info.id === respuesta?.id)
      const avisadas = respuesta?.avisadas
      respuesta = undefined
      if (lote?.info.role !== "assistant" || lote.info.error) return
      const fallida = avisadas && falloDelLote(lote.parts)
      if (fallida?.state.status === "completed") {
        fallo = `Una comprobación del último paso antes del resumen ${terminoMal(fallida.state.metadata.exit)}`
        return
      }
      const vigentes = avisadasVigentes(avisadas ?? dadas, lote.parts)
      if (!avisadas) dadas = vigentes
      const hallada = precisionDelLote(lote.parts, vigentes)
      precision = hallada && { clave: hallada.clave, aviso: hallada.aviso }
    },
    /**
     * Lo añade a la copia de la continuación. Lo guardado no cambia. No abre los archivos: un cambio hecho fuera de la sesión
     * durante el resumen no se conoce, y por eso el texto es condicional.
     */
    entregar(messages: SessionV1.WithParts[], userID: MessageID) {
      const last = messages.at(-1)
      if (last?.info.id !== userID) return
      ofrecida = precision?.clave
      const aviso =
        fallo ??
        (precision &&
          `Sobre la última edición antes del resumen, si la fórmula sigue en el archivo. ${textoParaElModelo("edit", precision.aviso)}`)
      if (!aviso) return
      const part: SessionV1.TextPart = {
        id: PartID.ascending(),
        messageID: userID,
        sessionID: last.info.sessionID,
        type: "text",
        text: `<system-reminder>\n${aviso}\n</system-reminder>`,
        synthetic: true,
      }
      return {
        clave: precision?.clave,
        messages: [...messages.slice(0, -1), { ...last, parts: [...last.parts, part] }],
      }
    },
  }
}

export const apply = Effect.fn("SessionReminders.apply")(function* (input: {
  messages: SessionV1.WithParts[]
  agent: Agent.Info
  session: Session.Info
  todo?: string
}) {
  const flags = yield* RuntimeFlags.Service
  const fsys = yield* FSUtil.Service
  const sessions = yield* Session.Service
  const userMessage = input.messages.findLast((msg) => msg.info.role === "user")
  if (!userMessage) return input.messages

  if (input.todo) {
    const id = MessageID.ascending()
    // Efímero y al final: solo el siguiente turno lo recibe; no acumula avisos ni altera la compactación.
    input.messages.push({
      info: { ...userMessage.info, id, time: { created: Date.now() } },
      parts: [
        {
          id: PartID.ascending(),
          messageID: id,
          sessionID: input.session.id,
          type: "text",
          text: `<system-reminder>\n${input.todo}\n</system-reminder>`,
          synthetic: true,
        },
      ],
    })
  }

  // Lazunox (2C): con LAZUNOX_PLAN=1 el modo plan de la app usa el mismo ciclo que el experimental (aviso al entrar, cambio a build).
  if (!flags.experimentalPlanMode && !flags.lazunoxPlan) {
    if (input.agent.name === "plan") {
      userMessage.parts.push({
        id: PartID.ascending(),
        messageID: userMessage.info.id,
        sessionID: userMessage.info.sessionID,
        type: "text",
        text: PROMPT_PLAN,
        synthetic: true,
      })
    }
    const wasPlan = input.messages.some((msg) => msg.info.role === "assistant" && msg.info.agent === "plan")
    if (wasPlan && input.agent.name === "build") {
      userMessage.parts.push({
        id: PartID.ascending(),
        messageID: userMessage.info.id,
        sessionID: userMessage.info.sessionID,
        type: "text",
        text: BUILD_SWITCH,
        synthetic: true,
      })
    }
    return input.messages
  }

  const assistantMessage = input.messages.findLast((msg) => msg.info.role === "assistant")
  if (input.agent.name !== "plan" && assistantMessage?.info.agent === "plan") {
    const ctx = yield* InstanceState.context
    const plan = Session.plan(input.session, ctx)
    const exists = yield* fsys.existsSafe(plan)
    const part = yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: userMessage.info.id,
      sessionID: userMessage.info.sessionID,
      type: "text",
      text: BUILD_SWITCH,
      synthetic: true,
      metadata: { [Detenido.ESTADO]: true },
    })
    userMessage.parts.push(part)
    // Aparte: es una orden, y si la persona detiene este turno deja de valer. El cambio de modo, no.
    if (exists)
      userMessage.parts.push(
        yield* sessions.updatePart({
          id: PartID.ascending(),
          messageID: userMessage.info.id,
          sessionID: userMessage.info.sessionID,
          type: "text",
          text: `A plan file exists at ${plan}. You should execute on the plan defined within it`,
          synthetic: true,
        }),
      )
    return input.messages
  }

  if (input.agent.name !== "plan" || assistantMessage?.info.agent === "plan") return input.messages

  const ctx = yield* InstanceState.context
  const plan = Session.plan(input.session, ctx)
  const exists = yield* fsys.existsSafe(plan)
  if (!exists) yield* fsys.ensureDir(path.dirname(plan)).pipe(Effect.catch(Effect.die))
  const part = yield* sessions.updatePart({
    id: PartID.ascending(),
    messageID: userMessage.info.id,
    sessionID: userMessage.info.sessionID,
    type: "text",
    text: (flags.lazunoxPlan ? PLAN_APP : PLAN_MODE).replace("${planInfo}", () =>
      exists
        ? `A plan file already exists at ${plan}. You can read it and make incremental edits using the edit tool.`
        : `No plan file exists yet. You should create your plan at ${plan} using the write tool.`,
    ),
    synthetic: true,
    metadata: { [Detenido.ESTADO]: true },
  })
  userMessage.parts.push(part)
  return input.messages
})

export * as SessionReminders from "./reminders"
