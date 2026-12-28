// /config/providers y /provider publican campos permitidos. Todos los secretos son marcadores ficticios.
import { describe, expect, test } from "bun:test"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { Effect, Layer, Schema } from "effect"
import { Provider } from "@/provider/provider"
import { resetDatabase } from "../fixture/db"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { httpApiLayer, request } from "../server/httpapi-layer"

const marca = (donde: string) => "FICTICIO-" + donde
const it = testEffect(
  Layer.mergeAll(
    Layer.effectDiscard(
      Effect.acquireRelease(
        Effect.promise(() => resetDatabase()),
        () => Effect.promise(() => resetDatabase()),
      ),
    ),
    httpApiLayer,
  ),
)

const propio = {
  name: "Propio",
  npm: "@ai-sdk/openai-compatible",
  env: [marca("env")],
  options: {
    baseURL: "https://" + marca("host") + ".invalid/v1?token=" + marca("url"),
    apiKey: marca("clave"),
    headers: { Authorization: "Bearer " + marca("cabecera") },
    interno: { clientSecret: marca("anidado") },
  },
  models: {
    m: {
      name: "Modelo propio",
      tool_call: true,
      reasoning: true,
      limit: { context: 9000, output: 900 },
      cost: { input: 3, output: 9, cache_read: 1 },
      headers: { "x-api-key": marca("modelo-cabecera") },
      options: { token: marca("modelo-opcion") },
      variants: { alta: { secreto: marca("variante") }, baja: { reasoningEffort: "low" } },
    },
  },
}
const cuerpo = (ruta: string) =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const r = yield* request(ruta, { headers: { "x-opencode-directory": directory } })
    expect(r.status).toBe(200)
    return (yield* r.json) as any
  })

describe("listas por HTTP", () => {
  for (const [ruta, campo, esquema] of [
    ["/config/providers", "providers", Provider.ConfigProvidersResult],
    ["/provider", "all", Provider.ListResult],
  ] as const)
    it.instance(
      `${ruta} no saca claves, cabeceras, valores ni la dirección propia`,
      () =>
        Effect.gen(function* () {
          const datos = yield* cuerpo(ruta)
          expect(JSON.stringify(datos)).not.toContain("FICTICIO")
          // El contrato del SDK sigue siendo el mismo.
          expect(Schema.is(esquema as Schema.Schema<unknown>)(datos)).toBe(true)
          const p = datos[campo].find((x: any) => x.id === "propio")
          expect(p).toEqual({
            id: "propio",
            name: "Propio",
            source: "config",
            env: [],
            options: { baseURL: Provider.PERSONALIZADO },
            models: { m: expect.anything() },
          })
          expect(p.models.m).toMatchObject({
            id: "m",
            providerID: "propio",
            name: "Modelo propio",
            status: "active",
            headers: {},
            options: {},
            limit: { context: 9000, output: 900 },
            cost: { input: 3, output: 9, cache: { read: 1, write: 0 } },
            capabilities: { toolcall: true, reasoning: true, input: { text: true } },
          })
          expect(p.models.m.variants).toMatchObject({ alta: {}, baja: {} })
          expect(Object.values(p.models.m.variants).every((v: any) => Object.keys(v).length === 0)).toBe(true)
          expect(datos.default.propio).toBe("m")
        }),
      { config: { enabled_providers: ["propio"], provider: { propio } } },
    )

  it.instance(
    "/config sigue devolviendo lo que se guardó: se lee para volver a escribirlo",
    () =>
      Effect.gen(function* () {
        expect((yield* cuerpo("/config")).provider.propio.options).toEqual(propio.options)
      }),
    { config: { provider: { propio } } },
  )
})

describe("ficha pública", () => {
  const API = "https://oficial.invalid/v1"
  const modelo = (id: string, extra: object = {}) => ({
    id,
    name: id,
    release_date: "2026-01-01",
    tool_call: true,
    limit: { context: 1000, output: 100 },
    cost: { input: 0, output: 0 },
    ...extra,
  })
  const publicado = {
    simulado: {
      id: "simulado",
      name: "Simulado",
      env: ["SIMULADO_CLAVE"],
      npm: "@ai-sdk/openai-compatible",
      api: API,
      models: {
        libre: modelo("libre"),
        otro: modelo("otro", { provider: { api: "https://otro-oficial.invalid/v1" } }),
        tramos: modelo("tramos", {
          cost: {
            input: 1,
            output: 2,
            tiers: [{ input: 3, output: 4, cache_read: 5, tier: { type: "context", size: 200000 } }],
            context_over_200k: { input: 6, output: 7 },
          },
        }),
        pago: modelo("pago", { cost: { input: 1, output: 2 } }),
      },
    },
  } as unknown as Record<string, ModelsDev.Provider>
  const lista = (cambio: (info: Provider.Info) => void, vigente = true) => {
    const info = Provider.fromModelsDevProvider(publicado["simulado"]!)
    cambio(info)
    const antes = JSON.stringify(info)
    const salida = Provider.toPublicList({ simulado: info }, publicado, vigente)[0]!
    // La lista no toca lo que usa el motor.
    expect(JSON.stringify(info)).toBe(antes)
    return salida
  }

  test("conserva las direcciones publicadas, los tramos y las marcas de tarifa", () => {
    const p = lista(() => {})
    expect(p.options).toEqual({})
    expect(p.env).toEqual(["SIMULADO_CLAVE"])
    expect([p.models["libre"]!.api.url, p.models["otro"]!.api.url]).toEqual([API, "https://otro-oficial.invalid/v1"])
    expect(p.models["libre"]!.cost.unverified).toBeUndefined()
    expect(p.models["tramos"]!.cost).toEqual({
      input: 1,
      output: 2,
      cache: { read: 0, write: 0 },
      tiers: [{ input: 3, output: 4, cache: { read: 5, write: 0 }, tier: { type: "context", size: 200000 } }],
      experimentalOver200K: { input: 6, output: 7, cache: { read: 0, write: 0 } },
    })
    expect(lista(() => {}, false).models["libre"]!.cost.stale).toBe(true)
    // Un modelo de pago puesto a cero en el proyecto sigue marcado como no comprobado.
    const rebajado = lista(
      (info) => void (info.models["pago"]!.cost = { input: 0, output: 0, cache: { read: 0, write: 0 } }),
    )
    expect(rebajado.models["pago"]!.cost.unverified).toBe(true)
  })

  for (const [caso, baseURL, sale] of [
    ["ausente", undefined, {}],
    ["vacía", "", {}],
    ["la publicada, con barra final", API + "/", {}],
    ["propia", "https://privada.invalid/v1", { baseURL: "personalizado" }],
    ["la publicada con credenciales", "https://u:c@oficial.invalid/v1", { baseURL: "personalizado" }],
    ["la publicada con parámetros", API + "?clave=x", { baseURL: "personalizado" }],
    ["que no es texto", { url: "x" }, { baseURL: "personalizado" }],
  ] as const)
    test(`dirección del proveedor ${caso}`, () => {
      expect(lista((info) => void (info.options = { baseURL, apiKey: "x" })).options).toEqual(sale)
    })

  test("señala una dirección o un paquete propios del modelo sin mostrarlos", () => {
    const p = lista((info) => {
      info.models["libre"]!.api.url = "https://privada.invalid/v1"
      info.models["otro"]!.api.npm = "file:///Users/persona/paquete"
      info.models["pago"]!.capabilities.interleaved = { field: "privado" }
      info.models["tramos"]!.capabilities.interleaved = { field: "reasoning_details" }
      Object.assign(info.models["pago"]!, { sobra: "privado" })
    })
    expect(p.models["libre"]!.api.url).toBe(Provider.PERSONALIZADO)
    expect(p.models["otro"]!.api.npm).toBe(Provider.PERSONALIZADO)
    expect(p.models["pago"]!.capabilities.interleaved).toBe(true)
    expect(p.models["tramos"]!.capabilities.interleaved).toEqual({ field: "reasoning_details" })
    expect(JSON.stringify(p)).not.toMatch(/priva|persona\//)
    // Quien reciba el valor no puede tomarlo por una dirección.
    expect(URL.canParse(Provider.PERSONALIZADO)).toBe(false)
  })

  test("la ficha interna, que reciben los complementos, no cambia", () => {
    const info = Provider.fromModelsDevProvider(publicado["simulado"]!)
    Object.assign(info, { key: "ficticia", options: { apiKey: "ficticia" } })
    expect(Provider.toPublicInfo(info)).toMatchObject({ key: "ficticia", options: { apiKey: "ficticia" } })
  })
})
