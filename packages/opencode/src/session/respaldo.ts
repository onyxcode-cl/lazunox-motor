// Lazunox (Ola 6, paquete 6.10, H13): respaldo de modelo gratuito.
//
// Cuando el modelo del turno cae (sobrecarga/5xx que ya agotó los reintentos) o su cuota gratuita se agota («Free usage
// exceeded»), el procesador reintenta UN solo paso con un modelo de respaldo. Reglas, todas comprobadas en CADA conmutación:
//  (a) todas las tarifas declaradas del respaldo son cero, incluida la caché y los tramos de contexto;
//  (b) del mismo proveedor, o de otro solo si la persona lo consintió (`respaldo.otro_proveedor: true`): el texto de la
//      conversación saldría hacia otro servicio;
//  (c) la lista se lee SOLO de la configuración GLOBAL (`Config.getGlobal`) y de la config en línea que la app pone en el entorno
//      del proceso (`OPENCODE_CONFIG_CONTENT`, lazunox.15), jamás del `opencode.json` del proyecto: un repositorio hostil no
//      controla ni el archivo global ni el entorno, así que no puede redirigir la conversación a su servidor;
//  (d) si un respaldo rechaza el paso por cuota antes de emitir contenido, se prueba el siguiente de la lista.
//      Solo se recuerda y anuncia al que respondió. Un único servicio alternativo por turno.
//  (e) nunca conmuta DESDE un modelo de pago (ni hacia uno, regla a): si el modelo del turno no es de tarifa cero verificada, no hay respaldo.
// Apagado en el motor por defecto (sin `respaldo` no hace nada) y con el interruptor `LAZUNOX_RESPALDO=0`. La app lo enciende por defecto
// escribiendo en la config en línea `respaldo: { automatico: true, preferencia: [ids…] }` (F8, motor-respaldo): entonces la lista sale del
// CATÁLOGO cargado (modelos gratuitos verificados, con herramientas, vigentes y del MISMO proveedor que el modelo del turno), ordenada por la
// `preferencia` que manda la app (ids de modelo; los no nombrados van después, en el orden del catálogo). Sin nombres fijos aquí. Una lista
// explícita (`modelos`, en línea o global) manda sobre el modo automático.
// No cambia permisos ni reglas: solo cambia el modelo con el que se llama.
import { Effect } from "effect"
import { parse as parseJsonc, type ParseError } from "jsonc-parser"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import type { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import type { Config } from "@/config/config"
import type { Provider } from "@/provider/provider"
import { modeloGratis } from "@/provider/free"
import { SessionRetry } from "./retry"

/** Modelos de una lista explícita, y respaldos lentos (caídos o sin respuesta) que se esperan en un mismo turno. */
export const MAX_MODELOS = 3
/** Modo automático: rechazar por cuota es inmediato y no gasta ninguno de esos intentos, así que la lista puede ser más larga. */
export const MAX_AUTOMATICOS = 12
export const PREFERENCIA_MAX = 32
export const activo = (env: NodeJS.ProcessEnv = process.env) => env.LAZUNOX_RESPALDO !== "0"

/**
 * Espera máxima hasta el PRIMER evento con contenido de un intento (texto, razonamiento o inicio de una llamada a herramienta) cuando hay
 * respaldo disponible. Pasado ese tiempo sin nada, el intento se da por «sin respuesta» y se pasa al respaldo sin reintentar el mismo modelo.
 * 240 s: por encima de lo que tardó el modelo más lento que sí entregó en el banco (primera operación a ~240 s, nemotron-super-vl, con
 * texto/razonamiento probablemente antes) y por debajo del tope que ya existía (300 s sin bytes del flujo SSE, `chunkTimeout`, que un
 * proveedor que solo manda comentarios «keepalive» nunca dispara). Solo vigila ANTES de la primera señal del paso: una herramienta o un
 * render largos ocurren después y no cuentan. `LAZUNOX_RESPALDO_ESPERA_S` (1–900) lo cambia, solo para pruebas y sondas.
 */
export const ESPERA_PRIMERA_RESPUESTA_MS = 240_000
export function esperaPrimeraRespuesta(env: NodeJS.ProcessEnv = process.env) {
  const s = Number(env.LAZUNOX_RESPALDO_ESPERA_S)
  return Number.isFinite(s) && s >= 1 && s <= 900 ? Math.round(s * 1000) : ESPERA_PRIMERA_RESPUESTA_MS
}
/** Código en `metadata.code` del error «sin respuesta» (no es reintentable: el procesador pasa al respaldo). */
export const SIN_RESPUESTA = "LazunoxSinRespuesta"
export const errorSinRespuesta = (ms: number) =>
  new SessionV1.APIError({
    message: `El modelo no empezó a responder en ${Math.round(ms / 1000)} s.`,
    isRetryable: false,
    metadata: { code: SIN_RESPUESTA },
  }).toObject()

export type Motivo = "cuota" | "sobrecarga" | "sin-respuesta"
export type Ajustes = {
  modelos: { providerID: string; modelID: string }[]
  otroProveedor: boolean
  /** Modo automático (lo escribe la app por defecto): la lista sale del catálogo, mismo proveedor, en este orden de preferencia. */
  automatico?: { preferencia: string[] }
}
type ModeloRef = Pick<Provider.Model, "id" | "providerID">
type ContextoRespaldo = { captura?: boolean; vigente?: string }

/**
 * Lazunox (lazunox.15): la clave `respaldo` de la config en línea (`OPENCODE_CONFIG_CONTENT`), que la app pone en el entorno del
 * motor porque no puede escribir en `~/.config/opencode`. Es solo el entorno del proceso: nunca el `opencode.json` del proyecto.
 * JSON (con comentarios y coma final tolerados) con CUALQUIER error de sintaxis, o sin `respaldo` válido devuelve `undefined`. No expande `{env:…}` ni `{file:…}`.
 */
export function respaldoEnLinea(env: NodeJS.ProcessEnv): ConfigV1.Info["respaldo"] | undefined {
  const texto = env.OPENCODE_CONFIG_CONTENT
  if (!texto) return undefined
  try {
    const errores: ParseError[] = []
    const valor = parseJsonc(texto, errores, { allowTrailingComma: true }) as unknown
    // Falla cerrado: un JSON truncado o con basura al final no se aprovecha a medias.
    if (errores.length > 0) return undefined
    if (!valor || typeof valor !== "object" || Array.isArray(valor)) return undefined
    const r = (valor as { respaldo?: unknown }).respaldo
    if (!r || typeof r !== "object" || Array.isArray(r)) return undefined
    return r as ConfigV1.Info["respaldo"]
  } catch {
    return undefined
  }
}

/**
 * Lista de respaldo (hasta 3, sin repetidos). Sin ella, `undefined` (apagado). Con `env`, la config en línea manda sobre la
 * global (igual que en la fusión del motor) si trae una lista utilizable; `otro_proveedor` se toma de la MISMA fuente que la lista.
 */
export function leer(global: ConfigV1.Info | undefined, env?: NodeJS.ProcessEnv): Ajustes | undefined {
  const fuente = env ? respaldoEnLinea(env) : undefined
  return leerDe(fuente) ?? leerDe(global?.respaldo) ?? automaticoDe(fuente)
}

/** `automatico: true` (solo en línea; el esquema de la config global no lo conoce). `preferencia`: ids de modelo, sin proveedor. */
function automaticoDe(fuente: ConfigV1.Info["respaldo"] | undefined): Ajustes | undefined {
  const r = fuente as Record<string, unknown> | undefined
  if (r?.automatico !== true) return undefined
  const bruto = Array.isArray(r.preferencia) ? r.preferencia : []
  const preferencia = [
    ...new Set(bruto.filter((v): v is string => typeof v === "string" && v.length > 0 && v.length <= 200)),
  ].slice(0, PREFERENCIA_MAX)
  return { modelos: [], otroProveedor: false, automatico: { preferencia } }
}

/** Candidatos del modo automático: gratis verificados, con herramientas, vigentes, del mismo proveedor y distintos del actual. */
export function automaticos(
  actual: ModeloRef,
  catalogo: Record<string, Provider.Model> | undefined,
  preferencia: string[],
  contexto?: ContextoRespaldo,
) {
  const orden = (id: string) => {
    const i = preferencia.indexOf(id)
    return i < 0 ? Number.MAX_SAFE_INTEGER : i
  }
  return Object.values(catalogo ?? {})
    .map((m, i) => ({
      m,
      i,
      vigente: Number(contexto?.vigente === `${m.providerID}/${m.id}`),
      vision: Number(contexto?.captura === true && m.capabilities.input.image === true),
    }))
    .filter(
      ({ m }) =>
        m.providerID === actual.providerID &&
        m.id !== actual.id &&
        m.status !== "deprecated" &&
        m.capabilities.toolcall &&
        modeloGratis(m),
    )
    .sort((a, b) => b.vigente - a.vigente || b.vision - a.vision || orden(a.m.id) - orden(b.m.id) || a.i - b.i)
    .slice(0, MAX_AUTOMATICOS)
    .map(({ m }) => ({ providerID: String(m.providerID), modelID: String(m.id) }))
}

const HERRAMIENTAS_CAPTURA = new Set([
  "computer_screenshot",
  "computer_app_screenshot",
  "computer_zoom",
  "computer_batch",
  "computer_left_click",
  "computer_right_click",
  "computer_double_click",
  "computer_mouse_move",
  "computer_drag",
  "computer_scroll",
  "computer_type_text",
  "computer_key",
  "computer_open_application",
  "computer_wait",
  "computer_app_press",
  "computer_app_menu",
  "computer_app_set_value",
  "computer_app_insert_text",
  "computer_app_action",
])

/** Solo una imagen de herramienta de escritorio completada en el historial que acompaña a la petición. */
export function hayCapturaControl(historial?: readonly SessionV1.WithParts[]) {
  return (
    historial?.some((msg) => {
      if (msg.info.role !== "assistant" || msg.info.error) return false
      return msg.parts.some((p) => {
        if (p.type !== "tool" || p.metadata?.providerExecuted || p.state.status !== "completed" || p.state.time.compacted)
          return false
        if (p.state.metadata?.interrupted || p.state.metadata?.running) return false
        const herramienta = p.tool === "mcp_call" ? p.state.input.tool : p.tool
        if (typeof herramienta !== "string" || !HERRAMIENTAS_CAPTURA.has(herramienta)) return false
        return p.state.attachments?.some((file) => {
          if (!file.mime.startsWith("image/") || !file.url.startsWith("data:image/")) return false
          const coma = file.url.indexOf(",")
          return coma >= 0 && coma < file.url.length - 1
        })
      })
    }) ?? false
  )
}

function leerDe(fuente: ConfigV1.Info["respaldo"] | undefined): Ajustes | undefined {
  const bruto = fuente?.modelos
  if (!Array.isArray(bruto)) return undefined
  const modelos: Ajustes["modelos"] = []
  for (const valor of bruto) {
    if (typeof valor !== "string") continue
    const i = valor.indexOf("/")
    if (i <= 0 || i === valor.length - 1) continue
    const ref = { providerID: valor.slice(0, i).trim(), modelID: valor.slice(i + 1).trim() }
    if (!ref.providerID || !ref.modelID) continue
    if (modelos.some((m) => m.providerID === ref.providerID && m.modelID === ref.modelID)) continue
    modelos.push(ref)
    if (modelos.length >= MAX_MODELOS) break
  }
  if (!modelos.length) return undefined
  return { modelos, otroProveedor: fuente?.otro_proveedor === true }
}

/** Por qué falló el modelo: «cuota» (límite gratuito/de uso agotado), «sobrecarga» (5xx, saturado, red) o `undefined` (no aplica). */
export function motivoDe(error: SessionRetry.Err, provider: string): Motivo | undefined {
  if (esSinRespuesta(error)) return "sin-respuesta"
  if (SessionRetry.isQuota(error)) return "cuota"
  const r = SessionRetry.retryable(error, provider)
  if (!r) return undefined
  if (r.action) return "cuota"
  if (/free usage exceeded|FreeUsageLimitError/i.test(r.message)) return "cuota"
  return "sobrecarga"
}

export const esCuota = (error: SessionRetry.Err, provider: string) => motivoDe(error, provider) === "cuota"

/**
 * «Sin respuesta»: el vigía del procesador no vio ningún contenido a tiempo, o la capa de red ya cortó por falta de cabeceras o de bytes
 * del flujo (`HeaderTimeoutError`, «SSE read timed out»: 300 s sin nada). Con respaldo disponible no se reintenta el mismo modelo (cada
 * reintento costaría otros minutos de espera): se pasa al siguiente.
 */
export function esSinRespuesta(error: SessionRetry.Err) {
  if (!SessionV1.APIError.isInstance(error)) return false
  const code = error.data.metadata?.code
  if (code === SIN_RESPUESTA || code === "HeaderTimeoutError") return true
  return code === "ResponseStreamError" && /SSE read timed out/i.test(error.data.message)
}

/** Qué pasa al acabar en error con el respaldo encendido: se probaron respaldos y fallaron, o no había ninguno utilizable. */
export type Estado = "agotado" | "sin-candidatos"
/** Marca el error final (solo `APIError`) para que la app diga lo que realmente pasó. No cambia mensaje, estado ni acción. */
export function marcar(error: SessionRetry.Err, estado: Estado, probados: ModeloRef[]): SessionRetry.Err {
  if (!SessionV1.APIError.isInstance(error)) return error
  return new SessionV1.APIError({
    ...error.data,
    metadata: {
      ...error.data.metadata,
      lazunox_respaldo: estado,
      ...(probados.length ? { lazunox_respaldo_modelos: probados.map((m) => `${m.providerID}/${m.id}`).join(", ") } : {}),
    },
  }).toObject()
}

export type Veredicto = { ok: true } | { ok: false; razon: "pago" | "otro-proveedor" | "mismo-modelo" }

/** Reglas (a) y (b). Se comprueba en cada conmutación, no solo al leer la configuración. */
export function admitido(input: { candidato: Provider.Model; actual: ModeloRef; ajustes: Ajustes }): Veredicto {
  const { candidato, actual, ajustes } = input
  if (candidato.providerID === actual.providerID && candidato.id === actual.id)
    return { ok: false, razon: "mismo-modelo" }
  if (!modeloGratis(candidato)) return { ok: false, razon: "pago" }
  if (candidato.providerID !== actual.providerID && !ajustes.otroProveedor)
    return { ok: false, razon: "otro-proveedor" }
  return { ok: true }
}

/** `configurado`: el respaldo está encendido para este modelo (aunque no quede ningún candidato válido). */
export type Candidatos = { modelos: Provider.Model[]; otroProveedor: boolean; configurado: boolean }
const VACIO: Candidatos = { modelos: [], otroProveedor: false, configurado: false }

/**
 * Resolutor para el procesador: lee SOLO la configuración global y la config en línea del entorno, y devuelve, en orden, los respaldos válidos para `actual`.
 * Un modelo que no existe, no está conectado, es de pago o es de otro proveedor sin consentimiento se omite.
 */
export function resolutor(deps: {
  config: Pick<Config.Interface, "getGlobal">
  provider: Pick<Provider.Interface, "getModel" | "list">
}) {
  return (actual: Provider.Model, contexto?: ContextoRespaldo): Effect.Effect<Candidatos> =>
    Effect.gen(function* () {
      if (!activo()) return VACIO
      // (e) nunca desde un modelo de pago (o de tarifa sin verificar).
      if (!modeloGratis(actual)) return VACIO
      const ajustes = leer(yield* deps.config.getGlobal(), process.env)
      if (!ajustes) return VACIO
      const refs = ajustes.automatico
        ? automaticos(actual, (yield* deps.provider.list())[actual.providerID]?.models, ajustes.automatico.preferencia, contexto)
        : ajustes.modelos
      const salida: Provider.Model[] = []
      for (const ref of refs) {
        const modelo = yield* deps.provider
          .getModel(ProviderV2.ID.make(ref.providerID), ModelV2.ID.make(ref.modelID))
          .pipe(Effect.orElseSucceed(() => undefined))
        if (!modelo) continue
        if (admitido({ candidato: modelo, actual, ajustes }).ok) salida.push(modelo)
      }
      return { modelos: salida, otroProveedor: ajustes.otroProveedor, configurado: true }
    }).pipe(Effect.orElseSucceed(() => VACIO))
}

/** Candidatos ya validados y con `otro_proveedor` aplicado: el procesador los vuelve a comprobar con `admitir`. */
export type Resolutor = ReturnType<typeof resolutor>

/** Segunda comprobación en el momento de conmutar (defensa en profundidad): coste cero de los DOS modelos y, si cambia de proveedor, consentimiento. */
export function admitir(candidato: Provider.Model, actual: Provider.Model, otroProveedor: boolean): boolean {
  return modeloGratis(actual) && admitido({ candidato, actual, ajustes: { modelos: [], otroProveedor } }).ok
}

// Los pasos siguientes del mismo turno siguen con el único respaldo que respondió.
const vigentes = new Map<string, string>()
const VIGENTES_MAX = 256
const clave = (sessionID: string, userID: string) => `${sessionID}:${userID}`
export const modeloVigente = (sessionID: string, userID: string) => vigentes.get(clave(sessionID, userID))
export function recordar(sessionID: string, userID: string, modelo: ModeloRef) {
  if (vigentes.size >= VIGENTES_MAX) vigentes.delete(vigentes.keys().next().value as string)
  vigentes.set(clave(sessionID, userID), `${modelo.providerID}/${modelo.id}`)
}
// Se guarda solo la hora de reintento de un respaldo. Aislar por sesión evita que la cuota de una
// cuenta afecte a otra. No aplaza el modelo elegido explícitamente ni inicia peticiones en segundo plano.
const pausas = new Map<string, number>()
const idPausa = (sessionID: string, modelo: ModeloRef) => JSON.stringify([sessionID, modelo.providerID, modelo.id])

export function pausar(sessionID: string, modelo: ModeloRef, error: SessionRetry.Err, now = Date.now()) {
  const ms = SessionRetry.quotaDelay(error, now)
  if (!ms) return
  const key = idPausa(sessionID, modelo)
  if (pausas.size >= VIGENTES_MAX && !pausas.has(key)) pausas.delete(pausas.keys().next().value as string)
  pausas.set(key, now + ms)
}

export function enPausa(sessionID: string, modelo: ModeloRef, now = Date.now()) {
  const key = idPausa(sessionID, modelo)
  const hasta = pausas.get(key)
  if (hasta === undefined) return false
  if (now < hasta) return true
  pausas.delete(key)
  return false
}

export function olvidar() {
  vigentes.clear()
  pausas.clear()
}

export const textoAviso = (de: ModeloRef, a: ModeloRef) =>
  `El modelo ${de.providerID}/${de.id} no respondió; este turno se hizo con ${a.providerID}/${a.id}.`
