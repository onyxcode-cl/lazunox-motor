import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Schema } from "effect"
import { Continuidad } from "./continuidad"
import { Todo } from "./todo"

/** Solo resultados de herramientas que escriben archivos; nunca se deduce una escritura a partir de shell. */
export function writtenFiles(
  tool: string,
  input: Record<string, unknown>,
  metadata: Record<string, unknown>,
): string[] {
  if (["write", "edit", "multiedit", "cuaderno_editar"].includes(tool))
    return typeof input.filePath === "string" ? [input.filePath] : []
  if (tool !== "apply_patch" || !Array.isArray(metadata.files)) return []
  return metadata.files.flatMap((file: unknown) => {
    if (!file || typeof file !== "object" || !("type" in file) || file.type === "delete") return []
    if ("movePath" in file && typeof file.movePath === "string") return [file.movePath]
    return "filePath" in file && typeof file.filePath === "string" ? [file.filePath] : []
  })
}

const normalize = (file: string) => file.replaceAll("\\", "/")
const basename = (file: string) => normalize(file).split("/").at(-1)!
const names = (text: string) =>
  normalize(text).match(
    /(?:[\p{L}\p{N}_@.-]+\/)*(?:[\p{L}\p{N}_@.-]+\.[\p{L}\p{N}_-]+|\.[\p{L}\p{N}_-]+|README|LICENSE|Makefile|Dockerfile)/gu,
  ) ?? []
const mentions = (text: string, file: string) => {
  const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`(?<![\\p{L}\\p{N}_@.-])${escaped}(?![\\p{L}\\p{N}_@-]|\\.[\\p{L}\\p{N}])`, "u").test(
    normalize(text),
  )
}

const enCurso = (todos: ReadonlyArray<Todo.Info>) =>
  todos.find((todo) => todo.status === "in_progress") ?? todos.find((todo) => todo.status === "pending")

/** ¿Seguía abierta la misma tarea en la lista que guardó esa llamada? */
const sigueAbierta = (todos: unknown, current: Todo.Info) =>
  Array.isArray(todos) &&
  todos.some(
    (todo: Todo.Info) =>
      Todo.mismaTarea(todo, current) &&
      todo.content === current.content &&
      ["pending", "in_progress"].includes(todo.status),
  )

/** Metadato del resultado que completó una tarea por sus archivos: cuál fue. No queda un `todowrite` que lo cuente. */
export const TAREA_COMPLETADA = "lazunox_tarea_completada"

const Completada = Schema.Struct({ id: Schema.optional(Schema.String), content: Schema.String })

/** Lo escrito hasta aquí ya cerró esta tarea. Si se reabre, hay que volver a escribirlo. */
const cerro = (metadata: Record<string, unknown>, current: Todo.Info) => {
  const tarea = metadata[TAREA_COMPLETADA]
  return Schema.is(Completada)(tarea) && Todo.mismaTarea(tarea, current)
}

/**
 * Una tarea de varios archivos puede tener escrituras que el resumen ocultó. Devuelve hasta dónde leer el historial guardado, de lo más
 * nuevo a lo más viejo: la última lista que no traía la tarea abierta, o el resultado que la cerró. `undefined` si lo oculto no puede cambiar nada.
 */
export function escriturasOcultas(
  todos: ReadonlyArray<Todo.Info>,
  files: readonly string[],
  visible: ReadonlyArray<SessionV1.WithParts>,
) {
  const current = enCurso(todos)
  if (!current || current.verificar?.trim() || current.bloqueado || !visible.some(Continuidad.marcador)) return
  if (names(current.content).length < 2 || !files.some((file) => mentions(current.content, basename(file)))) return
  return (message: SessionV1.WithParts) =>
    message.parts.some(
      (part) =>
        part.type === "tool" &&
        part.state.status === "completed" &&
        (part.tool === "todowrite"
          ? !sigueAbierta(part.state.metadata.todos, current)
          : cerro(part.state.metadata, current)),
    )
}

/** Usa solo escrituras exitosas del turno y de la misma tarea; la existencia previa del archivo no basta. */
export function completeWrittenTask(
  todos: ReadonlyArray<Todo.Info>,
  files: readonly string[],
  history: ReadonlyArray<SessionV1.WithParts>,
) {
  const current = enCurso(todos)
  if (!current || current.verificar?.trim() || current.bloqueado || !files.length) return undefined
  const unique = (file: string) =>
    todos.filter((todo) => todo.status !== "completed" && mentions(todo.content, file)).length === 1
  if (!files.some((file) => mentions(current.content, basename(file)) && unique(basename(file)))) return undefined
  if (current.depende_de?.some((id) => !todos.some((todo) => todo.id === id && todo.status === "completed")))
    return undefined

  const written = new Set<string>()
  let previousTask = false
  // Compactar no empieza otro turno.
  const turn = history.findLastIndex(
    (message) =>
      message.info.role === "user" &&
      !Continuidad.marcador(message) &&
      !message.parts.every((part) => "synthetic" in part && part.synthetic),
  )
  for (const [index, message] of history.entries()) {
    for (const part of message.parts) {
      if (part.type !== "tool" || part.state.status !== "completed") continue
      if (part.tool === "todowrite") {
        const same = sigueAbierta(part.state.metadata.todos, current)
        if (!same || !previousTask) written.clear()
        previousTask = same
        continue
      }
      if (cerro(part.state.metadata, current)) {
        written.clear()
        previousTask = false
        continue
      }
      // Una tarea que continúa tras otro mensaje conserva las escrituras desde que se creó su plan.
      // Sin esa evidencia de todowrite solo se cuentan las escrituras del turno actual.
      if (previousTask || index >= turn)
        for (const file of writtenFiles(part.tool, part.state.input, part.state.metadata)) written.add(normalize(file))
    }
  }
  for (const file of files) written.add(normalize(file))
  const mentioned = [...written].map(basename).filter((file) => mentions(current.content, file))
  const required = [
    ...new Set([
      ...names(current.content).filter((name) => !mentioned.some((file) => file !== name && file.endsWith(" " + name))),
      ...mentioned,
    ]),
  ]
  if (
    !required.length ||
    required.some(
      (file) => ![...written].some((path) => path === file || path.endsWith("/" + file)) || !unique(basename(file)),
    )
  )
    return undefined

  const updated = todos.map((todo) => (todo === current ? { ...todo, status: "completed" } : { ...todo }))
  const next = updated.find((todo) => todo.status === "pending")
  // No se salta la primera pendiente si está bloqueada por dependencias.
  if (
    next &&
    !next.bloqueado &&
    !next.depende_de?.some((id) => !updated.some((todo) => todo.id === id && todo.status === "completed"))
  )
    next.status = "in_progress"
  const title = (text: string) => text.replace(/\s+/g, " ").slice(0, 120)
  return {
    todos: updated,
    completada: { ...(current.id ? { id: current.id } : {}), content: current.content },
    notice: `Plan: marqué «${title(current.content)}» como lista${next?.status === "in_progress" ? `; sigue con «${title(next.content)}»` : ""}.`,
  }
}
