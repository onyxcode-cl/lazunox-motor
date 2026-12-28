import { expect, spyOn } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Effect } from "effect"
import { SessionPrompt } from "@/session/prompt"
import { SessionRunState } from "@/session/run-state"
import { Session } from "@/session/session"
import { testEffect } from "../lib/effect"
import { raizSinServidor, reemplazos } from "./bucle-util"
import { assistantMsg, ref, userMsg } from "./compactacion-util"

const it = testEffect(LayerNode.compile(raizSinServidor, reemplazos))

for (const { nombre, dentro, cubierto } of [
  { nombre: "el pedido cubierto al inicio de la página evita la lectura completa", dentro: true, cubierto: true },
  { nombre: "el pedido cubierto justo fuera de la página exige leer el historial", dentro: false, cubierto: true },
  { nombre: "un resumen posterior en la página deja al pedido pendiente de turno", dentro: true, cubierto: false },
]) {
  it.instance(`al reenviar sin hijos directos, ${nombre}`, () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const turnos = yield* SessionRunState.Service
      const { id: sessionID } = yield* sessions.create({ title: "Cobertura al cambiar de página" })

      // En las tres sesiones hay 51 filas. Solo una queda fuera de la primera consulta de 50.
      if (dentro) yield* userMsg(sessionID, "Anterior al pedido")
      const pedido = yield* userMsg(sessionID, "Prepara el informe")
      for (let i = 0; i < (dentro ? 47 : 48); i++) yield* userMsg(sessionID, `Dato ${i}`)
      const posterior = yield* userMsg(sessionID, "Añade las fechas")
      const hijo = yield* assistantMsg(sessionID, posterior.id, { text: cubierto ? "Informe con fechas" : "Resumen" })
      if (!cubierto) yield* sessions.updateMessage({ ...hijo, summary: true, agent: "compaction", mode: "compaction" })

      const antes = yield* sessions.messages({ sessionID })
      const pagina = yield* sessions.messages({ sessionID, limit: 50 })
      expect(antes).toHaveLength(51)
      expect(pagina).toEqual(antes.slice(1))
      const original = antes[dentro ? 1 : 0]!
      expect(original.info).toMatchObject({ role: "user", id: pedido.id })
      expect(pagina.at(-1)!.info).toMatchObject({ role: "assistant", parentID: posterior.id })
      expect(antes.some((m) => m.info.role === "assistant" && m.info.parentID === pedido.id)).toBe(false)

      // Las lecturas de control quedan fuera del intervalo observado. El bucle nunca llega al proveedor.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const lectura = spyOn(sessions, "messages")
          yield* Effect.addFinalizer(() => Effect.sync(() => lectura.mockRestore()))
          const turno = spyOn(turnos, "ensureRunning").mockImplementation(() => Effect.succeed(original))
          yield* Effect.addFinalizer(() => Effect.sync(() => turno.mockRestore()))
          const recibido = yield* prompt.prompt({
            sessionID,
            messageID: pedido.id,
            agent: "build",
            model: ref,
            parts: [{ type: "text", text: "El reenvío no modifica el pedido" }],
          })
          const limites = lectura.mock.calls.filter(([input]) => input.sessionID === sessionID).map(([input]) => input.limit)
          // La decisión del turno debe ser idéntica incluso si cambia la estrategia de lectura.
          expect(turno.mock.calls.map((args) => args[3]?.id)).toEqual(cubierto ? [] : [pedido.id])
          if (cubierto) expect(recibido).toEqual(original)
          if (dentro && cubierto) expect(limites).toEqual([50])
          else {
            expect(limites.filter((limite) => !limite)).toHaveLength(1)
            expect(limites.at(-1)).toBeUndefined()
          }
        }),
      )
      expect(yield* sessions.messages({ sessionID })).toEqual(antes)
    }),
  )
}
