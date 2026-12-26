import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { Cached } from "../../src/effect/cached"

test("an interrupted computation is not kept, and its waiters compute again", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    let n = 0
    const get = yield* Cached.cached(
      Effect.suspend(() => {
        if (++n > 1) return Effect.succeed(n)
        return Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
      }),
    )
    const owner = yield* get.pipe(Effect.forkChild)
    yield* Deferred.await(started)
    const waiting = yield* Effect.all([get, get], { concurrency: "unbounded" }).pipe(Effect.forkChild)
    const stopped = yield* get.pipe(Effect.forkChild)
    yield* Effect.sleep("10 millis")
    yield* Fiber.interrupt(stopped)
    expect(n).toBe(1)
    yield* Fiber.interrupt(owner)
    expect(yield* Fiber.join(waiting)).toEqual([2, 2])
    expect(yield* get).toBe(2)
  }).pipe(Effect.runPromise))

test("a failure is kept until it is invalidated", () =>
  Effect.gen(function* () {
    let n = 0
    const [get, invalidate] = yield* Cached.cachedInvalidate(
      Effect.suspend(() => (++n > 1 ? Effect.succeed(n) : Effect.fail("no"))),
    )
    expect(Exit.isFailure(yield* Effect.exit(get))).toBe(true)
    expect(Exit.isFailure(yield* Effect.exit(get))).toBe(true)
    yield* invalidate
    expect(yield* get).toBe(2)
    expect(yield* get).toBe(2)
  }).pipe(Effect.runPromise))
