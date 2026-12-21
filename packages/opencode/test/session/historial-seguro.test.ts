// Capa común de historial (src/session/historial-seguro.ts): cada corrector por separado, cada proveedor de punta a
// punta con el SDK real y un fetch falso (sin red ni claves), y la recuperación ante un 400 de formato.
import { afterEach, describe, expect, test } from "bun:test"
import { createOpenAI } from "@ai-sdk/openai"
import { createAnthropic } from "@ai-sdk/anthropic"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { jsonSchema, streamText, tool, wrapLanguageModel, type LanguageModel, type ModelMessage } from "ai"
import { HistorialSeguro } from "../../src/session/historial-seguro"
import { NombresReservados } from "@/provider/nombres-reservados"

afterEach(() => HistorialSeguro.olvidar())

const call = (id: string, toolName: string, input: unknown) => ({ type: "tool-call" as const, toolCallId: id, toolName, input })
const result = (id: string, toolName: string, value = "ok") => ({
  type: "tool-result" as const,
  toolCallId: id,
  toolName,
  output: { type: "text" as const, value },
})

const sano: ModelMessage[] = [
  { role: "user", content: "lee a.txt" },
  { role: "assistant", content: [call("c1", "read", { filePath: "a.txt" })] },
  { role: "tool", content: [result("c1", "read", "hola")] },
  { role: "assistant", content: [{ type: "text", text: "Dice hola." }] },
  { role: "user", content: "gracias" },
]

// Todo lo que el pedido nombra, junto: argumentos que no son JSON, sin argumentos, id que falta, id repetido, llamada sin
// resultado, resultado sin llamada, resultado repetido y resultado fuera de lugar.
const danado = (): ModelMessage[] => [
  { role: "user", content: "haz cosas" },
  {
    role: "assistant",
    content: [
      call("c1", "read", '{"filePath": "a.txt"'), // texto que no es JSON
      call("c2", "mcp_fake_listar", undefined), // sin argumentos
      call("c3", "glob", { pattern: "*" }), // sin resultado
    ],
  },
  {
    role: "tool",
    content: [result("c1", "read"), result("c2", "mcp_fake_listar"), result("c2", "mcp_fake_listar", "repetido")],
  },
  { role: "tool", content: [result("fantasma", "bash")] }, // resultado sin llamada
  { role: "assistant", content: [call("d", "read", { filePath: "b" }), call("d", "read", { filePath: "c" })] }, // id repetido
  { role: "tool", content: [result("d", "read", "b"), result("d", "read", "c")] },
  { role: "assistant", content: [call("", "herramienta_nueva_futura", '{"x":1}')] }, // sin id
  { role: "user", content: "sigue" },
]

const toolsFor = (names: string[]) =>
  Object.fromEntries(
    names.map((n) => [
      n,
      tool({
        description: n,
        inputSchema: jsonSchema<Record<string, unknown>>({ type: "object", properties: {} }),
        execute: async () => "ok",
      }),
    ]),
  )
const TOOLS = toolsFor(["read", "glob", "bash", "mcp_fake_listar", "herramienta_nueva_futura", "tool_search"])

describe("correctores", () => {
  test("un historial sano sale idéntico (mismo objeto: no rompe el caché del proveedor)", () => {
    const out = HistorialSeguro.normalizar(sano)
    expect(out.prompt).toBe(sano)
    expect(out.cambios).toEqual([])
  })

  test("acepta resultados en otro orden e ignora las llamadas ejecutadas por el proveedor", () => {
    const historial = [
      {
        role: "assistant",
        content: [
          call("a", "read", {}),
          { ...call("b", "search", {}), providerExecuted: true },
          call("c", "glob", {}),
        ],
      },
      { role: "tool", content: [result("c", "glob"), result("a", "read")], providerOptions: { anthropic: {} } },
    ]
    expect(HistorialSeguro.normalizar(historial).prompt).toBe(historial)
  })

  test("al corregir argumentos conserva las referencias sanas y no modifica la entrada", () => {
    const llamadas = [call("a", "read", {}), call("b", "read", '{"filePath":"b"}')]
    const historial = [
      { role: "assistant", content: llamadas },
      { role: "tool", content: [result("a", "read"), result("b", "read")] },
    ] as const
    const { prompt } = HistorialSeguro.normalizar(historial)
    expect(prompt[0].content[0]).toBe(llamadas[0])
    expect(prompt[0].content[1].input).toEqual({ filePath: "b" })
    expect(llamadas[1].input).toBe('{"filePath":"b"}')
    expect(prompt[1]).toBe(historial[1])
    expect(HistorialSeguro.normalizar(prompt).prompt).toBe(prompt)
  })

  test("al repetir un id salta los sufijos ocupados y respeta el orden de los resultados entre turnos", () => {
    const primeros = ["x", "x_2", "x", "x_4", "x"]
    const historial = [
      { role: "assistant", content: primeros.map((id) => call(id, "read", {})) },
      { role: "tool", content: primeros.map((id, i) => result(id, "read", String(i))) },
      { role: "assistant", content: [call("x", "read", {})] },
      { role: "tool", content: [result("x", "read", "5")] },
    ] as const
    const { prompt } = HistorialSeguro.normalizar(historial)
    const esperados = ["x", "x_2", "x_3", "x_4", "x_5", "x_6"]
    expect([...prompt[0].content, ...prompt[2].content].map((p) => p.toolCallId)).toEqual(esperados)
    expect([...prompt[1].content, ...prompt[3].content]).toEqual(esperados.map((id, i) => result(id, "read", String(i))))
  })

  test("reúne resultados separados y completa una llamada pendiente al final", () => {
    const historial: ModelMessage[] = [
      { role: "assistant", content: [call("a", "read", {}), call("b", "glob", {})] },
      { role: "tool", content: [result("a", "read")] },
      { role: "tool", content: [result("b", "glob")] },
    ]
    const { prompt } = HistorialSeguro.normalizar(historial)
    expect(prompt[1].content).toEqual([result("a", "read"), result("b", "glob")])
    const final = HistorialSeguro.normalizar<ModelMessage[]>([{ role: "assistant", content: [call("c", "read", {})] }])
    expect(final.prompt[1].content).toEqual([
      { ...result("c", "read"), output: { type: "error-text", value: HistorialSeguro.SIN_RESULTADO } },
    ])
  })

  test("argumentos: siempre un objeto", () => {
    const { prompt, cambios } = HistorialSeguro.normalizar(danado(), [
      HistorialSeguro.CORRECTORES.find((c) => c.nombre === "argumentos")!,
    ])
    const calls = prompt.flatMap((m): any[] => (Array.isArray(m.content) ? m.content : [])).filter((p: any) => p.type === "tool-call")
    expect(calls.map((c: any) => c.input)).toEqual([{}, {}, { pattern: "*" }, { filePath: "b" }, { filePath: "c" }, { x: 1 }])
    expect(cambios.map((c) => c.corrector)).toEqual(["argumentos", "argumentos", "argumentos"])
  })

  test("ids: el que falta se genera y el repetido se separa, con su resultado en orden", () => {
    const { prompt } = HistorialSeguro.normalizar(danado())
    const ids = prompt
      .flatMap((m): any[] => (Array.isArray(m.content) ? m.content : []))
      .filter((p: any) => p.type === "tool-call")
      .map((p: any) => p.toolCallId)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toContain("d")
    expect(ids).toContain("d_2")
    expect(ids.some((id: string) => id.startsWith("lzx_"))).toBe(true)
    const res = prompt
      .filter((m) => m.role === "tool")
      .flatMap((m) => m.content as any[])
      .map((p) => [p.toolCallId, p.output.value])
    expect(res).toContainEqual(["d", "b"])
    expect(res).toContainEqual(["d_2", "c"])
  })

  test("pares: sin huérfanos ni repetidos; la llamada sin resultado recibe uno que lo dice", () => {
    const { prompt, cambios } = HistorialSeguro.normalizar(danado())
    expect(cambios.map((c) => c.detalle)).toEqual(
      expect.arrayContaining([
        "resultado sin llamada: bash (fantasma)",
        "resultado repetido: mcp_fake_listar (c2)",
        "llamada sin resultado: glob (c3)",
      ]),
    )
    const res = prompt.filter((m) => m.role === "tool").flatMap((m) => m.content as any[])
    expect(res.find((p) => p.toolCallId === "fantasma")).toBeUndefined()
    expect(res.filter((p) => p.toolCallId === "c2")).toHaveLength(1)
    expect(res.find((p) => p.toolCallId === "c3").output).toEqual({ type: "error-text", value: HistorialSeguro.SIN_RESULTADO })
    // Cada mensaje del asistente con llamadas va seguido de sus resultados.
    prompt.forEach((m, i) => {
      if (m.role !== "assistant" || !Array.isArray(m.content)) return
      const ids = (m.content as any[]).filter((p) => p.type === "tool-call").map((p) => p.toolCallId)
      if (ids.length === 0) return
      const next = prompt[i + 1]
      expect(next.role).toBe("tool")
      expect((next.content as any[]).map((p) => p.toolCallId).sort()).toEqual([...ids].sort())
    })
  })

  test("sin la capa, el AI SDK ni siquiera llega al proveedor (llamada sin resultado)", async () => {
    const bodies: unknown[] = []
    const errores: any[] = []
    const r = streamText({ model: openaiModel(bodies).responses("gpt-6-luna"), messages: danado(), tools: TOOLS, onError: ({ error }) => void errores.push(error) })
    await r.consumeStream()
    expect(String(errores[0])).toMatch(/tool result/i)
    expect(bodies).toHaveLength(0)
  })
})

// --- proveedores de punta a punta -----------------------------------------------------------------------------------

const stop = new Error("request captured")
const fakeFetch = (bodies: any[], responses: Array<() => Response> = []) =>
  Object.assign(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      bodies.push({ url: String(url), body: await new Request(url, init).json() })
      const next = responses.shift()
      if (next) return next()
      throw stop
    },
    { preconnect: () => undefined },
  )
const openaiModel = (bodies: any[], responses?: Array<() => Response>) =>
  createOpenAI({ apiKey: "test-key", fetch: fakeFetch(bodies, responses) })

const conCapa = (m: LanguageModel, sessionID?: string) =>
  wrapLanguageModel({
    model: m as any,
    middleware: [HistorialSeguro.middleware({ sessionID }), NombresReservados.middleware],
  })

async function enviar(model: LanguageModel, messages: ModelMessage[]) {
  const r = streamText({
    model,
    messages: HistorialSeguro.normalizar(messages).prompt,
    tools: TOOLS,
    maxRetries: 0,
    onError: () => {},
  })
  await r.consumeStream()
  return r
}

type Revisor = (body: any) => string[]

const revisarResponses: Revisor = (body) => {
  const problemas: string[] = []
  const llamadas = new Map<string, number>()
  body.input.forEach((it: any, i: number) => {
    if (it.type === "function_call") {
      if (typeof it.arguments !== "string") problemas.push(`${i} arguments no es texto`)
      else if (typeof JSON.parse(it.arguments) !== "object") problemas.push(`${i} arguments no es objeto`)
      if (!it.call_id || llamadas.has(it.call_id)) problemas.push(`${i} call_id falta o repetido`)
      llamadas.set(it.call_id, i)
    }
    if (it.type === "function_call_output" && !llamadas.has(it.call_id)) problemas.push(`${i} salida huérfana`)
    if (it.type?.startsWith("tool_search")) problemas.push(`${i} ${it.type}`)
  })
  for (const id of llamadas.keys())
    if (!body.input.some((it: any) => it.type === "function_call_output" && it.call_id === id))
      problemas.push(`${id} sin salida`)
  return problemas
}

const revisarChat: Revisor = (body) => {
  const problemas: string[] = []
  const vistos = new Set<string>()
  body.messages.forEach((m: any, i: number) => {
    if (m.role === "assistant" && m.tool_calls) {
      const ids = m.tool_calls.map((c: any) => c.id)
      for (const c of m.tool_calls) {
        if (!c.id || vistos.has(c.id)) problemas.push(`${i} id falta o repetido`)
        vistos.add(c.id)
        if (typeof JSON.parse(c.function.arguments) !== "object") problemas.push(`${i} arguments`)
      }
      const siguientes = body.messages.slice(i + 1, i + 1 + ids.length)
      if (!siguientes.every((t: any) => t.role === "tool") || siguientes.map((t: any) => t.tool_call_id).sort().join() !== [...ids].sort().join())
        problemas.push(`${i} resultados no siguen a sus llamadas`)
    }
    if (m.role === "tool" && !vistos.has(m.tool_call_id)) problemas.push(`${i} resultado huérfano`)
  })
  return problemas
}

const revisarAnthropic: Revisor = (body) => {
  const problemas: string[] = []
  const vistos = new Set<string>()
  body.messages.forEach((m: any, i: number) => {
    const partes = Array.isArray(m.content) ? m.content : []
    const usos = partes.filter((p: any) => p.type === "tool_use")
    for (const u of usos) {
      if (!u.id || vistos.has(u.id)) problemas.push(`${i} id falta o repetido`)
      vistos.add(u.id)
      if (!u.input || typeof u.input !== "object" || Array.isArray(u.input)) problemas.push(`${i} input`)
    }
    if (usos.length > 0) {
      const next = body.messages[i + 1]
      const res = (Array.isArray(next?.content) ? next.content : []).filter((p: any) => p.type === "tool_result")
      if (next?.role !== "user" || res.map((r: any) => r.tool_use_id).sort().join() !== usos.map((u: any) => u.id).sort().join())
        problemas.push(`${i} tool_use sin tool_result en el mensaje siguiente`)
    }
    if (m.role === "user") {
      const prev = body.messages[i - 1]
      const prevIds = new Set((Array.isArray(prev?.content) ? prev.content : []).filter((p: any) => p.type === "tool_use").map((p: any) => p.id))
      for (const r of partes.filter((p: any) => p.type === "tool_result"))
        if (!prevIds.has(r.tool_use_id)) problemas.push(`${i} tool_result huérfano`)
    }
  })
  return problemas
}

const PROVEEDORES: Array<{ nombre: string; modelo: (b: any[]) => LanguageModel; revisar: Revisor }> = [
  { nombre: "OpenAI Responses", modelo: (b) => openaiModel(b).responses("gpt-6-luna"), revisar: revisarResponses },
  { nombre: "OpenAI Chat", modelo: (b) => openaiModel(b).chat("gpt-6-luna"), revisar: revisarChat },
  {
    nombre: "Anthropic",
    modelo: (b) => createAnthropic({ apiKey: "test-key", fetch: fakeFetch(b) })("claude-x"),
    revisar: revisarAnthropic,
  },
  {
    nombre: "DeepSeek (compatible con OpenAI)",
    modelo: (b) =>
      createOpenAICompatible({ name: "deepseek", baseURL: "https://api.deepseek.com", apiKey: "k", fetch: fakeFetch(b) })(
        "deepseek-chat",
      ),
    revisar: revisarChat,
  },
  {
    nombre: "Compatible con OpenAI genérico",
    modelo: (b) =>
      createOpenAICompatible({ name: "local", baseURL: "http://localhost:1234/v1", fetch: fakeFetch(b) })("modelo-local"),
    revisar: revisarChat,
  },
]

describe("cada proveedor recibe un historial válido", () => {
  for (const p of PROVEEDORES) {
    test(`${p.nombre}: historial dañado → cuerpo sano`, async () => {
      const bodies: any[] = []
      await enviar(conCapa(p.modelo(bodies)), danado())
      expect(bodies).toHaveLength(1)
      expect(p.revisar(bodies[0].body)).toEqual([])
    })

    test(`${p.nombre}: la fila de tool_search del informe llega sana`, async () => {
      const bodies: any[] = []
      await enviar(conCapa(p.modelo(bodies)), [
        { role: "user", content: "busca" },
        { role: "assistant", content: [call("call_ts1", "tool_search", { query: "listar", limit: 10 })] },
        { role: "tool", content: [result("call_ts1", "tool_search", "mcp_fake_listar")] },
        { role: "user", content: "úsala" },
      ])
      expect(p.revisar(bodies[0].body)).toEqual([])
    })
  }
})

// --- recuperación ante un 400 de formato ----------------------------------------------------------------------------

const err400 = (body: object) => () =>
  new Response(JSON.stringify(body), { status: 400, headers: { "content-type": "application/json" } })

const okResponses = () =>
  new Response(
    [
      { type: "response.created", response: { id: "r", created_at: 0, model: "gpt-6-luna" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "m", role: "assistant", content: [] } },
      { type: "response.output_text.delta", item_id: "m", output_index: 0, content_index: 0, delta: "listo" },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "listo", annotations: [] }] },
      },
      { type: "response.completed", response: { id: "r", usage: { input_tokens: 1, output_tokens: 1 }, incomplete_details: null } },
    ]
      .map((e) => `data: ${JSON.stringify(e)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  )

const okAnthropic = () =>
  new Response(
    [
      ["message_start", { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-x", content: [], usage: { input_tokens: 1, output_tokens: 0 } } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "listo" } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }],
      ["message_stop", { type: "message_stop" }],
    ]
      .map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  )

describe("recuperación", () => {
  test("OpenAI: 400 de formato → un reintento con las herramientas como texto, aviso y la sesión lo recuerda", async () => {
    const bodies: any[] = []
    const responses = [
      err400({ error: { message: "Missing required parameter: 'input[3].arguments'.", type: "invalid_request_error", param: "input[3].arguments", code: "missing_required_parameter" } }),
      okResponses,
      okResponses,
    ]
    const model = openaiModel(bodies, responses).responses("gpt-6-luna")
    const r = await enviar(conCapa(model, "ses_1"), sano)
    expect(bodies).toHaveLength(2)
    expect(bodies[1].body.input.some((i: any) => i.type === "function_call" || i.type === "function_call_output")).toBe(false)
    expect(JSON.stringify(bodies[1].body.input)).toContain("[Llamada a la herramienta read con")
    expect(JSON.stringify(bodies[1].body.input)).toContain("[Resultado de read: hola]")
    expect(await r.text).toBe("listo")
    const rec = HistorialSeguro.recuperacionDe((await r.steps)[0].providerMetadata)
    expect(rec?.partes).toBe(1)
    expect(HistorialSeguro.textoAviso(rec!)).toContain("1 llamada a herramienta pasada a texto")

    // Siguiente turno de la misma sesión: sale directo, sin volver a pagar el 400; una llamada nueva sigue siendo nativa.
    const siguiente: ModelMessage[] = [
      ...sano,
      { role: "assistant", content: [call("c9", "glob", { pattern: "*" })] },
      { role: "tool", content: [result("c9", "glob", "a.txt")] },
    ]
    await enviar(conCapa(model, "ses_1"), siguiente)
    expect(bodies).toHaveLength(3)
    const input = bodies[2].body.input
    expect(input.filter((i: any) => i.type === "function_call").map((i: any) => i.call_id)).toEqual(["c9"])
  })

  test("Anthropic: 400 de tool_use sin tool_result también se recupera", async () => {
    const bodies: any[] = []
    const model = createAnthropic({
      apiKey: "test-key",
      fetch: fakeFetch(bodies, [
        err400({ type: "error", error: { type: "invalid_request_error", message: "messages.1: `tool_use` ids were found without `tool_result` blocks immediately after: c1" } }),
        okAnthropic,
      ]),
    })("claude-x")
    const r = await enviar(conCapa(model, "ses_2"), sano)
    expect(bodies).toHaveLength(2)
    expect(JSON.stringify(bodies[1].body.messages)).not.toContain('"tool_use"')
    expect(await r.text).toBe("listo")
  })

  test("un 400 que no es de formato (contexto lleno) no se reintenta", async () => {
    const bodies: any[] = []
    const model = openaiModel(bodies, [
      err400({ error: { message: "This model's maximum context length is 400000 tokens (tool outputs included)", type: "invalid_request_error", code: "context_length_exceeded" } }),
    ]).responses("gpt-6-luna")
    const errores: any[] = []
    const r = streamText({ model: conCapa(model, "ses_3"), messages: sano, tools: TOOLS, maxRetries: 0, onError: ({ error }) => void errores.push(error) })
    await r.consumeStream()
    expect(String(errores[0]?.message)).toMatch(/maximum context length/)
    expect(bodies).toHaveLength(1)
  })

  test("si el reintento también falla, el error llega (no hay bucle)", async () => {
    const bodies: any[] = []
    const e = err400({ error: { message: "Invalid 'input[2].call_id'", type: "invalid_request_error" } })
    const model = openaiModel(bodies, [e, e]).responses("gpt-6-luna")
    const errores: any[] = []
    const r = streamText({ model: conCapa(model), messages: sano, tools: TOOLS, maxRetries: 0, onError: ({ error }) => void errores.push(error) })
    await r.consumeStream()
    expect(String(errores[0]?.message)).toMatch(/call_id/)
    expect(bodies).toHaveLength(2)
  })
})

describe("revisión del cuerpo por formato (fetch)", () => {
  test("Chat: arguments que no son JSON se reparan", () => {
    const body = JSON.stringify({
      messages: [{ role: "assistant", tool_calls: [{ id: "a", type: "function", function: { name: "read", arguments: "{mal" } }] }],
    })
    const out = NombresReservados.repararPeticion("https://api.deepseek.com/chat/completions", body)
    expect(out.problemas).toEqual(["messages[0].tool_calls[0].function.arguments no es texto JSON de un objeto"])
    expect(JSON.parse(out.body as string).messages[0].tool_calls[0].function.arguments).toBe("{}")
  })

  test("Anthropic: input de tool_use que no es objeto se repara", () => {
    const body = JSON.stringify({ messages: [{ role: "assistant", content: [{ type: "tool_use", id: "a", name: "read", input: '{"filePath":"x"}' }] }] })
    const out = NombresReservados.repararPeticion("https://api.anthropic.com/v1/messages", body)
    expect(out.problemas).toHaveLength(1)
    expect(JSON.parse(out.body as string).messages[0].content[0].input).toEqual({ filePath: "x" })
  })

  test("Responses: arguments inválido se repara; los cuerpos sanos salen igual", () => {
    const malo = JSON.stringify({ input: [{ type: "function_call", call_id: "a", name: "read", arguments: "{mal" }] })
    expect(JSON.parse(NombresReservados.repararPeticion("https://x/v1/responses", malo).body as string).input[0].arguments).toBe("{}")
    const bueno = JSON.stringify({ input: [{ type: "function_call", call_id: "a", name: "read", arguments: "{}" }] })
    expect(NombresReservados.repararPeticion("https://x/v1/responses", bueno).body).toBe(bueno)
  })
})
