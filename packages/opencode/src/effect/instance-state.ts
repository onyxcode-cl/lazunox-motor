import { Deferred, Duration, Effect, ScopedCache, Scope } from "effect"
import { Cached } from "@opencode-ai/core/effect/cached"
import type { InstanceContext } from "@/project/instance-context"
import { InstanceRef, WorkspaceRef } from "./instance-ref"
import { registerDisposer } from "./instance-registry"
import { WorkspaceContext } from "@/control-plane/workspace-context"

const TypeId = "~opencode/InstanceState"

export interface InstanceState<A, E = never, R = never> {
  readonly [TypeId]: typeof TypeId
  readonly cache: ScopedCache.ScopedCache<string, A, E, R>
  /** By directory: the signal of an init in progress, or `true` once its result is in the cache. */
  readonly inits: Map<string, Deferred.Deferred<void> | true>
}

export const context = Effect.gen(function* () {
  const ctx = yield* InstanceRef
  if (!ctx) return yield* Effect.die(new Error("InstanceRef not provided"))
  return ctx
})

export const workspaceID = Effect.gen(function* () {
  return (yield* WorkspaceRef) ?? WorkspaceContext.workspaceID
})

export const directory = Effect.map(context, (ctx) => ctx.directory)

export const make = <A, E = never, R = never>(
  init: (ctx: InstanceContext) => Effect.Effect<A, E, R | Scope.Scope>,
): Effect.Effect<InstanceState<A, E, Exclude<R, Scope.Scope>>, never, R | Scope.Scope> =>
  Effect.gen(function* () {
    const inits: InstanceState<A, E, R>["inits"] = new Map()
    const cache = yield* ScopedCache.makeWith<string, A, E, R>({
      capacity: Number.POSITIVE_INFINITY,
      // The init runs in the turn that first needs it. If the person stops that turn, keeping the interruption would end every
      // later turn of the directory without a request or an error.
      timeToLive: (exit) => (Cached.interrupted(exit) ? Duration.zero : Duration.infinity),
      lookup: () =>
        Effect.gen(function* () {
          return yield* init(yield* context)
        }),
    })

    const off = registerDisposer((directory) => {
      inits.delete(directory)
      return Effect.runPromise(ScopedCache.invalidate(cache, directory))
    })
    yield* Effect.addFinalizer(() => Effect.sync(off))

    return {
      [TypeId]: TypeId,
      cache,
      inits,
    }
  })

export const get = <A, E, R>(self: InstanceState<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(directory, (key) => read(self, key))

const read = <A, E, R>(self: InstanceState<A, E, R>, key: string): Effect.Effect<A, E, R> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.suspend(() => {
      const init = self.inits.get(key)
      if (init === true) return restore(ScopedCache.get(self.cache, key))
      // Whoever waits only learns that the init ended and looks again. If it was interrupted, one of them runs it.
      if (init) return restore(Effect.andThen(Deferred.await(init), read(self, key)))
      const mine = Deferred.makeUnsafe<void>()
      self.inits.set(key, mine)
      return restore(ScopedCache.get(self.cache, key)).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            // Invalidated meanwhile: the directory already belongs to a newer init.
            if (self.inits.get(key) === mine) {
              if (Cached.interrupted(exit)) self.inits.delete(key)
              else self.inits.set(key, true)
            }
            Deferred.doneUnsafe(mine, Effect.void)
          }),
        ),
      )
    }),
  )

export const use = <A, E, R, B>(self: InstanceState<A, E, R>, select: (value: A) => B) => Effect.map(get(self), select)

export const useEffect = <A, E, R, B, E2, R2>(
  self: InstanceState<A, E, R>,
  select: (value: A) => Effect.Effect<B, E2, R2>,
) => Effect.flatMap(get(self), select)

export const has = <A, E, R>(self: InstanceState<A, E, R>) =>
  Effect.gen(function* () {
    return yield* ScopedCache.has(self.cache, yield* directory)
  })

export const invalidate = <A, E, R>(self: InstanceState<A, E, R>) =>
  Effect.gen(function* () {
    const key = yield* directory
    self.inits.delete(key)
    return yield* ScopedCache.invalidate(self.cache, key)
  })

export * as InstanceState from "./instance-state"
