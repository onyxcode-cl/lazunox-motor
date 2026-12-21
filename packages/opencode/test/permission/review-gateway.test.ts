import { expect } from "bun:test"
import { Effect } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { PermissionReview } from "@/permission/review"
import { Provider } from "@/provider/provider"
import { Session } from "@/session/session"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID } from "@/session/schema"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { InstanceState } from "@/effect/instance-state"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(
    LayerNode.group([
      Session.node,
      MessageV2.node,
      SessionProjector.node,
      Provider.node,
      RuntimeFlags.node,
      CrossSpawnSpawner.node,
    ]),
  ),
)

it.live("real opencode-go SDK sends root identification to the review gateway without leaking context", () =>
  Effect.gen(function* () {
    const calls: { headers: Headers; body: string; path: string }[] = []
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            calls.push({ headers: request.headers, body: await request.text(), path: new URL(request.url).pathname })
            if (!request.headers.has("x-opencode-session"))
              return Response.json(
                { type: "error", error: { type: "MissingSessionID", message: "Missing x-opencode-session" } },
                { status: 400 },
              )
            return Response.json({
              id: "msg_review",
              type: "message",
              role: "assistant",
              model: "review-model",
              content: [{ type: "text", text: '{"decision":"allow","reason":"Pedido autorizado."}' }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: { input_tokens: 10, output_tokens: 10 },
            })
          },
        }),
      ),
      (server) => Effect.sync(() => server.stop(true)),
    )
    // Check that the fixture actually enforces the gateway's routing requirement.
    expect((yield* Effect.promise(() => fetch(`${server.url}v1/messages`, { method: "POST" }))).status).toBe(400)
    calls.length = 0
    yield* provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const provider = yield* Provider.Service
          const instance = yield* InstanceState.context
          const flags = yield* RuntimeFlags.Service
          const root = yield* sessions.create({})
          const child = yield* sessions.create({ parentID: root.id })
          const helper = yield* sessions.create({ parentID: child.id })
          const user = MessageID.ascending()
          const ref = { providerID: ProviderV2.ID.make("opencode-go"), modelID: ModelV2.ID.make("review-model") }
          for (const session of [root, helper]) {
            const id = session.id === root.id ? user : MessageID.ascending()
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
              text: session.id === root.id ? "Ejecuta npm test" : "HELPER_SECRET",
            })
          }
          yield* sessions.updatePart({
            id: PartID.ascending(),
            sessionID: root.id,
            messageID: user,
            type: "text",
            synthetic: true,
            text: "SYNTHETIC_SECRET",
          })
          const assistant = MessageID.ascending()
          yield* sessions.updateMessage({
            id: assistant,
            sessionID: root.id,
            role: "assistant",
            parentID: user,
            time: { created: Date.now() },
            modelID: ref.modelID,
            providerID: ref.providerID,
            mode: "build",
            agent: "build",
            path: { cwd: instance.directory, root: instance.directory },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          })
          yield* sessions.updatePart({
            id: PartID.ascending(),
            sessionID: root.id,
            messageID: assistant,
            type: "text",
            text: "AI_SECRET",
          })
          yield* sessions.updatePart({
            id: PartID.ascending(),
            sessionID: root.id,
            messageID: assistant,
            type: "tool",
            callID: "call-review",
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
          const result = yield* PermissionReview.review(
            {
              id: PermissionV1.ID.ascending(),
              sessionID: helper.id,
              permission: "bash",
              patterns: ["npm test"],
              always: [],
              metadata: { command: "npm test", shell: "bash", toolResult: "METADATA_SECRET" },
            },
            provider,
          )
          expect(result).toEqual({ decision: "allow", reason: "Pedido autorizado." })
          expect(calls).toHaveLength(1)
          expect(calls[0]!.path).toBe("/v1/messages")
          expect(calls[0]!.headers.get("x-opencode-session")).toBe(root.id)
          expect(calls[0]!.headers.get("x-opencode-request")).toBe(user)
          expect(calls[0]!.headers.get("x-opencode-project")).toBe(instance.project.id)
          expect(calls[0]!.headers.get("x-opencode-client")).toBe(flags.client)
          expect(calls[0]!.headers.get("user-agent")).toStartWith("opencode/")
          expect(calls[0]!.headers.get("x-review-model")).toBe("model-header")
          expect(calls[0]!.body).toContain("Ejecuta npm test")
          for (const secret of ["AI_SECRET", "TOOL_SECRET", "METADATA_SECRET", "HELPER_SECRET", "SYNTHETIC_SECRET"])
            expect(calls[0]!.body).not.toContain(secret)
          expect(JSON.stringify(Object.fromEntries(calls[0]!.headers))).not.toContain("Ejecuta npm test")
        }),
      {
        config: {
          small_model: "opencode-go/review-model",
          provider: {
            "opencode-go": {
              npm: "@ai-sdk/anthropic",
              name: "Review Gateway",
              options: { apiKey: "fake-key", baseURL: `${server.url}v1` },
              models: {
                "review-model": {
                  name: "Review Model",
                  limit: { context: 32000, output: 4096 },
                  headers: { "x-review-model": "model-header" },
                },
              },
            },
          },
        },
      },
    )
  }),
)
