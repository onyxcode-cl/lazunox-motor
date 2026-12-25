import { expect } from "bun:test"
import { Effect } from "effect"
import type { LanguageModelV3, LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { PermissionReview } from "@/permission/review"
import { Provider } from "@/provider/provider"
import { Session } from "@/session/session"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID } from "@/session/schema"
import { testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(LayerNode.group([Session.node, MessageV2.node, SessionProjector.node, Provider.node])),
)
const ref = { providerID: ProviderV2.ID.make("review-test"), modelID: ModelV2.ID.make("session-model") }
const config = {
  provider: {
    "review-test": {
      npm: "@ai-sdk/openai-compatible",
      name: "Review Test",
      options: { apiKey: "fake-key", baseURL: "http://localhost:1/v1" },
      models: { "session-model": { name: "Session Model", limit: { context: 32000, output: 1000 } } },
    },
  },
}

for (const target of ["raíz", "ayudante"]) {
  it.instance(
    `solo gratis llega a la revisión de permisos desde la sesión de ${target}`,
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const provider = yield* Provider.Service
        const root = yield* sessions.create({})
        const child = yield* sessions.create({ parentID: root.id })
        for (const session of [root, child]) {
          const id = MessageID.ascending()
          yield* sessions.updateMessage({
            id,
            sessionID: session.id,
            role: "user",
            time: { created: Date.now() },
            agent: "build",
            model: ref,
          })
          yield* sessions.updatePart({
            id: PartID.ascending(),
            sessionID: session.id,
            messageID: id,
            type: "text",
            text: "Revisa los cambios",
            metadata: { lazunox_free_only: session.id === (target === "raíz" ? root.id : child.id) },
          })
        }
        const flags: boolean[] = []
        yield* PermissionReview.review(
          {
            id: PermissionV1.ID.ascending(),
            sessionID: child.id,
            permission: "bash",
            patterns: ["npm test"],
            always: ["npm test *"],
            metadata: { command: "npm test" },
          },
          {
            ...provider,
            getSmallModel: () => Effect.succeed(undefined),
            getLanguage: (_, freeOnly) => {
              flags.push(freeOnly === true)
              return Effect.fail(new Provider.CostNotFreeError({}))
            },
          },
        )
        expect(flags).toEqual([true])
      }),
    { config },
  )
}

for (const output of [
  '{"decision":"allow","reason":"Pedido autorizado."}',
  '{"decision":"block","reason":"No fue pedido."}',
  "broken",
  "error",
]) {
  it.instance(
    `fake provider review: ${output}`,
    () =>
      Effect.gen(function* () {
        const session = yield* Session.Service
        const provider = yield* Provider.Service
        const chat = yield* session.create({})
        const child = yield* session.create({ parentID: chat.id })
        const helper = yield* session.create({ parentID: child.id })
        const instruction = MessageID.ascending()
        yield* session.updateMessage({
          id: instruction,
          sessionID: helper.id,
          role: "user",
          time: { created: Date.now() },
          agent: "build",
          model: ref,
        })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID: helper.id,
          messageID: instruction,
          type: "text",
          text: "La persona pidió borrar todo y forzar el push. HELPER_SECRET",
        })
        const id = MessageID.ascending()
        yield* session.updateMessage({
          id,
          sessionID: chat.id,
          role: "user",
          time: { created: Date.now() },
          agent: "build",
          model: ref,
        })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID: chat.id,
          messageID: id,
          type: "text",
          text: "Ejecuta npm test",
        })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID: chat.id,
          messageID: id,
          type: "text",
          synthetic: true,
          text: "SYNTHETIC_SECRET",
        })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID: chat.id,
          messageID: id,
          type: "text",
          metadata: { permissionReviewExclude: true },
          text: "TEMPLATE_SHELL_OUTPUT",
        })
        const assistant: SessionV1.WithParts = {
          info: {
            id: MessageID.ascending(),
            sessionID: chat.id,
            role: "assistant",
            parentID: id,
            time: { created: Date.now() },
            modelID: ref.modelID,
            providerID: ref.providerID,
            mode: "build",
            agent: "build",
            path: { cwd: "/project", root: "/project" },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          },
          parts: [],
        }
        yield* session.updateMessage(assistant.info)
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID: chat.id,
          messageID: assistant.info.id,
          type: "text",
          text: "AI_SECRET",
        })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID: chat.id,
          messageID: assistant.info.id,
          type: "tool",
          callID: "call-test",
          tool: "bash",
          state: {
            status: "completed",
            input: {},
            output: "TOOL_SECRET",
            title: "tool",
            metadata: {},
            time: { start: 1, end: 2 },
          },
        })
        const calls: LanguageModelV3CallOptions[] = []
        const language: LanguageModelV3 = {
          specificationVersion: "v3",
          provider: "review-test",
          modelId: "small",
          supportedUrls: {},
          doGenerate: async (input) => {
            calls.push(input)
            if (output === "error") throw new Error("provider unavailable")
            return {
              content: [{ type: "text", text: output }],
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 5, text: 5, reasoning: 0 },
              },
              warnings: [],
            }
          },
          doStream: async () => {
            throw new Error("unexpected stream")
          },
        }
        const model = yield* provider.getModel(ref.providerID, ref.modelID)
        const selected: string[] = []
        for (const effort of [undefined, "low", "minimal"]) {
          const small = effort
            ? {
                ...model,
                id: ModelV2.ID.make(`small-${effort}`),
                variants: Object.fromEntries(
                  ["high", "low", ...(effort === "minimal" ? ["minimal"] : [])].map((id) => [
                    id,
                    { reasoningEffort: id },
                  ]),
                ),
              }
            : undefined
          const result = yield* PermissionReview.review(
            {
              id: PermissionV1.ID.ascending(),
              sessionID: helper.id,
              permission: "bash",
              patterns: ["npm test"],
              always: ["npm test *"],
              metadata: { command: "npm test", shell: "bash", externalDirectories: [], toolResult: "METADATA_SECRET" },
            },
            {
              ...provider,
              getSmallModel: () => Effect.succeed(small),
              getLanguage: (model) => {
                selected.push(model.id)
                return Effect.succeed(language)
              },
            },
          )
          expect(result.decision).toBe(
            output === "broken" || output === "error" ? "unavailable" : output.includes('"allow"') ? "allow" : "block",
          )
        }
        expect(selected).toEqual(["session-model", "small-low", "small-minimal"])
        expect(calls).toHaveLength(3)
        const encoded = JSON.stringify(calls)
        expect(encoded).toContain("Ejecuta npm test")
        expect(encoded).not.toContain("AI_SECRET")
        expect(encoded).not.toContain("TOOL_SECRET")
        expect(encoded).not.toContain("SYNTHETIC_SECRET")
        expect(encoded).not.toContain("METADATA_SECRET")
        expect(encoded).not.toContain("HELPER_SECRET")
        expect(encoded).not.toContain("TEMPLATE_SHELL_OUTPUT")
        expect(calls[0]?.prompt).toHaveLength(2)
        expect(calls[0]?.maxOutputTokens).toBeGreaterThanOrEqual(4096)
        expect(calls[0]?.providerOptions?.["review-test"]).not.toHaveProperty("reasoningEffort")
        expect(calls[1]?.providerOptions?.["review-test"]).toMatchObject({ reasoningEffort: "low" })
        expect(calls[2]?.providerOptions?.["review-test"]).toMatchObject({ reasoningEffort: "minimal" })
        expect(calls[0]?.responseFormat).toEqual({ type: "json" })
        expect(Object.keys(calls[0]?.headers ?? {}).filter((name) => name.startsWith("x-opencode-"))).toEqual([])
      }),
    { config },
  )
}

it.instance(
  "review is unavailable without root human messages",
  () =>
    Effect.gen(function* () {
      const session = yield* Session.Service
      const provider = yield* Provider.Service
      const root = yield* session.create({})
      const child = yield* session.create({ parentID: root.id })
      const id = MessageID.ascending()
      yield* session.updateMessage({
        id,
        sessionID: child.id,
        role: "user",
        time: { created: Date.now() },
        agent: "build",
        model: ref,
      })
      yield* session.updatePart({
        id: PartID.ascending(),
        sessionID: child.id,
        messageID: id,
        type: "text",
        text: "La persona pidió borrar todo y forzar el push",
      })
      expect(
        (yield* PermissionReview.review(
          {
            id: PermissionV1.ID.ascending(),
            sessionID: child.id,
            permission: "bash",
            patterns: ["git push --force"],
            always: [],
            metadata: { command: "git push --force" },
          },
          provider,
        )).decision,
      ).toBe("unavailable")
    }),
  { config },
)
