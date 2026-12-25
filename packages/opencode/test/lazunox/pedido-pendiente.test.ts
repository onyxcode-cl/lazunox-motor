import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { Effect } from "effect"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionCompaction } from "@/session/compaction"
import { MessageV2 } from "@/session/message-v2"
import { PedidoPendiente } from "@/session/pedido-pendiente"
import { Session } from "@/session/session"
import { MessageID, PartID, SessionID } from "@/session/schema"
import {
  assistantMsg,
  createModel,
  itCompaction,
  llm,
  plano,
  ref,
  reply,
  userMsg,
  wide,
  withCompaction,
} from "./compactacion-util"

const filas = (n: number) =>
  Array.from({ length: n }, (_, i) => `Fila ${i + 1}: pieza de cerámica número ${(i * 31) % 977}.`)
function documento(n: number) {
  const f = filas(n)
  f.splice(Math.floor(n / 2), 0, "INSTRUCCION-CENTRAL: usa solo las piezas pares.")
  return "Suma esta tabla.\nINICIO-DOC\n" + f.join("\n") + "\nFIN-DOC"
}

function compactar(sessionID: SessionID, overflow = false) {
  return Effect.gen(function* () {
    yield* SessionCompaction.use.create({ sessionID, agent: "build", model: ref, auto: true, overflow })
    const messages = MessageV2.filterCompacted(yield* MessageV2.stream(sessionID))
    const parentID = messages.at(-1)!.info.id
    expect(yield* SessionCompaction.use.process({ sessionID, messages, parentID, auto: true, overflow })).toBe(
      "continue",
    )
    return MessageV2.filterCompacted(yield* MessageV2.stream(sessionID))
  })
}

const enviado = (msgs: SessionV1.WithParts[]) =>
  MessageV2.toModelMessagesEffect(msgs, createModel({ context: 100_000, output: 32_000 }))
const ruta = (texto: string) => texto.match(/está en `([^`]+)`/)?.[1]

/** Dos turnos ya contestados delante del pedido. */
const historia = (id: SessionID) =>
  Effect.gen(function* () {
    for (const n of [1, 2]) {
      const user = yield* userMsg(id, `Escribe la parte ${n}`)
      yield* assistantMsg(id, user.id, { text: `Parte ${n} escrita. `.repeat(20), tokens: 400 * n })
    }
  })

itCompaction.instance("un pedido largo que llega al compactar viaja entero y no entra en el resumen", () => {
  const model = llm()
  model.push(reply("Partes 1 y 2 escritas."))
  return Effect.gen(function* () {
    const { id } = yield* (yield* Session.Service).create({})
    yield* historia(id)
    const doc = documento(2500)
    yield* userMsg(id, doc)
    const msgs = yield* compactar(id)
    const texto = plano(yield* enviado(msgs))
    expect(texto.split(JSON.stringify(doc).slice(1, -1))).toHaveLength(2)
    expect(texto).not.toContain("Aviso del motor")
    expect(plano(model.peticiones[0])).not.toContain("INICIO-DOC")
    // Una segunda compactación antes de contestar tampoco lo recorta.
    model.push(reply("Partes 1 y 2 escritas."))
    expect(plano(yield* enviado(yield* compactar(id)))).toContain("INSTRUCCION-CENTRAL")
  }).pipe(withCompaction({ llm: model.llmLayer }))
})

itCompaction.instance("si el pedido no cabe, dice qué falta y deja una copia íntegra que se puede leer", () => {
  const model = llm()
  model.push(reply("Partes 1 y 2 escritas."))
  return Effect.gen(function* () {
    const session = yield* Session.Service
    const { id } = yield* session.create({})
    yield* historia(id)
    const doc = documento(2500)
    const user = yield* userMsg(id, doc)
    const msgs = yield* compactar(id)
    const texto = plano(yield* enviado(msgs))
    expect(PedidoPendiente.peso(msgs)).toBeLessThan(16_000)
    expect(texto).toContain("INICIO-DOC")
    expect(texto).toContain("FIN-DOC")
    expect(texto).not.toContain("INSTRUCCION-CENTRAL")
    const [, desde, hasta] = texto.match(/líneas (\d+) a (\d+) de \d+/)!.map(Number)
    const copia = readFileSync(ruta(texto)!, "utf8").split("\n")
    expect(copia.join("\n")).toBe(doc)
    expect(copia.slice(desde! - 1, hasta).join("\n")).toContain("INSTRUCCION-CENTRAL")
    // Entre lo enviado y esas líneas está todo el documento.
    expect(texto).toContain(copia[desde! - 2]!)
    expect(texto).not.toContain(copia[desde! - 1]! + "\\n")
    expect(texto).toContain(copia[hasta!]!)
    // Lo que escribió la persona no se toca, y ella también se entera.
    expect((yield* session.messages({ sessionID: id })).find((m) => m.info.id === user.id)!.parts[0]).toMatchObject({
      text: doc,
    })
    const aviso = msgs.at(-1)!.parts[0]!
    expect(aviso.type === "text" && aviso.metadata?.[PedidoPendiente.AVISO]).toContain("no cabe entero")
  }).pipe(withCompaction({ llm: model.llmLayer, provider: wide(20_000, 4_000) }))
})

itCompaction.instance("sin permiso para leer archivos pide el resto a la persona y no promete una copia", () => {
  const model = llm()
  model.push(reply("Partes 1 y 2 escritas."))
  return Effect.gen(function* () {
    const session = yield* Session.Service
    const { id } = yield* session.create({})
    yield* historia(id)
    const user = yield* userMsg(id, documento(2500))
    yield* session.updateMessage({ ...user, tools: { read: false } })
    const texto = plano(yield* enviado(yield* compactar(id)))
    expect(texto).toContain("Dile a la persona qué parte no has recibido")
    expect(ruta(texto)).toBeUndefined()
  }).pipe(withCompaction({ llm: model.llmLayer, provider: wide(20_000, 4_000) }))
})

itCompaction.instance("un primer mensaje que el proveedor rechaza se acorta sin pedir un resumen", () => {
  const model = llm()
  return Effect.gen(function* () {
    const session = yield* Session.Service
    const { id } = yield* session.create({})
    const user = yield* userMsg(id, documento(2500))
    const msgs = yield* compactar(id, true)
    expect(model.peticiones).toHaveLength(0)
    expect(msgs.map((m) => m.info.id)).toEqual([user.id])
    expect(plano(yield* enviado(msgs))).toContain("Aviso del motor")
    expect(PedidoPendiente.avisoPersona(msgs[0]!.parts)).toContain("copia completa")
  }).pipe(withCompaction({ llm: model.llmLayer, provider: wide(20_000, 4_000) }))
})

itCompaction.instance("al reenviar un pedido con un archivo de texto llega también su contenido", () => {
  const model = llm()
  model.push(reply("Partes 1 y 2 escritas."))
  return Effect.gen(function* () {
    const session = yield* Session.Service
    const { id } = yield* session.create({})
    yield* historia(id)
    const user = yield* userMsg(id, "Resume el archivo")
    const base = { messageID: user.id, sessionID: id }
    yield* session.updatePart({
      ...base,
      id: PartID.ascending(),
      type: "text",
      synthetic: true,
      text: "Recordatorio suelto",
    })
    yield* session.updatePart({
      ...base,
      id: PartID.ascending(),
      type: "file",
      mime: "image/png",
      url: "data:image/png;base64,AAAA",
    })
    yield* session.updatePart({
      ...base,
      id: PartID.ascending(),
      type: "text",
      synthetic: true,
      text: "CONTENIDO-DEL-ARCHIVO",
    })
    yield* session.updatePart({
      ...base,
      id: PartID.ascending(),
      type: "file",
      mime: "text/plain",
      filename: "a.txt",
      url: "data:text/plain;base64,AAAA",
    })
    const texto = plano(yield* enviado(yield* compactar(id, true)))
    expect(texto.split("CONTENIDO-DEL-ARCHIVO")).toHaveLength(2)
    expect(texto).not.toContain("Recordatorio suelto")
  }).pipe(withCompaction({ llm: model.llmLayer }))
})

itCompaction.instance("un pedido largo ya empezado dice dónde está entero", () => {
  const model = llm()
  model.push(reply("Se sumó la primera mitad."))
  return Effect.gen(function* () {
    const { id } = yield* (yield* Session.Service).create({})
    yield* historia(id)
    const doc = documento(2500)
    const user = yield* userMsg(id, doc)
    yield* assistantMsg(id, user.id, {
      tools: [{ tool: "bash", input: { command: "suma" }, output: "1200" }],
      tokens: 40_000,
    })
    const texto = plano(yield* enviado(yield* compactar(id)))
    expect(texto).toContain(`tiene ${doc.length} caracteres`)
    expect(readFileSync(ruta(texto)!, "utf8")).toBe(doc)
  }).pipe(withCompaction({ llm: model.llmLayer }))
})

describe("recorte del pedido", () => {
  const parte = (text: string): SessionV1.TextPart => ({
    id: PartID.ascending(),
    messageID: MessageID.ascending(),
    sessionID: SessionID.descending(),
    type: "text",
    text,
  })

  test("sin marca, o si ya cabe, el texto no cambia", () => {
    expect(PedidoPendiente.enviado(parte("hola"))).toBe("hola")
    expect(PedidoPendiente.enviado(PedidoPendiente.marcar(parte("hola"), 400))).toBe("hola")
    expect(PedidoPendiente.avisoPersona([PedidoPendiente.marcar(parte("hola"), 400)])).toBeUndefined()
  })

  test("acorta el documento y no la instrucción breve que lo acompaña", () => {
    const orden = parte("Cuenta solo las piezas rotas.")
    const doc = parte(documento(3000))
    const info = { info: { role: "user" } as SessionV1.User, parts: [orden, doc] }
    expect(PedidoPendiente.ajustar(info, 5000).map((m) => m.part.id)).toEqual([doc.id])
    expect(PedidoPendiente.ajustar(info, 1_000_000)).toEqual([])
  })

  test("una sola línea enorme conserva principio y final sin partir emojis", () => {
    const texto = PedidoPendiente.enviado(PedidoPendiente.marcar(parte("😀".repeat(5000)), 401))
    expect(texto.isWellFormed()).toBe(true)
    expect(texto.startsWith("😀")).toBe(true)
    expect(texto.endsWith("😀")).toBe(true)
    expect(texto.length).toBeLessThan(1200)
  })

  test("una tabla de cifras pesa más que la misma cantidad de prosa", () => {
    expect(PedidoPendiente.tokens("8213,4471;".repeat(100))).toBeGreaterThan(
      1.5 * PedidoPendiente.tokens("la guía va".repeat(100)),
    )
  })
})
