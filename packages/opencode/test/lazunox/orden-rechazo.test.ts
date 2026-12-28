import { expect, spyOn } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import { ChildProcessSpawner } from "effect/unstable/process"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Agent } from "@/agent/agent"
import { SessionPrompt } from "@/session/prompt"
import { SessionRevert } from "@/session/revert"
import { PartID } from "@/session/schema"
import { Session } from "@/session/session"
import { testEffect } from "../lib/effect"
import { raizSinServidor, reemplazos } from "./bucle-util"
import { assistantMsg, ref, userMsg } from "./compactacion-util"
import { contenido, mensajes } from "./pedidos-util"

const it = testEffect(LayerNode.compile(raizSinServidor, reemplazos))

for (const caso of ["agente inexistente", "bash denegado", "permiso revocado durante la preparación"]) {
  it.instance(`una orden rechazada por ${caso} conserva el recorte pendiente y todas sus partes`, () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const revert = yield* SessionRevert.Service
      const procesos = yield* ChildProcessSpawner.ChildProcessSpawner
      const denegada = caso !== "agente inexistente"
      const revocada = caso === "permiso revocado durante la preparación"
      const agents = yield* Agent.Service
      const { id: sessionID } = yield* sessions.create({
        title: "Orden rechazada",
        permission: denegada && !revocada ? [{ permission: "bash", pattern: "*", action: "deny" }] : [],
      })
      const original = yield* userMsg(sessionID, "Prefijo")
      const corte = PartID.ascending()
      yield* sessions.updatePart({ id: corte, sessionID, messageID: original.id, type: "text", text: " oculto" })
      yield* assistantMsg(sessionID, original.id, { text: "Respuesta anterior" })
      const antes = yield* mensajes(sessionID)
      expect(antes.map(contenido)).toEqual(["Prefijo oculto", "Respuesta anterior"])
      const recorte = yield* revert.revert({ sessionID, messageID: original.id, partID: corte })
      expect(recorte.revert).toMatchObject({ messageID: original.id, partID: corte })

      // Solo en la sesión temporal. Insertar una denegación entre la lectura de la sesión y la entrega del agente.
      if (revocada) {
        const get = agents.get
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            spyOn(agents, "get").mockImplementationOnce((nombre) =>
              get(nombre).pipe(
                Effect.tap(() =>
                  sessions.setPermission({
                    sessionID,
                    permission: [{ permission: "bash", pattern: "*", action: "deny" }],
                  }),
                ),
              ),
            ),
          ),
          (espia) => Effect.sync(() => espia.mockRestore()),
        )
      }
      // Impedir cualquier lanzamiento incluso si falla la validación.
      const agent = denegada ? "build" : "agente-ausente-recorte"
      let lanzamientos = 0
      const salida = yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          const previo = process.env.LAZUNOX_PERMISOS_CAPAS
          const espia = spyOn(procesos, "spawn").mockImplementation(() => {
            lanzamientos++
            return Effect.die(new Error("No se debe iniciar un proceso"))
          })
          if (denegada) process.env.LAZUNOX_PERMISOS_CAPAS = "1"
          return { previo, espia }
        }),
        () => prompt.shell({ sessionID, agent, model: ref, command: "# prueba de rechazo" }).pipe(Effect.exit),
        ({ previo, espia }) =>
          Effect.sync(() => {
            if (denegada) {
              if (previo === undefined) delete process.env.LAZUNOX_PERMISOS_CAPAS
              else process.env.LAZUNOX_PERMISOS_CAPAS = previo
            }
            espia.mockRestore()
          }),
      )
      expect(lanzamientos).toBe(0)
      const motivo = denegada ? "bash: deny" : `Agent not found: "${agent}"`
      expect(Exit.isFailure(salida) && Cause.squash(salida.cause)).toMatchObject({
        data: { message: expect.stringContaining(motivo) },
      })
      const marca = (yield* sessions.get(sessionID)).revert
      const historial = yield* mensajes(sessionID)
      expect({ marca, historial }).toEqual({ marca: recorte.revert, historial: antes })
    }),
  )
}
