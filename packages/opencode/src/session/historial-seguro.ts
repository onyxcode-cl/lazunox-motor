import { APICallError } from "ai"
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3Message,
  LanguageModelV3Middleware,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3ToolResultOutput,
} from "@ai-sdk/provider"

// Lazunox: capa común que revisa el historial justo antes de enviarlo a CUALQUIER proveedor (OpenAI Responses y Chat,
// Anthropic, DeepSeek, compatibles con OpenAI…). Trabaja sobre el prompt del AI SDK (LanguageModelV3Prompt), que es igual
// para todos, así que sirve para cualquier herramienta, también las que se agreguen después.
//
// 1. Correctores: funciones puras que reciben el prompt y devuelven uno sano. Si no hay nada que corregir devuelven el
//    MISMO objeto (no se rompe el caché del proveedor). Para sumar un corrector basta con agregarlo a `CORRECTORES`.
// 2. Recuperación: si aun así el proveedor rechaza el historial con un 400 de formato, se reintenta UNA vez con las
//    llamadas a herramientas del historial pasadas a texto (válido en todos los proveedores). La sesión lo recuerda para
//    no volver a fallar, y el paso termina con `providerMetadata.lazunox.historialRecuperado` para que el procesador
//    deje un aviso visible.
// Nada de esto toca la base: lo guardado sigue igual y se corrige en cada envío.

export type Cambio = { corrector: string; detalle: string }
// Sirve igual para los mensajes del AI SDK (ModelMessage, antes de streamText) y para el prompt del proveedor
// (LanguageModelV3Prompt, en el middleware): las partes de herramientas tienen la misma forma en los dos.
type Msg = { role: string; content: any; providerOptions?: any }
type Prompt = readonly Msg[]
type Corrector = { nombre: string; aplicar: <T extends Prompt>(prompt: T, cambios: Cambio[]) => T }
type ToolCall = { type: "tool-call"; toolCallId: string; toolName: string; input: unknown; providerExecuted?: boolean }
type ToolResult = { type: "tool-result"; toolCallId: string; toolName: string; output: LanguageModelV3ToolResultOutput }

type Assistant = Extract<LanguageModelV3Message, { role: "assistant" }>

const partes = (msg: Msg | undefined): any[] => (msg && Array.isArray(msg.content) ? msg.content : [])

const esLlamadaCliente = (part: any): part is ToolCall => part?.type === "tool-call" && part.providerExecuted !== true

const esObjeto = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)

export const SIN_RESULTADO = "[La herramienta no devolvió resultado en este historial]"

// En historiales sanos se recorren todos los mensajes y sus partes sin copiar los arreglos.
function mapearSiCambia<T>(items: readonly T[], aplicar: (item: T, i: number) => T) {
  let copia: T[] | undefined
  items.forEach((item, i) => {
    const nuevo = aplicar(item, i)
    if (nuevo === item) return
    copia ??= items.slice()
    copia[i] = nuevo
  })
  return copia ?? items
}

// --- Corrector 1: argumentos. Siempre un objeto JSON (texto JSON válido al llegar al proveedor). ---
function argumentos<T extends Prompt>(prompt: T, cambios: Cambio[]): T {
  return mapearSiCambia(prompt, (msg) => {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) return msg
    const content = mapearSiCambia(partes(msg), (part) => {
      if (part?.type !== "tool-call" || esObjeto(part.input)) return part
      let input: Record<string, unknown> = {}
      if (typeof part.input === "string") {
        try {
          const parsed = JSON.parse(part.input)
          if (esObjeto(parsed)) input = parsed
        } catch {}
      }
      cambios.push({
        corrector: "argumentos",
        detalle: `${part.toolName} (${part.toolCallId}): ${typeof part.input === "string" ? "texto" : part.input === undefined ? "sin argumentos" : "argumentos no son objeto"}`,
      })
      return { ...part, input }
    })
    return content === msg.content ? msg : { ...msg, content }
  }) as T
}

// --- Corrector 2: ids. Toda llamada del cliente tiene id y no se repite; su resultado sigue a la llamada que le toca. ---
function ids<T extends Prompt>(prompt: T, cambios: Cambio[]): T {
  const vistos = new Set<string>()
  const sufijos = new Map<string, number>()
  const pendientes = new Map<string, string[]>()
  return mapearSiCambia(prompt, (msg, i) => {
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      const content = mapearSiCambia(partes(msg), (part, j) => {
        if (!esLlamadaCliente(part)) return part
        const original = typeof part.toolCallId === "string" ? part.toolCallId : ""
        const base = original || `lzx_${i}_${j}`
        let id = base
        // Los ids vistos nunca se liberan. Retomar el sufijo evita una búsqueda cuadrática si un proveedor repite un id.
        if (vistos.has(base)) {
          let n = sufijos.get(base) ?? 2
          while (vistos.has(`${base}_${n}`)) n++
          id = `${base}_${n}`
          sufijos.set(base, n + 1)
        }
        vistos.add(id)
        const cola = pendientes.get(original) ?? []
        cola.push(id)
        pendientes.set(original, cola)
        if (id === original) return part
        cambios.push({ corrector: "ids", detalle: `${part.toolName}: ${original ? `id repetido ${original}` : "sin id"} → ${id}` })
        return { ...part, toolCallId: id }
      })
      return content === msg.content ? msg : { ...msg, content }
    }
    if (msg.role === "tool" && Array.isArray(msg.content)) {
      const content = mapearSiCambia(partes(msg), (part) => {
        if (part?.type !== "tool-result") return part
        const original = typeof part.toolCallId === "string" ? part.toolCallId : ""
        const cola = pendientes.get(original)
        const id = cola?.shift()
        if (cola?.length === 0) pendientes.delete(original)
        if (id === undefined || id === original) return part
        return { ...part, toolCallId: id }
      })
      return content === msg.content ? msg : { ...msg, content }
    }
    return msg
  }) as T
}

// --- Corrector 3: pares. Cada llamada del cliente tiene su resultado justo después; sin resultados huérfanos ni repetidos. ---
function pares<T extends Prompt>(prompt: T, cambios: Cambio[]): T {
  if (paresSanos(prompt)) return prompt
  const resultados = new Map<string, ToolResult>()
  const llamadas = new Set<string>()
  for (const msg of prompt) {
    if (msg.role === "assistant") for (const p of partes(msg)) if (esLlamadaCliente(p)) llamadas.add(p.toolCallId)
    if (msg.role !== "tool") continue
    for (const p of partes(msg)) {
      if (p?.type !== "tool-result") continue
      if (!llamadas.has(p.toolCallId)) {
        cambios.push({ corrector: "pares", detalle: `resultado sin llamada: ${p.toolName} (${p.toolCallId})` })
        continue
      }
      if (resultados.has(p.toolCallId)) {
        cambios.push({ corrector: "pares", detalle: `resultado repetido: ${p.toolName} (${p.toolCallId})` })
        continue
      }
      resultados.set(p.toolCallId, p)
    }
  }
  const out: Msg[] = []
  prompt.forEach((msg, i) => {
    if (msg.role === "tool") {
      const resto = partes(msg).filter((p) => p?.type !== "tool-result")
      if (resto.length > 0) out.push({ ...msg, content: resto })
      return
    }
    out.push(msg)
    if (msg.role !== "assistant") return
    const propias = partes(msg).filter(esLlamadaCliente)
    if (propias.length === 0) return
    const siguiente = prompt[i + 1]
    out.push({
      role: "tool",
      content: propias.map((call): ToolResult => {
        const r = resultados.get(call.toolCallId)
        if (r) return r.toolName === call.toolName ? r : { ...r, toolName: call.toolName }
        cambios.push({ corrector: "pares", detalle: `llamada sin resultado: ${call.toolName} (${call.toolCallId})` })
        return {
          type: "tool-result",
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          output: { type: "error-text", value: SIN_RESULTADO },
        }
      }),
      ...(siguiente?.role === "tool" && siguiente.providerOptions ? { providerOptions: siguiente.providerOptions } : {}),
    })
  })
  return out as unknown as T
}

function paresSanos(prompt: Prompt) {
  const pendientes = new Set<string>()
  for (const msg of prompt) {
    if (msg.role === "tool") {
      for (const p of partes(msg)) {
        if (p?.type === "tool-result" && !pendientes.delete(p.toolCallId)) return false
      }
    }
    // Toda llamada del mensaje anterior debe tener exactamente un resultado aquí, en cualquier orden.
    if (pendientes.size > 0) return false
    if (msg.role !== "assistant") continue
    for (const p of partes(msg)) {
      if (!esLlamadaCliente(p)) continue
      if (pendientes.has(p.toolCallId)) return false
      pendientes.add(p.toolCallId)
    }
  }
  return pendientes.size === 0
}

// Orden: primero argumentos e ids (los pares dependen de ids únicos).
export const CORRECTORES: Corrector[] = [
  { nombre: "argumentos", aplicar: argumentos },
  { nombre: "ids", aplicar: ids },
  { nombre: "pares", aplicar: pares },
]

export function normalizar<T extends Prompt>(prompt: T, correctores = CORRECTORES) {
  const cambios: Cambio[] = []
  let out: T = prompt
  for (const c of correctores) out = c.aplicar(out, cambios)
  return { prompt: out, cambios }
}

// --- Recuperación ---------------------------------------------------------------------------------------------------

const TOPE_ARGS = 2_000
const TOPE_SALIDA = 8_000
const recorta = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}… [recortado]` : s)

function textoDeSalida(output: LanguageModelV3ToolResultOutput): string {
  switch (output.type) {
    case "text":
    case "error-text":
      return output.value
    case "json":
    case "error-json":
      return JSON.stringify(output.value) ?? ""
    case "execution-denied":
      return `[denegada${output.reason ? `: ${output.reason}` : ""}]`
    case "content":
      return output.value.map((p) => (p.type === "text" ? p.text : `[${p.type}]`)).join("\n")
  }
  return ""
}

/** Ids de todas las llamadas y resultados del historial (las que se pasan a texto en la recuperación). */
export function idsDeHerramientas(prompt: LanguageModelV3Prompt) {
  const out = new Set<string>()
  for (const msg of prompt) {
    if (msg.role !== "assistant" && msg.role !== "tool") continue
    for (const p of msg.content) if (p.type === "tool-call" || p.type === "tool-result") out.add(p.toolCallId)
  }
  return out
}

/**
 * Pasa a texto las llamadas y resultados cuyos ids están en `ids`. El modelo sigue viendo qué se hizo y qué salió, pero
 * sin la estructura de herramientas que el proveedor rechazó. Un historial solo con texto es válido en todos los proveedores.
 */
export function aTexto(prompt: LanguageModelV3Prompt, ids: Set<string>): LanguageModelV3Prompt {
  if (ids.size === 0) return prompt
  const out: LanguageModelV3Prompt = []
  for (const msg of prompt) {
    if (msg.role === "assistant") {
      const content = msg.content.flatMap((p): Assistant["content"] => {
        if (p.type === "tool-call" && ids.has(p.toolCallId))
          return [
            {
              type: "text",
              text: `[Llamada a la herramienta ${p.toolName} con ${recorta(JSON.stringify(p.input) ?? "{}", TOPE_ARGS)}]`,
            },
          ]
        if (p.type === "tool-result" && ids.has(p.toolCallId))
          return [{ type: "text", text: `[Resultado de ${p.toolName}: ${recorta(textoDeSalida(p.output), TOPE_SALIDA)}]` }]
        return [p]
      })
      out.push({ ...msg, content })
      continue
    }
    if (msg.role === "tool") {
      const texto: string[] = []
      const resto = msg.content.filter((p) => {
        if (p.type !== "tool-result" || !ids.has(p.toolCallId)) return true
        texto.push(`[Resultado de ${p.toolName}: ${recorta(textoDeSalida(p.output), TOPE_SALIDA)}]`)
        return false
      })
      if (resto.length > 0) out.push({ ...msg, content: resto })
      if (texto.length > 0) out.push({ role: "user", content: [{ type: "text", text: texto.join("\n\n") }] })
      continue
    }
    out.push(msg)
  }
  return out
}

const RE_HERRAMIENTAS =
  /tool|function_call|function\.arguments|arguments|call_id|input\[\d+\]|messages[.[]\d+|tool_use|tool_result|role.{0,3}tool/i
const RE_NO_ES_FORMATO =
  /context[_ ]length|context window|too long|too many tokens|maximum context|max_tokens|rate.?limit|quota|content.?(policy|filter)|safety/i

/** 400/422 del proveedor que apunta a la forma del historial (no a contexto lleno, cuota o filtros). */
export function esErrorDeFormato(error: unknown) {
  if (!APICallError.isInstance(error)) return false
  if (error.statusCode !== 400 && error.statusCode !== 422) return false
  const texto = `${error.message ?? ""} ${error.responseBody ?? ""}`
  return RE_HERRAMIENTAS.test(texto) && !RE_NO_ES_FORMATO.test(texto)
}

// Sesiones que ya necesitaron la recuperación: sus llamadas viejas se mandan como texto desde el primer intento, para no
// pagar un 400 en cada turno. En memoria (si el motor se reinicia, el primer envío vuelve a recuperarse solo).
const TOPE_SESIONES = 500
const recordadas = new Map<string, Set<string>>()

function recordar(sesion: string, ids: Set<string>) {
  const prev = recordadas.get(sesion)
  recordadas.delete(sesion)
  recordadas.set(sesion, prev ? new Set([...prev, ...ids]) : ids)
  while (recordadas.size > TOPE_SESIONES) recordadas.delete(recordadas.keys().next().value!)
}

export function olvidar(sesion?: string) {
  if (sesion === undefined) recordadas.clear()
  else recordadas.delete(sesion)
}

export type Recuperacion = { partes: number; error: string }

export function middleware(opts: {
  sessionID?: string
  alCorregir?: (cambios: Cambio[]) => void
  alRecuperar?: (info: Recuperacion) => void
} = {}): LanguageModelV3Middleware {
  const preparar = (params: LanguageModelV3CallOptions) => {
    const { prompt, cambios } = normalizar(params.prompt)
    if (cambios.length > 0) opts.alCorregir?.(cambios)
    const viejas = opts.sessionID ? recordadas.get(opts.sessionID) : undefined
    const final = viejas ? aTexto(prompt, viejas) : prompt
    return final === params.prompt ? params : { ...params, prompt: final }
  }

  const reintento = (params: LanguageModelV3CallOptions, error: unknown) => {
    if (!esErrorDeFormato(error)) return undefined
    const ids = idsDeHerramientas(params.prompt)
    if (ids.size === 0) return undefined
    if (opts.sessionID) recordar(opts.sessionID, ids)
    const info: Recuperacion = {
      partes: ids.size,
      error: APICallError.isInstance(error) ? error.message.slice(0, 300) : String(error),
    }
    opts.alRecuperar?.(info)
    return { params: { ...params, prompt: aTexto(params.prompt, ids) }, info }
  }

  return {
    specificationVersion: "v3",
    async transformParams({ params }) {
      return preparar(params)
    },
    async wrapGenerate({ doGenerate, params, model }) {
      try {
        return await doGenerate()
      } catch (error) {
        const r = reintento(params, error)
        if (!r) throw error
        const result = await model.doGenerate(r.params)
        return {
          ...result,
          providerMetadata: { ...result.providerMetadata, lazunox: { historialRecuperado: r.info } },
        }
      }
    },
    async wrapStream({ doStream, params, model }) {
      try {
        return await doStream()
      } catch (error) {
        const r = reintento(params, error)
        if (!r) throw error
        const result = await model.doStream(r.params)
        return {
          ...result,
          stream: result.stream.pipeThrough(
            new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
              transform(chunk, ctrl) {
                if (chunk.type !== "finish") return ctrl.enqueue(chunk)
                ctrl.enqueue({
                  ...chunk,
                  providerMetadata: { ...chunk.providerMetadata, lazunox: { historialRecuperado: r.info } },
                })
              },
            }),
          ),
        }
      }
    },
  }
}

export function recuperacionDe(metadata: unknown): Recuperacion | undefined {
  if (!esObjeto(metadata) || !esObjeto(metadata.lazunox)) return undefined
  const r = metadata.lazunox.historialRecuperado
  return esObjeto(r) && typeof r.partes === "number" ? (r as Recuperacion) : undefined
}

export function textoAviso(r: Recuperacion) {
  return `Aviso: el proveedor rechazó el formato del historial de este chat. Se reenvió con ${r.partes} ${r.partes === 1 ? "llamada a herramienta pasada" : "llamadas a herramientas pasadas"} a texto y el chat sigue funcionando.`
}

export * as HistorialSeguro from "./historial-seguro"
