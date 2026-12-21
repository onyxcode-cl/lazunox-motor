import { isDeepStrictEqual } from "node:util"
import { Option, Schema } from "effect"
import { isRecord } from "@/util/record"
import { rutaGratis } from "./free"
import type { Provider } from "./provider"

export const cabecerasOpenRouter = Object.freeze({
  "HTTP-Referer": "https://github.com/onyxcode-cl/lazunox-motor",
  "X-Title": "opencode",
})

const json = Schema.decodeUnknownOption(Schema.UnknownFromJsonString)

/** Solo el proceso de Tareas aislado recibe este par de valores de la app, antes de cargar proyectos.
 * La dirección contiene el token del proxy. Nunca se registra ni se consulta de nuevo el entorno. */
function proxyOverdrive(env: NodeJS.ProcessEnv) {
  if (!env.LAZUNOX_TASKS_FOLDER?.startsWith("/") || env.OPENCODE_DISABLE_PROJECT_CONFIG !== "1") return
  const auth = Option.getOrUndefined(json(env.OPENCODE_AUTH_CONTENT))
  if (!isRecord(auth) || !Object.hasOwn(auth, "openrouter") || !isRecord(auth.openrouter)) return
  for (const entry of Object.values(auth)) {
    if (!isRecord(entry) || entry.type !== "api" || Object.keys(entry).length !== 2) return
    if (typeof entry.key !== "string" || !/^sandboxed-placeholder-[0-9a-f]{16}$/.test(entry.key)) return
  }
  const config = Option.getOrUndefined(json(env.OPENCODE_CONFIG_CONTENT))
  if (!isRecord(config) || !isRecord(config.provider) || !isRecord(config.provider.openrouter)) return
  const options = config.provider.openrouter.options
  if (!isRecord(options) || typeof options.baseURL !== "string") return
  const baseURL = options.baseURL
  if (!isDeepStrictEqual(config.provider.openrouter, { options: { baseURL } })) return
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})\/[A-Za-z0-9_-]{32}$/.exec(baseURL)
  if (!match || Number(match[1]) < 1024 || Number(match[1]) > 65535) return
  return { key: auth.openrouter.key, options: { baseURL, headers: cabecerasOpenRouter } }
}

/** La excepción es solo para el proveedor. Los parámetros del modelo y del agente siguen sin poder
 * seleccionar un proxy, ni siquiera si conocen la dirección correcta. */
export function rutaProveedorGratis(env: NodeJS.ProcessEnv) {
  const aislado = env.OPENCODE_SERVER_USERNAME === "tasks" && env.LAZUNOX_FULL_ACCESS === undefined
  const proxy = aislado ? proxyOverdrive(env) : undefined
  return (model: Provider.Model, provider: Pick<Provider.Info, "id" | "key" | "source" | "options">) => {
    if (!aislado || model.providerID !== "openrouter") return rutaGratis(model, provider.options)
    return (
      !!proxy &&
      provider.id === "openrouter" &&
      provider.source === "config" &&
      provider.key === proxy.key &&
      isDeepStrictEqual(provider.options, proxy.options) &&
      !Object.keys(model.headers).length &&
      !Object.keys(model.options).length &&
      rutaGratis(model)
    )
  }
}
