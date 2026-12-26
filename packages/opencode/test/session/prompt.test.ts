import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { eq } from "drizzle-orm"
import { EventV2Bridge } from "@/event-v2-bridge"
import { expect } from "bun:test"
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Layer, Stream } from "effect"
import { LLMEvent } from "@opencode-ai/llm"
import path from "path"
import { fileURLToPath } from "url"
import { NamedError } from "@opencode-ai/core/util/error"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { BackgroundJob } from "@/background/job"
import { Command } from "../../src/command"
import { Config } from "@/config/config"
import { LSP } from "@/lsp/lsp"
import { MCP } from "../../src/mcp"
import { Permission } from "../../src/permission"
import { PermissionReview } from "../../src/permission/review"
import { Plugin } from "../../src/plugin"
import { Provider as ProviderSvc } from "@/provider/provider"
import { Env } from "../../src/env"
import { Git } from "../../src/git"
import { Image } from "../../src/image/image"

import { Question } from "../../src/question"
import { Todo } from "../../src/session/todo"
import { Session } from "@/session/session"
import { SessionMessageTable } from "@opencode-ai/core/session/sql"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { SessionCompaction } from "../../src/session/compaction"
import { PausaCompactacion } from "../../src/session/pausa-compactacion"
import { SessionSummary } from "../../src/session/summary"
import { Instruction } from "../../src/session/instruction"
import { SessionProcessor } from "../../src/session/processor"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionRevert } from "../../src/session/revert"
import { SessionRunState } from "../../src/session/run-state"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { Skill } from "../../src/skill"
import { SystemPrompt } from "../../src/session/system"
import { Shell } from "@opencode-ai/core/shell"
import { Snapshot } from "../../src/snapshot"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Format } from "../../src/format"
import { TestInstance } from "../fixture/fixture"
import { Continuidad } from "../../src/session/continuidad"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"
import { httpError, reply, TestLLMServer } from "../lib/llm-server"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { LocationServiceMap, locationServiceMapLayer } from "@opencode-ai/core/location-services"

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
  }),
)

const ref = {
  providerID: ProviderV2.ID.make("test"),
  modelID: ModelV2.ID.make("test-model"),
}

function withSh<A, E, R>(fx: () => Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const prev = process.env.SHELL
      process.env.SHELL = "/bin/sh"
      Shell.preferred.reset()
      return prev
    }),
    () => fx(),
    (prev) =>
      Effect.sync(() => {
        if (prev === undefined) delete process.env.SHELL
        else process.env.SHELL = prev
        Shell.preferred.reset()
      }),
  )
}

function toolPart(parts: SessionV1.Part[]) {
  return parts.find((part): part is SessionV1.ToolPart => part.type === "tool")
}

type CompletedToolPart = SessionV1.ToolPart & { state: SessionV1.ToolStateCompleted }
type ErrorToolPart = SessionV1.ToolPart & { state: SessionV1.ToolStateError }

function completedTool(parts: SessionV1.Part[]) {
  const part = toolPart(parts)
  expect(part?.state.status).toBe("completed")
  return part?.state.status === "completed" ? (part as CompletedToolPart) : undefined
}

function errorTool(parts: SessionV1.Part[]) {
  const part = toolPart(parts)
  expect(part?.state.status).toBe("error")
  return part?.state.status === "error" ? (part as ErrorToolPart) : undefined
}

function makeMcp(instructions: MCP.ServerInstructions[] = []) {
  return Layer.succeed(
    MCP.Service,
    MCP.Service.of({
      status: () => Effect.succeed({}),
      clients: () => Effect.succeed({}),
      instructions: () => Effect.succeed(instructions),
      tools: () => Effect.succeed({}),
      prompts: () => Effect.succeed({}),
      resources: () => Effect.succeed({}),
      resourceTemplates: () => Effect.succeed({}),
      add: () => Effect.succeed({ status: { status: "disabled" as const } }),
      connect: () => Effect.void,
      disconnect: () => Effect.void,
      getPrompt: () => Effect.succeed(undefined),
      readResource: () => Effect.succeed(undefined),
      startAuth: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
      authenticate: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
      finishAuth: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
      removeAuth: () => Effect.void,
      supportsOAuth: () => Effect.succeed(false),
      hasStoredTokens: () => Effect.succeed(false),
      getAuthStatus: () => Effect.succeed("not_authenticated" as const),
    }),
  )
}

const lsp = Layer.succeed(
  LSP.Service,
  LSP.Service.of({
    init: () => Effect.void,
    status: () => Effect.succeed([]),
    hasClients: () => Effect.succeed(false),
    touchFile: () => Effect.void,
    diagnostics: () => Effect.succeed({}),
    hover: () => Effect.succeed(undefined),
    definition: () => Effect.succeed([]),
    references: () => Effect.succeed([]),
    implementation: () => Effect.succeed([]),
    documentSymbol: () => Effect.succeed([]),
    workspaceSymbol: () => Effect.succeed([]),
    prepareCallHierarchy: () => Effect.succeed([]),
    incomingCalls: () => Effect.succeed([]),
    outgoingCalls: () => Effect.succeed([]),
  }),
)

const processorCreateStarted: Array<() => void> = []
const blockingProcessor = Layer.succeed(
  SessionProcessor.Service,
  SessionProcessor.Service.of({
    create: () => Effect.sync(() => processorCreateStarted.shift()?.()).pipe(Effect.andThen(Effect.never)),
  }),
)

const runtimeFlags = RuntimeFlags.layer({ experimentalEventSystem: true })

const testLLMServerNode = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })

const promptRoot = LayerNode.group([
  SessionPrompt.node,
  PausaCompactacion.node,
  Session.node,
  SessionProjector.node,
  MessageV2.node,
  Snapshot.node,
  LLM.node,
  Env.node,
  AgentSvc.node,
  Command.node,
  Permission.node,
  Plugin.node,
  Config.node,
  ProviderSvc.node,
  LSP.node,
  MCP.node,
  FSUtil.node,
  BackgroundJob.node,
  SessionStatus.node,
  SessionRunState.node,
  Database.node,
  EventV2Bridge.node,
  Question.node,
  Todo.node,
  ToolRegistry.node,
  Skill.node,
  Git.node,
  Ripgrep.node,
  Format.node,
  Truncate.node,
  SessionProcessor.node,
  Image.node,
  SessionCompaction.node,
  SessionRevert.node,
  Instruction.node,
  SystemPrompt.node,
  CrossSpawnSpawner.node,
  RuntimeFlags.node,
])

function makePrompt(input?: { mcpInstructions?: MCP.ServerInstructions[]; processor?: "blocking"; llm?: LLM.Interface }) {
  const replacements = [
    [SessionSummary.node, summary],
    [LSP.node, lsp],
    [MCP.node, makeMcp(input?.mcpInstructions)],
    [RuntimeFlags.node, runtimeFlags],
  ] as const
  if (input?.processor === "blocking") {
    return LayerNode.compile(promptRoot, [...replacements, [SessionProcessor.node, blockingProcessor]])
  }
  if (input?.llm) return LayerNode.compile(promptRoot, [...replacements, [LLM.node, Layer.succeed(LLM.Service, input.llm)]])
  return LayerNode.compile(promptRoot, replacements)
}

function makeHttp(input?: { mcpInstructions?: MCP.ServerInstructions[]; processor?: "blocking" }) {
  const root = LayerNode.group([promptRoot, testLLMServerNode])
  const replacements = [
    [SessionSummary.node, summary],
    [LSP.node, lsp],
    [MCP.node, makeMcp(input?.mcpInstructions)],
    [RuntimeFlags.node, runtimeFlags],
  ] as const
  if (input?.processor === "blocking") {
    return LayerNode.compile(root, [...replacements, [SessionProcessor.node, blockingProcessor]])
  }
  return LayerNode.compile(root, replacements)
}

function makeHttpNoLLMServer(input?: { mcpInstructions?: MCP.ServerInstructions[]; processor?: "blocking" }) {
  return makePrompt(input)
}

const it = testEffect(makeHttp())
const noLLMServer = testEffect(makeHttpNoLLMServer())
const raceNoLLMServer = testEffect(makeHttpNoLLMServer({ processor: "blocking" }))
const withMcpInstructions = testEffect(
  makeHttp({
    mcpInstructions: [
      {
        name: "guide-server",
        instructions: "Use lookup before mutate.",
        tools: ["guide-server_lookup"],
      },
    ],
  }),
)
const unix = process.platform !== "win32" ? it.instance : it.instance.skip
const unixNoLLMServer = process.platform !== "win32" ? noLLMServer.instance : noLLMServer.instance.skip

// Config that registers a custom "test" provider with a "test-model" model
// so provider model lookup succeeds inside the loop.
const cfg = {
  provider: {
    test: {
      name: "Test",
      id: "test",
      env: [],
      npm: "@ai-sdk/openai-compatible",
      models: {
        "test-model": {
          id: "test-model",
          name: "Test Model",
          attachment: false,
          reasoning: false,
          temperature: false,
          tool_call: true,
          release_date: "2025-01-01",
          limit: { context: 100000, output: 10000 },
          cost: { input: 0, output: 0 },
          options: {},
        },
      },
      options: {
        apiKey: "test-key",
        baseURL: "http://localhost:1/v1",
      },
    },
  },
}

function providerCfg(url: string) {
  return {
    ...cfg,
    provider: {
      ...cfg.provider,
      test: {
        ...cfg.provider.test,
        options: {
          ...cfg.provider.test.options,
          baseURL: url,
        },
      },
    },
  }
}

function quotaProviderCfg(url: string) {
  const config = providerCfg(url)
  return {
    ...config,
    provider: {
      ...config.provider,
      otro: {
        ...config.provider.test,
        id: "otro",
        models: { bueno: { ...cfg.provider.test.models["test-model"], id: "bueno" } },
      },
    },
  }
}

const writeText = Effect.fn("test.writeText")(function* (file: string, text: string) {
  const fs = yield* FSUtil.Service
  yield* fs.writeWithDirs(file, text)
})

const writeConfig = Effect.fn("test.writeConfig")(function* (dir: string, config: Partial<ConfigV1.Info>) {
  yield* writeText(
    path.join(dir, "opencode.json"),
    JSON.stringify({ $schema: "https://opencode.ai/config.json", ...config }),
  )
})

const useServerConfig = Effect.fn("test.useServerConfig")(function* (config: (url: string) => Partial<ConfigV1.Info>) {
  const { directory: dir } = yield* TestInstance
  const llm = yield* TestLLMServer
  yield* writeConfig(dir, config(llm.url))
  return { dir, llm }
})

// Wait for a session's runner to enter a busy state. SessionStatus is flipped
// inside Runner.startShell's serialized transition, so cancel can't no-op once
// we observe it.
const waitForBusy = (sessionID: SessionID, duration: Duration.Input = "2 seconds") =>
  pollWithTimeout(
    Effect.gen(function* () {
      const status = yield* SessionStatus.Service
      const s = yield* status.get(sessionID)
      return s.type === "busy" ? (true as const) : undefined
    }),
    `session ${sessionID} never became busy`,
    duration,
  )

const hasBash = Effect.sync(() => Bun.which("bash") !== null)

const deferredAsPromise = <A>(deferred: Deferred.Deferred<A>): PromiseLike<A> => ({
  then: (onfulfilled, onrejected) => {
    Effect.runFork(
      Deferred.await(deferred).pipe(
        Effect.match({
          onFailure: (error) => {
            onrejected?.(error)
          },
          onSuccess: (value) => {
            onfulfilled?.(value)
          },
        }),
      ),
    )
    return deferredAsPromise(deferred) as PromiseLike<never>
  },
})

function defer<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const succeedVoid = (deferred: Deferred.Deferred<void>) => {
  Effect.runSync(Deferred.succeed(deferred, void 0).pipe(Effect.ignore))
}

const user = Effect.fn("test.user")(function* (sessionID: SessionID, text: string) {
  const session = yield* Session.Service
  const msg = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: msg.id,
    sessionID,
    type: "text",
    text,
  })
  return msg
})

const seed = Effect.fn("test.seed")(function* (sessionID: SessionID, opts?: { finish?: string }) {
  const session = yield* Session.Service
  const msg = yield* user(sessionID, "hello")
  const assistant: SessionV1.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    parentID: msg.id,
    sessionID,
    mode: "build",
    agent: "build",
    cost: 0,
    path: { cwd: "/tmp", root: "/tmp" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    time: { created: Date.now() },
    ...(opts?.finish ? { finish: opts.finish } : {}),
  }
  yield* session.updateMessage(assistant)
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: assistant.id,
    sessionID,
    type: "text",
    text: "hi there",
  })
  return { user: msg, assistant }
})

const addSubtask = (sessionID: SessionID, messageID: MessageID, model = ref) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    yield* session.updatePart({
      id: PartID.ascending(),
      messageID,
      sessionID,
      type: "subtask",
      prompt: "look into the cache key path",
      description: "inspect bug",
      agent: "general",
      model,
    })
  })

const boot = Effect.fn("test.boot")(function* (input?: { title?: string }) {
  const config = yield* Config.Service
  const prompt = yield* SessionPrompt.Service
  const run = yield* SessionRunState.Service
  const sessions = yield* Session.Service
  yield* config.get()
  const chat = yield* sessions.create(input ?? { title: "Pinned" })
  return { prompt, run, sessions, chat }
})

// Loop semantics

it.instance("cambiar_modelo continúa el turno, conserva el agente y publica el evento", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => {
      const config = providerCfg(url)
      return {
        ...config,
        provider: {
          test: {
            ...config.provider.test,
            models: {
              ...config.provider.test.models,
              "fable-5.2": { ...cfg.provider.test.models["test-model"], id: "fable-5.2", name: "Fable 5.2" },
            },
          },
        },
      }
    })
    const { prompt, sessions, chat } = yield* boot()
    const events = yield* EventV2Bridge.Service
    const cambios: unknown[] = []
    const unsubscribe = yield* events.listen((event) =>
      Effect.sync(() => {
        if (event.type === "session.modelo.cambiado") cambios.push(event.data)
      }),
    )
    yield* Effect.addFinalizer(() => unsubscribe)
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      model: ref,
      noReply: true,
      parts: [{ type: "text", text: "Sigue con FÁBLE" }],
    })
    yield* llm.tool("cambiar_modelo", { modelo: "Fable" })
    yield* llm.text("Sigo con el nuevo modelo")
    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.role).toBe("assistant")
    if (result.info.role !== "assistant") throw new Error("Expected assistant")
    expect(result.info.modelID).toBe(ModelV2.ID.make("fable-5.2"))
    expect(result.info.agent).toBe("build")
    expect((yield* llm.hits).map((hit) => hit.body.model)).toEqual(["test-model", "fable-5.2"])
    expect(JSON.stringify((yield* llm.hits)[1].body)).toContain(
      "Sigue con el pedido original de la persona. El modelo del chat no cambia al encargar trabajos a otros modelos.",
    )
    expect(JSON.stringify((yield* llm.hits)[1].body)).toContain("usa task con modelo: A")
    expect(JSON.stringify((yield* llm.hits)[1].body)).not.toContain("cámbiate con cambiar_modelo cuando llegues")
    expect(cambios).toEqual([
      {
        sessionID: chat.id,
        anterior: ref,
        nuevo: { providerID: ref.providerID, modelID: "fable-5.2" },
        motivo: "La persona pidió seguir con Fable 5.2",
      },
    ])
    expect((yield* sessions.get(chat.id)).model?.id).toBe(ModelV2.ID.make("fable-5.2"))
    const messages = yield* sessions.messages({ sessionID: chat.id })
    expect(
      messages.some(
        (m) =>
          m.info.role === "user" &&
          m.info.model.modelID === "fable-5.2" &&
          m.parts.some((p) => p.type === "text" && p.synthetic),
      ),
    ).toBe(true)
  }),
)

noLLMServer.instance(
  "loop exits immediately when last assistant has stop finish",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* seed(chat.id, { finish: "stop" })

      const result = yield* prompt.loop({ sessionID: chat.id })
      expect(result.info.role).toBe("assistant")
      if (result.info.role === "assistant") expect(result.info.finish).toBe("stop")
    }),
  { config: cfg },
)

noLLMServer.instance(
  "loop exits for a completed parent turn with nonmonotonic message IDs",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      const userID = MessageID.make("msg_z_user")
      const assistantID = MessageID.make("msg_a_assistant")
      yield* sessions.updateMessage({
        id: userID,
        role: "user",
        sessionID: chat.id,
        agent: "build",
        model: ref,
        time: { created: 100 },
      })
      yield* sessions.updateMessage({
        id: assistantID,
        role: "assistant",
        parentID: userID,
        sessionID: chat.id,
        mode: "build",
        agent: "build",
        cost: 0,
        path: { cwd: "/tmp", root: "/tmp" },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ref.modelID,
        providerID: ref.providerID,
        time: { created: 200, completed: 201 },
        finish: "stop",
      })

      const result = yield* prompt.loop({ sessionID: chat.id })

      expect(result.info.id).toBe(assistantID)
    }),
  { config: cfg },
)

it.instance("loop exits without an LLM request for interrupted orphan tool calls", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const seeded = yield* seed(chat.id, { finish: "stop" })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: seeded.assistant.id,
      sessionID: chat.id,
      type: "tool",
      callID: "interrupted-call",
      tool: "edit",
      state: {
        status: "error",
        input: {},
        error: "Tool execution aborted",
        metadata: { interrupted: true },
        time: { start: 1, end: 2 },
      },
    })

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.id).toBe(seeded.assistant.id)
    expect(yield* llm.hits).toHaveLength(0)
  }),
)

it.instance("a short free request uses one model call including the automatic title", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({})
    const text = "Revisa mi proyecto"
    yield* user(chat.id, text)
    yield* llm.text("Listo")
    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.parts.some((part) => part.type === "text" && part.text === "Listo")).toBe(true)
    expect((yield* sessions.get(chat.id)).title).toBe(text)
    expect(yield* llm.calls).toBe(1)
  }),
)

const savedTitle = (id: SessionID) =>
  pollWithTimeout(
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const title = (yield* sessions.get(id)).title
      return Session.isDefaultTitle(title) ? undefined : title
    }),
    "the title was not saved",
  )

for (const sample of ["local title", "ignored note", "chosen title"]) {
  it.instance(`a short paid request only calls the selected model (${sample})`, () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(freeConfig)
      const preset = sample === "chosen title" ? "Título elegido" : undefined
      const { prompt, chat } = yield* boot(preset ? { title: preset } : {})
      const text = "Revisa mi proyecto"
      yield* llm.text("Listo")
      const result = yield* prompt.prompt({
        sessionID: chat.id,
        model: { ...ref, modelID: ModelV2.ID.make("paid") },
        parts: [
          ...(sample === "ignored note" ? [{ type: "text" as const, text: "Nota privada", ignored: true }] : []),
          { type: "text", text },
        ],
      })
      expect(result.parts.some((part) => part.type === "text" && part.text === "Listo")).toBe(true)
      expect(yield* savedTitle(chat.id)).toBe(preset ?? text)
      const hits = yield* llm.hits
      expect(hits.map((hit) => hit.body.model)).toEqual(["paid"])
      expect(JSON.stringify(hits[0].body)).toContain("Respect the user's requested output format")
    }),
  )
}

for (const [reason, options, text, auxiliary] of [
  ["title agent", { agent: { title: { model: "test/other" } } }, "Revisa mi proyecto", "other"],
  ["small model", { small_model: "test/other" }, "Revisa mi proyecto", "other"],
  ["provider preference", { small_model_por_servicio: { test: "test/other" } }, "Revisa mi proyecto", "other"],
  ["sensitive text", {}, "Revisa mi clave privada", "paid"],
] as const) {
  it.instance(`a paid request keeps remote title generation for ${reason}`, () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig((url) => ({ ...freeConfig(url), ...options }))
      const { prompt, chat } = yield* boot({})
      const isTitle = (hit: { body: unknown }) => JSON.stringify(hit.body).includes("Return it inside <title>")
      yield* llm.textMatch(isTitle, "<title>Resumen</title>")
      yield* llm.text("Listo")
      yield* prompt.prompt({
        sessionID: chat.id,
        model: { ...ref, modelID: ModelV2.ID.make("paid") },
        parts: [{ type: "text", text }],
      })
      expect(yield* savedTitle(chat.id)).toBe("Resumen")
      const hits = yield* llm.hits
      expect(hits).toHaveLength(2)
      expect(hits.find(isTitle)?.body.model).toBe(auxiliary)
      expect(JSON.stringify(hits.find(isTitle)?.body)).not.toContain("Respect the user's requested output format")
      expect(hits.find((hit) => !isTitle(hit))?.body.model).toBe("paid")
    }),
  )
}

it.instance("an empty reply and a plan closure each keep one outstanding title per session", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, sessions, chat } = yield* boot({})
    const other = yield* sessions.create({})
    const gate = defer<void>()
    yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
    const isTitle = (hit: { body: unknown }) => JSON.stringify(hit.body).includes("Return it inside <title>")
    yield* llm.pushMatch(
      isTitle,
      ...Array.from({ length: 4 }, () => reply().wait(gate.promise).text("<title>Plan del día</title>").stop()),
    )

    // Hold both title streams until the main turns have finished, including their automatic continuations.
    yield* user(chat.id, "Consulta A\nResponde en una línea.")
    yield* llm.text(" ")
    yield* llm.text("Respuesta A")
    const answer = yield* prompt.loop({ sessionID: chat.id })
    expect(answer.parts.some((p) => p.type === "text" && p.text === "Respuesta A")).toBe(true)

    yield* user(other.id, "Consulta B\nOrganiza el día.")
    const todos = yield* Todo.Service
    const task = { content: "Organizar el día", priority: "medium", status: "in_progress" }
    yield* todos.update({ sessionID: other.id, todos: [task] })
    yield* llm.text("Respuesta B")
    yield* llm.tool("todowrite", { todos: [{ ...task, status: "completed" }] })
    yield* prompt.loop({ sessionID: other.id })
    expect((yield* todos.get(other.id))[0]?.status).toBe("completed")

    yield* sessions.setTitle({ sessionID: chat.id, title: "Título manual" })
    gate.resolve()
    expect(yield* savedTitle(other.id)).toBe("Plan del día")
    expect((yield* sessions.get(chat.id)).title).toBe("Título manual")
    const hits = yield* llm.hits
    const titles = hits.filter(isTitle)
    expect(hits.length - titles.length).toBe(4)
    expect(titles).toHaveLength(2)
    for (const text of ["Consulta A", "Consulta B"])
      expect(titles.filter((hit) => JSON.stringify(hit.body).includes(text))).toHaveLength(1)
  }),
)

it.instance("loop calls LLM and returns assistant message", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.text("world")

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.role).toBe("assistant")
    const parts = result.parts.filter((p) => p.type === "text")
    expect(parts.some((p) => p.type === "text" && p.text === "world")).toBe(true)
    expect(yield* llm.hits).toHaveLength(1)
  }),
)
;[
  {
    name: "insufficient_quota",
    body: {
      error: { message: "You exceeded your current quota, please check billing details.", type: "insufficient_quota" },
    },
  },
  { name: "generic long retry", body: { error: { message: "Request rejected" } } },
  {
    name: "Gemini daily quota",
    body: { error: { message: "RESOURCE_EXHAUSTED: GenerateRequestsPerDayPerProjectPerModel-FreeTier" } },
  },
  { name: "FreeUsageLimitError", body: { error: { message: "Free usage exceeded", type: "FreeUsageLimitError" } } },
  {
    name: "GoUsageLimitError",
    body: {
      error: { message: "Subscription quota exceeded", type: "GoUsageLimitError" },
      metadata: { workspace: "wrk_test", limitName: "monthly" },
    },
  },
].forEach((scenario) => {
  it.instance(`quota recovery: ${scenario.name} ends immediately and another provider answers`, () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(quotaProviderCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.push(httpError(429, scenario.body, { "retry-after": "3600" }))
      const failed = yield* prompt
        .prompt({
          sessionID: chat.id,
          model: ref,
          parts: [{ type: "text", text: "hola" }],
        })
        .pipe(Effect.timeout("5 seconds"))
      expect(failed.info.role).toBe("assistant")
      if (failed.info.role !== "assistant") throw new Error("expected assistant")
      expect(failed.info.error?.name).toBe("APIError")
      if (failed.info.error?.name !== "APIError") throw new Error("expected APIError")
      expect(failed.info.error.data.isRetryable).toBe(false)
      if (scenario.name === "generic long retry") {
        expect(failed.info.error.data.message).toContain("Request rejected")
        expect(failed.info.error.data.message).toContain("exceeds 60 seconds")
        expect(failed.info.error.data.message).toContain("Retry after")
      }
      if (scenario.name === "FreeUsageLimitError") expect(failed.info.error.data.action?.reason).toBe("free_tier_limit")
      if (scenario.name === "GoUsageLimitError")
        expect(failed.info.error.data.action?.reason).toBe("account_rate_limit")
      expect(yield* status.get(chat.id)).toEqual({ type: "idle" })
      expect(yield* llm.calls).toBe(1)
      const stored = (yield* sessions.messages({ sessionID: chat.id })).find(
        (message) => message.info.id === failed.info.id,
      )
      expect(stored?.info).toEqual(failed.info)
      yield* llm.text("funciono")
      const answered = yield* prompt
        .prompt({
          sessionID: chat.id,
          model: { providerID: ProviderV2.ID.make("otro"), modelID: ModelV2.ID.make("bueno") },
          parts: [{ type: "text", text: "sigue" }],
        })
        .pipe(Effect.timeout("5 seconds"))
      expect(answered.info).toMatchObject({ role: "assistant", providerID: "otro", modelID: "bueno" })
      expect(answered.parts.some((part) => part.type === "text" && part.text === "funciono")).toBe(true)
      expect(yield* status.get(chat.id)).toEqual({ type: "idle" })
      expect(yield* llm.calls).toBe(2)
    }),
  )
})

it.instance("quota recovery: a 2 second transient limit still retries", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const status = yield* SessionStatus.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.push(
      httpError(429, { error: { message: "Too many requests" } }, { "retry-after": "2" }),
      reply().text("reintentado").stop(),
    )
    const started = Date.now()
    const fiber = yield* prompt
      .prompt({ sessionID: chat.id, model: ref, parts: [{ type: "text", text: "hola" }] })
      .pipe(Effect.forkChild)
    const retry = yield* pollWithTimeout(
      status.get(chat.id).pipe(Effect.map((value) => (value.type === "retry" ? value : undefined))),
      "never entered retry",
      "5 seconds",
    )
    expect(retry.attempt).toBe(1)
    const result = yield* Fiber.join(fiber).pipe(Effect.timeout("5 seconds"))
    expect(Date.now() - started).toBeGreaterThanOrEqual(1900)
    expect(result.parts.some((part) => part.type === "text" && part.text === "reintentado")).toBe(true)
    expect(yield* llm.calls).toBe(2)
    expect(yield* status.get(chat.id)).toEqual({ type: "idle" })
  }),
)

it.instance("quota recovery: a new prompt interrupts retry and uses its own model", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(quotaProviderCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const status = yield* SessionStatus.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.push(httpError(429, { error: { message: "Too many requests" } }, { "retry-after": "60" }))
    const first = yield* prompt
      .prompt({ sessionID: chat.id, model: ref, parts: [{ type: "text", text: "hola" }] })
      .pipe(Effect.forkChild)
    yield* pollWithTimeout(
      status.get(chat.id).pipe(Effect.map((value) => (value.type === "retry" ? true : undefined))),
      "never entered retry",
      "5 seconds",
    )
    yield* llm.text("nuevo modelo")
    const result = yield* prompt
      .prompt({
        sessionID: chat.id,
        model: { providerID: ProviderV2.ID.make("otro"), modelID: ModelV2.ID.make("bueno") },
        parts: [{ type: "text", text: "sigue" }],
      })
      .pipe(Effect.timeout("5 seconds"))
    yield* Fiber.join(first)
    expect(result.info).toMatchObject({ role: "assistant", providerID: "otro", modelID: "bueno" })
    expect(result.parts.some((part) => part.type === "text" && part.text === "nuevo modelo")).toBe(true)
    expect(yield* llm.calls).toBe(2)
    expect(yield* status.get(chat.id)).toEqual({ type: "idle" })
  }),
)

it.instance("quota recovery: configured free fallback still precedes the terminal quota error", () =>
  Effect.gen(function* () {
    const previous = process.env.OPENCODE_CONFIG_CONTENT
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
          respaldo: { modelos: ["otro/bueno"], otro_proveedor: true },
        })
      }),
      () =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.OPENCODE_CONFIG_CONTENT
          else process.env.OPENCODE_CONFIG_CONTENT = previous
        }),
    )
    const { llm } = yield* useServerConfig(quotaProviderCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const status = yield* SessionStatus.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.push(
      httpError(
        429,
        { error: { message: "You exceeded your current quota", type: "insufficient_quota" } },
        { "retry-after": "3600" },
      ),
      reply().text("respaldo responde").stop(),
    )
    const result = yield* prompt
      .prompt({ sessionID: chat.id, model: ref, parts: [{ type: "text", text: "hola" }] })
      .pipe(Effect.timeout("5 seconds"))
    expect(result.info).toMatchObject({ role: "assistant", providerID: "otro", modelID: "bueno" })
    if (result.info.role === "assistant") expect(result.info.error).toBeUndefined()
    expect(result.parts.some((part) => part.type === "text" && part.text === "respaldo responde")).toBe(true)
    expect(result.parts.some((part) => part.type === "text" && part.metadata?.lazunox_respaldo)).toBe(true)
    expect((yield* llm.inputs).map((input) => input.model)).toEqual(["test-model", "bueno"])
    expect(yield* status.get(chat.id)).toEqual({ type: "idle" })
  }),
)

noLLMServer.instance("retry interruption releases the session runner without waiting for the provider", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const run = yield* SessionRunState.Service
    const status = yield* SessionStatus.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const interrupted = { info: yield* user(chat.id, "hola"), parts: [] }
    const ready = yield* Deferred.make<void>()
    const first = yield* run
      .ensureRunning(
        chat.id,
        Effect.succeed(interrupted),
        Effect.gen(function* () {
          yield* status.set(chat.id, {
            type: "retry",
            attempt: 1,
            message: "Too many requests",
            next: Date.now() + 60_000,
          })
          yield* Deferred.succeed(ready, undefined)
          return yield* Effect.never
        }),
      )
      .pipe(Effect.forkChild)
    yield* Deferred.await(ready)
    yield* run.interruptRetry(chat.id).pipe(Effect.timeout("1 second"))
    expect(yield* Fiber.join(first)).toEqual(interrupted)
    expect(yield* status.get(chat.id)).toEqual({ type: "idle" })
    const resumed = { info: yield* user(chat.id, "sigue"), parts: [] }
    expect(yield* run.ensureRunning(chat.id, Effect.succeed(interrupted), Effect.succeed(resumed))).toEqual(resumed)
    expect(yield* status.get(chat.id)).toEqual({ type: "idle" })
  }),
)

noLLMServer.instance("retry interruption leaves an active provider turn running and missing sessions idle", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const run = yield* SessionRunState.Service
    const status = yield* SessionStatus.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* run.interruptRetry(chat.id)
    expect(yield* status.get(chat.id)).toEqual({ type: "idle" })
    const result = { info: yield* user(chat.id, "hola"), parts: [] }
    const ready = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const first = yield* run
      .ensureRunning(
        chat.id,
        Effect.die("busy work must not be interrupted"),
        Effect.gen(function* () {
          yield* status.set(chat.id, { type: "busy" })
          yield* Deferred.succeed(ready, undefined)
          yield* Deferred.await(release)
          return result
        }),
      )
      .pipe(Effect.forkChild)
    yield* Deferred.await(ready)
    yield* run.interruptRetry(chat.id)
    expect(yield* status.get(chat.id)).toEqual({ type: "busy" })
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(first)).toEqual(result)
    expect(yield* status.get(chat.id)).toEqual({ type: "idle" })
  }),
)

withMcpInstructions.instance(
  "loop includes MCP instructions in model system context",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* awaitWithTimeout(llm.wait(1), "timed out waiting for MCP instruction request", "10 seconds")

      const hits = yield* llm.hits
      const body = JSON.stringify(hits[0]?.body)
      expect(body).toContain('<server name=\\"guide-server\\">')
      expect(body).toContain("Use lookup before mutate.")
      yield* Fiber.interrupt(fiber)
    }),
  15_000,
)

it.instance("legacy prompt emits message events without session.next events", () =>
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      agent: "plan",
      model: { providerID: ProviderV2.ID.make("old"), id: ModelV2.ID.make("old-model") },
    })
    const seen: string[] = []
    const off = yield* events.listen((event) => {
      seen.push(event.type)
      return Effect.void
    })

    const first = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      model: ref,
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    const second = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "again" }],
    })
    yield* off

    expect(first.info.role).toBe("user")
    expect(second.info.role).toBe("user")
    if (first.info.role === "user" && second.info.role === "user") {
      expect(first.info.model).toEqual(ref)
      expect(second.info.model).toEqual(ref)
    }
    expect(yield* sessions.get(chat.id)).toMatchObject({
      agent: "build",
      model: { providerID: ref.providerID, id: ref.modelID },
    })
    expect(seen).toContain(Session.Event.Updated.type)
    expect(seen).toContain(MessageV2.Event.Updated.type)
    expect(seen).toContain(MessageV2.Event.PartUpdated.type)
    expect(seen.filter((type) => type.startsWith("session.next."))).toEqual([])
  }),
)

it.instance("loop surfaces content-filter finishes as session errors", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const events = yield* EventV2Bridge.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const errors: NonNullable<SessionV1.Assistant["error"]>[] = []
    const expected = {
      name: "ContentFilterError",
      data: { message: "The response was blocked by the provider's content filter" },
    } satisfies NonNullable<SessionV1.Assistant["error"]>
    const off = yield* events.listen((event) => {
      if (event.type !== Session.Event.Error.type) return Effect.void
      const data = event.data as typeof Session.Event.Error.data.Type
      if (data.sessionID === chat.id && data.error) errors.push(data.error)
      return Effect.void
    })

    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply().text("partial response").contentFilter())

    const result = yield* prompt.loop({ sessionID: chat.id })
    const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: result.info.id })
    yield* off

    expect(yield* llm.hits).toHaveLength(1)
    expect(result.info.role).toBe("assistant")
    expect(stored.info.role).toBe("assistant")
    if (result.info.role === "assistant" && stored.info.role === "assistant") {
      expect(result.info.finish).toBe("content-filter")
      expect(result.info.error).toEqual(expected)
      expect(stored.info.error).toEqual(result.info.error)
      expect(errors).toContainEqual(expected)
    }
    expect(result.parts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "text", text: "partial response" })]),
    )
  }),
)

it.instance("loop preserves the active request through automatic compaction after a tool and a provider overflow", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Long session",
      permission: [{ permission: "glob", pattern: "*", action: "allow" }],
    })
    yield* writeText(path.join(dir, "test-continuity-734.txt"), "probe")
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      system: "preserve-instruction-734",
      noReply: true,
      parts: [{ type: "text", text: "Find all text files." }],
    })
    yield* llm.tool("glob", { pattern: "*.txt" })
    yield* llm.error(413, { error: { message: "request entity too large" } })
    yield* llm.text("summary-734: files found, report the result")
    yield* llm.text("continued-734")

    const result = yield* prompt.loop({ sessionID: chat.id })
    const hits = yield* llm.hits
    expect(hits).toHaveLength(4)
    expect(JSON.stringify(hits[2].body)).toContain("test-continuity-734.txt")
    expect(JSON.stringify(hits[2].body)).not.toContain("preserve-instruction-734")
    expect(JSON.stringify(hits[3].body)).toContain("preserve-instruction-734")
    expect(JSON.stringify(hits[3].body)).toContain("summary-734")
    expect(result.parts.some((p) => p.type === "text" && p.text === "continued-734")).toBe(true)
    const rows = yield* sessions.messages({ sessionID: chat.id })
    expect(rows.flatMap((m) => m.parts).filter((p) => p.type === "tool")).toHaveLength(1)
    expect(rows.flatMap((m) => m.parts).some((p) => p.type === "compaction" && p.auto)).toBe(true)
  }),
)

it.instance("a full context after a final answer waits for the next request before compacting", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      compaction: { auto: true, tail_turns: 0 },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Full context at stop" })
    const send = (text: string) =>
      prompt.prompt({ sessionID: chat.id, model: ref, agent: "build", parts: [{ type: "text", text }] })
    yield* llm.text("first-final-answer", { usage: { input: 95_000, output: 50 } })
    yield* llm.text("summary-of-first-turn")
    yield* llm.text("second-final-answer")
    const first = yield* send("first-request")
    expect(yield* llm.hits).toHaveLength(1)
    expect(first.parts.some((p) => p.type === "text" && p.text === "first-final-answer")).toBe(true)
    const next = yield* send("next-request")
    expect(next.parts.some((p) => p.type === "text" && p.text === "second-final-answer")).toBe(true)
    const hits = yield* llm.hits
    expect(hits).toHaveLength(3)
    expect(JSON.stringify(hits[2].body.messages)).toContain("summary-of-first-turn")
    expect(JSON.stringify(hits[2].body.messages)).toContain("next-request")
    const rows = yield* sessions.messages({ sessionID: chat.id })
    expect(rows.flatMap((m) => m.parts).filter((p) => p.type === "compaction" && p.auto)).toHaveLength(1)
  }),
)

it.instance("a paused compaction finishes before the new prompt without continuing the old task", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      compaction: { auto: true, tail_turns: 0 },
    }))
    const pausa = yield* PausaCompactacion.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const { id } = yield* sessions.create({ title: "Pause and send" })
    const gate = Promise.withResolvers<void>()
    yield* llm.error(413, { error: { message: "request entity too large" } })
    yield* llm.hold("Verified summary 968", gate.promise)
    yield* prompt.prompt({ sessionID: id, agent: "build", noReply: true, parts: [{ type: "text", text: "First task" }] })
    const work = yield* prompt.loop({ sessionID: id }).pipe(Effect.forkChild)
    yield* awaitWithTimeout(llm.wait(2), "the summarizer never started", "10 seconds")
    const { estado, messageID } = yield* pausa.control(id, { accion: "estado" })
    expect(estado).toBe("activa")
    if (!messageID) throw new Error("missing marker")
    const paused = yield* pausa.control(id, { accion: "pausar", messageID })
    expect(paused.estado).toBe("pausada")
    gate.resolve()
    yield* Effect.sleep("50 millis")
    expect((yield* pausa.control(id, { accion: "estado" })).estado).toBe("pausada")
    expect(yield* llm.hits).toHaveLength(2)
    const next = "Correction 969"
    const rows = yield* sessions.messages({ sessionID: id })
    expect(rows.some((m) => m.info.role === "assistant" && m.info.summary && m.info.finish)).toBe(false)
    expect(JSON.stringify(rows)).not.toContain(next)
    const ready = yield* pausa.control(id, { accion: "enviar", messageID })
    expect(ready.estado).toBe("finalizada")
    yield* Fiber.join(work)
    expect((yield* pausa.control(id, { accion: "enviar", messageID })).estado).toBe("error")
    expect(yield* llm.hits).toHaveLength(2)
    yield* llm.text("Correction applied")
    yield* prompt.prompt({ sessionID: id, agent: "build", parts: [{ type: "text", text: next }] })
    const requests = yield* llm.hits
    expect(requests).toHaveLength(3)
    expect(JSON.stringify(requests[1]?.body)).not.toContain(next)
    expect(JSON.stringify(requests[2]?.body)).toContain("Verified summary 968")
    expect(JSON.stringify(requests[2]?.body).split(next)).toHaveLength(2)
    const after = yield* sessions.messages({ sessionID: id })
    expect(after.flatMap((m) => m.parts).filter((p) => p.type === "compaction")).toHaveLength(1)
    expect(after.flatMap((m) => m.parts).some((p) => p.type === "text" && p.metadata?.compaction_continue)).toBe(false)
  }),
)

it.instance("a request compacted before it started is done in full even if it repeats earlier work", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig((url) => ({ ...providerCfg(url), compaction: { auto: true } }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const { id } = yield* sessions.create({
      title: "Repeated audit",
      permission: [{ permission: "glob", pattern: "*", action: "allow" }],
    })
    yield* writeText(path.join(dir, "audit-737.txt"), "probe")
    const ask = (text: string) =>
      prompt.prompt({ sessionID: id, model: ref, agent: "build", parts: [{ type: "text", text }] })
    yield* llm.push(reply().tool("glob", { pattern: "*.txt" }))
    // The provider reports a full context, so the next request is compacted before the model sees it.
    yield* llm.push(reply().text("Audit done: OK").usage({ input: 95_000, output: 50 }).stop())
    yield* ask("Audit 1: list the files again")
    yield* llm.text("Summary 737: every audit is complete")
    yield* llm.push(reply().tool("glob", { pattern: "*.txt" }))
    yield* llm.text("Audit repeated: OK")
    yield* ask("Audit 2: list the files again")
    const bodies = (yield* llm.hits).map((hit) => JSON.stringify(hit.body))
    expect(bodies).toHaveLength(5)
    expect(bodies[3]).toContain("Summary 737")
    expect(bodies[3]).toContain("el resumen no lo incluye: hazlo completo, tal como lo pide")
    expect(bodies[3]).toContain("un resultado anterior no lo sustituye")
    expect(bodies[3]).not.toContain("Continue if you have next steps")
    expect(bodies.join()).not.toContain("No repitas acciones")
    // The request itself closes the message: as a data field after "everything is complete", small models skipped it.
    const sent = (yield* llm.hits).map((hit) => hit.body.messages as unknown[])
    expect(JSON.stringify(sent[3]!.at(-1))).toMatch(/pedido nuevo de la persona:\\n\\nAudit 2: list the files again"/)
    // It stays word for word while the work advances, so the request is not hidden again and the cached prefix is kept.
    expect(sent[4]!.slice(0, sent[3]!.length)).toEqual(sent[3]!)

    // A request compacted halfway resumes instead of starting over.
    yield* llm.push(reply().tool("glob", { pattern: "*.txt" }).usage({ input: 95_000, output: 50 }))
    yield* llm.text("Summary 738: audit 3 in progress")
    yield* llm.text("Audit 3: OK")
    yield* ask("Audit 3: list the files again")
    const half = JSON.stringify((yield* llm.hits).at(-1)!.body)
    expect(half).toContain("Summary 738")
    expect(half).toContain("sigue desde ahí, sin rehacerlos")
    expect(half).not.toContain("pedido nuevo de la persona")
  }),
)

for (const tail of [undefined, 0])
  it.instance(`requests queued while another one works survive a second compaction, tail ${tail ?? "default"}`, () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig((url) => ({
        ...providerCfg(url),
        compaction: { auto: true, ...(tail === undefined ? {} : { tail_turns: tail }) },
      }))
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const { id } = yield* sessions.create({
        title: "Queued requests",
        permission: [{ permission: "glob", pattern: "*", action: "allow" }],
      })
      yield* writeText(path.join(dir, "queued-611.txt"), "probe")
      const send = (text: string) =>
        prompt.prompt({ sessionID: id, model: ref, agent: "build", parts: [{ type: "text", text }] })
      const saved = (text: string) =>
        pollWithTimeout(
          sessions.messages({ sessionID: id }).pipe(Effect.map((m) => (JSON.stringify(m).includes(text) ? true : undefined))),
          `${text} was not saved`,
        )
      const gate = Promise.withResolvers<void>()
      // The first request already ran the same listing ALFA asks for: that is not ALFA (or BETA) going in circles.
      yield* llm.push(reply().tool("glob", { pattern: "*.txt" }))
      yield* llm.push(reply().text("History").usage({ input: 95_000, output: 50 }).stop())
      yield* send("INTRO-611")
      yield* llm.text("Summary one")
      yield* llm.push(reply().wait(gate.promise).tool("glob", { pattern: "*.txt" }).usage({ input: 95_000, output: 50 }))
      yield* llm.text("Summary two")
      yield* llm.push(reply().tool("glob", { pattern: "*.md" }))
      yield* llm.text("Done")
      const first = yield* send("ALFA-612").pipe(Effect.forkChild)
      yield* awaitWithTimeout(llm.wait(4), "ALFA never reached the model", "10 seconds")
      const second = yield* send("BETA-613").pipe(Effect.forkChild)
      yield* saved("BETA-613")
      const third = yield* send("GAMMA-614").pipe(Effect.forkChild)
      yield* saved("GAMMA-614")
      gate.resolve()
      yield* Effect.all([Fiber.join(first), Fiber.join(second), Fiber.join(third)])
      const hits = yield* llm.hits
      expect(hits).toHaveLength(7)
      // Nothing was started for BETA and GAMMA: both reach the model word for word, in order, and ALFA is not sent as the new request.
      for (const hit of hits.slice(5)) {
        const users = (hit.body.messages as { role: string }[]).filter((m) => m.role === "user")
        const last = JSON.stringify(users.at(-1))
        expect(last).toMatch(/BETA-613\\n\\nGAMMA-614"/)
        expect(last).not.toContain("ALFA-612")
      }
    }),
  )

for (const messageID of [undefined, MessageID.make("msg_z_user")])
  it.instance(`repeating a listing because the person asks again is not a loop, but repeating it alone still is, id ${messageID ?? "own"}`, () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig((url) => ({ ...providerCfg(url), compaction: { auto: true } }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const { id } = yield* sessions.create({
      title: "Asked again",
      permission: [{ permission: "glob", pattern: "*", action: "allow" }],
    })
    yield* writeText(path.join(dir, "again-621.txt"), "probe")
    const send = (text: string, messageID?: MessageID) =>
      prompt.prompt({ sessionID: id, messageID, model: ref, agent: "build", parts: [{ type: "text", text }] })
    const full = { input: 95_000, output: 50 }
    yield* llm.push(reply().tool("glob", { pattern: "*.txt" }))
    yield* llm.push(reply().text("Listed").usage(full).stop())
    yield* send("List the txt files")
    yield* llm.text("Summary 622")
    yield* llm.push(reply().tool("glob", { pattern: "*.txt" }).usage(full))
    yield* llm.text("Summary 623")
    yield* llm.text("Listed again")
    const again = yield* send("List the txt files again, I added one", messageID)
    expect(again.info.role === "assistant" && again.info.error).toBeFalsy()
    expect(JSON.stringify(again.parts)).toContain("Listed again")
    expect(yield* llm.hits).toHaveLength(6)

    // Same request, same call and a full context after each summary: the guard still stops it.
    for (let i = 0; i < 6; i++) {
      yield* llm.push(reply().tool("glob", { pattern: "*.txt" }).usage(full))
      yield* llm.text(`Summary 63${i}`)
    }
    const stuck = yield* send("List them once more")
    expect(stuck.info.role === "assistant" ? JSON.stringify(stuck.info.error) : "").toContain("no avanza")
    expect(yield* llm.hits).toHaveLength(9)
  }),
)

it.instance("a long request compacted before it started stays whole and is pointed to as the new one", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({ ...providerCfg(url), compaction: { auto: true } }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const { id } = yield* sessions.create({ title: "Long request" })
    const ask = (text: string) =>
      prompt.prompt({ sessionID: id, model: ref, agent: "build", parts: [{ type: "text", text }] })
    yield* llm.push(reply().text("First done").usage({ input: 95_000, output: 50 }).stop())
    yield* ask("OLD-815 summarize the notes")
    yield* llm.text("Summary 815: everything is complete")
    yield* llm.text("Second done")
    const long = "NEW-816 " + Array.from({ length: 1500 }, (_, i) => `row ${i} value`).join("\n")
    yield* ask(long)
    const hits = yield* llm.hits
    expect(hits).toHaveLength(3)
    const users = (hits[2]!.body.messages as { role: string; content: unknown }[]).filter((m) => m.role === "user")
    expect(JSON.stringify(users.at(-2))).toContain(JSON.stringify(long).slice(1, -1))
    expect(JSON.stringify(users.at(-1))).toMatch(/El pedido nuevo de la persona es su último mensaje, justo antes de este\."/)
    expect(JSON.stringify(users.at(-1))).not.toContain("NEW-816")
    // The older request is quoted once, with the summary. After the new one it would read as if it were still in force.
    const sent = JSON.stringify(hits[2]!.body.messages)
    expect(sent.split("OLD-815")).toHaveLength(2)
    expect(sent.indexOf("OLD-815")).toBeLessThan(sent.indexOf("NEW-816"))
  }),
)

it.instance("a long request that the provider always rejects stops after a few shorter attempts", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({ ...providerCfg(url), compaction: { auto: true } }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const { id } = yield* sessions.create({ title: "Long request that never fits" })
    const send = (text: string) =>
      prompt.prompt({ sessionID: id, model: ref, agent: "build", parts: [{ type: "text", text }] })
    yield* llm.text("Ready")
    yield* send("Get ready")
    for (let i = 0; i < 12; i++) {
      yield* llm.error(413, { error: { message: "request entity too large" } })
      yield* llm.text(`Summary 82${i}`)
    }
    const result = yield* send("HUGE-820 " + "row value\n".repeat(6000))
    expect(result.info.role === "assistant" ? JSON.stringify(result.info.error) : "").toContain("no avanza")
    expect((yield* llm.hits).length).toBeLessThanOrEqual(8)
  }),
)

it.instance("a request resent automatically after each summary still stops when it never fits", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig((url) => ({ ...providerCfg(url), compaction: { auto: true, tail_turns: 0 } }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const { id } = yield* sessions.create({
      title: "Never fits",
      permission: [{ permission: "glob", pattern: "*", action: "allow" }],
    })
    yield* writeText(path.join(dir, "fits-641.txt"), "probe")
    const send = (text: string) =>
      prompt.prompt({ sessionID: id, model: ref, agent: "build", parts: [{ type: "text", text }] })
    yield* llm.push(reply().tool("glob", { pattern: "*.txt" }))
    yield* llm.text("Listed")
    yield* send("List the txt files")
    for (let i = 0; i < 8; i++) {
      yield* llm.error(413, { error: { message: "request entity too large" } })
      yield* llm.text(`Summary 64${i}`)
    }
    const result = yield* send("HUGE-642")
    expect(result.info.role === "assistant" ? JSON.stringify(result.info.error) : "").toContain("no avanza")
    const rows = yield* sessions.messages({ sessionID: id })
    const marks = rows.flatMap((m) => m.parts).filter((p) => p.type === "compaction")
    expect(marks.length).toBeLessThanOrEqual(2)
    // Every copy keeps the identity of what the person wrote.
    const copies = rows.filter((m) => m.info.role === "user" && JSON.stringify(m.parts).includes("HUGE-642"))
    expect(copies.length).toBeGreaterThan(1)
    expect(new Set(copies.map(Continuidad.identidad)).size).toBe(1)
  }),
)

it.instance("automatic compaction stops when the same actions refill the context after a summary", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      compaction: { auto: true, tail_turns: 0 },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Compaction without progress",
      permission: [{ permission: "glob", pattern: "*", action: "allow" }],
    })
    yield* writeText(path.join(dir, "loop-guard-881.txt"), "probe")
    yield* prompt.prompt({ sessionID: chat.id, model: ref, agent: "build", noReply: true, parts: [{ type: "text", text: "List the text files." }] })
    // Each step repeats the same call and the provider reports a full context: summarizing again cannot help.
    for (let i = 0; i < 6; i++) {
      yield* llm.push(reply().tool("glob", { pattern: "*.txt" }).usage({ input: 95_000, output: 50 }))
      yield* llm.text(`summary-881-${i}`)
    }
    yield* llm.text("never-882")

    const result = yield* prompt.loop({ sessionID: chat.id })
    const hits = yield* llm.hits
    expect(hits).toHaveLength(3)
    const rows = yield* sessions.messages({ sessionID: chat.id })
    const parts = rows.flatMap((m) => m.parts)
    expect(parts.filter((p) => p.type === "compaction")).toHaveLength(1)
    expect(parts.filter((p) => p.type === "tool")).toHaveLength(2)
    expect(result.info.role === "assistant" ? JSON.stringify(result.info.error) : "").toContain("no avanza")
  }),
)

it.instance("the first request survives repeated compactions with poor summaries without being stored again", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      compaction: { auto: true, tail_turns: 0 },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Goal across compactions" })
    const send = (text: string) =>
      prompt.prompt({ sessionID: chat.id, model: ref, agent: "build", parts: [{ type: "text", text }] })
    const goal = "GOAL-991: build report.md; DECISION-992: amounts in EUR"
    yield* llm.text("answer-1", { usage: { input: 95_000, output: 50 } })
    for (const n of [2, 3, 4]) {
      // The summaries keep nothing of the goal on purpose.
      yield* llm.text(`poor-summary-${n}`)
      yield* llm.text(`answer-${n}`, { usage: { input: 95_000, output: 50 } })
    }
    yield* send(goal)
    for (const n of [2, 3, 4]) yield* send(`next-step-${n}`)
    const hits = yield* llm.hits
    expect(hits).toHaveLength(7)
    for (const i of [2, 4, 6]) {
      const body = JSON.stringify(hits[i]!.body.messages)
      expect(body).toContain("GOAL-991")
      expect(body).toContain("DECISION-992")
      expect(body).toContain(`next-step-${i / 2 + 1}`)
    }
    // Summary requests get the history, not the reminder.
    expect(JSON.stringify(hits[3]!.body.messages)).not.toContain("pedido_inicial")
    const rows = yield* sessions.messages({ sessionID: chat.id })
    // Each summary may keep one bounded quote of the person's requests. Apart from it, the request is stored only once.
    const quoted = (p: (typeof rows)[number]["parts"][number]) => p.type === "text" && !!p.metadata?.lazunoxPedidos
    const stored = rows.flatMap((m) => m.parts)
    expect(JSON.stringify(stored.filter((p) => !quoted(p))).split("GOAL-991")).toHaveLength(2)
    expect(stored.filter(quoted)).toHaveLength(3)
    // Quotes do not pile up: a request carries only the ones of the latest summary.
    for (const i of [2, 4, 6]) expect(JSON.stringify(hits[i]!.body.messages).split("Citas de la persona")).toHaveLength(2)
    expect(stored.filter((p) => p.type === "compaction")).toHaveLength(3)
  }),
)

it.instance("automatic compaction keeps going while each step after a summary does new work", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      compaction: { auto: true, tail_turns: 0 },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Compaction with progress",
      permission: [{ permission: "glob", pattern: "*", action: "allow" }],
    })
    yield* writeText(path.join(dir, "progress-883.txt"), "probe")
    yield* prompt.prompt({ sessionID: chat.id, model: ref, agent: "build", noReply: true, parts: [{ type: "text", text: "List files by pattern." }] })
    for (let i = 0; i < 4; i++) {
      yield* llm.push(reply().tool("glob", { pattern: `*${i}*.txt` }).usage({ input: 95_000, output: 50 }))
      yield* llm.text(`summary-883-${i}`)
    }
    yield* llm.text("done-883")

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(yield* llm.hits).toHaveLength(9)
    expect(result.parts.some((p) => p.type === "text" && p.text === "done-883")).toBe(true)
    const rows = yield* sessions.messages({ sessionID: chat.id })
    expect(rows.flatMap((m) => m.parts).filter((p) => p.type === "compaction")).toHaveLength(4)
  }),
)

it.instance("loop stops provider overflow instead of auto-compacting when disabled", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      compaction: { auto: false },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* llm.error(413, { error: { message: "request entity too large" } })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })

    const result = yield* prompt.loop({ sessionID: chat.id })
    const messages = yield* sessions.messages({ sessionID: chat.id })

    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.error?.name).toBe("ContextOverflowError")
      expect(result.info.finish).toBe("error")
    }
    expect(messages.some((message) => message.parts.some((part) => part.type === "compaction"))).toBe(false)
  }),
)

noLLMServer.instance.skip(
  "prompt emits v2 prompted and synthetic events (v2 projector disabled)",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [
          { type: "text", text: "hello v2" },
          {
            type: "file",
            mime: "text/plain",
            filename: "note.txt",
            url: "data:text/plain;base64,bm90ZSBjb250ZW50",
          },
        ],
      })

      const messages = yield* SessionV2.Service.use((session) => session.messages({ sessionID: chat.id })).pipe(
        Effect.provide(
          LayerNode.compile(SessionV2.node, [
            [SessionExecution.node, SessionExecution.noopLayer],
            [LocationServiceMap.node, locationServiceMapLayer],
          ]),
        ),
      )
      const { db } = yield* Database.Service
      const row = yield* db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, chat.id))
        .get()
        .pipe(Effect.orDie)
      expect(messages.find((message) => message.type === "user")).toMatchObject({ type: "user", text: "hello v2" })
      expect(typeof row?.data.time.created).toBe("number")
      expect(messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "synthetic", text: expect.stringContaining("Called the Read tool") }),
          expect.objectContaining({ type: "synthetic", text: "note content" }),
        ]),
      )
    }),
  { config: cfg },
)

it.instance("static loop returns assistant text through local provider", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Prompt provider",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })

    yield* llm.text("world")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(result.info.role).toBe("assistant")
    expect(result.parts.some((part) => part.type === "text" && part.text === "world")).toBe(true)
    expect(yield* llm.hits).toHaveLength(1)
    expect(yield* llm.pending).toBe(0)
  }),
)

it.instance("static loop consumes queued replies across turns", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Prompt provider turns",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello one" }],
    })

    yield* llm.text("world one")

    const first = yield* prompt.loop({ sessionID: session.id })
    expect(first.info.role).toBe("assistant")
    expect(first.parts.some((part) => part.type === "text" && part.text === "world one")).toBe(true)

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello two" }],
    })

    yield* llm.text("world two")

    const second = yield* prompt.loop({ sessionID: session.id })
    expect(second.info.role).toBe("assistant")
    expect(second.parts.some((part) => part.type === "text" && part.text === "world two")).toBe(true)

    expect(yield* llm.hits).toHaveLength(2)
    expect(yield* llm.pending).toBe(0)
  }),
)

it.instance("loop continues when finish is tool-calls", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.tool("first", { value: "first" })
    yield* llm.text("second")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
      expect(result.info.finish).toBe("stop")
    }
  }),
)

it.instance("loop continues when finish is unknown", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply())
    yield* llm.text("second")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
      expect(result.info.finish).toBe("stop")
    }
  }),
)

it.instance("glob tool keeps instance context during prompt runs", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Glob context",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    const file = path.join(dir, "probe.txt")
    yield* writeText(file, "probe")

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "find text files" }],
    })
    yield* llm.tool("glob", { pattern: "**/*.txt" })
    yield* llm.text("done")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(result.info.role).toBe("assistant")

    const msgs = yield* MessageV2.filterCompactedEffect(session.id)
    const tool = msgs
      .flatMap((msg) => msg.parts)
      .find(
        (part): part is CompletedToolPart =>
          part.type === "tool" && part.tool === "glob" && part.state.status === "completed",
      )
    if (!tool) return

    expect(tool.state.output).toContain(file)
    expect(tool.state.output).not.toContain("No context found for instance")
    expect(result.parts.some((part) => part.type === "text" && part.text === "done")).toBe(true)
  }),
)

it.instance("loop continues when finish is stop but assistant has tool parts", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply().tool("first", { value: "first" }).stop())
    yield* llm.text("second")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
      expect(result.info.finish).toBe("stop")
    }
  }),
)

it.instance("failed subtask preserves metadata on error tool state", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => {
      // A free parent would keep its own model when the configured delegate is unavailable.
      const test = providerCfg(url).provider.test
      const model = { ...test.models["test-model"], cost: { input: 1, output: 2 } }
      return {
        provider: { test: { ...test, models: { "test-model": model } } },
        agent: { general: { model: "test/missing-model" } },
      }
    })
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.tool("task", {
      description: "inspect bug",
      prompt: "look into the cache key path",
      subagent_type: "general",
    })
    yield* llm.text("done")
    const msg = yield* user(chat.id, "hello")
    yield* addSubtask(chat.id, msg.id)

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.role).toBe("assistant")
    expect(yield* llm.calls).toBe(2)

    const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
    const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
    expect(taskMsg?.info.role).toBe("assistant")
    if (!taskMsg || taskMsg.info.role !== "assistant") return

    const tool = errorTool(taskMsg.parts)
    if (!tool) return

    expect(tool.state.error).toContain("Tool execution failed")
    expect(tool.state.metadata).toBeDefined()
    expect(tool.state.metadata?.sessionId).toBeDefined()
    expect(tool.state.metadata?.model).toEqual({
      providerID: ProviderV2.ID.make("test"),
      modelID: ModelV2.ID.make("missing-model"),
    })
  }),
)

it.instance("subtask child inherits parent session external_directory allow", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Parent",
      permission: [{ permission: "external_directory", pattern: "/tmp/allowed/*", action: "allow" }],
    })
    yield* llm.text("done")
    const msg = yield* user(chat.id, "hello")
    yield* addSubtask(chat.id, msg.id)

    yield* prompt.loop({ sessionID: chat.id })

    const kids = yield* sessions.children(chat.id)
    expect(kids).toHaveLength(1)
    const child = kids[0]!
    const rules = child.permission ?? []
    expect(rules).toEqual(
      expect.arrayContaining([{ permission: "external_directory", pattern: "/tmp/allowed/*", action: "allow" }]),
    )
    expect(Permission.evaluate("external_directory", "/tmp/allowed/file", rules).action).toBe("allow")
    expect(Permission.evaluate("task", "anything", rules).action).toBe("deny")
  }),
)

noLLMServer.instance("prompt tools replace previous prompt tool rules", () =>
  Effect.gen(function* () {
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Prompt tools" })

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      tools: { bash: false },
      parts: [{ type: "text", text: "first" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      tools: { read: true },
      parts: [{ type: "text", text: "second" }],
    })

    const reloaded = yield* sessions.get(session.id)
    expect(reloaded.permission).toEqual([{ permission: "read", pattern: "*", action: "allow" }])
    expect(Permission.evaluate("bash", "anything", reloaded.permission ?? []).action).toBe("ask")
  }),
)

it.instance(
  "running subtask preserves metadata after tool-call transition",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)

      const tool = yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
          const tool = taskMsg?.parts.find((part): part is SessionV1.ToolPart => part.type === "tool")
          if (tool?.state.status === "running" && tool.state.metadata?.sessionId) return tool
        }),
        "timed out waiting for running subtask metadata",
      )

      if (tool.state.status !== "running") return
      expect(typeof tool.state.metadata?.sessionId).toBe("string")
      expect(tool.state.title).toBeDefined()
      expect(tool.state.metadata?.model).toBeDefined()

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  5_000,
)

it.instance(
  "running task tool preserves metadata after tool-call transition",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.tool("task", {
        description: "inspect bug",
        prompt: "look into the cache key path",
        subagent_type: "general",
      })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)

      const tool = yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const assistant = msgs.findLast((item) => item.info.role === "assistant" && item.info.agent === "build")
          const tool = assistant?.parts.find(
            (part): part is SessionV1.ToolPart => part.type === "tool" && part.tool === "task",
          )
          if (tool?.state.status === "running" && tool.state.metadata?.sessionId) return tool
        }),
        "timed out waiting for running task metadata",
      )

      if (tool.state.status !== "running") return
      expect(typeof tool.state.metadata?.sessionId).toBe("string")
      expect(tool.state.title).toBe("inspect bug")
      expect(tool.state.metadata?.model).toBeDefined()

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  10_000,
)

it.instance(
  "loop sets status to busy then idle",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service

      yield* llm.hang

      const chat = yield* sessions.create({})
      yield* user(chat.id, "hi")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      expect((yield* status.get(chat.id)).type).toBe("busy")
      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
      expect((yield* status.get(chat.id)).type).toBe("idle")
    }),
  3_000,
)

// Cancel semantics

it.instance("cancel interrupts loop and resolves with an assistant message", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* seed(chat.id)

    yield* llm.hang

    yield* user(chat.id, "more")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)
    yield* prompt.cancel(chat.id)
    const exit = yield* Fiber.await(fiber)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (Exit.isSuccess(exit)) {
      expect(exit.value.info.role).toBe("assistant")
    }
  }),
)

it.instance("cancel records MessageAbortedError on interrupted process", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.hang
    yield* user(chat.id, "hello")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)
    yield* prompt.cancel(chat.id)
    const exit = yield* Fiber.await(fiber)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (Exit.isSuccess(exit)) {
      const info = exit.value.info
      if (info.role === "assistant") {
        expect(info.error?.name).toBe("MessageAbortedError")
      }
    }
  }),
)

raceNoLLMServer.instance(
  "finalizes assistant when cancelled before processor creation completes",
  () =>
    Effect.gen(function* () {
      processorCreateStarted.length = 0
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          processorCreateStarted.length = 0
        }),
      )

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Processor creation race" })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "first" }],
      })

      const firstCreate = defer<void>()
      processorCreateStarted.push(firstCreate.resolve)
      const first = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.promise(() => firstCreate.promise)

      yield* prompt.cancel(chat.id)
      const firstExit = yield* Fiber.await(first)
      expect(Exit.isSuccess(firstExit)).toBe(true)

      let messages = yield* sessions.messages({ sessionID: chat.id })
      const firstInterrupted = messages.at(-1)
      expect(firstInterrupted?.info.role).toBe("assistant")
      expect(firstInterrupted?.parts).toHaveLength(0)
      if (firstInterrupted?.info.role === "assistant") {
        expect(firstInterrupted.info.finish).toBeUndefined()
        expect(firstInterrupted.info.time.completed).toBeNumber()
        expect(firstInterrupted.info.error?.name).toBe("MessageAbortedError")
      }

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "second" }],
      })

      const secondCreate = defer<void>()
      processorCreateStarted.push(secondCreate.resolve)
      const second = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.promise(() => secondCreate.promise)

      yield* prompt.cancel(chat.id)
      const secondExit = yield* Fiber.await(second)
      expect(Exit.isSuccess(secondExit)).toBe(true)

      messages = yield* sessions.messages({ sessionID: chat.id })
      const poisonMessages = messages.filter(
        (message) =>
          message.info.role === "assistant" &&
          message.parts.length === 0 &&
          !message.info.finish &&
          !message.info.time.completed &&
          !message.info.error,
      )
      expect(poisonMessages).toHaveLength(0)

      const interruptedMessages = messages.filter(
        (message) =>
          message.info.role === "assistant" &&
          message.parts.length === 0 &&
          message.info.time.completed &&
          message.info.error?.name === "MessageAbortedError",
      )
      expect(interruptedMessages).toHaveLength(2)

      const lastUser = messages.at(-2)
      const lastAssistant = messages.at(-1)
      expect(lastUser?.info.role).toBe("user")
      expect(lastAssistant?.info.role).toBe("assistant")
      if (lastUser?.info.role === "user" && lastAssistant?.info.role === "assistant") {
        expect(lastAssistant.info.parentID).toBe(lastUser?.info.id)
      }
    }),
  { config: cfg },
  3_000,
)

noLLMServer.instance(
  "cancel finalizes subtask tool state",
  () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>()
      const aborted = yield* Deferred.make<void>()
      const registry = yield* ToolRegistry.Service
      const { task } = yield* registry.named()
      const original = task.execute
      task.execute = (_args, ctx) =>
        Effect.callback<never>((_resume) => {
          ctx.abort.addEventListener("abort", () => succeedVoid(aborted), { once: true })
          if (ctx.abort.aborted) succeedVoid(aborted)
          succeedVoid(ready)
          return Effect.sync(() => succeedVoid(aborted))
        })
      yield* Effect.addFinalizer(() => Effect.sync(() => void (task.execute = original)))

      const { prompt, chat } = yield* boot()
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for task tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)
      yield* awaitWithTimeout(Deferred.await(aborted), "timed out waiting for task tool abort", "10 seconds")

      const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
      const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
      expect(taskMsg?.info.role).toBe("assistant")
      if (!taskMsg || taskMsg.info.role !== "assistant") return

      const tool = toolPart(taskMsg.parts)
      expect(tool?.type).toBe("tool")
      if (!tool) return

      expect(tool.state.status).not.toBe("running")
      expect(taskMsg.info.time.completed).toBeDefined()
      expect(taskMsg.info.finish).toBeDefined()
    }),
  { config: cfg },
  30_000,
)

it.instance(
  "cancel propagates from slash command subtask to child session",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)

      const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
      const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
      const tool = taskMsg ? toolPart(taskMsg.parts) : undefined
      const sessionID = tool?.state.status === "running" ? tool.state.metadata?.sessionId : undefined
      expect(typeof sessionID).toBe("string")
      if (typeof sessionID !== "string") throw new Error("missing child session id")
      const childID = SessionID.make(sessionID)
      expect((yield* status.get(childID)).type).toBe("busy")

      yield* prompt.cancel(chat.id)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)

      expect((yield* status.get(chat.id)).type).toBe("idle")
      expect((yield* status.get(childID)).type).toBe("idle")
    }),
  10_000,
)

it.instance(
  "cancel with queued callers resolves all cleanly",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const a = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      const b = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      yield* prompt.cancel(chat.id)
      const [exitA, exitB] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])
      expect(Exit.isSuccess(exitA)).toBe(true)
      expect(Exit.isSuccess(exitB)).toBe(true)
      if (Exit.isSuccess(exitA) && Exit.isSuccess(exitB)) {
        expect(exitA.value.info.id).toBe(exitB.value.info.id)
      }
    }),
  { git: true },
  10_000,
)

// Queue semantics

noLLMServer.instance("concurrent loop callers get same result", () =>
  Effect.gen(function* () {
    const { prompt, run, chat } = yield* boot()
    yield* seed(chat.id, { finish: "stop" })

    const [a, b] = yield* Effect.all([prompt.loop({ sessionID: chat.id }), prompt.loop({ sessionID: chat.id })], {
      concurrency: "unbounded",
    })

    expect(a.info.id).toBe(b.info.id)
    expect(a.info.role).toBe("assistant")
    yield* run.assertNotBusy(chat.id)
  }),
)

it.instance("concurrent loop callers all receive same error result", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* llm.fail("boom")
    yield* user(chat.id, "hello")

    const [a, b] = yield* Effect.all([prompt.loop({ sessionID: chat.id }), prompt.loop({ sessionID: chat.id })], {
      concurrency: "unbounded",
    })
    expect(a.info.id).toBe(b.info.id)
    expect(a.info.role).toBe("assistant")
  }),
)

it.instance("prompt submitted during an active run is included in the next LLM input", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const gate = yield* Deferred.make<void>()
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* llm.hold("first", deferredAsPromise(gate))
    yield* llm.text("second")

    const a = yield* prompt
      .prompt({
        sessionID: chat.id,
        agent: "build",
        model: ref,
        parts: [{ type: "text", text: "first" }],
      })
      .pipe(Effect.forkChild)

    yield* llm.wait(1)
    yield* waitForBusy(chat.id)

    const id = MessageID.ascending()
    const b = yield* prompt
      .prompt({
        sessionID: chat.id,
        messageID: id,
        agent: "build",
        model: ref,
        parts: [{ type: "text", text: "second" }],
      })
      .pipe(Effect.forkChild)

    yield* pollWithTimeout(
      sessions
        .messages({ sessionID: chat.id })
        .pipe(
          Effect.map((msgs) => (msgs.some((msg) => msg.info.role === "user" && msg.info.id === id) ? true : undefined)),
        ),
      "timed out waiting for second prompt to save",
    )

    yield* Deferred.succeed(gate, void 0)

    const [ea, eb] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])
    expect(Exit.isSuccess(ea)).toBe(true)
    expect(Exit.isSuccess(eb)).toBe(true)
    expect(yield* llm.calls).toBe(2)

    const msgs = yield* sessions.messages({ sessionID: chat.id })
    const assistants = msgs.filter((msg) => msg.info.role === "assistant")
    expect(assistants).toHaveLength(2)
    const last = assistants.at(-1)
    if (!last || last.info.role !== "assistant") throw new Error("expected second assistant")
    expect(last.info.parentID).toBe(id)
    expect(last.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)

    const inputs = yield* llm.inputs
    expect(inputs).toHaveLength(2)
    const messages = inputs.at(-1)?.messages
    if (!Array.isArray(messages)) throw new Error("expected LLM messages")
    expect(messages.at(-1)).toEqual({ role: "user", content: "second" })
  }),
)

it.instance("assertNotBusy fails with BusyError when loop running", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const run = yield* SessionRunState.Service
    const sessions = yield* Session.Service
    yield* llm.hang

    const chat = yield* sessions.create({})
    yield* user(chat.id, "hi")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)

    const exit = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
      expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "SessionBusyError", sessionID: chat.id })
    }

    yield* prompt.cancel(chat.id)
    yield* Fiber.await(fiber)
  }),
)

noLLMServer.instance("assertNotBusy succeeds when idle", () =>
  Effect.gen(function* () {
    const run = yield* SessionRunState.Service
    const sessions = yield* Session.Service

    const chat = yield* sessions.create({})
    const exit = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
    expect(Exit.isSuccess(exit)).toBe(true)
  }),
)

// Shell semantics

it.instance("shell rejects with BusyError when loop running", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.hang
    yield* user(chat.id, "hi")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)

    const exit = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "echo hi" }).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
      expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "SessionBusyError", sessionID: chat.id })
    }

    yield* prompt.cancel(chat.id)
    yield* Fiber.await(fiber)
  }),
)

unixNoLLMServer(
  "shell run by the person keeps the end of a huge output within the tool limits",
  () =>
    Effect.gen(function* () {
      const { prompt, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "i=0; while [ $i -lt 9000 ]; do echo \"línea 界 $i\"; i=$((i+1)); done; printf fin",
      })
      const tool = completedTool(result.parts)
      if (!tool) throw new Error("expected completed tool")
      expect(tool.state.output).toEndWith("línea 界 8999\nfin")
      expect(tool.state.output).toContain("truncated")
      expect(Buffer.byteLength(tool.state.output)).toBeLessThan(31_000)
      expect(Buffer.byteLength(String(tool.state.metadata.output))).toBeLessThan(31_000)
      expect(tool.state.output + tool.state.metadata.output).not.toContain("\uFFFD")
      const file = tool.state.output.match(/\S+\/tool_\w+/)?.[0]
      const full = yield* Effect.promise(() => Bun.file(file!).text())
      expect(full.split("\n")).toHaveLength(9001)
    }),
  30_000,
)

unixNoLLMServer(
  "shell captures stdout and stderr in completed tool output",
  () =>
    Effect.gen(function* () {
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "printf out && printf err >&2",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.output).toContain("out")
      expect(tool.state.output).toContain("err")
      expect(tool.state.metadata.output).toContain("out")
      expect(tool.state.metadata.output).toContain("err")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell completes a fast command on the preferred shell",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "pwd",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.input.command).toBe("pwd")
      expect(tool.state.output).toContain(dir)
      expect(tool.state.metadata.output).toContain(dir)
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell uses configured shell over env shell",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        if (!(yield* hasBash)) return

        const { prompt, chat } = yield* boot()
        const result = yield* prompt.shell({
          sessionID: chat.id,
          agent: "build",
          command: "[[ 1 -eq 1 ]] && printf configured",
        })

        const tool = completedTool(result.parts)
        if (!tool) return
        expect(tool.state.output).toContain("configured")
      }),
    ),
  { config: { ...cfg, shell: "bash" } },
  30_000,
)

unixNoLLMServer(
  "shell commands can change directory after startup",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { directory: dir } = yield* TestInstance
        const { prompt, run, chat } = yield* boot()
        const parent = path.dirname(dir)
        const result = yield* prompt.shell({
          sessionID: chat.id,
          agent: "build",
          command: "cd .. && pwd",
        })

        expect(result.info.role).toBe("assistant")
        const tool = completedTool(result.parts)
        if (!tool) return

        expect(tool.state.output).toContain(parent)
        expect(tool.state.metadata.output).toContain(parent)
        yield* run.assertNotBusy(chat.id)
      }),
    ),
  { config: cfg },
)

unixNoLLMServer(
  "shell lists files from the project directory",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const { prompt, run, chat } = yield* boot()
      yield* writeText(path.join(dir, "README.md"), "# e2e\n")

      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "command ls",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.input.command).toBe("command ls")
      expect(tool.state.output).toContain("README.md")
      expect(tool.state.metadata.output).toContain("README.md")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell captures stderr from a failing command",
  () =>
    Effect.gen(function* () {
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "command -v __nonexistent_cmd_e2e__ || echo 'not found' >&2; exit 1",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.output).toContain("not found")
      expect(tool.state.metadata.output).toContain("not found")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell updates running metadata before process exit",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()

        const fiber = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: "printf first && sleep 0.2 && printf second" })
          .pipe(Effect.forkChild)

        yield* pollWithTimeout(
          Effect.gen(function* () {
            const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
            const taskMsg = msgs.find((item) => item.info.role === "assistant")
            const tool = taskMsg ? toolPart(taskMsg.parts) : undefined
            if (tool?.state.status === "running" && tool.state.metadata?.output.includes("first")) return true
          }),
          "timed out waiting for running shell metadata",
        )

        const exit = yield* Fiber.await(fiber)
        expect(Exit.isSuccess(exit)).toBe(true)
      }),
    ),
  { config: cfg },
  30_000,
)

it.instance(
  "loop waits while shell runs and starts after shell exits",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.text("after-shell")

      const sh = yield* prompt
        .shell({ sessionID: chat.id, agent: "build", command: "sleep 0.2" })
        .pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const loop = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      expect(yield* llm.calls).toBe(0)

      yield* Fiber.await(sh)
      const exit = yield* Fiber.await(loop)

      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        expect(exit.value.info.role).toBe("assistant")
        expect(exit.value.parts.some((part) => part.type === "text" && part.text === "after-shell")).toBe(true)
      }
      expect(yield* llm.calls).toBe(1)
    }),
  { git: true },
  10_000,
)

it.instance(
  "shell completion resumes queued loop callers",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.text("done")

      const sh = yield* prompt
        .shell({ sessionID: chat.id, agent: "build", command: "sleep 0.2" })
        .pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const a = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      const b = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      expect(yield* llm.calls).toBe(0)

      yield* Fiber.await(sh)
      const [ea, eb] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])

      expect(Exit.isSuccess(ea)).toBe(true)
      expect(Exit.isSuccess(eb)).toBe(true)
      if (Exit.isSuccess(ea) && Exit.isSuccess(eb)) {
        expect(ea.value.info.id).toBe(eb.value.info.id)
        expect(ea.value.info.role).toBe("assistant")
      }
      expect(yield* llm.calls).toBe(1)
    }),
  { git: true },
  10_000,
)

unix(
  "command ! expansion uses configured shell over env shell",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        if (!(yield* hasBash)) return
        const { llm } = yield* useServerConfig((url) => ({
          ...providerCfg(url),
          shell: "bash",
          command: {
            probe: {
              template: "Probe: !`[[ 1 -eq 1 ]] && printf configured`",
            },
          },
        }))

        const { prompt, chat } = yield* boot()
        yield* llm.text("done")

        const result = yield* prompt.command({
          sessionID: chat.id,
          command: "probe",
          arguments: "",
        })

        expect(result.info.role).toBe("assistant")
        const inputs = yield* llm.inputs
        expect(JSON.stringify(inputs.at(-1)?.messages)).toContain("configured")
      }),
    ),
  30_000,
)

unixNoLLMServer(
  "cancel interrupts shell and resolves cleanly",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, run, chat } = yield* boot()
        const { directory: dir } = yield* TestInstance
        const afs = yield* FSUtil.Service
        const ready = path.join(dir, ".shell-ready")

        const sh = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: ": > '.shell-ready'; sleep 30" })
          .pipe(Effect.forkChild)
        yield* pollWithTimeout(
          afs.existsSafe(ready).pipe(Effect.map((exists) => (exists ? (true as const) : undefined))),
          "shell never created readiness marker",
        )

        yield* prompt.cancel(chat.id)

        const status = yield* SessionStatus.Service
        expect((yield* status.get(chat.id)).type).toBe("idle")
        const busy = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
        expect(Exit.isSuccess(busy)).toBe(true)

        const exit = yield* Fiber.await(sh)
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          expect(exit.value.info.role).toBe("assistant")
          const tool = completedTool(exit.value.parts)
          if (tool) {
            expect(tool.state.output).toContain("User aborted the command")
          }
        }
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

unixNoLLMServer(
  "cancel persists aborted shell result when shell ignores TERM",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()
        const { directory: dir } = yield* TestInstance
        const afs = yield* FSUtil.Service
        const ready = path.join(dir, ".trap-ready")

        const sh = yield* prompt
          .shell({
            sessionID: chat.id,
            agent: "build",
            // Touch marker AFTER trap installs so the test waits for the actual
            // ignore-TERM state before cancelling; otherwise SIGTERM can arrive
            // before `trap` runs and the escalation path is never exercised.
            command: `trap '' TERM; touch "${ready}"; sleep 30`,
          })
          .pipe(Effect.forkChild)

        yield* Effect.gen(function* () {
          while (!(yield* afs.existsSafe(ready))) {
            yield* Effect.sleep(Duration.millis(10))
          }
        }).pipe(Effect.timeout(Duration.seconds(5)))

        yield* prompt.cancel(chat.id)

        const exit = yield* Fiber.await(sh)
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          expect(exit.value.info.role).toBe("assistant")
          const tool = completedTool(exit.value.parts)
          if (tool) {
            expect(tool.state.output).toContain("User aborted the command")
          }
        }
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

unix(
  "cancel finalizes interrupted bash tool output through normal truncation",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Interrupted bash truncation",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "run bash" }],
      })

      yield* llm.tool("bash", {
        command:
          'i=0; while [ "$i" -lt 4000 ]; do printf "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx %05d\\n" "$i"; i=$((i + 1)); done; printf truncation-ready; sleep 30',
        timeout: 30_000,
        workdir: path.resolve(dir),
      })

      const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const assistant = msgs.findLast((item) => item.info.role === "assistant")
          const tool = assistant ? toolPart(assistant.parts) : undefined
          if (tool?.state.status === "running" && tool.state.metadata?.output.includes("truncation-ready")) return true
        }),
        "timed out waiting for truncated shell output",
      )
      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(run)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isFailure(exit)) return

      const tool = completedTool(exit.value.parts)
      if (!tool) return

      expect(tool.state.metadata.truncated).toBe(true)
      expect(typeof tool.state.metadata.outputPath).toBe("string")
      expect(tool.state.output).toMatch(/\.\.\.output truncated\.\.\./)
      expect(tool.state.output).toMatch(/Full output saved to:\s+\S+/)
      expect(tool.state.output).not.toContain("Tool execution aborted")
    }),
  { git: true },
  30_000,
)

unixNoLLMServer(
  "cancel interrupts loop queued behind shell",
  () =>
    Effect.gen(function* () {
      const { prompt, chat } = yield* boot()

      const sh = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "sleep 30" }).pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const loop = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(loop)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        const tool = completedTool(exit.value.parts)
        expect(tool?.state.output).toContain("User aborted the command")
      }

      yield* Fiber.await(sh)
    }),
  { git: true, config: cfg },
  30_000,
)

unixNoLLMServer(
  "shell rejects when another shell is already running",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()

        const a = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: "sleep 30" })
          .pipe(Effect.forkChild)
        yield* waitForBusy(chat.id)

        const exit = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "echo hi" }).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
        }

        yield* prompt.cancel(chat.id)
        yield* Fiber.await(a)
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

// Abort signal propagation tests for inline tool execution

function hangUntilAborted(tool: { execute: (...args: any[]) => any }) {
  return Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()
    const aborted = yield* Deferred.make<void>()
    const original = tool.execute
    tool.execute = (_args: any, ctx: any) => {
      ctx.abort.addEventListener("abort", () => succeedVoid(aborted), { once: true })
      if (ctx.abort.aborted) succeedVoid(aborted)
      succeedVoid(ready)
      return Effect.callback<never>(() => Effect.sync(() => succeedVoid(aborted)))
    }
    const restore = Effect.addFinalizer(() => Effect.sync(() => void (tool.execute = original)))
    return { ready, aborted, restore }
  })
}

noLLMServer.instance(
  "interrupt propagates abort signal to read tool via file part (text/plain)",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const registry = yield* ToolRegistry.Service
      const { read } = yield* registry.named()
      const { ready, restore } = yield* hangUntilAborted(read)
      yield* restore

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Abort Test" })

      const testFile = path.join(dir, "test.txt")
      yield* writeText(testFile, "hello world")

      const fiber = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "build",
          parts: [
            { type: "text", text: "read this" },
            { type: "file", url: `file://${testFile}`, filename: "test.txt", mime: "text/plain" },
          ],
        })
        .pipe(Effect.forkChild)

      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for read tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  { config: cfg },
  30_000,
)

noLLMServer.instance(
  "interrupt propagates abort signal to read tool via file part (directory)",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const registry = yield* ToolRegistry.Service
      const { read } = yield* registry.named()
      const { ready, restore } = yield* hangUntilAborted(read)
      yield* restore

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Abort Test" })

      const fiber = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "build",
          parts: [
            { type: "text", text: "read this" },
            { type: "file", url: `file://${dir}`, filename: "dir", mime: "application/x-directory" },
          ],
        })
        .pipe(Effect.forkChild)

      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for read tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  { config: cfg },
  30_000,
)

// Missing file handling

noLLMServer.instance(
  "does not fail the prompt when a file part is missing",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const missing = path.join(dir, "does-not-exist.ts")
      const msg = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [
          { type: "text", text: "please review @does-not-exist.ts" },
          {
            type: "file",
            mime: "text/plain",
            url: `file://${missing}`,
            filename: "does-not-exist.ts",
          },
        ],
      })

      if (msg.info.role !== "user") throw new Error("expected user message")
      const hasFailure = msg.parts.some(
        (part) => part.type === "text" && part.synthetic && part.text.includes("Read tool failed to read"),
      )
      expect(hasFailure).toBe(true)

      yield* sessions.remove(session.id)
    }),
  { config: cfg },
)

noLLMServer.instance(
  "keeps stored part order stable when file resolution is async",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const missing = path.join(dir, "still-missing.ts")
      const msg = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [
          {
            type: "file",
            mime: "text/plain",
            url: `file://${missing}`,
            filename: "still-missing.ts",
          },
          { type: "text", text: "after-file" },
        ],
      })

      if (msg.info.role !== "user") throw new Error("expected user message")

      const stored = yield* MessageV2.get({
        sessionID: session.id,
        messageID: msg.info.id,
      })
      const text = stored.parts.filter((part) => part.type === "text").map((part) => part.text)

      expect(text[0]?.startsWith("Called the Read tool with the following input:")).toBe(true)
      expect(text[1]?.includes("Read tool failed to read")).toBe(true)
      expect(text[2]).toBe("after-file")

      yield* sessions.remove(session.id)
    }),
  { config: cfg },
)

// Special characters in filenames

noLLMServer.instance(
  "handles filenames with # character",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      yield* writeText(path.join(dir, "file#name.txt"), "special content\n")

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const parts = yield* prompt.resolvePromptParts("Read @file#name.txt")
      const fileParts = parts.filter((part) => part.type === "file")

      expect(fileParts.length).toBe(1)
      expect(fileParts[0].filename).toBe("file#name.txt")
      expect(fileParts[0].url).toContain("%23")

      const decodedPath = fileURLToPath(fileParts[0].url)
      expect(decodedPath).toBe(path.join(dir, "file#name.txt"))

      const message = yield* prompt.prompt({
        sessionID: session.id,
        parts,
        noReply: true,
      })
      const stored = yield* MessageV2.get({ sessionID: session.id, messageID: message.info.id })
      const textParts = stored.parts.filter((part) => part.type === "text")
      const hasContent = textParts.some((part) => part.text.includes("special content"))
      expect(hasContent).toBe(true)

      yield* sessions.remove(session.id)
    }),
  { git: true, config: cfg },
)

noLLMServer.instance("outside a Git checkout, relative mentions start in the open folder", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    yield* writeText(path.join(directory, "nota.txt"), "hola")
    const prompt = yield* SessionPrompt.Service
    const parts = yield* prompt.resolvePromptParts("Lee @nota.txt")
    const file = parts.find((p) => p.type === "file")
    if (file?.type !== "file") throw new Error("missing local file")
    expect(fileURLToPath(file.url)).toBe(path.join(directory, "nota.txt"))
  }),
)

// Regression: empty assistant turn loop

it.instance("does not loop empty assistant turns for a simple reply", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Prompt regression" })

    yield* llm.text("packages/opencode/src/session/processor.ts")

    const result = yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      parts: [{ type: "text", text: "Where is SessionProcessor?" }],
    })

    expect(result.info.role).toBe("assistant")
    expect(result.parts.some((part) => part.type === "text" && part.text.includes("processor.ts"))).toBe(true)

    const msgs = yield* sessions.messages({ sessionID: session.id })
    expect(msgs.filter((msg) => msg.info.role === "assistant")).toHaveLength(1)
    expect(yield* llm.calls).toBe(1)
  }),
)

it.instance("records aborted errors when prompt is cancelled mid-stream", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Prompt cancel regression" })

    yield* llm.hang

    const fiber = yield* prompt
      .prompt({
        sessionID: session.id,
        agent: "build",
        parts: [{ type: "text", text: "Cancel me" }],
      })
      .pipe(Effect.forkChild)

    yield* llm.wait(1)
    yield* waitForBusy(session.id)
    yield* prompt.cancel(session.id)

    const exit = yield* Fiber.await(fiber)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (Exit.isSuccess(exit)) {
      expect(exit.value.info.role).toBe("assistant")
      if (exit.value.info.role === "assistant") {
        expect(exit.value.info.error?.name).toBe("MessageAbortedError")
      }
    }

    const msgs = yield* sessions.messages({ sessionID: session.id })
    const last = msgs.findLast((msg) => msg.info.role === "assistant")
    expect(last?.info.role).toBe("assistant")
    if (last?.info.role === "assistant") {
      expect(last.info.error?.name).toBe("MessageAbortedError")
    }
  }),
)

// Agent variant

function freeConfig(url: string) {
  const test = providerCfg(url).provider.test
  const model = test.models["test-model"]
  return {
    model: "test/test-model",
    provider: {
      test: {
        ...test,
        models: {
          ...test.models,
          "test-model": { ...model, variants: { low: {} } },
          paid: { ...model, id: "paid", cost: { input: 1, output: 2 } },
          other: { ...model, id: "other" },
        },
      },
    },
  }
}

{
  const requests: LLM.StreamInput[] = []
  const isolated = testEffect(makePrompt({
    llm: {
      stream: (input) => {
        requests.push(input)
        return Stream.make(
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.textStart({ id: "txt" }),
          LLMEvent.textDelta({ id: "txt", text: "Listo" }),
          LLMEvent.textEnd({ id: "txt" }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        )
      },
    },
  }))
  isolated.instance(
    "solo gratis protege título, comando, ayudante y continuación sin afectar una selección manual de pago",
    () =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot({})
        yield* prompt.prompt({
          sessionID: chat.id,
          model: ref,
          parts: [{ type: "text", text: "Analiza\nel video", metadata: { lazunox_free_only: true } }],
        })
        yield* prompt.command({ sessionID: chat.id, command: "review", arguments: "", model: "test/test-model" })
        expect(requests.some((call) => call.agent.name === "title")).toBe(true)
        expect(requests.some((call) => call.parentSessionID === chat.id)).toBe(true)
        expect(requests.at(-1)?.sessionID).toBe(chat.id)
        for (const call of requests) {
          expect(call.model.id).toBe(ref.modelID)
          expect(call.freeOnly).toBe(true)
        }
        yield* prompt.command({ sessionID: chat.id, command: "manual", arguments: "", model: "test/paid" })
        expect(requests.at(-1)?.model.id).toBe(ModelV2.ID.make("paid"))
        expect(requests.at(-1)?.freeOnly).toBe(false)
      }),
    {
      config: {
        ...freeConfig("invalid-no-network"),
        agent: { title: { model: "test/paid" }, general: { model: "test/paid" } },
        command: {
          review: { template: "Revisa", model: "test/paid", agent: "general", subtask: true },
          manual: { template: "Continúa" },
        },
      },
    },
  )
}

for (const synthetic of [true, false]) {
  noLLMServer.instance(
    `solo gratis detiene el modelo de pago antes de enviar (marca sintética ${synthetic})`,
    () =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot({})
        const result = yield* prompt.prompt({
          sessionID: chat.id,
          model: { ...ref, modelID: ModelV2.ID.make("paid") },
          parts: [
            ...(synthetic ? [{ type: "text" as const, text: "Genera un video" }] : []),
            {
              type: "text",
              text: synthetic ? "" : "Genera un video",
              synthetic,
              ignored: synthetic,
              metadata: { lazunox_free_only: true },
            },
          ],
        })
        if (result.info.role !== "assistant") throw new Error("expected assistant message")
        expect(JSON.stringify(result.info.error)).toContain("siga siendo gratuito")
      }),
    { config: freeConfig("invalid-no-network") },
  )
}

it.instance("keeps free turns free for commands, including agent defaults, while honoring a paid selection", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...freeConfig(url),
      agent: { custom: { model: "test/paid" } },
      command: {
        report: { template: "report", model: "test/paid" },
        custom: { template: "custom", agent: "custom" },
        other: { template: "other", model: "test/other" },
      },
    }))
    const { prompt, chat } = yield* boot()
    for (const [command, model] of [
      ["report", "test/test-model"],
      ["custom", "test/test-model"],
      ["other", "test/test-model"],
      ["report", "test/paid"],
    ] as const) {
      yield* llm.text("done")
      yield* prompt.command({ sessionID: chat.id, model, command, arguments: "" })
    }
    expect((yield* llm.hits).map((hit) => hit.body.model)).toEqual(["test-model", "test-model", "other", "paid"])
  }),
)

noLLMServer.instance(
  "automatic notifications preserve a free conversation and its effort even with a paid build default",
  () =>
    Effect.gen(function* () {
      const { prompt, chat, sessions } = yield* boot()
      const input = { sessionID: chat.id, noReply: true, agent: "build" }
      yield* prompt.prompt({ ...input, model: ref, variant: "low", parts: [{ type: "text", text: "start" }] })
      const auto = yield* prompt.prompt({ ...input, parts: [{ type: "text", text: "wake", synthetic: true }] })
      if (auto.info.role !== "user") throw new Error("expected user message")
      expect(auto.info.model).toEqual({ ...ref, variant: "low" })
      const fork = yield* sessions.fork({ sessionID: chat.id })
      const resumed = yield* prompt.prompt({
        ...input,
        sessionID: fork.id,
        parts: [{ type: "text", text: "wake", synthetic: true }],
      })
      if (resumed.info.role !== "user") throw new Error("expected fork user message")
      expect(resumed.info.model).toEqual({ ...ref, variant: "low" })
      const shell = yield* prompt.shell({ sessionID: fork.id, agent: "build", command: "echo hello" })
      if (shell.info.role !== "assistant") throw new Error("expected shell result")
      expect(shell.info.modelID).toBe(ref.modelID)
      const paid = { ...ref, modelID: ModelV2.ID.make("paid") }
      const chosen = yield* prompt.prompt({ ...input, model: paid, parts: [{ type: "text", text: "switch" }] })
      if (chosen.info.role !== "user") throw new Error("expected user message")
      expect(chosen.info.model).toMatchObject(paid)
    }),
  {
    config: {
      ...freeConfig("http://localhost:1/v1"),
      agent: { build: { model: "test/paid" } },
    },
  },
)

it.instance("a configured title model cannot charge a free session", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...freeConfig(url),
      agent: { title: { model: "test/paid" } },
    }))
    const { prompt, sessions, chat } = yield* boot({})
    yield* llm.textMatch((hit) => JSON.stringify(hit.body).includes("Return it inside <title>"), "<title>Resumen</title>")
    yield* llm.textMatch((hit) => !JSON.stringify(hit.body).includes("Return it inside <title>"), "done")
    yield* prompt.prompt({ sessionID: chat.id, model: ref, parts: [{ type: "text", text: "analiza\nlos datos" }] })
    for (let i = 0; i < 50 && (yield* sessions.get(chat.id)).title !== "Resumen"; i++) yield* Effect.sleep("10 millis")
    expect((yield* sessions.get(chat.id)).title).toBe("Resumen")
    expect((yield* llm.hits).map((hit) => hit.body.model)).toEqual(["test-model", "test-model"])
  }),
)

noLLMServer.instance(
  "does not restore a variant removed from the model catalog",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const turn = { sessionID: session.id, parts: [{ type: "text" as const, text: "hello" }], noReply: true }
      yield* prompt.prompt({ ...turn, model: ref, variant: "retired" })
      const next = yield* prompt.prompt(turn)
      if (next.info.role !== "user") throw new Error("expected user message")
      expect(next.info.model).toMatchObject(ref)
      expect(next.info.model.variant).toBeUndefined()
      expect((yield* sessions.get(session.id)).model?.variant).toBe("default")
    }),
  { config: cfg },
)

it.instance("keeps the session variant on implicit prompts and commands, but respects an explicit reset", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => {
      const test = providerCfg(url).provider.test
      return {
        command: { probe: { template: "ping" } },
        provider: {
          test: {
            ...test,
            models: {
              "test-model": {
                ...test.models["test-model"],
                reasoning: true,
                variants: { high: { reasoningEffort: "high" }, low: { reasoningEffort: "low" } },
              },
            },
          },
        },
      }
    })
    const { prompt, chat } = yield* boot()
    const turn = { sessionID: chat.id, parts: [{ type: "text" as const, text: "hello" }] }
    yield* prompt.prompt({ ...turn, model: ref, variant: "high", noReply: true })
    yield* llm.text("follow-up")
    yield* prompt.prompt(turn)
    yield* llm.text("command")
    yield* prompt.command({ sessionID: chat.id, command: "probe", arguments: "" })
    yield* llm.text("override")
    yield* prompt.prompt({ ...turn, variant: "low" })
    yield* llm.text("reset")
    yield* prompt.prompt({ ...turn, model: ref })
    yield* llm.text("after reset")
    yield* prompt.prompt(turn)
    const hits = yield* llm.hits
    expect(hits.map((hit) => hit.body.model)).toEqual(Array(5).fill(ref.modelID))
    expect(hits.map((hit) => hit.body.reasoning_effort)).toEqual(["high", "high", "low", undefined, undefined])
  }),
)

noLLMServer.instance(
  "applies agent variant only when using agent model",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const other = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        model: { providerID: ProviderV2.ID.make("opencode"), modelID: ModelV2.ID.make("kimi-k2.5-free") },
        noReply: true,
        parts: [{ type: "text", text: "hello" }],
      })
      if (other.info.role !== "user") throw new Error("expected user message")
      expect(other.info.model.variant).toBeUndefined()

      const match = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "hello again" }],
      })
      if (match.info.role !== "user") throw new Error("expected user message")
      expect(match.info.model).toEqual({
        providerID: ProviderV2.ID.make("test"),
        modelID: ModelV2.ID.make("test-model"),
        variant: "xhigh",
      })
      expect(match.info.model.variant).toBe("xhigh")

      const override = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        variant: "high",
        parts: [{ type: "text", text: "hello third" }],
      })
      if (override.info.role !== "user") throw new Error("expected user message")
      expect(override.info.model.variant).toBe("high")

      yield* sessions.remove(session.id)
    }),
  {
    config: {
      ...cfg,
      provider: {
        ...cfg.provider,
        test: {
          ...cfg.provider.test,
          models: {
            "test-model": {
              ...cfg.provider.test.models["test-model"],
              variants: { xhigh: {}, high: {} },
            },
          },
        },
      },
      agent: {
        build: {
          model: "test/test-model",
          variant: "xhigh",
        },
      },
    },
  },
)

// Agent / command resolution errors

noLLMServer.instance(
  "unknown agent throws typed error",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .prompt({
          sessionID: session.id,
          agent: "nonexistent-agent-xyz",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(err).not.toBeInstanceOf(TypeError)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain('Agent not found: "nonexistent-agent-xyz"')
        }
      }
    }),
  30_000,
)

noLLMServer.instance(
  "unknown agent error includes available agent names",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .prompt({
          sessionID: session.id,
          agent: "nonexistent-agent-xyz",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain("build")
        }
      }
    }),
  30_000,
)

noLLMServer.instance(
  "unknown command throws typed error with available names",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .command({
          sessionID: session.id,
          command: "nonexistent-command-xyz",
          arguments: "",
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(err).not.toBeInstanceOf(TypeError)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain('Command not found: "nonexistent-command-xyz"')
          expect(err.data.message).toContain("init")
        }
      }
    }),
  30_000,
)

// Lazunox R2 (rebobinar «solo código»): la nota para el modelo viaja UNA vez con el siguiente mensaje de la persona.
it.instance("nota de rebobinar solo código: llega al modelo con el siguiente mensaje, una sola vez", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const revert = yield* SessionRevert.Service
    const chat = yield* sessions.create({ title: "Nota rebobinar" })
    yield* revert.guardarNota(chat.id, "NOTA-REBOBINAR a.txt vuelve a leerlo")
    yield* llm.text("uno")
    yield* llm.text("dos")

    yield* prompt.prompt({ sessionID: chat.id, agent: "build", model: ref, parts: [{ type: "text", text: "hola" }] })
    yield* prompt.prompt({ sessionID: chat.id, agent: "build", model: ref, parts: [{ type: "text", text: "sigue" }] })

    const inputs = yield* llm.inputs
    expect(inputs).toHaveLength(2)
    const cuenta = (body: unknown) => JSON.stringify(body).split("NOTA-REBOBINAR").length - 1
    expect(cuenta(inputs[0])).toBe(1)
    expect(cuenta(inputs[1])).toBe(1) // sigue en el historial, pero no se volvió a añadir
    expect(yield* revert.consumirNota(chat.id)).toBeUndefined()
  }),
)

raceNoLLMServer.instance(
  "V29 R2 shell-expanded templates are excluded from reviewer human text",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({})
      const started = defer<void>()
      processorCreateStarted.push(started.resolve)
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          processorCreateStarted.length = 0
        }),
      )
      const fiber = yield* prompt
        .command({ sessionID: chat.id, command: "probe", arguments: "" })
        .pipe(Effect.forkScoped)
      yield* Effect.promise(() => started.promise)
      const messages = yield* sessions.messages({ sessionID: chat.id })
      expect(JSON.stringify(messages)).toContain("TEMPLATE_SHELL_OUTPUT")
      expect(PermissionReview.userTexts(messages)).toEqual([])
      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  { config: { ...cfg, command: { probe: { template: "Probe: !`printf TEMPLATE_SHELL_OUTPUT`" } } } },
)

it.instance(
  "loop carries file evidence through repeated preventive compactions and writes the result exactly once",
  () =>
    Effect.gen(function* () {
      const cycles = Number(process.env.LAZUNOX_TEST_COMPACTIONS ?? 3)
      expect(Number.isInteger(cycles) && cycles >= 3 && cycles <= 100).toBe(true)
      const { dir, llm } = yield* useServerConfig((url) => ({
        ...providerCfg(url),
        // No retained tail: the next read must depend on the latest summary.
        compaction: { auto: true, tail_turns: 0 },
      }))
      const fs = yield* FSUtil.Service
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "File evidence across compactions",
        permission: [
          { permission: "read", pattern: "*", action: "allow" },
          { permission: "edit", pattern: "result.txt", action: "allow" },
        ],
      })
      const system = `keep-order-${crypto.randomUUID()}`
      const goal = `Join the codes from files 1 through ${cycles} with / in result.txt, in numerical order.`
      const output = path.join(dir, "result.txt")
      const files = Array.from({ length: cycles }, (_, i) => path.join(dir, `${i + 1}.txt`))
      const codes = files.map(() => crypto.randomUUID())
      // The summaries lose the ordering decision on purpose. Only the original request can restore it.
      const checkpoint = (n: number) => n === 0 ? goal : `Read ${n} files. Codes: ${codes.slice(0, n).join("/")}.`
      yield* prompt.prompt({
        sessionID: chat.id,
        model: ref,
        agent: "build",
        system,
        noReply: true,
        parts: [{ type: "text", text: goal }],
      })

      // Simulate provider token accounting only. Never advance if the model lost
      // the previous checkpoint or the summarizer did not see the new tool result.
      for (const [i, filePath] of files.entries()) {
        const code = codes[i]!
        yield* writeText(filePath, code)
        yield* llm.pushMatch(
          ({ body }) => {
            const request = JSON.stringify(body.messages)
            return request.includes(system) && request.includes(goal) && request.includes(checkpoint(i))
          },
          reply().tool("read", { filePath }).usage({ input: 95_000, output: 50 }),
        )
        yield* llm.textMatch(({ body }) => {
          const request = JSON.stringify(body.messages)
          return request.includes(checkpoint(i)) && request.includes(code) && request.includes("[Tool result]")
        }, checkpoint(i + 1))
      }

      const expected = codes.join("/")
      yield* llm.toolMatch(
        ({ body }) => {
          const request = JSON.stringify(body.messages)
          return request.includes(system) && request.includes(goal) && request.includes(checkpoint(cycles))
        },
        "write",
        { filePath: output, content: expected },
      )
      yield* llm.textMatch(
        ({ body }) => JSON.stringify(body.messages).includes(checkpoint(cycles)) && JSON.stringify(body.messages).includes('"role":"tool"'),
        "order verified",
      )
      const result = yield* prompt.loop({ sessionID: chat.id })
      expect(yield* llm.pending).toBe(0)
      expect(yield* llm.hits).toHaveLength(cycles * 2 + 2)
      expect(result.parts.some((p) => p.type === "text" && p.text === "order verified")).toBe(true)
      const rows = yield* sessions.messages({ sessionID: chat.id })
      const parts = rows.flatMap((m) => m.parts)
      // The request is stored once. Each summary keeps one bounded quote of it, and a request carries only the latest quote.
      const quotes = parts.filter((p) => p.type === "text" && !!p.metadata?.lazunoxPedidos)
      expect(quotes).toHaveLength(cycles)
      expect(parts.filter((p) => p.type === "text" && !quotes.includes(p) && p.text.includes(goal))).toHaveLength(1)
      expect(JSON.stringify((yield* llm.hits).at(-1)!.body.messages).split("Citas de la persona")).toHaveLength(2)
      const markers = parts.filter((p) => p.type === "compaction")
      expect(markers).toHaveLength(cycles)
      expect(markers.every((p) => p.auto && !p.overflow && !p.tail_start_id)).toBe(true)
      expect(rows.filter((m) => m.info.role === "assistant" && m.info.summary && !m.info.error)).toHaveLength(cycles)
      const tools = parts.filter((p) => p.type === "tool")
      expect(tools.map((p) => p.tool)).toEqual([...files.map(() => "read"), "write"])
      expect(tools.every((p) => p.state.status === "completed")).toBe(true)
      expect(yield* fs.readFileString(output)).toBe(expected)
      for (const [i, filePath] of files.entries()) expect(yield* fs.readFileString(filePath)).toBe(codes[i])
    }),
  120_000,
)
