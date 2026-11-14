import { describe, expect } from "bun:test"
import { Context, Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Config } from "../../src/config/config"
import { InstanceState } from "../../src/effect/instance-state"
import path from "path"
import { SessionReminders } from "../../src/session/reminders"
import { SessionPrompt } from "../../src/session/prompt"
import { Session } from "../../src/session/session"
import { Todo } from "../../src/session/todo"
import { reply } from "../lib/llm-server"
import { TestConfig } from "../fixture/config"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { proveedor, raizSinServidor, reemplazos, sesionConPeticion, todasLasPartes } from "./bucle-util"

// Transporte SSE en memoria: se ejercitan el proveedor AI SDK, el procesador y las herramientas reales sin abrir puertos.
class PlanProvider extends Context.Service<
  PlanProvider,
  {
    push: (...replies: ReturnType<typeof reply>[]) => Effect.Effect<void>
    text: (text: string) => Effect.Effect<void>
    tool: (name: string, input: unknown) => Effect.Effect<void>
    inputs: Effect.Effect<Record<string, unknown>[]>
    calls: Effect.Effect<number>
    fetch: typeof fetch
  }
>()("test/PlanProvider") {}

const transporte = LayerNode.make({
  service: PlanProvider,
  deps: [],
  layer: Layer.sync(PlanProvider, () => {
    const queue: ReturnType<typeof reply>[] = []
    const inputs: Record<string, unknown>[] = []
    return PlanProvider.of({
      push: (...replies) =>
        Effect.sync(() => {
          queue.push(...replies)
        }),
      text: (text) =>
        Effect.sync(() => {
          queue.push(reply().text(text).stop())
        }),
      tool: (name, input) =>
        Effect.sync(() => {
          queue.push(reply().tool(name, input))
        }),
      inputs: Effect.sync(() => [...inputs]),
      calls: Effect.sync(() => inputs.length),
      fetch: Object.assign(
        async (url: RequestInfo | URL, init?: RequestInit) => {
          const input = (await new Request(url, init).json()) as Record<string, unknown>
          inputs.push(input)
          const response = queue.shift()?.item()
          if (!response || response.type !== "sse") throw new Error("No hay respuesta SSE preparada")
          return new Response(
            [...response.head, ...response.tail].map((line) => `data: ${JSON.stringify(line)}\n\n`).join("") +
              "data: [DONE]\n\n",
            {
              headers: { "content-type": "text/event-stream" },
            },
          )
        },
        { preconnect: () => undefined },
      ),
    })
  }),
})

const config = LayerNode.make({
  service: Config.Service,
  deps: [transporte],
  layer: Layer.effect(
    Config.Service,
    Effect.gen(function* () {
      const llm = yield* PlanProvider
      return TestConfig.make({
        get: () =>
          Effect.succeed({
            provider: {
              test: {
                ...proveedor("http://plan.test/v1").provider.test,
                options: { apiKey: "test-key", baseURL: "http://plan.test/v1", fetch: llm.fetch },
              },
            },
          }),
      })
    }),
  ),
})

const it = testEffect(
  LayerNode.compile(LayerNode.group([raizSinServidor, transporte]), [...reemplazos, [Config.node, config]]),
)
const useServerConfig = Effect.fn("test.planConfig")(function* () {
  const instance = yield* TestInstance
  return { dir: instance.directory, llm: yield* PlanProvider }
})

const tarea = (status = "in_progress"): Todo.Info => ({
  id: "etapa",
  content: "Crear el juego",
  priority: "medium",
  status,
  verificar: "Revisar el juego",
})
const aviso = SessionReminders.avisoAvance(tarea().content, undefined)
const siguiente = (status = "pending"): Todo.Info => ({
  content: "Verificar el juego",
  status,
  priority: "medium",
})
const pasos = (n: number) => Array.from({ length: n }, () => reply().tool("glob", { pattern: "*.txt" }))
const mensajes = (input: Record<string, unknown>) => JSON.stringify(input.messages)

describe("V28: avance del plan en el bucle real", () => {
  it.instance("write exitoso avisa en la próxima petición con ambos nombres, una sola vez y sin guardarse", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("crea y revisa el juego")
      const todos = yield* Todo.Service
      yield* todos.update({ sessionID: session.id, todos: [tarea(), siguiente()] })
      yield* llm.push(
        reply().tool("write", { filePath: path.join(dir, "juego.txt"), content: "juego" }),
        ...pasos(1),
        reply().tool("todowrite", { todos: [tarea("completed"), siguiente("in_progress")] }),
        reply().tool("todowrite", { todos: [tarea("completed"), siguiente("completed")] }),
        reply().text("Listo").stop(),
      )
      yield* prompt.loop({ sessionID: session.id })
      const inputs = yield* llm.inputs
      const recordatorio = SessionReminders.avisoAvance(tarea().content, siguiente().content)
      expect(inputs.flatMap((input, i) => (mensajes(input).includes(recordatorio) ? [i] : []))).toEqual([1])
      expect(mensajes(inputs[1]!)).toContain("Si «Crear el juego» ya está lista")
      expect(mensajes(inputs[1]!)).toContain("pon «Verificar el juego» in_progress junto con tu próxima herramienta")
      expect(mensajes(inputs[1]!)).toContain("si no, sigue sin llamar a todowrite")
      expect(JSON.stringify((yield* todasLasPartes(session.id)).partes)).not.toContain(recordatorio)
      expect(inputs.some((input) => mensajes(input).includes(SessionReminders.TODO_CLOSE))).toBe(false)
      expect(yield* Effect.promise(() => Bun.file(path.join(dir, "juego.txt")).text())).toBe("juego")
    }),
  )

  it.instance("write fallido no dispara el aviso temprano", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("crea el juego")
      const todos = yield* Todo.Service
      yield* todos.update({ sessionID: session.id, todos: [tarea()] })
      // Escribir encima del directorio falla en ambos sistemas, sin depender de permisos Unix.
      yield* llm.push(
        reply().tool("write", { filePath: dir, content: "juego" }),
        reply().text("No pude escribir").stop(),
        reply().tool("todowrite", { todos: [tarea("cancelled")] }),
      )
      yield* prompt.loop({ sessionID: session.id })
      expect((yield* llm.inputs).some((input) => mensajes(input).includes(aviso))).toBe(false)
      expect(
        (yield* todasLasPartes(session.id)).partes.some(
          (part) => part.type === "tool" && part.tool === "write" && part.state.status === "error",
        ),
      ).toBe(true)
    }),
  )

  it.instance("write junto con todowrite no dispara aviso aunque quedan tareas pendientes", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("crea el juego")
      const todos = yield* Todo.Service
      yield* todos.update({ sessionID: session.id, todos: [tarea(), siguiente()] })
      yield* llm.push(
        reply()
          .toolAt(0, "todowrite", { todos: [tarea("completed"), siguiente("in_progress")] })
          .toolAt(1, "write", { filePath: path.join(dir, "juego.txt"), content: "juego" }),
        ...pasos(2),
        reply().tool("todowrite", { todos: [tarea("completed"), siguiente("completed")] }),
        reply().text("Listo").stop(),
      )
      yield* prompt.loop({ sessionID: session.id })
      expect(
        (yield* llm.inputs).some((input) =>
          mensajes(input).includes(SessionReminders.avisoAvance(siguiente().content, undefined)),
        ),
      ).toBe(false)
      expect((yield* llm.inputs).some((input) => mensajes(input).includes(aviso))).toBe(false)
      expect(
        (yield* todasLasPartes(session.id)).partes.some(
          (part) => part.type === "tool" && part.tool === "write" && part.state.status === "completed",
        ),
      ).toBe(true)
    }),
  )

  it.instance("sin tarea in_progress, write no avisa antes de los tres pasos", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("crea el juego")
      const todos = yield* Todo.Service
      yield* todos.update({ sessionID: session.id, todos: [tarea("pending")] })
      yield* llm.push(
        reply().tool("write", { filePath: path.join(dir, "juego.txt"), content: "juego" }),
        ...pasos(2),
        reply().tool("todowrite", { todos: [tarea("completed")] }),
        reply().text("Listo").stop(),
      )
      yield* prompt.loop({ sessionID: session.id })
      const recordatorio = SessionReminders.avisoAvance(undefined, tarea().content)
      expect((yield* llm.inputs).flatMap((input, i) => (mensajes(input).includes(recordatorio) ? [i] : []))).toEqual([
        3,
      ])
    }),
  )

  it.instance("avisa a los 3 pasos, una sola vez, y espera otros 3; los avisos no se guardan", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("crea el juego")
      const todos = yield* Todo.Service
      yield* todos.update({ sessionID: session.id, todos: [tarea()] })
      yield* llm.push(...pasos(SessionReminders.TODO_TOOL_STEPS * 2 + 1), reply().text("Listo").stop())
      yield* llm.tool("todowrite", { todos: [tarea("completed")] })
      yield* prompt.loop({ sessionID: session.id })

      const inputs = yield* llm.inputs
      expect(inputs.flatMap((input, i) => (mensajes(input).includes(aviso) ? [i] : []))).toEqual([3, 6])
      expect(inputs.filter((input) => mensajes(input).includes(SessionReminders.TODO_CLOSE))).toHaveLength(1)
      expect(JSON.stringify((yield* todasLasPartes(session.id)).partes)).not.toContain(aviso)
      expect((yield* todos.get(session.id))[0]!.status).toBe("completed")
    }),
  )

  it.instance("todowrite reinicia el contador incluso si quedan tareas pendientes", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("crea el juego")
      const todos = yield* Todo.Service
      yield* todos.update({ sessionID: session.id, todos: [tarea()] })
      yield* llm.push(
        ...pasos(2),
        reply().tool("todowrite", { todos: [tarea()] }),
        ...pasos(3),
        reply().text("Listo").stop(),
      )
      yield* llm.tool("todowrite", { todos: [tarea("completed")] })
      yield* prompt.loop({ sessionID: session.id })
      expect((yield* llm.inputs).flatMap((input, i) => (mensajes(input).includes(aviso) ? [i] : []))).toEqual([6])
    }),
  )

  it.instance("cierre: exactamente un turno con solo todowrite; conserva verificar y admite cancelled con motivo", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("termina lo posible")
      const todos = yield* Todo.Service
      yield* todos.update({
        sessionID: session.id,
        todos: [tarea(), { ...tarea("pending"), id: "opcional", content: "Publicar" }],
      })
      yield* llm.text("Listo")
      yield* llm.tool("todowrite", {
        todos: [
          { id: "etapa", content: "Crear el juego", status: "completed", priority: "medium" },
          {
            id: "opcional",
            content: "Publicar: cancelled porque no se pidió despliegue",
            status: "cancelled",
            priority: "medium",
          },
        ],
      })
      yield* prompt.loop({ sessionID: session.id })
      const inputs = yield* llm.inputs
      expect(inputs).toHaveLength(2)
      expect(mensajes(inputs[1]!)).toContain(SessionReminders.TODO_CLOSE)
      expect(inputs[1]!.tools).toMatchObject([{ type: "function", function: { name: "todowrite" } }])
      expect(inputs[1]!.tools).toHaveLength(1)
      expect(inputs[1]!.max_tokens).toBe(2048)
      expect((yield* todos.get(session.id)).map((todo) => [todo.status, todo.verificar])).toEqual([
        ["completed", "Revisar el juego"],
        ["cancelled", "Revisar el juego"],
      ])
    }),
  )

  it.instance("si ignora el cierre termina sin bucle ni otro aviso al volver a pedir loop", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("termina")
      const todos = yield* Todo.Service
      yield* todos.update({ sessionID: session.id, todos: [tarea("pending")] })
      yield* llm.text("Listo")
      yield* llm.text("Ya terminé")
      const result = yield* prompt.loop({ sessionID: session.id })
      expect(result.info.role === "assistant" && result.info.error).toBeUndefined()
      expect(yield* llm.calls).toBe(2)
      expect((yield* todos.get(session.id))[0]!.status).toBe("pending")
      yield* prompt.loop({ sessionID: session.id })
      expect(yield* llm.calls).toBe(2)
    }),
  )

  it.instance("otra herramienta durante el cierre no se ejecuta ni provoca otro turno", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("termina")
      const todos = yield* Todo.Service
      yield* todos.update({ sessionID: session.id, todos: [tarea()] })
      yield* llm.text("Listo")
      yield* llm.tool("write", { filePath: path.join(dir, "no-escribir.txt"), content: "prohibido" })
      const result = yield* prompt.loop({ sessionID: session.id })
      expect(result.info.role === "assistant" && result.info.error).toBeUndefined()
      expect(yield* Effect.promise(() => Bun.file(path.join(dir, "no-escribir.txt")).exists())).toBe(false)
      expect(yield* llm.calls).toBe(2)
      expect((yield* todos.get(session.id))[0]!.status).toBe("in_progress")
    }),
  )

  it.instance("sin lista no hay recordatorios ni cierre adicional", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("busca")
      yield* llm.push(...pasos(9), reply().text("Listo").stop())
      yield* prompt.loop({ sessionID: session.id })
      expect(yield* llm.calls).toBe(10)
      expect((yield* llm.inputs).some((input) => mensajes(input).includes(aviso))).toBe(false)
    }),
  )

  it.instance("los pasos de una sesión hija no avisan ni cuentan en la principal", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const { prompt, session, sessions } = yield* sesionConPeticion("coordina")
      const todos = yield* Todo.Service
      yield* todos.update({ sessionID: session.id, todos: [tarea()] })
      const child = yield* sessions.create({ parentID: session.id, title: "Ayudante", permission: session.permission })
      yield* prompt.prompt({
        sessionID: child.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "busca" }],
      })
      yield* todos.update({ sessionID: child.id, todos: [tarea()] })
      yield* llm.push(
        reply().tool("write", { filePath: path.join(dir, "ayudante.txt"), content: "listo" }),
        ...pasos(8),
        reply().text("Ayudante listo").stop(),
      )
      yield* prompt.loop({ sessionID: child.id })
      expect(yield* llm.calls).toBe(10)
      yield* llm.push(
        ...pasos(2),
        reply().text("Listo").stop(),
        reply().tool("todowrite", { todos: [tarea("completed")] }),
      )
      yield* prompt.loop({ sessionID: session.id })
      expect(yield* llm.calls).toBe(14)
      expect((yield* llm.inputs).some((input) => mensajes(input).includes(aviso))).toBe(false)
      expect((yield* todos.get(child.id))[0]!.status).toBe("in_progress")
      expect(yield* Effect.promise(() => Bun.file(path.join(dir, "ayudante.txt")).text())).toBe("listo")
    }),
  )

  it.instance("el modo plan no recibe avisos ni cierre forzado", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const todos = yield* Todo.Service
      const session = yield* sessions.create({
        title: "Plan",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      const instance = yield* InstanceState.context
      const plan = Session.plan(session, instance)
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "plan",
        noReply: true,
        parts: [{ type: "text", text: "planifica" }],
      })
      yield* todos.update({ sessionID: session.id, todos: [tarea()] })
      yield* llm.push(
        reply().tool("write", { filePath: plan, content: "plan" }),
        ...pasos(8),
        reply().text("Plan listo").stop(),
      )
      yield* prompt.loop({ sessionID: session.id })
      expect(yield* llm.calls).toBe(10)
      expect((yield* llm.inputs).some((input) => mensajes(input).includes(aviso))).toBe(false)
      expect(yield* Effect.promise(() => Bun.file(plan).text())).toBe("plan")
    }),
  )

  it.instance("un lote de 8 herramientas cuenta como un solo paso", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("busca en paralelo")
      const todos = yield* Todo.Service
      yield* todos.update({ sessionID: session.id, todos: [tarea()] })
      const batch = Array.from({ length: 8 }, (_, i) => i).reduce(
        (batch, i) => batch.toolAt(i, "glob", { pattern: `${i}.txt` }),
        reply(),
      )
      yield* llm.push(
        batch,
        ...pasos(2),
        reply().text("Listo").stop(),
        reply().tool("todowrite", { todos: [tarea("completed")] }),
      )
      yield* prompt.loop({ sessionID: session.id })
      expect((yield* llm.inputs).flatMap((input, i) => (mensajes(input).includes(aviso) ? [i] : []))).toEqual([3])
      expect(yield* llm.calls).toBe(5)
    }),
  )

  it.instance("la compactación conserva el contador y verificar, y no cuenta su turno de resumen", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("crea el juego por etapas")
      const todos = yield* Todo.Service
      yield* todos.update({ sessionID: session.id, todos: [tarea()] })
      yield* llm.push(
        ...pasos(1),
        reply().tool("glob", { pattern: "*.txt" }).usage({ input: 95000, output: 10 }),
        reply().text("Resumen: continuar con la etapa del juego.").stop(),
        ...pasos(1),
        reply().text("Listo").stop(),
        reply().tool("todowrite", {
          todos: [{ id: "etapa", content: "Crear el juego", status: "completed", priority: "medium" }],
        }),
      )
      yield* prompt.loop({ sessionID: session.id })
      const inputs = yield* llm.inputs
      expect(inputs).toHaveLength(6)
      expect(inputs.flatMap((input, i) => (mensajes(input).includes(aviso) ? [i] : []))).toEqual([4])
      expect(mensajes(inputs[3]!)).toContain("Revisar el juego")
      expect(
        (yield* todasLasPartes(session.id)).msgs.some((msg) => msg.info.role === "assistant" && msg.info.summary),
      ).toBe(true)
      expect((yield* todos.get(session.id))[0]!).toMatchObject({ status: "completed", verificar: "Revisar el juego" })
    }),
  )

  it.instance("el cierre ejecuta el verificar heredado por la herramienta real", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("termina y comprueba")
      const todos = yield* Todo.Service
      yield* todos.update({ sessionID: session.id, todos: [{ ...tarea(), verificar: "$ echo v27 > verificada.txt" }] })
      yield* llm.text("Listo")
      yield* llm.tool("todowrite", {
        todos: [{ id: "etapa", content: "Crear el juego", status: "completed", priority: "medium" }],
      })
      yield* prompt.loop({ sessionID: session.id })
      expect(yield* llm.calls).toBe(2)
      expect(yield* Effect.promise(() => Bun.file(path.join(dir, "verificada.txt")).text())).toContain("v27")
      expect((yield* todos.get(session.id))[0]!).toMatchObject({
        status: "completed",
        verificar: "$ echo v27 > verificada.txt",
      })
    }),
  )

  it.instance("una lista ya completa no fuerza cierre", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("termina")
      const todos = yield* Todo.Service
      yield* todos.update({ sessionID: session.id, todos: [tarea("completed")] })
      yield* llm.text("Listo")
      yield* prompt.loop({ sessionID: session.id })
      expect(yield* llm.calls).toBe(1)
    }),
  )

  it.instance("una comprobación fallida deja la tarea en curso y no repite el cierre", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("comprueba")
      const todos = yield* Todo.Service
      yield* todos.update({ sessionID: session.id, todos: [{ ...tarea(), verificar: "$ exit 3" }] })
      yield* llm.text("Listo")
      yield* llm.tool("todowrite", {
        todos: [{ id: "etapa", content: "Crear el juego", status: "completed", priority: "medium" }],
      })
      yield* prompt.loop({ sessionID: session.id })
      expect(yield* llm.calls).toBe(2)
      expect((yield* todos.get(session.id))[0]!.status).toBe("in_progress")
    }),
  )

  it.instance("si todowrite está denegado no llama al modelo para el cierre ni deja un mensaje vacío", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const todos = yield* Todo.Service
      const session = yield* sessions.create({
        title: "Sin todowrite",
        permission: [
          { permission: "*", pattern: "*", action: "allow" },
          { permission: "todowrite", pattern: "*", action: "deny" },
        ],
      })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "termina" }],
      })
      yield* todos.update({ sessionID: session.id, todos: [tarea()] })
      yield* llm.text("Listo")
      yield* prompt.loop({ sessionID: session.id })
      expect(yield* llm.calls).toBe(1)
      expect((yield* todasLasPartes(session.id)).msgs.filter((msg) => msg.info.role === "assistant")).toHaveLength(1)
    }),
  )
})
