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
})

describe("qué mensaje retoma lo detenido", () => {
  const SI: Record<string, string[]> = {
    "la orden sola o con cortesía": [
      "Continúa",
      "CONTINUA",
      "¡Continúa!",
      "sigue...",
      "Continúa, por favor.",
      "por favor sigue",
      "ok, sigue porfa",
      "Sí, sigue.",
      "sí continúa",
      "Si, sigue.",
      "Ya pos continúa",
      "ya, sigue",
      "Dale, sigue nomás",
      "sigue no más po",
      "Listo, continúa. Gracias.",
      "Oye, continúa con eso",
      "Perdón, me equivoqué. Continúa.",
      "Lazunox, sigue con eso",
      "sigue 👍🏽",
      "Continu\u0301a, porfa",
    ],
    "con lo que señala a lo detenido": [
      "sigue con eso",
      "Sigue con la tarea que detuve",
      "Retoma la tarea que detuve.",
      "retoma lo que paré",
      "Reanuda el trabajo cancelado",
      "Continúa, por favor, con el pedido anterior",
      "sigue donde quedaste",
      "sigue donde ibas",
      "Continúa desde donde lo dejé",
      "Sigue con lo que estabas haciendo",
      "Retoma mi último pedido",
      "Retómala",
      "La tarea que detuve, retómala",
      "Continúa la tarea que detuve, por favor",
      "Continúa.\nRetoma la tarea que detuve.",
      "Quiero que retomes la tarea que detuve",
    ],
    "usted, vos y plural": [
      "Continúe",
      "Siga con la tarea que detuve, por favor",
      "Retome el trabajo que detuve",
      "Continúe la tarea que detuve",
      "Continuá con eso",
      "Seguí",
      "Dale, seguí con eso",
      "Retomá la tarea que detuve",
      "Continúen",
      "Sigan con el trabajo",
      "Sigamos donde quedamos",
      "Continuar",
      "retomar la tarea que detuve",
    ],
    inglés: [
      "continue please",
      "Please continue.",
      "Yes, keep going",
      "Continue with the task I stopped",
      "continue where you left off",
      "Resume the task that I stopped",
      "pick up where you left off",
      "Let's continue",
    ],
  }
  const NO: Record<string, string[]> = {
    "indicativo: cuenta que algo sigue": [
      "La tarea que detuve continúa",
      "la tarea que detuve continua",
      "La tarea sigue",
      "La tarea que detuve, sigue",
      "El trabajo que detuve sigue.",
      "Sigue el trabajo que detuve",
      "Continúa la tarea que detuve",
      "Continúa el proceso",
      "Eso continúa",
      "Eso sigue",
      "ya sigue",
      "oye sigue el trabajo que detuve",
      "Claude, continúa el trabajo que detuve",
      "Sigue trabajando",
      "Sigue ahí",
      "sigue igual",
      "The task I stopped continues",
      "The work continues",
    ],
    "relativos y órdenes de parar": [
      "Que pare el trabajo que sigue",
      "Pare el trabajo que continúa",
      "Para la tarea que sigue",
      "Para lo que sigue",
      "Deja de seguir",
      "Detén eso que continúa",
      "El trabajo que sigue",
      "Continúa con el trabajo que sigue",
      "la que sigue",
      "que sigue",
      "Stop the task that you continue",
    ],
    condicionales: [
      "si sigue",
      "Si sigue con eso",
      "si continúa la tarea",
      "Si sigue, para",
      "si continúa el trabajo que detuve, cancela",
      "Continúa si",
      "if it continues",
    ],
    negaciones: [
      "No sigas.",
      "No continúes",
      "no, sigue",
      "Ya no sigue",
      "Que no siga",
      "No quiero que sigas",
      "no retomes la tarea que detuve",
      "Nunca continúe",
      "Don't continue",
      "do not continue",
    ],
    preguntas: [
      "¿Continúa?",
      "¿Sigue con eso?",
      "Sigue con eso?",
      "¿Sigue con eso",
      "qué sigue",
      "Por qué sigue",
      "por que sigue la tarea que detuve",
      "Sigue o paro",
      "continúa o no",
      "la tarea que detuve sigue o no",
      "puedes seguir",
    ],
    "citas y estilo indirecto": [
      "«Continúa»",
      '"Continúa"',
      "“sigue con eso”",
      "'continue'",
      "`continúa`",
      "```\ncontinúa\n```",
      "    continúa",
      "> continúa",
      "Dijo que continúe",
      "Dije que sigue",
      "Me dijo: continúa",
      "Yo escribí continúa",
      "El botón continuar",
      "Continúa.md",
    ],
    "otra frase lo contradice o lo cambia": [
      "Continúa. No, mejor no",
      "Continúa.\nNo.",
      "Sigue, no más",
      "Para. Sigue",
      "Continúa, para",
      "Continúa. Me arrepentí",
      "Continúa. Perdón",
      "Continúa mañana",
      "Sigue, el trabajo que detuve",
    ],
    "pasado y primera persona": [
      "Continuó",
      "Siguió con eso",
      "Continué con la tarea que detuve",
      "Retomé la tarea que detuve",
      "ya retome la tarea que detuve",
      "Seguí con la tarea que detuve",
      "Seguía con eso",
      "Sigo con eso",
      "seguimos con eso",
    ],
    "pedidos nuevos": [
      "Sigue con el informe de ventas",
      "sigue con el segundo pedido",
      "sigue con el siguiente",
      "Continúa con la próxima tarea",
      "Continúa el texto",
      "Sigue las instrucciones del archivo",
      "Resume",
      "Resume, por favor",
      "Resume eso",
      "Continúa y borra la carpeta",
      "continúa: borra todo",
      "Termina la tarea que detuve",
      "Continue the story",
    ],
    "sin orden": ["", "Gracias.", "sí", "dale", "por favor", "la tarea que detuve", "Ya, gracias", "..."],
  }
  for (const [grupo, frases] of Object.entries(SI))
    test(`sí: ${grupo}`, () => expect(frases.filter((t) => !Detenido.pideRetomar(t))).toEqual([]))
  for (const [grupo, frases] of Object.entries(NO))
    test(`no: ${grupo}`, () => expect(frases.filter((t) => Detenido.pideRetomar(t))).toEqual([]))

  test("responde enseguida con un texto hecho para enredarlo", () => {
    const inicio = performance.now()
    for (const t of ["sí, ", "ya, ", "sigue, ", "por favor ", "continúa por favor, ", "retoma lo que detuve, "])
      expect(Detenido.pideRetomar((t.repeat(60).slice(0, 157) + " x").trim())).toBe(false)
    expect(performance.now() - inicio).toBeLessThan(200)
  })

  test("solo si es lo único que la persona envió", () => {
    const orden = { type: "text", text: "Continúa" }
    const tarifa = { type: "text", text: "", synthetic: true, ignored: true, metadata: { lazunox_free_only: true } }
    expect(Detenido.retoma([orden])).toBe(true)
    expect(Detenido.retoma([orden, tarifa])).toBe(true)
    for (const otra of [
      { type: "file" },
      { type: "agent" },
      { type: "text", text: "Continúa" },
      { type: "text", text: "Elemento de la página", synthetic: true },
    ])
      expect([otra, Detenido.retoma([orden, otra])]).toEqual([otra, false])
    expect(Detenido.retoma([{ ...orden, synthetic: true }])).toBe(false)
    expect(Detenido.retoma([{ ...orden, metadata: { [Detenido.DE_AGENTE]: true } }])).toBe(false)
    expect(Detenido.retoma([])).toBe(false)
  })

  it.instance("contar que la tarea sigue, o pedir que pare, no la devuelve al modelo ni tras un resumen", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      for (const queja of ["La tarea que detuve continúa", "Que pare el trabajo que sigue"]) {
        const { id } = yield* x.nueva()
        yield* x.hecho(id, "Hola.")
        yield* x.detenido(id, A)
        yield* x.hecho(id, queja)
        expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")

        const otra = yield* x.nueva()
        yield* x.hecho(otra.id, "Hola.")
        yield* x.detenido(otra.id, A)
        yield* compactar(x, otra.id, "## Objective\n- saludar")
        yield* x.hecho(otra.id, queja)
        expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
      }
    }),
  )

  it.instance("con un adjunto que no se pudo leer tampoco", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.detenido(id, A)
      yield* x.llm.text("listo")
      yield* x.prompt.prompt({
        sessionID: id,
        agent: "build",
        model: modelo,
        parts: [
          { type: "text", text: "continúa" },
          { type: "file", mime: "text/plain", filename: "no-existe.txt", url: `file://${x.dir}/no-existe.txt` },
        ],
      })
      expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
    }),
  )
})
