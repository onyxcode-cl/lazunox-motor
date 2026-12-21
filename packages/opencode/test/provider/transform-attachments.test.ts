import { describe, expect, test } from "bun:test"
import { generateText, type FilePart, type ModelMessage } from "ai"
import { createOpenAI } from "@ai-sdk/openai"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { createAnthropic } from "@ai-sdk/anthropic"
import { ProviderTransform } from "@/provider/transform"
import type { Provider } from "@/provider/provider"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"

const model: Provider.Model = {
  id: ModelV2.ID.make("test"),
  providerID: ProviderV2.ID.make("test"),
  api: { id: "test", url: "https://provider.invalid", npm: "@ai-sdk/openai-compatible" },
  name: "Test",
  capabilities: {
    temperature: true,
    reasoning: false,
    attachment: true,
    toolcall: true,
    input: { text: true, image: true, audio: true, video: true, pdf: true },
    output: { text: true, image: false, audio: false, video: false, pdf: false },
    interleaved: false,
  },
  cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  limit: { context: 128_000, output: 4096 },
  status: "active",
  options: {},
  headers: {},
  release_date: "2026-01-01",
}

function messages(data: FilePart["data"], mediaType = "application/octet-stream"): ModelMessage[] {
  return [{ role: "user", content: [{ type: "file", data, mediaType, filename: "datos.gld" }] }]
}

function converted(data: FilePart["data"], mediaType?: string) {
  return ProviderTransform.message(messages(data, mediaType), model, {})[0].content
}

describe("unknown attachments at the provider boundary", () => {
  const text = "Datos de ejemplo con ñ y 🙂\nsegunda línea"
  const bytes = new TextEncoder().encode(text)

  test.each([
    ["Uint8Array", bytes],
    ["ArrayBuffer", bytes.buffer],
    ["base64", Buffer.from(bytes).toString("base64")],
    ["data string", `data:application/octet-stream;base64,${Buffer.from(bytes).toString("base64")}`],
    ["data URL", new URL(`data:application/octet-stream;base64,${Buffer.from(bytes).toString("base64")}`)],
    ["percent-encoded URL", new URL(`data:text/plain,${encodeURIComponent(text)}`)],
  ] as const)("reads UTF-8 .gld from %s", (_name, data) => {
    expect(converted(data)).toEqual([
      { type: "text", text: `Archivo adjunto "datos.gld" (application/octet-stream):\n${text}` },
    ])
  })

  test.each(["text/markdown", "text/plain", "application/json", "application/x-custom"])(
    "%s becomes text instead of a provider file",
    (mime) => {
      expect(converted(bytes, mime)).toEqual([
        { type: "text", text: `Archivo adjunto "datos.gld" (${mime}):\n${text}` },
      ])
    },
  )

  test.each([
    ["NUL", new Uint8Array([71, 76, 68, 0, 1])],
    ["invalid UTF-8", new Uint8Array([0xc3, 0x28])],
    ["incomplete UTF-8", new Uint8Array([0xf0, 0x9f, 0x99])],
    ["remote URL", new URL("https://files.invalid/data.gld")],
    ["malformed data URL", new URL("data:text/plain,%ZZ")],
  ] as const)("%s becomes a binary note without file bytes", (_name, data) => {
    expect(converted(data)).toEqual([
      {
        type: "text",
        text: '[Archivo adjunto "datos.gld" (application/octet-stream): archivo binario no legible directamente. Si está en el proyecto, se puede inspeccionar con herramientas.]',
      },
    ])
  })

  test("clips at 1 MiB without splitting a Unicode character", () => {
    const prefix = "a".repeat(1024 * 1024 - 1)
    const result = converted(Buffer.from(prefix + "🙂resto").toString("base64"))
    expect(result).toEqual([
      {
        type: "text",
        text: `Archivo adjunto "datos.gld" (application/octet-stream):\n${prefix}\n[Contenido recortado: se muestra solo el comienzo del archivo, hasta 1 MiB.]`,
      },
    ])
  })

  test("exactly 1 MiB is not marked as clipped; empty text and missing filename work", () => {
    expect(JSON.stringify(converted(Buffer.from("a".repeat(1024 * 1024))))).not.toContain("recortado")
    const result = ProviderTransform.message(
      [{ role: "user", content: [{ type: "file", mediaType: "application/octet-stream", data: new Uint8Array() }] }],
      model,
      {},
    )
    expect(result[0].content).toEqual([
      { type: "text", text: 'Archivo adjunto "archivo" (application/octet-stream):\n' },
    ])
  })

  test("image, audio, video and PDF retain the existing capability checks", () => {
    for (const [mime, modality] of [
      ["image/png", "image"],
      ["audio/wav", "audio"],
      ["video/mp4", "video"],
      ["application/pdf", "pdf"],
    ] as const) {
      const original = messages(bytes, mime)
      expect(ProviderTransform.message(original, model, {})).toEqual(original)
      const unsupported = {
        ...model,
        capabilities: { ...model.capabilities, input: { ...model.capabilities.input, [modality]: false } },
      }
      expect(ProviderTransform.message(original, unsupported, {})[0].content).toEqual([
        {
          type: "text",
          text: `ERROR: Cannot read "datos.gld" (this model does not support ${modality} input). Inform the user.`,
        },
      ])
    }
    const image: ModelMessage[] = [{ role: "user", content: [{ type: "image", image: "data:image/png;base64,abcd" }] }]
    expect(ProviderTransform.message(image, model, {})).toEqual(image)
  })
})

describe("real SDK conversion with fake fetch (no network)", () => {
  for (const provider of ["compatible", "openai", "anthropic"] as const) {
    test.each([
      ["application/octet-stream", Buffer.from("texto del gld con ñ")],
      ["application/octet-stream", Buffer.from([71, 76, 68, 0, 255])],
      ["text/markdown", Buffer.from("# documento")],
    ])(`${provider} accepts old %s history and the next turn`, async (mediaType, data) => {
      const bodies: string[] = []
      const fetch = Object.assign(
        async (_url: unknown, init?: RequestInit) => {
          if (typeof init?.body !== "string") throw new Error("Expected a JSON request body")
          bodies.push(init.body)
          const body =
            provider === "compatible"
              ? {
                  id: "chat_test",
                  object: "chat.completion",
                  created: 0,
                  model: "test",
                  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
                }
              : provider === "openai"
                ? {
                    id: "resp_test",
                    created_at: 0,
                    model: "test",
                    status: "completed",
                    output: [
                      {
                        type: "message",
                        id: "msg_test",
                        role: "assistant",
                        status: "completed",
                        content: [{ type: "output_text", text: "ok", annotations: [] }],
                      },
                    ],
                    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
                  }
                : {
                    id: "msg_test",
                    type: "message",
                    role: "assistant",
                    model: "test",
                    content: [{ type: "text", text: "ok" }],
                    stop_reason: "end_turn",
                    stop_sequence: null,
                    usage: { input_tokens: 1, output_tokens: 1 },
                  }
          return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })
        },
        { preconnect: () => {} },
      )
      const sdk =
        provider === "compatible"
          ? createOpenAICompatible({ name: "test", baseURL: "https://provider.invalid/v1", apiKey: "fake", fetch })(
              "test",
            )
          : provider === "openai"
            ? createOpenAI({ apiKey: "fake", fetch })("test")
            : createAnthropic({ apiKey: "fake", fetch })("test")
      const stored = messages(`data:${mediaType};base64,${data.toString("base64")}`, mediaType)
      const snapshot = structuredClone(stored)
      // Title uses the first user history; the next turn reuses that same persisted file part.
      for (const history of [
        stored,
        [
          ...stored,
          { role: "assistant", content: "respuesta anterior" },
          { role: "user", content: "continúa" },
        ] as ModelMessage[],
      ]) {
        const result = await generateText({
          model: sdk,
          messages: ProviderTransform.message(history, model, {}),
          maxRetries: 0,
          maxOutputTokens: 32,
        })
        expect(result.text).toBe("ok")
      }
      expect(bodies).toHaveLength(2)
      expect(bodies.every((body) => body.includes("datos.gld"))).toBe(true)
      expect(bodies.every((body) => body.includes(data.includes(0) ? "archivo binario" : data.toString()))).toBe(true)
      expect(stored).toEqual(snapshot)
    })
  }
})
