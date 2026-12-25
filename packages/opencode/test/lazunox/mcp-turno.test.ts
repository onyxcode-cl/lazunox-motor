// El motor dice a un conector a qué turno pertenece cada llamada solo si ese conector lo pide. Los demás no reciben identificadores.
import { expect, test } from "bun:test"
import { BackgroundJob } from "@opencode-ai/core/background-job"
import { Effect, Layer, Scope } from "effect"
import { Agent } from "@/agent/agent"
import { MCP } from "@/mcp"
import { McpCatalog } from "@/mcp/catalog"
import { Plugin } from "@/plugin"
import { MessageID, SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { CodeModeTool } from "@/tool/code-mode"
import { Tool } from "@/tool/tool"
import * as Truncate from "@/tool/truncate"

const turno = { sessionID: "ses_1", turno: "msg_persona", messageID: "msg_modelo", callID: "call_1" }

function conector(pide: boolean) {
  const recibido: Record<string, unknown>[] = []
  const tool = {
    def: { name: "start", description: "d", inputSchema: { type: "object", properties: {} } },
    client: {
      getServerCapabilities: () => ({ tools: {}, ...(pide ? { experimental: { [McpCatalog.TURNO]: {} } } : {}) }),
      callTool: async (params: Record<string, unknown>) => {
        recibido.push(params)
        return { content: [{ type: "text", text: "ok" }] }
      },
    },
  } as unknown as MCP.McpTool
  return { recibido, tool }
}

test("llamada directa: `_meta` solo para quien declara la extensión", async () => {
  for (const pide of [true, false]) {
    const c = conector(pide)
    const tool = McpCatalog.convertTool(c.tool.def, c.tool.client, undefined, undefined, turno)
    await tool.execute?.({}, { toolCallId: "call_1", messages: [] })
    expect(c.recibido).toEqual([
      { name: "start", arguments: {}, ...(pide ? { _meta: { "lazunox/turno": turno } } : {}) },
    ])
  }
})

test("Code Mode: cada llamada del programa lleva el turno que lo lanzó", async () => {
  const [si, no] = [conector(true), conector(false)]
  const scope = Effect.runSync(Scope.make())
  const layer = Layer.mergeAll(
    Layer.succeed(BackgroundJob.Service, Effect.runSync(BackgroundJob.make.pipe(Effect.provideService(Scope.Scope, scope)))),
    Layer.mock(Plugin.Service, { trigger: ((_name, _input, output) => Effect.succeed(output)) as Plugin.Interface["trigger"] }),
    Layer.mock(Truncate.Service, { output: (text: string) => Effect.succeed({ content: text, truncated: false as const }) }),
    Layer.mock(Agent.Service, { get: () => Effect.succeed({ name: "build", permission: [] } as never) }),
    Layer.mock(Session.Service, { get: () => Effect.succeed({ permission: [] } as never) }),
    Layer.mock(MCP.Service, {
      tools: () => Effect.succeed({ si_start: si.tool, no_start: no.tool }),
      clients: () => Effect.succeed({ si: {}, no: {} } as never),
    }),
  )
  await Effect.runPromise(
    CodeModeTool.pipe(
      Effect.flatMap(Tool.init),
      Effect.flatMap((tool) =>
        tool.execute(
          { code: "await tools.si.start({}); await tools.no.start({}); return 1" },
          {
            sessionID: SessionID.make("ses_1"),
            messageID: MessageID.make("msg_modelo"),
            agent: "build",
            abort: new AbortController().signal,
            callID: "call_programa",
            messages: [],
            extra: { turno: "msg_persona" },
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        ),
      ),
      Effect.provide(layer),
    ),
  )
  expect(si.recibido[0]._meta).toMatchObject({
    [McpCatalog.TURNO]: { sessionID: "ses_1", turno: "msg_persona", messageID: "msg_modelo" },
  })
  expect(no.recibido).toHaveLength(1)
  expect(no.recibido[0]._meta).toBeUndefined()
})
