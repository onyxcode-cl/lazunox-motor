import { Cause, Deferred, Effect, Exit } from "effect"

/** Whether a shared computation was cut short, so its result says nothing about the next one. */
export const interrupted = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)

/**
 * Like `Effect.cachedInvalidateWithTTL(self, Duration.infinity)`, except that an interrupted computation is not kept.
 *
 * Effect stores whatever exit the first run had. When that run belongs to a turn the person stops, the interruption would be
 * replayed to every later caller until the process restarts. Here the next caller computes again, and so do the ones that were
 * waiting for the interrupted run: stopping one session must not stop another.
 */
export const cachedInvalidate = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.sync(() => {
    let value: Exit.Exit<A, E> | undefined
    // Only says that the run ended. Completing it with the exit would leave waiters asleep: in effect 4.0.0-beta.83 a waiter
    // resumed with an interruption removes itself from the list being notified, and the next one is skipped.
    let running: Deferred.Deferred<void> | undefined
    const get: Effect.Effect<A, E, R> = Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        if (value) return value
        if (running) return restore(Effect.andThen(Deferred.await(running), get))
        const mine = Deferred.makeUnsafe<void>()
        running = mine
        return restore(self).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (running === mine) {
                running = undefined
                if (!interrupted(exit)) value = exit
              }
              Deferred.doneUnsafe(mine, Effect.void)
            }),
          ),
        )
      }),
    )
    const invalidate = Effect.sync(() => {
      const previous = running
      value = undefined
      running = undefined
      // Readers must be able to share a new lookup even if the previous one is still blocked.
      if (previous) Deferred.doneUnsafe(previous, Effect.void)
    })
    return [get, invalidate] as const
  })

/** `cachedInvalidate` for values that never need a refresh. */
export const cached = <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.map(cachedInvalidate(self), ([get]) => get)

export * as Cached from "./cached"
