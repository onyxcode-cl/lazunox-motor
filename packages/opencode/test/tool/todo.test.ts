import { describe, expect, test } from "bun:test"
import { Todo } from "../../src/session/todo"
import { resumenLista } from "../../src/tool/todo"
import DESCRIPTION from "../../src/tool/todowrite.txt"
import DESCRIPTION_CORTA from "../../src/tool/todowrite-corto.txt"

const tarea = (content: string, status: string): Todo.Info => ({ content, status, priority: "medium" })

describe("todowrite: avance visible", () => {
  test("el resumen nombra la tarea en curso y la primera pendiente; omite las cerradas", () => {
    expect(
      resumenLista([
        tarea("Inicio", "completed"),
        tarea("Publicar", "cancelled"),
        tarea("Menú", "in_progress"),
        tarea("Contacto", "pending"),
        tarea("Verificación final", "pending"),
      ]),
    ).toBe(
      "Lista guardada: 5 tareas (1 completed, 1 in_progress, 2 pending).\nEn curso: «Menú». Al terminarla, márcala completed junto con la llamada que empiece «Contacto».",
    )
  })

  test("la última tarea recuerda cerrarla al terminar", () => {
    expect(resumenLista([tarea("Inicio", "completed"), tarea("Verificar", "in_progress")])).toBe(
      "Lista guardada: 2 tareas (1 completed, 1 in_progress, 0 pending).\nEn curso: «Verificar». Es la última: ciérrala al terminar.",
    )
  })

  test("sin tarea en curso no inventa una ni dice que queda trabajo si la lista terminó", () => {
    expect(resumenLista([tarea("Inicio", "pending")])).not.toContain("En curso")
    expect(resumenLista([tarea("Inicio", "completed"), tarea("Publicar", "cancelled")])).not.toContain("En curso")
    expect(resumenLista([])).toBe("Lista guardada: 0 tareas (0 completed, 0 in_progress, 0 pending).")
  })

  test.each([DESCRIPTION, DESCRIPTION_CORTA])(
    "la descripción exige cerrar cada tarea con la próxima herramienta",
    (text) => {
      expect(text).not.toContain("close several")
      expect(text).not.toContain("update at milestones")
      expect(text).toContain("Mark each task `completed` as soon as its work and its own verification are done")
      expect(text).toContain("in the same response as the tool call that starts the next task")
      expect(text).toContain("Never leave a finished task unmarked while doing another")
      expect(text).toContain("3+ independent milestones")
      expect(text).not.toContain("several user tasks")
      expect(text).toContain("a plan requiring approval")
      expect(text).toContain("A test script and its execution belong to the result they verify")
      expect(text).toContain("group the plan with independent first reads")
      expect(text).not.toContain("Keep the list visible for multi-step work")
      expect(text).toContain("an explicit request for a todo list")
      expect(text).toContain("Reading, changing and checking one result count as one step")
      expect(text).toContain("After compaction or a correction, reuse the current plan")
      expect(text).toContain("Verify the result even without a list")
      expect(text).not.toMatch(
        /capture new instructions as todos|Final verification is its own task|When in doubt, use it/i,
      )
    },
  )
})
