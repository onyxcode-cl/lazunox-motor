// El proveedor cierra con «stop» sin dar nada: nada, solo razonamiento o solo espacios. Bucle real contra un proveedor HTTP falso.
import { describe, expect, test } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Cause, Effect, Exit, Fiber } from "effect"
import path from "path"
import { reply } from "../lib/llm-server"
import { Permission } from "../../src/permission"
import { RespuestaVacia } from "../../src/session/respuesta-vacia"
import { it, sesionConPeticion, todasLasPartes, useServerConfig } from "./bucle-util"

const vacias = {
  empty: () => reply().stop(),
  reasoning: () => reply().reason("Thinking through the change").stop(),
  whitespace: () => reply().text("  \n\t ").stop(),
}
const mensaje = (r: SessionV1.WithParts) =>
  r.info.role === "assistant" ? (r.info.error?.data as { message?: string } | undefined)?.message : undefined
const avisos = (msgs: SessionV1.WithParts[]) =>
  msgs.filter((m) => m.parts.some((p) => p.type === "text" && p.metadata?.[RespuestaVacia.MARCA] === "aviso")).length

describe("qué es una respuesta vacía", () => {
  const con = (parts: object[], info: object = {}) =>
    ({ info: { role: "assistant", finish: "stop", ...info }, parts }) as unknown as SessionV1.WithParts
  const vacia = con([
    { type: "step-start" },
    { type: "reasoning", text: "a" },
    { type: "text", text: " \n" },
    { type: "step-finish" },
  ])
  const aviso = con([{ type: "text", text: "x", metadata: { [RespuestaVacia.MARCA]: "aviso" } }], { role: "user" })
  const persona = con([{ type: "text", text: "Hola" }], { role: "user" })

  test("razonamiento, espacios o el aviso de cambio de modelo no son salida", () => {
    expect(RespuestaVacia.isEmpty(vacia)).toBe(true)
    expect(RespuestaVacia.isEmpty(con([]))).toBe(true)
    expect(
      RespuestaVacia.isEmpty(con([{ type: "text", text: "Cambié de modelo", metadata: { lazunox_respaldo: {} } }])),
    ).toBe(true)
  })

  test.each<[string, SessionV1.WithParts]>([
    ["texto", con([{ type: "text", text: "0" }])],
    ["una herramienta, aunque falle", con([{ type: "tool", state: { status: "error" } }])],
    ["un archivo", con([{ type: "file" }])],
    ["un cambio en la carpeta", con([{ type: "patch" }])],
    ["un resumen", con([], { summary: true })],
    ["un corte por longitud", con([], { finish: "length" })],
    ["un corte sin cierre", con([], { finish: "unknown" })],
    ["un paso con herramientas", con([], { finish: "tool-calls" })],
    ["una cancelación o un error", con([], { error: { name: "MessageAbortedError" } })],
    ["un mensaje de la persona", persona],
  ])("no lo es: %s", (_, m) => expect(RespuestaVacia.isEmpty(m)).toBe(false))

  test("se agota a la tercera seguida de este pedido", () => {
    const trabajo = con([{ type: "tool" }], { finish: "tool-calls" })
    const caida = con([], { error: { name: "UnknownError" } })
    expect(RespuestaVacia.exhausted([persona, vacia, aviso, vacia])).toBe(false)
    expect(RespuestaVacia.exhausted([persona, vacia, aviso, vacia, aviso, vacia])).toBe(true)
    expect(RespuestaVacia.exhausted([vacia, aviso, vacia, persona, vacia])).toBe(false)
    expect(RespuestaVacia.exhausted([vacia, aviso, vacia, aviso, trabajo, vacia])).toBe(false)
    expect(RespuestaVacia.exhausted([vacia, vacia, caida, vacia, vacia])).toBe(false)
  })
})

describe("respuesta vacía (bucle real)", () => {
  // OpenCode v2.6.7, packages/core/test/session-runner.test.ts, líneas 7584-7624: «continues after a stop response with no visible output».
  // Se conservan los tres casos, las dos peticiones, el razonamiento devuelto, el aviso al final y que no cuente como reintento.
  for (const kind of ["reasoning", "empty", "whitespace"] as const)
    it.instance(`continues after a stop response with no visible output (${kind})`, () =>
      Effect.gen(function* () {
        const { llm } = yield* useServerConfig()
        const { prompt, session } = yield* sesionConPeticion("Do the work")
        yield* llm.push(vacias[kind]())
        yield* llm.text("Finished")
        yield* prompt.loop({ sessionID: session.id })

        const requests = (yield* llm.inputs).map((x) => x.messages as { role: string; content: unknown }[])
        expect(requests).toHaveLength(2)
        if (kind === "reasoning") expect(JSON.stringify(requests[1])).toContain("Thinking through the change")
        expect(requests[1]!.at(-1)).toMatchObject({ role: "user" })
        expect(JSON.stringify(requests[1]!.at(-1)!.content)).toContain(RespuestaVacia.AVISO)
        expect(JSON.stringify(requests).split("Do the work")).toHaveLength(3)
        const { msgs } = yield* todasLasPartes(session.id)
        expect(msgs.map((m) => m.info.role)).toEqual(["user", "assistant", "user", "assistant"])
        expect(msgs.flatMap((m) => (m.info.role === "assistant" ? [m.info.finish] : []))).toEqual(["stop", "stop"])
        expect(msgs.at(-1)!.parts.some((p) => p.type === "text" && p.text === "Finished")).toBe(true)
        expect(msgs.flatMap((m) => m.parts).some((p) => p.type === "retry")).toBe(false)
      }),
    )

  // Mismo archivo, líneas 7626-7652: «caps empty stop continuations and resets for new input». Aquí reanudar tras el error no pide nada.
  it.instance("caps empty stop continuations and resets for new input", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("Keep going")
      const syntheticCount = todasLasPartes(session.id).pipe(Effect.map((x) => avisos(x.msgs)))
      yield* llm.push(...Array.from({ length: 3 }, vacias.reasoning))
      expect(mensaje(yield* prompt.loop({ sessionID: session.id }))).toBe(RespuestaVacia.ERROR)
      expect(yield* llm.calls).toBe(3)
      expect(yield* syntheticCount).toBe(2)

      expect(mensaje(yield* prompt.loop({ sessionID: session.id }))).toBe(RespuestaVacia.ERROR)
      expect(yield* llm.calls).toBe(3)

      yield* llm.push(vacias.reasoning())
      yield* llm.text("Finished")
      const otra = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        parts: [{ type: "text", text: "Try a new response" }],
      })
      expect(mensaje(otra)).toBeUndefined()
      expect(otra.parts.some((p) => p.type === "text" && p.text === "Finished")).toBe(true)
      expect(yield* llm.calls).toBe(5)
      expect(yield* syntheticCount).toBe(3)
    }),
  )

  it.instance("después de trabajar: no repite lo hecho y el archivo queda igual", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("Anota la lista.")
      const destino = path.join(dir, "lista.txt")
      yield* llm.tool("bash", { command: `echo una >> ${JSON.stringify(destino)}`, description: "Anota" })
      yield* llm.push(vacias.reasoning())
      yield* llm.text("Anotado.")
      const res = yield* prompt.loop({ sessionID: session.id })
      expect(res.parts.some((p) => p.type === "text" && p.text === "Anotado.")).toBe(true)
      expect(yield* llm.calls).toBe(3)
      expect(yield* Effect.promise(() => Bun.file(destino).text())).toBe("una\n")
      const { partes } = yield* todasLasPartes(session.id)
      expect(partes.filter((p) => p.type === "tool")).toHaveLength(1)
    }),
  )

  it.instance("una respuesta válida, con o sin herramientas, no paga ninguna llamada de más", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("Mira la carpeta.")
      yield* llm.tool("glob", { pattern: "*" })
      yield* llm.push(reply().reason("Ya está.").text("0").stop())
      yield* prompt.loop({ sessionID: session.id })
      expect(yield* llm.calls).toBe(2)
      expect(avisos((yield* todasLasPartes(session.id)).msgs)).toBe(0)
    }),
  )

  it.instance("sin pasos libres no se pide otra: se dice", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      yield* Effect.promise(async () => {
        const f = path.join(dir, "opencode.json")
        await Bun.write(f, JSON.stringify({ ...(await Bun.file(f).json()), agent: { build: { steps: 1 } } }))
      })
      const { prompt, session } = yield* sesionConPeticion("Confirma.")
      yield* llm.push(vacias.empty())
      expect(mensaje(yield* prompt.loop({ sessionID: session.id }))).toBe(RespuestaVacia.ERROR_SIN_PASOS)
      expect(yield* llm.calls).toBe(1)
    }),
  )

  it.instance("tras rechazar un permiso no se insiste, aunque el cierre venga vacío", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      yield* Effect.promise(async () => {
        const f = path.join(dir, "opencode.json")
        await Bun.write(
          f,
          JSON.stringify({ ...(await Bun.file(f).json()), experimental: { continue_loop_on_deny: true } }),
        )
      })
      const permission = yield* Permission.Service
      const { prompt, sessions, session } = yield* sesionConPeticion("Anota la lista.")
      yield* sessions.setPermission({
        sessionID: session.id,
        permission: [
          { permission: "*", pattern: "*", action: "allow" },
          { permission: "bash", pattern: "*", action: "ask" },
        ],
      })
      yield* llm.tool("bash", { command: "echo una > lista.txt", description: "Anota" })
      yield* llm.push(vacias.empty())
      const fibra = yield* prompt.loop({ sessionID: session.id }).pipe(Effect.forkChild)
      while (true) {
        const [pendiente] = yield* permission.list()
        if (pendiente) {
          yield* permission.reply({ requestID: pendiente.id, reply: "reject" })
          break
        }
        yield* Effect.sleep("20 millis")
      }
      yield* Fiber.join(fibra)
      expect(yield* llm.calls).toBe(2)
      expect(avisos((yield* todasLasPartes(session.id)).msgs)).toBe(0)
      expect(yield* Effect.promise(() => Bun.file(path.join(dir, "lista.txt")).exists())).toBe(false)
    }),
  )

  it.instance("con la ventana llena se compacta una vez, y si sigue vacía se detiene", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session } = yield* sesionConPeticion("Confirma el estado del pedido.")
      const llena = () => reply().usage({ input: 99_000, output: 10 }).stop()
      yield* llm.push(llena())
      yield* llm.text("Resumen: falta confirmar el estado.")
      yield* llm.push(...Array.from({ length: 8 }, vacias.empty))
      expect(mensaje(yield* prompt.loop({ sessionID: session.id }))).toBe(RespuestaVacia.ERROR)
      const n = yield* llm.calls
      expect(n).toBeLessThanOrEqual(5)
      expect((yield* llm.inputs).filter((x) => !Array.isArray(x.tools) || !x.tools.length)).toHaveLength(1)
    }),
  )

  it.instance("volver a un turno que ya terminó vacío no pide nada", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, sessions, session } = yield* sesionConPeticion("Confirma.")
      yield* llm.text("Confirmado.")
      const antes = yield* prompt.loop({ sessionID: session.id })
      // Así quedaron los turnos vacíos en sesiones guardadas por versiones anteriores.
      for (const part of antes.parts)
        yield* sessions.removePart({ sessionID: session.id, messageID: antes.info.id, partID: part.id })
      const vuelta = yield* prompt.loop({ sessionID: session.id })
      expect(vuelta.info.id).toBe(antes.info.id)
      expect(mensaje(vuelta)).toBeUndefined()
      expect(yield* llm.calls).toBe(1)
      expect(avisos((yield* todasLasPartes(session.id)).msgs)).toBe(0)
    }),
  )

  it.instance("tras Detener durante la segunda petición no se pide nada más", () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const { prompt, session, sessions } = yield* sesionConPeticion("Confirma.")
      yield* llm.push(vacias.empty())
      yield* llm.hang
      const fibra = yield* prompt.loop({ sessionID: session.id }).pipe(Effect.forkChild)
      yield* llm.wait(2)
      yield* prompt.cancel(session.id)
      const fin = yield* Fiber.await(fibra)
      if (Exit.isFailure(fin)) expect(Cause.hasInterruptsOnly(fin.cause)).toBe(true)
      yield* Effect.sleep("200 millis")
      expect(yield* llm.calls).toBe(2)
      // Un solo aviso guardado; como el turno se detuvo, el modelo ya no lo recibe.
      expect(avisos(yield* sessions.messages({ sessionID: session.id }))).toBe(1)
      expect(avisos((yield* todasLasPartes(session.id)).msgs)).toBe(0)
    }),
  )
})
