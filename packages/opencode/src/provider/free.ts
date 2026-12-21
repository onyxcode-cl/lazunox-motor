import type { Provider } from "./provider"

type Cost = Provider.Model["cost"]

function zero(rate: Pick<Cost, "input" | "output" | "cache">) {
  return rate.input === 0 && rate.output === 0 && rate.cache?.read === 0 && rate.cache.write === 0
}

/** Una tarifa omitida se normaliza a ceros para calcular el uso. No habilita un cambio automático de modelo. */
export function isFree(cost: Cost | undefined): boolean {
  if (!cost || cost.unverified || !zero(cost)) return false
  if (cost.experimentalOver200K && !zero(cost.experimentalOver200K)) return false
  return cost.tiers?.every(zero) ?? true
}

type Tarifa = Pick<Provider.Model, "providerID" | "cost">

/** Para selecciones automáticas, una sesión gratuita se mantiene en el mismo proveedor y sin cargos. */
export function admiteAuxiliar(parent: Tarifa, candidate: Provider.Model | undefined): boolean {
  return !isFree(parent.cost) || (candidate?.providerID === parent.providerID && modeloGratis(candidate))
}

/** OpenRouter puede anunciar una tarifa base cero para un selector que enruta a modelos de pago.
 * Su SDK admite cambiar el destino tanto al configurar el proveedor como al preparar una llamada. */
export function rutaGratis(model: Provider.Model, options?: Record<string, unknown>) {
  if (model.providerID !== "openrouter") return true
  if (model.id !== "openrouter/free" && !/^[\w.-]+(?:\/[\w.-]+)*:free$/.test(model.id)) return false
  if (model.api?.id !== model.id || model.api.npm !== "@openrouter/ai-sdk-provider") return false
  const endpoint = "https://openrouter.ai/api/v1"
  if (![model.api.url, options?.baseURL].every((url) => !url || url === endpoint || url === endpoint + "/")) return false
  return !options || !["model", "models", "extraBody", "plugins", "web_search_options"].some((key) => options[key] !== undefined)
}

export function modeloGratis(model: Provider.Model) {
  return isFree(model.cost) && rutaGratis(model, model.options)
}

/** El catálogo original se conserva separado de las personalizaciones del proyecto. Verificar
 * también el identificador real de la API impide que un alias o una tarifa local oculten un cobro. */
export function destinoGratis(
  model: Provider.Model,
  current: Provider.Model | undefined,
  catalog: Record<string, Provider.Model> | undefined,
) {
  if (!current || current.status === "deprecated" || !modeloGratis(current) || !modeloGratis(model)) return false
  if (current.api.id !== model.api.id || current.api.npm !== model.api.npm || current.api.url !== model.api.url)
    return false
  if (!catalog) return true
  const ref = catalog[model.id]
  const api = catalog[model.api.id]
  if (ref && !isFree(ref.cost)) return false
  return api ? isFree(api.cost) : ref?.api.id === model.api.id
}
