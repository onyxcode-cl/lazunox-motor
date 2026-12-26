import { Cached } from "./effect/cached"
import path from "path"
import { isDeepStrictEqual } from "util"
import { Clock, Context, Duration, Effect, Fiber, Layer, Option, Schedule, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http"
import { ModelsDev } from "@opencode-ai/schema/models-dev"
import { Global } from "./global"
import { Flag } from "./flag/flag"
import { Flock } from "./util/flock"
import { Hash } from "./util/hash"
import { FSUtil } from "./fs-util"
import { InstallationChannel, InstallationVersion } from "./installation/version"
import { EventV2 } from "./event"
import { makeGlobalNode } from "./effect/app-node"
import { httpClient } from "./effect/app-node-platform"

export const CatalogModelStatus = Schema.Literals(["alpha", "beta", "deprecated"])
export type CatalogModelStatus = typeof CatalogModelStatus.Type

const InterleavedField = Schema.Union([
  Schema.Literals(["reasoning", "reasoning_content", "reasoning_text"]),
  Schema.String,
])

const USER_AGENT = `opencode/${InstallationChannel}/${InstallationVersion}/${Flag.OPENCODE_CLIENT}`

const CostTier = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cache_read: Schema.optional(Schema.Finite),
  cache_write: Schema.optional(Schema.Finite),
  tier: Schema.Struct({
    type: Schema.Literal("context"),
    size: Schema.Finite,
  }),
})

const Cost = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cache_read: Schema.optional(Schema.Finite),
  cache_write: Schema.optional(Schema.Finite),
  tiers: Schema.optional(Schema.Array(CostTier)),
  context_over_200k: Schema.optional(
    Schema.Struct({
      input: Schema.Finite,
      output: Schema.Finite,
      cache_read: Schema.optional(Schema.Finite),
      cache_write: Schema.optional(Schema.Finite),
    }),
  ),
})

const ReasoningOption = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("effort"),
    values: Schema.Array(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    type: Schema.Literal("toggle"),
  }),
  Schema.Struct({
    type: Schema.Literal("budget_tokens"),
    min: Schema.optional(Schema.Finite),
    max: Schema.optional(Schema.Finite),
  }),
])

export const Model = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  family: Schema.optional(Schema.String),
  release_date: Schema.String,
  attachment: Schema.Boolean,
  reasoning: Schema.Boolean,
  temperature: Schema.Boolean,
  tool_call: Schema.Boolean,
  reasoning_options: Schema.optional(Schema.Array(ReasoningOption)),
  interleaved: Schema.optional(
    Schema.Union([
      Schema.Boolean,
      InterleavedField,
      Schema.Struct({
        field: InterleavedField,
      }),
    ]),
  ),
  cost: Schema.optional(Cost),
  limit: Schema.Struct({
    context: Schema.Finite,
    input: Schema.optional(Schema.Finite),
    output: Schema.Finite,
  }),
  modalities: Schema.optional(
    Schema.Struct({
      input: Schema.Array(Schema.Literals(["text", "audio", "image", "video", "pdf"])),
      output: Schema.Array(Schema.Literals(["text", "audio", "image", "video", "pdf"])),
    }),
  ),
  experimental: Schema.optional(
    Schema.Struct({
      modes: Schema.optional(
        Schema.Record(
          Schema.String,
          Schema.Struct({
            cost: Schema.optional(Cost),
            provider: Schema.optional(
              Schema.Struct({
                body: Schema.optional(Schema.Record(Schema.String, Schema.MutableJson)),
                headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
              }),
            ),
          }),
        ),
      ),
    }),
  ),
  status: Schema.optional(CatalogModelStatus),
  provider: Schema.optional(
    Schema.Struct({ npm: Schema.optional(Schema.String), api: Schema.optional(Schema.String) }),
  ),
})
export type Model = Schema.Schema.Type<typeof Model>

export const Provider = Schema.Struct({
  api: Schema.optional(Schema.String),
  name: Schema.String,
  env: Schema.Array(Schema.String),
  id: Schema.String,
  npm: Schema.optional(Schema.String),
  models: Schema.Record(Schema.String, Model),
})

export type Provider = Schema.Schema.Type<typeof Provider>

export const Event = ModelsDev.Event

/** A published price is only evidence for this long after the last good download. */
export const PRICE_VALIDITY = Duration.minutes(60)
const REFRESH_AFTER = Duration.minutes(30)
const RETRY_AFTER = Duration.minutes(5)
/** Clock skew tolerated between the file system and this process. A date further ahead proves nothing. */
const SKEW = Duration.minutes(1)

/** An outage page or an error body can arrive with a 200. Only something shaped like the catalog counts as a download. */
function isCatalog(value: unknown): value is Record<string, Provider> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const providers = Object.values(value)
  return (
    providers.length > 0 &&
    providers.every(
      (item) => typeof item === "object" && item !== null && typeof item.models === "object" && item.models !== null,
    )
  )
}

declare const OPENCODE_MODELS_DEV: Record<string, Provider> | undefined

export interface Interface {
  readonly get: () => Effect.Effect<Record<string, Provider>>
  /** The catalog in the shared file right now. The object only changes when its content does, so it can be compared by identity. */
  readonly current: () => Effect.Effect<Record<string, Provider>>
  readonly refresh: (force?: boolean) => Effect.Effect<void>
  /** The catalog only if its prices were downloaded within PRICE_VALIDITY, renewing it on demand. */
  readonly verified: () => Effect.Effect<Record<string, Provider> | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ModelsDev") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const events = yield* EventV2.Service
    const http = HttpClient.filterStatusOk(
      (yield* HttpClient.HttpClient).pipe(
        HttpClient.retryTransient({
          retryOn: "errors-and-responses",
          times: 2,
          schedule: Schedule.exponential(200).pipe(Schedule.jittered),
        }),
      ),
    )

    const source = Flag.OPENCODE_MODELS_URL || "https://models.dev"
    const filepath = path.join(
      Global.Path.cache,
      source === "https://models.dev" ? "models.json" : `models-${Hash.fast(source)}.json`,
    )
    // The file prices are read from. With OPENCODE_MODELS_PATH someone else keeps it current (the sandbox host does).
    const shared = Flag.OPENCODE_MODELS_PATH ?? filepath
    const ttl = Duration.minutes(5)
    const lockKey = `models-dev:${filepath}`

    const modified = Effect.fnUntraced(function* () {
      const stat = yield* fs.stat(shared).pipe(Effect.catch(() => Effect.succeed(undefined)))
      return stat && Option.getOrElse(stat.mtime, () => new Date(0)).getTime()
    })

    const within = Effect.fnUntraced(function* (mtime: number | undefined, limit: Duration.Duration) {
      if (mtime === undefined) return false
      const age = (yield* Clock.currentTimeMillis) - mtime
      return age >= -Duration.toMillis(SKEW) && age < Duration.toMillis(limit)
    })

    const fresh = Effect.fnUntraced(function* () {
      return yield* within(yield* modified(), ttl)
    })

    // Version of the shared file behind the in-memory catalog. `disk` is false when it is the bundled snapshot.
    let loaded: { mtime: number | undefined; disk: boolean } | undefined
    let last: Record<string, Provider> | undefined
    const keepSame = (catalog: Record<string, Provider>) =>
      (last = last && isDeepStrictEqual(last, catalog) ? last : catalog)

    const fetchApi = Effect.fn("ModelsDev.fetchApi")(function* () {
      return yield* HttpClientRequest.get(`${source}/api.json`).pipe(
        HttpClientRequest.setHeader("User-Agent", USER_AGENT),
        http.execute,
        Effect.flatMap((res) => res.text),
        Effect.timeout("10 seconds"),
      )
    })

    const loadFromDisk = fs.readJson(shared).pipe(
      Effect.catch((error) => {
        if (
          Flag.OPENCODE_MODELS_PATH === undefined &&
          error._tag === "FileSystemError" &&
          error.method === "readJson"
        ) {
          return fs.remove(filepath, { force: true }).pipe(Effect.ignore, Effect.as(undefined))
        }
        return Effect.succeed(undefined)
      }),
      Effect.map((v) => (isCatalog(v) ? v : undefined)),
    )

    const loadSnapshot = Effect.sync(() =>
      typeof OPENCODE_MODELS_DEV === "undefined" ? undefined : OPENCODE_MODELS_DEV,
    )

    const fetchAndWrite = Effect.fn("ModelsDev.fetchAndWrite")(function* () {
      const text = yield* fetchApi()
      const catalog = yield* Effect.try({
        try: () => JSON.parse(text) as unknown,
        catch: () => new Error("The downloaded catalog is not JSON"),
      })
      if (!isCatalog(catalog)) return yield* Effect.fail(new Error("The downloaded file is not a model catalog"))
      const tempfile = `${filepath}.${process.pid}.${Date.now()}.tmp`
      yield* fs.writeWithDirs(tempfile, text).pipe(
        Effect.andThen(fs.rename(tempfile, filepath)),
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* fs.remove(tempfile, { force: true }).pipe(Effect.ignore)
            return yield* Effect.fail(error)
          }),
        ),
      )
      return catalog
    })

    const populate = Effect.gen(function* () {
      const mtime = yield* modified()
      const fromDisk = yield* loadFromDisk
      loaded = { mtime, disk: fromDisk !== undefined }
      if (fromDisk) return keepSame(fromDisk)
      // An unreadable file confirms no price, but the providers already in use do not disappear because of it.
      if (last) return last
      const snapshot = yield* loadSnapshot
      if (snapshot) return keepSame(snapshot)
      if (Flag.OPENCODE_DISABLE_MODELS_FETCH) return {}
      // Flock is cross-process: concurrent opencode CLIs can race on this cache file.
      const catalog = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Flock.effect(lockKey)
          return yield* fetchAndWrite()
        }),
      )
      loaded = { mtime: yield* modified(), disk: true }
      return keepSame(catalog)
    }).pipe(Effect.withSpan("ModelsDev.populate"), Effect.orDie)

    const [cachedGet, invalidate] = yield* Cached.cachedInvalidate(populate)

    const get = (): Effect.Effect<Record<string, Provider>> => cachedGet

    // Another instance (the server and the app runtime each have one, and so does every engine sharing this cache) may have
    // downloaded the catalog. A fresh file then means there is nothing to fetch, not that our copy is current.
    const adopt = Effect.fnUntraced(function* () {
      if (!loaded) return
      const mtime = yield* modified()
      // `loaded` may have been cleared by another request while the file was being checked.
      if (!loaded || mtime === undefined || loaded.mtime === mtime) return
      loaded = undefined
      yield* invalidate
      yield* events.publish(Event.Refreshed, {})
    })

    // Whoever writes the file (another engine, or the app for a sandboxed one) does not tell this process.
    const current = Effect.fnUntraced(function* () {
      yield* adopt()
      return yield* get()
    })

    const refresh = Effect.fn("ModelsDev.refresh")(function* (force = false) {
      if (!force && (Flag.OPENCODE_MODELS_PATH !== undefined || (yield* fresh()))) return yield* adopt()
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Flock.effect(lockKey)
          // Re-check under the lock: another process may have refreshed between
          // our outer check and lock acquisition.
          if (!force && (yield* fresh())) return yield* adopt()
          yield* fetchAndWrite()
          loaded = undefined
          yield* invalidate
          yield* events.publish(Event.Refreshed, {})
        }),
      ).pipe(
        Effect.tapCause((cause) => Effect.logError("Failed to fetch models.dev", { cause: cause })),
        Effect.ignore,
      )
    })

    // Requests that need a price at the same time wait for one download. It belongs to the service, so stopping the turn
    // that started it does not cut it for the others.
    const scope = yield* Effect.scope
    let running: Fiber.Fiber<void> | undefined
    let attempted = Number.NEGATIVE_INFINITY
    const renew = Effect.fnUntraced(function* () {
      if (!running || running.pollUnsafe()) {
        attempted = yield* Clock.currentTimeMillis
        running = yield* refresh().pipe(Effect.forkIn(scope))
      }
      yield* Fiber.await(running)
    })

    const verified = Effect.fn("ModelsDev.verified")(function* () {
      const valid = Effect.fnUntraced(function* () {
        const catalog = yield* current()
        return loaded?.disk && (yield* within(loaded.mtime, PRICE_VALIDITY)) ? catalog : undefined
      })
      const catalog = yield* valid()
      if (catalog || Flag.OPENCODE_DISABLE_MODELS_FETCH || Flag.OPENCODE_MODELS_PATH !== undefined) return catalog
      yield* renew().pipe(Effect.timeoutOption("15 seconds"))
      return yield* valid()
    })

    // Renews halfway through the validity, so one failed download does not leave the prices unconfirmed.
    const keep = Effect.gen(function* () {
      yield* adopt()
      if (yield* within(yield* modified(), REFRESH_AFTER)) return
      const wait = Math.abs((yield* Clock.currentTimeMillis) - attempted)
      if (wait >= Duration.toMillis(RETRY_AFTER)) yield* renew()
    })

    if (!Flag.OPENCODE_DISABLE_MODELS_FETCH && !process.argv.includes("--get-yargs-completions")) {
      // Schedule.spaced runs the effect once, then waits between completions.
      yield* Effect.forkScoped(
        renew().pipe(
          Effect.andThen(keep.pipe(Effect.delay("1 minute"), Effect.repeat(Schedule.forever))),
          Effect.ignore,
        ),
      )
    }

    return Service.of({ get, current, refresh, verified })
  }),
)

export const node = makeGlobalNode({ service: Service, layer: layer, deps: [FSUtil.node, EventV2.node, httpClient] })

export * as ModelsDev from "./models-dev"
