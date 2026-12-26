import { expect, test } from "bun:test"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { aviso } from "../../src/session/afirmaciones"
import { huellaPlan } from "../../src/session/comando-verificacion"
import { EvidenciaTurno } from "../../src/session/evidencia-turno"
import { SessionProgreso } from "../../src/session/progreso"
import { SessionTurnos } from "../../src/session/turnos"

const persona = { info: { role: "user", id: "u", sessionID: "s" }, parts: [{ type: "text", text: "verifica" }] }

function paso(id: string, orden: string, exit = 0, inicio = 10) {
  const tarea = { content: "revisar", status: "completed", verificar: "$ " + orden }
  const ejecucion = { indice: 0, inicio, fin: inicio + 1, exit, huella: huellaPlan(orden) }
  const registroPlan = { sessionID: "s", messageID: id, turno: "u", callID: id, ejecuciones: [ejecucion] }
  const metadata = { todos: [{ ...tarea, status: exit ? "in_progress" : "completed" }], registroPlan }
  const state = { status: "completed", time: { start: inicio, end: inicio + 2 }, input: { todos: [tarea] }, metadata }
  const info = {
    role: "assistant",
    sessionID: "s",
    parentID: "u",
    id,
    path: { cwd: "/proyecto" },
    time: { created: inicio - 1 },
  }
  return { info, parts: [{ type: "tool", sessionID: "s", messageID: id, callID: id, tool: "todowrite", state }] }
}

const historial = (...pasos: ReturnType<typeof paso>[]) => [persona, ...pasos] as unknown as SessionV1.WithParts[]
const resumen = (...ps: ReturnType<typeof paso>[]) => EvidenciaTurno.resumir(historial(...ps), "node --test debe pasar")
const progreso = (...ps: ReturnType<typeof paso>[]) =>
  SessionProgreso.progresoPorTurno(SessionTurnos.agrupar(historial(...ps)))[0].motivos.includes("verificacion")

test("solo un registro local íntegro ligado a sesión, turno, mensaje y llamada acredita el comando", () => {
  const p = paso("m", "node --test")
  expect(resumen(p)).toMatchObject({ correctas: 1, exigidas: { faltan: 0 } })
  for (const cambio of [
    { sessionID: "otra" },
    { turno: "otro" },
    { messageID: "otro" },
    { callID: "otra" },
    { ejecuciones: [] },
    { ejecuciones: [{ indice: 0, inicio: 10, fin: 11, exit: 0 }] },
  ]) {
    const otro = structuredClone(p)
    Object.assign(otro.parts[0].state.metadata.registroPlan, cambio)
    expect(resumen(otro)).toMatchObject({ correctas: 0, exigidas: { faltan: 1 } })
  }
  for (const cambio of [{ registroPlan: undefined }, { running: true }, { interrupted: true }]) {
    const otro = structuredClone(p)
    Object.assign(otro.parts[0].state.metadata, cambio)
    expect(resumen(otro).correctas).toBe(0)
  }
  const proveedor = structuredClone(p)
  Object.assign(proveedor.parts[0], { metadata: { providerExecuted: true } })
  expect(resumen(proveedor).correctas).toBe(0)
  const distinta = structuredClone(p)
  distinta.parts[0].state.input.todos[0].verificar = "$ npm test"
  expect(resumen(distinta).correctas).toBe(0)
  const incompleta = structuredClone(p)
  incompleta.parts[0].state.status = "error"
  expect(resumen(incompleta).correctas).toBe(0)
})

test("las órdenes ambiguas y los fallos no satisfacen el objetivo", () => {
  for (const command of ["node --test | cat", "node --test || true", "echo node --test", "node --test --help"]) {
    expect(resumen(paso("m", command))).toMatchObject({ correctas: 0, exigidas: { faltan: 1 } })
  }
  expect(resumen(paso("m", "node --test", 1))).toMatchObject({ fallidas: 1, exigidas: { faltan: 1 } })
})

function sumar(p: ReturnType<typeof paso>, siguiente: ReturnType<typeof paso>) {
  const s = p.parts[0].state
  const otro = siguiente.parts[0].state
  s.input.todos.push(otro.input.todos[0])
  s.metadata.todos.push(otro.metadata.todos[0])
  s.metadata.registroPlan.ejecuciones.push({ ...otro.metadata.registroPlan.ejecuciones[0], indice: 1 })
  s.time.end = otro.time.end
  return p
}

test("una orden opaca posterior no borra un fallo ni mantiene vigente un éxito de otra llamada", () => {
  const exito = paso("a", "node --test", 0, 2)
  const fallo = paso("b", "node --test", 1, 6)
  const consulta = paso("b", "test -f archivo", 0, 10)
  expect(resumen(exito, sumar(fallo, consulta))).toMatchObject({ correctas: 0, fallidas: 1, exigidas: { faltan: 1 } })
  const escritura = paso("c", "echo cambio > archivo", 0, 10)
  expect(resumen(exito, escritura)).toMatchObject({ correctas: 0, anteriores: 1, exigidas: { faltan: 1 } })
  expect(resumen(exito, escritura, paso("d", "node --test", 0, 16)).correctas).toBe(1)
  expect(progreso(paso("f", "node --test", 1, 0), exito, escritura)).toBe(false)
  const corte = paso("c", "node --test", 1, 10)
  Object.assign(corte.parts[0].state.metadata.registroPlan.ejecuciones[0], { exit: null })
  expect(resumen(exito, corte)).toMatchObject({ correctas: 0, anteriores: 1, fallidas: 0 })
})

test("se acredita el ejecutor y el programa reconocido, sin argumentos", () => {
  for (const lanzador of ["python -m pytest", "npx vitest"]) {
    const mensajes = historial(paso("m", lanzador + " eslint"))
    const afirmar = (nombre: string) =>
      aviso(mensajes, [{ type: "text", text: "Ejecuté " + nombre }] as SessionV1.Part[])
    expect(afirmar(lanzador)).toBeUndefined()
    expect(afirmar("eslint")).toContain("eslint")
  }
})

test("varias verificaciones conservan sus códigos e instantes propios, sin dar por buena una edición posterior", () => {
  const p = sumar(paso("m", "node --test"), paso("m", "npm test", 1, 14))
  const s = p.parts[0].state
  expect(resumen(p)).toMatchObject({ correctas: 1, fallidas: 1, exigidas: { faltan: 0 } })
  const edicion = paso("edit", "otro", 0, 11)
  edicion.parts[0].tool = "edit"
  expect(resumen(edicion, p)).toMatchObject({ correctas: 0, anteriores: 1, fallidas: 1, exigidas: { faltan: 1 } })
  const anterior = paso("a", "node --test", 1, 4)
  expect(progreso(anterior, p)).toBe(true)
  expect(progreso(anterior, edicion, p)).toBe(false)
  expect(progreso(p)).toBe(false)
  const despues = structuredClone(p)
  const editado = despues.parts[0].state
  editado.input.todos[1].verificar = editado.metadata.todos[1].verificar = "$ echo cambio > archivo"
  editado.metadata.todos[1].status = "completed"
  Object.assign(editado.metadata.registroPlan.ejecuciones[1], { exit: 0, huella: huellaPlan("echo cambio > archivo") })
  expect(resumen(despues).correctas).toBe(0)
  expect(progreso(anterior, despues)).toBe(false)
  s.metadata.registroPlan.ejecuciones.reverse()
  expect(resumen(p).correctas).toBe(0)
})
