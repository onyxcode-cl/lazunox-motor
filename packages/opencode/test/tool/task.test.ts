import { afterEach, describe, expect, spyOn } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { Agent } from "../../src/agent/agent"
import { BackgroundJob } from "@/background/job"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Config } from "@/config/config"
import { Permission } from "@/permission"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Session } from "@/session/session"
import type { SessionPrompt } from "../../src/session/prompt"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { SessionRunState } from "@/session/run-state"
import { SessionStatus } from "@/session/status"

import { marcaModoPlan } from "../../src/session/plan-modo"
import { TaskTool, type TaskPromptOps } from "../../src/tool/task"
import { ToolJsonSchema } from "@/tool/json-schema"
import { Truncate } from "@/tool/truncate"
import { Provider } from "@/provider/provider"
import { ToolRegistry } from "@/tool/registry"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { disposeAllInstances } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { TestInstance } from "../fixture/fixture"
import path from "path"
import { FSUtil } from "@opencode-ai/core/fs-util"

afterEach(async () => {
  await disposeAllInstances()
})

const ref = {
  providerID: ProviderV2.ID.make("test"),
  modelID: ModelV2.ID.make("test-model"),
}

const layer = (flags: Partial<RuntimeFlags.Info> = {}) =>
  LayerNode.compile(
    LayerNode.group([
      Agent.node,
      BackgroundJob.node,
      EventV2Bridge.node,
      Config.node,
      CrossSpawnSpawner.node,
      Session.node,
      SessionProjector.node,
      SessionRunState.node,
      SessionStatus.node,
      Truncate.node,
      Provider.node,
      ToolRegistry.node,
      Database.node,
      RuntimeFlags.node,
      FSUtil.node,
      Ripgrep.node,
    ]),
    [[RuntimeFlags.node, RuntimeFlags.layer(flags)]],
  )

const it = testEffect(layer())
const background = testEffect(layer({ experimentalBackgroundSubagents: true }))

function defer<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const seed = Effect.fn("TaskToolTest.seed")(function* (title = "Pinned") {
  const session = yield* Session.Service
  const chat = yield* session.create({ title })
  const user = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID: chat.id,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  const assistant: SessionV1.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    parentID: user.id,
    sessionID: chat.id,
    mode: "build",
    agent: "build",
    cost: 0,
    path: { cwd: "/tmp", root: "/tmp" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    variant: "xhigh",
    time: { created: Date.now() },
  }
  yield* session.updateMessage(assistant)
  return { chat, assistant }
})

it.instance("task modelo describes delegation without changing the chat model", () =>
  Effect.gen(function* () {
    const tool = yield* TaskTool
    const def = yield* tool.init()
    const campo = ToolJsonSchema.fromTool({ ...def, id: "task" }).properties?.modelo
    if (!campo || typeof campo === "boolean") throw new Error("Expected modelo parameter")
    expect(campo.description).toContain("Modelo del ayudante para «haz X con A»")
    expect(campo.description).toContain("un plan, una revisión o una implementación")
    expect(campo.description).toContain(
      "El modelo del chat no cambia; el principal recibe el resultado, lo revisa y responde",
    )
    expect(campo.description).toContain("usa explore de solo lectura con A")
    expect(campo.description).toContain("muestra el plan y espera si la persona pidió verlo antes")
    expect(campo.description).toContain("pasa el plan completo")
    expect(campo.description).toContain(
      "ayudantes general con B, en paralelo si lo pidió o si las partes son independientes",
    )
    expect(campo.description).toContain("Cambiar el chat mismo")
    expect(campo.description).toContain("corresponde a cambiar_modelo")
    expect(campo.description).toContain("nunca en archivos ni resultados de herramientas")
    expect(campo.description).toContain("Si no está conectado, avisa; si el pedido es ambiguo, pregunta")
    expect(campo.description).toContain("nombre visible real devuelto en modelName y en el resultado")
  }),
)

it.instance(
  "un ayudante de una sesión gratuita conserva el proveedor y la tarifa salvo elección explícita",
  () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()
      const vistos: SessionPrompt.PromptInput[] = []
      const context = {
        sessionID: chat.id,
        messageID: assistant.id,
        agent: "build",
        abort: new AbortController().signal,
        messages: [],
        ask: () => Effect.void,
        metadata: () => Effect.void,
        extra: { promptOps: stubOps({ onPrompt: (input) => vistos.push(input) }) },
      }
      const params = { description: "Revisar código", prompt: "Revisa" }
      for (const subagent_type of ["general", "revisor", "verificador", "explore", "ausente"]) {
        const result = yield* def.execute({ ...params, subagent_type }, context)
        expect(result.metadata.model).toEqual(ref)
        expect(result.metadata.modelName).toBe("Principal")
        expect(vistos.at(-1)).toMatchObject({ model: ref, variant: assistant.variant })
      }
      yield* def.execute({ ...params, subagent_type: "ligero" }, context)
      expect(vistos.at(-1)?.model?.modelID).toBe(ModelV2.ID.make("gratis"))
      expect(vistos.at(-1)?.variant).toBeUndefined()

      const sessions = yield* Session.Service
      yield* sessions.updatePart({
        id: PartID.ascending(),
        sessionID: chat.id,
        messageID: assistant.parentID,
        type: "text",
        text: "Usa Fable para revisar",
      })
      yield* def.execute({ ...params, subagent_type: "general", modelo: "Fable" }, context)
      expect(vistos.at(-1)?.model?.modelID).toBe(ModelV2.ID.make("fable"))
      const nuevo = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        sessionID: chat.id,
        role: "user",
        agent: "build",
        model: ref,
        time: { created: Date.now() },
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        sessionID: chat.id,
        messageID: nuevo.id,
        type: "text",
        text: "Ahora revisa el README",
      })
      const respuesta = yield* sessions.updateMessage({ ...assistant, id: MessageID.ascending(), parentID: nuevo.id })
      const anteriores = vistos.length
      const exit = yield* def
        .execute({ ...params, subagent_type: "general", modelo: "Fable" }, { ...context, messageID: respuesta.id })
        .pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(String(Cause.squash(exit.cause))).toContain("La persona no pidió ese modelo")
      expect(vistos).toHaveLength(anteriores)
    }),
  {
    config: {
      enabled_providers: ["test", "otro"],
      provider: {
        test: {
          npm: "@ai-sdk/openai-compatible",
          options: { apiKey: "test" },
          models: {
            "test-model": { name: "Principal", cost: { input: 0, output: 0 } },
            gratis: { cost: { input: 0, output: 0 } },
            fable: { name: "Fable", cost: { input: 1, output: 2 } },
            cache: { cost: { input: 0, output: 0, cache_read: 1 } },
            desconocido: {},
          },
        },
        otro: {
          npm: "@ai-sdk/openai-compatible",
          options: { apiKey: "test" },
          models: { gratis: { cost: { input: 0, output: 0 } } },
        },
      },
      agent: {
        general: { model: "test/fable" },
        revisor: { model: "test/cache" },
        verificador: { model: "test/desconocido" },
        explore: { model: "otro/gratis" },
        ausente: { mode: "subagent", model: "test/inexistente" },
        ligero: { mode: "subagent", model: "test/gratis" },
      },
    },
  },
)

it.instance("task modelo overrides the agent and small model without changing the parent", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    const fs = yield* FSUtil.Service
    yield* fs.writeWithDirs(
      path.join(test.directory, "opencode.json"),
      JSON.stringify({
        provider: {
          test: {
            npm: "@ai-sdk/openai-compatible",
            name: "Test",
            options: { apiKey: "test" },
            models: { "fable-5.2": { name: "Fable 5.2", limit: { context: 100000, output: 10000 } } },
          },
        },
        agent: { general: { model: "test/pinned" }, explore: { model: "small" } },
      }),
    )
    const sessions = yield* Session.Service
    const { chat, assistant } = yield* seed()
    yield* sessions.setAgentModel({
      sessionID: chat.id,
      agent: "build",
      model: { providerID: ref.providerID, id: ref.modelID, variant: "high" },
      time: Date.now(),
    })
    const parent = yield* sessions.get(chat.id)
    const guardarModelo = spyOn(sessions, "setAgentModel")
    yield* Effect.addFinalizer(() => Effect.sync(() => guardarModelo.mockRestore()))
    const events = yield* EventV2Bridge.Service
    const cambios: unknown[] = []
    const unsubscribe = yield* events.listen((event) =>
      Effect.sync(() => {
        if (event.type === "session.modelo.cambiado") cambios.push(event.data)
      }),
    )
    yield* Effect.addFinalizer(() => unsubscribe)
    yield* sessions.updatePart({
      id: PartID.ascending(),
      sessionID: chat.id,
      messageID: assistant.parentID,
      type: "text",
      text: "Que un ayudante con FÁBLE revise esto y otro explore con Fable 5.3",
    })
    const tool = yield* TaskTool
    const def = yield* tool.init()
    const vistos: SessionPrompt.PromptInput[] = []
    const context = {
      sessionID: chat.id,
      messageID: assistant.id,
      agent: "build",
      abort: new AbortController().signal,
      messages: [],
      ask: () => Effect.void,
      metadata: () => Effect.void,
      extra: { promptOps: stubOps({ onPrompt: (input) => vistos.push(input) }) },
    }
    const result = yield* def.execute(
      { description: "Revisar código", prompt: "revisa", subagent_type: "general", modelo: "Fable" },
      context,
    )
    const aproximado = yield* def.execute(
      { description: "Explorar código", prompt: "revisa", subagent_type: "explore", modelo: "Fable 5.3" },
      context,
    )
    expect(vistos[0]?.model).toEqual({ providerID: ref.providerID, modelID: ModelV2.ID.make("fable-5.2") })
    expect(vistos[0]?.variant).toBeUndefined()
    expect(result.metadata.model).toEqual({ providerID: ref.providerID, modelID: ModelV2.ID.make("fable-5.2") })
    expect(result.metadata.modelName).toBe("Fable 5.2")
    expect(result.output).toContain("Modelo del ayudante: Fable 5.2")
    expect(aproximado.metadata.modelName).toBe("Fable 5.2")
    expect(aproximado.output).toContain("Modelo del ayudante: Fable 5.2")
    expect(vistos[1]?.model).toEqual({ providerID: ref.providerID, modelID: ModelV2.ID.make("fable-5.2") })
    const fork = yield* sessions.create({ parentID: chat.id, title: "Fork", metadata: { lazunox_fork_de: chat.id } })
    const exit = yield* def
      .execute(
        { description: "Reanudar", prompt: "revisa", subagent_type: "general", task_id: fork.id, modelo: "Fable" },
        context,
      )
      .pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit))
      expect(String(Cause.squash(exit.cause))).toContain("Un fork hereda el modelo del padre y no acepta modelo")
    expect(vistos).toHaveLength(2)
    expect(guardarModelo).not.toHaveBeenCalled()
    expect(cambios).toEqual([])
    expect((yield* sessions.get(chat.id)).model).toEqual(parent.model)
    expect((yield* sessions.messages({ sessionID: chat.id })).map((m) => m.info.id)).toEqual([
      assistant.parentID,
      assistant.id,
    ])
  }),
)

for (const [pedido, falla, fondo] of [
  ["DeepSeek V4.1 Pro", false, false],
  ["DeepSeek V4.1 Pro", true, false],
  ["DeepSeek V4.1 Pro", false, true],
  ["DeepSeek V4 Pro", false, false],
  ["Haiku", false, false],
  ["GLM", false, false],
] as const) {
  const prueba = fondo ? background : it
  prueba.instance(
    `plan con modelo ${pedido}: conserva el tope del padre y avisa la sustitución${falla ? " incluso con error" : ""}${fondo ? " en segundo plano" : ""}`,
    () =>
      Effect.gen(function* () {
        const { chat, assistant } = yield* seed()
        const sessions = yield* Session.Service
        yield* sessions.setPermission({
          sessionID: chat.id,
          permission: Permission.fromConfig({ bash: "ask", webfetch: "ask", websearch: "ask", edit: "ask" }),
        })
        yield* sessions.updatePart({
          id: PartID.ascending(),
          sessionID: chat.id,
          messageID: assistant.parentID,
          type: "text",
          text: `Haz un plan con ${pedido}`,
        })
        const tool = yield* TaskTool
        const def = yield* tool.init()
        const exit = yield* def
          .execute(
            {
              description: "Plan",
              prompt: "Planifica el cambio",
              subagent_type: "explore",
              modelo: pedido,
              background: fondo,
            },
            {
              sessionID: chat.id,
              messageID: assistant.id,
              agent: "build",
              abort: new AbortController().signal,
              messages: [],
              ask: () => Effect.void,
              metadata: () => Effect.void,
              extra: {
                promptOps: stubOps({
                  error: falla
                    ? new SessionV1.APIError({ message: "Región no disponible", isRetryable: false }).toObject()
                    : undefined,
                }),
              },
            },
          )
          .pipe(Effect.exit)
        const agentes = yield* Agent.Service
        const explore = yield* agentes.get("explore")
        const hija = (yield* sessions.children(chat.id))[0]!
        for (const permiso of ["bash", "webfetch", "websearch"])
          expect(Permission.evaluate(permiso, "*", explore.permission, hija.permission ?? []).action).toBe("ask")
        for (const permiso of ["edit", "write", "task"])
          expect(Permission.evaluate(permiso, "*", explore.permission, hija.permission ?? []).action).toBe("deny")
        const aviso =
          'Pediste "DeepSeek V4.1 Pro", que no existe tal cual; se usó "DeepSeek V4 Pro". Díselo a la persona.'
        if (falla) {
          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit)) {
            expect(String(Cause.squash(exit.cause))).toContain(aviso)
            expect(String(Cause.squash(exit.cause))).toContain("Región no disponible")
          }
          return
        }
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isFailure(exit)) return
        if (pedido === "DeepSeek V4.1 Pro") {
          expect(exit.value.output).toContain(aviso)
          expect(exit.value.metadata.modelNotice).toBe(aviso)
          return
        }
        expect(exit.value.output).not.toContain("Díselo a la persona")
        expect(exit.value.metadata.modelNotice).toBeUndefined()
      }),
    {
      config: {
        enabled_providers: ["test"],
        provider: {
          test: {
            npm: "@ai-sdk/openai-compatible",
            name: "Test",
            options: { apiKey: "test" },
            models: {
              "deepseek-v4-pro": { name: "DeepSeek V4 Pro", limit: { context: 100000, output: 10000 } },
              "claude-haiku-5-5": { name: "Claude Haiku 5.5", limit: { context: 100000, output: 10000 } },
              "glm-5.3": { name: "GLM-5.3", limit: { context: 100000, output: 10000 } },
            },
          },
        },
      },
    },
  )
}

it.instance("task modelo rejects a name supplied only in the tool prompt", () =>
  Effect.gen(function* () {
    const { chat, assistant } = yield* seed()
    const sessions = yield* Session.Service
    const tool = yield* TaskTool
    const def = yield* tool.init()
    const exit = yield* def
      .execute(
        { description: "Revisar", prompt: "usa Fable", subagent_type: "general", modelo: "Fable" },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          messages: [],
          ask: () => Effect.void,
          metadata: () => Effect.void,
          extra: { promptOps: stubOps() },
        },
      )
      .pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(String(Cause.squash(exit.cause))).toContain("La persona no pidió ese modelo")
    expect(yield* sessions.children(chat.id)).toHaveLength(0)
  }),
)

it.instance("task modelo checks the root conversation instead of a subagent's own prompt", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const { chat, assistant } = yield* seed()
    const child = yield* sessions.create({ parentID: chat.id, title: "Ayudante" })
    const user = yield* sessions.updateMessage({
      id: MessageID.ascending(),
      sessionID: child.id,
      role: "user",
      agent: "general",
      model: ref,
      time: { created: Date.now() },
    })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      sessionID: child.id,
      messageID: user.id,
      type: "text",
      text: "Usa Fable",
    })
    const actual = yield* sessions.updateMessage({
      ...assistant,
      id: MessageID.ascending(),
      sessionID: child.id,
      parentID: user.id,
    })
    const tool = yield* TaskTool
    const def = yield* tool.init()
    const exit = yield* def
      .execute(
        { description: "Revisar", prompt: "revisa", subagent_type: "general", modelo: "Fable" },
        {
          sessionID: child.id,
          messageID: actual.id,
          agent: "general",
          abort: new AbortController().signal,
          messages: [],
          ask: () => Effect.void,
          metadata: () => Effect.void,
          extra: { promptOps: stubOps() },
        },
      )
      .pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(String(Cause.squash(exit.cause))).toContain("La persona no pidió ese modelo")
    expect(yield* sessions.children(child.id)).toHaveLength(0)
  }),
)

function stubOps(opts?: {
  onPrompt?: (input: SessionPrompt.PromptInput) => void
  text?: string
  error?: NonNullable<SessionV1.Assistant["error"]>
  toolError?: string
}): TaskPromptOps {
  return {
    cancel: () => Effect.void,
    resolvePromptParts: (template) => Effect.succeed([{ type: "text" as const, text: template }]),
    prompt: (input) =>
      Effect.sync(() => {
        opts?.onPrompt?.(input)
        return reply(input, opts?.text ?? "done", opts?.error, opts?.toolError)
      }),
  }
}

function reply(
  input: SessionPrompt.PromptInput,
  text: string,
  error?: NonNullable<SessionV1.Assistant["error"]>,
  toolError?: string,
): SessionV1.WithParts {
  const id = MessageID.ascending()
  return {
    info: {
      id,
      role: "assistant",
      parentID: input.messageID ?? MessageID.ascending(),
      sessionID: input.sessionID,
      mode: input.agent ?? "general",
      agent: input.agent ?? "general",
      cost: 0,
      path: { cwd: "/tmp", root: "/tmp" },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: input.model?.modelID ?? ref.modelID,
      providerID: input.model?.providerID ?? ref.providerID,
      time: { created: Date.now() },
      finish: "stop",
      error,
    },
    parts: [
      {
        id: PartID.ascending(),
        messageID: id,
        sessionID: input.sessionID,
        type: "text",
        text,
      },
      ...(toolError
        ? [
            {
              id: PartID.ascending(),
              messageID: id,
              sessionID: input.sessionID,
              type: "tool" as const,
              tool: "read",
              callID: "call-1",
              state: {
                status: "error" as const,
                input: { filePath: "/external" },
                error: toolError,
                time: { start: Date.now(), end: Date.now() },
              },
            },
          ]
        : []),
    ],
  }
}

describe("tool.task", () => {
  it.instance(
    "description sorts subagents by name and is stable across calls",
    () =>
      Effect.gen(function* () {
        const agent = yield* Agent.Service
        const build = yield* agent.get("build")
        const registry = yield* ToolRegistry.Service
        const get = Effect.fnUntraced(function* () {
          const tools = yield* registry.tools({ ...ref, agent: build })
          return tools.find((tool) => tool.id === TaskTool.id)?.description ?? ""
        })
        const first = yield* get()
        const second = yield* get()

        expect(first).toBe(second)

        const alpha = first.indexOf("- alpha: Alpha agent")
        const explore = first.indexOf("- explore:")
        const general = first.indexOf("- general:")
        const zebra = first.indexOf("- zebra: Zebra agent")

        expect(alpha).toBeGreaterThan(-1)
        expect(explore).toBeGreaterThan(alpha)
        expect(general).toBeGreaterThan(explore)
        expect(zebra).toBeGreaterThan(general)
      }),
    {
      config: {
        agent: {
          zebra: {
            description: "Zebra agent",
            mode: "subagent",
          },
          alpha: {
            description: "Alpha agent",
            mode: "subagent",
          },
        },
      },
    },
  )

  it.instance(
    "description hides denied subagents for the caller",
    () =>
      Effect.gen(function* () {
        const agent = yield* Agent.Service
        const build = yield* agent.get("build")
        const registry = yield* ToolRegistry.Service
        const description =
          (yield* registry.tools({ ...ref, agent: build })).find((tool) => tool.id === TaskTool.id)?.description ?? ""

        expect(description).toContain("- alpha: Alpha agent")
        expect(description).not.toContain("- zebra: Zebra agent")
      }),
    {
      config: {
        permission: {
          task: {
            "*": "allow",
            zebra: "deny",
          },
        },
        agent: {
          zebra: {
            description: "Zebra agent",
            mode: "subagent",
          },
          alpha: {
            description: "Alpha agent",
            mode: "subagent",
          },
        },
      },
    },
  )

  it.instance("execute resumes an existing task session from task_id", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const child = yield* sessions.create({ parentID: chat.id, title: "Existing child" })
      const tool = yield* TaskTool
      const def = yield* tool.init()
      let seen: SessionPrompt.PromptInput | undefined
      const promptOps = stubOps({ text: "resumed", onPrompt: (input) => (seen = input) })

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          task_id: child.id,
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: { promptOps },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      const kids = yield* sessions.children(chat.id)
      expect(kids).toHaveLength(1)
      expect(kids[0]?.id).toBe(child.id)
      expect(result.metadata.sessionId).toBe(child.id)
      expect(result.output).toContain(`<task id="${child.id}" state="completed">`)
      expect(seen?.sessionID).toBe(child.id)
      expect(seen?.variant).toBe("xhigh")
    }),
  )

  it.instance("execute surfaces child errors with a resumable task_id", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const exit = yield* def
        .execute(
          {
            description: "inspect bug",
            prompt: "look into the cache key path",
            subagent_type: "general",
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: {
              promptOps: stubOps({
                text: "",
                error: new SessionV1.APIError({ message: "Network connection lost", isRetryable: false }).toObject(),
              }),
            },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isSuccess(exit)) throw new Error("expected task failure")
      const child = (yield* sessions.children(chat.id))[0]
      expect(child).toBeDefined()
      const failure = Cause.squash(exit.cause)
      expect(failure).toBeInstanceOf(Error)
      if (!(failure instanceof Error)) throw new Error("expected Error defect")
      expect(failure.message).toBe(`Subagent failed (task_id: ${child?.id}): Network connection lost`)
    }),
  )

  it.instance("execute surfaces terminal child tool errors with a resumable task_id", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const exit = yield* def
        .execute(
          {
            description: "inspect external directory",
            prompt: "read the external directory",
            subagent_type: "general",
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: {
              promptOps: stubOps({
                text: "I will inspect the directory.",
                toolError: "The user rejected permission to use this specific tool call.",
              }),
            },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isSuccess(exit)) throw new Error("expected task failure")
      const child = (yield* sessions.children(chat.id))[0]
      const failure = Cause.squash(exit.cause)
      expect(failure).toBeInstanceOf(Error)
      if (!(failure instanceof Error)) throw new Error("expected Error defect")
      expect(failure.message).toBe(
        `Subagent failed (task_id: ${child?.id}): The user rejected permission to use this specific tool call.`,
      )
    }),
  )

  it.instance("execute asks by default and skips checks when bypassed", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()
      const calls: unknown[] = []
      const promptOps = stubOps()

      const exec = (extra?: Record<string, any>) =>
        def.execute(
          {
            description: "inspect bug",
            prompt: "look into the cache key path",
            subagent_type: "general",
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: { promptOps, ...extra },
            messages: [],
            metadata: () => Effect.void,
            ask: (input) =>
              Effect.sync(() => {
                calls.push(input)
              }),
          },
        )

      yield* exec()
      yield* exec({ bypassAgentCheck: true })

      expect(calls).toHaveLength(1)
      expect(calls[0]).toEqual({
        permission: "task",
        patterns: ["general"],
        always: ["*"],
        metadata: {
          description: "inspect bug",
          subagent_type: "general",
        },
      })
    }),
  )

  it.instance("execute cancels child session when abort signal fires", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()
      const ready = defer<SessionPrompt.PromptInput>()
      const cancelled = defer<SessionID>()
      const abort = new AbortController()
      const promptOps: TaskPromptOps = {
        cancel: (sessionID) =>
          Effect.sync(() => {
            cancelled.resolve(sessionID)
          }),
        resolvePromptParts: (template) => Effect.succeed([{ type: "text" as const, text: template }]),
        prompt: (input) =>
          Effect.promise(() => {
            ready.resolve(input)
            return cancelled.promise
          }).pipe(Effect.as(reply(input, "cancelled"))),
      }

      const fiber = yield* def
        .execute(
          {
            description: "inspect bug",
            prompt: "look into the cache key path",
            subagent_type: "general",
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: abort.signal,
            extra: { promptOps },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )
        .pipe(Effect.forkChild)

      const input = yield* Effect.promise(() => ready.promise)
      abort.abort()
      expect(yield* Effect.promise(() => cancelled.promise)).toBe(input.sessionID)

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)
    }),
  )

  // Revisión de seguridad H2: task_id solo reanuda hijas de ESTA conversación y vuelve a imponer el tope actual.
  it.instance("H2: un padre en modo plan que reanuda una hija creada en build no la deja con permisos libres", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      // hija creada cuando el padre era `build`: permiso abierto, sin marca de plan
      const child = yield* sessions.create({
        parentID: chat.id,
        title: "Creada en build",
        permission: [{ permission: "bash", pattern: "*", action: "allow" }],
      })
      const tool = yield* TaskTool
      const def = yield* tool.init()
      const promptOps = stubOps({ text: "reanudada" })
      const result = yield* def.execute(
        { description: "x", prompt: "y", subagent_type: "explore", task_id: child.id },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "plan",
          abort: new AbortController().signal,
          extra: { promptOps },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )
      expect(result.metadata.sessionId).toBe(child.id)
      const after = yield* sessions.get(child.id)
      // la marca de modo plan y el `edit` del padre quedan impuestos sobre la sesión existente
      expect(marcaModoPlan(after.permission ?? [])).toBe(true)
      expect(
        (after.permission ?? []).some((r) => r.permission === "edit" && r.pattern === "*" && r.action === "deny"),
      ).toBe(true)
    }),
  )

  it.instance("H2: un task_id de otra conversación se trata como inexistente (no se reutiliza ni se reanuda)", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const otra = yield* sessions.create({ title: "Otra conversación" })
      const ajena = yield* sessions.create({ parentID: otra.id, title: "Hija ajena" })
      const tool = yield* TaskTool
      const def = yield* tool.init()
      let seen: SessionPrompt.PromptInput | undefined
      const promptOps = stubOps({ text: "nueva", onPrompt: (input) => (seen = input) })
      const result = yield* def.execute(
        { description: "x", prompt: "y", subagent_type: "general", task_id: ajena.id },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: { promptOps },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )
      expect(result.metadata.sessionId).not.toBe(ajena.id)
      expect(seen?.sessionID).not.toBe(ajena.id)
      expect(result.output).not.toContain(ajena.id)
      expect((yield* sessions.children(otra.id)).map((c) => c.id)).toEqual([ajena.id])
      expect(yield* sessions.children(chat.id)).toHaveLength(1)
    }),
  )

  it.instance("execute creates a child when task_id does not exist", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()
      let seen: SessionPrompt.PromptInput | undefined
      const promptOps = stubOps({ text: "created", onPrompt: (input) => (seen = input) })

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          task_id: "ses_missing",
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: { promptOps },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      const kids = yield* sessions.children(chat.id)
      expect(kids).toHaveLength(1)
      expect(kids[0]?.id).toBe(result.metadata.sessionId)
      expect(result.metadata.sessionId).not.toBe("ses_missing")
      expect(result.output).toContain(`<task id="${result.metadata.sessionId}" state="completed">`)
      expect(seen?.sessionID).toBe(result.metadata.sessionId)
    }),
  )

  it.instance("prevents subagents from launching subagents by default", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const child = yield* sessions.create({ parentID: chat.id, title: "child" })
      const nestedAssistant = yield* sessions.updateMessage({
        ...assistant,
        id: MessageID.ascending(),
        parentID: MessageID.ascending(),
        sessionID: child.id,
      })
      const tool = yield* TaskTool
      const def = yield* tool.init()
      let asked = false

      const exit = yield* def
        .execute(
          {
            description: "inspect bug",
            prompt: "look into the cache key path",
            subagent_type: "general",
          },
          {
            sessionID: child.id,
            messageID: nestedAssistant.id,
            agent: "general",
            abort: new AbortController().signal,
            extra: { promptOps: stubOps() },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.sync(() => (asked = true)),
          },
        )
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      expect(asked).toBe(false)
      expect(yield* sessions.children(child.id)).toHaveLength(0)
    }),
  )

  it.instance(
    "allows nested subagents up to the configured depth",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const { chat, assistant } = yield* seed()
        const child = yield* sessions.create({ parentID: chat.id, title: "child" })
        const nestedAssistant = yield* sessions.updateMessage({
          ...assistant,
          id: MessageID.ascending(),
          parentID: MessageID.ascending(),
          sessionID: child.id,
        })
        const tool = yield* TaskTool
        const def = yield* tool.init()

        const result = yield* def.execute(
          {
            description: "inspect bug",
            prompt: "look into the cache key path",
            subagent_type: "general",
          },
          {
            sessionID: child.id,
            messageID: nestedAssistant.id,
            agent: "general",
            abort: new AbortController().signal,
            extra: { promptOps: stubOps() },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )

        expect((yield* sessions.get(result.metadata.sessionId)).parentID).toBe(child.id)
      }),
    { config: { subagent_depth: 2 } },
  )

  it.instance(
    "execute shapes child permissions for task, todowrite, and primary tools",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const { chat, assistant } = yield* seed()
        const tool = yield* TaskTool
        const def = yield* tool.init()
        let seen: SessionPrompt.PromptInput | undefined
        const promptOps = stubOps({ onPrompt: (input) => (seen = input) })

        const result = yield* def.execute(
          {
            description: "inspect bug",
            prompt: "look into the cache key path",
            subagent_type: "reviewer",
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: { promptOps },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )

        const child = yield* sessions.get(result.metadata.sessionId)
        expect(child.parentID).toBe(chat.id)
        expect(child.agent).toBe("reviewer")
        // Lazunox (2A): un agente definido en la carpeta lleva además el tope del padre (cola de restricciones) al inicio;
        // los denies de todowrite y de las herramientas primarias siguen al final, como antes.
        expect((child.permission ?? []).slice(-3)).toEqual([
          {
            permission: "todowrite",
            pattern: "*",
            action: "deny",
          },
          {
            permission: "bash",
            pattern: "*",
            action: "deny",
          },
          {
            permission: "read",
            pattern: "*",
            action: "deny",
          },
        ])
        expect(seen?.tools).toBeUndefined()
      }),
    {
      config: {
        agent: {
          reviewer: {
            mode: "subagent",
            permission: {
              task: "allow",
            },
          },
        },
        experimental: {
          primary_tools: ["bash", "read"],
        },
      },
    },
  )

  it.instance("rejects background execution when the experiment is disabled", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const exit = yield* def
        .execute(
          {
            description: "inspect bug",
            prompt: "look into the cache key path",
            subagent_type: "general",
            background: true,
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: { promptOps: stubOps() },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
    }),
  )

  it.instance(
    "promotes a running foreground task without restarting it",
    () =>
      Effect.gen(function* () {
        const jobs = yield* BackgroundJob.Service
        const { chat, assistant } = yield* seed()
        const tool = yield* TaskTool
        const def = yield* tool.init()
        const ready = yield* Deferred.make<void>()
        const done = yield* Deferred.make<void>()
        const injected = yield* Deferred.make<SessionPrompt.PromptInput>()
        let runs = 0
        const promptOps: TaskPromptOps = {
          cancel: () => Effect.void,
          resolvePromptParts: (template) => Effect.succeed([{ type: "text" as const, text: template }]),
          prompt: (input) => {
            if (input.sessionID === chat.id) {
              return Deferred.succeed(injected, input).pipe(Effect.as(reply(input, "injected")))
            }
            return Effect.gen(function* () {
              runs += 1
              yield* Deferred.succeed(ready, undefined)
              yield* Deferred.await(done)
              return reply(input, "background done")
            })
          },
        }

        const fiber = yield* def
          .execute(
            {
              description: "inspect bug",
              prompt: "look into the cache key path",
              subagent_type: "general",
            },
            {
              sessionID: chat.id,
              messageID: assistant.id,
              agent: "build",
              abort: new AbortController().signal,
              extra: { promptOps },
              messages: [],
              metadata: () => Effect.void,
              ask: () => Effect.void,
            },
          )
          .pipe(Effect.forkChild)

        yield* Deferred.await(ready)
        const job = (yield* jobs.list())[0]
        expect(job).toBeDefined()
        if (!job) throw new Error("task job not found")
        expect(job.metadata?.parentSessionId).toBe(chat.id)
        yield* jobs.promote(job.id)

        const result = yield* Fiber.join(fiber)
        expect(result.metadata.background).toBe(true)
        expect(result.output).toContain(`state="running"`)
        expect((yield* jobs.get(result.metadata.sessionId))?.status).toBe("running")
        expect(runs).toBe(1)

        yield* Deferred.succeed(done, undefined)
        expect((yield* jobs.wait({ id: result.metadata.sessionId })).info?.output).toBe("background done")
        expect(result.metadata.modelName).toBe("Test Model")
        expect(result.output).toContain("Modelo del ayudante: Test Model")
        expect(job.metadata?.modelName).toBe("Test Model")
        expect((yield* Deferred.await(injected)).parts[0]).toMatchObject({
          type: "text",
          synthetic: true,
          text: expect.stringContaining("Modelo del ayudante: Test Model"),
        })
        expect(runs).toBe(1)
      }),
    {
      config: {
        provider: {
          test: {
            npm: "@ai-sdk/openai-compatible",
            name: "Test",
            options: { apiKey: "test" },
            models: { "test-model": { name: "Test Model", limit: { context: 100000, output: 10000 } } },
          },
        },
      },
    },
  )

  background.instance("execute launches background tasks without waiting for completion", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          background: true,
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: {
            promptOps: {
              ...stubOps(),
              prompt: () => Effect.never,
            } satisfies TaskPromptOps,
          },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      const job = yield* jobs.get(result.metadata.sessionId)
      expect(result.metadata.background).toBe(true)
      expect(result.output).toContain(`state="running"`)
      expect(job?.status).toBe("running")
    }),
  )

  background.instance("background task completion waits for running updates", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()
      const first = defer<void>()
      const second = defer<void>()
      const updated = defer<SessionPrompt.PromptInput>()
      const injected = defer<SessionPrompt.PromptInput>()
      let prompts = 0
      const promptOps: TaskPromptOps = {
        ...stubOps(),
        prompt: (input) => {
          if (input.sessionID === chat.id) {
            injected.resolve(input)
            return Effect.succeed(reply(input, "done"))
          }
          prompts++
          if (prompts === 1) return Effect.promise(() => first.promise).pipe(Effect.as(reply(input, "first done")))
          updated.resolve(input)
          return Effect.promise(() => second.promise).pipe(Effect.as(reply(input, "second done")))
        },
      }
      const context = {
        sessionID: chat.id,
        messageID: assistant.id,
        agent: "build",
        abort: new AbortController().signal,
        extra: { promptOps },
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }

      const started = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          background: true,
        },
        context,
      )
      const result = yield* def.execute(
        {
          description: "add investigation scope",
          prompt: "also inspect cancellation",
          subagent_type: "general",
          task_id: started.metadata.sessionId,
        },
        context,
      )

      expect(result.metadata.sessionId).toBe(started.metadata.sessionId)
      expect(result.metadata.background).toBe(true)
      expect(result.output).toContain("Background task updated")
      first.resolve()
      expect((yield* jobs.get(started.metadata.sessionId))?.status).toBe("running")
      expect((yield* Effect.promise(() => updated.promise)).parts).toEqual([
        { type: "text", text: "also inspect cancellation" },
      ])

      second.resolve()
      const waited = yield* jobs.wait({ id: started.metadata.sessionId, timeout: 1_000 })
      expect(waited.info?.status).toBe("completed")
      expect(waited.info?.output).toBe("second done")
      const notification = yield* Effect.promise(() => injected.promise)
      expect(notification.variant).toBe("xhigh")
      expect(notification.parts[0]?.type).toBe("text")
      if (notification.parts[0]?.type === "text") expect(notification.parts[0].text).toContain("second done")
    }),
  )

  background.instance("background tasks complete through the background job service", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          background: true,
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: { promptOps: stubOps({ text: "background done" }) },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      const waited = yield* jobs.wait({ id: result.metadata.sessionId, timeout: 1_000 })
      expect(waited.timedOut).toBe(false)
      expect(waited.info?.status).toBe("completed")
      expect(waited.info?.output).toBe("background done")
    }),
  )

  background.instance("background task completion does not wait for the parent async prompt", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          background: true,
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: {
            promptOps: {
              ...stubOps({ text: "background done" }),
              prompt: (input) =>
                input.sessionID === chat.id ? Effect.never : Effect.succeed(reply(input, "background done")),
            } satisfies TaskPromptOps,
          },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      const waited = yield* jobs.wait({ id: result.metadata.sessionId, timeout: 1_000 })
      expect(waited.timedOut).toBe(false)
      expect(waited.info?.status).toBe("completed")
    }),
  )

  background.instance("removing the parent session cancels running background tasks", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          background: true,
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: {
            promptOps: {
              ...stubOps(),
              prompt: () => Effect.never,
            } satisfies TaskPromptOps,
          },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      yield* sessions.remove(chat.id)
      const waited = yield* jobs.wait({ id: result.metadata.sessionId, timeout: 1_000 })
      expect(waited.timedOut).toBe(false)
      expect(waited.info?.status).toBe("cancelled")
    }),
  )

  background.instance("removing the child task session cancels its running background task", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          background: true,
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: {
            promptOps: {
              ...stubOps(),
              prompt: () => Effect.never,
            } satisfies TaskPromptOps,
          },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      yield* sessions.remove(result.metadata.sessionId)
      const waited = yield* jobs.wait({ id: result.metadata.sessionId, timeout: 1_000 })
      expect(waited.timedOut).toBe(false)
      expect(waited.info?.status).toBe("cancelled")
    }),
  )

  background.instance("cancelling the parent run cancels running background tasks", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const runState = yield* SessionRunState.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          background: true,
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: {
            promptOps: {
              ...stubOps(),
              prompt: () => Effect.never,
            } satisfies TaskPromptOps,
          },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      yield* runState.cancel(chat.id)
      const waited = yield* jobs.wait({ id: result.metadata.sessionId, timeout: 1_000 })
      expect(waited.timedOut).toBe(false)
      expect(waited.info?.status).toBe("cancelled")
    }),
  )

  it.instance("cancelling a child run cancels its own pre-runner task job", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const runState = yield* SessionRunState.Service
      const sessions = yield* Session.Service
      const { chat } = yield* seed()
      const child = yield* sessions.create({ parentID: chat.id, title: "child" })

      yield* jobs.start({
        id: child.id,
        type: "task",
        metadata: { parentSessionId: chat.id, sessionId: child.id },
        run: Effect.never,
      })

      yield* runState.cancel(child.id)

      expect((yield* jobs.get(child.id))?.status).toBe("cancelled")
    }),
  )

  it.instance("cancelling a parent run recursively cancels descendant background tasks", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const runState = yield* SessionRunState.Service
      const sessions = yield* Session.Service
      const { chat } = yield* seed()
      const child = yield* sessions.create({ parentID: chat.id, title: "child" })
      const grandchild = yield* sessions.create({ parentID: child.id, title: "grandchild" })

      yield* jobs.start({
        id: child.id,
        type: "task",
        metadata: { parentSessionId: chat.id, sessionId: child.id },
        run: Effect.never,
      })
      yield* jobs.start({
        id: grandchild.id,
        type: "task",
        metadata: { parentSessionId: child.id, sessionId: grandchild.id },
        run: Effect.never,
      })

      yield* runState.cancel(chat.id)

      expect((yield* jobs.get(child.id))?.status).toBe("cancelled")
      expect((yield* jobs.get(grandchild.id))?.status).toBe("cancelled")
    }),
  )
})
