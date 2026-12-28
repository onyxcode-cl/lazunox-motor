import { expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect } from "effect"
import { Agent } from "@/agent/agent"
import { BackgroundJob } from "@/background/job"
import { RuntimeFlags } from "@/effect/runtime-flags"
import type { MCP } from "@/mcp"
import { Permission } from "@/permission"
import type { Provider } from "@/provider/provider"
import { SessionPrompt } from "@/session/prompt"
import { MessageID } from "@/session/schema"
import { Session } from "@/session/session"
import { SessionTools } from "@/session/tools"
import { CodeModeTool, CodeModeWaitTool } from "@/tool/code-mode"
import { ToolRegistry } from "@/tool/registry"
import { Tool } from "@/tool/tool"
import { testEffect } from "../lib/effect"
import { mcpHerramientas, raizSinServidor, reemplazos } from "./bucle-util"

const it = testEffect(LayerNode.compile(raizSinServidor, reemplazos))

for (const [caso, titulo] of [
  ["continuar", "el permiso de una celda que cedió sobrevive al cierre del paso"],
  ["terminar", "terminar una celda cierra el permiso solicitado después de ceder"],
  ["detener", "Detener cancela la celda cedida y rechaza una aprobación tardía"],
  ["ayudante", "Detener cancela también la celda cedida de un ayudante en curso"],
  ["aprobar", "Detener otra sesión conserva la celda cedida y permite aprobar su solicitud"],
] as const) {
  it.instance(
    titulo,
    () =>
      Effect.gen(function* () {
        const paso = new AbortController()
        const liberar = Promise.withResolvers<void>()
        const llamadas: string[] = []
        const servicio = (name: string): MCP.McpTool => ({
          def: { name, inputSchema: { type: "object", properties: {} } },
          client: {
            getServerCapabilities: () => ({ tools: {} }),
            callTool: async () => {
              llamadas.push(name)
              if (name === "primera") await liberar.promise
              return { content: [{ type: "text", text: name }] }
            },
          } as unknown as MCP.McpTool["client"],
        })
        const anterior = mcpHerramientas.todas
        mcpHerramientas.todas = { srv_primera: servicio("primera"), srv_segunda: servicio("segunda") }
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            liberar.resolve()
            mcpHerramientas.todas = anterior
          }),
        )
        const sesiones = yield* Session.Service
        const trabajos = yield* BackgroundJob.Service
        const preguntar = caso !== "continuar"
        const detener = caso === "detener" || caso === "ayudante"
        const padre = caso === "ayudante" ? yield* sesiones.create({}) : undefined
        const sesion = yield* sesiones.create({
          parentID: padre?.id,
          permission: [
            { permission: "srv_primera", pattern: "*", action: "allow" },
            { permission: "srv_segunda", pattern: "*", action: preguntar ? "ask" : "allow" },
          ],
        })
        if (padre) {
          yield* trabajos.start({
            id: sesion.id,
            type: "task",
            metadata: { parentSessionId: padre.id, sessionId: sesion.id },
            run: Effect.never,
          })
        }
        const permisos = yield* Permission.Service
        const registro = yield* ToolRegistry.Service
        const ejecutar = yield* Tool.init(yield* CodeModeTool)
        const esperar = yield* Tool.init(yield* CodeModeWaitTool)
        const tools = yield* SessionTools.resolve({
          session: sesion,
          agent: yield* (yield* Agent.Service).get("build"),
          model: { providerID: ProviderV2.ID.make("test"), api: { id: "test-model" } } as Provider.Model,
          processor: {
            message: { id: MessageID.ascending(), parentID: MessageID.ascending() } as SessionV1.Assistant,
            updateToolCall: () => Effect.succeed(undefined),
            completeToolCall: () => Effect.void,
          },
          messages: [],
          bypassAgentCheck: false,
          promptOps: {} as never,
        }).pipe(
          Effect.provideService(ToolRegistry.Service, {
            ...registro,
            tools: () => Effect.succeed([ejecutar, esperar]),
          }),
          Effect.provide(RuntimeFlags.layer({ experimentalCodeMode: true })),
        )
        const llamar = (nombre: string, args: Record<string, unknown>, abortSignal: AbortSignal) =>
          Effect.promise(() =>
            Promise.resolve(tools[nombre]!.execute!(args, { toolCallId: nombre, abortSignal, messages: [] })),
          ).pipe(Effect.map((result) => result as Tool.ExecuteResult))
        const inicio = yield* llamar(
          "execute",
          {
            code: "await tools.srv.primera({}); return await tools.srv.segunda({})",
            yield_ms: 1000,
          },
          paso.signal,
        )
        const cell_id = inicio.metadata.cellId
        expect(cell_id).toBeString()
        expect(llamadas).toEqual(["primera"])
        paso.abort()
        liberar.resolve()
        if (preguntar) {
          yield* Effect.gen(function* () {
            while (!(yield* permisos.list()).length) yield* Effect.sleep("10 millis")
          }).pipe(Effect.timeout("2 seconds"))
          const pendientes = yield* permisos.list()
          expect(pendientes).toMatchObject([{ sessionID: sesion.id, permission: "srv_segunda" }])
          if (detener || caso === "aprobar") {
            const prompt = yield* SessionPrompt.Service
            const destino = detener ? (padre ?? sesion) : yield* sesiones.create({})
            yield* prompt.cancel(destino.id)
            const trasParar = yield* permisos.list()
            const estado = (yield* trabajos.get(cell_id))?.status
            const respuesta = permisos.reply({ requestID: pendientes[0]!.id, reply: "once" })
            if (detener) {
              const tardia = yield* respuesta.pipe(
                Effect.match({ onFailure: (error) => error._tag, onSuccess: () => "aprobada" }),
              )
              expect({ pendientes: trasParar.length, estado, tardia }).toEqual({
                pendientes: 0,
                estado: "cancelled",
                tardia: "Permission.NotFoundError",
              })
            } else {
              expect(trasParar).toEqual(pendientes)
              expect(estado).toBe("running")
              yield* respuesta
            }
          }
        }
        const fin = yield* llamar(
          "execute_wait",
          { cell_id, terminate: caso === "terminar", yield_ms: 3000 },
          new AbortController().signal,
        )
        const parada = caso === "terminar" || detener
        expect(fin.output).toContain(parada ? "Script terminado" : "segunda")
        expect(llamadas).toEqual(parada ? ["primera"] : ["primera", "segunda"])
        expect(yield* permisos.list()).toEqual([])
      }),
    12_000,
  )
}
