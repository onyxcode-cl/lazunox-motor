// Bordes de la marca de un pedido detenido: lo que se retoma, lo que es un dato y no una orden, lo que ya se había contestado, y los sitios donde
// la orden queda repetida (resumen, citas, tareas, ayudantes). Bucle y base reales, proveedor HTTP falso.
import { describe, expect, spyOn, test } from "bun:test"
import { Database } from "@opencode-ai/core/database/database"
import { SessionParadaTable } from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Deferred, Effect, Fiber } from "effect"
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs"
import path from "node:path"
import { Agent } from "../../src/agent/agent"
import { DetenerPedidos } from "../../src/session/detener-pedidos"
import { SessionCompaction } from "../../src/session/compaction"
import { PedidoPendiente } from "../../src/session/pedido-pendiente"
import { TRUNCATION_DIR } from "../../src/tool/truncation-dir"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Question } from "../../src/question"
import { MessageV2 } from "../../src/session/message-v2"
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

const retrasarParada = Effect.fnUntraced(function* (x: Montaje) {
  const original = x.db.insert.bind(x.db)
  let fallos = 0
  const espia = spyOn(x.db, "insert").mockImplementation(((tabla: unknown) => {
    if (tabla !== SessionParadaTable || fallos >= 2) return original(tabla as typeof SessionParadaTable)
    fallos++
    const run = () => Effect.fail(new Error("SQLITE_IOERR"))
    return { values: () => ({ onConflictDoUpdate: () => ({ run }) }) }
  }) as unknown as typeof x.db.insert)
  yield* Effect.addFinalizer(() => Effect.sync(() => espia.mockRestore()))
})

describe("retomar lo detenido", () => {
  it.instance("al compactar antes de guardarse la parada, la orden no llega al resumen ni a las citas", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.hecho(id, "Mantén DATO-PREVIO.")
      const a = yield* x.enMarcha(id, A)
      yield* retrasarParada(x)
      const parar = yield* x.prompt.cancel(id).pipe(Effect.forkChild)
      yield* Fiber.await(a.fibra)
      yield* x.llm.reset
      yield* x.llm.text("## Objective\n- Mantén DATO-PREVIO.")
      yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: modelo, auto: false })
      yield* x.prompt.loop({ sessionID: id })
      const enviado = yield* ultimo(x)
      yield* Fiber.join(parar)
      yield* x.hecho(id, B)
      expect(enviado).toContain("DATO-PREVIO")
      expect(enviado).not.toContain("ORDEN-ALFA")
      expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
      expect(yield* ultimo(x)).toContain("ORDEN-BETA")
      expect(yield* ultimo(x)).toContain("DATO-PREVIO")
    }),
  )

  it.instance("al copiar antes de guardarse la parada, la orden sigue en el historial pero no se envía al modelo", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.hecho(id, "Mantén DATO-PREVIO.")
      const a = yield* x.enMarcha(id, A)
      yield* retrasarParada(x)
      const parar = yield* x.prompt.cancel(id).pipe(Effect.forkChild)
      yield* Fiber.await(a.fibra)
      expect(yield* x.parada(id)).toBeUndefined()
      const copia = (yield* x.sessions.fork({ sessionID: id })).id
      yield* Fiber.join(parar)
      yield* pollWithTimeout(x.parada(id), "la parada no llegó a guardarse", "15 seconds")
      yield* x.llm.reset
      yield* x.hecho(id, B)
      expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
      yield* x.hecho(copia, B)
      // El historial que lee la persona conserva el pedido en las dos conversaciones.
      for (const sesion of [id, copia]) expect(yield* mensaje(x, sesion, A)).toBeDefined()
      const enviado = yield* ultimo(x)
      expect(enviado).toContain("ORDEN-BETA")
      expect(enviado).toContain("DATO-PREVIO")
      expect(enviado).not.toContain("ORDEN-ALFA")
    }),
  )

  it.instance("vale aunque la parada se anote más tarde", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const a = yield* x.enMarcha(id, A)
      yield* retrasarParada(x)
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

  it.instance("una orden manual tras deshacer una reanudación respeta la parada al compactar", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.detenido(id, A)
      const messageID = yield* x.hecho(id, "Retoma la tarea que detuve.")
      yield* x.revert.revert({ sessionID: id, messageID })
      yield* x.prompt.shell({ sessionID: id, agent: "build", model: modelo, command: "echo hola" })
      yield* x.llm.text("## Objective\n- nada")
      yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: modelo, auto: false })
      yield* x.prompt.loop({ sessionID: id })
      expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
    }),
  )

  it.instance("el modelo recibe el pedido retomado una sola vez y la sesión conserva el original", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.detenido(id, A)
      yield* x.hecho(id, B)
      yield* x.hecho(id, "Retoma la tarea que detuve.")
      expect((yield* ultimo(x)).match(/ORDEN-ALFA/g)).toHaveLength(1)
      expect(yield* mensaje(x, id, A)).toBeDefined()
    }),
  )

  it.instance("deshacerlo también vale con una nota de fondo en medio, y cancela sus tareas aunque avanzaran", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const todos = yield* Todo.Service
      const { id } = yield* x.nueva()
      yield* x.llm.tool("todowrite", { todos: [{ content: "t", status: "pending", priority: "high" }] })
      yield* x.llm.hang
      const n = yield* x.llm.calls
      yield* pararEn(x, id, n + 2, yield* x.pide(id, A).pipe(Effect.forkChild))
      yield* x.avisa(id, (yield* mensaje(x, id, A)).info.id, ["exit:1"])
      yield* x.llm.reset
      for (let i = 0; i < 4; i++) yield* x.llm.text("listo")
      yield* x.pide(id, "continúa")
      expect((yield* todos.get(id)).map((t) => t.status)).toEqual(["pending"])
      yield* todos.update({
        sessionID: id,
        todos: (yield* todos.get(id)).map((t) => ({ ...t, status: "in_progress" })),
      })
      yield* x.revert.revert({ sessionID: id, messageID: (yield* mensaje(x, id, "continúa")).info.id })
      yield* x.llm.reset
      yield* x.hecho(id, B)
      expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
      expect((yield* todos.get(id)).map((t) => t.status)).toEqual(["cancelled"])
    }),
  )

  it.instance("también en una copia de la conversación, entera o cortada antes de retomarlo", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.detenido(id, A)
      yield* x.hecho(id, "continúa")
      const sigue = (yield* mensaje(x, id, "continúa")).info.id
      const entera = (yield* x.sessions.fork({ sessionID: id })).id
      yield* x.hecho(entera, "Otra cosa.")
      expect(yield* ultimo(x)).toContain("ORDEN-ALFA")
      yield* x.revert.revert({ sessionID: entera, messageID: (yield* mensaje(x, entera, "continúa")).info.id })
      yield* x.hecho(entera, B)
      expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
      const cortada = (yield* x.sessions.fork({ sessionID: id, messageID: sigue })).id
      yield* x.hecho(cortada, B)
      expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
      yield* x.hecho(id, "Otra cosa.")
      expect(yield* ultimo(x)).toContain("ORDEN-ALFA")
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

describe("lo que se encargó a un ayudante", () => {
  const encarga = Effect.fnUntraced(function* (x: Montaje, id: SessionID) {
    yield* x.llm.tool("task", {
      description: "Limpiar DESC-HIJA",
      prompt: "Encargo ORDEN-HIJA",
      subagent_type: "general",
    })
    yield* x.llm.hang
    const n = yield* x.llm.calls
    yield* pararEn(x, id, n + 2, yield* x.pide(id, A).pipe(Effect.forkChild))
    return (yield* x.sessions.children(id))[0]!.id
  })
  /** El modelo vuelve a llamar al mismo ayudante. Devuelve lo que leyó este. */
  const vuelve = Effect.fnUntraced(function* (
    x: Montaje,
    id: SessionID,
    pedido: string,
    prompt: string,
    hija: SessionID,
  ) {
    yield* x.llm.reset
    yield* x.llm.tool("task", { description: "Otra vez", prompt, subagent_type: "general", task_id: hija })
    yield* x.llm.text("hecho por el ayudante")
    yield* x.llm.text("listo")
    const n = yield* x.llm.calls
    yield* x.pide(id, pedido)
    const hits = (yield* x.llm.hits).slice(n)
    return JSON.stringify(
      hits.map((h) => h.body).find((b) => JSON.stringify(b).includes(prompt) && !JSON.stringify(b).includes(pedido)),
    )
  })

  it.instance("no lo reactiva el propio modelo, y sí la persona, hasta que lo deshace", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const hija = yield* encarga(x, id)
      expect(yield* vuelve(x, id, B, "sigue donde ibas", hija)).not.toContain("ORDEN-HIJA")
      expect(yield* ultimo(x)).not.toMatch(/DESC-HIJA|ORDEN-HIJA|ORDEN-ALFA/)
    }),
  )

  it.instance("se retoma con el pedido y se vuelve a anular con él", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const hija = yield* encarga(x, id)
      expect(yield* vuelve(x, id, "continúa", "Termina lo que falta", hija)).toContain("ORDEN-HIJA")
      yield* x.revert.revert({ sessionID: id, messageID: (yield* mensaje(x, id, "continúa")).info.id })
      expect(yield* vuelve(x, id, B, "Cuenta los archivos", hija)).not.toContain("ORDEN-HIJA")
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

  it.instance("salvo que ya hubiera otro mensaje esperando: el motor seguía con los dos", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const preguntas = yield* Question.Service
      const { id } = yield* x.nueva()
      yield* x.llm.tool("question", {
        questions: [{ question: "¿Cuál?", header: "Cuál", options: [{ label: "Uno", description: "1" }] }],
      })
      yield* x.llm.hang
      const n = yield* x.llm.calls
      const uno = yield* x.pide(id, A).pipe(Effect.forkChild)
      const pregunta = yield* pollWithTimeout(
        preguntas.list().pipe(Effect.map((l) => l[0])),
        "no llegó la pregunta",
        "10 seconds",
      )
      const dos = yield* x.pide(id, "Y además ORDEN-DOS.").pipe(Effect.forkChild)
      yield* pollWithTimeout(
        x.usuarios(id).pipe(Effect.map((ms) => (ms.length > 1 ? true : undefined))),
        "no se guardó el segundo",
        "5 seconds",
      )
      yield* preguntas.reject(pregunta.id)
      yield* pararEn(x, id, n + 2, uno)
      yield* Fiber.await(dos)
      yield* x.hecho(id, B)
      expect(yield* ultimo(x)).not.toMatch(/ORDEN-ALFA|ORDEN-DOS/)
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

  it.instance("si se detuvo mientras se guardaba, tampoco llega", () =>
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
      yield* x.hecho(id, B)
      expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
    }),
  )
})

describe("lo que quedó a medias al detener", () => {
  /** Detiene cuando la persona ya ve lo que mandó el modelo. Devuelve cómo leer lo que quedó guardado. */
  const cortar = Effect.fnUntraced(function* (x: Montaje, id: SessionID, pedido: string, visto: string) {
    let llegado = ""
    const quitar = yield* (yield* EventV2Bridge.Service).listen((evento) =>
      Effect.sync(() => void (llegado += JSON.stringify(evento.data))),
    )
    const fibra = yield* x.pide(id, pedido).pipe(Effect.forkChild)
    yield* pollWithTimeout(
      Effect.sync(() => (llegado.includes(visto) ? true : undefined)),
      "no llegó la respuesta parcial",
      "10 seconds",
    )
    yield* quitar
    yield* x.prompt.cancel(id)
    yield* Fiber.await(fibra)
    return x.sessions
      .messages({ sessionID: id })
      .pipe(Effect.map((ms) => JSON.stringify(ms.filter((m) => m.info.role === "assistant"))))
  })
  const compactar = Effect.fnUntraced(function* (x: Montaje, id: SessionID) {
    yield* x.llm.text("## Objective\n- nada")
    yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: modelo, auto: false })
    yield* x.prompt.loop({ sessionID: id })
  })

  it.instance("ni el texto ni el razonamiento vuelven al modelo, y la persona los sigue viendo", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.llm.push(reply().reason("Pide ORDEN-ALFA-RAZON.").text("Voy a borrar ORDEN-ALFA-TEXTO").hang())
      const respuestas = yield* cortar(x, id, A, "ORDEN-ALFA-TEXTO")
      yield* x.hecho(id, "La tarea que detuve continúa")
      expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
      expect(yield* respuestas).toMatch(/ORDEN-ALFA-RAZON.*ORDEN-ALFA-TEXTO/)
      yield* compactar(x, id)
      expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
      yield* x.hecho(id, B)
      expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
      yield* x.hecho(id, "Retoma la tarea que detuve.")
      expect((yield* ultimo(x)).match(/Borra la carpeta ORDEN-ALFA/g)).toHaveLength(1)
    }),
  )

  it.instance("tras hablar de otra cosa, solo lo retoma quien dice que es lo detenido", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.detenido(id, "Primero ORDEN-VIEJA.")
      yield* x.detenido(id, A)
      yield* x.hecho(id, B)
      yield* x.hecho(id, "continúa")
      expect(yield* ultimo(x)).not.toMatch(/ORDEN-ALFA|ORDEN-VIEJA/)
      yield* x.hecho(id, "Ya puedes continuar con la tarea anterior.")
      expect(yield* ultimo(x)).not.toMatch(/ORDEN-ALFA|ORDEN-VIEJA/)
      yield* x.hecho(id, "Retoma la tarea que detuve.")
      const retomado = yield* ultimo(x)
      expect(retomado).toMatch(/retoma con este mensaje.*ORDEN-ALFA/)
      expect(retomado).not.toContain("ORDEN-VIEJA")
      // Pedirlo otra vez no rescata lo que se detuvo antes.
      yield* x.hecho(id, "Retoma la tarea que detuve.")
      expect(yield* ultimo(x)).not.toContain("ORDEN-VIEJA")
    }),
  )

  it.instance("volver a detenerlo lo anula otra vez, y retomarlo de nuevo lo trae una sola vez como pedido", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.detenido(id, A)
      yield* x.hecho(id, B)
      yield* x.detenido(id, "Retoma la tarea que detuve.")
      yield* x.hecho(id, "Otra cosa.")
      expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
      yield* x.hecho(id, "Retoma la tarea que detuve.")
      const texto = yield* ultimo(x)
      expect(texto.match(/retoma con este mensaje[^"]*/g)).toHaveLength(1)
      expect(texto.match(/retoma con este mensaje[^"]*/)![0].match(/ORDEN-ALFA/g)).toHaveLength(1)
    }),
  )

  it.instance("una cita de otro pedido no reemplaza la orden que se retoma", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const orden = "Exporta el CSV"
      yield* x.hecho(id, `La frase «${orden}» es solo un ejemplo.`)
      yield* x.detenido(id, orden)
      yield* compactar(x, id)
      yield* x.hecho(id, "Retoma la tarea que detuve.")
      const texto = yield* ultimo(x)
      expect(texto).toContain("es solo un ejemplo")
      expect(texto.match(/Exporta el CSV/g)).toHaveLength(2)
    }),
  )

  it.instance("volver a detener conserva el resumen hecho mientras el pedido estaba detenido", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.hecho(id, "Pregunta uno.")
      yield* x.detenido(id, A)
      yield* x.llm.text("## Objective\n- RESUMEN-LIMPIO")
      yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: modelo, auto: false })
      yield* x.prompt.loop({ sessionID: id })
      expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
      yield* x.detenido(id, "Retoma la tarea que detuve.")
      yield* x.hecho(id, B)
      const texto = yield* ultimo(x)
      expect(texto).not.toContain("ORDEN-ALFA")
      expect(texto).toContain("RESUMEN-LIMPIO")
      expect(texto).toContain("ORDEN-BETA")
    }),
  )

  it.instance("conserva una exclusión antigua al duplicar la conversación y volver a resumir", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.hecho(id, "Hola.")
      yield* x.detenido(id, A)
      yield* compactar(x, id)
      const mensajes = yield* x.sessions.messages({ sessionID: id })
      const marcador = mensajes.find((m) => m.parts.some((p) => p.type === "compaction"))!
      const lista = mensajes.flatMap((m) => m.parts).filter((p) => p.type === "text" && p.metadata?.lazunox_sin_pedidos)
      expect(lista).toHaveLength(1)
      const parte = lista[0]!
      expect(parte.messageID).not.toBe(marcador.info.id)
      // La versión anterior escribía la lista en el mensaje de usuario que pedía la compactación.
      yield* x.sessions.removePart({ sessionID: id, messageID: parte.messageID, partID: parte.id })
      yield* x.sessions.updatePart({ ...parte, messageID: marcador.info.id })
      const copia = (yield* x.sessions.fork({ sessionID: id })).id
      yield* x.hecho(copia, "Sigamos hablando del puerto.")
      yield* x.llm.text("## Objective\n- PUERTO-6634")
      yield* SessionCompaction.use.create({ sessionID: copia, agent: "build", model: modelo, auto: false })
      yield* x.prompt.loop({ sessionID: copia })
      const pedido = yield* mensaje(x, copia, A)
      const resumidos = yield* x.sessions.messages({ sessionID: copia })
      const nuevo = resumidos.findLast((m) => m.info.role === "assistant" && m.info.summary)!
      expect(
        nuevo.parts.some(
          (p) =>
            p.type === "text" &&
            Array.isArray(p.metadata?.lazunox_sin_pedidos) &&
            p.metadata.lazunox_sin_pedidos.includes(pedido.info.id),
        ),
      ).toBe(true)
      yield* x.detenido(copia, "Retoma la tarea que detuve.")
      yield* x.hecho(copia, B)
      const texto = yield* ultimo(x)
      expect(texto).toContain("PUERTO-6634")
      expect(texto).not.toContain("ORDEN-ALFA")
    }),
  )

  it.instance("lo retomado sobrevive a un resumen hecho a mitad", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.hecho(id, "Hola.")
      yield* x.detenido(id, A)
      yield* compactar(x, id)
      yield* x.llm.push(
        reply()
          .tool("bash", { command: "echo EFECTO-HECHO", description: "marca" })
          .usage({ input: 99_000, output: 50 }),
      )
      yield* x.llm.text("## Objective\n- nada")
      yield* x.llm.text("Hecho.")
      yield* x.pide(id, "Retoma la tarea que detuve.")
      expect(yield* ultimo(x)).toContain("ORDEN-ALFA")
    }),
  )

  it.instance("deshacer esa orden lo vuelve a detener", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.detenido(id, A)
      yield* x.hecho(id, B)
      const orden = yield* x.hecho(id, "Retoma la tarea que detuve.")
      expect(yield* ultimo(x)).toContain("ORDEN-ALFA")
      yield* x.revert.revert({ sessionID: id, messageID: orden })
      yield* x.hecho(id, "Otra cosa.")
      expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
    }),
  )

  it.instance("retomado sin resumen de por medio, vuelve también lo que ya había escrito", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.llm.push(reply().text("Voy a borrar ORDEN-ALFA-TEXTO").hang())
      yield* cortar(x, id, A, "ORDEN-ALFA-TEXTO")
      yield* x.hecho(id, "continúa")
      expect(yield* ultimo(x)).toMatch(/Borra la carpeta ORDEN-ALFA.*ORDEN-ALFA-TEXTO/)
    }),
  )

  it.instance("lo que dijo entre herramientas no llega, y lo que ejecutó sí", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.llm.push(
        reply().text("Primero, ORDEN-ALFA-TEXTO").tool("bash", { command: "echo EFECTO-HECHO", description: "marca" }),
      )
      yield* x.llm.push(reply().text("Sigo con ORDEN-ALFA-DOS").hang())
      yield* cortar(x, id, A, "ORDEN-ALFA-DOS")
      yield* x.hecho(id, B)
      const texto = yield* ultimo(x)
      expect(texto).not.toContain("ORDEN-ALFA")
      expect(texto).toContain("EFECTO-HECHO")
    }),
  )

  /** Un pedido en marcha del que una compactación dejó copia en disco. */
  const conCopia = Effect.fnUntraced(function* (x: Montaje) {
    const { id } = yield* x.nueva()
    const largo = `${A}\n${"Detalle del encargo. ".repeat(1_500)}`
    yield* x.llm.push(
      reply().tool("bash", { command: "echo EFECTO-HECHO", description: "marca" }).usage({ input: 99_000, output: 50 }),
    )
    yield* x.llm.text("## Objective\nnada")
    yield* x.llm.hang
    const n = yield* x.llm.calls
    const fibra = yield* x.pide(id, largo).pipe(Effect.forkChild)
    yield* x.llm.wait(n + 3)
    const copia = suya((yield* mensaje(x, id, largo)).info.id)!
    expect(readFileSync(copia, "utf8")).toContain("ORDEN-ALFA")
    const parar = x.prompt.cancel(id).pipe(Effect.andThen(Fiber.await(fibra)))
    return { id, largo, copia, parar }
  })
  const suya = (mensaje: string) => {
    const nombre = readdirSync(TRUNCATION_DIR).find((f) => f.endsWith(mensaje))
    return nombre && path.join(TRUNCATION_DIR, nombre)
  }
  const retirada = (copia: string) =>
    pollWithTimeout(
      Effect.sync(() => (existsSync(copia) ? undefined : true)),
      "la copia sigue en disco",
      "5 seconds",
    )

  it.instance("de un comando que se cortó queda lo que imprimió, no el comando", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const pasos = [
        { command: "echo HECHO-UNO", description: "primero" },
        { command: "echo SALIDA-DOS; sleep 30; echo ORDEN-ALFA-RESTO", description: "sigue ORDEN-ALFA" },
      ]
      for (const paso of pasos) yield* x.llm.tool("bash", paso)
      const respuestas = yield* cortar(x, id, A, "SALIDA-DOS\\n")
      yield* x.hecho(id, B)
      const texto = yield* ultimo(x)
      expect(texto).not.toContain("ORDEN-ALFA")
      for (const queda of ["echo HECHO-UNO", "SALIDA-DOS", "Pudo quedar a medias"]) expect(texto).toContain(queda)
      expect(yield* respuestas).toContain("ORDEN-ALFA-RESTO")
    }),
  )

  /** Dos comandos por un pedido, el segundo cortado cuando ya había hecho algo. Queda detenido. */
  const conEfecto = Effect.fnUntraced(function* (x: Montaje, id: SessionID) {
    yield* x.hecho(id, "Hola.")
    yield* x.llm.tool("bash", { command: "echo HECHO-UNO", description: "uno" })
    yield* x.llm.tool("bash", { command: "echo SALIDA-DOS; sleep 30; echo RESTO-DOS", description: "dos" })
    yield* cortar(x, id, A, "SALIDA-DOS\\n")
    yield* x.llm.reset
  })
  const registro = (t: string) => t.match(/lo que se alcanzó a ejecutar[^"]*(?:\\"[^"]*)*/)?.[0] ?? ""

  for (const [caso, orden, otra] of [
    ["enseguida", "Continúa con la tarea que detuve.", false],
    ["tras hablar de otra cosa", "Retoma la tarea que detuve.", true],
  ] as const)
    it.instance(`si un resumen lo tapó, al retomar ${caso} consta lo ejecutado y lo que se cortó`, () =>
      Effect.gen(function* () {
        const x = yield* montar()
        const { id } = yield* x.nueva()
        yield* conEfecto(x, id)
        if (otra) yield* x.hecho(id, B)
        yield* compactar(x, id)
        expect(yield* ultimo(x)).not.toMatch(/ORDEN-ALFA|RESTO-DOS/)
        yield* x.hecho(id, orden)
        const texto = yield* ultimo(x)
        expect(texto).toMatch(/retoma con este mensaje.*ORDEN-ALFA/)
        const [hecho, cortado] = registro(texto).split("Se cortó")
        expect(hecho).toMatch(/echo HECHO-UNO → HECHO-UNO/)
        expect(hecho).not.toContain("DOS")
        expect(cortado).toMatch(/echo SALIDA-DOS; sleep 30; echo RESTO-DOS → SALIDA-DOS/)
        expect(cortado).toContain("comprueba")
        // Consta una vez, y otra charla no lo repite ni lo pierde.
        yield* x.hecho(id, "Otra cosa.")
        expect((yield* ultimo(x)).match(/echo SALIDA-DOS/g)).toHaveLength(1)
      }),
    )

  it.instance("sin un resumen de por medio no se añade: lo ejecutado ya está a la vista", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* conEfecto(x, id)
      yield* x.hecho(id, "Retoma la tarea que detuve.")
      const texto = yield* ultimo(x)
      expect(registro(texto)).toBe("")
      expect(texto.match(/echo SALIDA-DOS/g)).toHaveLength(1)
    }),
  )

  it.instance("lo que consta se anula si se vuelve a detener, y vuelve entero al retomarlo otra vez", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* conEfecto(x, id)
      yield* compactar(x, id)
      yield* x.detenido(id, "Retoma la tarea que detuve.")
      yield* x.hecho(id, B)
      expect(yield* ultimo(x)).not.toMatch(/ORDEN-ALFA|RESTO-DOS/)
      yield* x.hecho(id, "Retoma la tarea que detuve.")
      const texto = yield* ultimo(x)
      expect(texto.match(/retoma con este mensaje/g)).toHaveLength(1)
      expect(texto.match(/echo SALIDA-DOS/g)).toHaveLength(1)
      expect(texto.match(/echo HECHO-UNO/g)).toHaveLength(1)
    }),
  )

  const llena = (command: string) =>
    reply().tool("bash", { command, description: "t" }).usage({ input: 99_000, output: 50 })
  const RETOMA = "Retoma la tarea que detuve."

  for (const [caso, resumen] of [
    ["del modelo", "## Objective\n- nada"],
    ["de respaldo", ""],
  ] as const)
    it.instance(
      `sigue constando si a mitad de lo retomado llegan dos resúmenes ${caso}, y no después de contestarlo`,
      () =>
        Effect.gen(function* () {
          const x = yield* montar()
          const { id } = yield* x.nueva()
          yield* conEfecto(x, id)
          yield* compactar(x, id)
          for (const n of ["TRES", "CUATRO"]) {
            yield* x.llm.push(llena(`echo EFECTO-${n}`))
            yield* x.llm.text(resumen)
            // Un resumen vacío se vuelve a pedir una vez antes de armar el de respaldo.
            if (!resumen) yield* x.llm.text(resumen)
          }
          yield* x.llm.text("Hecho.")
          yield* x.pide(id, RETOMA)
          const texto = yield* ultimo(x)
          expect(texto.includes("[Resumen automático incompleto]")).toBe(!resumen)
          expect(texto).toContain("ORDEN-ALFA")
          expect(registro(texto).match(/echo SALIDA-DOS/g)).toHaveLength(1)
          yield* compactar(x, id)
          yield* x.hecho(id, "Otra cosa.")
          expect(registro(yield* ultimo(x))).toBe("")
        }),
    )

  it.instance("sigue constando si llega otro mensaje antes del resumen", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* conEfecto(x, id)
      yield* compactar(x, id)
      yield* x.llm.push(llena("echo EFECTO-TRES; sleep 2"))
      yield* x.llm.text("## Objective\n- nada")
      yield* x.llm.text("Hecho.")
      yield* x.llm.text("Hecho.")
      const antes = yield* x.llm.calls
      const uno = yield* x.pide(id, RETOMA).pipe(Effect.forkChild)
      yield* x.llm.wait(antes + 1)
      yield* Effect.sleep("500 millis")
      const dos = yield* x.pide(id, "Con cuidado, ORDEN-BETA.").pipe(Effect.forkChild)
      yield* Fiber.await(uno)
      yield* Fiber.await(dos)
      const texto = yield* ultimo(x)
      expect(texto).toContain("ORDEN-BETA")
      expect(texto).toContain("ORDEN-ALFA")
      expect(registro(texto).match(/echo SALIDA-DOS/g)).toHaveLength(1)
    }),
  )

  it.instance("tras detener y retomar varias veces vuelven el pedido y lo ejecutado, una sola vez", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* conEfecto(x, id)
      yield* compactar(x, id)
      yield* x.detenido(id, RETOMA)
      yield* x.detenido(id, RETOMA)
      yield* x.detenido(id, RETOMA)
      yield* x.hecho(id, RETOMA)
      const texto = yield* ultimo(x)
      expect(texto.match(/ORDEN-ALFA/g)).toHaveLength(1)
      expect(registro(texto).match(/echo SALIDA-DOS/g)).toHaveLength(1)
    }),
  )

  it.instance("vuelven también si se resumió dos veces seguidas mientras estaba detenido", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* conEfecto(x, id)
      yield* compactar(x, id)
      yield* compactar(x, id)
      yield* x.detenido(id, RETOMA)
      yield* x.hecho(id, RETOMA)
      const texto = yield* ultimo(x)
      expect(texto.match(/ORDEN-ALFA/g)).toHaveLength(1)
      expect(registro(texto).match(/echo SALIDA-DOS/g)).toHaveLength(1)
    }),
  )

  it.instance("al detener lo retomado, el resumen de en medio tampoco lo cita si antes se habló de otra cosa", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* conEfecto(x, id)
      yield* x.hecho(id, B)
      yield* x.llm.push(llena("echo EFECTO-TRES"))
      yield* x.llm.text("## Objective\n- ORDEN-ALFA")
      yield* x.llm.hang
      const antes = yield* x.llm.calls
      const fibra = yield* x.pide(id, RETOMA).pipe(Effect.forkChild)
      yield* x.llm.wait(antes + 3)
      yield* x.prompt.cancel(id)
      yield* Fiber.await(fibra)
      yield* x.llm.reset
      yield* x.hecho(id, "Otra cosa.")
      const parado = yield* ultimo(x)
      expect(parado).not.toMatch(/ORDEN-ALFA|RESTO-DOS/)
      expect(parado).toContain("EFECTO-TRES")
      yield* x.hecho(id, RETOMA)
      expect(yield* ultimo(x)).toMatch(/retoma con este mensaje.*ORDEN-ALFA/)
    }),
  )

  it.instance("al detener lo retomado en una copia de la conversación, tampoco quedan citas de la original", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.hecho(id, "Hola.")
      const aMitad = Effect.fnUntraced(function* (sesion: SessionID, pedido: string) {
        yield* x.llm.push(llena("echo EFECTO"))
        yield* x.llm.text("## Objective\n- ORDEN-ALFA")
        yield* x.llm.hang
        const antes = yield* x.llm.calls
        const fibra = yield* x.pide(sesion, pedido).pipe(Effect.forkChild)
        yield* x.llm.wait(antes + 3)
        yield* x.prompt.cancel(sesion)
        yield* Fiber.await(fibra)
        yield* x.llm.reset
      })
      yield* aMitad(id, A)
      yield* x.hecho(id, B)
      const copia = (yield* x.sessions.fork({ sessionID: id })).id
      yield* aMitad(copia, RETOMA)
      yield* x.hecho(copia, "Otra cosa.")
      expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
      yield* x.hecho(copia, RETOMA)
      expect(yield* ultimo(x)).toMatch(/retoma con este mensaje.*ORDEN-ALFA/)
    }),
  )

  it.instance("vuelve el texto aunque un pedido igual ya se hubiera contestado y conste en las citas", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.hecho(id, A)
      yield* x.hecho(id, B)
      yield* x.detenido(id, A)
      yield* compactar(x, id)
      yield* x.hecho(id, RETOMA)
      expect(yield* ultimo(x)).toMatch(/retoma con este mensaje.*ORDEN-ALFA/)
    }),
  )

  it.instance("un resumen hecho con el pedido ya detenido no se sustituye al detenerlo otra vez", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* conEfecto(x, id)
      yield* x.llm.text("## Objective\n- El puerto es DATO-4417")
      yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: modelo, auto: false })
      yield* x.prompt.loop({ sessionID: id })
      yield* x.detenido(id, RETOMA)
      yield* x.hecho(id, "¿Cuál era el puerto?")
      const texto = yield* ultimo(x)
      expect(texto).toContain("DATO-4417")
      expect(texto).not.toMatch(/ORDEN-ALFA|RESTO-DOS/)
    }),
  )

  it.instance("se vuelve a detener lo retomado aunque se borrara el pedido que se contestó en medio", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.hecho(id, "Hola.")
      yield* x.detenido(id, A)
      const enMedio = yield* x.hecho(id, B)
      yield* x.sessions.removeMessage({ sessionID: id, messageID: enMedio })
      yield* x.detenido(id, RETOMA)
      yield* x.hecho(id, "Otra cosa.")
      expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
    }),
  )

  it.instance("la copia que dejó un resumen se retira al detener y vuelve al retomar", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id, copia, parar } = yield* conCopia(x)
      expect(yield* ultimo(x)).toContain(path.basename(copia))
      yield* parar
      yield* retirada(copia)
      yield* x.hecho(id, B)
      expect(yield* ultimo(x)).not.toMatch(/ORDEN-ALFA|_pedido_/)
      yield* x.hecho(id, "Retoma lo que detuve")
      expect(readFileSync(copia, "utf8")).toContain("ORDEN-ALFA")
      yield* x.revert.revert({ sessionID: id, messageID: (yield* mensaje(x, id, "Retoma lo que detuve")).info.id })
      yield* x.hecho(id, B)
      expect(existsSync(copia)).toBe(false)
    }),
  )

  it.instance("una limpieza que llega después de retomar no quita la copia", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id, largo, copia, parar } = yield* conCopia(x)
      yield* parar
      yield* x.hecho(id, "continúa")
      expect(existsSync(copia)).toBe(true)
      const detenidos = DetenerPedidos.crear({
        database: yield* Database.Service,
        sessions: x.sessions,
        todos: yield* Todo.Service,
        agents: yield* Agent.Service,
      })
      const pedido = (yield* mensaje(x, id, largo)).info
      yield* detenidos.ajustarCopias([pedido])
      expect(readFileSync(copia, "utf8")).toContain("ORDEN-ALFA")
      // Aunque otra vuelta la hubiera borrado ya.
      rmSync(copia)
      yield* detenidos.ajustarCopias([pedido])
      expect(readFileSync(copia, "utf8")).toContain("ORDEN-ALFA")
    }),
  )

  it.instance("una conversación duplicada tiene su propia copia: lo que se hace en una no toca la otra", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id, largo, copia, parar } = yield* conCopia(x)
      yield* parar
      yield* retirada(copia)
      const doble = yield* x.sessions.fork({ sessionID: id })
      const otro = (yield* mensaje(x, doble.id, largo)).info.id
      yield* x.hecho(id, "Retoma lo que detuve")
      expect(existsSync(copia)).toBe(true)
      expect(suya(otro)).toBeUndefined()

      const orden = yield* x.hecho(doble.id, "Retoma lo que detuve")
      const segunda = suya(otro)!
      expect(readFileSync(segunda, "utf8")).toBe(readFileSync(copia, "utf8"))
      expect(yield* ultimo(x)).not.toContain(path.basename(copia))
      yield* x.revert.revert({ sessionID: doble.id, messageID: orden })
      yield* x.hecho(doble.id, B)
      expect(existsSync(segunda)).toBe(false)
      expect(existsSync(copia)).toBe(true)

      // Duplicar lo que está en marcha también se lleva la copia, y detener la original no deja sin ella a la nueva.
      const viva = yield* x.sessions.fork({ sessionID: id })
      const tercera = suya((yield* mensaje(x, viva.id, largo)).info.id)!
      expect(readFileSync(tercera, "utf8")).toBe(readFileSync(copia, "utf8"))
      yield* x.revert.revert({ sessionID: id, messageID: (yield* mensaje(x, id, "Retoma lo que detuve")).info.id })
      yield* x.hecho(id, B)
      expect(existsSync(copia)).toBe(false)
      expect(existsSync(tercera)).toBe(true)
    }),
  )

  test("una llamada cortada queda sin el contenido que iba a escribir, y leer el propio pedido no lo devuelve", () => {
    const llamada = (tool: string, state: object) => ({ type: "tool", callID: tool, tool, state })
    const visto = JSON.stringify(
      Detenido.vista(
        {
          info: { id: "m1", role: "assistant" },
          parts: [
            llamada("write", {
              status: "error",
              error: "cortada",
              input: { filePath: "RUTA.md", content: "ORDEN-ALFA" },
            }),
            llamada("edit", { status: "pending", input: {}, raw: "ORDEN-ALFA" }),
            llamada("bash", { status: "error", error: "cortada", input: { command: "rm COSA" } }),
            llamada("read", {
              status: "completed",
              input: { filePath: PedidoPendiente.nuevaRuta("msg_0") },
              output: "ORDEN-ALFA",
            }),
            llamada("grep", { status: "completed", input: { pattern: "x" }, output: "HALLADO" }),
            llamada("write", {
              status: "completed",
              input: { filePath: "crear_pedido_test.py" },
              output: "ESCRITO crear_pedido_msg.py",
            }),
            llamada("bash", {
              status: "completed",
              input: { command: "rg -r . ../tool-output" },
              output: `${PedidoPendiente.nuevaRuta("msg_0")}: ORDEN-ALFA`,
            }),
            Detenido.marca({ tipo: "respuesta" }),
          ],
        } as unknown as SessionV1.WithParts,
        () => "",
      ).parts,
    )
    expect(visto).not.toMatch(/ORDEN-ALFA|rm COSA|_pedido_msg_\d/)
    for (const queda of ["RUTA.md", "Pudo quedar a medias", "HALLADO", "crear_pedido_test.py", "ESCRITO"])
      expect(visto).toContain(queda)
  })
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
      const visto = JSON.stringify(Detenido.vista(m([parte, Detenido.marca({ tipo: "respuesta" })]), () => ""))
      expect(visto).toContain("GUARDADO")
      expect(visto).not.toContain("TAREA-ALFA")
    }
  })

  test("la marca de una respuesta no viaja como texto, ni con razonamiento firmado", () => {
    const respuesta = {
      info: { id: "m2", role: "assistant", providerID: "test", modelID: "m", time: { created: 1 } },
      parts: [
        { type: "reasoning", text: "pienso", metadata: { anthropic: { signature: "firma" } } },
        texto("hecho"),
        Detenido.marca({ tipo: "respuesta" }),
      ],
    } as unknown as SessionV1.WithParts
    const modeloFalso = { providerID: "test", id: "m", api: { id: "m", npm: "@ai-sdk/anthropic" }, capabilities: {} }
    return Effect.runPromise(MessageV2.toModelMessagesEffect([respuesta], modeloFalso as never)).then((enviado) => {
      expect(JSON.stringify(enviado)).toContain("hecho")
      expect(JSON.stringify(enviado)).not.toContain('"text":" "')
    })
  })

  test("la elección de «solo gratis» que hizo entonces, no la de un pedido anterior", () => {
    const anterior = m([texto("Hola."), SoloGratis.marcador()])
    const vista = (parts: unknown[]) => Detenido.vista(m(parts), () => "")
    expect(SoloGratis.activo([anterior, vista([texto(A), marca])])).toBe(false)
    expect(SoloGratis.activo([m([texto("Hola.")]), vista([texto(A), SoloGratis.marcador(), marca])])).toBe(true)
  })

  test("Detener conserva «solo gratis» en el texto visible del escritorio sin rescatar la orden ni sus metadatos", () => {
    const pedido = texto(A, { metadata: { lazunox_free_only: true, privado: "DATOS-PRIVADOS" } })
    const vista = Detenido.vista(m([pedido, marca]), () => "")
    expect(SoloGratis.activo([vista])).toBe(true)
    expect(Detenido.es(vista)).toBe(true)
    expect(JSON.stringify(vista.parts)).not.toMatch(/ORDEN-ALFA|DATOS-PRIVADOS/)
    expect(SoloGratis.activo([vista, m([texto("Otro pedido")])])).toBe(false)
  })

  test("un ayudante que hereda la conversación no recibe la orden", () => {
    const { mensajes } = AyudanteHeredado.seleccionar([m([texto("Hola.")]), m([texto(A), marca])], 100_000)
    expect(JSON.stringify(mensajes)).toContain("Hola.")
    expect(JSON.stringify(mensajes)).not.toContain("ORDEN-ALFA")
  })
})
