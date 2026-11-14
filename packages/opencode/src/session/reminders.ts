import path from "path"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect } from "effect"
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
import { Todo } from "./todo"
import { marcaModoPlan } from "./plan-modo"

export const TODO_TOOL_STEPS = 8
export const TODO_CLOSE_TOKENS = 2048
export const TODO_PROGRESS =
  "Actualiza el plan con todowrite: marca como completed lo terminado y pon in_progress lo que estás haciendo."
export const TODO_CLOSE =
  "Antes de terminar, actualiza el plan con todowrite: marca completed lo hecho y cancelled lo que no harás, con un motivo breve en el contenido. Conserva los criterios verificar. Este es el único turno de cierre: usa solo todowrite y no añadas explicaciones ni hagas más trabajo."

export function tracksTodos(session: Pick<Session.Info, "parentID" | "permission">, agent: string) {
  return session.parentID === undefined && agent !== "plan" && !marcaModoPlan(session.permission)
}

/** Estado del bucle principal, fuera del historial que puede eliminar la compactación. */
export function todoProgress() {
  let steps = 0
  return {
    observe(parts: ReadonlyArray<SessionV1.Part>, todos: ReadonlyArray<Todo.Info>) {
      const tools = parts.filter(
        (part): part is SessionV1.ToolPart =>
          part.type === "tool" &&
          !part.metadata?.providerExecuted &&
          !(part.state.status === "error" && part.state.metadata?.interrupted === true),
      )
      if (!Todo.pendientes(todos) || tools.some((part) => part.tool === "todowrite")) {
        steps = 0
        return
      }
      // Un lote paralelo cuenta como un paso; los pasos de sesiones hijas nunca llegan aquí.
      steps = tools.length ? steps + 1 : 0
    },
    next() {
      if (steps < TODO_TOOL_STEPS) return
      steps = 0
      return TODO_PROGRESS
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
      text: exists
        ? `${BUILD_SWITCH}\n\nA plan file exists at ${plan}. You should execute on the plan defined within it`
        : BUILD_SWITCH,
      synthetic: true,
    })
    userMessage.parts.push(part)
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
  })
  userMessage.parts.push(part)
  return input.messages
})

export * as SessionReminders from "./reminders"
