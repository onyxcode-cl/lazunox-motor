import { expect } from "bun:test"
import { Effect, Layer, Logger } from "effect"
import { LLMError, InvalidRequestReason, HttpContext, HttpRequestDetails, HttpResponseDetails } from "@opencode-ai/llm"
import { PermissionReview } from "../src/permission/review"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)

for (const failure of ["sdk", "native", "defect", "plain"] as const) {
  it.effect(`unavailable logs only error type and HTTP status: ${failure}`, () =>
    Effect.gen(function* () {
      const logs: unknown[] = []
      const sdk = Object.assign(new Error("PERSON_SECRET"), {
        name: "AI_APICallError",
        statusCode: 400,
        responseBody: "BODY_SECRET",
        requestBodyValues: "PROMPT_SECRET",
        requestHeaders: { authorization: "KEY_SECRET" },
      })
      const query =
        failure === "sdk"
          ? Effect.tryPromise(async () => {
              throw sdk
            })
          : failure === "defect"
            ? Effect.die(sdk)
            : failure === "plain"
              ? Effect.fail(new Error("PERSON_SECRET"))
              : Effect.fail(
                  new LLMError({
                    module: "RequestExecutor",
                    method: "execute",
                    reason: new InvalidRequestReason({
                      message: "PERSON_SECRET",
                      http: new HttpContext({
                        request: new HttpRequestDetails({
                          method: "POST",
                          url: "https://unused.example",
                          headers: { authorization: "KEY_SECRET" },
                        }),
                        response: new HttpResponseDetails({ status: 400, headers: {} }),
                        body: "BODY_SECRET",
                      }),
                    }),
                  }),
                )
      const result = yield* PermissionReview.run(query).pipe(
        Effect.provide(
          Logger.layer([
            Logger.make((options) => {
              logs.push(Logger.formatStructured.log(options))
            }),
          ]),
        ),
      )
      expect(result.decision).toBe("unavailable")
      expect(logs).toHaveLength(1)
      expect(logs[0]).toMatchObject({
        level: "WARN",
        message: [
          "Permission review unavailable",
          {
            errorType: failure === "native" ? "InvalidRequest" : failure === "plain" ? "Error" : "AI_APICallError",
            ...(failure === "plain" ? {} : { status: 400 }),
          },
        ],
      })
      expect(JSON.stringify(logs)).not.toContain("SECRET")
    }),
  )
}

it.effect("interruption remains interruption and does not log an unavailable review", () =>
  Effect.gen(function* () {
    const logs: unknown[] = []
    const result = yield* PermissionReview.run(Effect.interrupt).pipe(
      Effect.exit,
      Effect.provide(
        Logger.layer([
          Logger.make((options) => {
            logs.push(options.message)
          }),
        ]),
      ),
    )
    expect(result._tag).toBe("Failure")
    expect(logs).toHaveLength(0)
  }),
)
