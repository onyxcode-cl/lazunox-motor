// «Solo gratis» con tarifas a medias o inválidas, y al enviar sin haber elegido modelo.
import { describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Effect, Layer, Logger } from "effect"
import path from "path"
import { Env } from "@/env"
import { Plugin } from "@/plugin"
import { Provider } from "@/provider/provider"
import { SoloGratis } from "../../src/session/solo-gratis"
import { testEffect } from "../lib/effect"
import { it as bucle } from "./bucle-util"
import { montar, texto } from "./paradas-util"

const GRATIS = { input: 0, output: 0 }
const INCOMPLETAS: Record<string, unknown> = {
  "sin tarifa": undefined,
  "vacía {}": {},
  "solo input": { input: 0 },
  "solo output": { output: 0 },
  "input nulo": { input: null, output: 0 },
  "texto en vez de número": { input: "0", output: "0" },
  "caché nula": { ...GRATIS, cache_read: null },
  "caché no numérica": { ...GRATIS, cache_write: "gratis" },
  "tramo sin output": { ...GRATIS, tiers: [{ input: 0, tier: { type: "context", size: 1000 } }] },
  "tramo con caché nula": {
    ...GRATIS,
    tiers: [{ ...GRATIS, cache_read: null, tier: { type: "context", size: 1000 } }],
  },
  "contexto largo a medias": { ...GRATIS, context_over_200k: { input: 0 } },
}
const COMPLETAS: Record<string, unknown> = {
  "sin caché publicada": GRATIS,
  "con caché": { ...GRATIS, cache_read: 0, cache_write: 0 },
  "con tramos": { ...GRATIS, tiers: [{ ...GRATIS, tier: { type: "context", size: 1000 } }] },
}

const modelo = (id: string, cost: unknown) => ({
  id,
  name: id,
  release_date: "2026-01-01",
  attachment: false,
  reasoning: false,
  temperature: true,
  tool_call: true,
  limit: { context: 1000, output: 100 },
  ...(cost === undefined ? {} : { cost }),
})
const catalogo = (modelos: Record<string, unknown>) =>
  ({
    simulado: {
      id: "simulado",
      name: "Simulado",
      env: ["SIMULADO_CLAVE"],
      npm: "@ai-sdk/openai-compatible",
      api: "https://simulado.invalid/v1",
      models: Object.fromEntries(Object.entries(modelos).map(([id, cost]) => [id, modelo(id, cost)])),
    },
  }) as unknown as Record<string, ModelsDev.Provider>

const publicado = { actual: catalogo({}) }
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
          verified: () => Effect.sync(() => publicado.actual),
        }),
      ),
    ],
  ]),
)
const ID = ProviderV2.ID.make("simulado")
const empezar = (modelos: Record<string, unknown>) =>
  Effect.gen(function* () {
    publicado.actual = catalogo(modelos)
    yield* (yield* Env.Service).set("SIMULADO_CLAVE", "ficticia")
    return yield* Provider.Service
  })
const envia = (provider: Provider.Interface, model: Provider.Model) =>
  provider.getLanguage(model, true).pipe(
    Effect.as("se envía"),
    Effect.catchTag("ProviderCostNotFreeError", () => Effect.succeed("bloqueado")),
  )
const conAlias = {
  config: {
    provider: {
      simulado: {
        models: { alias: { id: "m", cost: GRATIS, limit: { context: 1000, output: 100 } }, m: { cost: GRATIS } },
      },
    },
  },
}

describe("una tarifa a medias no es gratuita", () => {
  for (const [caso, tarifa] of Object.entries(INCOMPLETAS)) {
    it.instance(`${caso}: ni al arrancar ni en la lista`, () =>
      Effect.gen(function* () {
        const provider = yield* empezar({ fijo: GRATIS, m: tarifa })
        const lista = yield* provider.list()
        const m = lista[ID]?.models["m"]
        // Un precio que ni siquiera es un número deja el modelo fuera de la lista: tampoco se puede enviar.
        if (m) expect(yield* envia(provider, m)).toBe("bloqueado")
        const visible = Provider.toPublicList(lista, publicado.actual, true)[0]!.models["m"]
        if (visible) expect(visible.cost.unverified).toBe(true)
        expect(yield* envia(provider, lista[ID]!.models["fijo"]!)).toBe("se envía")
      }),
    )

    it.instance(
      `${caso}: tampoco con un alias o un precio cero en la configuración`,
      () =>
        Effect.gen(function* () {
          const provider = yield* empezar({ fijo: GRATIS, m: tarifa })
          const modelos = (yield* provider.list())[ID]!.models
          for (const id of ["m", "alias"])
            if (modelos[id]) expect(yield* envia(provider, modelos[id]!)).toBe("bloqueado")
        }),
      conAlias,
    )

    it.instance(`${caso}: se bloquea si aparece al refrescar el catálogo`, () =>
      Effect.gen(function* () {
        const provider = yield* empezar({ fijo: GRATIS, m: GRATIS })
        const antes = yield* provider.getModel(ID, ModelV2.ID.make("m"))
        expect(yield* envia(provider, antes)).toBe("se envía")
        publicado.actual = catalogo({ fijo: GRATIS, m: tarifa })
        expect(yield* envia(provider, antes)).toBe("bloqueado")
      }),
    )
  }

  for (const [caso, tarifa] of Object.entries(COMPLETAS))
    it.instance(
      `${caso}: sigue siendo gratuita, también por alias`,
      () =>
        Effect.gen(function* () {
          const provider = yield* empezar({ m: tarifa })
          const lista = yield* provider.list()
          for (const id of ["m", "alias"]) expect(yield* envia(provider, lista[ID]!.models[id]!)).toBe("se envía")
          expect(Provider.toPublicList(lista, publicado.actual, true)[0]!.models["m"]!.cost.unverified).toBeUndefined()
        }),
      conAlias,
    )
})

it.instance("un modelo mal publicado se avisa una vez, con el proveedor y la cantidad, sin su contenido", () =>
  Effect.gen(function* () {
    const mensajes: unknown[] = []
    const provider = yield* empezar({ fijo: GRATIS })
    const { limit: _, ...roto } = modelo("privado-marcador", GRATIS)
    const simulado = publicado.actual["simulado"]!
    publicado.actual = {
      simulado: { ...simulado, models: { ...simulado.models, uno: roto, dos: roto } },
    } as unknown as Record<string, ModelsDev.Provider>
    yield* Effect.gen(function* () {
      yield* provider.list()
      yield* provider.list()
      yield* Effect.sleep("20 millis")
    }).pipe(
      Effect.provide(Logger.layer([Logger.make<unknown, void>((options) => void mensajes.push(options.message))])),
    )
    const avisos = mensajes.filter((m) => JSON.stringify(m).includes("omitidos"))
    expect(avisos).toEqual([["modelos mal publicados omitidos", { providerID: "simulado", omitidos: 2 }]])
    expect(JSON.stringify(mensajes)).not.toContain("privado-marcador")
  }),
)

describe("sin modelo, historial ni preferencia", () => {
  it.instance("solo gratis elige uno gratuito comprobado y, sin el límite, no cambia la elección de siempre", () =>
    Effect.gen(function* () {
      const provider = yield* empezar({ "gpt-5": { input: 3, output: 9 }, "gpt-5-medias": { input: 0 }, libre: GRATIS })
      expect(String((yield* provider.defaultModel(true)).modelID)).toBe("libre")
      expect(String((yield* provider.defaultModel()).modelID)).not.toBe("libre")
    }),
  )

  it.instance(
    "una preferencia configurada se respeta aunque sea de pago: el envío la bloquea, no la cambia",
    () =>
      Effect.gen(function* () {
        const provider = yield* empezar({ "gpt-5": { input: 3, output: 9 }, libre: GRATIS })
        const elegido = yield* provider.defaultModel(true)
        expect(String(elegido.modelID)).toBe("gpt-5")
        expect(yield* envia(provider, yield* provider.getModel(elegido.providerID, elegido.modelID))).toBe("bloqueado")
      }),
    { config: { model: "simulado/gpt-5" } },
  )

  const sesion = Effect.fnUntraced(function* (cambio: (config: any) => void) {
    const x = yield* montar()
    const fs = yield* FSUtil.Service
    const archivo = path.join(x.dir, "opencode.json")
    const config = (yield* fs.readJson(archivo)) as any
    const base = config.provider.test.models["test-model"]
    config.provider.test.models["gpt-5"] = { ...base, id: "gpt-5", name: "gpt-5", cost: { input: 3, output: 9 } }
    config.command = { revisa: { template: "Revisa" } }
    cambio(config)
    yield* fs.writeWithDirs(archivo, JSON.stringify(config))
    const { id } = yield* x.nueva()
    const pide = (gratis: boolean) =>
      x.prompt.prompt({
        sessionID: id,
        agent: "build",
        parts: [...texto("Hola"), ...(gratis ? [SoloGratis.marcador()] : [])],
      })
    const pedidos = x.llm.inputs.pipe(Effect.map((ps) => ps.map((p) => p.model)))
    return { ...x, id, pide, pedidos }
  })

  for (const via of ["mensaje", "comando"])
    bucle.instance(`${via} con solo gratis: sale con el gratuito`, () =>
      Effect.gen(function* () {
        const x = yield* sesion(() => {})
        yield* x.llm.text("listo")
        const r = yield* via === "mensaje"
          ? x.pide(true)
          : x.prompt.command({ sessionID: x.id, command: "revisa", arguments: "", freeOnly: true })
        expect(r.info.role === "assistant" && r.info.error).toBeFalsy()
        expect(yield* x.pedidos).toEqual(["test-model"])
      }),
    )

  bucle.instance("sin solo gratis: la elección de siempre, aunque sea de pago", () =>
    Effect.gen(function* () {
      const x = yield* sesion(() => {})
      yield* x.llm.text("listo")
      yield* x.pide(false)
      expect(yield* x.pedidos).toEqual(["gpt-5"])
    }),
  )

  for (const [caso, cambio] of Object.entries<(config: any) => void>({
    "no hay ninguno gratuito": (c) => void delete c.provider.test.models["test-model"],
    "la configuración elige uno de pago": (c) => void (c.model = "test/gpt-5"),
    "el agente elige uno de pago": (c) => void (c.agent = { build: { model: "test/gpt-5" } }),
  }))
    bucle.instance(`solo gratis cuando ${caso}: error visible y ninguna petición`, () =>
      Effect.gen(function* () {
        const x = yield* sesion(cambio)
        expect(JSON.stringify((yield* x.pide(true)).info)).toContain("siga siendo gratuito")
        expect(yield* x.llm.calls).toBe(0)
      }),
    )
})
