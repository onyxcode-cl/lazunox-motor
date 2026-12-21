export * as PermissionReview from "./review"

import { Effect, Option } from "effect"
import { PermissionReview } from "@opencode-ai/core/permission/review"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { rutaGratis } from "@/provider/free"
import { MessageV2 } from "@/session/message-v2"
import { SoloGratis } from "@/session/solo-gratis"
import { Session } from "@/session/session"
import { InstanceState } from "@/effect/instance-state"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ProviderHeaders } from "@opencode-ai/core/provider-headers"
import { Flag } from "@opencode-ai/core/flag/flag"

export function userTexts(messages: readonly SessionV1.WithParts[]) {
  return messages
    .filter((message) => message.info.role === "user")
    .toSorted((a, b) => a.info.time.created - b.info.time.created)
    .flatMap((message) =>
      message.parts.flatMap((part) =>
        part.type === "text" && !part.synthetic && !part.ignored && part.metadata?.permissionReviewExclude !== true
          ? [part.text]
          : [],
      ),
    )
}

export const review = (request: PermissionV1.Request, provider: Provider.Interface) =>
  PermissionReview.run(
    Effect.gen(function* () {
      if (request.permission !== "bash" || typeof request.metadata.command !== "string") return ""
      const instance = yield* InstanceState.context
      // Provider's RuntimeFlags dependency is private in some callers of the reviewer.
      const flags = Option.getOrUndefined(yield* Effect.serviceOption(RuntimeFlags.Service))
      const sessions = yield* Session.Service
      let session = yield* sessions.get(request.sessionID)
      const visited = new Set<string>()
      while (session.parentID) {
        if (visited.has(session.id)) return ""
        visited.add(session.id)
        session = yield* sessions.get(session.parentID)
      }
      const messages = yield* MessageV2.stream(session.id)
      const user = MessageV2.latest(messages).user
      if (!user) return ""
      const texts = userTexts(messages)
      if (!texts.length) return ""
      const small = yield* provider.getSmallModel(user.model.providerID, user.model.modelID)
      const model =
        small?.providerID === user.model.providerID
          ? small
          : yield* provider.getModel(user.model.providerID, user.model.modelID)
      const freeOnly =
        SoloGratis.activo(messages.toReversed(), user.id) ||
        (request.sessionID !== session.id && (yield* SoloGratis.enSesion(sessions, request.sessionID)))
      const options = { ...ProviderTransform.smallOptions(model), ...(model.variants?.minimal ?? model.variants?.low) }
      if (freeOnly && !rutaGratis(model, options)) return ""
      const language = yield* provider.getLanguage(model, freeOnly)
      const text = PermissionReview.payload({
        userMessages: texts,
        command: request.metadata.command,
        shell: typeof request.metadata.shell === "string" ? request.metadata.shell : "unknown",
        os: process.platform,
        cwd: typeof request.metadata.cwd === "string" ? request.metadata.cwd : instance.directory,
        project: instance.worktree === "/" ? instance.directory : instance.worktree,
        externalDirectories: Array.isArray(request.metadata.externalDirectories)
          ? request.metadata.externalDirectories.filter((value): value is string => typeof value === "string")
          : [],
      })
      // Direct provider call: no agent prompt, plugins, tools, conversation transforms, or telemetry payloads.
      const result = yield* Effect.tryPromise((signal) =>
        language.doGenerate({
          prompt: [
            { role: "system", content: PermissionReview.SYSTEM },
            { role: "user", content: [{ type: "text", text }] },
          ],
          responseFormat: { type: "json" },
          providerOptions: ProviderTransform.providerOptions(model, options),
          maxOutputTokens: PermissionReview.MAX_TOKENS,
          headers: {
            ...ProviderHeaders.identification({
              providerID: model.providerID,
              projectID: instance.project.id,
              sessionID: session.id,
              requestID: user.id,
              client: flags?.client ?? Flag.OPENCODE_CLIENT,
            }),
            ...model.headers,
          },
          abortSignal: signal,
        }),
      )
      return result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
    }),
  )
