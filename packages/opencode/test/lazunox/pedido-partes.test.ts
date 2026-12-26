import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { Effect } from "effect"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionCompaction } from "@/session/compaction"
import { MessageV2 } from "@/session/message-v2"
import { PedidoPendiente } from "@/session/pedido-pendiente"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { createModel, itCompaction, llm, plano, ref, userMsg, wide, withCompaction } from "./compactacion-util"

const parte = (text: string, i: number) =>
  ({ id: PartID.make("prt_" + i), messageID: MessageID.ascending(), sessionID: SessionID.descending(), type: "text", text }) as SessionV1.TextPart
const pedido = (textos: string[]) => ({ info: { role: "user" } as SessionV1.User, parts: textos.map(parte) })
/** El mensaje con sus marcas puestas, como lo deja la compactación. */
const recortado = (m: ReturnType<typeof pedido>, hueco: number) => {
  const marcas = new Map(PedidoPendiente.ajustar(m, hueco).map((x) => [x.part.id, PedidoPendiente.marcar(x.part, x.max, "/copia/x", x.hueco)]))
  return { ...m, parts: m.parts.map((p) => marcas.get(p.id) ?? p) }
}
const enviado = (m: ReturnType<typeof pedido>) => m.parts.map(PedidoPendiente.enviado).filter(Boolean).join("\n")

test("el mismo presupuesto conserva los mismos caracteres aunque cambien los identificadores de la copia", () => {
  const m = pedido(["a".repeat(17_000)])
  const cortes = Array.from({ length: 32 }, () => {
    m.info.id = MessageID.ascending()
    return PedidoPendiente.ajustar(m, 1600)[0]!.max
  })
  expect(cortes[0]).toBeGreaterThan(0)
  expect(new Set(cortes).size).toBe(1)
  const parte = PedidoPendiente.marcar(m.parts[0]!, cortes[0]!, PedidoPendiente.nuevaRuta(m.info.id))
  expect(PedidoPendiente.peso([{ ...m, parts: [parte] }])).toBeLessThanOrEqual(1600)
})

test("con cualquier reparto en partes cabe en el sitio, avisos incluidos, o no se toca", () => {
  // Generador fijo: la misma secuencia en cada ejecución.
  let semilla = 11
  const azar = (n: number) => (semilla = (semilla * 48271) % 2147483647) % n
  for (let caso = 0; caso < 300; caso++) {
    const m = pedido(
      Array.from({ length: 1 + azar(60) }, () => (azar(2) ? "palabra " : "8213,44;").repeat(1 + azar(azar(4) ? 80 : 900))),
    )
    const antes = PedidoPendiente.peso([m])
    const hueco = Math.floor((antes * (20 + azar(75))) / 100)
    const despues = PedidoPendiente.peso([recortado(m, hueco)])
    expect(despues).toBeLessThanOrEqual(antes)
    // Un aviso ocupa unos doscientos tokens. Con menos sitio que eso no hay forma de decir que falta algo.
    if (hueco > 300) expect(despues).toBeLessThanOrEqual(hueco)
  }
})

test("las consignas breves van enteras y un solo aviso dice cuánto falta", () => {
  const largas = Array.from({ length: 80 }, (_, i) => `Bloque ${i}. ` + "dato ".repeat(120))
  const m = pedido([...largas.slice(0, 40), "Suma solo los bloques pares.", ...largas.slice(40), "Contesta en una línea."])
  const corto = recortado(m, 6000)
  const texto = enviado(corto)
  expect(texto).toContain("Suma solo los bloques pares.")
  expect(texto).toEndWith("Contesta en una línea.")
  expect(texto).toContain("Bloque 0. ")
  expect(texto).toContain("Bloque 79. ")
  expect(texto.split("Aviso del motor")).toHaveLength(2)
  const [, faltan, total, desde, hasta] = texto.match(/faltan (\d+) de (\d+) caracteres.*líneas (\d+) a (\d+)/)!.map(Number)
  expect(total).toBe(m.parts.reduce((n, p) => n + p.text.length, 0))
  const aviso = texto.match(/\[Aviso del motor.*?todo\.\]/s)![0]
  // Descontando el aviso y los saltos que lo separan, lo enviado y lo que falta suman el pedido.
  const llega = corto.parts.reduce((n, p) => n + PedidoPendiente.enviado(p).length, 0) - aviso.length
  expect(Math.abs(llega + faltan! - total!)).toBeLessThanOrEqual(4)
  // Todo lo que falta está en esas líneas de la copia.
  const copia = PedidoPendiente.original(m).split("\n").slice(desde! - 1, hasta)
  for (const l of largas) if (!texto.includes(l)) expect(copia).toContain(l)
  expect(PedidoPendiente.avisoPersona(corto.parts)).toContain(`${faltan} de sus ${total} caracteres`)
})

test("un pedido tan corto que el aviso ocuparía más se deja como está", () => {
  expect(PedidoPendiente.ajustar(pedido(["Suma esto.", "uno ".repeat(60)]), 20)).toEqual([])
})

itCompaction.instance("cada rechazo seguido envía menos y la copia única conserva el pedido entero", () => {
  const model = llm()
  return Effect.gen(function* () {
    const session = yield* Session.Service
    const { id } = yield* session.create({})
    const textos = Array.from({ length: 80 }, (_, i) => `Bloque ${i}. ` + "palabra ".repeat(75))
    const user = yield* userMsg(id, textos[0]!)
    for (const text of textos.slice(1))
      yield* session.updatePart({ id: PartID.ascending(), sessionID: id, messageID: user.id, type: "text", text })
    const config = createModel({ context: 20_000, output: 4_000 })
    const ver = Effect.gen(function* () {
      return plano(yield* MessageV2.toModelMessagesEffect(yield* MessageV2.filterCompactedEffect(id), config))
    })
    const tamanos = [(yield* ver).length]
    for (let i = 0; i < 3; i++) {
      yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: ref, auto: true, overflow: true })
      const messages = yield* MessageV2.filterCompactedEffect(id)
      yield* SessionCompaction.use.process({ sessionID: id, messages, parentID: messages.at(-1)!.info.id, auto: true, overflow: true })
      const texto = yield* ver
      expect(texto.split("Aviso del motor")).toHaveLength(2)
      expect(texto).not.toContain('"text":""')
      expect(readFileSync(texto.match(/está en `([^`]+)`/)![1]!, "utf8")).toBe(textos.join("\n"))
      tamanos.push(texto.length)
    }
    expect(tamanos.toSorted((a, b) => b - a)).toEqual(tamanos)
    expect(new Set(tamanos).size).toBe(4)
    expect(model.peticiones).toHaveLength(0)
    // Lo que escribió la persona sigue guardado tal cual.
    const guardado = (yield* session.messages({ sessionID: id })).find((m) => m.info.id === user.id)!
    expect(guardado.parts.map((p) => (p.type === "text" ? p.text : ""))).toEqual(textos)
  }).pipe(withCompaction({ llm: model.llmLayer, provider: wide(20_000, 4_000) }))
})
