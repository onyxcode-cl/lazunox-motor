import { describe, expect } from "bun:test"
import { mkdir } from "fs/promises"
import path from "path"
import { Effect } from "effect"
import { SessionCompaction } from "../../src/session/compaction"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionReminders } from "../../src/session/reminders"
import type { SessionID } from "../../src/session/schema"
import { Session } from "../../src/session/session"
import { Todo } from "../../src/session/todo"
import { reply, TestLLMServer } from "../lib/llm-server"
import { it, sesionConPeticion, useServerConfig } from "./bucle-util"

// El plan vive fuera de los mensajes. Tras un resumen el modelo debe poder seguirlo sin publicarlo otra vez, y el motor no debe pedirle
// una actualización que no acompañe trabajo.

const tarea = (content: string, status = "pending", extra: Partial<Todo.Info> = {}): Todo.Info => ({
  content,
  status,
  priority: "medium",
  ...extra,
})
const cerradas = (plan: Todo.Info[]) => plan.map((t) => ({ ...t, status: "completed" }))
const RESUMEN = "## Objective\n- seguir\n\n## Next Move\n1. continuar"
const LLENO = { input: 95000, output: 10 }
const modelo = { providerID: "test" as never, modelID: "test-model" as never }

type Mensaje = { role: string; content: unknown }
const mensajes = (input: Record<string, unknown>) => input.messages as Mensaje[]
const texto = (input: Record<string, unknown>) => JSON.stringify(input.messages)
const AVANCE = /Si ya terminaste alguna tarea|ya está lista, márcala completed|quedó lista, márcala completed/
const esResumen = (input: Record<string, unknown>) => texto(input).includes("Create a new anchored summary")
/** Lo que recibe el modelo en la primera petición después del último resumen. */
const trasResumen = (inputs: Record<string, unknown>[]) => inputs[inputs.findLastIndex(esResumen) + 1]!

const compactarAMano = Effect.fn("test.compactarAMano")(function* (sessionID: SessionID) {
  const llm = yield* TestLLMServer
  const compaction = yield* SessionCompaction.Service
  yield* llm.push(reply().text(RESUMEN).stop())
  yield* compaction.create({ sessionID, agent: "build", model: modelo, auto: false })
})
const pedir = Effect.fn("test.pedir")(function* (sessionID: SessionID, text: string) {
  const prompt = yield* SessionPrompt.Service
  yield* prompt.prompt({ sessionID, agent: "build", noReply: true, parts: [{ type: "text", text }] })
})

const casos = [
  {
    nombre: "páginas",
    pedido: "crea las páginas del sitio y revísalas; conserva el color azul",
    plan: [tarea("Crear las páginas", "in_progress"), tarea("Revisar los enlaces")],
    pasos: ["glob", "glob", "glob"],
  },
  {
    nombre: "datos",
    pedido: "Clean the sales table, then build the monthly chart. Never round the totals.",
    plan: [tarea("Clean the table", "completed"), tarea("Build the chart", "in_progress"), tarea("Write the notes")],
    pasos: ["bash", "bash", "bash"],
  },
  {
    nombre: "escritura",
    pedido: "redacta el informe trimestral y luego una carta",
    plan: [tarea("Redactar el informe", "in_progress"), tarea("Redactar la carta")],
    pasos: ["write"],
  },
] as const

describe("tras compactar a mitad del pedido", () => {
  for (const caso of casos) {
    it.instance(`${caso.nombre}: conserva pedido y plan, y no abre con un aviso de plan`, () =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useServerConfig()
        const { prompt, session } = yield* sesionConPeticion(caso.pedido)
        const todos = yield* Todo.Service
        const plan = [...caso.plan]
        yield* todos.update({ sessionID: session.id, todos: plan })
        const paso = (tool: string) =>
          tool === "write"
            ? reply().tool("write", { filePath: path.join(dir, "borrador.txt"), content: "texto" })
            : tool === "bash"
              ? reply().tool("bash", { command: "echo listo", description: "Trabajar" })
              : reply().tool("glob", { pattern: "*.txt" })
        yield* llm.push(
          ...caso.pasos.map((tool, i) => (i === caso.pasos.length - 1 ? paso(tool).usage(LLENO) : paso(tool))),
          reply().text(RESUMEN).stop(),
          reply()
            .toolAt(0, "todowrite", { todos: cerradas(plan) })
            .toolAt(1, "glob", { pattern: "*.md" }),
          reply().text("Listo").stop(),
        )
        yield* prompt.loop({ sessionID: session.id })
        const inputs = yield* llm.inputs
        const primera = texto(trasResumen(inputs))
        expect(primera).toContain(caso.pedido)
        for (const t of plan) expect(primera).toContain(`- [${t.status}] ${t.content}`)
        expect(primera).not.toMatch(AVANCE)
        // La última palabra es la continuación, no el plan.
        expect(JSON.stringify(mensajes(trasResumen(inputs)).at(-1))).toContain("Continue if you have next steps")
        expect(inputs).toHaveLength(caso.pasos.length + 3)
      }),
    )
  }

  it.instance("el aviso no se pierde: vuelve tras el siguiente trabajo", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("ordena los apuntes")
      const plan = [tarea("Ordenar", "in_progress"), tarea("Revisar")]
      const todos = yield* Todo.Service
      yield* todos.update({ sessionID: session.id, todos: plan })
      const buscar = () => reply().tool("glob", { pattern: "*.txt" })
      yield* llm.push(
        buscar(),
        buscar(),
        buscar().usage(LLENO),
        reply().text(RESUMEN).stop(),
        buscar(),
        reply().tool("todowrite", { todos: cerradas(plan) }),
        reply().text("Listo").stop(),
      )
      yield* prompt.loop({ sessionID: session.id })
      const aviso = SessionReminders.avisoAvance("Ordenar", "Revisar")
      expect((yield* llm.inputs).flatMap((input, i) => (texto(input).includes(aviso) ? [i] : []))).toEqual([5])
    }),
  )
})

describe("tarea de varios archivos partida por un resumen", () => {
  const plan = [tarea("Crear uno.txt y dos.txt", "in_progress"), tarea("Revisar todo")]
  const escribir = (dir: string, nombre: string) =>
    reply().tool("write", { filePath: path.join(dir, nombre), content: nombre })

  it.instance("automático: avanza con las dos escrituras, sin que el modelo tenga que decirlo", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("crea los dos archivos y revísalos")
      const todos = yield* Todo.Service
      yield* llm.push(
        reply().tool("todowrite", { todos: plan }),
        escribir(dir, "uno.txt").usage(LLENO),
        reply().text(RESUMEN).stop(),
        escribir(dir, "dos.txt"),
        reply().text("Listo").stop(),
        reply().tool("todowrite", { todos: cerradas(plan) }),
      )
      yield* prompt.loop({ sessionID: session.id })
      expect(texto((yield* llm.inputs)[4]!)).toContain(
        "Plan: marqué «Crear uno.txt y dos.txt» como lista; sigue con «Revisar todo».",
      )
      expect((yield* todos.get(session.id)).map((t) => t.status)).toEqual(["completed", "completed"])
    }),
  )

  it.instance("a mano y con otro mensaje: conserva el avance igual que sin resumir", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("crea los dos archivos y revísalos")
      const todos = yield* Todo.Service
      yield* llm.push(
        reply().tool("todowrite", { todos: plan }),
        escribir(dir, "uno.txt"),
        reply().text("Falta uno").stop(),
        reply().tool("todowrite", { todos: plan }),
      )
      yield* prompt.loop({ sessionID: session.id })
      yield* compactarAMano(session.id)
      yield* prompt.loop({ sessionID: session.id })
      yield* pedir(session.id, "sigue")
      yield* llm.push(escribir(dir, "dos.txt"), reply().text("Listo").stop(), reply().tool("todowrite", { todos: [] }))
      yield* prompt.loop({ sessionID: session.id })
      expect(JSON.stringify(yield* llm.inputs)).toContain("Plan: marqué «Crear uno.txt y dos.txt» como lista")
    }),
  )

  it.instance("sin todowrite en el historial: compactar no empieza otro pedido", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("crea los dos archivos y revísalos")
      const todos = yield* Todo.Service
      yield* todos.update({ sessionID: session.id, todos: plan })
      yield* llm.push(
        escribir(dir, "uno.txt").usage(LLENO),
        reply().text(RESUMEN).stop(),
        escribir(dir, "dos.txt"),
        reply().text("Listo").stop(),
        reply().tool("todowrite", { todos: cerradas(plan) }),
      )
      yield* prompt.loop({ sessionID: session.id })
      expect(texto((yield* llm.inputs)[3]!)).toContain("Plan: marqué «Crear uno.txt y dos.txt» como lista")
    }),
  )

  for (const compacta of [true, false]) {
    it.instance(`reabierta ${compacta ? "y resumida" : "sin resumir"}: no se cierra con lo escrito antes de reabrirla`, () =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useServerConfig()
        const { prompt, session } = yield* sesionConPeticion("crea los dos archivos y revísalos")
        const todos = yield* Todo.Service
        const reabrir = reply().tool("todowrite", { todos: plan })
        yield* llm.push(
          reply().tool("todowrite", { todos: plan }),
          escribir(dir, "uno.txt"),
          escribir(dir, "dos.txt"),
          compacta ? reabrir.usage(LLENO) : reabrir,
          ...(compacta ? [reply().text(RESUMEN).stop()] : []),
          escribir(dir, "dos.txt"),
          reply().tool("glob", { pattern: "*.txt" }),
          escribir(dir, "uno.txt"),
          reply().text("Listo").stop(),
          reply().tool("todowrite", { todos: cerradas(plan) }),
        )
        yield* prompt.loop({ sessionID: session.id })
        const inputs = yield* llm.inputs
        const rehecho = inputs.slice(compacta ? 5 : 4)
        const marcas = (input: Record<string, unknown>) => texto(input).split("Plan: marqué «Crear uno.txt").length - 1
        const previas = marcas(rehecho[0]!)
        // Reescribir uno no basta; con los dos rehechos vuelve a avanzar sola.
        expect(rehecho.map((input) => marcas(input) - previas)).toEqual([0, 0, 0, 1, 1])
        expect((yield* todos.get(session.id)).map((t) => t.status)).toEqual(["completed", "completed"])
      }),
    )
  }

  it.instance("se abstiene si falló la escritura oculta", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("crea los dos archivos y revísalos")
      // Con una carpeta en su sitio falla la escritura de un archivo que la tarea sí nombra.
      yield* Effect.promise(() => mkdir(path.join(dir, "uno.txt")))
      yield* llm.push(
        reply().tool("todowrite", { todos: plan }),
        escribir(dir, "uno.txt").usage(LLENO),
        reply().text(RESUMEN).stop(),
        escribir(dir, "dos.txt"),
        reply().text("Falta uno").stop(),
        reply().tool("todowrite", { todos: plan }),
      )
      yield* prompt.loop({ sessionID: session.id })
      expect(JSON.stringify(yield* llm.inputs)).not.toContain("Plan: marqué")
      const todos = yield* Todo.Service
      expect((yield* todos.get(session.id))[0]!.status).toBe("in_progress")
    }),
  )

  it.instance("se abstiene si la escritura oculta es anterior a la tarea", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("prepara la carpeta y luego crea los dos archivos")
      const previo = [tarea("Preparar la carpeta", "in_progress")]
      yield* llm.push(
        reply().tool("todowrite", { todos: previo }),
        escribir(dir, "uno.txt"),
        reply().tool("todowrite", { todos: plan }),
        reply().tool("glob", { pattern: "*.txt" }).usage(LLENO),
        reply().text(RESUMEN).stop(),
        escribir(dir, "dos.txt"),
        reply().text("Falta uno").stop(),
        reply().tool("todowrite", { todos: plan }),
      )
      yield* prompt.loop({ sessionID: session.id })
      expect(JSON.stringify(yield* llm.inputs)).not.toContain("Plan: marqué")
      const todos = yield* Todo.Service
      expect((yield* todos.get(session.id))[0]!.status).toBe("in_progress")
    }),
  )

  it.instance("se abstiene si la tarea tiene un criterio verificar", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("crea los dos archivos y revísalos")
      const conCriterio = [{ ...plan[0]!, verificar: "$ echo ok > corrio.txt" }]
      yield* llm.push(
        reply().tool("todowrite", { todos: conCriterio }),
        escribir(dir, "uno.txt").usage(LLENO),
        reply().text(RESUMEN).stop(),
        escribir(dir, "dos.txt"),
        reply().text("Falta comprobar").stop(),
        reply().tool("todowrite", { todos: conCriterio }),
      )
      yield* prompt.loop({ sessionID: session.id })
      expect(JSON.stringify(yield* llm.inputs)).not.toContain("Plan: marqué")
      expect(yield* Effect.promise(() => Bun.file(path.join(dir, "corrio.txt")).exists())).toBe(false)
    }),
  )
})

describe("lo que se conserva tras compactar", () => {
  it.instance("tarea bloqueada: lo saben quien resume y quien continúa", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("publica cuando llegue la clave")
      const todos = yield* Todo.Service
      const plan = [tarea("Publicar", "in_progress", { bloqueado: true }), tarea("Escribir las notas")]
      yield* todos.update({ sessionID: session.id, todos: plan })
      yield* llm.push(
        reply().tool("glob", { pattern: "*.txt" }).usage(LLENO),
        reply().text(RESUMEN).stop(),
        reply().text("Falta la clave").stop(),
        reply().tool("todowrite", { todos: plan }),
      )
      yield* prompt.loop({ sessionID: session.id })
      const inputs = yield* llm.inputs
      for (const input of [inputs[1]!, trasResumen(inputs)]) {
        expect(texto(input)).toContain("- [in_progress] (bloqueada) Publicar")
        expect(texto(input)).toContain("- [pending] Escribir las notas")
      }
    }),
  )

  it.instance("plan pedido por la persona: se publica y su resultado llega al modelo", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("hola")
      yield* llm.push(reply().text("Hola").stop())
      yield* prompt.loop({ sessionID: session.id })
      yield* compactarAMano(session.id)
      yield* prompt.loop({ sessionID: session.id })
      yield* pedir(session.id, "Hazme una lista de tareas para la mudanza")
      const plan = [tarea("Embalar", "in_progress"), tarea("Contratar el camión")]
      yield* llm.push(
        reply().tool("todowrite", { todos: plan }),
        reply().text("Ahí está la lista").stop(),
        reply().tool("todowrite", { todos: plan }),
      )
      yield* prompt.loop({ sessionID: session.id })
      const inputs = yield* llm.inputs
      const primera = trasResumen(inputs)
      expect(texto(primera)).toContain("Hazme una lista de tareas para la mudanza")
      expect(JSON.stringify(primera.tools)).toContain("todowrite")
      const todos = yield* Todo.Service
      expect((yield* todos.get(session.id)).map((t) => t.content)).toEqual([
        "Embalar",
        "Contratar el camión",
      ])
    }),
  )

  it.instance("comprobación ejecutable: el criterio llega entero, se hereda y corre una sola vez", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("deja el proyecto comprobado")
      const todos = yield* Todo.Service
      yield* todos.update({
        sessionID: session.id,
        todos: [tarea("Comprobar", "in_progress", { id: "c", verificar: "$ echo x >> veces.txt" })],
      })
      yield* llm.push(
        reply().tool("glob", { pattern: "*.txt" }).usage(LLENO),
        reply().text(RESUMEN).stop(),
        reply().tool("todowrite", { todos: [tarea("Comprobar", "completed", { id: "c" })] }),
        reply().text("Comprobado").stop(),
      )
      yield* prompt.loop({ sessionID: session.id })
      const inputs = yield* llm.inputs
      expect(inputs).toHaveLength(4)
      expect(JSON.stringify(trasResumen(inputs))).toContain("echo x")
      expect(texto(inputs[3]!)).toContain("verificación OK")
      expect((yield* Effect.promise(() => Bun.file(path.join(dir, "veces.txt")).text())).trim()).toBe("x")
      expect((yield* todos.get(session.id))[0]).toMatchObject({
        status: "completed",
        verificar: "$ echo x >> veces.txt",
      })
    }),
  )

  it.instance("comprobación ejecutable denegada: tras compactar tampoco corre", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("deja el proyecto comprobado")
      const todos = yield* Todo.Service
      yield* todos.update({
        sessionID: session.id,
        todos: [tarea("Comprobar", "in_progress", { id: "c", verificar: "$ echo x >> veces.txt" })],
      })
      const sessions = yield* Session.Service
      yield* sessions.setPermission({
        sessionID: session.id,
        permission: [
          { permission: "*", pattern: "*", action: "allow" },
          { permission: "bash", pattern: "echo*", action: "deny" },
        ],
      })
      yield* llm.push(
        reply().tool("glob", { pattern: "*.txt" }).usage(LLENO),
        reply().text(RESUMEN).stop(),
        reply().tool("todowrite", { todos: [tarea("Comprobar", "completed", { id: "c" })] }),
        reply().text("No pude comprobar").stop(),
        reply().text("").stop(),
      )
      yield* prompt.loop({ sessionID: session.id })
      expect(yield* Effect.promise(() => Bun.file(path.join(dir, "veces.txt")).exists())).toBe(false)
      expect((yield* todos.get(session.id))[0]!.status).not.toBe("completed")
    }),
  )

  it.instance("plan terminado: ni avisos ni turno de cierre", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("repasa el resultado")
      const todos = yield* Todo.Service
      yield* todos.update({ sessionID: session.id, todos: [tarea("Preparar", "completed")] })
      yield* llm.push(
        reply().tool("glob", { pattern: "*.txt" }),
        reply().tool("glob", { pattern: "*.md" }),
        reply().tool("glob", { pattern: "*.js" }).usage(LLENO),
        reply().text(RESUMEN).stop(),
        reply().tool("bash", { command: "echo listo", description: "Repasar" }),
        reply().text("Repasado").stop(),
      )
      yield* prompt.loop({ sessionID: session.id })
      const inputs = yield* llm.inputs
      expect(inputs).toHaveLength(6)
      expect(JSON.stringify(inputs)).not.toMatch(AVANCE)
      expect(JSON.stringify(inputs)).not.toContain(SessionReminders.TODO_CLOSE)
    }),
  )

  it.instance("sesión sin plan: el motor no menciona ninguno ni pide crearlo", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("cuenta los archivos")
      yield* llm.push(
        reply().tool("glob", { pattern: "*" }).usage(LLENO),
        reply().text(RESUMEN).stop(),
        reply().tool("bash", { command: "echo listo", description: "Contar" }),
        reply().text("Dos").stop(),
      )
      yield* prompt.loop({ sessionID: session.id })
      const inputs = yield* llm.inputs
      expect(inputs).toHaveLength(4)
      for (const input of inputs.slice(2)) {
        const ajenos = mensajes(input).filter((m) => m.role !== "system")
        expect(JSON.stringify(ajenos)).not.toMatch(/todowrite|Lista de tareas/)
      }
    }),
  )

  it.instance("pedido pendiente: va entero al final y el plan anterior sigue como dato", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("ordena los apuntes")
      const plan = [tarea("Ordenar", "in_progress"), tarea("Revisar")]
      yield* llm.push(
        reply().tool("todowrite", { todos: plan }),
        reply().text("Sigo después").stop(),
        reply().tool("todowrite", { todos: plan }).usage(LLENO),
      )
      yield* prompt.loop({ sessionID: session.id })
      yield* pedir(session.id, "Ahora cambia el título a «Notas de mayo»")
      yield* llm.push(
        reply().text(RESUMEN).stop(),
        reply()
          .toolAt(0, "todowrite", { todos: cerradas(plan) })
          .toolAt(1, "glob", { pattern: "*.txt" }),
        reply().text("Cambiado").stop(),
      )
      yield* prompt.loop({ sessionID: session.id })
      const inputs = yield* llm.inputs
      const primera = trasResumen(inputs)
      expect(texto(primera)).toContain("- [in_progress] Ordenar")
      expect(texto(primera)).not.toMatch(AVANCE)
      expect(JSON.stringify(mensajes(primera).at(-1))).toContain("Notas de mayo")
    }),
  )
})
