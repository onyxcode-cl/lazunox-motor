// Lazunox: toda suscripción nativa que llega a existir se libera una vez, llegue cuando llegue.
// Los casos de entrega tardía y liberación única parten de OpenCode v2.6.7,
// packages/core/test/filesystem/watcher.test.ts (MIT).
// El módulo nativo se sustituye con `Watcher.Native` para cada servicio; el módulo global no se toca.
import { $ } from "bun"
import { describe, expect } from "bun:test"
import path from "path"
import type ParcelWatcher from "@parcel/watcher"
// @ts-ignore
import { createWrapper } from "@parcel/watcher/wrapper"
import { ConfigProvider, Effect, Exit, Fiber, Layer, Logger, Scope } from "effect"
import { TestClock } from "effect/testing"
import { Config } from "@opencode-ai/core/config"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { Watcher } from "@opencode-ai/core/filesystem/watcher"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { location } from "../fixture/location"
import { tmpdir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([FSUtil.node, EventV2.node])))

/** Módulo nativo simulado: la prueba decide cuándo llega o falla cada suscripción. */
function fake() {
  const calls: ReturnType<typeof call>[] = []
  function call() {
    const arrival = Promise.withResolvers<ParcelWatcher.AsyncSubscription>()
    const result = {
      released: 0,
      /** Lo que hace `unsubscribe` después de contarse. */
      unsubscribe: () => Promise.resolve(),
      promise: arrival.promise,
      arrive: () =>
        arrival.resolve({
          unsubscribe: () => {
            result.released++
            return result.unsubscribe()
          },
        }),
      reject: () => arrival.reject(new Error("la carpeta ya no está")),
    }
    return result
  }
  const module: typeof ParcelWatcher = {
    subscribe: () => {
      const next = call()
      calls.push(next)
      return next.promise
    },
    unsubscribe: () => Promise.resolve(),
    getEventsSince: () => Promise.resolve([]),
    writeSnapshot: () => Promise.resolve(""),
  }
  return { calls, module, released: () => calls.map((item) => item.released) }
}

/** Deja correr las promesas pendientes; usa el reloj real aunque Effect tenga el de prueba. */
const settle = Effect.promise(() => Bun.sleep(20))

/** Un repositorio git, para que el servicio pida dos suscripciones: la carpeta y `.git`. */
const service = (module: typeof ParcelWatcher) =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    )
    const repo = path.join(tmp.path, "repo")
    yield* Effect.promise(() => $`git init ${repo}`.quiet())
    const place = location(
      { directory: AbsolutePath.make(repo) },
      { vcs: { type: "git", store: AbsolutePath.make(path.join(repo, ".git")) } },
    )
    const layer = AppNodeBuilder.build(Watcher.node, [
      [Config.node, Layer.succeed(Config.Service, Config.Service.of({ entries: () => Effect.succeed([]) }))],
      [Location.node, Layer.succeed(Location.Service, Location.Service.of(place))],
    ]).pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: "false",
            OPENCODE_EXPERIMENTAL_FILEWATCHER: "true",
          }),
        ),
      ),
    )
    const scope = yield* Effect.acquireRelease(Scope.make(), (scope) => Scope.close(scope, Exit.void))
    yield* Layer.buildWithScope(layer, scope).pipe(Effect.provideService(Watcher.Native, () => module))
    return { close: Scope.close(scope, Exit.void) }
  })

/** Corre la prueba anotando los errores que registra el servicio. */
const logged = <A, E, R>(body: (errors: () => string[]) => Effect.Effect<A, E, R>) => {
  const messages: unknown[] = []
  return body(() =>
    messages
      .flatMap((message) => (Array.isArray(message) ? [String(message[0])] : []))
      .filter((text) => text.startsWith("failed")),
  ).pipe(Effect.provide(Logger.layer([Logger.make((entry) => void messages.push(entry.message))])))
}

const start = Effect.gen(function* () {
  const native = fake()
  const watcher = yield* service(native.module)
  expect(native.calls.length).toBe(2)
  return { ...native, close: watcher.close }
})

describe("entrega de suscripciones del vigilante", () => {
  it.effect("las que llegan antes del cierre se liberan al cerrar", () =>
    Effect.gen(function* () {
      const native = yield* start
      native.calls.forEach((item) => item.arrive())
      yield* settle
      expect(native.released()).toEqual([0, 0])
      yield* native.close
      expect(native.released()).toEqual([1, 1])
      yield* native.close
      yield* settle
      expect(native.released()).toEqual([1, 1])
    }),
  )

  it.effect("cerrando enseguida, no espera y libera al llegar", () =>
    Effect.gen(function* () {
      const native = yield* start
      yield* native.close
      expect(native.released()).toEqual([0, 0])
      native.calls.forEach((item) => item.arrive())
      yield* settle
      expect(native.released()).toEqual([1, 1])
    }),
  )

  it.effect("cerrando con las fibras ya esperando, no espera y libera al llegar", () =>
    Effect.gen(function* () {
      const native = yield* start
      yield* settle
      yield* native.close
      yield* native.close
      native.calls.forEach((item) => item.arrive())
      yield* settle
      expect(native.released()).toEqual([1, 1])
    }),
  )

  it.effect("una llega antes del cierre y la otra después", () =>
    Effect.gen(function* () {
      const native = yield* start
      native.calls[0].arrive()
      yield* settle
      yield* native.close
      expect(native.released()).toEqual([1, 0])
      native.calls[1].arrive()
      yield* settle
      expect(native.released()).toEqual([1, 1])
    }),
  )

  for (const first of [0, 1]) {
    it.effect(`la suscripción ${1 - first} llega mientras se libera la ${first}, con dos cierres a la vez`, () =>
      Effect.gen(function* () {
        const native = yield* start
        const gate = Promise.withResolvers<void>()
        native.calls[first].unsubscribe = () => gate.promise
        native.calls[first].arrive()
        yield* settle
        const closing = yield* Effect.all([native.close, native.close], { concurrency: 2 }).pipe(Effect.forkScoped)
        yield* settle
        expect(native.calls[first].released).toBe(1)
        native.calls[1 - first].arrive()
        yield* settle
        gate.resolve()
        yield* Fiber.join(closing)
        yield* settle
        expect(native.released()).toEqual([1, 1])
      }),
    )
  }

  it.effect("vencido el plazo, lo que llega se libera sin esperar al cierre", () =>
    logged((errors) =>
      Effect.gen(function* () {
        const native = yield* start
        yield* TestClock.adjust("9 seconds")
        expect(errors()).toEqual([])
        yield* TestClock.adjust("1 second")
        yield* settle
        expect(errors()).toEqual(["failed to subscribe", "failed to subscribe"])
        native.calls.forEach((item) => item.arrive())
        yield* settle
        expect(native.released()).toEqual([1, 1])
        yield* native.close
        yield* settle
        expect(native.released()).toEqual([1, 1])
      }),
    ),
  )

  it.effect("lo que llegó a tiempo sigue suscrito pasado el plazo", () =>
    Effect.gen(function* () {
      const native = yield* start
      native.calls.forEach((item) => item.arrive())
      yield* settle
      yield* TestClock.adjust("1 minute")
      yield* settle
      expect(native.released()).toEqual([0, 0])
    }),
  )

  for (const moment of ["antes", "después"]) {
    it.effect(`un rechazo ${moment} del cierre se anota una vez`, () =>
      logged((errors) =>
        Effect.gen(function* () {
          const native = yield* start
          if (moment === "después") yield* native.close
          native.calls.forEach((item) => item.reject())
          yield* settle
          yield* native.close
          expect(errors()).toEqual(["failed to subscribe", "failed to subscribe"])
          expect(native.released()).toEqual([0, 0])
        }),
      ),
    )
  }

  for (const failure of ["rechaza", "lanza"]) {
    it.effect(`si unsubscribe ${failure}, se anota y las demás se liberan`, () =>
      logged((errors) =>
        Effect.gen(function* () {
          const native = yield* start
          native.calls.forEach((item) => {
            item.unsubscribe = () => {
              if (failure === "lanza") throw new Error("no se pudo")
              return Promise.reject(new Error("no se pudo"))
            }
          })
          native.calls[0].arrive()
          yield* settle
          yield* native.close
          native.calls[1].arrive()
          yield* settle
          expect(native.released()).toEqual([1, 1])
          expect(errors()).toEqual(["failed to unsubscribe", "failed to unsubscribe"])
        }),
      ),
    )
  }
})

// La suscripción es la de FSEvents de verdad; solo se retrasa su entrega al servicio. Fuera de macOS
// no hay FSEvents, y sin el módulo nativo o en CI no se puede contar con que arranque.
describe.if(process.platform === "darwin" && Watcher.hasNativeBinding() && !process.env.CI)(
  "entrega tardía con FSEvents",
  () => {
    for (const moment of ["antes", "después"]) {
      it.live(`llega ${moment} del cierre`, () =>
        Effect.gen(function* () {
          const real: typeof ParcelWatcher = createWrapper(require(`@parcel/watcher-darwin-${process.arch}`))
          const gate = Promise.withResolvers<void>()
          if (moment === "antes") gate.resolve()
          const released: number[] = []
          const arrivals: Promise<unknown>[] = []
          const watcher = yield* service({
            ...real,
            subscribe: (...args) => {
              const index = released.push(0) - 1
              const arrival = real.subscribe(...args).then(async (subscription) => {
                await gate.promise
                return {
                  unsubscribe: () => {
                    released[index]++
                    return subscription.unsubscribe()
                  },
                }
              })
              arrivals.push(arrival)
              return arrival
            },
          })
          if (moment === "antes") yield* Effect.promise(() => Promise.all(arrivals))
          yield* settle
          yield* watcher.close
          gate.resolve()
          yield* Effect.promise(() => Promise.all(arrivals))
          yield* settle
          expect(released).toEqual([1, 1])
        }),
      )
    }
  },
)
