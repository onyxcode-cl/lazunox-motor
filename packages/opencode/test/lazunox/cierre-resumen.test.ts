import { expect } from "bun:test"
import { Effect, Fiber } from "effect"
import { SessionCompaction } from "../../src/session/compaction"
import { Todo } from "../../src/session/todo"
import { reply } from "../lib/llm-server"
import { it } from "./bucle-util"
import { modelo, montar } from "./paradas-util"

it.instance("el resumen manual puede mencionar verificaciones previas sin ordenar que se repitan", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const { id } = yield* x.nueva()
    yield* x.hecho(id, "Verifica el índice.")
    yield* x.llm.text("## Objective\n- Índice de notas\n## Progress\n- Verifiqué el índice con python3.")
    yield* x.llm.text("Repetición inesperada.")
    yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: modelo, auto: false })
    const n = yield* x.llm.calls
    yield* x.prompt.loop({ sessionID: id })
    const mensajes = yield* x.sessions.messages({ sessionID: id })
    expect(yield* x.llm.calls).toBe(n + 1)
    expect(mensajes.at(-1)?.info).toMatchObject({ role: "assistant", summary: true, finish: "stop" })
    expect(yield* x.usuarios(id)).toHaveLength(2)
  }),
)

it.instance("compactar hasta aquí conserva un plan pendiente sin lanzar otro turno", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const todos = yield* Todo.Service
    const { id } = yield* x.nueva()
    yield* x.hecho(id, "Haz el índice.")
    const tail = yield* x.hecho(id, "Cuántas notas hay.")
    const lista = [{ content: "Revisar los anexos", status: "pending", priority: "high" }]
    yield* todos.update({ sessionID: id, todos: lista })
    yield* x.llm.text("## Objective\n- Índice de notas")
    yield* x.llm.text("Cierre de plan inesperado.")
    yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: modelo, auto: false, tail })
    const n = yield* x.llm.calls
    yield* x.prompt.loop({ sessionID: id })
    expect(yield* x.llm.calls).toBe(n + 1)
    expect(yield* todos.get(id)).toMatchObject(lista)
  }),
)

it.instance("un pedido nuevo que llega durante el resumen manual recibe exactamente una respuesta", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const { id } = yield* x.nueva()
    yield* x.hecho(id, "Haz el índice.")
    const puerta = Promise.withResolvers<void>()
    yield* x.llm.push(reply().wait(puerta.promise).text("## Objective\n- Índice de notas").stop())
    yield* x.llm.text("Hay dos anexos.")
    yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: modelo, auto: false })
    const n = yield* x.llm.calls
    const bucle = yield* x.prompt.loop({ sessionID: id }).pipe(Effect.forkChild)
    yield* x.llm.wait(n + 1)
    const pedido = yield* x.prompt.prompt({
      sessionID: id,
      agent: "build",
      model: modelo,
      noReply: true,
      parts: [{ type: "text", text: "Cuántos anexos hay." }],
    })
    puerta.resolve()
    yield* Fiber.join(bucle)
    const mensajes = yield* x.sessions.messages({ sessionID: id })
    expect(yield* x.llm.calls).toBe(n + 2)
    expect(mensajes.at(-1)?.info).toMatchObject({ role: "assistant", parentID: pedido.info.id, finish: "stop" })
  }),
)

it.instance("la compactación automática sí deja continuar al agente", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const { id } = yield* x.nueva()
    yield* x.hecho(id, "Haz el índice.")
    yield* x.llm.text("## Objective\n- Índice de notas")
    yield* x.llm.text("Índice terminado.")
    yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: modelo, auto: true })
    const n = yield* x.llm.calls
    yield* x.prompt.loop({ sessionID: id })
    expect(yield* x.llm.calls).toBe(n + 2)
    const mensajes = yield* x.sessions.messages({ sessionID: id })
    expect(mensajes.at(-1)?.parts).toContainEqual(expect.objectContaining({ type: "text", text: "Índice terminado." }))
  }),
)
