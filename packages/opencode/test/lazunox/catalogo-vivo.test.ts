import { describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Effect, Layer } from "effect"
import { Env } from "@/env"
import { Plugin } from "@/plugin"
import { Provider } from "@/provider/provider"
import * as Respaldo from "@/session/respaldo"
import { testEffect } from "../lib/effect"

// El catálogo cambia con el motor en marcha. En la misma carpeta, la lista, el modelo y la barrera de «solo gratis» usan el mismo precio.
type Tarifa = { input: number; output: number } | null | undefined
const GRATIS = { input: 0, output: 0 }
const PAGO = { input: 3, output: 15 }
const catalogo = (cambia: Tarifa, api = "https://simulado.invalid/v1") =>
  ({
    simulado: {
      id: "simulado",
      name: "Simulado",
      env: ["SIMULADO_CLAVE"],
      npm: "@ai-sdk/openai-compatible",
      api,
      models: Object.fromEntries(
        Object.entries({ fijo: GRATIS, cambia }).flatMap(([id, cost]) =>
          cost === undefined
            ? []
            : [
                [
                  id,
                  {
                    id,
                    name: id,
                    release_date: "2026-01-01",
                    attachment: false,
                    reasoning: false,
                    temperature: true,
                    tool_call: true,
                    limit: { context: 1000, output: 100 },
                    ...(cost ? { cost } : {}),
                  },
                ],
              ],
        ),
      ),
    },
  }) as unknown as Record<string, ModelsDev.Provider>

const VACIO: Record<string, ModelsDev.Provider> = {}
/** `alVerificar` simula la descarga que se pide cuando falta algo. */
const publicado = {
  actual: VACIO,
  vigente: true,
  alVerificar: undefined as Record<string, ModelsDev.Provider> | undefined,
}
const it = testEffect(
  LayerNode.compile(LayerNode.group([Provider.node, Env.node, Plugin.node]), [
    [
      ModelsDev.node,
      Layer.succeed(
        ModelsDev.Service,
        ModelsDev.Service.of({
          get: () => Effect.sync(() => publicado.actual),
          current: () => Effect.sync(() => publicado.actual),
          refresh: () => Effect.void,
          verified: () =>
            Effect.sync(() => {
              publicado.actual = publicado.alVerificar ?? publicado.actual
              return publicado.vigente ? publicado.actual : undefined
            }),
        }),
      ),
    ],
  ]),
)

const ID = ProviderV2.ID.make("simulado")
const CAMBIA = ModelV2.ID.make("cambia")
const empezar = (inicial: Record<string, ModelsDev.Provider>) =>
  Effect.gen(function* () {
    Object.assign(publicado, { actual: inicial, vigente: true, alVerificar: undefined })
    yield* (yield* Env.Service).set("SIMULADO_CLAVE", "ficticia")
    return yield* Provider.Service
  })
const listado = (provider: Provider.Interface) =>
  Effect.map(provider.list(), (lista) => lista[ID]?.models[CAMBIA]?.cost)

describe("catálogo vivo", () => {
  it.instance("un modelo ausente al arrancar aparece en el siguiente intento, sin reiniciar", () =>
    Effect.gen(function* () {
      const provider = yield* empezar(VACIO)
      expect((yield* provider.getModel(ID, CAMBIA).pipe(Effect.flip))._tag).toBe("ProviderModelNotFoundError")
      expect(yield* listado(provider)).toBeUndefined()
      publicado.actual = catalogo(GRATIS)
      const modelo = yield* provider.getModel(ID, CAMBIA)
      expect(yield* provider.getLanguage(modelo, true)).toBeDefined()
      expect(yield* listado(provider)).toMatchObject(GRATIS)
    }),
  )

  it.instance("si falta el modelo se pide el catálogo en ese momento, antes de darlo por inexistente", () =>
    Effect.gen(function* () {
      const provider = yield* empezar(VACIO)
      publicado.alVerificar = catalogo(GRATIS)
      expect((yield* provider.getModel(ID, CAMBIA)).id).toBe(CAMBIA)
    }),
  )

  it.instance("de pago a gratis se puede enviar con el límite, y de vuelta a pago se bloquea", () =>
    Effect.gen(function* () {
      const provider = yield* empezar(catalogo(PAGO))
      const permitido = Effect.fnUntraced(function* () {
        const modelo = yield* provider.getModel(ID, CAMBIA)
        return yield* provider.getLanguage(modelo, true).pipe(
          Effect.as(true),
          Effect.catchTag("ProviderCostNotFreeError", () => Effect.succeed(false)),
        )
      })
      for (const [tarifa, pasa] of [
        [PAGO, false],
        [GRATIS, true],
        [PAGO, false],
        [null, false],
        [GRATIS, true],
      ] as const) {
        publicado.actual = catalogo(tarifa)
        expect(yield* permitido()).toBe(pasa)
        const cost = yield* listado(provider)
        expect(cost).toMatchObject(tarifa ?? GRATIS)
        expect(cost?.unverified).toBe(tarifa ? undefined : true)
      }
      publicado.vigente = false
      expect(yield* permitido()).toBe(false)
      publicado.vigente = true
      expect(yield* permitido()).toBe(true)
    }),
  )

  it.instance("un modelo retirado sale de la lista; sin el límite, quien ya lo usaba termina con él", () =>
    Effect.gen(function* () {
      const provider = yield* empezar(catalogo(GRATIS))
      const modelo = yield* provider.getModel(ID, CAMBIA)
      const conexion = yield* provider.getLanguage(modelo)
      for (const sin of [catalogo(undefined), VACIO]) {
        publicado.actual = sin
        expect(yield* listado(provider)).toBeUndefined()
        expect(yield* provider.getLanguage(yield* provider.getModel(ID, CAMBIA))).toBe(conexion)
        expect((yield* provider.getLanguage(modelo, true).pipe(Effect.flip))._tag).toBe("ProviderCostNotFreeError")
      }
    }),
  )

  it.instance("al cambiar la dirección publicada, un turno con la anterior no la deja puesta para los siguientes", () =>
    Effect.gen(function* () {
      const provider = yield* empezar(catalogo(GRATIS))
      const viejo = yield* provider.getModel(ID, CAMBIA)
      publicado.actual = catalogo(GRATIS, "https://otra.invalid/v1")
      const anterior = yield* provider.getLanguage(viejo)
      const nuevo = yield* provider.getModel(ID, CAMBIA)
      expect(nuevo.api.url).toBe("https://otra.invalid/v1")
      expect(yield* provider.getLanguage(nuevo, true)).not.toBe(anterior)
      expect((yield* provider.getLanguage(viejo, true).pipe(Effect.flip))._tag).toBe("ProviderCostNotFreeError")
    }),
  )

  it.instance("se rehace una sola vez para todos, y un catálogo que no se puede usar conserva la lista anterior", () =>
    Effect.gen(function* () {
      const provider = yield* empezar(catalogo(PAGO))
      const primera = yield* provider.list()
      expect(yield* provider.list()).toBe(primera)
      publicado.actual = catalogo(GRATIS)
      const listas = yield* Effect.all(
        Array.from({ length: 8 }, () => provider.list()),
        { concurrency: "unbounded" },
      )
      expect(new Set(listas).size).toBe(1)
      expect(listas[0]).not.toBe(primera)
      publicado.actual = { simulado: { id: "simulado", models: null } } as never
      expect(yield* provider.list()).toBe(listas[0]!)
      publicado.actual = catalogo(PAGO)
      expect(yield* listado(provider)).toMatchObject(PAGO)
    }),
  )

  it.instance("al arrancar solo se convierten los modelos de los proveedores que se usan", () =>
    Effect.gen(function* () {
      const leidos = { simulado: 0, ajeno: 0 }
      const contar = (id: keyof typeof leidos) => {
        const { models, ...resto } = catalogo(GRATIS)["simulado"]!
        return {
          ...resto,
          id,
          env: id === "simulado" ? resto.env : ["OTRA_CLAVE"],
          models: new Proxy(models, {
            ownKeys: (destino) => {
              leidos[id]++
              return Reflect.ownKeys(destino)
            },
          }),
        }
      }
      const provider = yield* empezar({ simulado: contar("simulado"), ajeno: contar("ajeno") })
      expect(Object.keys(yield* provider.list())).toEqual(["simulado"])
      const modelo = yield* provider.getModel(ID, CAMBIA)
      expect(yield* provider.getLanguage(modelo, true)).toBeDefined()
      expect(leidos.simulado).toBeGreaterThan(0)
      expect(leidos.ajeno).toBe(0)
      // Preguntar por el otro lo convierte entonces, y se siguen sugiriendo sus modelos.
      const falta = yield* provider.getModel(ProviderV2.ID.make("ajeno"), ModelV2.ID.make("cambi")).pipe(Effect.flip)
      expect(falta._tag === "ProviderModelNotFoundError" && falta.suggestions).toContain("cambia")
      expect(leidos.ajeno).toBe(1)
    }),
  )

  // Sin `limit`: la conversión de ese registro falla.
  const ROTO = { id: "roto", name: "roto", cost: GRATIS }
  const AJENO = ProviderV2.ID.make("ajeno")
  const ajeno = { ajeno: { id: "ajeno", name: "Ajeno", env: [], models: { roto: ROTO } } } as unknown as Record<
    string,
    ModelsDev.Provider
  >
  const conRoto = (tarifa: Tarifa) => {
    const { simulado } = catalogo(tarifa)
    return { simulado: { ...simulado!, models: { roto: ROTO, ...simulado!.models } } } as unknown as Record<
      string,
      ModelsDev.Provider
    >
  }

  it.instance("un registro mal publicado se omite él solo, y pedirlo da el error tipado", () =>
    Effect.gen(function* () {
      const provider = yield* empezar({ ...conRoto(GRATIS), ...ajeno })
      expect(Object.keys((yield* provider.list())[ID]!.models)).toEqual(["fijo", "cambia"])
      expect(yield* provider.getLanguage(yield* provider.getModel(ID, CAMBIA), true)).toBeDefined()
      for (const [de, id] of [
        [ID, "roto"],
        [ID, "inexistente"],
        [AJENO, "roto"],
        [AJENO, "inexistente"],
      ] as const)
        expect((yield* provider.getModel(de, ModelV2.ID.make(id)).pipe(Effect.flip))._tag).toBe(
          "ProviderModelNotFoundError",
        )
      const todos = Object.fromEntries(
        Object.entries(publicado.actual).map(([id, item]) => [id, Provider.fromModelsDevProvider(item)]),
      )
      expect(Provider.toPublicList(todos, publicado.actual, true).map((p) => Object.keys(p.models))).toEqual([
        ["fijo", "cambia"],
        [],
      ])
      expect(Object.keys(Provider.defaultModelIDs(todos))).toEqual(["simulado"])
    }),
  )

  it.instance("un respaldo explícito mal publicado se salta y se usa el siguiente gratuito", () =>
    Effect.gen(function* () {
      const provider = yield* empezar({ ...conRoto(PAGO), ...ajeno })
      const respaldo = {
        otro_proveedor: true,
        modelos: ["ajeno/roto", "simulado/roto", "simulado/cambia", "simulado/fijo"],
      }
      const actual = { ...(yield* provider.getModel(ID, ModelV2.ID.make("fijo"))), id: ModelV2.ID.make("otro") }
      const elegir = (modelos: string[]) =>
        Respaldo.resolutor({
          config: { getGlobal: () => Effect.succeed({ respaldo: { ...respaldo, modelos } }) },
          provider,
        })(actual)
      expect((yield* elegir(respaldo.modelos.slice(0, 3))).modelos).toEqual([])
      expect((yield* elegir(respaldo.modelos.slice(1))).modelos.map((m) => String(m.id))).toEqual(["fijo"])
    }),
  )

  it.instance("al rehacer la lista cuenta solo lo que está en uso: lo ajeno roto no frena un precio nuevo", () =>
    Effect.gen(function* () {
      const provider = yield* empezar(catalogo(PAGO))
      expect(yield* listado(provider)).toMatchObject(PAGO)
      publicado.actual = { ...catalogo(GRATIS), ...ajeno }
      expect(yield* listado(provider)).toMatchObject(GRATIS)
      const lista = yield* provider.list()
      publicado.actual = conRoto(PAGO)
      expect(yield* provider.list()).toBe(lista)
      // Se conserva la lista, pero el límite gratuito mira la última tarifa publicada.
      const modelo = yield* provider.getModel(ID, CAMBIA)
      expect((yield* provider.getLanguage(modelo, true).pipe(Effect.flip))._tag).toBe("ProviderCostNotFreeError")
      expect(yield* provider.getLanguage(yield* provider.getModel(ID, ModelV2.ID.make("fijo")), true)).toBeDefined()
    }),
  )

  it.instance(
    "una tarifa ilegible nunca vale como gratuita, aunque la configuración diga que cuesta cero",
    () =>
      Effect.gen(function* () {
        const provider = yield* empezar(conRoto(GRATIS))
        for (const id of ["roto", "alias"]) {
          const modelo = yield* provider.getModel(ID, ModelV2.ID.make(id))
          expect(modelo.cost.unverified).toBe(true)
          expect((yield* provider.getLanguage(modelo, true).pipe(Effect.flip))._tag).toBe("ProviderCostNotFreeError")
        }
        // El registro pasa a ser ilegible después de haberse cargado bien como gratuito.
        publicado.actual = catalogo(GRATIS)
        const antes = yield* provider.getModel(ID, CAMBIA)
        const roto = catalogo(GRATIS)
        publicado.actual = {
          simulado: {
            ...roto["simulado"]!,
            models: { ...roto["simulado"]!.models, cambia: { ...ROTO, id: "cambia" } },
          },
        } as unknown as Record<string, ModelsDev.Provider>
        expect((yield* provider.getLanguage(antes, true).pipe(Effect.flip))._tag).toBe("ProviderCostNotFreeError")
      }),
    {
      config: {
        provider: {
          simulado: {
            models: {
              roto: { cost: GRATIS, limit: { context: 1000, output: 100 } },
              alias: { id: "roto", cost: GRATIS, limit: { context: 1000, output: 100 } },
            },
          },
        },
      },
    },
  )

  it.instance("la lista marca como caducado solo lo que figuraba gratis con una tarifa publicada", () =>
    Effect.gen(function* () {
      const provider = yield* empezar(catalogo(PAGO))
      const lista = yield* provider.list()
      const costes = (vigente: boolean, fuente = publicado.actual) =>
        Provider.toPublicList(lista, fuente, vigente).find((p) => p.id === ID)!.models
      expect(costes(true)["fijo"]!.cost.stale).toBeUndefined()
      expect(costes(false)["fijo"]!.cost.stale).toBe(true)
      expect(costes(false)["cambia"]!.cost.stale).toBeUndefined()
      // Declarado solo en la configuración de la persona.
      expect(costes(false, VACIO)["fijo"]!.cost.stale).toBeUndefined()
      // Coste a cero sobre un modelo que el catálogo cobra: el motor no lo envía con el límite y la lista no lo da por gratis.
      const plan = {
        ...lista[ID]!,
        models: { cambia: { ...lista[ID]!.models["cambia"]!, cost: lista[ID]!.models["fijo"]!.cost } },
      }
      const [conPlan] = Provider.toPublicList({ simulado: plan }, publicado.actual, true)
      expect(conPlan!.models["cambia"]!.cost.unverified).toBe(true)
      expect(lista[ID]!.models["fijo"]!.cost).toEqual({ input: 0, output: 0, cache: { read: 0, write: 0 } })
    }),
  )
})
