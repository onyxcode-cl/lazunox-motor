// Lazunox (B574): un guion de Code Mode que cede el control sigue anotando avances en su propia llamada. Si esa llamada falla
// después (aquí, por un gancho `tool.execute.after`), el avance que ya se estaba guardando no puede borrar el error.
import { expect } from "bun:test"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Deferred, Effect, Schedule } from "effect"
import path from "path"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import type { MCP } from "@/mcp"
import { MessageV2 } from "@/session/message-v2"
import { Session } from "@/session/session"
import { testEffect } from "../lib/effect"
import { TestLLMServer } from "../lib/llm-server"
import {
  conEntorno,
  mcpHerramientas,
  raizSinServidor,
  reemplazos,
  sesionConPeticion,
  useServerConfig,
} from "./bucle-util"

const it = testEffect(
  LayerNode.compile(
    LayerNode.group([
      raizSinServidor,
      LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] }),
    ]),
    [
      reemplazos[0],
      reemplazos[1],
      reemplazos[2],
      [RuntimeFlags.node, RuntimeFlags.layer({ experimentalEventSystem: true, experimentalCodeMode: true })],
    ],
  ),
)

const FALLO = "fallo original del gancho"

it.instance(
  "un avance de Code Mode en curso no borra el error de su llamada, y el modelo recibe ese error",
  () =>
    conEntorno("LAZUNOX_WAKE_ON_FINISH", "0", () =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useServerConfig()
        yield* (yield* FSUtil.Service).writeWithDirs(
          path.join(dir, ".opencode", "plugin", "falla.ts"),
          `export default async () => ({
  "tool.execute.after": async (entrada) => { if (entrada.tool === "execute") await globalThis.__lzxFalloConAvance() },
})
`,
        )
        const servicio = (name: string, espera?: Promise<void>): MCP.McpTool => ({
          def: { name, inputSchema: { type: "object", properties: {} } },
          client: {
            getServerCapabilities: () => ({ tools: {} }),
            callTool: async () => {
              await espera
              return { content: [{ type: "text", text: name }] }
            },
          } as unknown as MCP.McpTool["client"],
        })
        const llamada = Promise.withResolvers<void>()
        const leida = Promise.withResolvers<void>()
        const seguir = yield* Deferred.make<void>()
        const session = (yield* Session.Service) as { getPart: Session.Interface["getPart"] }
        const getPart = session.getPart
        let retener = false
        const global = globalThis as { __lzxFalloConAvance?: () => Promise<void> }
        const anterior = mcpHerramientas.todas
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            mcpHerramientas.todas = { srv_lenta: servicio("lenta", llamada.promise) }
            // Solo se retiene el avance de la celda, entre leer la parte y escribirla.
            session.getPart = ((input) =>
              Effect.suspend(() => {
                if (!retener) return getPart(input)
                retener = false
                return getPart(input).pipe(
                  Effect.tap(() => Effect.sync(() => leida.resolve()).pipe(Effect.andThen(Deferred.await(seguir)))),
                )
              })) as Session.Interface["getPart"]
            global.__lzxFalloConAvance = async () => {
              retener = true
              llamada.resolve()
              await leida.promise
              throw new Error(FALLO)
            }
          }),
          () =>
            Effect.gen(function* () {
              session.getPart = getPart
              mcpHerramientas.todas = anterior
              delete global.__lzxFalloConAvance
              llamada.resolve()
              yield* Deferred.succeed(seguir, undefined)
            }),
        )
        const estados: string[] = []
        const quitar = yield* (yield* EventV2Bridge.Service).listen((event) =>
          Effect.sync(() => {
            if (event.type !== SessionV1.Event.PartUpdated.type) return
            const { part } = event.data as { part: SessionV1.Part }
            if (part.type === "tool") estados.push(part.state.status)
          }),
        )
        yield* Effect.addFinalizer(() => quitar)

        yield* llm.tool("execute", { code: `await tools.srv.lenta({}); return "fin"`, yield_ms: 1000 })
        yield* llm.text("sigo")
        yield* llm.text("otro turno")
        const { prompt, session: chat } = yield* sesionConPeticion("corre el guion")
        yield* Effect.promise(() => leida.promise).pipe(
          // El fallo se guarda antes o espera a que acabe esa escritura; nunca las dos cosas.
          Effect.andThen(
            Effect.sync(() => estados.includes("error")).pipe(
              Effect.repeat({ until: (listo) => listo, schedule: Schedule.spaced("5 millis") }),
              Effect.timeoutOption("200 millis"),
            ),
          ),
          Effect.andThen(Deferred.succeed(seguir, undefined)),
          Effect.forkScoped,
        )
        yield* prompt.loop({ sessionID: chat.id })
        yield* prompt.prompt({ sessionID: chat.id, agent: "build", parts: [{ type: "text", text: "¿y ahora?" }] })

        const { items } = yield* MessageV2.page({ sessionID: chat.id, limit: 50 })
        const partes = items.flatMap((m) => m.parts).filter((p): p is SessionV1.ToolPart => p.type === "tool")
        const pedidos = (yield* llm.inputs).map((entrada) => JSON.stringify(entrada))
        expect({
          estados: estados.slice(estados.indexOf("error")),
          guardado: partes.map((p) => (p.state.status === "error" ? p.state.error : p.state.status)),
          pasoSiguiente: pedidos.at(-2)!.includes(FALLO),
          turnoSiguiente: pedidos.at(-1)!.includes(FALLO),
        }).toEqual({
          estados: ["error"],
          guardado: [FALLO],
          pasoSiguiente: true,
          turnoSiguiente: true,
        })
      }),
    ),
  30_000,
)
