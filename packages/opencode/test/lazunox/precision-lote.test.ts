import { expect } from "bun:test"
import { Effect, Fiber } from "effect"
import path from "path"
import { Permission } from "../../src/permission"
import { Todo } from "../../src/session/todo"
import { reply } from "../lib/llm-server"
import { it, sesionConPeticion, todasLasPartes, useServerConfig } from "./bucle-util"

const nota = "Precisión en Math.floor"
const cuenta = (inputs: Record<string, unknown>[]) =>
  inputs.map((input) => JSON.stringify(input.messages).split(nota).length - 1)
const mala = "  return Math.floor(a * (1 - b / 100))"
const relleno = Array.from({ length: 20 }, (_, i) => `const n${i} = ${i}`).join("\n")

for (const plan of [false, true])
  it.instance(
    `precisión ${plan ? "con" : "sin"} plan: dos ediciones del mismo archivo en un lote conservan el aviso`,
    () =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useServerConfig()
        const { prompt, session } = yield* sesionConPeticion("ajusta el cálculo")
        const todos = yield* Todo.Service
        if (plan)
          yield* todos.update({
            sessionID: session.id,
            todos: [{ content: "Ajustar el cálculo", status: "in_progress", priority: "medium" }],
          })
        const filePath = path.join(dir, "juego.js")
        yield* Effect.promise(() => Bun.write(filePath, `function puntos(a, b) {\n  return 0\n}\n${relleno}\nfin(1)\n`))
        yield* llm.push(
          reply().tool("read", { filePath }),
          reply()
            .toolAt(0, "edit", { filePath, oldString: "  return 0", newString: mala })
            .toolAt(1, "edit", { filePath, oldString: "fin(1)", newString: "fin(Math.max(1, 2))" }),
          reply().tool("todowrite", {
            todos: [{ content: "Ajustar el cálculo", status: "completed", priority: "medium" }],
          }),
          reply().text("Listo.").stop(),
        )
        yield* prompt.loop({ sessionID: session.id })
        const escrito = yield* Effect.promise(() => Bun.file(filePath).text())
        expect(escrito).toContain(mala)
        expect(escrito).toContain("fin(Math.max(1, 2))")
        expect(cuenta(yield* llm.inputs).slice(0, 4)).toEqual([0, 0, 1, 0])
        expect(JSON.stringify((yield* todasLasPartes(session.id)).partes)).not.toContain(nota)
      }),
  )

it.instance("precisión: ni una edición rechazada ni un turno detenido dejan un aviso para el pedido siguiente", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig()
    const { prompt, session, sessions } = yield* sesionConPeticion("guarda el cálculo")
    const permission = yield* Permission.Service
    const filePath = path.join(dir, "juego.js")
    const content = `function puntos(a, b) {\n${mala}\n}\n`
    const pedir = (text: string) =>
      prompt.prompt({ sessionID: session.id, agent: "build", noReply: true, parts: [{ type: "text", text }] })

    yield* sessions.setPermission({
      sessionID: session.id,
      permission: [
        { permission: "*", pattern: "*", action: "allow" },
        { permission: "edit", pattern: "*", action: "ask" },
      ],
    })
    yield* llm.push(reply().tool("write", { filePath, content }))
    const rechazada = yield* prompt.loop({ sessionID: session.id }).pipe(Effect.forkChild)
    while (!(yield* permission.list()).length) yield* Effect.sleep(20)
    yield* permission.reply({ requestID: (yield* permission.list())[0]!.id, reply: "reject" })
    yield* Fiber.join(rechazada)
    expect(yield* Effect.promise(() => Bun.file(filePath).exists())).toBe(false)

    yield* sessions.setPermission({
      sessionID: session.id,
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* pedir("ahora sí")
    const antes = yield* llm.calls
    yield* llm.push(reply().tool("write", { filePath, content }))
    yield* llm.hang
    const detenida = yield* prompt.loop({ sessionID: session.id }).pipe(Effect.forkChild)
    yield* llm.wait(antes + 2)
    yield* prompt.cancel(session.id)
    yield* Fiber.await(detenida)

    yield* pedir("explica qué falta")
    const previas = yield* llm.calls
    yield* llm.text("Nada.")
    yield* llm.text("Nada.")
    yield* prompt.loop({ sessionID: session.id })
    const avisos = cuenta(yield* llm.inputs)
    expect(avisos.slice(0, antes + 2)).toEqual([...Array(antes + 1).fill(0), 1])
    expect(avisos.slice(previas).length).toBeGreaterThan(0)
    expect(avisos.slice(previas).every((n) => n === 0)).toBe(true)
  }),
)
