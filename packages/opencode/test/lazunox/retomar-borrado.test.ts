// Bucle, borrado y compactación reales con un proveedor HTTP de prueba.
import { expect } from "bun:test"
import { Effect } from "effect"
import { SessionCompaction } from "../../src/session/compaction"
import { it } from "./bucle-util"
import { modelo, montar } from "./paradas-util"

it.instance("borrar el mensaje que reanudó una orden impide que vuelva al compactar manualmente", () =>
  Effect.gen(function* () {
    const x = yield* montar()
    const { id } = yield* x.nueva()
    yield* x.hecho(id, "Conserva DATO-PREVIO.")
    const original = yield* x.detenido(id, "Registra ORDEN-ALFA.")
    yield* x.llm.reset
    const messageID = yield* x.hecho(id, "Retoma la tarea que detuve.")
    expect(JSON.stringify((yield* x.llm.hits).at(-1)!.body)).toContain("ORDEN-ALFA")
    yield* x.sessions.removeMessage({ sessionID: id, messageID })
    const usuarios = (yield* x.usuarios(id)).map((m) => m.info.id)
    expect(usuarios).toContain(original)
    expect(usuarios).not.toContain(messageID)

    yield* x.llm.reset
    yield* x.llm.text("## Objective\n- Conserva DATO-PREVIO.")
    yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: modelo, auto: false })
    yield* x.prompt.loop({ sessionID: id })
    const resumen = JSON.stringify((yield* x.llm.hits).map((hit) => (hit.body as { messages: unknown }).messages))
    yield* x.llm.reset
    yield* x.hecho(id, "Indica DATO-BETA.")
    const despues = JSON.stringify((yield* x.llm.hits).map((hit) => (hit.body as { messages: unknown }).messages))
    expect(resumen).toContain("DATO-PREVIO")
    expect(despues).toContain("DATO-BETA")
    expect({ resumen: resumen.includes("ORDEN-ALFA"), despues: despues.includes("ORDEN-ALFA") }).toEqual({
      resumen: false,
      despues: false,
    })
  }),
)
