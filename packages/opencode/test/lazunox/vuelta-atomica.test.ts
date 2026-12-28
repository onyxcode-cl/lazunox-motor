// Detener puede llegar justo cuando se escribe o se borra una parte del mismo mensaje, y copiar o importar puede cortarse a la mitad. En
// ningún caso debe quedar en disco lo detenido sin proteger: un motor anterior (1.9.2) lo mandaría al modelo.
import { expect } from "bun:test"
import { PartTable } from "@opencode-ai/core/session/sql"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { asc, eq } from "drizzle-orm"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Detenido } from "../../src/session/detenido"
import { MessageID, PartID, type SessionID } from "../../src/session/schema"
import { Vuelta } from "../../src/session/vuelta"
import { reply } from "../lib/llm-server"
import { it } from "./bucle-util"
import { modelo, montar } from "./paradas-util"

type Montaje = Effect.Success<ReturnType<typeof montar>>
type Parte = SessionV1.Part

const ORDEN = "Borra la carpeta ORDEN-ALFA."
const FOTO =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

const filas = (x: Montaje, messageID: MessageID) =>
  x.db
    .select()
    .from(PartTable)
    .where(eq(PartTable.message_id, messageID))
    .orderBy(asc(PartTable.id))
    .all()
    .pipe(Effect.map((rows) => rows.map((r) => ({ ...r.data, id: r.id, messageID, sessionID: r.session_id }) as Parte)))

/** Lo que el .41 manda de un mensaje, en un turno (`toModelMessages`) y a quien resume. */
const anterior = (partes: Parte[], role: string) =>
  partes.flatMap((p) => {
    if (p.type === "text") return p.text && !(p.ignored && role === "user") ? [p.text] : []
    if (p.type === "reasoning") return [p.text]
    if (p.type === "tool") return [JSON.stringify(p.state)]
    return p.type === "file" && role === "user" && p.mime !== "text/plain" ? [p.url] : []
  })

/** Barrera entre la decisión de escribir una parte y su escritura. Solo para la primera vez. */
const barrera = Effect.fnUntraced(function* (tipo: string, partID: string) {
  const eventos = (yield* EventV2Bridge.Service) as { publish: (...a: any[]) => Effect.Effect<any> }
  const publicar = eventos.publish
  const llegó = yield* Deferred.make<void>()
  const sigue = yield* Deferred.make<void>()
  let usada = false
  eventos.publish = (def, data, opciones) => {
    if (usada || def.type !== tipo || (data.partID ?? data.part?.id) !== partID) return publicar(def, data, opciones)
    usada = true
    return Deferred.succeed(llegó, undefined).pipe(
      Effect.andThen(Deferred.await(sigue)),
      Effect.andThen(Effect.suspend(() => publicar(def, data, opciones))),
    )
  }
  yield* Effect.addFinalizer(() => Effect.sync(() => void (eventos.publish = publicar)))
  return { llegó: Deferred.await(llegó), sigue: Deferred.succeed(sigue, undefined) }
})

/** Pedido con imagen en marcha: ya ejecutó una orden y está escribiendo. */
const enMarcha = Effect.fnUntraced(function* (x: Montaje, id: SessionID) {
  yield* x.llm.push(
    reply().text("Empiezo ORDEN-ALFA").tool("bash", { command: "echo EFECTO-HECHO", description: "marca" }),
  )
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
  yield* x.llm.wait(n + 2)
  const ms = yield* x.sessions.messages({ sessionID: id })
  return { fibra, usuario: ms[0]!, respuesta: ms.find((m) => m.parts.some((p) => p.type === "tool"))! }
})

const leido = (x: Montaje, id: SessionID, messageID: string) =>
  x.sessions.messages({ sessionID: id }).pipe(Effect.map((ms) => ms.find((m) => m.info.id === messageID)!.parts))

for (const de of ["usuario", "respuesta"] as const)
  it.instance(`escribir en un mensaje mientras se detiene no lo deja sin proteger: ${de}`, () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const marcha = yield* enMarcha(x, id)
      const m = marcha[de]
      const parte = m.parts.find((p) => p.type === "text")!
      const nueva = { ...parte, text: "Tarde ORDEN-ALFA" } as Parte
      const b = yield* barrera("message.part.updated", parte.id)
      const avisos: unknown[] = []
      const quitar = yield* (yield* EventV2Bridge.Service).listen((e) =>
        Effect.sync(() => void (JSON.stringify(e.data).includes("Tarde ORDEN-ALFA") && avisos.push(e.type))),
      )
      const tarde = yield* x.sessions.updatePart(nueva).pipe(Effect.forkChild)
      yield* b.llegó
      yield* x.prompt.cancel(id)
      yield* Fiber.await(marcha.fibra)
      expect(Detenido.vigente({ parts: yield* filas(x, m.info.id) })).toBeTruthy()
      yield* b.sigue
      yield* Fiber.join(tarde)
      yield* quitar
      // El intento deshecho no llega a la app.
      expect(avisos).toEqual(["message.part.updated"])

      const disco = yield* filas(x, m.info.id)
      const modelo = anterior(disco, m.info.role)
      expect(modelo.join("\n")).not.toContain("ORDEN-ALFA")
      expect(modelo.join("")).not.toBe("")
      const partes = yield* leido(x, id, m.info.id)
      expect(partes.filter((p) => !Detenido.parte({ parts: [p] }))).toEqual(
        m.parts.map((p) => (p.id === parte.id ? nueva : p)),
      )
      yield* x.hecho(id, "continúa")
      const enviado = JSON.stringify((yield* x.llm.hits).at(-1)!.body)
      expect(enviado).toContain(de === "usuario" ? "Tarde ORDEN-ALFA" : ORDEN)
      expect(enviado).toContain("foto.png")
    }),
  )

it.instance("borrar una parte mientras se detiene la quita también de lo guardado", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const { id } = yield* x.nueva()
    const { fibra, respuesta: m } = yield* enMarcha(x, id)
    const orden = m.parts.find((p) => p.type === "tool")!
    const b = yield* barrera("message.part.removed", orden.id)
    const tarde = yield* x.sessions
      .removePart({ sessionID: id, messageID: m.info.id, partID: orden.id })
      .pipe(Effect.forkChild)
    yield* b.llegó
    yield* x.prompt.cancel(id)
    yield* Fiber.await(fibra)
    yield* b.sigue
    yield* Fiber.join(tarde)
    const disco = yield* filas(x, m.info.id)
    // Sin la herramienta, la respuesta no puede quedar vacía para el motor anterior.
    expect(anterior(disco, "assistant").join("")).toContain("Respuesta detenida")
    expect(JSON.stringify(disco)).not.toContain("EFECTO-HECHO")
    expect((yield* leido(x, id, m.info.id)).filter((p) => !Detenido.parte({ parts: [p] }))).toEqual(
      m.parts.filter((p) => p.id !== orden.id),
    )
  }),
)

// Copiado hasta antes del mensaje que lo retomó, un pedido retomado vuelve a estar detenido.
for (const retomado of [false, true])
  it.instance(
    `una copia que se corta antes de la marca no deja el pedido a la vista${retomado ? ", tampoco ya retomado" : ""}`,
    () =>
      Effect.gen(function* () {
        const x = yield* montar()
        const { id } = yield* x.nueva()
        const { fibra } = yield* enMarcha(x, id)
        yield* x.prompt.cancel(id)
        yield* Fiber.await(fibra)
        const hasta = retomado ? yield* x.hecho(id, "continúa") : undefined
        const eventos = (yield* EventV2Bridge.Service) as { publish: (...a: any[]) => Effect.Effect<any> }
        const publicar = eventos.publish
        eventos.publish = (def, data, opciones) =>
          def.type === "message.part.updated" && Detenido.parte({ parts: [data.part] })
            ? Effect.die("corte")
            : publicar(def, data, opciones)
        const corte = yield* x.sessions.fork({ sessionID: id, messageID: hasta }).pipe(Effect.exit)
        eventos.publish = publicar
        expect(Exit.isFailure(corte)).toBe(true)
        const todas = yield* x.db.select().from(PartTable).all().pipe(Effect.orDie)
        expect(JSON.stringify(todas.filter((p) => p.session_id !== id))).not.toContain("ORDEN-ALFA")
      }),
  )

// Una conversación duplicada con el .41: mismas partes, otros identificadores y alguna borrada.
const parte = (n: number, p: Record<string, unknown>) =>
  ({ id: `prt_${n}`, messageID: "msg_1", sessionID: "ses_1", ...p }) as unknown as Parte
const copiar = (partes: Parte[], sin: number) =>
  partes.flatMap((p, i) => (i === sin ? [] : [{ ...p, id: `prt_copia_${i}`, messageID: "msg_2" } as unknown as Parte]))
const limpias = (partes: Parte[]) =>
  partes.filter((p) => !Detenido.parte({ parts: [p] })).map(({ id: _, messageID: __, sessionID: ___, ...p }) => p)
const imagen = (n: number, filename: string, url: string) =>
  parte(n, { type: "file", mime: "image/png", filename, url })
const herramienta = (n: number) =>
  parte(n, {
    type: "tool",
    tool: "bash",
    callID: `call_${n}`,
    state: {
      status: "completed",
      input: { command: `echo ${n}` },
      output: `EFECTO-${n}`,
      title: "",
      metadata: { output: `EFECTO-${n}` },
      time: { start: 1, end: 2 },
    },
  })
const casos: Record<string, { role: string; tipo: string; partes: Parte[] }> = {
  pedido: {
    role: "user",
    tipo: "pedido",
    partes: [
      parte(1, { type: "text", text: "ORDEN-ALFA al 50%" }),
      parte(2, { type: "text", text: "contenido leído", synthetic: true }),
      imagen(3, "uno.png", "data:image/png;base64,UNO"),
      imagen(4, "dos.png", "data:image/png;base64,DOS"),
    ],
  },
  respuesta: {
    role: "assistant",
    tipo: "respuesta",
    partes: [
      parte(1, { type: "reasoning", text: "pienso", time: { start: 1 } }),
      parte(2, { type: "text", text: "Empiezo ORDEN-ALFA" }),
      herramienta(3),
      herramienta(4),
      parte(5, { type: "text", text: "Sigo ORDEN-ALFA" }),
    ],
  },
}
for (const [nombre, { role, tipo, partes }] of Object.entries(casos))
  it.instance(`una copia de la anterior sin una de sus partes conserva las demás: ${nombre}`, () =>
    Effect.sync(() => {
      const marca = parte(9, Detenido.marca({ tipo } as never))
      const m = { info: { id: "msg_1", role }, parts: [...partes, marca] } as unknown as SessionV1.WithParts
      const disco = Vuelta.guardadas(m)
      expect(JSON.stringify(anterior(disco, role))).not.toContain("ORDEN-ALFA")
      expect(limpias(Vuelta.originales(copiar(disco, -1)))).toEqual(limpias(partes))
      partes.forEach((p, i) =>
        expect(limpias(Vuelta.originales(copiar(disco, i)))).toEqual(limpias(partes.filter((o) => o !== p))),
      )
    }),
  )

it.instance("si no se sabe cuál de dos adjuntos iguales se borró, no se repone ninguno", () =>
  Effect.sync(() => {
    const partes = [
      parte(1, { type: "text", text: ORDEN }),
      imagen(2, "image.png", "data:image/png;base64,UNO"),
      imagen(3, "image.png", "data:image/png;base64,DOS"),
      parte(9, Detenido.marca({ tipo: "pedido" } as never)),
    ]
    const disco = Vuelta.guardadas({ info: { id: "msg_1", role: "user" }, parts: partes } as never)
    for (const sin of [1, 2])
      expect(limpias(Vuelta.originales(copiar(disco, sin)))).toEqual([
        { type: "text", text: ORDEN },
        { type: "text", text: "[Adjunto: image.png]" },
      ] as never)
  }),
)
