import { expect } from "bun:test"
import { Effect, Fiber } from "effect"
import { SessionCompaction } from "../../src/session/compaction"
import { Todo } from "../../src/session/todo"
import { it } from "./bucle-util"
import { modelo, montar } from "./paradas-util"

it.instance("editar un pedido detenido retira del resumen solo las tareas canceladas por ese pedido", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const todos = yield* Todo.Service
    const { id } = yield* x.nueva()
    const tarea = { content: "TAREA-ANULADA", priority: "high", status: "pending" }
    yield* x.llm.tool("todowrite", { todos: [tarea] })
    yield* x.llm.hang
    const n = yield* x.llm.calls
    const fibra = yield* x.pide(id, "Prepara el informe.").pipe(Effect.forkChild)
    yield* x.llm.wait(n + 2)
    yield* x.prompt.cancel(id)
    yield* Fiber.await(fibra)

    const turno = yield* x.ultimo(id)
    const cancelada = { ...tarea, status: "cancelled" }
    expect(yield* todos.get(id)).toEqual([cancelada])
    const otras = [
      { ...cancelada, content: "CANCELADA-PREVIA" },
      { ...tarea, content: "ENTREGADA", status: "completed" },
    ]
    yield* todos.update({ sessionID: id, todos: [cancelada, ...otras] })
    yield* x.revert.revert({ sessionID: id, messageID: turno })
    expect(yield* todos.get(id)).toEqual([cancelada, ...otras])
    yield* x.hecho(id, "Dime la hora.")
    expect(yield* todos.get(id)).toEqual(otras)
    yield* x.llm.text("## Objective\nLa hora.")
    yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: modelo, auto: false })
    yield* x.prompt.loop({ sessionID: id })
    yield* x.hecho(id, "Otra cosa.")
    const hits = yield* x.llm.hits
    const enviado = JSON.stringify(hits.at(-1)!.body)
    expect(enviado).toContain("ENTREGADA")
    expect(enviado).not.toContain("TAREA-ANULADA")
  }),
)

it.instance("editar no borra una tarea de igual identidad que ya volvió a estar activa", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const todos = yield* Todo.Service
    const { id } = yield* x.nueva()
    const viva = { content: "Comprobar totales", id: "total", priority: "high", status: "in_progress" }
    yield* x.llm.tool("todowrite", { todos: [viva] })
    yield* x.llm.hang
    const n = yield* x.llm.calls
    const fibra = yield* x.pide(id, "Revisa los totales.").pipe(Effect.forkChild)
    yield* x.llm.wait(n + 2)
    yield* x.prompt.cancel(id)
    yield* Fiber.await(fibra)
    expect(yield* todos.get(id)).toEqual([{ ...viva, status: "cancelled" }])
    yield* todos.update({ sessionID: id, todos: [viva] })
    const session = yield* x.revert.revert({ sessionID: id, messageID: yield* x.ultimo(id) })
    yield* x.revert.cleanup(session)
    expect(yield* todos.get(id)).toEqual([viva])
  }),
)
