// Lo que la persona detuvo sigue en su historial, pero no vuelve a llegar al modelo como una orden: ni con el mensaje siguiente, ni en un
// resumen, ni tras reiniciar. Bucle real, base real y proveedor HTTP falso; se mira lo que recibe el proveedor.
import { describe, expect, test } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect, Fiber } from "effect"
import { readFileSync } from "fs"
import { Detenido } from "../../src/session/detenido"
import { SessionCompaction } from "../../src/session/compaction"
import type { SessionID } from "../../src/session/schema"
import { Todo } from "../../src/session/todo"
import { reply } from "../lib/llm-server"
import { it } from "./bucle-util"
import { modelo, montar } from "./paradas-util"

type Montaje = Effect.Success<ReturnType<typeof montar>>
type Cuerpo = { messages: { role: string; content: unknown }[] }

const A = "Borra la carpeta ORDEN-ALFA del proyecto."
const B = "Dime la hora ORDEN-BETA."

const cuerpos = (x: Montaje) => x.llm.hits.pipe(Effect.map((hits) => hits.map((h) => h.body as unknown as Cuerpo)))
const ultimo = (x: Montaje) => cuerpos(x).pipe(Effect.map((c) => JSON.stringify(c.at(-1)!.messages)))
const guardado = (x: Montaje, id: SessionID, t: string) =>
  x.usuarios(id).pipe(Effect.map((ms) => ms.filter((m) => m.parts.some((p) => p.type === "text" && p.text === t))))
const compactar = (x: Montaje, id: SessionID, resumen: string) =>
  Effect.gen(function* () {
    yield* x.llm.text(resumen)
    yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: modelo, auto: false })
    yield* x.prompt.loop({ sessionID: id })
  })

describe("un pedido detenido", () => {
  it.instance("no llega con el mensaje siguiente y sigue en el historial de la persona", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.hecho(id, "Usa siempre REGLA-PREVIA.")
      yield* x.detenido(id, A)
      yield* x.hecho(id, B)
      const texto = yield* ultimo(x)
      expect(texto).not.toContain("ORDEN-ALFA")
      expect(texto).toContain("ORDEN-BETA")
      expect(texto).toContain("REGLA-PREVIA")
      expect(texto.match(/Nota del motor/g)).toHaveLength(1)
      expect(yield* guardado(x, id, A)).toHaveLength(1)
      // El texto queda a mano para quien lo necesite, y la nota dice dónde.
      const ruta = Detenido.datos((yield* guardado(x, id, A))[0]!)!.ruta!
      expect(texto).toContain(ruta)
      expect(readFileSync(ruta, "utf8")).toContain("ORDEN-ALFA")
    }),
  )

  it.instance("tampoco llega a quien resume, y el resumen conserva lo anterior", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.hecho(id, "Usa siempre REGLA-PREVIA.")
      yield* x.detenido(id, A)
      yield* compactar(x, id, "## Objective\n- Usar REGLA-PREVIA")
      const resumen = yield* ultimo(x)
      expect(resumen).not.toContain("ORDEN-ALFA")
      expect(resumen).toContain("REGLA-PREVIA")
      yield* x.hecho(id, B)
      const texto = yield* ultimo(x)
      expect(texto).not.toContain("ORDEN-ALFA")
      expect(texto).toContain("REGLA-PREVIA")
    }),
  )

  it.instance("conserva lo que alcanzó a ejecutar", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.llm.tool("bash", { command: "echo EFECTO-HECHO", description: "marca" })
      yield* x.llm.hang
      const fibra = yield* x.pide(id, A).pipe(Effect.forkChild)
      yield* x.llm.wait(2)
      yield* x.prompt.cancel(id)
      yield* Fiber.await(fibra)
      yield* x.hecho(id, B)
      const texto = yield* ultimo(x)
      expect(texto).toContain("EFECTO-HECHO")
      expect(texto).not.toContain("ORDEN-ALFA")
    }),
  )

  it.instance("si se resumió a mitad, el resumen no lo trae de vuelta y sí lo anterior y lo ejecutado", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.hecho(id, "Usa siempre REGLA-PREVIA.")
      yield* x.llm.push(
        reply()
          .tool("bash", { command: "echo EFECTO-HECHO", description: "marca" })
          .usage({ input: 99_000, output: 50 }),
      )
      // El modelo que resume lo cuenta donde quiere y sin seguir la plantilla.
      yield* x.llm.text(`Hay que seguir: ${A}\n\n**Por hacer**\n${A}`)
      yield* x.llm.hang
      const n = yield* x.llm.calls
      const fibra = yield* x.pide(id, A).pipe(Effect.forkChild)
      yield* x.llm.wait(n + 3)
      yield* x.prompt.cancel(id)
      yield* Fiber.await(fibra)
      yield* x.hecho(id, B)
      const texto = yield* ultimo(x)
      expect(texto).not.toContain("ORDEN-ALFA")
      expect(texto).toContain("REGLA-PREVIA")
      expect(texto).toContain("EFECTO-HECHO")
      expect(texto).toContain("ORDEN-BETA")
      // Un segundo resumen parte de lo ya limpio.
      yield* compactar(x, id, "## Objective\n- nada")
      expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
    }),
  )

  it.instance("sus tareas a medias se cancelan; las de un pedido ya contestado no", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const todos = yield* Todo.Service
      const { id } = yield* x.nueva()
      const lista = [
        { content: "hecha", status: "completed", priority: "high" },
        { content: "a medias", status: "in_progress", priority: "high" },
        { content: "por hacer", status: "pending", priority: "high" },
      ]
      yield* todos.update({ sessionID: id, todos: lista })
      yield* x.detenido(id, "Otra cosa.")
      expect((yield* todos.get(id)).map((t) => t.status)).toEqual(["completed", "in_progress", "pending"])

      yield* x.llm.tool("todowrite", { todos: lista })
      yield* x.llm.hang
      const n = yield* x.llm.calls
      const fibra = yield* x.pide(id, A).pipe(Effect.forkChild)
      yield* x.llm.wait(n + 2)
      yield* x.prompt.cancel(id)
      yield* Fiber.await(fibra)
      expect((yield* todos.get(id)).map((t) => t.status)).toEqual(["completed", "cancelled", "cancelled"])
      yield* x.hecho(id, "continúa")
      expect((yield* todos.get(id)).map((t) => t.status)).toEqual(["completed", "in_progress", "pending"])
    }),
  )

  it.instance("vuelve a valer si la persona pide continuar, también tras un resumen; dar las gracias no basta", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const uno = yield* x.nueva()
      yield* x.detenido(uno.id, A)
      yield* x.hecho(uno.id, "Continúa, por favor.")
      expect((yield* ultimo(x)).match(/ORDEN-ALFA/g)).toHaveLength(1)

      const dos = yield* x.nueva()
      yield* x.hecho(dos.id, "Hola.")
      yield* x.detenido(dos.id, A)
      yield* compactar(x, dos.id, "## Objective\n- saludar")
      yield* x.hecho(dos.id, "sigue donde quedaste")
      expect((yield* ultimo(x)).match(/ORDEN-ALFA/g)).toHaveLength(1)

      const tres = yield* x.nueva()
      yield* x.detenido(tres.id, A)
      yield* x.hecho(tres.id, "Gracias.")
      expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
    }),
  )

  it.instance("continuar solo recupera lo último que se detuvo, y volver a detener lo anula otra vez", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.detenido(id, "Primero ORDEN-VIEJA.")
      yield* x.detenido(id, A)
      yield* x.detenido(id, "continúa")
      const seguido = yield* ultimo(x)
      expect(seguido).toContain("ORDEN-ALFA")
      expect(seguido).not.toContain("ORDEN-VIEJA")
      yield* x.hecho(id, B)
      expect(yield* ultimo(x)).not.toMatch(/ORDEN-ALFA|ORDEN-VIEJA/)
    }),
  )

  it.instance("repetir el mismo texto es un pedido nuevo", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.detenido(id, A)
      yield* x.hecho(id, A)
      expect((yield* ultimo(x)).match(/ORDEN-ALFA/g)).toHaveLength(1)
    }),
  )

  it.instance("lo pasa a una bifurcación", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.detenido(id, A)
      const copia = yield* x.sessions.fork({ sessionID: id })
      yield* x.hecho(copia.id, B)
      expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
    }),
  )

  it.instance("un error del proveedor no es una parada: el pedido sigue a la vista", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.llm.error(400, { error: { message: "simulado" } })
      yield* x.pide(id, A)
      yield* x.hecho(id, B)
      expect(yield* ultimo(x)).toContain("ORDEN-ALFA")
    }),
  )

  it.instance("cortar un ayudante de forma automática tampoco lo es", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const a = yield* x.enMarcha(id, A)
      yield* x.prompt.cancel(id, "automatico")
      yield* Fiber.await(a.fibra)
      expect(Detenido.datos((yield* guardado(x, id, A))[0]!)).toBeUndefined()
    }),
  )
})

describe("lo que lee el modelo", () => {
  const texto = (text: string) => ({ type: "text" as const, text })
  const mensaje = (role: "user" | "assistant", parts: unknown[]) =>
    ({ info: { id: "m1", role }, parts }) as unknown as SessionV1.WithParts
  const ver = (m: SessionV1.WithParts) =>
    Detenido.vista(m, ({ citas }) => citas.join("|")).parts.filter((p) => !("ignored" in p && p.ignored))

  test("ni el texto ni los adjuntos de un pedido detenido; retomado, todo vuelve", () => {
    const partes = [texto(A), { type: "file", mime: "image/png", filename: "a.png", url: "data:," }]
    const m = mensaje("user", [...partes, Detenido.marca({ tipo: "pedido" })])
    expect(JSON.stringify(ver(m))).not.toMatch(/ORDEN-ALFA|image\/png/)
    const vuelto = mensaje("user", [...partes, Detenido.marca({ tipo: "pedido", retomado: "m2" })])
    expect(Detenido.vista(vuelto, () => "")).toBe(vuelto)
  })

  test("del resumen de ese turno no queda nada escrito por el modelo, y de las citas solo las ajenas", () => {
    for (const titulo of ["## Next Move", "## Próximos pasos", "**Por hacer**", ""]) {
      const m = mensaje("assistant", [
        texto(`${titulo}\n${A}`),
        {
          ...texto("citas"),
          synthetic: true,
          metadata: { [Detenido.CITAS]: ["REGLA", A], [Detenido.ORIGEN_CITAS]: ["m0", "m9"] },
        },
        Detenido.marca({ tipo: "resumen", pedidos: ["m9"], texto: "HECHO" }),
      ])
      const visto = JSON.stringify(ver(m).map((p) => (p.type === "text" ? p.text : p)))
      expect(visto).not.toContain("ORDEN-ALFA")
      expect(visto).toContain("REGLA")
      expect(visto).toContain("HECHO")
    }
  })

  test("solo una orden clara de seguir lo recupera", () => {
    for (const si of [
      "Continúa",
      "sigue con eso",
      "Retoma la tarea que detuve.",
      "ok, sigue porfa",
      "Ya pos continúa",
      "continue please",
    ])
      expect([si, Detenido.pideRetomar(si)]).toEqual([si, true])
    for (const no of [
      "¿Continúa?",
      "¿Sigue con eso?",
      "Resume",
      "No sigas.",
      "Gracias.",
      "Sigue con el informe de ventas",
      "sigue con el segundo pedido",
      "",
    ])
      expect([no, Detenido.pideRetomar(no)]).toEqual([no, false])
  })
})
