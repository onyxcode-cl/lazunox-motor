// Lo que la persona detuvo sigue en su historial, pero no vuelve a llegar al modelo como una orden: ni con el mensaje siguiente, ni en un
// resumen, ni tras reiniciar. Bucle real, base real y proveedor HTTP falso; se mira lo que recibe el proveedor.
import { describe, expect, test } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect, Fiber } from "effect"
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
      // Un modelo que puede leer archivos no debe encontrar dónde.
      expect(texto).not.toMatch(/tool-output|_pedido_/)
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
    "volver y ponerse": [
      "Vuelve a ponerte con lo que detuve",
      "vuelve a la tarea que detuve",
      "Vuelve a la tarea que detuve y termínala",
      "Volvamos a lo que estábamos haciendo",
      "Vuelve con eso",
      "Vuelve al trabajo que paré, por favor",
      "Vuelve a donde te quedaste",
      "Volvé a ponerte con la tarea que detuve",
      "Vuelva a ponerse con lo que detuve",
      "Vuelva a lo que estaba haciendo",
      "Vuelvan a ponerse con la tarea detenida",
      "Volvamos a ponernos con lo que detuve",
      "Regresa a la tarea que cancelé",
      "Volvamos a hacer lo que detuve",
      "Vuelve a ejecutar lo que detuve, por favor",
      "Ponte de nuevo con la tarea",
      "Ponte otra vez con lo que detuve",
      "Póngase de nuevo con lo que interrumpí",
      "Ponte a trabajar en lo que detuve",
    ],
    "la rectificación va delante de una orden completa": [
      "No pares, por favor continúa",
      "No te detengas. Sigue con el encargo pendiente",
      "No quise interrumpirte, prosigue con el trabajo pausado",
      "No, no era mi intención pararlo. Retómalo.",
      "Me equivoqué al cancelarlo; sigue con el encargo que cancelé",
      "Disculpa, me equivoqué: prosigue con lo que frené",
      "Me equivoqué: por favor, vuelve a donde te quedaste",
      "No lo dejes a medias, sigue",
      "Don't stop, keep working",
      "I didn’t mean to stop you. Pick up the assignment I paused.",
    ],
    "dictado y abreviaciones en una misma orden": [
      "Dale, sigueee con el pedido q pausé",
      "Continúaaa, porfa",
      "ok\ncontinúa\ncon lo q cancelé",
      "Retoma la cuestión que detuve",
      "Continúa con la operación que interrumpí",
    ],
    "cortesías y pausas del dictado": [
      "Ya, pues continúa entonces, pues.",
      "Ya po, entonces sigamos con lo que falta",
      "Bueno, pues continúa porfa",
      "Sigue trabajando entonces, por favor",
      "Dale, sigue con eso mismo",
      "Perdón por la interrupción. Retoma el encargo.",
      "Continúa desde el punto donde te quedaste",
      "Por favor sigue con lo que quedó pendiente",
    ],
    "permisos para retomar lo detenido": [
      "Te autorizo a continuar con lo que detuve",
      "Tienen permiso para seguir con la tarea que cancelé",
      "Ya pueden retomar la orden pausada",
      "Vuelve a trabajar en el encargo que interrumpí, por favor",
      "Quiero que vuelvas a trabajar en lo que pausé",
      "Tienes permiso para reanudar la tarea suspendida",
      "Te doy permiso para que sigas con el pedido que detuve",
      "Te autorizo a reanudar",
      "Ya puedes retomar",
      "Ahora puedes retomar lo que paré",
      "Pon en marcha la tarea que pausé",
      "Pick up the work I cancelled",
      "Now you may resume the job I paused",
      "Please get back to working on the assignment I interrupted",
      "Resume working on the request I stopped",
      "Por favor, continue de onde paramos",
      "Retome a tarefa que eu interrompi",
      "Pode continuar com a tarefa que pausei",
      "Prossiga com o pedido que interrompi",
      "Continue com o pedido cancelado",
      "Retome o pedido",
    ],
    "deseo y permiso": [
      "Quiero retomar la tarea que detuve",
      "quiero retomarla",
      "Necesito continuar con lo que detuve",
      "Quiero volver a la tarea que detuve",
      "Me gustaría seguir con lo que estabas haciendo",
      "Quiero que vuelvas a ponerte con lo que detuve",
      "Quiero que hagas lo que detuve",
      "Le pido que continúe con la tarea que detuve",
      "Ya puedes continuar con lo que detuve",
      "ya puedes seguir",
      "Puedes seguir con la tarea que detuve",
      "Podés retomar lo que paré",
    ],
    "hacer o terminar lo detenido": [
      "Termina lo que detuve",
      "Acaba lo que quedó a medias",
      "Terminá lo que detuve",
      "Terminen lo que detuve",
      "Haz lo que te detuve",
      "Haz lo que te había pedido antes de detenerte",
      "Haga la tarea que detuve",
      "Hagan el trabajo cancelado",
      "Reactiva la tarea que detuve",
      "Lo que detuve, hazlo",
      "Continúa, la detuve sin querer",
    ],
    "las mismas formas en inglés": [
      "Go back to what you were doing",
      "Get back to the task I stopped",
      "Let's get back to what we were doing",
      "Get back to it",
      "I want to resume the task I stopped",
      "I'd like you to go back to the task I stopped",
      "You can continue now",
      "You can go on with what I stopped",
      "Finish what I stopped",
      "Do the task I cancelled",
      "Proceed with the task I stopped",
      "I stopped it by mistake, continue",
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
      "¿Ya puedes continuar con la tarea anterior?",
      "No, ya puedes seguir con la tarea anterior",
      "Me dijo que ya puedes continuar con el pedido anterior",
      "Ya puedes seguir con la tarea de otra persona",
      "Ya puedes volver a la versión anterior",
      "Ya puedes continuar con la tarea anterior si te aviso",
      "Ya puedes continuar con el trabajo pendiente",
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
    "volver a otra cosa": [
      "Vuelve a empezar",
      "Vuelve a hacerlo todo",
      "Vuelve a hacerlo",
      "Vuelve a intentarlo",
      "Vuelve atrás",
      "Vuelve",
      "Vuelve a la versión anterior",
      "Vuelve a la tarea anterior",
      "Vuelve a lo anterior",
      "Vuelve a lo de antes",
      "Vuelve a eso",
      "Vuelve a lo que dejé",
      "Volvamos a lo que teníamos",
      "Volvamos a donde estábamos",
      "Vuelve a ponerlo",
      "Vuelve a poner lo que quité",
      "Vuelve a ponerte con el informe",
      "Ponte con el informe",
      "Ponte con la tarea nueva",
      "Go back",
      "Go back to the previous version",
      "Go back to the previous task",
      "Go back to that",
      "Get back to work",
      "Start over",
    ],
    "quien vuelve es otro, o es una queja": [
      "La tarea vuelve a ponerse con lo que detuve",
      "El proceso vuelve a ponerse con lo que detuve",
      "La tarea que detuve vuelve a empezar",
      "La tarea que detuve vuelve",
      "Vuelve a ponerse con lo que detuve",
      "Vuelve a ejecutar lo que detuve",
      "Vuelve a hacer lo que detuve",
      "Otra vez vuelve a la tarea que detuve",
      "Ya vuelve a la tarea que detuve",
      "Sigue otra vez con lo que detuve",
      "Sigue nomás con lo que detuve",
      "Vuelve a lo que detuve y no quiero",
      "Hace lo que detuve",
      "Ejecuta lo que detuve",
      "Puede seguir con la tarea que detuve",
      "It goes back to what I stopped",
      "The agent can continue the task I stopped",
    ],
    "volver, ponerse, querer y poder: negación, pregunta, condición, pasado y cita": [
      "No vuelvas a la tarea que detuve",
      "No vuelvas a ponerte con lo que detuve",
      "No te pongas con lo que detuve",
      "No quiero retomar la tarea que detuve",
      "No puedes seguir con lo que detuve",
      "Ya no puedes seguir con lo que detuve",
      "No termines lo que detuve",
      "No hagas lo que detuve",
      "Nunca vuelvas a hacer lo que detuve",
      "You can not continue",
      "You can't continue the task I stopped",
      "Do not go back to what I stopped",
      "¿Vuelves a ponerte con lo que detuve?",
      "¿Puedes seguir con lo que detuve?",
      "Can you resume the task I stopped",
      "Por qué vuelve a la tarea que detuve",
      "Cuándo puedes seguir con lo que detuve",
      "Puedo retomar la tarea que detuve",
      "Si vuelves a la tarea que detuve",
      "si puedes seguir con lo que detuve",
      "Si vuelve a ponerse con lo que detuve, avísame",
      "If you go back to what I stopped",
      "Volvió a la tarea que detuve",
      "Volví a la tarea que detuve",
      "Volviste a ponerte con lo que detuve",
      "Quería retomar la tarea que detuve",
      "Terminé lo que detuve",
      "Hice lo que detuve",
      "Me puse de nuevo con lo que detuve",
      "I went back to what I stopped",
      "I finished what I stopped",
      "«Vuelve a la tarea que detuve»",
      "`vuelve a ponerte con lo que detuve`",
      "Dijo que vuelvas a la tarea que detuve",
      "Ana quiere que vuelvas a la tarea que detuve",
      "Vuelve a la tarea que detuve. No, espera",
    ],
    "deseo, permiso o cierre que no señalan a lo detenido": [
      "Quiero seguir",
      "quiero seguir con eso",
      "Quiero volver a empezar",
      "Quiero saber qué detuve",
      "Quiero retomar el informe",
      "Quiero ponerme con lo que detuve",
      "Me gustaría continuar",
      "puedes seguir con eso",
      "puedes seguir con el informe",
      "Termina",
      "Termina eso",
      "Termina con lo que detuve",
      "Acaba con la tarea que detuve",
      "Termina lo que estabas haciendo",
      "La tarea que detuve, termínala",
      "Hazlo",
      "Haz lo que te pedí",
      "Haz un resumen de lo que detuve",
      "Borra lo que detuve",
      "Finish",
      "Do it",
      "I want to continue",
      "Finish the task",
    ],
    "frases cercanas sin autorización para reanudar": [
      "Entonces sigue trabajando",
      "Pues sigue el problema",
      "Ya, pues continúa entonces, pues. No, espera",
      "Ya po, si continúa avísame",
      "Te autorizo a continuar con un pedido nuevo",
      "Tiene permiso para seguir con la tarea del equipo",
      "Tienes permiso para reanudar la tarea solo si te aviso",
      "Ya pueden continuar con el otro trabajo",
      "Pon en marcha el servidor",
      "Pick up the phone",
      "He says you may resume the job I paused",
      "Now you may resume the job I paused if I confirm",
      "Não continue de onde paramos",
      "Pode continuar com outra tarefa",
      "Continue com o esto",
      "Se continuar com a tarefa que pausei, pare",
    ],
    "corregir un relato o una negación no basta": [
      "No quería cancelarla",
      "No pares",
      "No te detengas, no retomes el encargo",
      "No era mi intención detenerte, continúa con otra tarea",
      "No, continúa si te confirmo",
      "No te detengas y sigue si te aviso",
      "No quería interrumpirte, ¿continúas?",
      "Me equivoqué al detenerte; «reanuda»",
      "Perdón, me equivoqué: no lo reanudes",
      "Me equivoqué: si continúa, detén el proceso",
      "Me equivoqué: «prosigue con lo que frené»",
      "No te detengas, continúa. Todavía no",
      "No quería pararte, sigue pero sin reanudar el encargo",
      "No quise detenerte, continúa\n    retoma",
      "No quería pararte, si sigue el fallo detente",
      "Don't stop, continue only if approved",
      "I didn't mean to stop you, don't continue",
      "No sigaaas con eso",
      "Sigueee\nno más",
      "Sigueee con la operación de compra",
      "Sigueee con el encargo q te dio Pedro",
      "Ella dijo: no te detengas, continúa",
      "Dijo q continúa",
      "continue;",
    ],
    "sin orden": ["", "Gracias.", "sí", "dale", "por favor", "la tarea que detuve", "Ya, gracias", "..."],
  }
  for (const [grupo, frases] of Object.entries(SI))
    test(`sí: ${grupo}`, () => expect(frases.filter((t) => !Detenido.pideRetomar(t))).toEqual([]))
  for (const [grupo, frases] of Object.entries(NO))
    test(`no: ${grupo}`, () => expect(frases.filter((t) => Detenido.pideRetomar(t))).toEqual([]))

  test("responde enseguida con un texto hecho para enredarlo", () => {
    const inicio = performance.now()
    for (const t of [
      "sí, ",
      "ya, ",
      "sigue, ",
      "por favor ",
      "continúa por favor, ",
      "retoma lo que detuve, ",
      "vuelve a la tarea que detuve, ",
      "quiero retomar el trabajo que ",
      "puedes seguir con lo que te había pedido antes de ",
    ])
      expect(Detenido.pideRetomar((t.repeat(60).slice(0, 157) + " x").trim())).toBe(false)
    expect(performance.now() - inicio).toBeLessThan(200)
  })

  test("solo quien nombra lo detenido lo trae de vuelta después de hablar de otra cosa", () => {
    for (const si of [
      "Vuelve a ponerte con lo que detuve",
      "No quería cancelarla, continúa con la tarea q cancelé",
      "No pares, continúa con la operación que detuve",
      "Vuelve a la tarea cancelada",
      "Haz lo que te había pedido antes de pararte",
      "Reactiva el trabajo que interrumpí",
      "Quiero retomarla",
      "Ya puedes seguir con lo que pausé",
      "Go back to the task I paused",
      "Finish what I cancelled",
      "Go back to the job I interrupted",
      "Sigue con la tarea que se paró",
      "Tienes permiso para seguir con lo que interrumpí",
      "Pode continuar com a tarefa que pausei",
    ])
      expect([si, Detenido.pideRetomar(si), Detenido.senalaLoDetenido(si)]).toEqual([si, true, true])
    for (const no of [
      "Volvamos a lo que estábamos haciendo",
      "No te detengas, sigue",
      "No era mi intención detenerte, continúa con eso",
      "I didn’t mean to stop you. Continue.",
      "Vuelve con eso",
      "Vuelve a donde te quedaste",
      "Ponte de nuevo con la tarea",
      "Ya puedes seguir",
      "Ya puedes continuar con la tarea anterior.",
      "Ahora sí podés seguir con el pedido previo",
      "Ya podéis proseguir con el trabajo de antes",
      "Quiero seguir con lo que estabas haciendo",
      "Go back to what you were doing",
      "You can continue now",
      "Ya, pues continúa entonces, pues.",
      "Sigue con lo que falta, porfa",
      "Resume that",
      "Resume 👍 that",
      "Resume 🙏it",
      "Tienes permiso para continuar",
      "Continue de onde paramos",
    ])
      expect([no, Detenido.pideRetomar(no), Detenido.senalaLoDetenido(no)]).toEqual([no, true, false])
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

  it.instance(
    "«volvamos a lo que estábamos haciendo» sigue con lo último que se habló; «vuelve a lo que detuve», con lo detenido",
    () =>
      Effect.gen(function* () {
        const x = yield* montar()
        const cerca = yield* x.nueva()
        yield* x.detenido(cerca.id, A)
        yield* x.hecho(cerca.id, "Volvamos a lo que estábamos haciendo")
        expect(yield* ultimo(x)).toContain("ORDEN-ALFA")

        const { id } = yield* x.nueva()
        yield* x.detenido(id, A)
        yield* x.hecho(id, B)
        yield* x.hecho(id, "Volvamos a lo que estábamos haciendo")
        expect(yield* ultimo(x)).not.toContain("ORDEN-ALFA")
        yield* x.hecho(id, "Vuelve a ponerte con lo que detuve")
        expect(yield* ultimo(x)).toContain("ORDEN-ALFA")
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
