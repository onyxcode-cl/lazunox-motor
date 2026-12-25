import { Cause, Deferred, Effect, Exit, Fiber, Latch, Schema, Scope, SynchronizedRef } from "effect"

export interface Runner<A, E = never> {
  readonly state: State<A, E>
  readonly busy: boolean
  readonly ensureRunning: (work: Effect.Effect<A, E>, request?: Request) => Effect.Effect<A, E>
  readonly startShell: (work: Effect.Effect<A, E>, ready?: Latch.Latch) => Effect.Effect<A, E | Busy>
  /** Interrupts the current work. Requests still waiting for their turn, unless `stop` came later, get a new run. */
  readonly cancel: Effect.Effect<void>
  /** Number of stops so far. A request remembers the one in force when it was made. */
  readonly stops: number
  /** Marks everything requested so far as stopped. It takes effect at once; `cancelStopped` then interrupts it. */
  readonly stop: () => void
  /** Like `cancel`, but leaves alone the work that started after the last `stop`. */
  readonly cancelStopped: Effect.Effect<void>
  /**
   * Like `cancel`, but only if `check` still holds. It runs under the lock, so the work it looks at cannot end or give way to another in
   * between. Returns whether anything was interrupted.
   */
  readonly cancelIf: (check: Effect.Effect<boolean>) => Effect.Effect<boolean>
  /** The current run has read these requests, so it does not owe them another run. */
  readonly seen: (ids: Iterable<string>) => void
}

/** Something that must be served exactly once. Without `id` it only joins the current run, as an automatic resume does. */
export interface Request {
  readonly id?: string
  readonly stops: number
}

export class Cancelled extends Schema.TaggedErrorClass<Cancelled>()("RunnerCancelled", {}) {}
export class Busy extends Schema.TaggedErrorClass<Busy>()("RunnerBusy", {}) {}

interface RunHandle<A, E> {
  id: number
  done: Deferred.Deferred<A, E | Cancelled>
  fiber: Fiber.Fiber<A, E>
  stops: number
  seen: Set<string>
  /** The run for the requests that arrived too late for this one. */
  next?: PendingHandle<A, E>
}

interface ShellHandle<A, E> {
  id: number
  stops: number
  cancelled: Deferred.Deferred<void>
  ready?: Latch.Latch
  fiber: Fiber.Fiber<A, E>
}

interface PendingHandle<A, E> {
  id: number
  done: Deferred.Deferred<A, E | Cancelled>
  work: Effect.Effect<A, E>
  requests: Map<string, number>
}

export type State<A, E> =
  | { readonly _tag: "Idle" }
  | { readonly _tag: "Running"; readonly run: RunHandle<A, E> }
  | { readonly _tag: "Shell"; readonly shell: ShellHandle<A, E> }
  | { readonly _tag: "ShellThenRun"; readonly shell: ShellHandle<A, E>; readonly run: PendingHandle<A, E> }

export const make = <A, E = never>(
  scope: Scope.Scope,
  opts?: {
    onIdle?: Effect.Effect<void>
    onBusy?: Effect.Effect<void>
    onInterrupt?: Effect.Effect<A, E>
  },
): Runner<A, E> => {
  const ref = SynchronizedRef.makeUnsafe<State<A, E>>({ _tag: "Idle" })
  const idle = opts?.onIdle ?? Effect.void
  const onBusy = opts?.onBusy ?? Effect.void
  const onInterrupt = opts?.onInterrupt
  let ids = 0
  let stops = 0

  const state = () => SynchronizedRef.getUnsafe(ref)
  const next = () => {
    ids += 1
    return ids
  }

  const complete = (done: Deferred.Deferred<A, E | Cancelled>, exit: Exit.Exit<A, E>) =>
    Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
      ? Deferred.fail(done, new Cancelled()).pipe(Effect.asVoid)
      : Deferred.done(done, exit).pipe(Effect.asVoid)

  const awaitDone = (done: Deferred.Deferred<A, E | Cancelled>) =>
    Deferred.await(done).pipe(Effect.catchTag("RunnerCancelled", (e) => onInterrupt ?? Effect.die(e)))

  const interrupted = Effect.suspend(() => onInterrupt ?? Effect.die(new Cancelled()))

  // Announced while holding the lock: a run that starts meanwhile is never reported as idle.
  const idleIfCurrent = () =>
    SynchronizedRef.modifyEffect(ref, (st) =>
      (st._tag === "Idle" ? idle : Effect.void).pipe(Effect.as([undefined, st] as const)),
    )

  const pending = (work: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const done = yield* Deferred.make<A, E | Cancelled>()
      return { id: next(), done, work, requests: new Map<string, number>() } satisfies PendingHandle<A, E>
    })

  /** Requests made after the last stop. */
  const alive = (handle?: PendingHandle<A, E>) =>
    [...(handle?.requests ?? [])].flatMap(([id, at]) => (at === stops ? [id] : []))

  // Settling checks for late requests in the same step that leaves the run, so none can slip in between. Adapted from
  // OpenCode v2.6.7, packages/core/src/session/run-coordinator.ts `settle` (MIT).
  const finishRun = (id: number, done: Deferred.Deferred<A, E | Cancelled>, exit: Exit.Exit<A, E>) =>
    SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (st) {
        if (st._tag !== "Running" || st.run.id !== id) return [complete(done, exit), st] as const
        const late = st.run.next
        const teardown = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
        if (late && !teardown && alive(late).some((request) => !st.run.seen.has(request))) {
          const run = yield* startRun(late.work, late.done)
          return [complete(done, exit), { _tag: "Running", run }] as const
        }
        return [
          Effect.gen(function* () {
            yield* idleIfCurrent()
            yield* complete(done, exit)
            if (late) yield* Deferred.fail(late.done, new Cancelled())
          }),
          { _tag: "Idle" },
        ] as const
      }),
    ).pipe(Effect.flatten)

  const startRun = (
    work: Effect.Effect<A, E>,
    done: Deferred.Deferred<A, E | Cancelled>,
  ): Effect.Effect<RunHandle<A, E>> =>
    Effect.gen(function* () {
      const id = next()
      const fiber = yield* work.pipe(
        Effect.onExit((exit) => finishRun(id, done, exit)),
        Effect.forkIn(scope),
      )
      return { id, done, fiber, stops, seen: new Set<string>() } satisfies RunHandle<A, E>
    })

  const finishShell = (id: number) =>
    SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (st) {
        if (st._tag === "Shell" && st.shell.id === id) {
          return [idleIfCurrent(), { _tag: "Idle" }] as const
        }
        if (st._tag === "ShellThenRun" && st.shell.id === id) {
          const run = yield* startRun(st.run.work, st.run.done)
          return [Effect.void, { _tag: "Running", run }] as const
        }
        return [Effect.void, st] as const
      }),
    ).pipe(Effect.flatten)

  const stopShell = (shell: ShellHandle<A, E>) =>
    Effect.gen(function* () {
      if (shell.ready) yield* shell.ready.await.pipe(Effect.exit, Effect.asVoid)
      yield* Deferred.succeed(shell.cancelled, undefined).pipe(Effect.asVoid)
      yield* Fiber.interrupt(shell.fiber)
    })

  /** Waits for the run that serves this request: the current one if it got to read it, otherwise the next. */
  const awaitTurn = (run: RunHandle<A, E>, late: PendingHandle<A, E>, id: string, at: number) =>
    Deferred.await(run.done).pipe(
      Effect.exit,
      Effect.flatMap((exit) => {
        const cancelled = Exit.isFailure(exit) && Cause.squash(exit.cause) instanceof Cancelled
        if (!cancelled && run.seen.has(id)) return awaitDone(run.done)
        return at < stops ? interrupted : awaitDone(late.done)
      }),
    )

  const ensureRunning = (work: Effect.Effect<A, E>, request?: Request) =>
    SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (st) {
        // Stopped before it could start.
        if (request && request.stops < stops) return [interrupted, st] as const
        switch (st._tag) {
          case "Running": {
            if (request?.id === undefined) return [awaitDone(st.run.done), st] as const
            const late = st.run.next ?? (yield* pending(work))
            late.requests.set(request.id, stops)
            st.run.next = late
            return [awaitTurn(st.run, late, request.id, stops), st] as const
          }
          case "ShellThenRun":
            if (request?.id !== undefined) st.run.requests.set(request.id, stops)
            return [awaitDone(st.run.done), st] as const
          case "Shell": {
            const run = yield* pending(work)
            if (request?.id !== undefined) run.requests.set(request.id, stops)
            return [awaitDone(run.done), { _tag: "ShellThenRun", shell: st.shell, run }] as const
          }
          case "Idle": {
            const done = yield* Deferred.make<A, E | Cancelled>()
            const run = yield* startRun(work, done)
            return [awaitDone(done), { _tag: "Running", run }] as const
          }
        }
      }),
    ).pipe(Effect.flatten)

  const startShell = (work: Effect.Effect<A, E>, ready?: Latch.Latch): Effect.Effect<A, E | Busy> =>
    SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (st) {
        if (st._tag !== "Idle") {
          const reject: Effect.Effect<A, E | Busy> = Effect.fail(new Busy())
          return [reject, st] as const
        }
        yield* onBusy
        const id = next()
        const cancelled = yield* Deferred.make<void>()
        const fiber = yield* work.pipe(Effect.ensuring(finishShell(id)), Effect.forkChild)
        const shell = { id, stops, cancelled, ready, fiber } satisfies ShellHandle<A, E>
        return [
          Effect.gen(function* () {
            const exit = yield* Fiber.await(fiber)
            if (Exit.isSuccess(exit)) return exit.value
            if (
              Cause.hasInterruptsOnly(exit.cause) ||
              ((yield* Deferred.isDone(cancelled)) && Cause.hasInterrupts(exit.cause) && !Cause.hasDies(exit.cause))
            ) {
              if (onInterrupt) return yield* onInterrupt
              return yield* Effect.die(new Cancelled())
            }
            return yield* Effect.failCause(exit.cause)
          }),
          { _tag: "Shell", shell },
        ] as const
      }),
    ).pipe(Effect.flatten)

  /** The requests that survive a cancellation run once the interrupted work has finished cleaning up. */
  const relay = Effect.fnUntraced(function* (late: PendingHandle<A, E> | undefined, previous: Fiber.Fiber<A, E>) {
    if (!late || alive(late).length === 0) return { _tag: "Idle" } as const
    const run = yield* startRun(Fiber.await(previous).pipe(Effect.andThen(late.work)), late.done)
    return { _tag: "Running", run } as const
  })

  const interrupt = (allowed: (st: Exclude<State<A, E>, { readonly _tag: "Idle" }>) => Effect.Effect<boolean>) =>
    SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (st) {
        if (st._tag === "Idle" || !(yield* allowed(st))) return [Effect.succeed(false), st] as const
        if (st._tag === "Running") {
          const late = st.run.next
          const following = yield* relay(late, st.run.fiber)
          return [
            Effect.gen(function* () {
              yield* Fiber.interrupt(st.run.fiber)
              yield* Deferred.fail(st.run.done, new Cancelled())
              if (late && following._tag === "Idle") yield* Deferred.fail(late.done, new Cancelled())
              yield* idleIfCurrent()
              return true
            }),
            following,
          ] as const
        }
        const late = st._tag === "ShellThenRun" ? st.run : undefined
        const following = yield* relay(late, st.shell.fiber)
        return [
          Effect.gen(function* () {
            yield* stopShell(st.shell)
            if (late && following._tag === "Idle") yield* Deferred.fail(late.done, new Cancelled())
            yield* idleIfCurrent()
            return true
          }),
          following,
        ] as const
      }),
    ).pipe(Effect.flatten)

  return {
    get state() {
      return state()
    },
    get busy() {
      return state()._tag !== "Idle"
    },
    get stops() {
      return stops
    },
    stop: () => {
      stops += 1
    },
    seen: (ids) => {
      const st = state()
      if (st._tag !== "Running") return
      for (const id of ids) st.run.seen.add(id)
    },
    ensureRunning,
    startShell,
    cancel: interrupt(() => Effect.succeed(true)).pipe(Effect.asVoid),
    cancelStopped: interrupt((st) =>
      Effect.sync(() => (st._tag === "Running" ? st.run : st.shell).stops !== stops),
    ).pipe(Effect.asVoid),
    cancelIf: (check) => interrupt(() => check),
  }
}

export * as Runner from "./runner"
