import { describe, expect, test } from "bun:test"
import { Context, Effect, Layer, Schema } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Config } from "../../src/config/config"
import { InstanceState } from "../../src/effect/instance-state"
import path from "path"
import { SessionReminders } from "../../src/session/reminders"
import { SessionPrompt } from "../../src/session/prompt"
import { Session } from "../../src/session/session"
import { Todo } from "../../src/session/todo"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { reply } from "../lib/llm-server"
import { TestConfig } from "../fixture/config"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { conEntorno, proveedor, raizSinServidor, reemplazos, sesionConPeticion, todasLasPartes } from "./bucle-util"

// Transporte SSE en memoria: se ejercitan el proveedor AI SDK, el procesador y las herramientas reales sin abrir puertos.
class PlanProvider extends Context.Service<
  PlanProvider,
  {
    push: (...replies: ReturnType<typeof reply>[]) => Effect.Effect<void>
    title: (text: string) => Effect.Effect<void>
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
    let title: string | undefined
    const queue: ReturnType<typeof reply>[] = []
    const inputs: Record<string, unknown>[] = []
    return PlanProvider.of({
      title: (text) =>
        Effect.sync(() => {
          title = text
        }),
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
          const response =
            title && JSON.stringify(input.messages).includes("Return it inside <title>")
              ? reply().text(title).stop().item()
              : queue.shift()?.item()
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
const sugerencias = (input: Record<string, unknown>) => mensajes(input).split("Plan: si «").length - 1

for (const flag of [undefined, "1"]) {
  it.instance(`aviso tras la última escritura sin plan, solo para el modelo (opción ${flag ?? "ausente"})`, () =>
    conEntorno("LAZUNOX_COMPROBAR_EDICION", flag, () =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useServerConfig()
        const { prompt, session } = yield* sesionConPeticion("guarda el resultado")
        yield* llm.push(
          reply().tool("write", { filePath: path.join(dir, "resultado.txt"), content: "resultado" }),
          ...pasos(1),
          reply().text("Listo").stop(),
        )
        yield* prompt.loop({ sessionID: session.id })
        const inputs = yield* llm.inputs
        const nota = "Tras el último cambio y antes de terminar"
        expect(inputs.map((input) => mensajes(input).split(nota).length - 1)).toEqual([0, flag ? 1 : 0, 0])
        expect(JSON.stringify((yield* todasLasPartes(session.id)).partes)).not.toContain(nota)
      }),
    ),
  )
}

for (const plan of [false, true]) {
  it.instance(`precisión al escribir ${plan ? "con" : "sin"} plan: una sola nota en la siguiente petición`, () =>
    conEntorno("LAZUNOX_COMPROBACION", "0", () =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useServerConfig()
        const { prompt, session } = yield* sesionConPeticion("guarda el cálculo del juego")
        const todos = yield* Todo.Service
        if (plan) yield* todos.update({ sessionID: session.id, todos: [tarea()] })
        const filePath = path.join(dir, "juego.js")
        const content = "export function puntos(a, b) {\n  return Math.floor(a * (1 - b / 100))\n}\n"
        yield* llm.push(
          reply().tool("write", { filePath, content }),
          plan ? reply().tool("todowrite", { todos: [tarea("completed")] }) : pasos(1)[0]!,
          reply().text("Guardado.").stop(),
        )
        yield* prompt.loop({ sessionID: session.id })
        const inputs = yield* llm.inputs
        const nota = "Precisión en Math.floor"
        expect(inputs.map((input) => mensajes(input).split(nota).length - 1)).toEqual([0, 1, 0])
        const resultados = (inputs[1]!.messages as { role: string; content: string }[]).filter((m) => m.role === "tool")
        expect(resultados[0]!.content).toContain(nota)
        expect(JSON.stringify((yield* todasLasPartes(session.id)).partes)).not.toContain(nota)
        expect(yield* Effect.promise(() => Bun.file(filePath).text())).toBe(content)
      }),
    ),
  )
}

describe("V28: avance del plan en el bucle real", () => {
  it.instance(
    "write exitoso añade un aviso efímero en la próxima petición con ambos nombres, una sola vez y sin guardarse",
    () =>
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
        expect(sugerencias(inputs[1]!)).toBe(0)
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
      expect(JSON.stringify(yield* llm.inputs)).not.toContain("Tras el último cambio y antes de terminar")
      expect((yield* llm.inputs).some((input) => mensajes(input).includes(aviso))).toBe(false)
      expect(
        (yield* todasLasPartes(session.id)).partes.some(
          (part) => part.type === "tool" && part.tool === "write" && part.state.status === "error",
        ),
      ).toBe(true)
    }),
  )

  it.instance("write junto con todowrite no dispara el aviso efímero aunque quedan tareas pendientes", () =>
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
      expect(sugerencias((yield* llm.inputs)[1]!)).toBe(0)
      expect(
        (yield* todasLasPartes(session.id)).partes.some(
          (part) => part.type === "tool" && part.tool === "write" && part.state.status === "completed",
        ),
      ).toBe(true)
    }),
  )

  for (const orden of ["plan primero", "plan al final"]) {
    it.instance(`avance por lote: ${orden}, la confirmación basta junto al terminal`, () =>
      Effect.gen(function* () {
        const { llm } = yield* useServerConfig()
        const { prompt, session } = yield* sesionConPeticion("termina la primera etapa y revisa el juego")
        const todos = yield* Todo.Service
        yield* todos.update({ sessionID: session.id, todos: [tarea(), siguiente()] })
        const actualiza = { todos: [tarea("completed"), siguiente("in_progress")] }
        const comprobar = { command: "echo listo", description: "Revisar" }
        yield* llm.push(
          orden === "plan primero"
            ? reply().toolAt(0, "todowrite", actualiza).toolAt(1, "bash", comprobar)
            : reply().toolAt(0, "bash", comprobar).toolAt(1, "todowrite", actualiza),
          reply().tool("todowrite", { todos: [tarea("completed"), siguiente("completed")] }),
          reply().text("Listo").stop(),
        )
        yield* prompt.loop({ sessionID: session.id })
        const inputs = yield* llm.inputs
        expect(inputs).toHaveLength(3)
        expect(mensajes(inputs[1]!)).toContain("En curso: «Verificar el juego»")
        expect(inputs.map(sugerencias)).toEqual([0, 0, 0])
      }),
    )
  }

  it.instance("avance por lote: dos resultados correctos solo reciben una sugerencia, sin guardarla", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("comprueba en paralelo")
      const todos = yield* Todo.Service
      yield* todos.update({ sessionID: session.id, todos: [tarea()] })
      yield* llm.push(
        reply()
          .toolAt(0, "bash", { command: "echo uno", description: "Primera" })
          .toolAt(1, "bash", { command: "echo dos", description: "Segunda" }),
        ...pasos(1),
        reply().tool("todowrite", { todos: [tarea("completed")] }),
        reply().text("Listo").stop(),
      )
      yield* prompt.loop({ sessionID: session.id })
      expect((yield* llm.inputs).map(sugerencias)).toEqual([0, 1, 0, 0])
      expect(JSON.stringify((yield* todasLasPartes(session.id)).partes)).not.toContain("Plan: si «")
    }),
  )

  it.instance("avance y lectura: la sugerencia acompaña al resultado correcto, nunca a la búsqueda", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("comprueba y busca en paralelo")
      const todos = yield* Todo.Service
      yield* todos.update({ sessionID: session.id, todos: [tarea()] })
      yield* llm.push(
        reply()
          .toolAt(0, "bash", { command: "echo primero", description: "Comprobar" })
          .toolAt(1, "glob", { pattern: "*.txt" }),
        reply().tool("todowrite", { todos: [tarea("completed")] }),
        reply().text("Listo").stop(),
      )
      yield* prompt.loop({ sessionID: session.id })
      const input = (yield* llm.inputs)[1]!
      const results = (input.messages as { role: string; content: string }[]).filter((m) => m.role === "tool")
      expect(results.map((m) => m.content.includes("Plan: si «"))).toEqual([true, false])
    }),
  )

  it.instance("avance y fallo: al tercer paso tiene prioridad el aviso de la comprobación fallida", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("comprueba el juego")
      const todos = yield* Todo.Service
      yield* todos.update({ sessionID: session.id, todos: [tarea()] })
      yield* llm.push(
        ...pasos(2),
        reply()
          .toolAt(0, "bash", { command: "echo primero", description: "Comprobar" })
          .toolAt(1, "bash", { command: "node --test ausente.test.mjs", description: "Prueba ausente" }),
        reply().tool("todowrite", { todos: [tarea("cancelled")] }),
        reply().text("Falta la prueba").stop(),
      )
      yield* prompt.loop({ sessionID: session.id })
      const input = (yield* llm.inputs)[3]!
      expect(mensajes(input)).toContain("La comprobación terminó con código")
      expect(mensajes(input)).not.toContain(aviso)
      expect(sugerencias(input)).toBe(0)
    }),
  )

  for (const otra of ["glob", "echo"]) {
    it.instance(`aviso de lote: un fallo seguido de ${otra} mantiene el aviso en el resultado fallido`, () =>
      Effect.gen(function* () {
        const { llm } = yield* useServerConfig()
        const { prompt, session } = yield* sesionConPeticion("comprueba el juego")
        const todos = yield* Todo.Service
        yield* todos.update({ sessionID: session.id, todos: [tarea()] })
        const lote = reply().toolAt(0, "bash", {
          command: "node --test ausente.test.mjs",
          description: "Prueba ausente",
        })
        yield* llm.push(
          otra === "glob"
            ? lote.toolAt(1, "glob", { pattern: "*.txt" })
            : lote.toolAt(1, "bash", { command: "echo listo", description: "Diagnóstico" }),
          reply().tool("todowrite", { todos: [tarea("cancelled")] }),
          reply().text("Falta la prueba").stop(),
        )
        yield* prompt.loop({ sessionID: session.id })
        const inputs = yield* llm.inputs
        const results = (inputs[1]!.messages as { role: string; content: string }[]).filter((m) => m.role === "tool")
        const fallo = "La comprobación terminó con código"
        expect(results.map((m) => m.content.includes(fallo))).toEqual([true, false])
        expect(inputs.map((input) => mensajes(input).split(fallo).length - 1)).toEqual([0, 1, 0])
        expect(JSON.stringify((yield* todasLasPartes(session.id)).partes)).not.toContain(fallo)
        expect(sugerencias(inputs[1]!)).toBe(0)
      }),
    )
  }

  it.instance("avance por lote: al completar por archivo no propone cerrar también el paso nuevo", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("crea el archivo y revisa el juego")
      const todos = yield* Todo.Service
      const crear = { content: "Crear juego.txt", status: "in_progress", priority: "medium" }
      yield* todos.update({ sessionID: session.id, todos: [crear, siguiente()] })
      yield* llm.push(
        reply().tool("write", { filePath: path.join(dir, "juego.txt"), content: "juego" }),
        reply().tool("todowrite", { todos: [{ ...crear, status: "completed" }, siguiente("completed")] }),
        reply().text("Listo").stop(),
      )
      yield* prompt.loop({ sessionID: session.id })
      const input = (yield* llm.inputs)[1]!
      expect(mensajes(input)).toContain("Plan: marqué «Crear juego.txt» como lista; sigue con «Verificar el juego».")
      expect(mensajes(input)).not.toContain(SessionReminders.avisoAvance(siguiente().content, undefined))
      expect(sugerencias(input)).toBe(0)
    }),
  )

  it.instance("sin tarea in_progress, el aviso efímero antiguo espera tres pasos", () =>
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

  it.instance("el cierre avisa si la comprobación real contradice el texto final, sin otra llamada", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("termina y comprueba")
      const todos = yield* Todo.Service
      const etapa = { ...tarea(), verificar: "$ exit 7" }
      yield* todos.update({ sessionID: session.id, todos: [etapa] })
      yield* llm.text("Todo pasó")
      yield* llm.tool("todowrite", { todos: [{ ...etapa, status: "completed" }] })
      const result = yield* prompt.loop({ sessionID: session.id })
      expect(yield* llm.calls).toBe(2)
      expect((yield* todos.get(session.id))[0]!.status).toBe("in_progress")
      const notice = result.parts.find((p) => p.type === "text" && p.text.includes("Falló una comprobación del plan"))
      expect(notice).toBeDefined()
      expect(JSON.stringify(notice)).not.toContain("exit 7")
    }),
  )

  it.instance("un fallo sin resolver no se reintenta ni se cancela durante el cierre automático", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("comprueba la tarea")
      const todos = yield* Todo.Service
      yield* llm.tool("todowrite", { todos: [{ ...tarea("completed"), verificar: "$ exit 7" }] })
      yield* llm.text("Todo pasó")
      yield* llm.tool("todowrite", { todos: [tarea("cancelled")] })
      const result = yield* prompt.loop({ sessionID: session.id })
      expect(yield* llm.calls).toBe(2)
      expect((yield* todos.get(session.id))[0]!.status).toBe("in_progress")
      expect(result.parts.some((p) => p.type === "text" && p.text.includes("Falló una comprobación del plan"))).toBe(
        true,
      )
    }),
  )

  it.instance("el fallo anterior no impide comprobar de nuevo tras un pedido humano", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("comprueba el proyecto")
      const todos = yield* Todo.Service
      const etapa = {
        ...tarea("completed"),
        verificar:
          process.platform === "win32"
            ? `$ node -e "process.exit(require('fs').existsSync('listo.txt') ? 0 : 1)"`
            : "$ test -f listo.txt",
      }
      yield* llm.tool("todowrite", { todos: [etapa] })
      yield* llm.text("Aún falta listo.txt")
      yield* prompt.loop({ sessionID: session.id })
      expect((yield* todos.get(session.id))[0]?.status).toBe("in_progress")
      yield* Effect.promise(() => Bun.write(path.join(dir, "listo.txt"), "listo"))
      yield* llm.text("Revisando")
      yield* llm.tool("todowrite", { todos: [etapa] })
      const result = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        parts: [{ type: "text", text: "vuelve a comprobar" }],
      })
      expect((yield* todos.get(session.id))[0]?.status).toBe("completed")
      expect(yield* llm.calls).toBe(4)
      expect(result.parts.some((p) => p.type === "text" && p.text.includes(SessionReminders.AVISO_FALLO))).toBe(false)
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

// La línea de tiempo de Windows muestra filas de edición «Creó», no filas de shell. Las reproducimos
// con write sin obedecer el aviso para comprobar que cada petición siguiente lo recibe igual.
for (const platform of ["darwin", "win32"] as const) {
  it.instance(`ronda 3 cafetería ${platform}: tres escrituras, lista pendiente y etapa vieja pegada`, () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("crea la cafetería")
      const todos = yield* Todo.Service
      const names = ["Crear index.html", "Crear menu.html", "Crear contacto.html", "Crear styles.css", "Verificar"]
      const list = (states: string[]) => names.map((content, i) => ({ content, status: states[i], priority: "medium" }))
      yield* todos.update({ sessionID: session.id, todos: list(names.map(() => "pending")) })
      const file = (name: string) =>
        platform === "win32" ? path.win32.join("C:\\proyecto", name) : path.join("/proyecto", name)
      yield* llm.push(
        ...["index.html", "menu.html", "contacto.html"].map((name) =>
          reply().tool("write", {
            // Las rutas de prueba nativas permiten ejecutar la herramienta real también en macOS.
            filePath: path.join(dir, (platform === "win32" ? path.win32 : path.posix).basename(file(name))),
            content: `<html><title>${name}</title></html>`,
          }),
        ),
        reply().tool("todowrite", { todos: list(["in_progress", "completed", "completed", "completed", "pending"]) }),
        reply().tool("todowrite", { todos: list(["completed", "completed", "completed", "completed", "in_progress"]) }),
        reply().tool("todowrite", { todos: list(names.map(() => "completed")) }),
        reply().text("Listo").stop(),
      )
      yield* prompt.loop({ sessionID: session.id })
      const inputs = yield* llm.inputs
      const line = SessionReminders.avanceEnResultado(list(names.map(() => "pending")))!
      expect(line.length).toBeLessThan(230)
      for (const index of [1, 2, 3]) {
        const messages = inputs[index].messages as { role: string; content: unknown }[]
        expect(messages.filter((m) => m.role === "tool").at(-1)?.content).toContain(
          `Plan: marqué «${names[index - 1]}» como lista; sigue con «${names[index]}».`,
        )
      }
      expect(mensajes(inputs[4])).toContain(
        "marcaste «Crear menu.html» como lista pero «Crear index.html» sigue en curso",
      )
      // El resultado conserva el estado que pidió el modelo, no lo marca por su cuenta.
      const parts = (yield* todasLasPartes(session.id)).partes
      const update = parts.find((part) => part.type === "tool" && part.tool === "todowrite")
      expect(
        update?.type === "tool" && update.state.status === "completed" && update.state.metadata.todos,
      ).toMatchObject([
        { status: "in_progress" },
        { status: "completed" },
        { status: "completed" },
        { status: "completed" },
        { status: "pending" },
      ])
      expect(mensajes(inputs[5])).toContain("En curso: «Verificar»")
      expect((yield* todos.get(session.id)).every((todo) => todo.status === "completed")).toBe(true)
    }),
  )

  it.instance(`ronda 3 python ${platform}: el resultado usa la etapa actual después de cada todowrite`, () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("crea módulo, pruebas y ejecútalas")
      const todos = yield* Todo.Service
      const names = ["Crear estadistica.py", "Crear tests/test_estadistica.py", "Ejecutar las pruebas"]
      const list = (states: string[]) => names.map((content, i) => ({ content, status: states[i], priority: "medium" }))
      yield* todos.update({ sessionID: session.id, todos: list(["in_progress", "pending", "pending"]) })
      yield* llm.push(
        reply().tool("write", {
          filePath: path.join(dir, "estadistica.py"),
          content: "def promedio(xs): return sum(xs)/len(xs)",
        }),
        reply().tool("todowrite", { todos: list(["completed", "in_progress", "pending"]) }),
        reply().tool("write", { filePath: path.join(dir, "tests", "test_estadistica.py"), content: "import unittest" }),
        reply().tool("todowrite", { todos: list(["completed", "completed", "in_progress"]) }),
        reply().tool("todowrite", { todos: list(["completed", "completed", "completed"]) }),
        reply().text("Listo").stop(),
      )
      yield* prompt.loop({ sessionID: session.id })
      const inputs = yield* llm.inputs
      expect(mensajes(inputs[1])).toContain(
        "Plan: marqué «Crear estadistica.py» como lista; sigue con «Crear tests/test_estadistica.py».",
      )
      expect(mensajes(inputs[3])).toContain(
        "Plan: marqué «Crear tests/test_estadistica.py» como lista; sigue con «Ejecutar las pruebas».",
      )
      expect(mensajes(inputs[4])).toContain("En curso: «Ejecutar las pruebas»")
    }),
  )
}

test("la nota pegada al resultado permite seguir sin tocar el plan, como el aviso de avance", () => {
  for (const todos of [[tarea()], [tarea(), siguiente()]]) {
    expect(SessionReminders.avanceEnResultado(todos)).toEndWith("; si no, sigue sin llamar a todowrite.")
    expect(SessionReminders.avisoAvance(tarea().content, todos[1]?.content).toLowerCase()).toContain(
      "si no, sigue sin llamar a todowrite.",
    )
  }
})

test("ronda 3: escrituras PowerShell, apply_patch y verificaciones exitosas; nunca errores ni procesos vivos", () => {
  for (const tool of ["write", "edit", "apply_patch", "multiedit", "bash", "shell"]) {
    expect(SessionReminders.avisaResultado(tool, { exit: 0 })).toBe(true)
  }
  for (const metadata of [{ exit: 1 }, { exit: null }, { exit: 0, running: true }])
    expect(SessionReminders.avisaResultado("bash", metadata)).toBe(false)
  expect(SessionReminders.avisaResultado("read", {})).toBe(false)
  expect(SessionReminders.avanceEnResultado([tarea("completed")])).toBeUndefined()
})

it.instance("ronda 3: shell real que escribe avisa; shell con código no cero no avisa", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig()
    const { prompt, session } = yield* sesionConPeticion("escribe desde terminal")
    const todos = yield* Todo.Service
    yield* todos.update({ sessionID: session.id, todos: [tarea("pending"), siguiente()] })
    yield* llm.push(
      reply().tool("bash", { command: "echo contenido > shell.txt", workdir: dir, description: "Crear archivo" }),
      reply().tool("bash", { command: "exit 9", workdir: dir, description: "Comprobar fallo" }),
      reply().tool("todowrite", { todos: [tarea("completed"), siguiente("completed")] }),
      reply().text("Listo").stop(),
    )
    yield* prompt.loop({ sessionID: session.id })
    const inputs = yield* llm.inputs
    const lastResult = (index: number) =>
      (inputs[index].messages as { role: string; content: string }[]).filter((m) => m.role === "tool").at(-1)?.content
    expect(lastResult(1)).toContain("Plan: si «Crear el juego» quedó lista")
    expect(lastResult(2)).not.toContain("Plan:")
    expect(yield* Effect.promise(() => Bun.file(path.join(dir, "shell.txt")).text())).toContain("contenido")
  }),
)

it.instance("V28 ronda 4: cafetería, cuatro escrituras marcan 1, 2, 3 y 4 de 5 antes de verificar", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig()
    const { prompt, session } = yield* sesionConPeticion("crea la cafetería")
    const todos = yield* Todo.Service
    const events = yield* EventV2Bridge.Service
    const files = ["index.html", "menu.html", "contacto.html", "style.css"]
    const plan = [
      ...files.map((file, index) => ({
        content: `Crear ${file}`,
        status: index === 0 ? "in_progress" : "pending",
        priority: "medium",
      })),
      { content: "Verificar enlaces", status: "pending", priority: "medium" },
    ]
    yield* todos.update({ sessionID: session.id, todos: plan })
    const updates: (readonly Todo.Info[])[] = []
    const unsubscribe = yield* events.listen((event) =>
      Effect.sync(() => {
        if (event.type !== Todo.Event.Updated.type) return
        const data = Schema.decodeUnknownSync(Todo.Event.Updated.data)(event.data)
        if (data.sessionID === session.id) updates.push(data.todos)
      }),
    )
    yield* Effect.addFinalizer(() => unsubscribe)
    yield* llm.push(
      ...files.map((file) => reply().tool("write", { filePath: path.join(dir, file), content: file })),
      reply().tool("todowrite", { todos: plan.map((todo) => ({ ...todo, status: "completed" })) }),
      reply().text("Listo").stop(),
    )
    yield* prompt.loop({ sessionID: session.id })
    expect(updates.slice(0, 4).map((list) => list.filter((todo) => todo.status === "completed").length)).toEqual([
      1, 2, 3, 4,
    ])
    expect(updates.slice(0, 4).map((list) => list.find((todo) => todo.status === "in_progress")?.content)).toEqual([
      "Crear menu.html",
      "Crear contacto.html",
      "Crear style.css",
      "Verificar enlaces",
    ])
    const inputs = yield* llm.inputs
    for (let i = 0; i < 4; i++)
      expect(mensajes(inputs[i + 1]!)).toContain(
        `Plan: marqué «Crear ${files[i]}» como lista; sigue con «${i === 3 ? "Verificar enlaces" : `Crear ${files[i + 1]}`}».`,
      )
    expect((yield* todos.get(session.id)).every((todo) => todo.status === "completed")).toBe(true)
  }),
)

it.instance("V28 ronda 4: varios archivos requieren ambas escrituras y no completan una tarea con verificar", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig()
    const { prompt, session } = yield* sesionConPeticion("crea dos páginas y comprueba otra")
    const todos = yield* Todo.Service
    const plan = [
      { content: "Crear index.html y menu.html", status: "pending", priority: "medium" },
      { content: "Crear contacto.html", status: "pending", priority: "medium", verificar: "$ exit 9" },
    ]
    yield* todos.update({ sessionID: session.id, todos: plan })
    yield* llm.push(
      reply().tool("write", { filePath: path.join(dir, "index.html"), content: "Inicio" }),
      reply().tool("write", { filePath: path.join(dir, "menu.html"), content: "Menú" }),
      reply().tool("write", { filePath: path.join(dir, "contacto.html"), content: "Contacto" }),
      reply().tool("todowrite", {
        todos: [
          { ...plan[0], status: "completed" },
          { ...plan[1], status: "cancelled" },
        ],
      }),
      reply().text("Falta verificar contacto").stop(),
    )
    yield* prompt.loop({ sessionID: session.id })
    const inputs = yield* llm.inputs
    expect(mensajes(inputs[1]!)).not.toContain("Plan: marqué")
    expect(mensajes(inputs[2]!)).toContain("Plan: marqué «Crear index.html y menu.html» como lista")
    const latest = JSON.stringify(
      (inputs[3]!.messages as { role: string }[]).filter((message) => message.role === "tool").at(-1),
    )
    expect(latest).not.toContain("Plan: marqué «Crear contacto.html»")
    expect((yield* todos.get(session.id))[1]!.status).toBe("cancelled")
  }),
)

it.instance("V28 ronda 4: una escritura fallida o un nombre ambiguo nunca completan la tarea", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig()
    const { prompt, session } = yield* sesionConPeticion("escribe y revisa index.html")
    const todos = yield* Todo.Service
    const plan = [
      { content: "Crear index.html", status: "in_progress", priority: "medium" },
      { content: "Revisar index.html", status: "pending", priority: "medium" },
    ]
    yield* todos.update({ sessionID: session.id, todos: plan })
    const events = yield* EventV2Bridge.Service
    const updates: (readonly Todo.Info[])[] = []
    const unsubscribe = yield* events.listen((event) =>
      Effect.sync(() => {
        if (event.type !== Todo.Event.Updated.type) return
        const data = Schema.decodeUnknownSync(Todo.Event.Updated.data)(event.data)
        if (data.sessionID === session.id) updates.push(data.todos)
      }),
    )
    yield* Effect.addFinalizer(() => unsubscribe)
    yield* llm.push(
      reply().tool("write", { filePath: dir, content: "fallará" }),
      reply().tool("write", { filePath: path.join(dir, "index.html"), content: "Inicio" }),
      reply().tool("todowrite", { todos: plan.map((todo) => ({ ...todo, status: "cancelled" })) }),
      reply().text("Sin atribuir etapas ambiguas").stop(),
    )
    yield* prompt.loop({ sessionID: session.id })
    expect(updates).toHaveLength(1)
    expect(updates[0]!.every((todo) => todo.status === "cancelled")).toBe(true)
    expect((yield* llm.inputs).slice(0, 3).some((input) => mensajes(input).includes("Plan: marqué"))).toBe(false)
  }),
)

it.instance("V28 ronda 4: el generador guarda solo el título final español en una sesión real", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig()
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({})
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      // Un pedido de varias líneas usa el generador. Para una frase breve gratuita el título se obtiene localmente.
      parts: [{ type: "text", text: "responde ok B\nMantén las mayúsculas indicadas." }],
    })
    yield* llm.title(
      'Spanish input, so title in Spanish. Message asks to reply "ok B" — keep it short.\n\n<title>Confirmación ok B</title>',
    )
    yield* llm.text("ok B")
    yield* prompt.loop({ sessionID: session.id })
    for (let i = 0; i < 50 && (yield* sessions.get(session.id)).title !== "Confirmación ok B"; i++)
      yield* Effect.sleep("10 millis")
    expect((yield* sessions.get(session.id)).title).toBe("Confirmación ok B")
    const titleInput = (yield* llm.inputs).find((input) => mensajes(input).includes("Return it inside <title>"))
    expect(titleInput).toBeDefined()
    expect(mensajes(titleInput!)).toContain("language of the user's message")
    expect(mensajes(titleInput!)).toContain("responde ok B")
    expect(mensajes(titleInput!)).not.toContain("Generate a title for this conversation:")
  }),
)

it.instance("V28 ronda 4: write falla en el archivo nombrado por la tarea y no publica completed", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig()
    const { prompt, session } = yield* sesionConPeticion("crea index.html")
    const todos = yield* Todo.Service
    yield* Effect.promise(() => Bun.write(path.join(dir, "index.html", ".keep"), "directorio"))
    const plan = [{ content: "Crear index.html", status: "in_progress", priority: "medium" }]
    yield* todos.update({ sessionID: session.id, todos: plan })
    yield* llm.push(
      reply().tool("write", { filePath: path.join(dir, "index.html"), content: "fallará" }),
      reply().tool("todowrite", { todos: [{ ...plan[0], status: "cancelled" }] }),
      reply().text("No pude escribir").stop(),
    )
    yield* prompt.loop({ sessionID: session.id })
    expect(mensajes((yield* llm.inputs)[1]!)).not.toContain("Plan: marqué")
    expect(
      (yield* todasLasPartes(session.id)).partes.some(
        (part) => part.type === "tool" && part.tool === "write" && part.state.status === "error",
      ),
    ).toBe(true)
    expect((yield* todos.get(session.id))[0]!.status).toBe("cancelled")
  }),
)

it.instance("V28 ronda 4: varios archivos conservan el avance del mismo plan al continuar en otro turno", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig()
    const { prompt, session } = yield* sesionConPeticion("crea dos archivos")
    const todos = yield* Todo.Service
    const plan = [{ content: "Crear index.html y menu.html", status: "pending", priority: "medium" }]
    yield* llm.push(
      reply().tool("todowrite", { todos: plan }),
      reply().tool("write", { filePath: path.join(dir, "index.html"), content: "Inicio" }),
      reply().text("Falta menú").stop(),
      reply().tool("todowrite", { todos: plan }),
    )
    yield* prompt.loop({ sessionID: session.id })
    expect((yield* todos.get(session.id))[0]!.status).toBe("pending")
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "sigue con el menú" }],
    })
    yield* llm.push(
      reply().tool("write", { filePath: path.join(dir, "menu.html"), content: "Menú" }),
      reply().text("Listo").stop(),
    )
    yield* prompt.loop({ sessionID: session.id })
    expect((yield* todos.get(session.id))[0]!.status).toBe("completed")
    expect(mensajes((yield* llm.inputs).at(-1)!)).toContain("Plan: marqué «Crear index.html y menu.html» como lista.")
    // El archivo del primer turno se avisa en el pedido guardado, no en el recordatorio del plan, que solo existe en memoria.
    const guardados = (yield* (yield* Session.Service).messages({ sessionID: session.id })).filter(
      (m) => m.info.role === "user",
    )
    const conAviso = guardados.filter((m) =>
      m.parts.some((p) => p.type === "text" && p.text.includes("<directory-snapshot>")),
    )
    expect(conAviso).toHaveLength(1)
    expect(JSON.stringify(conAviso[0]!.parts)).toContain("sigue con el menú")
  }),
)
