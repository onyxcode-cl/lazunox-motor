export * as PermissionReviewSession from "./review-session"

import { Effect, Stream } from "effect"
import { LLM, LLMClient, LLMEvent, Message, SystemPart } from "@opencode-ai/llm"
import { PermissionReview } from "./review"
import { PermissionV2 } from "../permission"
import { SessionStore } from "../session/store"
import { SessionRunnerModel } from "../session/runner/model"
import { Catalog } from "../catalog"
import { Location } from "../location"
import { ProviderV2 } from "../provider"
import { ProviderHeaders } from "../provider-headers"
import { Flag } from "../flag/flag"

export const review = (request: PermissionV2.Request) =>
  PermissionReview.run(
    Effect.gen(function* () {
      if (request.action !== "bash" || typeof request.metadata?.command !== "string") return ""
      const store = yield* SessionStore.Service
      const models = yield* SessionRunnerModel.Service
      const catalog = yield* Catalog.Service
      const location = yield* Location.Service
      const llm = yield* LLMClient.Service
      let session = yield* store.get(request.sessionID)
      if (!session) return ""
      const visited = new Set<string>()
      while (session.parentID) {
        if (visited.has(session.id)) return ""
        visited.add(session.id)
        session = yield* store.get(session.parentID)
        if (!session) return ""
      }
      const current = yield* models.resolve(session)
      const small = yield* catalog.model.small(ProviderV2.ID.make(current.provider))
      const selected =
        small ??
        (yield* catalog.model.available()).find(
          (model) => model.providerID === String(current.provider) && model.api.id === String(current.id),
        )
      const variant = ["minimal", "low"].flatMap(
        (id) => selected?.variants.filter((variant) => variant.id === id) ?? [],
      )[0]
      const model =
        selected && (small || variant)
          ? yield* models.resolve({
              ...session,
              model: { id: selected.id, providerID: selected.providerID, variant: variant?.id },
            })
          : current
      const messages = yield* store.context(session.id)
      const user = messages.findLast((message) => message.type === "user")
      const userMessages = messages.flatMap((message) => (message.type === "user" ? [message.text] : []))
      if (!user) return ""
      const input = PermissionReview.payload({
        userMessages,
        command: request.metadata.command,
        shell: typeof request.metadata.shell === "string" ? request.metadata.shell : "unknown",
        os: process.platform,
        cwd: typeof request.metadata.cwd === "string" ? request.metadata.cwd : location.directory,
        project: location.project.directory,
        externalDirectories: Array.isArray(request.metadata.externalDirectories)
          ? request.metadata.externalDirectories.filter((value): value is string => typeof value === "string")
          : [],
      })
      return yield* llm
        .stream(
          LLM.request({
            model,
            http: {
              headers: {
                ...ProviderHeaders.identification({
                  providerID: String(model.provider),
                  projectID: location.project.id,
                  sessionID: session.id,
                  requestID: user.id,
                  client: Flag.OPENCODE_CLIENT,
                }),
                ...model.route.defaults.headers,
                ...model.defaults?.http?.headers,
              },
            },
            system: [SystemPart.make(PermissionReview.SYSTEM)],
            messages: [Message.user(input)],
            generation: { maxTokens: PermissionReview.MAX_TOKENS },
            tools: [],
            toolChoice: "none",
          }),
        )
        .pipe(
          Stream.mapEffect((event) =>
            LLMEvent.is.providerError(event) ? Effect.fail(new Error("Review provider failed")) : Effect.succeed(event),
          ),
          Stream.filter(LLMEvent.is.textDelta),
          Stream.map((event) => event.text),
          Stream.mkString,
        )
    }),
  )
