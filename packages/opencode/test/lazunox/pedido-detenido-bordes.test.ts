// Bordes de la marca de un pedido detenido: lo que se retoma, lo que es un dato y no una orden, lo que ya se había contestado, y los sitios donde
// la orden queda repetida (resumen, citas, tareas, ayudantes). Bucle y base reales, proveedor HTTP falso.
import { describe, expect, spyOn, test } from "bun:test"
import { SessionParadaTable } from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Deferred, Effect, Fiber } from "effect"
import { Question } from "../../src/question"
import { AyudanteHeredado } from "../../src/session/heredado"
import { Detenido } from "../../src/session/detenido"
import type { SessionID } from "../../src/session/schema"
import { SessionReminders } from "../../src/session/reminders"
import { SoloGratis } from "../../src/session/solo-gratis"
import { Todo } from "../../src/session/todo"
import { pollWithTimeout } from "../lib/effect"
import { reply } from "../lib/llm-server"
import { it } from "./bucle-util"
import { modelo, montar } from "./paradas-util"

type Montaje = Effect.Success<ReturnType<typeof montar>>
const A = "Borra la carpeta ORDEN-ALFA del proyecto."
const B = "Dime la hora ORDEN-BETA."

const ultimo = (x: Montaje) =>
  x.llm.hits.pipe(Effect.map((hits) => JSON.stringify((hits.at(-1)!.body as { messages: unknown }).messages)))
const mensaje = (x: Montaje, id: SessionID, t: string) =>
  x.usuarios(id).pipe(Effect.map((ms) => ms.findLast((m) => m.parts.some((p) => p.type === "text" && p.text === t))!))
/** Espera a que el modelo tenga la petición `n` delante y detiene. */
const pararEn = Effect.fnUntraced(function* (
  x: Montaje,
  id: SessionID,
  n: number,
  fibra: Fiber.Fiber<unknown, unknown>,
) {
  yield* x.llm.wait(n)
  yield* x.prompt.cancel(id)
  yield* Fiber.await(fibra)
})

describe("retomar lo detenido", () => {
  it.instance("vale aunque la parada se anote más tarde", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const a = yield* x.enMarcha(id, A)
      const original = x.db.insert.bind(x.db)
      let fallos = 0
      const espia = spyOn(x.db, "insert").mockImplementation(((tabla: unknown) => {
        if (tabla !== SessionParadaTable || fallos >= 2) return original(tabla as typeof SessionParadaTable)
        fallos++
        const run = () => Effect.fail(new Error("SQLITE_IOERR"))
        return { values: () => ({ onConflictDoUpdate: () => ({ run }) }) }
      }) as unknown as typeof x.db.insert)
      yield* Effect.addFinalizer(() => Effect.sync(() => espia.mockRestore()))
      const parar = yield* x.prompt.cancel(id).pipe(Effect.forkChild)
      yield* Fiber.await(a.fibra)
      yield* x.hecho(id, "continúa")
      expect(yield* ultimo(x)).toContain("ORDEN-ALFA")
      yield* pollWithTimeout(x.parada(id), "la parada no llegó a guardarse", "15 seconds")
      yield* Fiber.await(parar)
      expect(Detenido.es(yield* mensaje(x, id, A))).toBe(false)
    }),
  )

  it.instance("deshacer el mensaje que lo retomó lo deja otra vez detenido", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.detenido(id, A)
      yield* x.hecho(id, "continúa")
      yield* x.revert.revert({ sessionID: id, messageID: (yield* mensaje(x, id, "continúa")).info.id })
      yield* x.hecho(id, B)
      expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
    }),
  )

  it.instance("una nota de un trabajo de fondo en medio no lo impide", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const turno = yield* x.detenido(id, A)
      expect(yield* x.avisa(id, turno, ["exit:1"])).toMatchObject({ estado: "nota" })
      yield* x.hecho(id, "continúa")
      expect(yield* ultimo(x)).toContain("ORDEN-ALFA")
    }),
  )
})

describe("lo que no se detuvo", () => {
  it.instance("el resultado de un trabajo de fondo sigue a la vista", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const turno = yield* x.hecho(id, "Lanza el trabajo.")
      const n = yield* x.llm.calls
      yield* x.llm.hang
      expect(yield* x.avisa(id, turno, ["exit:1"])).toMatchObject({ estado: "turno" })
      yield* x.llm.wait(n + 1)
      yield* x.prompt.cancel(id)
      yield* x.libre(id)
      yield* x.hecho(id, B)
      expect(yield* ultimo(x)).toContain("AVISO exit:1")
    }),
  )

  it.instance("un pedido que acabó al descartar la persona una pregunta", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const preguntas = yield* Question.Service
      const { id } = yield* x.nueva()
      yield* x.llm.tool("question", {
        questions: [{ question: "¿Cuál?", header: "Cuál", options: [{ label: "Uno", description: "1" }] }],
      })
      const fibra = yield* x.pide(id, "Usa siempre REGLA-UNO.").pipe(Effect.forkChild)
      const pregunta = yield* pollWithTimeout(
        preguntas.list().pipe(Effect.map((l) => l[0])),
        "no llegó la pregunta",
        "10 seconds",
      )
      yield* preguntas.reject(pregunta.id)
      yield* Fiber.await(fibra)
      yield* x.detenido(id, A)
      yield* x.hecho(id, B)
      const texto = yield* ultimo(x)
      expect(texto).toContain("REGLA-UNO")
      expect(texto).not.toContain("ORDEN-ALFA")
    }),
  )

  it.instance("detener con una pregunta abierta sí detiene su pedido", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const preguntas = yield* Question.Service
      const { id } = yield* x.nueva()
      yield* x.llm.tool("question", {
        questions: [{ question: "¿Cuál?", header: "Cuál", options: [{ label: "Uno", description: "1" }] }],
      })
      const fibra = yield* x.pide(id, A).pipe(Effect.forkChild)
      yield* pollWithTimeout(preguntas.list().pipe(Effect.map((l) => l[0])), "no llegó la pregunta", "10 seconds")
      yield* x.prompt.cancel(id)
      yield* Fiber.await(fibra)
      yield* x.hecho(id, B)
      expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
    }),
  )

  it.instance("lo ya contestado, aunque se haya borrado el último pedido contestado", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.hecho(id, "Usa siempre REGLA-PREVIA.")
      const borrado = yield* x.hecho(id, "Hola.")
      yield* x.sessions.removeMessage({ sessionID: id, messageID: borrado })
      yield* x.detenido(id, A)
      yield* x.hecho(id, B)
      const texto = yield* ultimo(x)
      expect(texto).toContain("REGLA-PREVIA")
      expect(texto).not.toContain("ORDEN-ALFA")
    }),
  )

  it.instance("las tareas de un plan anterior ya contestado", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const todos = yield* Todo.Service
      const { id } = yield* x.nueva()
      const plan = [{ content: "del plan", status: "pending", priority: "high" }]
      yield* x.llm.tool("todowrite", { todos: plan })
      yield* x.llm.text("Plan listo.")
      // El cierre pide repasar la lista antes de terminar.
      yield* x.llm.text("Plan listo.")
      yield* x.pide(id, "Haz un plan.")
      yield* x.llm.reset
      yield* x.llm.tool("todowrite", {
        todos: [
          { ...plan[0], status: "in_progress" },
          { content: "nueva", status: "pending", priority: "high" },
        ],
      })
      yield* x.llm.hang
      const n = yield* x.llm.calls
      yield* pararEn(x, id, n + 2, yield* x.pide(id, A).pipe(Effect.forkChild))
      expect((yield* todos.get(id)).map((t) => [t.content, t.status])).toEqual([
        ["del plan", "pending"],
        ["nueva", "cancelled"],
      ])
    }),
  )
})

describe("la orden repetida en otros sitios", () => {
  const tareas = [{ content: "Borrar TAREA-ALFA", status: "in_progress", priority: "high" }]

  it.instance("ni las tareas ni la cita vuelven con el resumen, tampoco si el pedido quedó entero detrás", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.hecho(id, "Usa siempre REGLA-PREVIA.")
      yield* x.llm.push(reply().tool("todowrite", { todos: tareas }).usage({ input: 99_000, output: 50 }))
      yield* x.llm.text(`## Objective\n${A}\n- [in_progress] Borrar TAREA-ALFA`)
      yield* x.llm.hang
      const n = yield* x.llm.calls
      yield* pararEn(x, id, n + 3, yield* x.pide(id, A).pipe(Effect.forkChild))
      yield* x.hecho(id, B)
      const texto = yield* ultimo(x)
      expect(texto).not.toMatch(/TAREA-ALFA|ORDEN-ALFA/)
      expect(texto).toContain("REGLA-PREVIA")
    }),
  )

  it.instance("la copia que se reenvía tras un desborde tampoco deja su cita", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.hecho(id, "Usa siempre REGLA-PREVIA.")
      yield* x.llm.error(400, {
        error: { message: "maximum context length exceeded", code: "context_length_exceeded" },
      })
      yield* x.llm.text("## Objective\nnada")
      yield* x.llm.push(
        reply().tool("bash", { command: "echo HECHO", description: "marca" }).usage({ input: 99_000, output: 50 }),
      )
      yield* x.llm.text(`## Objective\n${A}`)
      yield* x.llm.hang
      const n = yield* x.llm.calls
      yield* pararEn(x, id, n + 5, yield* x.pide(id, A).pipe(Effect.forkChild))
      yield* x.hecho(id, B)
      const texto = yield* ultimo(x)
      expect(texto).not.toContain("ORDEN-ALFA")
      expect(texto).toContain("REGLA-PREVIA")
      expect(texto).toContain("HECHO")
    }),
  )

  it.instance("ni lo que se encargó a un ayudante, en la conversación ni en la suya", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.llm.tool("task", { description: "Limpiar", prompt: "Encargo ORDEN-HIJA", subagent_type: "general" })
      yield* x.llm.hang
      const n = yield* x.llm.calls
      yield* pararEn(x, id, n + 2, yield* x.pide(id, A).pipe(Effect.forkChild))
      yield* x.hecho(id, B)
      expect(yield* ultimo(x)).not.toMatch(/ORDEN-HIJA|ORDEN-ALFA/)
      const [hija] = yield* x.sessions.children(id)
      yield* x.hecho(hija!.id, "Otra cosa.")
      expect(yield* ultimo(x)).not.toContain("ORDEN-HIJA")
    }),
  )

  it.instance("ni lo que el motor puso en marcha por su cuenta", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.hecho(id, "Hola.")
      yield* x.llm.hang
      const n = yield* x.llm.calls
      const disparo = x.prompt.prompt({
        sessionID: id,
        agent: "build",
        model: modelo,
        parts: [{ type: "text", synthetic: true, text: "Haz ORDEN-PROGRAMADA", metadata: { [Detenido.SIGUE]: true } }],
      })
      yield* pararEn(x, id, n + 1, yield* disparo.pipe(Effect.forkChild))
      yield* x.hecho(id, B)
      expect(yield* ultimo(x)).not.toContain("ORDEN-PROGRAMADA")
    }),
  )

  it.instance("si se detuvo mientras se guardaba, también queda su copia", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const llegada = yield* Deferred.make<void>()
      const paso = yield* Deferred.make<void>()
      const original = x.revert.consumirNota
      const espia = spyOn(x.revert, "consumirNota").mockImplementationOnce((s) =>
        Deferred.succeed(llegada, undefined).pipe(Effect.andThen(Deferred.await(paso)), Effect.andThen(original(s))),
      )
      yield* Effect.addFinalizer(() => Effect.sync(() => espia.mockRestore()))
      const envio = yield* x.pide(id, A).pipe(Effect.forkChild)
      yield* Deferred.await(llegada)
      yield* x.prompt.cancel(id)
      yield* Deferred.succeed(paso, undefined)
      yield* Fiber.await(envio)
      yield* pollWithTimeout(
        mensaje(x, id, A).pipe(Effect.map((m) => Detenido.datos(m)?.ruta)),
        "no quedó la copia",
        "5 seconds",
      )
    }),
  )
})

describe("lo que se conserva en un pedido detenido", () => {
  const texto = (text: string, mas: object = {}) => ({ type: "text" as const, text, ...mas })
  const m = (parts: unknown[]) => ({ info: { id: "m1", role: "user" }, parts }) as unknown as SessionV1.WithParts
  const marca = Detenido.marca({ tipo: "pedido" })

  test("los avisos de estado del motor, no lo que se expandió del pedido", () => {
    const visto = JSON.stringify(
      Detenido.vista(
        m([
          texto(A),
          texto("REGLA-NUEVA", { synthetic: true, metadata: { lazunox_instrucciones_diff: true } }),
          texto("MODO-PLAN", { synthetic: true, metadata: { [Detenido.ESTADO]: true } }),
          texto("CONTENIDO-ADJUNTO", { synthetic: true }),
          marca,
        ]),
        () => "",
      ),
    )
    expect(visto).toContain("REGLA-NUEVA")
    expect(visto).toContain("MODO-PLAN")
    expect(visto).not.toMatch(/ORDEN-ALFA|CONTENIDO-ADJUNTO/)
  })

  test("el resultado de una herramienta, sin el aviso de tareas que llevaba pegado", () => {
    const herramienta = (output: string) => ({
      type: "tool",
      tool: "write",
      state: { status: "completed", input: {}, output },
    })
    const avisos = [
      SessionReminders.avanceEnResultado([{ content: "Borrar TAREA-ALFA", status: "pending", priority: "high" }]),
      "Plan: marqué «Borrar TAREA-ALFA» como lista.",
    ]
    for (const aviso of avisos) {
      const parte = herramienta(`GUARDADO\n\n${aviso}`)
      expect(Detenido.repiteOrden(parte as SessionV1.Part)).toBe(true)
      const visto = JSON.stringify(Detenido.vista(m([parte, Detenido.marca({ tipo: "respuesta" })]), () => ""))
      expect(visto).toContain("GUARDADO")
      expect(visto).not.toContain("TAREA-ALFA")
    }
  })

  test("la elección de «solo gratis» que hizo entonces, no la de un pedido anterior", () => {
    const anterior = m([texto("Hola."), SoloGratis.marcador()])
    const vista = (parts: unknown[]) => Detenido.vista(m(parts), () => "")
    expect(SoloGratis.activo([anterior, vista([texto(A), marca])])).toBe(false)
    expect(SoloGratis.activo([m([texto("Hola.")]), vista([texto(A), SoloGratis.marcador(), marca])])).toBe(true)
  })

  test("un ayudante que hereda la conversación no recibe la orden", () => {
    const { mensajes } = AyudanteHeredado.seleccionar([m([texto("Hola.")]), m([texto(A), marca])], 100_000)
    expect(JSON.stringify(mensajes)).toContain("Hola.")
    expect(JSON.stringify(mensajes)).not.toContain("ORDEN-ALFA")
  })
})
