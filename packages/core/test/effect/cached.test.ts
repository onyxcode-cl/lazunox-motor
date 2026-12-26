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

test("invalidation wakes waiters even if the old lookup is still running", () =>
  Effect.gen(function* () {
    const finish = yield* Deferred.make<void>()
    let n = 0
    const [get, invalidate] = yield* Cached.cachedInvalidate(
      Effect.suspend(() => (++n === 1 ? Effect.as(Deferred.await(finish), 1) : Effect.succeed(n))),
    )
    const owner = yield* get.pipe(Effect.forkChild({ startImmediately: true }))
    const first = yield* get.pipe(Effect.forkChild({ startImmediately: true }))
    const second = yield* get.pipe(Effect.forkChild({ startImmediately: true }))
    yield* invalidate
    expect(yield* Fiber.joinAll([first, second]).pipe(Effect.timeout("1 second"))).toEqual([2, 2])
    yield* Deferred.succeed(finish, undefined)
    expect(yield* Fiber.join(owner)).toBe(1)
    expect(yield* get).toBe(2)
    expect(n).toBe(2)
  }).pipe(Effect.runPromise))

test("interrupting an invalidated lookup leaves its replacement and its waiters alone", () =>
  Effect.gen(function* () {
    const replacing = yield* Deferred.make<void>()
    const finish = yield* Deferred.make<void>()
    let n = 0
    const [get, invalidate] = yield* Cached.cachedInvalidate(
      Effect.gen(function* () {
        const mine = ++n
        if (mine === 1) return yield* Effect.never
        yield* Deferred.succeed(replacing, undefined)
        yield* Deferred.await(finish)
        return mine
      }),
    )
    const owner = yield* get.pipe(Effect.forkChild({ startImmediately: true }))
    const waiting = yield* get.pipe(Effect.forkChild({ startImmediately: true }))
    yield* invalidate
    yield* Deferred.await(replacing).pipe(Effect.timeout("1 second"))
    yield* Fiber.interrupt(owner)
    const later = yield* get.pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.succeed(finish, undefined)
    expect(yield* Fiber.joinAll([waiting, later])).toEqual([2, 2])
    expect(yield* get).toBe(2)
    expect(n).toBe(2)
  }).pipe(Effect.runPromise))
