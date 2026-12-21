import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Middleware,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"

// Lazunox: algunos SDK de proveedores tratan aparte una herramienta por su NOMBRE, sin mirar si la herramienta nativa
// está declarada. Caso conocido: @ai-sdk/openai (Responses, también Azure) rearma cualquier "tool_search" como la búsqueda
// nativa de OpenAI (`tool_search_call`, sin `arguments`) y OpenAI devuelve 400 en cada turno siguiente
// (convert-to-openai-responses-input.ts: `resolvedToolName === 'tool_search'`). Para cada SDK de la tabla, nuestras
// herramientas con un nombre reservado viajan con otro nombre solo hacia el proveedor y vuelven con el original en la
// respuesta: el motor, la base, los permisos y la app siguen viendo el nombre de siempre, y los chats ya guardados se
// arreglan solos en el siguiente envío. Si aparece otro choque, se agrega una fila.
type Regla = { sdk: string; aplica: (provider: string) => boolean; nombres: Record<string, string> }

export const REGLAS: Regla[] = [
  {
    sdk: "@ai-sdk/openai Responses (OpenAI, Azure, ChatGPT)",
    aplica: (p) => p.endsWith(".responses"),
    nombres: { tool_search: "lazunox_tool_search" },
  },
]

const reglas = (model: Pick<LanguageModelV3, "provider">) =>
  typeof model.provider === "string" ? REGLAS.filter((r) => r.aplica(model.provider)) : []

function tablas(model: Pick<LanguageModelV3, "provider">) {
  const ida: Record<string, string> = {}
  for (const r of reglas(model)) Object.assign(ida, r.nombres)
  const vuelta = Object.fromEntries(Object.entries(ida).map(([a, b]) => [b, a]))
  return { ida, vuelta }
}

export namespace NombresReservados {
  /** Nombre que ve el proveedor (para OpenAI Responses por defecto). */
  export function alias(name: string, model: Pick<LanguageModelV3, "provider"> = { provider: "openai.responses" }) {
    return tablas(model).ida[name] ?? name
  }

  export function aplica(model: Pick<LanguageModelV3, "provider">) {
    return reglas(model).length > 0
  }

  function prompt(input: LanguageModelV3Prompt, ida: Record<string, string>): LanguageModelV3Prompt {
    return input.map((msg) => {
      if (msg.role !== "assistant" && msg.role !== "tool") return msg
      return {
        ...msg,
        content: msg.content.map((part) =>
          "toolName" in part && typeof part.toolName === "string" && part.toolName in ida
            ? { ...part, toolName: ida[part.toolName] }
            : part,
        ),
      } as typeof msg
    })
  }

  function params(input: LanguageModelV3CallOptions, ida: Record<string, string>): LanguageModelV3CallOptions {
    const n = (name: string) => ida[name] ?? name
    return {
      ...input,
      prompt: prompt(input.prompt, ida),
      tools: input.tools?.map((t) => (t.type === "function" ? { ...t, name: n(t.name) } : t)),
      toolChoice:
        input.toolChoice?.type === "tool" ? { ...input.toolChoice, toolName: n(input.toolChoice.toolName) } : input.toolChoice,
    }
  }

  function back<T>(part: T, vuelta: Record<string, string>): T {
    if (part && typeof part === "object" && "toolName" in part && typeof part.toolName === "string") {
      const name = vuelta[part.toolName]
      if (name) return { ...part, toolName: name }
    }
    return part
  }

  export const middleware: LanguageModelV3Middleware = {
    specificationVersion: "v3",
    async transformParams({ params: input, model }) {
      const { ida } = tablas(model)
      return Object.keys(ida).length > 0 ? params(input, ida) : input
    },
    async wrapGenerate({ doGenerate, model }) {
      const result = await doGenerate()
      const { vuelta } = tablas(model)
      if (Object.keys(vuelta).length === 0) return result
      return { ...result, content: result.content.map((p) => back(p, vuelta)) }
    },
    async wrapStream({ doStream, model }) {
      const result = await doStream()
      const { vuelta } = tablas(model)
      if (Object.keys(vuelta).length === 0) return result
      return {
        ...result,
        stream: result.stream.pipeThrough(
          new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
            transform(chunk, ctrl) {
              ctrl.enqueue(back(chunk, vuelta))
            },
          }),
        ),
      }
    },
  }

  // --- Revisión del cuerpo (última red, en el fetch del proveedor) ------------------------------------------------
  // La capa común (session/historial-seguro.ts) ya deja el historial sano antes de que el SDK lo convierta. Esto revisa lo
  // que el SDK REALMENTE arma para cada formato de cable, por si un SDK lo deforma (como pasó con tool_search):
  //  - argumentos de llamadas siempre texto JSON válido (Responses y Chat) u objeto (Anthropic);
  //  - en Responses, piezas nativas (`tool_search_call`/`_output`) sin la herramienta nativa declarada → función normal.
  // Para sumar un formato basta con agregar una entrada a FORMATOS.

  type Body = Record<string, unknown>
  type Formato = { nombre: string; url: RegExp; revisar: (body: Body, reparar: boolean) => string[] }

  const textoJson = (v: unknown) => {
    if (typeof v !== "string") return false
    try {
      const p = JSON.parse(v)
      return !!p && typeof p === "object" && !Array.isArray(p)
    } catch {
      return false
    }
  }
  const aTextoJson = (v: unknown) => {
    if (typeof v === "string") {
      try {
        const p = JSON.parse(v)
        if (p && typeof p === "object" && !Array.isArray(p)) return v
      } catch {}
      return "{}"
    }
    return v && typeof v === "object" && !Array.isArray(v) ? JSON.stringify(v) : "{}"
  }

  const responses: Formato = {
    nombre: "OpenAI Responses",
    url: /\/responses(\?|$)/,
    revisar(body, reparar) {
      if (!Array.isArray(body.input)) return []
      const problemas: string[] = []
      const nativo = Array.isArray(body.tools) && body.tools.some((t: any) => t?.type === "tool_search")
      body.input = body.input.map((item: any, i: number) => {
        if (!item || typeof item !== "object") return item
        if ((item.type === "tool_search_call" || item.type === "tool_search_output") && !nativo) {
          problemas.push(`input[${i}]: ${item.type} sin herramienta tool_search nativa declarada`)
          if (!reparar) return item
          if (item.type === "tool_search_call")
            return {
              type: "function_call",
              call_id: item.call_id ?? item.id,
              name: alias("tool_search"),
              arguments: aTextoJson(item.arguments),
            }
          return {
            type: "function_call_output",
            call_id: item.call_id ?? item.id,
            output: JSON.stringify({ tools: item.tools ?? [] }),
          }
        }
        if (item.type === "function_call" && !textoJson(item.arguments)) {
          problemas.push(`input[${i}].arguments no es texto JSON de un objeto`)
          if (reparar) return { ...item, arguments: aTextoJson(item.arguments) }
        }
        return item
      })
      return problemas
    },
  }

  const chat: Formato = {
    nombre: "OpenAI Chat / compatibles (DeepSeek, OpenRouter…)",
    url: /\/chat\/completions(\?|$)/,
    revisar(body, reparar) {
      if (!Array.isArray(body.messages)) return []
      const problemas: string[] = []
      body.messages.forEach((msg: any, i: number) => {
        if (!Array.isArray(msg?.tool_calls)) return
        msg.tool_calls.forEach((call: any, j: number) => {
          if (!call?.function || textoJson(call.function.arguments)) return
          problemas.push(`messages[${i}].tool_calls[${j}].function.arguments no es texto JSON de un objeto`)
          if (reparar) call.function = { ...call.function, arguments: aTextoJson(call.function.arguments) }
        })
      })
      return problemas
    },
  }

  const anthropic: Formato = {
    nombre: "Anthropic Messages",
    url: /\/messages(\?|$)/,
    revisar(body, reparar) {
      if (!Array.isArray(body.messages)) return []
      const problemas: string[] = []
      body.messages.forEach((msg: any, i: number) => {
        if (!Array.isArray(msg?.content)) return
        msg.content.forEach((part: any, j: number) => {
          if (part?.type !== "tool_use" || (part.input && typeof part.input === "object" && !Array.isArray(part.input)))
            return
          problemas.push(`messages[${i}].content[${j}].input no es un objeto`)
          if (reparar) part.input = JSON.parse(aTextoJson(part.input))
        })
      })
      return problemas
    },
  }

  export const FORMATOS: Formato[] = [responses, chat, anthropic]

  const formatoDe = (url: string) => FORMATOS.find((f) => f.url.test(url.split("#")[0]))

  /** Lista lo que el proveedor rechazaría, sin cambiar el cuerpo. */
  export function validar(body: Body, url = "https://api.openai.com/v1/responses"): string[] {
    const f = formatoDe(url)
    return f ? f.revisar(structuredClone(body), false) : []
  }

  /** Para el fetch del proveedor: si no hay nada que arreglar, el cuerpo sale tal cual (mismo texto). */
  export function repararPeticion(url: string, body: unknown): { body: unknown; problemas: string[] } {
    if (typeof body !== "string") return { body, problemas: [] }
    const f = formatoDe(url)
    if (!f) return { body, problemas: [] }
    let parsed: unknown
    try {
      parsed = JSON.parse(body)
    } catch {
      return { body, problemas: [] }
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { body, problemas: [] }
    const problemas = f.revisar(parsed as Body, true)
    return problemas.length === 0 ? { body, problemas } : { body: JSON.stringify(parsed), problemas }
  }
}
