import { expect, spyOn } from "bun:test"
import { Effect } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionPrompt } from "@/session/prompt"
import { SessionRunState } from "@/session/run-state"
import { Session } from "@/session/session"
import { testEffect } from "../lib/effect"
import { raizSinServidor, reemplazos } from "./bucle-util"
import { assistantMsg, ref, userMsg } from "./compactacion-util"
import { contenido, mensajes } from "./pedidos-util"

const it = testEffect(LayerNode.compile(raizSinServidor, reemplazos))

for (const { nombre, resumen, cubierto } of [
  { nombre: "la respuesta al segundo pedido cubre el primero aunque no tenga hijos", resumen: false, cubierto: true },
  { nombre: "la respuesta al segundo cubre el primero aunque su único hijo sea un resumen", resumen: true, cubierto: true },
  { nombre: "un resumen y un segundo pedido aún sin respuesta dejan pendiente el primero", resumen: true, cubierto: false },
]) {
  it.instance(`al reenviar el primer pedido, ${nombre}`, () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const turnos = yield* SessionRunState.Service
      const { id: sessionID } = yield* sessions.create({ title: "Pedidos juntos" })
      const primero = yield* userMsg(sessionID, "Prepara la lista")
      // Historial de control. Un hijo con summary no es una respuesta ordinaria al padre.
      if (resumen) {
        const hijo = yield* assistantMsg(sessionID, primero.id, { text: "Resumen previo" })
        yield* sessions.updateMessage({ ...hijo, summary: true, agent: "compaction", mode: "compaction" })
      }
      const segundo = yield* userMsg(sessionID, "Ordénala por fecha")
      if (cubierto) yield* assistantMsg(sessionID, segundo.id, { text: "Lista ordenada" })
      const antes = yield* mensajes(sessionID)
      expect(antes.map(contenido)).toEqual([
        "Prepara la lista",
        ...(resumen ? ["Resumen previo"] : []),
        "Ordénala por fecha",
        ...(cubierto ? ["Lista ordenada"] : []),
      ])
      if (resumen) expect(antes[1]!.info).toMatchObject({ parentID: primero.id, summary: true })

      // Interceptar solo la entrada al bucle. Incluso el caso pendiente se comprueba sin ejecutar el trabajo.
      const solicitudes: (string | undefined)[] = []
      const recibido = yield* Effect.acquireUseRelease(
        Effect.sync(() =>
          spyOn(turnos, "ensureRunning").mockImplementation((_id, _interrumpir, _trabajo, solicitud) => {
            solicitudes.push(solicitud?.id)
            return Effect.succeed(antes[0]!)
          }),
        ),
        () =>
          prompt.prompt({
            sessionID,
            messageID: primero.id,
            agent: "build",
            model: ref,
            parts: [{ type: "text", text: "El reenvío no reemplaza el texto guardado" }],
          }),
        (espia) => Effect.sync(() => espia.mockRestore()),
      )
      expect(solicitudes).toEqual(cubierto ? [] : [primero.id])
      if (cubierto) expect(recibido).toEqual(antes[resumen ? 1 : 0]!)
      expect(yield* mensajes(sessionID)).toEqual(antes)
    }),
  )
}
