import { expect, test } from "bun:test"
import { completeWrittenTask, writtenFiles } from "../../src/session/todo-files"
import { Todo } from "../../src/session/todo"
import { finalTitle, tituloBreve } from "../../src/session/title"

const task = (content: string, status = "pending", extra: Partial<Todo.Info> = {}): Todo.Info => ({
  content,
  status,
  priority: "medium",
  ...extra,
})

test("archivo exacto, tarea actual o primera pendiente, sin coincidencias parciales ni ambigüedad", () => {
  expect(
    completeWrittenTask([task("Crear index.html"), task("Verificar")], ["/work/index.html"], [])?.todos.map(
      (todo) => todo.status,
    ),
  ).toEqual(["completed", "in_progress"])
  expect(completeWrittenTask([task("Crear myindex.html")], ["/work/index.html"], [])).toBeUndefined()
  expect(
    completeWrittenTask([task("Crear index.html"), task("Revisar index.html")], ["/work/index.html"], []),
  ).toBeUndefined()
  expect(
    completeWrittenTask([task("Crear index.html"), task("Crear menu.html", "in_progress")], ["/work/index.html"], []),
  ).toBeUndefined()
  expect(
    completeWrittenTask([task("Crear index.html", "in_progress"), task("Verificar")], ["/work/menu.html"], []),
  ).toBeUndefined()
  expect(completeWrittenTask([task("Verificar")], ["/work/index.html"], [])).toBeUndefined()
})

test("varios archivos, verificar textual o comando y dependencias no se saltan", () => {
  const plan = [task("Crear index.html, menu.html y contacto.html")]
  expect(completeWrittenTask(plan, ["index.html", "menu.html"], [])).toBeUndefined()
  expect(completeWrittenTask(plan, ["index.html", "menu.html", "contacto.html"], [])?.todos[0]!.status).toBe(
    "completed",
  )
  for (const verificar of ["$ exit 9", "Revisar enlaces"])
    expect(
      completeWrittenTask([task("Crear index.html", "in_progress", { verificar })], ["index.html"], []),
    ).toBeUndefined()
  expect(
    completeWrittenTask(
      [task("Crear index.html", "pending", { depende_de: ["otro"] }), task("Antes", "pending", { id: "otro" })],
      ["index.html"],
      [],
    ),
  ).toBeUndefined()
  expect(
    completeWrittenTask([task("Crear index.html"), task("Después", "pending", { bloqueado: true })], ["index.html"], [])
      ?.todos[1]!.status,
  ).toBe("pending")
})

test("apply_patch solo cuenta los archivos escritos y el destino de una mudanza; no borrados ni shell", () => {
  expect(
    writtenFiles(
      "apply_patch",
      {},
      {
        files: [
          { type: "add", filePath: "index.html" },
          { type: "delete", filePath: "viejo.html" },
          { type: "move", filePath: "antes.html", movePath: "menu.html" },
        ],
      },
    ),
  ).toEqual(["index.html", "menu.html"])
  expect(writtenFiles("shell", { command: "echo hola > index.html" }, { exit: 0 })).toEqual([])
})

test("títulos locales solo para frases breves", () => {
  expect(tituloBreve("Revisa la página de inicio")).toBe(true)
  for (const text of ["", "  ", "código\nsegunda línea", "clave privada", "a@b.com", "https://ejemplo.cl", "a".repeat(90)])
    expect(tituloBreve(text)).toBe(false)
})

test("título final en español sin razonamiento de Haiku", () => {
  const sample =
    'Spanish input, so title in Spanish. Message asks to reply "ok B" — keep it brief.\n\nConfirmación ok B'
  expect(finalTitle(sample, "responde ok B")).toBe("Confirmación ok B")
  expect(finalTitle("<think>Spanish title</think>\n<title>Confirmación ok B</title>", "responde ok B")).toBe(
    "Confirmación ok B",
  )
  expect(finalTitle("Spanish input, so title in Spanish.", "responde ok B")).toBe("responde ok B")
  expect(finalTitle("<think>unfinished reasoning", "responde ok B")).toBe("responde ok B")
  expect(finalTitle("Simple English title", "say hi")).toBe("Simple English title")
})

test("dos rutas con el mismo nombre requieren ambas escrituras; el punto final del texto no cambia el archivo", () => {
  const plan = [task("Crear src/index.html y docs/index.html")]
  expect(completeWrittenTask(plan, ["/work/src/index.html"], [])).toBeUndefined()
  expect(completeWrittenTask(plan, ["/work/src/index.html", "/work/docs/index.html"], [])?.todos[0]!.status).toBe(
    "completed",
  )
  expect(completeWrittenTask([task("Crear index.html.")], ["/work/index.html"], [])?.todos[0]!.status).toBe("completed")
  expect(completeWrittenTask([task("Crear mi archivo.html")], ["/work/mi archivo.html"], [])?.todos[0]!.status).toBe(
    "completed",
  )
})

test("no confunde una extensión parcial, ni completa dos dotfiles o README/LICENSE con uno solo", () => {
  expect(completeWrittenTask([task("Crear index.html.bak")], ["index.html"], [])).toBeUndefined()
  expect(completeWrittenTask([task("Crear .gitignore y .editorconfig")], [".gitignore"], [])).toBeUndefined()
  expect(completeWrittenTask([task("Crear README y LICENSE")], ["README"], [])).toBeUndefined()
})
