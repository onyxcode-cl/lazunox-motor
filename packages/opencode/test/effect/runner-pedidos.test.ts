import { describe, expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Latch, Scope } from "effect"
import { Runner } from "@/effect/runner"
import { it } from "../lib/effect"

// Lazunox: a request that arrives when the current run can no longer read it gets its own run, exactly once.

const yields = (times: number) =>
  Effect.forEach(Array.from({ length: times }), () => Effect.yieldNow, { discard: true })

/** A session in miniature: each run reads what is saved, answers it, and then takes a while to settle. */
const setup = Effect.gen(function* () {
  const scope = yield* Scope.Scope
  const saved: string[] = []
  const answered = new Map<string, number>()
  const log: string[] = []
  const settling = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  let runs = 0
  const runner: Runner.Runner<string> = Runner.make<string>(scope, {
    onIdle: Effect.sync(() => void log.push("idle")),
    onInterrupt: Effect.succeed("interrupted"),
  })
  const latest = () => `run ${Math.max(...answered.values())}`
  const work = Effect.gen(function* () {
    const read = saved.filter((id) => !answered.has(id))
    runner.seen(saved)
    // Everything was already answered: like the session loop, it closes without asking the model again.
    if (read.length === 0) return latest()
    const run = ++runs
    log.push(`run ${run}`)
    for (const id of read) answered.set(id, run)
    yield* Deferred.succeed(settling, undefined)
    yield* Deferred.await(release)
    return latest()
  })
  const request = (id: string, stops = runner.stops) => {
    saved.push(id)
    return runner.ensureRunning(work, { id, stops })
  }
  const stop = Effect.sync(runner.stop).pipe(Effect.andThen(runner.cancelStopped))
  return { runner, work, request, stop, saved, answered, log, settling, release, runs: () => runs }
})

describe("Runner requests", () => {
  it.live(
    "a late request gets the next run and its own result, without going idle in between",
    Effect.gen(function* () {
      const s = yield* setup
      const first = yield* s.request("a").pipe(Effect.forkChild)
      yield* Deferred.await(s.settling)
      const second = yield* s.request("b").pipe(Effect.forkChild)
      const third = yield* s.request("c").pipe(Effect.forkChild)
      yield* yields(20)
      yield* Deferred.succeed(s.release, undefined)
      expect(yield* Fiber.join(first)).toBe("run 1")
      expect(yield* Fiber.join(second)).toBe("run 2")
      expect(yield* Fiber.join(third)).toBe("run 2")
      expect(s.log).toEqual(["run 1", "run 2", "idle"])
    }),
  )

  it.live(
    "a request the current run already read does not start another",
    Effect.gen(function* () {
      const s = yield* setup
      const first = yield* s.request("a").pipe(Effect.forkChild)
      yield* Deferred.await(s.settling)
      s.runner.seen(["b"])
      const second = yield* s.request("b").pipe(Effect.forkChild)
      yield* yields(20)
      yield* Deferred.succeed(s.release, undefined)
      expect(yield* Fiber.join(first)).toBe("run 1")
      expect(yield* Fiber.join(second)).toBe("run 1")
      expect(s.log).toEqual(["run 1", "idle"])
    }),
  )

  it.live(
    "callers without a request only join",
    Effect.gen(function* () {
      const s = yield* setup
      const first = yield* s.request("a").pipe(Effect.forkChild)
      yield* Deferred.await(s.settling)
      const joined = yield* s.runner.ensureRunning(s.work, { stops: s.runner.stops }).pipe(Effect.forkChild)
      yield* yields(20)
      yield* Deferred.succeed(s.release, undefined)
      yield* Fiber.join(first)
      expect(yield* Fiber.join(joined)).toBe("run 1")
      expect(s.log).toEqual(["run 1", "idle"])
    }),
  )

  it.live(
    "a stop drops earlier requests even if the run ends by itself first",
    Effect.gen(function* () {
      const s = yield* setup
      const before = s.runner.stops
      const first = yield* s.request("a").pipe(Effect.forkChild)
      yield* Deferred.await(s.settling)
      const second = yield* s.request("b").pipe(Effect.forkChild)
      yield* yields(20)
      s.runner.stop()
      yield* Deferred.succeed(s.release, undefined)
      expect(yield* Fiber.join(first)).toBe("run 1")
      expect(yield* Fiber.join(second)).toBe("interrupted")
      yield* s.runner.cancelStopped
      // Received before the stop, but it took longer to be saved.
      expect(yield* s.request("c", before)).toBe("interrupted")
      expect(s.runs()).toBe(1)
      expect(s.runner.busy).toBe(false)
    }),
  )

  it.live(
    "a stopped request does not receive the result of the one that replaced it",
    Effect.gen(function* () {
      const s = yield* setup
      const first = yield* s.request("a").pipe(Effect.forkChild)
      yield* Deferred.await(s.settling)
      const stopped = yield* s.request("b").pipe(Effect.forkChild)
      yield* yields(20)
      s.runner.stop()
      const after = yield* s.request("c").pipe(Effect.forkChild)
      yield* yields(20)
      yield* Deferred.succeed(s.release, undefined)
      expect(yield* Fiber.join(first)).toBe("run 1")
      expect(yield* Fiber.join(stopped)).toBe("interrupted")
      expect(yield* Fiber.join(after)).toBe("run 2")
      // The new run is not what was stopped.
      yield* s.runner.cancelStopped
      expect(s.log).toEqual(["run 1", "run 2", "idle"])
    }),
  )

  it.live(
    "a request made after the stop runs once the stopped work has cleaned up",
    Effect.gen(function* () {
      const s = yield* setup
      const cleaning = yield* Deferred.make<void>()
      const cleaned = yield* Deferred.make<void>()
      const started = yield* Deferred.make<void>()
      const first = yield* s.runner
        .ensureRunning(
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Deferred.succeed(cleaning, undefined).pipe(Effect.andThen(Deferred.await(cleaned))),
            ),
          ),
          { id: "a", stops: s.runner.stops },
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(started)
      const early = yield* s.request("b").pipe(Effect.forkChild)
      yield* yields(20)
      s.runner.stop()
      const late = yield* s.request("c").pipe(Effect.forkChild)
      yield* yields(20)
      const stopping = yield* s.runner.cancelStopped.pipe(Effect.forkChild)
      yield* Deferred.await(cleaning)
      yield* yields(20)
      expect(s.runs()).toBe(0)
      yield* Deferred.succeed(s.release, undefined)
      yield* Deferred.succeed(cleaned, undefined)
      yield* Fiber.join(stopping)
      expect(yield* Fiber.join(first)).toBe("interrupted")
      expect(yield* Fiber.join(early)).toBe("interrupted")
      expect(yield* Fiber.join(late)).toBe("run 1")
      expect(s.log).toEqual(["run 1", "idle"])
    }),
  )

  it.live(
    "a failed run and a cancelled wait still hand over to the late request",
    Effect.gen(function* () {
      const s = yield* setup
      yield* Deferred.succeed(s.release, undefined)
      for (const cancel of [false, true]) {
        const ready = yield* Deferred.make<void>()
        const fail = yield* Deferred.make<void>()
        const first = yield* s.runner
          .ensureRunning(
            Deferred.succeed(ready, undefined).pipe(
              Effect.andThen(Deferred.await(fail)),
              Effect.andThen(Effect.die("boom")),
            ),
          )
          .pipe(Effect.exit, Effect.forkChild)
        yield* Deferred.await(ready)
        const late = yield* s.request(`late ${cancel}`).pipe(Effect.forkChild)
        yield* yields(20)
        yield* cancel ? s.runner.cancel : Deferred.succeed(fail, undefined)
        expect(Exit.isFailure(yield* Fiber.join(first))).toBe(!cancel)
        expect(yield* Fiber.join(late)).toBe(cancel ? "run 2" : "run 1")
        expect(s.runner.busy).toBe(false)
      }
    }),
  )

  it.live(
    "a stop during a shell drops the queued request, not the one made afterwards",
    Effect.gen(function* () {
      const s = yield* setup
      yield* Deferred.succeed(s.release, undefined)
      for (const after of [false, true]) {
        const ready = yield* Latch.make()
        const shell = yield* s.runner
          .startShell(ready.open.pipe(Effect.andThen(Effect.never)), ready)
          .pipe(Effect.forkChild)
        yield* ready.await
        const before = yield* s.request(`before ${after}`).pipe(Effect.forkChild)
        yield* yields(20)
        const runs = s.runs()
        s.runner.stop()
        const later = after ? yield* s.request("after").pipe(Effect.forkChild) : undefined
        yield* yields(20)
        yield* s.runner.cancelStopped
        expect(yield* Fiber.join(shell)).toBe("interrupted")
        const result = yield* Fiber.join(before)
        if (later) expect(yield* Fiber.join(later)).toBe(`run ${runs + 1}`)
        if (!later) expect(result).toBe("interrupted")
        expect(s.runs()).toBe(runs + (after ? 1 : 0))
        expect(s.runner.busy).toBe(false)
      }
    }),
  )

  it.live(
    "a shell stopped while it prepares knows it before opening ready",
    Effect.gen(function* () {
      const s = yield* setup
      for (const stop of [true, false]) {
        const ready = yield* Latch.make()
        const preparing = yield* Latch.make()
        const prepared = yield* Latch.make()
        const seen: boolean[] = []
        let stopped = false
        const work = Effect.uninterruptible(
          preparing.open.pipe(
            Effect.andThen(prepared.await),
            Effect.andThen(ready.open),
            // The same step that opens it: the interruption cannot have arrived yet.
            Effect.andThen(Effect.sync(() => void seen.push(stopped))),
            Effect.as("shell"),
          ),
        )
        const shell = yield* s.runner.startShell(work, ready, () => void (stopped = true)).pipe(Effect.forkChild)
        yield* preparing.await
        const stopping = stop ? yield* s.runner.cancel.pipe(Effect.forkChild) : undefined
        yield* yields(20)
        yield* prepared.open
        yield* Fiber.await(shell)
        if (stopping) yield* Fiber.join(stopping)
        expect(seen).toEqual([stop])
        expect(s.runner.busy).toBe(false)
      }
    }),
  )

  it.live(
    "no arrival time loses or repeats a request",
    Effect.gen(function* () {
      for (const delay of Array.from({ length: 120 }, (_, i) => i)) {
        const s = yield* setup
        const first = yield* s.request("a").pipe(Effect.forkChild)
        const open = yield* yields(20).pipe(Effect.andThen(Deferred.succeed(s.release, undefined)), Effect.forkChild)
        yield* yields(Math.floor(delay / 3))
        const second = yield* s.request("b").pipe(Effect.forkChild)
        yield* yields(delay % 3)
        const third = yield* s.request("c").pipe(Effect.forkChild)
        yield* Fiber.join(open)
        yield* Fiber.join(first)
        expect(yield* Fiber.join(second)).toBe(`run ${s.answered.get("b")}`)
        expect(yield* Fiber.join(third)).toBe(`run ${s.answered.get("c")}`)
        expect(s.runner.busy).toBe(false)
        expect(s.log.at(-1)).toBe("idle")
      }
    }),
  )

  it.live(
    "whoever was being served when the wait is cancelled gets the result of the run that replaces it",
    Effect.gen(function* () {
      const s = yield* setup
      yield* Deferred.succeed(s.release, undefined)
      const ready = yield* Deferred.make<void>()
      const cleaning = yield* Deferred.make<void>()
      const cleaned = yield* Deferred.make<void>()
      const order: string[] = []
      let waits = true
      const work = Effect.suspend(() => {
        order.push("start")
        if (!waits) return s.work
        waits = false
        return Deferred.succeed(ready, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() =>
            Deferred.succeed(cleaning, undefined).pipe(
              Effect.andThen(Deferred.await(cleaned)),
              Effect.andThen(Effect.sync(() => void order.push("clean"))),
            ),
          ),
        )
      })
      s.saved.push("a")
      const first = yield* s.runner.ensureRunning(work, { id: "a", stops: 0 }).pipe(Effect.forkChild)
      yield* Deferred.await(ready)
      expect(s.runner.pending).toEqual(["a"])
      s.saved.push("b")
      s.runner.register({ id: "b", stops: 0 })
      const cancels = [yield* s.runner.cancel.pipe(Effect.forkChild)]
      yield* Deferred.await(cleaning)
      const second = yield* s.runner.ensureRunning(work, { id: "b", stops: 0 }).pipe(Effect.forkChild)
      // A second cancellation cannot start the new run before the first one has cleaned up.
      cancels.push(yield* s.runner.cancel.pipe(Effect.forkChild))
      yield* yields(50)
      expect(order).toEqual(["start"])
      yield* Deferred.succeed(cleaned, undefined)
      yield* Effect.forEach(cancels, Fiber.join)
      expect(yield* Fiber.join(first)).toBe("run 1")
      expect(yield* Fiber.join(second)).toBe("run 1")
      expect(order).toEqual(["start", "clean", "start"])
      expect(s.runner.pending).toEqual([])
      expect(s.log).toEqual(["run 1", "idle"])
    }),
  )

  it.live(
    "a stop ends every wait, also for work that was already replaced",
    Effect.gen(function* () {
      const s = yield* setup
      const ready = yield* Deferred.make<void>()
      const work = Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never))
      const first = yield* s.runner.ensureRunning(work, { id: "a", stops: 0 }).pipe(Effect.forkChild)
      yield* Deferred.await(ready)
      yield* s.runner.cancel
      expect(s.runner.busy).toBe(true)
      s.runner.stop()
      expect(s.runner.pending).toEqual([])
      yield* s.runner.cancelStopped
      expect(yield* Fiber.join(first)).toBe("interrupted")
      expect(s.runner.busy).toBe(false)
      // Saved before the stop, registered after it.
      s.runner.register({ id: "b", stops: 0 })
      expect(s.runner.pending).toEqual([])
    }),
  )
})

/** A is stopped and its closure is held back until `release`. */
const closing = Effect.gen(function* () {
  const s = yield* setup
  const began = yield* Deferred.make<void>()
  const cleaning = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  const first = yield* s.runner
    .ensureRunning(
      Deferred.succeed(began, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(cleaning, undefined).pipe(Effect.andThen(Deferred.await(release)))),
      ),
      { id: "a", stops: 0 },
    )
    .pipe(Effect.forkChild)
  yield* Deferred.await(began)
  s.runner.stop()
  const stopping = yield* s.runner.cancelStopped.pipe(Effect.forkChild)
  yield* Deferred.await(cleaning)
  return { ...s, first, stopping, free: Deferred.succeed(release, undefined) }
})

describe("Runner work that waits for the previous one to clean up", () => {
  for (const kind of ["shell", "run"] as const)
    it.live(
      `a stopped ${kind} never starts, whatever the moment, and the next request runs once`,
      Effect.gen(function* () {
        for (let i = 0; i < 20; i++) {
          const s = yield* closing
          const steps: string[] = []
          const ready = yield* Latch.make()
          const work = Effect.uninterruptible(
            Effect.sync(() => {
              steps.push("B")
              return "B"
            }).pipe(Effect.ensuring(ready.open)),
          )
          const second = yield* (
            kind === "shell"
              ? s.runner.startShell(work, ready)
              : s.runner.ensureRunning(work, { id: "b", stops: s.runner.stops })
          ).pipe(Effect.forkChild)
          yield* yields(1 + i)
          expect(s.runner.busy).toBe(true)
          s.runner.stop()
          const stopping = yield* s.runner.cancelStopped.pipe(Effect.forkChild)
          yield* yields(i % 5)
          const third = yield* s.runner
            .ensureRunning(
              Effect.sync(() => {
                steps.push("C")
                return "C"
              }),
              { id: "c", stops: s.runner.stops },
            )
            .pipe(Effect.forkChild)
          yield* yields(20 - i)
          expect(steps).toEqual([])
          yield* s.free
          expect(yield* Fiber.join(second)).toBe("interrupted")
          expect(yield* Fiber.join(third)).toBe("C")
          yield* Effect.forEach([s.stopping, stopping, s.first], (f) => Fiber.await(f as Fiber.Fiber<unknown, unknown>))
          expect(steps).toEqual(["C"])
        }
      }),
    )

  it.live(
    "cancelIf stops only its own work and forgets its requests",
    Effect.gen(function* () {
      const s = yield* setup
      const first = yield* s.request("a").pipe(Effect.forkChild)
      yield* Deferred.await(s.settling)
      const later = yield* s.request("b").pipe(Effect.forkChild)
      yield* yields(20)
      const { work } = s.runner.current!
      const stopped: string[] = []
      const target = (id: string, at = work) => ({ work: at, requests: [id], onStop: () => void stopped.push(id) })
      // Another work, and a request that still waits behind this one.
      expect(yield* s.runner.cancelIf(target("a", work + 1))).toBe(false)
      expect(yield* s.runner.cancelIf(target("b"))).toBe(false)
      expect(s.runner.pending).toEqual(["a", "b"])
      expect(yield* s.runner.cancelIf(target("a"))).toBe(true)
      yield* Deferred.succeed(s.release, undefined)
      expect(stopped).toEqual(["a"])
      expect(yield* Fiber.join(later)).toBe("run 2")
      yield* Fiber.join(first)
      expect(s.runner.pending).toEqual([])
      expect(s.runner.current).toBeUndefined()
    }),
  )
})
