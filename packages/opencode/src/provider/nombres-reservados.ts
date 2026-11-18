import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Middleware,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"

// Lazunox: @ai-sdk/openai (Responses, también Azure) trata cualquier herramienta llamada "tool_search" como
// la búsqueda nativa de OpenAI, sin mirar si esa herramienta nativa está declarada
// (convert-to-openai-responses-input.ts: `resolvedToolName === 'tool_search'`). Nuestra tool_search es una
// función normal ({ query, limit }); el SDK la rearmaba como `tool_search_call` sin `arguments` y OpenAI
// devolvía 400 en cada turno siguiente del chat. Con estos modelos se le cambia el nombre solo hacia el
// proveedor: el resto del motor, la base y la app siguen viendo "tool_search", y los chats que ya tienen esa
// parte guardada se arreglan solos en el siguiente envío.
const RESERVADOS: Record<string, string> = { tool_search: "lazunox_tool_search" }
const INVERSO: Record<string, string> = Object.fromEntries(Object.entries(RESERVADOS).map(([a, b]) => [b, a]))

export namespace NombresReservados {
  export function alias(name: string) {
    return RESERVADOS[name] ?? name
  }

  export function original(name: string) {
    return INVERSO[name] ?? name
  }

  export function aplica(model: Pick<LanguageModelV3, "provider">) {
    return typeof model.provider === "string" && model.provider.endsWith(".responses")
  }

  function prompt(input: LanguageModelV3Prompt): LanguageModelV3Prompt {
    return input.map((msg) => {
      if (msg.role !== "assistant" && msg.role !== "tool") return msg
      return {
        ...msg,
        content: msg.content.map((part) =>
          "toolName" in part && typeof part.toolName === "string" && part.toolName in RESERVADOS
            ? { ...part, toolName: alias(part.toolName) }
            : part,
        ),
      } as typeof msg
    })
  }

  function params(input: LanguageModelV3CallOptions): LanguageModelV3CallOptions {
    return {
      ...input,
      prompt: prompt(input.prompt),
      tools: input.tools?.map((t) => (t.type === "function" ? { ...t, name: alias(t.name) } : t)),
      toolChoice:
        input.toolChoice?.type === "tool"
          ? { ...input.toolChoice, toolName: alias(input.toolChoice.toolName) }
          : input.toolChoice,
    }
  }

  function back<T>(part: T): T {
    if (part && typeof part === "object" && "toolName" in part && typeof part.toolName === "string") {
      const name = original(part.toolName)
      if (name !== part.toolName) return { ...part, toolName: name }
    }
    return part
  }

  export const middleware: LanguageModelV3Middleware = {
    specificationVersion: "v3",
    async transformParams({ params: input, model }) {
      return aplica(model) ? params(input) : input
    },
    async wrapGenerate({ doGenerate, model }) {
      const result = await doGenerate()
      if (!aplica(model)) return result
      return { ...result, content: result.content.map(back) }
    },
    async wrapStream({ doStream, model }) {
      const result = await doStream()
      if (!aplica(model)) return result
      return {
        ...result,
        stream: result.stream.pipeThrough(
          new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
            transform(chunk, ctrl) {
              ctrl.enqueue(back(chunk))
            },
          }),
        ),
      }
    },
  }

  type Body = { input?: unknown; tools?: unknown }

  const nativo = (body: Body) =>
    Array.isArray(body.tools) && body.tools.some((t: any) => t?.type === "tool_search")

  // Revisión del cuerpo que va a /responses: lista lo que OpenAI rechazaría por estos huecos.
  export function validar(body: Body): string[] {
    if (!Array.isArray(body.input)) return []
    const problemas: string[] = []
    const hayNativo = nativo(body)
    body.input.forEach((item: any, i) => {
      if (!item || typeof item !== "object") return
      if ((item.type === "tool_search_call" || item.type === "tool_search_output") && !hayNativo)
        problemas.push(`input[${i}]: ${item.type} sin herramienta tool_search nativa declarada`)
      if (item.type === "function_call" && typeof item.arguments !== "string")
        problemas.push(`input[${i}].arguments no es texto JSON`)
    })
    return problemas
  }

  // Última red antes de enviar: si algo se coló (otro camino, otra versión del SDK), se rearma como
  // función normal con `arguments` en texto JSON en vez de dejar el chat trabado en 400.
  export function reparar(body: Body): string[] {
    const problemas = validar(body)
    if (problemas.length === 0 || !Array.isArray(body.input)) return problemas
    const hayNativo = nativo(body)
    body.input = body.input.map((item: any) => {
      if (!item || typeof item !== "object") return item
      if (item.type === "tool_search_call" && !hayNativo) {
        const args = item.arguments
        return {
          type: "function_call",
          call_id: item.call_id ?? item.id,
          name: alias("tool_search"),
          arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}),
        }
      }
      if (item.type === "tool_search_output" && !hayNativo) {
        return {
          type: "function_call_output",
          call_id: item.call_id ?? item.id,
          output: JSON.stringify({ tools: item.tools ?? [] }),
        }
      }
      if (item.type === "function_call" && typeof item.arguments !== "string")
        return { ...item, arguments: JSON.stringify(item.arguments ?? {}) }
      return item
    })
    return problemas
  }

  // Para el fetch del proveedor: solo cuerpos JSON de POST a .../responses; si no hay nada que arreglar, el
  // cuerpo sale tal cual.
  export function repararPeticion(url: string, body: unknown): { body: unknown; problemas: string[] } {
    if (typeof body !== "string" || !/\/responses(\?|$)/.test(url)) return { body, problemas: [] }
    if (!body.includes("tool_search") && !body.includes('"function_call"')) return { body, problemas: [] }
    let parsed: Body
    try {
      parsed = JSON.parse(body)
    } catch {
      return { body, problemas: [] }
    }
    if (!parsed || typeof parsed !== "object") return { body, problemas: [] }
    const problemas = reparar(parsed)
    return problemas.length === 0 ? { body, problemas } : { body: JSON.stringify(parsed), problemas }
  }
}
