// Error 400 «Missing required parameter: 'input[N].arguments'» tras una llamada a tool_search con modelos
// OpenAI (Responses). @ai-sdk/openai trata cualquier herramienta llamada "tool_search" como la búsqueda
// nativa de OpenAI y la rearma como `tool_search_call`, tomando `arguments` de `input.arguments`. Nuestra
// tool_search es una función normal ({ query, limit }), así que `arguments` sale vacío y OpenAI rechaza
// cada turno siguiente del chat.
import { describe, expect, test } from "bun:test"
import { createOpenAI } from "@ai-sdk/openai"
import { jsonSchema, streamText, tool, wrapLanguageModel, type LanguageModel } from "ai"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { MessageV2 } from "../../src/session/message-v2"
import type { Provider } from "@/provider/provider"
import { SessionID, MessageID, PartID } from "../../src/session/schema"
import { NombresReservados } from "@/provider/nombres-reservados"

const sessionID = SessionID.make("session")
const providerID = ProviderV2.ID.make("openai")
const model = {
  id: ModelV2.ID.make("gpt-6-luna"),
  providerID,
  api: { id: "gpt-6-luna", url: "https://api.openai.com/v1", npm: "@ai-sdk/openai" },
  name: "GPT-6 Luna",
  capabilities: {
    temperature: true,
    reasoning: false,
    attachment: false,
    toolcall: true,
    input: { text: true, audio: false, image: false, video: false, pdf: false },
    output: { text: true, audio: false, image: false, video: false, pdf: false },
    interleaved: false,
  },
  cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  limit: { context: 0, input: 0, output: 0 },
  status: "active",
  options: {},
  headers: {},
  release_date: "2026-01-01",
} as Provider.Model

const part = (msg: string, id: string) => ({
  id: PartID.make(`prt_${id}`),
  sessionID,
  messageID: MessageID.make(`msg_${msg}`),
})

const user = (id: string, text: string): SessionV1.WithParts => ({
  info: {
    id: MessageID.make(`msg_${id}`),
    sessionID,
    role: "user",
    time: { created: 0 },
    agent: "build",
    model: { providerID, modelID: model.id },
    tools: {},
    mode: "",
  } as unknown as SessionV1.User,
  parts: [{ ...part(id, `${id}-t`), type: "text", text }] as SessionV1.Part[],
})

// Igual a la fila del informe: tool "tool_search", completed, input { query, limit: 10 }.
const history: SessionV1.WithParts[] = [
  user("u1", "busca la herramienta para listar archivos del conector"),
  {
    info: {
      id: MessageID.make("msg_a1"),
      sessionID,
      role: "assistant",
      time: { created: 0 },
      parentID: "msg_u1",
      modelID: model.api.id,
      providerID,
      mode: "",
      agent: "build",
      path: { cwd: "/", root: "/" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    } as unknown as SessionV1.Assistant,
    parts: [
      {
        ...part("a1", "a1-tool"),
        type: "tool",
        callID: "call_ts1",
        tool: "tool_search",
        state: {
          status: "completed",
          input: { query: "listar archivos", limit: 10 },
          output: "mcp_fake_listar: Lista archivos",
          title: "tool_search",
          metadata: {},
          time: { start: 0, end: 1 },
        },
      },
      { ...part("a1", "a1-text"), type: "text", text: "Encontré mcp_fake_listar." },
    ] as SessionV1.Part[],
  },
  user("u2", "ahora úsala"),
]

const tools = {
  tool_search: tool({
    description: "Busca herramientas diferidas",
    inputSchema: jsonSchema<{ query: string; limit?: number }>({
      type: "object",
      properties: { query: { type: "string" }, limit: { type: "number" } },
      required: ["query"],
    }),
    execute: async () => "ok",
  }),
}

async function capture(wrap: (m: LanguageModel) => LanguageModel) {
  const bodies: any[] = []
  const stop = new Error("request captured")
  const openai = createOpenAI({
    apiKey: "test-key",
    fetch: Object.assign(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(await new Request(url, init).json())
        throw stop
      },
      { preconnect: () => undefined },
    ),
  })
  const messages = await MessageV2.toModelMessages(history, model)
  const result = streamText({
    model: wrap(openai.responses("gpt-6-luna")),
    messages,
    tools,
    providerOptions: { openai: { store: false } },
    maxRetries: 0,
    onError: () => {},
  })
  await result.consumeStream()
  expect(bodies).toHaveLength(1)
  return bodies[0] as { input: any[]; tools: any[] }
}

describe("tool_search con OpenAI Responses", () => {
  test("reproduce: sin arreglo el SDK lo rearma como tool_search_call sin arguments", async () => {
    const body = await capture((m) => m)
    const item = body.input.find((i) => i.type === "tool_search_call")
    // Si una versión nueva del SDK deja de hacerlo, esta prueba avisa que el desvío ya no hace falta.
    expect(item).toBeDefined()
    expect(item.arguments).toBeUndefined()
  })

  test("con el arreglo sale como function_call con arguments en texto JSON", async () => {
    const body = await capture((m) =>
      wrapLanguageModel({ model: m as any, middleware: [NombresReservados.middleware] }),
    )
    expect(body.input.some((i) => i.type === "tool_search_call" || i.type === "tool_search_output")).toBe(false)
    const call = body.input.find((i) => i.type === "function_call")
    expect(call).toMatchObject({ call_id: "call_ts1", name: NombresReservados.alias("tool_search") })
    expect(typeof call.arguments).toBe("string")
    expect(JSON.parse(call.arguments)).toEqual({ query: "listar archivos", limit: 10 })
    const output = body.input.find((i) => i.type === "function_call_output")
    expect(output).toMatchObject({ call_id: "call_ts1" })
    expect(body.tools.map((t) => t.name)).toContain(NombresReservados.alias("tool_search"))
    expect(body.tools.map((t) => t.name)).not.toContain("tool_search")
    expect(NombresReservados.validar(body)).toEqual([])
  })

  test("la respuesta del modelo vuelve con el nombre original", async () => {
    const alias = NombresReservados.alias("tool_search")
    const events = [
      { type: "response.created", response: { id: "resp_1", created_at: 0, model: "gpt-6-luna" } },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "function_call", id: "fc_1", call_id: "call_2", name: alias, arguments: "" },
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          type: "function_call",
          id: "fc_1",
          call_id: "call_2",
          name: alias,
          arguments: '{"query":"x"}',
          status: "completed",
        },
      },
      {
        type: "response.completed",
        response: { id: "resp_1", usage: { input_tokens: 1, output_tokens: 1 }, incomplete_details: null },
      },
    ]
    const sse = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")
    const openai = createOpenAI({
      apiKey: "test-key",
      fetch: Object.assign(
        async () => new Response(sse, { headers: { "content-type": "text/event-stream" } }),
        { preconnect: () => undefined },
      ),
    })
    const executed: unknown[] = []
    const result = streamText({
      model: wrapLanguageModel({
        model: openai.responses("gpt-6-luna") as any,
        middleware: [NombresReservados.middleware],
      }),
      prompt: "hola",
      tools: {
        tool_search: tool({
          inputSchema: jsonSchema<{ query: string }>({ type: "object", properties: { query: { type: "string" } } }),
          execute: async (input) => {
            executed.push(input)
            return "ok"
          },
        }),
      },
      maxRetries: 0,
    })
    const calls = await result.toolCalls
    expect(calls.map((c) => c.toolName)).toEqual(["tool_search"])
    expect(executed).toEqual([{ query: "x" }])
  })

  test("no toca modelos que no son Responses", () => {
    expect(NombresReservados.aplica({ provider: "openai.responses" } as any)).toBe(true)
    expect(NombresReservados.aplica({ provider: "azure.responses" } as any)).toBe(true)
    expect(NombresReservados.aplica({ provider: "openai.chat" } as any)).toBe(false)
    expect(NombresReservados.aplica({ provider: "deepseek.chat" } as any)).toBe(false)
    expect(NombresReservados.aplica({ provider: "anthropic.messages" } as any)).toBe(false)
  })

  test("validar avisa de un tool_search_call sin herramienta nativa declarada y de arguments que no son texto", () => {
    expect(
      NombresReservados.validar({
        input: [
          { type: "tool_search_call", id: "call_ts1", execution: "server", call_id: null, status: "completed" },
          { type: "function_call", call_id: "c2", name: "read", arguments: { a: 1 } },
        ],
        tools: [{ type: "function", name: "read" }],
      }),
    ).toEqual([
      "input[0]: tool_search_call sin herramienta tool_search nativa declarada",
      "input[1].arguments no es texto JSON de un objeto",
    ])
  })

  test("la revisión del fetch sola también recupera el chat ya guardado", async () => {
    const body = await capture((m) => m)
    const before = NombresReservados.validar(body)
    expect(before).toHaveLength(1)
    const url = "https://api.openai.com/v1/responses"
    const out = NombresReservados.repararPeticion(url, JSON.stringify(body))
    expect(out.problemas).toEqual(before)
    const fixed = JSON.parse(out.body as string)
    expect(NombresReservados.validar(fixed)).toEqual([])
    const call = fixed.input.find((i: any) => i.type === "function_call")
    expect(call).toMatchObject({ call_id: "call_ts1", name: NombresReservados.alias("tool_search") })
    expect(JSON.parse(call.arguments)).toEqual({})
    // La salida ya iba como function_call_output con el mismo call_id: queda emparejada.
    expect(fixed.input.find((i: any) => i.type === "function_call_output")).toMatchObject({ call_id: "call_ts1" })
  })

  test("la revisión del fetch no toca otros destinos ni cuerpos sanos", () => {
    const sano = JSON.stringify({ input: [{ type: "function_call", call_id: "c", name: "read", arguments: "{}" }] })
    expect(NombresReservados.repararPeticion("https://api.openai.com/v1/responses", sano).body).toBe(sano)
    const malo = JSON.stringify({ input: [{ type: "tool_search_call", id: "x" }] })
    expect(NombresReservados.repararPeticion("https://api.deepseek.com/chat/completions", malo).body).toBe(malo)
    expect(NombresReservados.repararPeticion("https://api.openai.com/v1/responses", "no json").body).toBe("no json")
  })
})
