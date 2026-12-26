import { expect, spyOn } from "bun:test"
import { Effect } from "effect"
import { SessionCompaction } from "@/session/compaction"
import { MessageV2 } from "@/session/message-v2"
import { reply } from "../lib/llm-server"
import { it } from "./bucle-util"
import { modelo, montar, texto } from "./paradas-util"

// Retroceso solo en el proceso de pruebas. El reloj sigue avanzando y se restaura incluso si falla el turno.
const atrasar = Effect.fnUntraced(function* (ms: number) {
  const original = Date.now.bind(Date)
  yield* Effect.acquireRelease(
    Effect.sync(() => spyOn(Date, "now").mockImplementation(() => original() - ms)),
    (reloj) => Effect.sync(() => reloj.mockRestore()),
  )
})

it.instance("si el reloj retrocede, el segundo pedido se responde una vez y el siguiente conserva el orden", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const { id } = yield* x.nueva()
    yield* x.hecho(id, "primera petición")
    yield* x.llm.reset
    yield* atrasar(500)
    yield* x.llm.text("respuesta dos")
    yield* x.pide(id, "segunda petición")
    expect(yield* x.llm.calls).toBe(1)
    yield* x.prompt.loop({ sessionID: id })
    expect(yield* x.llm.calls).toBe(1)
    yield* x.hecho(id, "tercera petición")
    expect(yield* x.llm.calls).toBe(2)
    const mensajes = yield* x.sessions.messages({ sessionID: id })
    expect(mensajes.map((m) => m.info.role)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant"])
    for (const [i, { info }] of mensajes.entries()) {
      if (i > 0) expect(info.time.created).toBeGreaterThan(mensajes[i - 1]!.info.time.created)
      if (info.role === "assistant") {
        expect(info.parentID).toBe(mensajes[i - 1]!.info.id)
        expect(info.time.completed).toBeGreaterThanOrEqual(info.time.created)
      }
    }
  }),
)

it.instance("una orden manual posterior a un retroceso conserva su resultado en la siguiente petición", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const { id } = yield* x.nueva()
    yield* x.hecho(id, "primera petición")
    yield* x.llm.reset
    yield* atrasar(3000)
    yield* x.prompt.shell({ sessionID: id, agent: "build", model: modelo, command: "echo ORDEN-TERMINADA" })
    const mensajes = yield* x.sessions.messages({ sessionID: id })
    const ultimo = mensajes.at(-1)!.info
    expect(ultimo.role).toBe("assistant")
    expect(mensajes.at(-1)!.parts.some((p) => p.type === "tool" && p.state.status === "completed")).toBe(true)
    expect(ultimo.time.created).toBeGreaterThan(mensajes.at(-2)!.info.time.created)
    yield* x.hecho(id, "¿Qué imprimió la terminal?")
    expect(yield* x.llm.calls).toBe(1)
    expect(JSON.stringify(yield* x.llm.inputs)).toContain("ORDEN-TERMINADA")
  }),
)

for (const overflow of [false, true]) {
  it.instance(`al retroceder la hora sigue el pedido tras el resumen una sola vez (overflow=${overflow})`, () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.hecho(id, "antecedentes")
      yield* x.llm.reset
      yield* x.prompt.prompt({
        sessionID: id,
        agent: "build",
        noReply: true,
        model: modelo,
        parts: texto("PEDIDO-NUEVO"),
      })
      yield* atrasar(3000)
      yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: modelo, auto: true, overflow })
      const previa = yield* x.sessions.messages({ sessionID: id })
      expect(previa.at(-1)!.parts.some((p) => p.type === "compaction")).toBe(true)
      yield* x.llm.push(reply().text("## Goal\nAtender PEDIDO-NUEVO").stop(), reply().text("respuesta final").stop())
      yield* x.prompt.loop({ sessionID: id })
      yield* x.prompt.loop({ sessionID: id })
      expect(yield* x.llm.calls).toBe(2)
      const mensajes = yield* MessageV2.filterCompactedEffect(id)
      const ultimo = MessageV2.latest(mensajes)
      expect(ultimo.assistant?.parentID).toBe(ultimo.user?.id)
      expect(ultimo.assistant?.summary).not.toBe(true)
      expect(mensajes.some((m) => m.parts.some((p) => p.type === "text" && p.text === "respuesta final"))).toBe(true)
    }),
  )
}

it.instance(
  "la herramienta se ejecuta una vez y se cierra con la respuesta posterior aunque el reloj siga atrasado",
  () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.hecho(id, "antecedentes")
      yield* x.llm.reset
      yield* atrasar(3000)
      yield* x.llm.tool("bash", { command: "echo DATO-LOCAL", description: "Consultar resultado" })
      yield* x.llm.text("terminado")
      yield* x.pide(id, "Usa la terminal una vez")
      yield* x.prompt.loop({ sessionID: id })
      expect(yield* x.llm.calls).toBe(2)
      const mensajes = yield* x.sessions.messages({ sessionID: id })
      expect(mensajes.flatMap((m) => m.parts.filter((p) => p.type === "tool"))).toHaveLength(1)
      expect(mensajes.at(-1)!.parts.some((p) => p.type === "text" && p.text === "terminado")).toBe(true)
      expect(mensajes.at(-1)!.info.time.created).toBeGreaterThan(mensajes.at(-2)!.info.time.created)
    }),
)

it.instance("mantiene la continuación necesaria de una respuesta vacía y no adelanta el reloj de otras sesiones", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const { id } = yield* x.nueva()
    yield* x.hecho(id, "antecedentes")
    yield* x.llm.reset
    const antes = Date.now()
    yield* atrasar(60_000)
    yield* x.llm.push(reply().stop(), reply().text("recuperada").stop())
    yield* x.pide(id, "segunda petición")
    expect(yield* x.llm.calls).toBe(2)
    const mensajes = yield* x.sessions.messages({ sessionID: id })
    expect(mensajes.at(-1)!.parts.some((p) => p.type === "text" && p.text === "recuperada")).toBe(true)
    const otra = yield* x.nueva()
    yield* x.hecho(otra.id, "otra sesión")
    expect(yield* x.llm.calls).toBe(3)
    const otros = yield* x.sessions.messages({ sessionID: otra.id })
    expect(otros.at(-1)!.info.time.created).toBeLessThan(antes)
  }),
)
