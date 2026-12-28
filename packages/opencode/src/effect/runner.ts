import { Cause, Deferred, Effect, Exit, Fiber, Latch, Schema, Scope, SynchronizedRef } from "effect"

export interface Runner<A, E = never> {
  readonly state: State<A, E>
  readonly busy: boolean
  readonly ensureRunning: (work: Effect.Effect<A, E>, request?: Request) => Effect.Effect<A, E>
  /** `onStop` runs as soon as a stop is decided. The interruption itself only arrives after `ready`: work that opens it checks first. */
  readonly startShell: (
    work: Effect.Effect<A, E>,
    ready?: Latch.Latch,
    onStop?: () => void,
  ) => Effect.Effect<A, E | Busy>
  /** Interrupts the current work. Requests without a finished run, unless `stop` came later, get a new one together. */
  readonly cancel: Effect.Effect<void>
  /** Number of stops so far. A request remembers the one in force when it was made. */
  readonly stops: number
  /** Marks everything requested so far as stopped. It takes effect at once; `cancelStopped` then interrupts it. */
  readonly stop: () => void
  /** Like `cancel`, but leaves alone the work that started after the last `stop`. */
  readonly cancelStopped: Effect.Effect<void>
  /** Like `cancel`, but only while `target.work` is the current work, and its requests do not get another run. */
  readonly cancelIf: (target: Target) => Effect.Effect<boolean>
  /** Identifies the current work for `cancelIf`. */
  readonly current: { readonly work: number; readonly shell: boolean } | undefined
  /** The current run has read these requests, so it does not owe them another run. */
  readonly seen: (ids: Iterable<string>) => void
  /** Counts a saved request as pending before it asks for its run, which can take a moment. */
  readonly register: (request: Request) => void
  /** Requests made after the last stop whose run has not finished. */
  readonly pending: string[]
}

/** Something that must be served exactly once. Without `id` it only joins the current run, as an automatic resume does. */
export interface Request {
  readonly id?: string
  readonly stops: number
}

export interface Target {
  readonly work: number
  /** Stopped along with the work. The rest of the pending requests keep their run. */
  readonly requests: readonly string[]
  /** Requests that hang from the stopped ones, such as a result of work they started. Read in the step that stops: dropped with them, even if they arrived late. */
  readonly dependents?: () => readonly string[]
  /** Runs in the same step that stops the work. It cannot fail, so nothing is left half stopped. */
  readonly onStop: () => void
}

export class Cancelled extends Schema.TaggedErrorClass<Cancelled>()("RunnerCancelled", {}) {}
export class Busy extends Schema.TaggedErrorClass<Busy>()("RunnerBusy", {}) {}

/** Interrupted work ends first: until then the next one only waits. Whoever stops it and whoever starts it decide in a single step. */
interface Gate {
  phase: "waiting" | "started" | "discarded"
}

interface RunHandle<A, E> {
  id: number
  gate: Gate
  done: Deferred.Deferred<A, E | Cancelled>
  fiber: Fiber.Fiber<A, E>
  work: Effect.Effect<A, E>
  stops: number
  seen: Set<string>
  /** The run for the requests that arrived too late for this one. */
  next?: PendingHandle<A, E>
}

interface ShellHandle<A, E> {
  id: number
  gate: Gate
  stops: number
  cancelled: Deferred.Deferred<void>
  ready?: Latch.Latch
  onStop?: () => void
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
  /** Requests without a finished run, with the number of stops there were when they asked for it. */
  const owed = new Map<string, number>()
  /** Interrupted runs whose callers wait for the run that replaces them. */
  const replaced = new Set<number>()
  /** Interrupted work that is still cleaning up. Nothing new starts until it ends, even if the runner already looks idle. */
  const cleaning = new Set<Fiber.Fiber<unknown, unknown>>()

  const identify = (st: State<A, E>) =>
    st._tag === "Idle" ? undefined : st._tag === "Running" ? st.run.id : st.shell.id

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

  const register = (request: Request) => {
    if (request.id !== undefined && request.stops === stops) owed.set(request.id, stops)
  }

  const owing = () => [...owed].flatMap(([id, at]) => (at === stops ? [id] : []))

  /** Requests made after the last stop. */
  const alive = (handle?: PendingHandle<A, E>) =>
    [...(handle?.requests ?? [])].flatMap(([id, at]) => (at === stops ? [id] : []))

  // Settling checks for late requests in the same step that leaves the run, so none can slip in between. Adapted from
  // OpenCode v2.6.7, packages/core/src/session/run-coordinator.ts `settle` (MIT).
  const finishRun = (id: number, done: Deferred.Deferred<A, E | Cancelled>, exit: Exit.Exit<A, E>) =>
    SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (st) {
        const teardown = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
        if (st._tag !== "Running" || st.run.id !== id)
          return [replaced.delete(id) && teardown ? Effect.void : complete(done, exit), st] as const
        const late = st.run.next
        const unread = teardown ? [] : alive(late).filter((request) => !st.run.seen.has(request))
        for (const request of owed.keys()) if (!unread.includes(request)) owed.delete(request)
        if (late && unread.length > 0) {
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

  /** Called while holding the lock, in the same step that stops serving the work. */
  const release = (fiber: Fiber.Fiber<unknown, unknown>) => {
    cleaning.add(fiber)
    fiber.addObserver(() => cleaning.delete(fiber))
  }

  // Interruptible: cancelling who waits does not free the others, because the work they wait for stays in `cleaning`.
  const cleaned = Effect.suspend(() => Effect.forEach([...cleaning], (fiber) => Fiber.await(fiber), { discard: true }))

  const enter = (gate: Gate, work: Effect.Effect<A, E>) =>
    cleaned.pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (gate.phase === "discarded") return Effect.interrupt
          gate.phase = "started"
          return work
        }),
      ),
    )

  /** `false`: it was still waiting and will never start. */
  const started = (gate: Gate) => {
    if (gate.phase === "waiting") gate.phase = "discarded"
    return gate.phase === "started"
  }

  const startRun = (
    work: Effect.Effect<A, E>,
    done: Deferred.Deferred<A, E | Cancelled>,
  ): Effect.Effect<RunHandle<A, E>> =>
    Effect.gen(function* () {
      const id = next()
      const gate: Gate = { phase: "waiting" }
      const fiber = yield* enter(gate, work).pipe(
        Effect.onExit((exit) => finishRun(id, done, exit)),
        Effect.forkIn(scope),
      )
      return { id, gate, done, fiber, work, stops, seen: new Set<string>() } satisfies RunHandle<A, E>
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

  const stopShell = (shell: ShellHandle<A, E>, began: boolean) =>
    Effect.gen(function* () {
      // Once started, it opens `ready` when there is something to clean up.
      if (began && shell.ready) yield* shell.ready.await.pipe(Effect.exit, Effect.asVoid)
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
        if (request) register(request)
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

  const startShell = (
    work: Effect.Effect<A, E>,
    ready?: Latch.Latch,
    onStop?: () => void,
  ): Effect.Effect<A, E | Busy> =>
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
        const gate: Gate = { phase: "waiting" }
        const fiber = yield* enter(gate, work).pipe(Effect.ensuring(finishShell(id)), Effect.forkChild)
        const shell = { id, gate, stops, cancelled, ready, onStop, fiber } satisfies ShellHandle<A, E>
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
    release(previous)
    if (!late || owing().length === 0) return { _tag: "Idle" } as const
    return { _tag: "Running", run: yield* startRun(late.work, late.done) } as const
  })

  const interrupt = (allowed: (st: Exclude<State<A, E>, { readonly _tag: "Idle" }>) => Effect.Effect<boolean>) =>
    SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (st) {
        if (st._tag === "Idle" || !(yield* allowed(st))) return [Effect.succeed(false), st] as const
        if (st._tag === "Running") {
          started(st.run.gate)
          // Whoever sent a request that this run was serving, and that nobody stopped, waits for the next one.
          const served =
            st.run.stops === stops && owing().some((id) => !st.run.next?.requests.has(id) || st.run.seen.has(id))
          const late = st.run.next ?? (served ? yield* pending(st.run.work) : undefined)
          const following = yield* relay(late, st.run.fiber)
          if (late && served) {
            replaced.add(st.run.id)
            yield* Deferred.await(late.done).pipe(
              Effect.exit,
              Effect.flatMap((exit) => Deferred.done(st.run.done, exit)),
              Effect.forkIn(scope),
            )
          }
          return [
            Effect.gen(function* () {
              yield* Fiber.interrupt(st.run.fiber)
              yield* cleaned
              if (!served) yield* Deferred.fail(st.run.done, new Cancelled())
              if (late && following._tag === "Idle") yield* Deferred.fail(late.done, new Cancelled())
              yield* idleIfCurrent()
              return true
            }),
            following,
          ] as const
        }
        const began = started(st.shell.gate)
        st.shell.onStop?.()
        const late = st._tag === "ShellThenRun" ? st.run : undefined
        const following = yield* relay(late, st.shell.fiber)
        return [
          Effect.gen(function* () {
            yield* stopShell(st.shell, began)
            yield* cleaned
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
    register,
    get pending() {
      return owing()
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
    cancelIf: (target) =>
      interrupt(
        Effect.fnUntraced(function* (st) {
          if (identify(st) !== target.work) return false
          // Still waiting behind the current run, which serves someone else.
          if (
            st._tag === "Running" &&
            target.requests.some((id) => st.run.next?.requests.has(id) && !st.run.seen.has(id))
          )
            return false
          for (const id of [...target.requests, ...(target.dependents?.() ?? [])]) {
            owed.delete(id)
            if (st._tag === "Running") st.run.next?.requests.delete(id)
          }
          target.onStop()
          return true
        }),
      ),
    get current() {
      const st = state()
      const work = identify(st)
      return work === undefined ? undefined : { work, shell: st._tag !== "Running" }
    },
  }
}

export * as Runner from "./runner"
