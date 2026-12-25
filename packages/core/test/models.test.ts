import { describe, expect, beforeAll, beforeEach, afterAll } from "bun:test"
import { Duration, Effect, Fiber, Layer, Ref } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { HttpClient, HttpClientResponse } from "effect/unstable/http"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode-ai/core/effect/app-node-platform"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Global } from "@opencode-ai/core/global"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { it } from "./lib/effect"
import { readFile, rm, writeFile, utimes, mkdir } from "fs/promises"
import path from "path"

// test/preload.ts pins OPENCODE_MODELS_PATH to a fixture so other tests can
// resolve providers without network. These tests need to drive the on-disk
// cache themselves and silence the eager refresh fork. Save/restore around
// the suite — never leak the mutation to subsequent test files in the same
// bun process.
const ORIGINAL_MODELS_PATH = Flag.OPENCODE_MODELS_PATH
const ORIGINAL_DISABLE_FETCH = Flag.OPENCODE_DISABLE_MODELS_FETCH
beforeAll(() => {
  Flag.OPENCODE_MODELS_PATH = undefined
  Flag.OPENCODE_DISABLE_MODELS_FETCH = true
})
afterAll(() => {
  Flag.OPENCODE_MODELS_PATH = ORIGINAL_MODELS_PATH
  Flag.OPENCODE_DISABLE_MODELS_FETCH = ORIGINAL_DISABLE_FETCH
})

const cacheFile = path.join(Global.Path.cache, "models.json")

const fixture: Record<string, ModelsDev.Provider> = {
  acme: {
    id: "acme",
    name: "Acme",
    env: ["ACME_API_KEY"],
    models: {
      "acme-1": {
        id: "acme-1",
        name: "Acme One",
        release_date: "2026-01-01",
        attachment: false,
        reasoning: false,
        temperature: true,
        tool_call: true,
        limit: { context: 128000, output: 8192 },
      },
    },
  },
}

const fixture2: Record<string, ModelsDev.Provider> = {
  beta: {
    id: "beta",
    name: "Beta",
    env: ["BETA_API_KEY"],
    models: {
      "beta-1": {
        id: "beta-1",
        name: "Beta One",
        release_date: "2026-02-01",
        attachment: false,
        reasoning: true,
        temperature: false,
        tool_call: false,
        limit: { context: 64000, output: 4096 },
      },
    },
  },
}

interface MockState {
  body: string
  status: number
  calls: Array<{ url: string; userAgent: string | null }>
}

const makeMockClient = (state: Ref.Ref<MockState>) =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      yield* Ref.update(state, (s) => ({
        ...s,
        calls: [...s.calls, { url: request.url, userAgent: request.headers["user-agent"] ?? null }],
      }))
      const s = yield* Ref.get(state)
      return HttpClientResponse.fromWeb(request, new Response(s.body, { status: s.status }))
    }),
  )

const buildLayer = (state: Ref.Ref<MockState>) =>
  // Layer.fresh is required because the ModelsDev implementation is a module-level Layer constant,
  // and Effect.provide uses a process-global MemoMap by default — without fresh,
  // every test would reuse the cachedInvalidateWithTTL state from the first run.
  Layer.fresh(
    AppNodeBuilder.build(ModelsDev.node, [
      [LayerNodePlatform.httpClient, Layer.succeed(HttpClient.HttpClient, makeMockClient(state))],
    ]),
  )

const writeCacheText = (text: string, mtimeMs?: number) =>
  Effect.promise(async () => {
    await mkdir(Global.Path.cache, { recursive: true })
    await writeFile(cacheFile, text)
    if (mtimeMs !== undefined) {
      const t = mtimeMs / 1000
      await utimes(cacheFile, t, t)
    }
  })

const writeCache = (data: object, mtimeMs?: number) => writeCacheText(JSON.stringify(data), mtimeMs)

const provided = <A, E>(state: Ref.Ref<MockState>, eff: Effect.Effect<A, E, ModelsDev.Service>) =>
  eff.pipe(Effect.provide(buildLayer(state)))

beforeEach(async () => {
  await rm(cacheFile, { force: true })
})

afterAll(async () => {
  await rm(cacheFile, { force: true })
})

const initialState: MockState = {
  body: JSON.stringify(fixture),
  status: 200,
  calls: [],
}

describe("ModelsDev Service", () => {
  it.live("get() returns providers from disk when cache file exists", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make(initialState)
      const result = yield* provided(
        state,
        ModelsDev.Service.use((s) => s.get()),
      )
      expect(result).toEqual(fixture)
      const final = yield* Ref.get(state)
      expect(final.calls).toEqual([])
    }),
  )

  it.live("get() returns empty catalog when disk empty, fetch disabled, and no bundled snapshot is injected", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(initialState)
      const result = yield* provided(
        state,
        ModelsDev.Service.use((s) => s.get()),
      )
      expect(result).toEqual({})
      const final = yield* Ref.get(state)
      expect(final.calls).toEqual([])
    }),
  )

  it.live("get() recovers from a corrupted cache file by fetching a fresh catalog", () =>
    Effect.gen(function* () {
      yield* writeCacheText("{")
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      const context = yield* Layer.build(buildLayer(state))
      const result = yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          Flag.OPENCODE_DISABLE_MODELS_FETCH = false
        }),
        () => ModelsDev.Service.use((s) => s.get()).pipe(Effect.provide(context)),
        () =>
          Effect.sync(() => {
            Flag.OPENCODE_DISABLE_MODELS_FETCH = true
          }),
      )
      expect(result).toEqual(fixture2)
      expect(yield* Effect.promise(() => readFile(cacheFile, "utf8"))).toBe(JSON.stringify(fixture2))
      const final = yield* Ref.get(state)
      expect(final.calls.length).toBe(1)
    }),
  )

  it.live("get() is single-flight under concurrent calls", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make(initialState)
      const results = yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          return yield* Effect.all([svc.get(), svc.get(), svc.get(), svc.get(), svc.get()], {
            concurrency: "unbounded",
          })
        }),
      )
      for (const result of results) expect(result).toEqual(fixture)
    }),
  )

  it.live("get() caches across calls (later disk writes are ignored until invalidate)", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make(initialState)
      const first = yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          const a = yield* svc.get()
          // mutate disk between calls — cache should mask the change
          yield* writeCache(fixture2)
          const b = yield* svc.get()
          return { a, b }
        }),
      )
      expect(first.a).toEqual(fixture)
      expect(first.b).toEqual(fixture)
    }),
  )

  it.live("refresh(true) fetches via HttpClient and updates the cache", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      const result = yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          const before = yield* svc.get()
          yield* svc.refresh(true)
          const after = yield* svc.get()
          return { before, after }
        }),
      )
      expect(result.before).toEqual(fixture)
      expect(result.after).toEqual(fixture2)
      const final = yield* Ref.get(state)
      expect(final.calls.length).toBe(1)
      expect(final.calls[0].url).toContain("/api.json")
      expect(final.calls[0].userAgent).toContain("/cli")
    }),
  )

  it.live("refresh(false) skips fetch when on-disk file is fresh", () =>
    Effect.gen(function* () {
      // Fresh: mtime within the 5-minute TTL.
      yield* writeCache(fixture, Date.now() - 1000)
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      yield* provided(
        state,
        ModelsDev.Service.use((s) => s.refresh(false)),
      )
      const final = yield* Ref.get(state)
      expect(final.calls).toEqual([])
    }),
  )

  it.live("refresh(false) adopts a fresh catalog downloaded by another instance, without fetching", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture, Date.now() - 10 * 60 * 1000)
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      yield* provided(
        state,
        Effect.gen(function* () {
          const idle = yield* ModelsDev.Service
          const busy = yield* ModelsDev.Service.pipe(Effect.provide(buildLayer(state)))
          expect(yield* idle.get()).toEqual(fixture)
          yield* busy.refresh()
          yield* idle.refresh()
          const adopted = yield* idle.get()
          expect(adopted).toEqual(fixture2)
          // Nothing new on disk: the same object is kept.
          yield* idle.refresh()
          expect(yield* idle.get()).toBe(adopted)
        }),
      )
      expect((yield* Ref.get(state)).calls.length).toBe(1)
    }),
  )

  it.live("current() follows the shared file, and keeps the same object while its content does not change", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture, Date.now() - 4000)
      const state = yield* Ref.make(initialState)
      yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          const first = yield* svc.current()
          expect(first).toEqual(fixture)
          // Downloaded again with the same content: only its date is new.
          yield* writeCache(fixture, Date.now() - 3000)
          expect(yield* svc.current()).toBe(first)
          yield* writeCache(fixture2, Date.now() - 2000)
          const second = yield* svc.current()
          expect(second).toEqual(fixture2)
          expect(yield* svc.get()).toBe(second)
          // Neither an unreadable file nor a missing one takes away the providers in use.
          yield* writeCacheText("{")
          expect(yield* svc.current()).toBe(second)
          yield* Effect.promise(() => rm(cacheFile, { force: true }))
          expect(yield* svc.current()).toBe(second)
        }),
      )
      expect((yield* Ref.get(state)).calls).toEqual([])
    }),
  )

  it.live("refresh(false) fetches when on-disk file is stale", () =>
    Effect.gen(function* () {
      // Stale: mtime 10 minutes ago, beyond the 5-minute TTL.
      yield* writeCache(fixture, Date.now() - 10 * 60 * 1000)
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      const after = yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          yield* svc.refresh(false)
          return yield* svc.get()
        }),
      )
      const final = yield* Ref.get(state)
      expect(final.calls.length).toBe(1)
      expect(after).toEqual(fixture2)
    }),
  )

  it.live("refresh swallows HTTP errors and leaves cache intact", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make({ ...initialState, status: 500, body: "boom" })
      const result = yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          yield* svc.refresh(true)
          return yield* svc.get()
        }),
      )
      expect(result).toEqual(fixture)
      // retryTransient retries 5xx, so calls may be > 1.
      const final = yield* Ref.get(state)
      expect(final.calls.length).toBeGreaterThanOrEqual(1)
    }),
  )
})

// «Solo gratis» depends on these: a price is evidence for an hour, whatever happens to the download.
describe("ModelsDev verified prices", () => {
  const minute = 60_000
  const price = (input: number) =>
    ({
      acme: {
        ...fixture.acme,
        models: { "acme-1": { ...fixture.acme!.models["acme-1"], cost: { input, output: 0 } } },
      },
    }) as Record<string, ModelsDev.Provider>
  const free = price(0)
  const paid = price(3)

  const online = Effect.acquireRelease(
    Effect.sync(() => void (Flag.OPENCODE_DISABLE_MODELS_FETCH = false)),
    () => Effect.sync(() => void (Flag.OPENCODE_DISABLE_MODELS_FETCH = true)),
  )
  /** Simulated time starts at the real one, because file dates are real. */
  const start = Effect.gen(function* () {
    const now = Date.now()
    yield* TestClock.setTime(now)
    return now
  })
  const settle = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 3)))
  /** Moves simulated time in small steps so real file work can happen in between. */
  const waiting = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(effect)
      while (!fiber.pollUnsafe()) {
        yield* settle
        yield* TestClock.adjust("250 millis")
      }
      return yield* Fiber.join(fiber)
    })
  type Answer = { status: number; body: string } | "hang" | "refused"
  const server = (first: Answer) => {
    const state = { answer: first, calls: 0 }
    const client = HttpClient.make((request) =>
      Effect.suspend(() => {
        state.calls++
        if (state.answer === "hang") return Effect.never
        if (state.answer === "refused") return Effect.die(new Error("ECONNREFUSED"))
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(state.answer.body, { status: state.answer.status })),
        )
      }),
    )
    const layer = Layer.fresh(
      AppNodeBuilder.build(ModelsDev.node, [
        [LayerNodePlatform.httpClient, Layer.succeed(HttpClient.HttpClient, client)],
      ]),
    )
    return {
      state,
      service: Layer.build(layer).pipe(Effect.map((context) => ModelsDev.Service.pipe(Effect.provide(context)))),
    }
  }
  const ok = (body: object) => ({ status: 200, body: JSON.stringify(body) })

  for (const [name, answer] of [
    ["500", { status: 500, body: "boom" }],
    ["404", { status: 404, body: "gone" }],
    ["a page instead of the catalog", { status: 200, body: "<html>Sign in to the network</html>" }],
    ["an error in JSON", { status: 200, body: '{"error":{"message":"down"}}' }],
    ["an empty catalog", { status: 200, body: "{}" }],
    ["a refused connection", "refused"],
    ["no answer", "hang"],
  ] as const)
    it.effect(`an expired price is not confirmed with ${name}, and the next attempt recovers`, () =>
      Effect.gen(function* () {
        const now = yield* start
        yield* writeCache(free, now - 59 * minute)
        const { state, service } = server(answer)
        const models = yield* yield* service
        // Fetching is off here, so this only checks the age: no background download interferes.
        expect(yield* models.verified()).toEqual(free)
        yield* online
        yield* TestClock.adjust("1 minute")
        expect(yield* waiting(models.verified())).toBeUndefined()
        expect(state.calls).toBeGreaterThan(0)
        // Everything else keeps working with what it had, and the good file is still there.
        expect(yield* models.get()).toEqual(free)
        expect(yield* Effect.promise(() => readFile(cacheFile, "utf8"))).toBe(JSON.stringify(free))

        state.answer = ok(paid)
        yield* TestClock.adjust("15 seconds")
        expect(yield* waiting(models.verified())).toEqual(paid)
        const calls = state.calls
        expect(yield* models.verified()).toEqual(paid)
        expect(state.calls).toBe(calls)
      }),
    )

  it.effect("a file dated in the future proves nothing", () =>
    Effect.gen(function* () {
      const now = yield* start
      yield* writeCache(free, now + 24 * 60 * minute)
      const { state, service } = server(ok(paid))
      const models = yield* yield* service
      expect(yield* models.verified()).toBeUndefined()
      yield* online
      expect(yield* waiting(models.verified())).toEqual(paid)
      expect(state.calls).toBe(1)
    }),
  )

  it.effect("requests waiting for a price share one download, and stopping one does not cut the others", () =>
    Effect.gen(function* () {
      const now = yield* start
      yield* writeCache(free, now - 90 * minute)
      const { state, service } = server("hang")
      const models = yield* yield* service
      yield* online
      const first = yield* Effect.forkChild(models.verified())
      while (!state.calls) yield* settle
      const others = yield* Effect.forEach([1, 2, 3], () => Effect.forkChild(models.verified()))
      yield* settle
      yield* Fiber.interrupt(first)
      expect(others.every((fiber) => !fiber.pollUnsafe())).toBe(true)
      expect(state.calls).toBe(1)
      for (const fiber of others) expect(yield* waiting(Fiber.join(fiber))).toBeUndefined()
      expect(state.calls).toBe(1)
    }),
  )

  it.effect("renews before expiring and insists after a failure", () =>
    Effect.gen(function* () {
      const now = yield* start
      yield* writeCache(free, now - 1000)
      yield* online
      const { state, service } = server(ok(free))
      const models = yield* yield* service
      const minutes = (count: number) =>
        Effect.gen(function* () {
          for (let i = 0; i < count; i++) {
            yield* TestClock.adjust("1 minute")
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 15)))
          }
        })
      yield* models.get()
      yield* minutes(29)
      expect(state.calls).toBe(0)
      state.answer = { status: 404, body: "" }
      yield* minutes(3)
      expect(state.calls).toBe(1)
      yield* minutes(5)
      expect(state.calls).toBe(2)
      state.answer = ok(paid)
      yield* minutes(6)
      expect(state.calls).toBe(3)
      expect(yield* models.get()).toEqual(paid)
    }),
  )

  it.effect("inside the sandbox it follows the file the host keeps, without downloading", () =>
    Effect.gen(function* () {
      const file = path.join(Global.Path.cache, "from-host.json")
      const write = (data: object, mtime: number) =>
        Effect.promise(async () => {
          await mkdir(Global.Path.cache, { recursive: true })
          await writeFile(file, JSON.stringify(data))
          await utimes(file, mtime / 1000, mtime / 1000)
        })
      yield* Effect.acquireRelease(
        Effect.sync(() => void (Flag.OPENCODE_MODELS_PATH = file)),
        () =>
          Effect.promise(async () => {
            Flag.OPENCODE_MODELS_PATH = undefined
            await rm(file, { force: true })
          }),
      )
      const now = yield* start
      const { state, service } = server(ok(free))
      const models = yield* yield* service
      expect(yield* models.verified()).toBeUndefined()
      yield* write(free, now - Duration.toMillis(ModelsDev.PRICE_VALIDITY))
      expect(yield* models.verified()).toBeUndefined()
      expect(yield* models.get()).toEqual(free)
      yield* write(free, now - minute)
      expect(yield* models.verified()).toEqual(free)
      yield* write(paid, now)
      expect(yield* models.verified()).toEqual(paid)
      expect(state.calls).toBe(0)
    }),
  )
})
