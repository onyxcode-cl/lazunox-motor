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
