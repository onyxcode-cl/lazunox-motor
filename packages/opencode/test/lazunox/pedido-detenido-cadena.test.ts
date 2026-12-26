// Detener, retomar y volver a detener con resúmenes en medio: ni vuelve la orden ni se pierde lo demás.
import { expect } from "bun:test"
import { Effect, Fiber } from "effect"
import type { MessageID, SessionID } from "../../src/session/schema"
import { SessionCompaction } from "../../src/session/compaction"
import { Detenido } from "../../src/session/detenido"
import { reply } from "../lib/llm-server"
import { pollWithTimeout } from "../lib/effect"
import { it } from "./bucle-util"
import { modelo, montar } from "./paradas-util"

type Montaje = Effect.Success<ReturnType<typeof montar>>
const A = "Borra la carpeta ORDEN-ALFA del proyecto."
const B = "Dime la hora ORDEN-BETA."
const RETOMA = "Retoma la tarea que detuve."
const llena = (command: string) =>
  reply().tool("bash", { command, description: "t" }).usage({ input: 99_000, output: 50 })
const ultimo = (x: Montaje) => x.llm.hits.pipe(Effect.map((h) => JSON.stringify(h.at(-1)?.body)))

const compactar = Effect.fnUntraced(function* (x: Montaje, id: SessionID, resumen: string, tail?: MessageID) {
  yield* x.llm.text(resumen)
  yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: modelo, auto: false, tail })
  yield* x.prompt.loop({ sessionID: id })
})
/** El pedido hace algo, se resume a mitad contándolo, y se detiene mientras el modelo piensa. */
const aMitad = Effect.fnUntraced(function* (x: Montaje, id: SessionID, pedido: string, antes = [llena("echo EFECTO")]) {
  yield* x.llm.push(...antes)
  yield* x.llm.text("## Objective\n- ORDEN-ALFA, ORDEN-HIJA")
  yield* x.llm.hang
  const n = yield* x.llm.calls
  const fibra = yield* x.pide(id, pedido).pipe(Effect.forkChild)
  yield* x.llm.wait(n + antes.length + 2)
  yield* x.prompt.cancel(id)
  yield* Fiber.await(fibra)
  yield* x.llm.reset
})

it.instance("lo que «compactar hasta aquí» dejó entero sigue a la vista al detener otro pedido", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const { id } = yield* x.nueva()
    yield* x.hecho(id, "Hola.")
    yield* x.hecho(id, "El puerto es DATO-UNO.")
    const tail = (yield* x.usuarios(id)).at(-1)!.info.id as MessageID
    yield* compactar(x, id, "## Objective\n- nada", tail)
    yield* x.hecho(id, "La clave es DATO-DOS.")
    yield* aMitad(x, id, A)
    yield* x.hecho(id, "Otra cosa.")
    const texto = yield* ultimo(x)
    expect(texto).not.toContain("ORDEN-ALFA")
    expect(texto).toContain("DATO-UNO")
    expect(texto).toContain("DATO-DOS")
  }),
)

it.instance("«compactar hasta aquí» desde el propio pedido detenido no lo devuelve al detener lo retomado", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const { id } = yield* x.nueva()
    yield* x.hecho(id, "Hola.")
    yield* x.detenido(id, A)
    const tail = (yield* x.usuarios(id)).at(-1)!.info.id as MessageID
    yield* x.hecho(id, B)
    yield* compactar(x, id, "## Objective\n- nada", tail)
    yield* aMitad(x, id, RETOMA)
    yield* x.hecho(id, "Otra cosa.")
    expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
    yield* x.hecho(id, RETOMA)
    expect(yield* ultimo(x)).toMatch(/retoma con este mensaje.*ORDEN-ALFA/)
  }),
)

it.instance("si se retoma mientras se resume y se vuelve a detener, tampoco quedan sus tareas", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const { id } = yield* x.nueva()
    yield* x.hecho(id, "Hola.")
    yield* x.llm.tool("todowrite", { todos: [{ content: "Borrar TAREA-ALFA", status: "pending", priority: "high" }] })
    yield* x.llm.hang
    const primera = yield* x.llm.calls
    const pedido = yield* x.pide(id, A).pipe(Effect.forkChild)
    yield* x.llm.wait(primera + 2)
    yield* x.prompt.cancel(id)
    yield* Fiber.await(pedido)
    yield* x.llm.reset

    const { promise, resolve } = Promise.withResolvers<void>()
    yield* x.llm.push(reply().wait(promise).text("## Objective\n- nada").stop())
    yield* x.llm.hang
    const segunda = yield* x.llm.calls
    yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: modelo, auto: false })
    const resumen = yield* x.prompt.loop({ sessionID: id }).pipe(Effect.forkChild)
    yield* x.llm.wait(segunda + 1)
    const antes = (yield* x.usuarios(id)).length
    const retoma = yield* x.pide(id, RETOMA).pipe(Effect.forkChild)
    yield* pollWithTimeout(
      x.usuarios(id).pipe(Effect.map((ms) => (ms.length > antes ? true : undefined))),
      "no se guardó el mensaje",
      "10 seconds",
    )
    yield* Effect.sleep("300 millis")
    resolve()
    yield* x.llm.wait(segunda + 2)
    yield* x.prompt.cancel(id)
    yield* Fiber.await(resumen)
    yield* Fiber.await(retoma)
    yield* x.llm.reset
    yield* x.hecho(id, B)
    expect(yield* ultimo(x)).not.toMatch(/ORDEN-ALFA|TAREA-ALFA/)
  }),
)

it.instance("vale aunque el reloj retroceda entre las dos paradas", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const { id } = yield* x.nueva()
    yield* x.detenido(id, A)
    yield* x.hecho(id, B)
    for (const m of yield* x.sessions.messages({ sessionID: id })) {
      const parte = Detenido.parte(m)
      const datos = Detenido.datos(m)
      if (!parte || !datos) continue
      const metadata = { [Detenido.MARCA]: { ...datos, hora: (datos.hora ?? 0) + 60_000 } }
      yield* x.sessions.updatePart({ ...parte, metadata })
    }
    yield* x.detenido(id, RETOMA)
    yield* x.hecho(id, "Otra cosa.")
    expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
  }),
)

it.instance("un ayudante con su propio resumen a mitad tampoco conserva el encargo tras varias vueltas", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const { id } = yield* x.nueva()
    yield* x.hecho(id, "Hola.")
    const encarga = (prompt: string, task_id?: string) =>
      reply().tool("task", {
        description: "Limpiar",
        prompt,
        subagent_type: "general",
        ...(task_id ? { task_id } : {}),
      })
    yield* aMitad(x, id, A, [encarga("Encargo ORDEN-HIJA"), llena("echo EN-HIJA")])
    const hija = (yield* x.sessions.children(id))[0]!.id
    for (const _ of [1, 2]) {
      yield* x.hecho(id, B)
      expect(yield* ultimo(x)).not.toMatch(/ORDEN-ALFA|ORDEN-HIJA/)
      yield* aMitad(x, id, RETOMA, [encarga("sigue", hija), llena("echo EN-HIJA")])
    }
    yield* x.hecho(id, "Otra cosa.")
    expect(yield* ultimo(x)).not.toMatch(/ORDEN-ALFA|ORDEN-HIJA/)
    yield* x.hecho(hija, "Otra cosa.")
    expect(yield* ultimo(x)).not.toContain("ORDEN-HIJA")
  }),
)
