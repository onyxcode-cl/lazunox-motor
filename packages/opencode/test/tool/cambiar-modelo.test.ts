import { expect } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Session } from "@/session/session"
import { Agent } from "@/agent/agent"
import { Provider } from "@/provider/provider"
import { EventV2Bridge } from "@/event-v2-bridge"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Truncate } from "@/tool/truncate"
import { CambiarModeloTool } from "@/tool/cambiar-modelo"
import { MessageID, PartID } from "@/session/schema"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(
    LayerNode.group([
      Session.node,
      SessionProjector.node,
      Agent.node,
      Provider.node,
      EventV2Bridge.node,
      RuntimeFlags.node,
      Truncate.node,
    ]),
    [[RuntimeFlags.node, RuntimeFlags.layer()]],
  ),
)

it.instance(
  "guarda el modelo con su variante anterior y emite session.modelo.cambiado",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const events = yield* EventV2Bridge.Service
      const chat = yield* sessions.create({ title: "Modelo" })
      const anterior = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("inicial") }
      const nuevo = { providerID: anterior.providerID, modelID: ModelV2.ID.make("fable-5.2") }
      const pasado = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        sessionID: chat.id,
        role: "user",
        agent: "plan",
        model: { ...nuevo, variant: "high" },
        time: { created: 1 },
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: pasado.id,
        sessionID: chat.id,
        type: "text",
        text: "Planifica con Fable",
      })
      const actual = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        sessionID: chat.id,
        role: "user",
        agent: "plan",
        model: anterior,
        time: { created: 2 },
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: actual.id,
        sessionID: chat.id,
        type: "text",
        text: "Sigue con FÁBLE",
      })
      const cambios: unknown[] = []
      const unsubscribe = yield* events.listen((event) =>
        Effect.sync(() => {
          if (event.type === "session.modelo.cambiado") cambios.push(event.data)
        }),
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      const tool = yield* CambiarModeloTool
      const def = yield* tool.init()
      yield* def.execute(
        { modelo: "Fable" },
        {
          sessionID: chat.id,
          messageID: actual.id,
          agent: "plan",
          abort: new AbortController().signal,
          messages: [],
          ask: () => Effect.void,
          metadata: () => Effect.void,
        },
      )
      const messages = yield* sessions.messages({ sessionID: chat.id })
      const ultimo = messages.at(-1)
      expect(ultimo?.info.role).toBe("user")
      if (ultimo?.info.role !== "user") throw new Error("Expected user")
      expect(ultimo.info.agent).toBe("plan")
      expect(ultimo.info.model).toEqual({ ...nuevo, variant: "high" })
      expect(ultimo.parts).toEqual([expect.objectContaining({ type: "text", synthetic: true })])
      expect((yield* sessions.get(chat.id)).model).toEqual({
        id: nuevo.modelID,
        providerID: nuevo.providerID,
        variant: "high",
      })
      expect(cambios).toEqual([
        { sessionID: chat.id, anterior, nuevo, motivo: "La persona pidió seguir con Fable 5.2" },
      ])
    }),
  {
    config: {
      provider: {
        test: {
          npm: "@ai-sdk/openai-compatible",
          name: "Test",
          options: { apiKey: "test" },
          models: {
            "fable-5.2": { name: "Fable 5.2", variants: { high: {} }, limit: { context: 100000, output: 10000 } },
          },
        },
      },
    },
  },
)

it.instance("un ayudante no puede cambiar el modelo incluso invocando la herramienta directamente", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const parent = yield* sessions.create({ title: "Principal" })
    const child = yield* sessions.create({ parentID: parent.id, title: "Ayudante" })
    const tool = yield* CambiarModeloTool
    const def = yield* tool.init()
    const exit = yield* def
      .execute(
        { modelo: "Fable" },
        {
          sessionID: child.id,
          messageID: MessageID.ascending(),
          agent: "general",
          abort: new AbortController().signal,
          messages: [],
          ask: () => Effect.void,
          metadata: () => Effect.void,
        },
      )
      .pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(String(Cause.squash(exit.cause))).toContain("conversación principal")
    expect(yield* sessions.messages({ sessionID: child.id })).toHaveLength(0)
  }),
)
