import { Config } from "@/config/config"
import { Provider } from "@/provider/provider"
import * as InstanceState from "@/effect/instance-state"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { Effect, Option } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../api"
import { markInstanceForDisposal } from "../lifecycle"

/** Con la tarifa caducada se pide renovarla sin hacer esperar a la lista: al terminar, el motor avisa con `models-dev.refreshed`. */
export const listaPublica = Effect.fnUntraced(function* (providers: Record<string, Provider.Info>) {
  const catalogo = yield* ModelsDev.Service
  const vigente = yield* catalogo.verified().pipe(Effect.timeoutOption("250 millis"))
  return Provider.toPublicList(providers, yield* catalogo.current(), Option.getOrUndefined(vigente) !== undefined)
})

export const configHandlers = HttpApiBuilder.group(InstanceHttpApi, "config", (handlers) =>
  Effect.gen(function* () {
    const providerSvc = yield* Provider.Service
    const configSvc = yield* Config.Service

    const get = Effect.fn("ConfigHttpApi.get")(function* () {
      return yield* configSvc.get()
    })

    const update = Effect.fn("ConfigHttpApi.update")(function* (ctx) {
      yield* configSvc.update(ctx.payload)
      yield* markInstanceForDisposal(yield* InstanceState.context)
      return ctx.payload
    })

    const providers = Effect.fn("ConfigHttpApi.providers")(function* () {
      const providers = yield* providerSvc.list()
      return {
        providers: yield* listaPublica(providers),
        default: Provider.defaultModelIDs(providers),
      }
    })

    return handlers.handle("get", get).handle("update", update).handle("providers", providers)
  }),
)
