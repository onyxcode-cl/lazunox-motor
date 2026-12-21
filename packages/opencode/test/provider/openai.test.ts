import { expect, test } from "bun:test"
import { createOpenAI, type OpenAILanguageModelResponsesOptions } from "@ai-sdk/openai"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import type { LanguageModelV3, LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"

async function capture(
  model: (fetch: typeof globalThis.fetch) => LanguageModelV3,
  providerOptions: LanguageModelV3CallOptions["providerOptions"],
) {
  const requests: unknown[] = []
  const stop = new Error("request captured")
  const fetch = Object.assign(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push(await new Request(url, init).json())
      throw stop
    },
    { preconnect: () => undefined },
  )
  expect(
    await model(fetch)
      .doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        providerOptions,
      })
      .then(undefined, (error: unknown) => error),
  ).toBe(stop)
  expect(requests).toHaveLength(1)
  return requests[0]
}

test("OpenAI Responses forwards the ultrafast service tier", async () => {
  const body = await capture((fetch) => createOpenAI({ apiKey: "test-key", fetch }).responses("gpt-6-astra"), {
    openai: { serviceTier: "ultrafast" } satisfies OpenAILanguageModelResponsesOptions,
  })
  expect(body).toMatchObject({ model: "gpt-6-astra", service_tier: "ultrafast" })
})

function catalog(provider: string, npm: string, id: string) {
  return Provider.fromModelsDevProvider({
    id: provider,
    name: provider,
    env: [],
    npm,
    models: {
      [id]: {
        id,
        name: id,
        release_date: "",
        attachment: false,
        temperature: false,
        tool_call: true,
        reasoning: false,
        reasoning_options: [{ type: "effort", values: [null, "low", "high"] }],
        limit: { context: 100_000, output: 8192 },
        experimental: {
          modes: {
            fast: {
              provider: {
                body: {
                  reasoning: { mode: "standard", effort: "low", summary: "auto", context: "current_turn" },
                  service_tier: "priority",
                  text: { verbosity: "low", format: { type: "text" } },
                },
              },
            },
            compact: { provider: { body: { reasoning: { effort: "none" } } } },
            standard: { provider: { body: { reasoning: { mode: "standard" } } } },
            context: { provider: { body: { reasoning: { context: "all_turns" } } } },
          },
        },
      },
    },
  }).models
}

function responses(model: Provider.Model, options = model.options) {
  return capture(
    (fetch) => createOpenAI({ apiKey: "test-key", fetch }).responses(model.api.id),
    ProviderTransform.providerOptions(model, options),
  )
}

test("Responses preserves catalog reasoning and text settings without locking the effort", async () => {
  const models = catalog("openai", "@ai-sdk/openai", "gpt-6-astra")
  expect(await responses(models["gpt-6-astra"])).not.toHaveProperty("reasoning")
  expect(await responses(models["gpt-6-astra-fast"])).toMatchObject({
    model: "gpt-6-astra",
    reasoning: { mode: "standard", effort: "low", summary: "auto", context: "current_turn" },
    service_tier: "priority",
    text: { verbosity: "low" },
  })
  const fast = models["gpt-6-astra-fast"]
  expect(fast.options.text).toEqual({ format: { type: "text" } })
  expect(await responses(fast, { ...fast.options, ...fast.variants?.high })).toMatchObject({
    reasoning: { mode: "standard", effort: "high", summary: "auto", context: "current_turn" },
  })
  expect(await responses(models["gpt-6-astra-compact"])).toHaveProperty("reasoning", { effort: "none" })
})

test("Responses honors explicit context or mode on a deployment alias without inferring effort", async () => {
  const models = catalog("openai", "@ai-sdk/openai", "deployment")
  expect(await responses(models["deployment-context"])).toHaveProperty("reasoning", { context: "all_turns" })
  expect(await responses(models["deployment-standard"])).toHaveProperty("reasoning", { mode: "standard" })
})

test("OpenAI-compatible Go keeps the chat effort parameter separate from Responses", async () => {
  const models = catalog("opencode-go", "@ai-sdk/openai-compatible", "deepseek-v4-flash")
  expect(models["deepseek-v4-flash-fast"].options.reasoning).toMatchObject({ effort: "low" })
  const model = models["deepseek-v4-flash"]
  const body = await capture(
    (fetch) =>
      createOpenAICompatible({ name: model.providerID, baseURL: "https://example.invalid", fetch }).chatModel(
        model.api.id,
      ),
    ProviderTransform.providerOptions(model, model.variants?.high ?? {}),
  )
  expect(body).toMatchObject({ model: "deepseek-v4-flash", reasoning_effort: "high" })
  expect(body).not.toHaveProperty("reasoning")
})
