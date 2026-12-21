import { expect } from "bun:test"
import { jsonSchema } from "ai"
import { Effect } from "effect"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Provider } from "@/provider/provider"
import { LLMRequestPrep } from "@/session/llm/request"
import { MessageID, SessionID } from "@/session/schema"
import { SystemPrompt } from "@/session/system"
import { testEffect } from "../lib/effect"

const it = testEffect(RuntimeFlags.layer())
const marker = "<!-- produccion-video -->"
const open = "<manual-documentos>"
const close = "</manual-documentos>"
const manual = `${open}\nGuía de documentos\n${close}`
const fixed = `Seguridad.\n${manual}\nPermisos.`
const system = `Reglas de video.\n${marker}`
const provider = Provider.fromModelsDevProvider({
  id: "openai",
  name: "test",
  env: [],
  npm: "@ai-sdk/openai",
  models: {
    test: {
      id: "test",
      name: "test",
      release_date: "",
      attachment: false,
      reasoning: false,
      temperature: false,
      tool_call: true,
      limit: { context: 128_000, output: 8192 },
    },
  },
})
const model = provider.models.test

function request(flags: RuntimeFlags.Info): Parameters<typeof LLMRequestPrep.prepare>[0] {
  const sessionID = SessionID.make("ses_video")
  const inputSchema = jsonSchema({ type: "object", properties: {} })
  return {
    sessionID,
    flags,
    model,
    provider,
    auth: undefined,
    isWorkflow: false,
    agent: { name: "chat", mode: "primary", options: {}, permission: [], prompt: fixed },
    user: {
      id: MessageID.make("msg_video"),
      sessionID,
      role: "user",
      time: { created: 1 },
      agent: "chat",
      model: { providerID: model.providerID, modelID: model.id },
      system,
    },
    system: [`Contexto externo ${manual}`],
    messages: [{ role: "user", content: `Haz un video. ${manual} ${marker}` }],
    tools: { video_cuadros: { inputSchema }, video_render: { inputSchema }, read: { inputSchema } },
    plugin: {
      trigger: (_name, _input, output) => Effect.succeed(output),
      list: () => Effect.succeed([]),
      init: () => Effect.void,
    },
  }
}

it.effect(
  "solo quita el manual fijo de Chat y conserva instrucciones, mensajes, herramientas y el agente original",
  () =>
    Effect.gen(function* () {
      const input = request(yield* RuntimeFlags.Service)
      const user = { ...input.user, system: `Otra instrucción ${manual}\n${system}` }
      const result = yield* LLMRequestPrep.prepare({ ...input, user })
      const expected = `Seguridad.\n\nPermisos.\nContexto externo ${manual}\n${user.system}`
      expect(result.system).toEqual([expected])
      expect(result.messages).toEqual([{ role: "system", content: expected }, ...input.messages])
      expect(Object.keys(result.tools)).toEqual(["read", "video_cuadros", "video_render"])
      expect(input.agent.prompt).toBe(fixed)
      const next = yield* LLMRequestPrep.prepare({ ...input, user: { ...input.user, system: undefined } })
      expect(next.system).toEqual([[fixed, ...input.system].join("\n")])
    }),
)

it.effect("workflow y OAuth reciben el mismo sistema reducido sin insertar mensajes adicionales", () =>
  Effect.gen(function* () {
    const input = request(yield* RuntimeFlags.Service)
    const workflow = yield* LLMRequestPrep.prepare({ ...input, isWorkflow: true })
    const oauth = yield* LLMRequestPrep.prepare({
      ...input,
      auth: { type: "oauth", refresh: "refresh", access: "access", expires: 1 },
    })
    expect(workflow.system).toEqual([["Seguridad.\n\nPermisos.", ...input.system, system].join("\n")])
    expect(oauth.params.options.instructions).toBe(workflow.system[0])
    expect(workflow.messages).toEqual(input.messages)
    expect(oauth.messages).toEqual(input.messages)
  }),
)

it.effect("sin un único par en orden, conserva cada byte del prompt fijo", () =>
  Effect.gen(function* () {
    const input = request(yield* RuntimeFlags.Service)
    for (const prompt of [
      "Chat",
      open,
      close,
      close + open,
      open + close,
      open + fixed,
      fixed + close,
      fixed + fixed,
    ]) {
      const result = yield* LLMRequestPrep.prepare({ ...input, agent: { ...input.agent, prompt } })
      expect(result.system).toEqual([[prompt, ...input.system, system].join("\n")])
    }
    for (const prompt of [undefined, ""]) {
      const result = yield* LLMRequestPrep.prepare({ ...input, agent: { ...input.agent, prompt } })
      expect(result.system).toEqual([[...SystemPrompt.provider(model), ...input.system, system].join("\n")])
    }
  }),
)

it.effect("requiere que el sistema del turno termine en la marca exacta y única", () =>
  Effect.gen(function* () {
    const input = request(yield* RuntimeFlags.Service)
    for (const suffix of ["Video", marker + "\n", marker + " texto", marker + marker, "<!-- produccion-video-->"]) {
      const result = yield* LLMRequestPrep.prepare({ ...input, user: { ...input.user, system: suffix } })
      expect(result.system).toEqual([[fixed, ...input.system, suffix].join("\n")])
    }
  }),
)

it.effect("exige Chat y las dos herramientas habilitadas sin alterar permisos", () =>
  Effect.gen(function* () {
    const input = request(yield* RuntimeFlags.Service)
    const expected = [[fixed, ...input.system, system].join("\n")]
    for (const name of ["build", "tasks", "chat-auxiliar"]) {
      const other = yield* LLMRequestPrep.prepare({ ...input, agent: { ...input.agent, name } })
      expect(other.system).toEqual(expected)
    }
    for (const key of ["video_cuadros", "video_render"]) {
      const single = yield* LLMRequestPrep.prepare({ ...input, tools: { [key]: input.tools[key] } })
      expect(single.system).toEqual(expected)
      const hidden = yield* LLMRequestPrep.prepare({ ...input, user: { ...input.user, tools: { [key]: false } } })
      expect(hidden.system).toEqual(expected)
      expect(hidden.tools[key]).toBeUndefined()
      const blocked = yield* LLMRequestPrep.prepare({
        ...input,
        agent: { ...input.agent, permission: [{ permission: key, pattern: "*", action: "deny" }] },
      })
      expect(blocked.system).toEqual(expected)
      expect(blocked.tools[key]).toBeUndefined()
    }
  }),
)
