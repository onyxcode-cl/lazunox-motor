import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionID } from "./schema"
import { Effect, Layer, Context } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { and, asc, eq, inArray } from "drizzle-orm"
import { TodoTable } from "@opencode-ai/core/session/sql"
import { EventV2Bridge } from "@/event-v2-bridge"
import { SessionTodo } from "@opencode-ai/schema/session-todo"
import { Vuelta } from "./vuelta"
import { dependenciasDeFila } from "@opencode-ai/core/session/todo-dependencias"

export const Info = SessionTodo.Info
export type Info = SessionTodo.Info

export const Event = SessionTodo.Event

export function pendientes(todos: ReadonlyArray<Pick<Info, "status">>) {
  return todos.some((todo) => todo.status === "pending" || todo.status === "in_progress")
}

/** Un id identifica la tarea incluso si cambia el texto; sin id se exige el mismo contenido. */
export function mismaTarea(a: Pick<Info, "id" | "content">, b: Pick<Info, "id" | "content">) {
  if (a.id !== undefined || b.id !== undefined) return a.id === b.id
  return a.content === b.content
}

/** Omitir `verificar` conserva el criterio; una cadena vacía lo retira expresamente. */
export function conservarVerificar(
  previas: ReadonlyArray<Pick<Info, "id" | "content" | "verificar">>,
  nuevas: ReadonlyArray<Info>,
): Info[] {
  return nuevas.map((todo) => {
    if (todo.verificar !== undefined) return { ...todo }
    const candidatas = previas.filter((previa) => mismaTarea(previa, todo))
    // Los textos duplicados sin id no permiten atribuir un comando a una tarea concreta.
    if (candidatas.length !== 1 || nuevas.filter((nueva) => mismaTarea(nueva, todo)).length !== 1) return { ...todo }
    if (candidatas[0]!.verificar === undefined) return { ...todo }
    return { ...todo, verificar: candidatas[0]!.verificar }
  })
}

type Actualizacion = { sessionID: SessionID; todos: ReadonlyArray<Info>; turno?: string }

export interface Interface {
  readonly update: (input: Actualizacion) => Effect.Effect<void>
  readonly get: (sessionID: SessionID) => Effect.Effect<Info[]>
  readonly retirarCanceladas: (sessionID: SessionID, tareas: ReadonlyArray<Pick<Info, "id" | "content">>) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionTodo") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const { db } = yield* Database.Service

    const update = Effect.fn("Todo.update")(function* (input: Actualizacion) {
      const todos = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            const rows = yield* Vuelta.tareasOriginales(
              db,
              input.sessionID,
              yield* tx.select().from(TodoTable).where(eq(TodoTable.session_id, input.sessionID)).all(),
            )
            const todos = conservarVerificar(
              rows.map((row) => ({
                content: row.content,
                id: row.tarea_id ?? undefined,
                verificar: row.verificar ?? undefined,
              })),
              input.todos,
            )
            yield* tx.delete(TodoTable).where(eq(TodoTable.session_id, input.sessionID)).run()
            if (todos.length === 0) return todos
            yield* tx
              .insert(TodoTable)
              .values(
                todos.map((todo, position) => ({
                  session_id: input.sessionID,
                  content: todo.content,
                  status: todo.status,
                  priority: todo.priority,
                  verificar: todo.verificar ?? null,
                  bloqueado: todo.bloqueado ?? null,
                  tarea_id: todo.id ?? null,
                  depende_de: todo.depende_de && todo.depende_de.length > 0 ? JSON.stringify(todo.depende_de) : null,
                  position,
                })),
              )
              .run()
            if (todos.some((todo) => todo.status === "cancelled")) yield* Vuelta.guardarTareas(db, input.sessionID)
            return todos
          }),
        )
        .pipe(Effect.orDie)
      yield* events.publish(Event.Updated, {
        sessionID: input.sessionID,
        todos,
        ...(input.turno ? { turno: input.turno } : {}),
      })
    })

    const get = Effect.fn("Todo.get")(function* (sessionID: SessionID) {
      const rows = yield* db
        .select()
        .from(TodoTable)
        .where(eq(TodoTable.session_id, sessionID))
        .orderBy(asc(TodoTable.position))
        .all()
        .pipe(Effect.orDie)
      return (yield* Vuelta.tareasOriginales(db, sessionID, rows)).map((row) => ({
        content: row.content,
        status: row.status,
        priority: row.priority,
        ...(row.verificar ? { verificar: row.verificar } : {}),
        ...(row.bloqueado ? { bloqueado: true } : {}),
        ...(row.tarea_id ? { id: row.tarea_id } : {}),
        ...dependenciasDeFila(row.depende_de),
      }))
    })

    // No reescribir la lista entera: otra petición pudo retomar una tarea o reutilizar su id con otro contenido.
    const retirarCanceladas = Effect.fn("Todo.retirarCanceladas")(function* (
      sessionID: SessionID,
      tareas: ReadonlyArray<Pick<Info, "id" | "content">>,
    ) {
      const canceladas = and(eq(TodoTable.session_id, sessionID), eq(TodoTable.status, "cancelled"))
      const cambio = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            const filas = yield* Vuelta.tareasOriginales(
              db,
              sessionID,
              yield* tx.select().from(TodoTable).where(canceladas).all(),
            )
            const posiciones = filas
              .filter((f) => tareas.some((t) => (t.id ?? null) === f.tarea_id && t.content === f.content))
              .map((f) => f.position)
            if (!posiciones.length) return false
            yield* tx.delete(TodoTable).where(and(canceladas, inArray(TodoTable.position, posiciones))).run()
            return true
          }),
        )
        .pipe(Effect.orDie)
      if (cambio) yield* events.publish(Event.Updated, { sessionID, todos: yield* get(sessionID) })
    })

    return Service.of({ update, get, retirarCanceladas })
  }),
)

export const node = LayerNode.make({ service: Service, layer: layer, deps: [EventV2Bridge.node, Database.node] })

export * as Todo from "./todo"
