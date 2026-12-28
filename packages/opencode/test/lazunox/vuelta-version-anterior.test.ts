// Si la persona vuelve a la 1.9.2, el motor de entonces lee las mismas filas sin conocer la marca de «detenido». Aquí se leen del disco con sus
// reglas (comprobadas en el ejecutable .41): lo detenido no puede llegar al modelo, y la app de entonces debe seguir mostrándolo.
import { expect } from "bun:test"
import { Database } from "@opencode-ai/core/database/database"
import { MessageTable, PartTable, TodoTable } from "@opencode-ai/core/session/sql"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { asc, eq } from "drizzle-orm"
import { Effect, Fiber } from "effect"
import { SessionCompaction } from "../../src/session/compaction"
import { Detenido } from "../../src/session/detenido"
import type { SessionID } from "../../src/session/schema"
import { Todo } from "../../src/session/todo"
import { Vuelta } from "../../src/session/vuelta"
import { reply } from "../lib/llm-server"
import { it } from "./bucle-util"
import { modelo, montar } from "./paradas-util"

type Montaje = Effect.Success<ReturnType<typeof montar>>
type Mensaje = { info: Record<string, any>; parts: Record<string, any>[] }

const ORDEN = "Borra la carpeta ORDEN-ALFA al 50%."
const FOTO =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

const enDisco = Effect.fnUntraced(function* (x: Montaje, id: SessionID) {
  const mensajes = yield* x.db
    .select()
    .from(MessageTable)
    .where(eq(MessageTable.session_id, id))
    .orderBy(asc(MessageTable.time_created), asc(MessageTable.id))
    .all()
  const partes = yield* x.db
    .select()
    .from(PartTable)
    .where(eq(PartTable.session_id, id))
    .orderBy(asc(PartTable.id))
    .all()
  return mensajes.map(
    (m): Mensaje => ({
      info: { ...m.data, id: m.id },
      parts: partes.filter((p) => p.message_id === m.id).map((p) => ({ ...p.data, id: p.id })),
    }),
  )
})

/** `toModelMessages` del .41, sin lo que no depende de lo detenido. */
const turnoAnterior = (ms: Mensaje[]) =>
  ms.map((m) =>
    m.parts.flatMap((p) => {
      if (m.info.role === "user") {
        if (p.type === "text") return p.ignored || p.text === "" ? [] : [p.text]
        return p.type === "file" && p.mime !== "text/plain" ? [p.url] : []
      }
      if (p.type === "text" || p.type === "reasoning") return [p.text]
      return p.type === "tool" ? [JSON.stringify([p.state.input, p.state.output, p.state.error])] : []
    }),
  )

/** La conversación que el .41 da a quien resume, y el texto que toma de un resumen anterior. */
const resumenAnterior = (ms: Mensaje[]) =>
  ms.flatMap((m) =>
    m.parts.flatMap((p) => {
      if (p.type === "text") return p.ignored ? [] : [p.text]
      if (p.type === "file") return [`[Attached ${p.mime}: ${p.filename ?? "file"}]`]
      if (p.type === "reasoning") return [p.text]
      return p.type === "tool" ? [JSON.stringify([p.state.input, p.state.output, p.state.error])] : []
    }),
  )

/** Lo que pinta el chat de la 1.9.2. */
const pantallaAnterior = (ms: Mensaje[], role: string) =>
  ms
    .filter((m) => m.info.role === role)
    .flatMap((m) =>
      m.parts.flatMap((p) => {
        if (p.type === "text") return p.synthetic || p.ignored ? [] : [p.text]
        return p.type === "file" ? [p.filename ?? p.url] : []
      }),
    )
    .join("\n")

const anterior = Effect.fnUntraced(function* (x: Montaje, id: SessionID) {
  const ms = yield* enDisco(x, id)
  const tareas = yield* x.db.select().from(TodoTable).where(eq(TodoTable.session_id, id)).all()
  return { ms, modelo: JSON.stringify([turnoAnterior(ms), resumenAnterior(ms), tareas.map((t) => t.content)]) }
})

/** Pedido con imagen que ejecuta una orden, escribe una lista de tareas y se detiene mientras responde. */
const detenido = Effect.fnUntraced(function* (x: Montaje, id: SessionID) {
  yield* x.llm.push(
    reply().text("Empiezo ORDEN-ALFA").tool("bash", { command: "echo EFECTO-HECHO", description: "marca" }),
  )
  yield* x.llm.tool("todowrite", { todos: [{ content: "Hacer ORDEN-ALFA", status: "in_progress", priority: "high" }] })
  yield* x.llm.hang
  const n = yield* x.llm.calls
  const fibra = yield* x.prompt
    .prompt({
      sessionID: id,
      agent: "build",
      model: modelo,
      parts: [
        { type: "text", text: ORDEN },
        { type: "file", mime: "image/png", filename: "foto.png", url: FOTO },
      ],
    })
    .pipe(Effect.forkChild)
  yield* x.llm.wait(n + 3)
  yield* x.prompt.cancel(id)
  yield* Fiber.await(fibra)
})

const sinIDs = (ms: SessionV1.WithParts[]) =>
  ms.map((m) => m.parts.map(({ id: _, messageID: __, sessionID: ___, ...p }) => p))

it.instance("lo detenido no llega al modelo anterior y su app lo sigue mostrando", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const todos = yield* Todo.Service
    const { id } = yield* x.nueva()
    yield* x.hecho(id, "Usa siempre REGLA-PREVIA.")
    yield* detenido(x, id)
    yield* x.hecho(id, "Dime la hora ORDEN-BETA.")

    const { ms, modelo } = yield* anterior(x, id)
    expect(modelo).not.toContain("ORDEN-ALFA")
    expect(modelo).not.toContain(FOTO)
    for (const dato of ["REGLA-PREVIA", "EFECTO-HECHO", "ORDEN-BETA", "Nota del motor"]) expect(modelo).toContain(dato)
    // Una respuesta vacía la rechazan algunos proveedores.
    expect(turnoAnterior(ms).every((partes) => partes.some((t) => t !== ""))).toBe(true)

    const pantalla = pantallaAnterior(ms, "user")
    expect(pantalla).toContain("Borra la carpeta ORDEN-ALFA al 50%25.")
    expect(pantalla).toContain("foto.png")
    expect(pantalla).not.toContain("Nota del motor")
    const direccion = ms.flatMap((m) => m.parts).find((p) => p.type === "file")!.url
    expect(decodeURIComponent(direccion.slice(direccion.indexOf(",") + 1))).toContain(ORDEN)

    // Para este motor y su app, nada cambió.
    const usuario = (yield* x.usuarios(id))[1]!
    expect(usuario.parts.map((p) => p.type)).toEqual(["text", "file", "text"])
    expect(usuario.parts[0]).toMatchObject({ text: ORDEN })
    expect(usuario.parts[1]).toMatchObject({ filename: "foto.png", url: FOTO })
    expect(JSON.stringify(yield* x.sessions.messages({ sessionID: id }))).not.toMatch(/lazunox_(originales|vuelta)/)
    expect(yield* todos.get(id)).toMatchObject([{ content: "Hacer ORDEN-ALFA", status: "cancelled" }])
    const suelta = { sessionID: id, messageID: usuario.info.id, partID: usuario.parts[0]!.id }
    expect(yield* x.sessions.getPart(suelta)).toEqual(usuario.parts[0])
  }),
)

it.instance("retomarlo devuelve el pedido entero, también al disco", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const todos = yield* Todo.Service
    const { id } = yield* x.nueva()
    yield* detenido(x, id)
    yield* x.hecho(id, "continúa")
    const enviado = JSON.stringify((yield* x.llm.hits).at(-1)!.body)
    expect(enviado).toContain("ORDEN-ALFA")
    // El modelo de ensayo no admite imágenes: el motor lo dice con el nombre del archivo.
    expect(enviado).toContain("foto.png")
    const { ms, modelo } = yield* anterior(x, id)
    expect(modelo).toContain(ORDEN)
    expect(modelo).toContain(FOTO)
    expect(JSON.stringify(ms)).not.toMatch(/lazunox_(originales|vuelta)/)
    expect(yield* todos.get(id)).toMatchObject([{ content: "Hacer ORDEN-ALFA", status: "in_progress" }])
  }),
)

it.instance("un resumen hecho a mitad del pedido tampoco lo lleva", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const { id } = yield* x.nueva()
    yield* x.hecho(id, "Usa siempre REGLA-PREVIA.")
    yield* x.llm.push(
      reply().tool("bash", { command: "echo EFECTO-HECHO", description: "marca" }).usage({ input: 99_000, output: 50 }),
    )
    yield* x.llm.text(`Hay que seguir: ${ORDEN}`)
    yield* x.llm.hang
    const n = yield* x.llm.calls
    const fibra = yield* x.pide(id, ORDEN).pipe(Effect.forkChild)
    yield* x.llm.wait(n + 3)
    const antes = (yield* x.sessions.messages({ sessionID: id })).find(
      (m) => m.info.role === "assistant" && m.info.summary,
    )!
    yield* x.prompt.cancel(id)
    yield* Fiber.await(fibra)

    const { ms, modelo } = yield* anterior(x, id)
    expect(modelo).not.toContain("ORDEN-ALFA")
    const resumen = ms.find((m) => m.info.summary)!
    // El .41 solo acepta un resumen con texto, y la 1.9.2 solo muestra el que no es interno.
    expect(pantallaAnterior([resumen], "assistant")).toContain("REGLA-PREVIA")
    expect(pantallaAnterior([resumen], "assistant")).toContain("EFECTO-HECHO")
    const ahora = (yield* x.sessions.messages({ sessionID: id })).find((m) => m.info.id === antes.info.id)!
    expect(ahora.parts.filter((p) => !Detenido.parte({ parts: [p] }))).toEqual(antes.parts)
  }),
)

it.instance("escribir o borrar después en un mensaje detenido no lo deja a la vista ni pierde lo guardado", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const { id } = yield* x.nueva()
    yield* detenido(x, id)
    const respuesta = (yield* x.sessions.messages({ sessionID: id })).find((m) =>
      m.parts.some((p) => p.type === "tool" && p.tool === "bash"),
    )!
    const texto = respuesta.parts.find((p) => p.type === "text" && p.text.includes("ORDEN-ALFA"))!
    if (texto.type !== "text") throw new Error("sin texto")
    yield* x.sessions.updatePart({ ...texto, text: "Tarde ORDEN-ALFA" })
    expect((yield* anterior(x, id)).modelo).not.toContain("ORDEN-ALFA")
    const leida = (yield* x.sessions.messages({ sessionID: id })).find((m) => m.info.id === respuesta.info.id)!
    expect(leida.parts.find((p) => p.id === texto.id)).toMatchObject({ text: "Tarde ORDEN-ALFA" })

    // Sin la marca, vuelve a ser un mensaje normal: se guarda como era.
    const marca = Detenido.parte(leida)!
    yield* x.sessions.removePart({ sessionID: id, messageID: leida.info.id, partID: marca.id })
    const suelta = (yield* enDisco(x, id)).find((m) => m.info.id === leida.info.id)!
    expect(JSON.stringify(suelta)).toContain("Tarde ORDEN-ALFA")
    expect(JSON.stringify(suelta)).not.toMatch(/lazunox_(originales|vuelta)/)
  }),
)

it.instance("una copia conserva la protección, la haga este motor o el anterior", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const { id } = yield* x.nueva()
    yield* detenido(x, id)
    const original = sinIDs(yield* x.sessions.messages({ sessionID: id }))
    const copia = yield* x.sessions.fork({ sessionID: id })
    expect((yield* anterior(x, copia.id)).modelo).not.toContain("ORDEN-ALFA")
    expect(sinIDs(yield* x.sessions.messages({ sessionID: copia.id }))).toEqual(original)

    // El .41 copia las filas tal cual, en orden y con identificadores nuevos.
    const m = (yield* x.usuarios(id))[0]!
    const filas = (yield* enDisco(x, id)).find((f) => f.info.id === m.info.id)!.parts
    const copiadas = filas.map((p, i) => ({ ...p, id: `prt_copia_${i}` })) as unknown as SessionV1.Part[]
    const leidas = Vuelta.originales(copiadas)
    expect(leidas.map((p) => p.id as string)).toEqual(copiadas.map((p) => p.id as string))
    expect(leidas[0]).toMatchObject({ type: "text", text: ORDEN })
    expect(leidas[1]).toMatchObject({ type: "file", url: FOTO })
  }),
)

it.instance("lo que no se detuvo se guarda como siempre", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const { id } = yield* x.nueva()
    yield* x.llm.tool("bash", { command: "echo NORMAL", description: "marca" })
    yield* x.hecho(id, "Haz algo normal.")
    yield* x.llm.text("## Objective\n- nada")
    yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: modelo, auto: false })
    yield* x.prompt.loop({ sessionID: id })
    const ms = yield* x.sessions.messages({ sessionID: id })
    expect((yield* enDisco(x, id)).map((m) => m.parts)).toEqual(
      ms.map((m) => m.parts.map(({ messageID: _, sessionID: __, ...p }) => p)) as any,
    )
    for (const m of ms) expect(Vuelta.guardadas(m)).toBe(m.parts)
  }),
)
