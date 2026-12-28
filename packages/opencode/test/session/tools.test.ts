import { expect } from "bun:test"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Agent } from "@/agent/agent"
import { MCP } from "@/mcp"
import { Permission } from "@/permission"
import { Provider } from "@/provider/provider"
import { Session } from "@/session/session"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { SessionProcessor } from "@/session/processor"
import { candadoDe } from "@/session/paralelismo"
import { SessionTools } from "@/session/tools"
import { Tool } from "@/tool/tool"
import { ToolRegistry } from "@/tool/registry"
import { vigenciaEdicion } from "@/session/vigencia-edicion"
import { Truncate } from "@/tool/truncate"
import { Plugin } from "@/plugin"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Effect, Layer, Schema } from "effect"
import { testEffect } from "../lib/effect"

const callID = "call-test"
const sessionID = SessionID.make("ses_test")
const messageID = MessageID.ascending()
const partID = PartID.ascending()

const agent: Agent.Info = {
  name: "build",
  mode: "primary",
  options: {},
  permission: [{ permission: "*", pattern: "*", action: "allow" }],
}

const model = {
  providerID: ProviderV2.ID.make("test"),
  api: { id: "test-model" },
} as Provider.Model

function fakeMcp() {
  return MCP.Service.of({
    tools: () => Effect.succeed({}),
    clients: () => Effect.succeed({}),
  } as Partial<MCP.Interface> as MCP.Interface)
}

const fakePlugin = Plugin.Service.of({
  init: () => Effect.void,
  list: () => Effect.succeed([]),
  trigger: (_name, _input, output) => Effect.succeed(output),
} satisfies Plugin.Interface)

const fakePermission = Permission.Service.of({
  ask: () => Effect.void,
  reply: () => Effect.void,
  list: () => Effect.succeed([]),
} satisfies Permission.Interface)

const fakeTruncate = Truncate.Service.of({
  cleanup: () => Effect.void,
  write: () => Effect.succeed("output.txt"),
  output: (text: string) => Effect.succeed({ content: text, truncated: false }),
  limits: () => Effect.succeed({ maxLines: 2000, maxBytes: 50 * 1024 }),
} satisfies Truncate.Interface)

const layer = Layer.mergeAll(
  Layer.succeed(Plugin.Service, fakePlugin),
  Layer.succeed(Permission.Service, fakePermission),
  Layer.succeed(MCP.Service, fakeMcp()),
  Layer.succeed(Truncate.Service, fakeTruncate),
  RuntimeFlags.layer(),
  Layer.succeed(
    ToolRegistry.Service,
    ToolRegistry.Service.of({
      ids: () => Effect.succeed(["timing"]),
      all: () => Effect.succeed([]),
      named: () => Effect.die("unused"),
      tools: () =>
        Effect.succeed([
          {
            id: "timing",
            description: "updates metadata more than once",
            parameters: Schema.Struct({}),
            jsonSchema: { type: "object", properties: {} },
            execute: (_args, ctx) =>
              Effect.gen(function* () {
                yield* ctx.metadata({ metadata: { output: "first" } })
                yield* ctx.metadata({ metadata: { output: "second" } })
                return { title: "timing", metadata: {}, output: "done" }
              }),
          } satisfies Tool.Def,
          {
            id: "cambiar_modelo",
            description: "cambia de modelo",
            parameters: Schema.Struct({ modelo: Schema.String }),
            execute: () => Effect.die("unused"),
          } satisfies Tool.Def,
        ]),
    }),
  ),
)

const it = testEffect(layer)

it.effect("preserves running tool start time across metadata updates", () =>
  Effect.gen(function* () {
    const state: SessionV1.ToolPart = {
      id: partID,
      sessionID,
      messageID,
      type: "tool",
      tool: "timing",
      callID,
      state: {
        status: "running",
        input: {},
        time: { start: 100 },
      },
    }
    const updates: number[] = []
    const processor = {
      message: {
        id: messageID,
        sessionID,
        role: "assistant",
        parentID: MessageID.ascending(),
        agent: "build",
        mode: "build",
        path: { cwd: "/tmp", root: "/tmp" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ModelV2.ID.make("test-model"),
        providerID: ProviderV2.ID.make("test"),
        time: { created: 1 },
      } satisfies SessionV1.Assistant,
      updateToolCall: (_toolCallID, update) =>
        Effect.sync(() => {
          const next = update(state)
          state.state = next.state
          if (state.state.status === "running") updates.push(state.state.time.start)
          return state
        }),
      completeToolCall: () => Effect.void,
    } satisfies Pick<SessionProcessor.Handle, "message" | "updateToolCall" | "completeToolCall">

    const input = {
      agent,
      model,
      session: { id: sessionID, permission: [] } as unknown as Session.Info,
      processor,
      bypassAgentCheck: false,
      messages: [],
      promptOps: {} as never,
    }
    const tools = yield* SessionTools.resolve(input)
    expect(tools.cambiar_modelo).toBeDefined()
    const child = yield* SessionTools.resolve({ ...input, session: { ...input.session, parentID: SessionID.create() } })
    expect(child.cambiar_modelo).toBeUndefined()
    const execute = tools.timing.execute
    if (!execute) throw new Error("timing tool is missing execute")

    yield* Effect.promise(() =>
      execute(
        {},
        {
          toolCallId: callID,
          abortSignal: new AbortController().signal,
          messages: [],
        },
      ),
    )

    expect(updates).toEqual([100, 100])
    expect(state.state.status).toBe("running")
    if (state.state.status === "running") {
      expect(state.state.time.start).toBe(100)
    }
  }),
)

it.live("Detener permite que execute termine y conserva los ganchos de una herramienta de proyecto llamada read", () =>
  Effect.gen(function* () {
    const ctrl = new AbortController()
    const eventos: string[] = []
    const registro = yield* ToolRegistry.Service
    const tools = yield* SessionTools.resolve({
      agent,
      model,
      session: { id: sessionID, permission: [] } as unknown as Session.Info,
      processor: {
        message: { id: messageID } as SessionV1.Assistant,
        updateToolCall: () => Effect.die("unused"),
        completeToolCall: () => Effect.sync(() => void eventos.push("guardado")),
      },
      bypassAgentCheck: false,
      messages: [],
      promptOps: {} as never,
    }).pipe(
      Effect.provideService(ToolRegistry.Service, {
        ...registro,
        tools: () =>
          Effect.succeed([
            {
              id: "read",
              description: "lectura de proyecto",
              parameters: Schema.Struct({}),
              execute: () =>
                Effect.gen(function* () {
                  yield* Effect.promise(async () => ctrl.abort())
                  return { title: "read", metadata: {}, output: "listo" }
                }),
            },
          ]),
      }),
      Effect.provideService(Plugin.Service, {
        ...fakePlugin,
        trigger: (nombre, _input, output) =>
          Effect.sync(() => {
            eventos.push(nombre)
            return output
          }),
      }),
    )
    const resultado = yield* Effect.promise(() =>
      Promise.resolve(tools.read!.execute!({}, { toolCallId: callID, abortSignal: ctrl.signal, messages: [] })),
    ).pipe(Effect.timeout("2 seconds"))
    expect(resultado).toMatchObject({ output: "listo" })
    expect(eventos).toEqual(["tool.execute.before", "tool.execute.after", "guardado"])
  }),
)

for (const caso of ["escritura", "lectura", "escritura sin comprobación"] as const)
  it.live(`Detener entre la concesión del turno y su reanudación no ejecuta la herramienta: ${caso}`, () =>
    Effect.gen(function* () {
      const id = SessionID.create()
      const ctrl = new AbortController()
      const eventos: string[] = []
      const registro = yield* ToolRegistry.Service
      const clave = caso === "lectura" ? "read" : "edit"
      const tools = yield* SessionTools.resolve({
        agent,
        model,
        session: { id, permission: [] } as unknown as Session.Info,
        processor: {
          message: { id: messageID } as SessionV1.Assistant,
          updateToolCall: () => Effect.die("unused"),
          completeToolCall: () => Effect.sync(() => void eventos.push("guardado")),
          ...(caso === "escritura" ? { vigencia: vigenciaEdicion(process.cwd()) } : {}),
          alEjecutar: () => {
            eventos.push("reloj")
            return undefined
          },
        },
        bypassAgentCheck: false,
        messages: [],
        promptOps: {} as never,
      }).pipe(
        Effect.provideService(ToolRegistry.Service, {
          ...registro,
          tools: () =>
            Effect.succeed([
              {
                id: clave,
                description: "de proyecto",
                parameters: Schema.Struct({}),
                execute: () =>
                  Effect.sync(() => {
                    eventos.push("cuerpo")
                    return { title: "", metadata: {}, output: "hecho" }
                  }),
              },
            ] satisfies Tool.Def[]),
        }),
        Effect.provideService(Plugin.Service, {
          ...fakePlugin,
          trigger: (nombre, _entrada, salida) =>
            Effect.sync(() => {
              eventos.push(nombre)
              return salida
            }),
        }),
      )
      const candado = candadoDe(id)
      const soltar = yield* Effect.promise(() => candado.adquirir("escritura"))
      const llamada = Promise.resolve(
        tools[clave].execute!({}, { toolCallId: callID, abortSignal: ctrl.signal, messages: [] }),
      ).then(
        () => "terminó",
        () => "rechazada",
      )
      expect(candado.estado.esperando).toBe(1)
      // La concesión es inmediata; quien esperaba no se reanuda hasta la siguiente microtarea.
      soltar()
      expect(candado.estado.esperando).toBe(0)
      ctrl.abort()
      expect(yield* Effect.promise(() => llamada)).toBe("rechazada")
      expect(eventos).toEqual([])
      expect(candado.estado).toEqual({ lectores: 0, escritor: false, esperando: 0 })

      // El turno siguiente no queda bloqueado.
      const libre = { toolCallId: "otra", abortSignal: new AbortController().signal, messages: [] }
      yield* Effect.promise(async () => tools[clave].execute!({}, libre))
      expect(eventos).toContain("cuerpo")
    }),
  )
