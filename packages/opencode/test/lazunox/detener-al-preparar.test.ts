// Detener mientras el turno prepara por primera vez algo que la carpeta comparte (habilidades, herramientas, proveedores…). Esa preparación se
// guarda para toda la carpeta: si se guardara cortada, los pedidos siguientes acabarían sin petición y sin error. Bucle real y proveedor HTTP falso.
import { describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { Skill } from "../../src/skill"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { TestLLMServer } from "../lib/llm-server"
import { raizSinServidor, reemplazos } from "./bucle-util"
import { montar } from "./paradas-util"

/** La primera preparación se queda esperando hasta que la cortan. Las siguientes acaban enseguida. */
const preparacion = { veces: 0, empezo: Deferred.makeUnsafe<void>() }
const habilidades = Layer.unwrap(
  Effect.gen(function* () {
    const state = yield* InstanceState.make(() =>
      Effect.suspend(() => {
        preparacion.veces++
        if (preparacion.veces > 1) return Effect.succeed([])
        return Deferred.succeed(preparacion.empezo, undefined).pipe(Effect.andThen(Effect.never))
      }),
    )
    return Layer.mock(Skill.Service)({
      all: () => Effect.succeed([]),
      dirs: () => Effect.succeed([]),
      available: () => InstanceState.get(state),
    })
  }),
)
const servidor = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })
const it = testEffect(
  LayerNode.compile(LayerNode.group([raizSinServidor, servidor]), [...reemplazos, [Skill.node, habilidades]]),
)
const nueva = Effect.sync(() => {
  preparacion.veces = 0
  preparacion.empezo = Deferred.makeUnsafe()
})
const pedidos = (inputs: Record<string, unknown>[], texto: string) =>
  inputs.filter((body) => JSON.stringify(body).includes(texto)).length

describe("detener mientras se prepara la carpeta", () => {
  it.instance("los pedidos siguientes llegan al modelo", () =>
    Effect.gen(function* () {
      yield* nueva
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const fibra = yield* x.pide(id, "PRIMERO").pipe(Effect.forkChild)
      yield* Deferred.await(preparacion.empezo)
      yield* x.prompt.cancel(id)
      yield* Fiber.await(fibra)
      expect(yield* x.llm.calls).toBe(0)
      yield* x.hecho(id, "SEGUNDO")
      yield* x.hecho(id, "TERCERO")
      expect(pedidos(yield* x.llm.inputs, "SEGUNDO")).toBe(2)
      expect(yield* x.llm.calls).toBe(2)
      expect(preparacion.veces).toBe(2)
    }),
  )

  it.instance("no corta el pedido de otra conversación que esperaba lo mismo", () =>
    Effect.gen(function* () {
      yield* nueva
      const x = yield* montar()
      const una = yield* x.nueva()
      const otra = yield* x.nueva()
      const primera = yield* x.pide(una.id, "PRIMERO").pipe(Effect.forkChild)
      yield* Deferred.await(preparacion.empezo)
      yield* x.llm.text("listo")
      const segunda = yield* x.pide(otra.id, "OTRA").pipe(Effect.forkChild)
      // Su respuesta se crea justo antes de pedir las habilidades. Un instante más y ya está esperando a la primera.
      yield* pollWithTimeout(
        x.sessions
          .messages({ sessionID: otra.id })
          .pipe(Effect.map((ms) => (ms.some((m) => m.info.role === "assistant") ? true : undefined))),
        "la otra conversación no empezó",
        "10 seconds",
      )
      yield* Effect.sleep("100 millis")
      expect(preparacion.veces).toBe(1)
      yield* x.prompt.cancel(una.id)
      yield* Fiber.await(primera)
      const r = yield* Fiber.join(segunda)
      expect(r.info.role === "assistant" && r.info.error).toBeUndefined()
      expect(pedidos(yield* x.llm.inputs, "OTRA")).toBe(1)
      expect(preparacion.veces).toBe(2)
    }),
  )
})
