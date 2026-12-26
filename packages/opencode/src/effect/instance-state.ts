import { Deferred, Effect, Exit, ScopedCache, Scope } from "effect"
import { Cached } from "@opencode-ai/core/effect/cached"
import type { InstanceContext } from "@/project/instance-context"
import { InstanceRef, WorkspaceRef } from "./instance-ref"
import { registerDisposer } from "./instance-registry"
import { WorkspaceContext } from "@/control-plane/workspace-context"

const TypeId = "~opencode/InstanceState"

interface Entry<A, E> {
  readonly id: symbol
  readonly ready: Deferred.Deferred<void>
  result?: Exit.Exit<A, E>
}

export interface InstanceState<A, E = never, R = never> {
  readonly [TypeId]: typeof TypeId
  // Each init has its own key. Disposing an old one must never evict the replacement for the same directory.
  readonly cache: ScopedCache.ScopedCache<symbol, A, E, R>
  readonly inits: Map<string, Entry<A, E>>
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
    const cache = yield* ScopedCache.make<symbol, A, E, R>({
      capacity: Number.POSITIVE_INFINITY,
      lookup: () =>
        Effect.gen(function* () {
          return yield* init(yield* context)
        }),
    })

    const state: InstanceState<A, E, Exclude<R, Scope.Scope>> = { [TypeId]: TypeId, cache, inits }
    const off = registerDisposer((key) => Effect.runPromise(remove(state, key)))
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        off()
        inits.clear()
      }),
    )
    return state
  })

export const get = <A, E, R>(self: InstanceState<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(directory, (key) => read(self, key))

const read = <A, E, R>(self: InstanceState<A, E, R>, key: string): Effect.Effect<A, E, R> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.suspend(() => {
      const init = self.inits.get(key)
      if (init?.result) return restore(init.result)
      if (init) return restore(Effect.andThen(Deferred.await(init.ready), read(self, key)))
      const mine: Entry<A, E> = { id: Symbol(key), ready: Deferred.makeUnsafe<void>() }
      self.inits.set(key, mine)
      return restore(ScopedCache.get(self.cache, mine.id)).pipe(
        Effect.onExit((exit) => {
          if (!Cached.interrupted(exit) && self.inits.get(key) === mine) {
            mine.result = exit
            return Deferred.succeed(mine.ready, undefined)
          }
          // Expiring at "now" would keep an interruption if the clock moves backwards. Close the entry
          // before waking waiters, even when nobody will look up this directory again.
          return ScopedCache.invalidate(self.cache, mine.id).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (self.inits.get(key) === mine) self.inits.delete(key)
                Deferred.doneUnsafe(mine.ready, Effect.void)
              }),
            ),
          )
        }),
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
    const init = self.inits.get(yield* directory)
    return init ? yield* ScopedCache.has(self.cache, init.id) : false
  })

const remove = <A, E, R>(self: InstanceState<A, E, R>, key: string) =>
  Effect.uninterruptible(
    Effect.suspend(() => {
      const init = self.inits.get(key)
      if (!init) return Effect.void
      self.inits.delete(key)
      return ScopedCache.invalidate(self.cache, init.id).pipe(Effect.ensuring(Deferred.succeed(init.ready, undefined)))
    }),
  )

export const invalidate = <A, E, R>(self: InstanceState<A, E, R>) =>
  Effect.flatMap(directory, (key) => remove(self, key))

export * as InstanceState from "./instance-state"
