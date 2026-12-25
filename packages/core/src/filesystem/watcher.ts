export * as Watcher from "./watcher"

// @ts-ignore
import { createWrapper } from "@parcel/watcher/wrapper"
import type ParcelWatcher from "@parcel/watcher"
import { makeLocationNode } from "../effect/app-node"
import { Cause, Context, Effect, Layer, Scope } from "effect"
import { FileSystemWatcher } from "@opencode-ai/schema/filesystem-watcher"
import path from "path"
import { Config } from "../config"
import { EventV2 } from "../event"
import { Flag } from "../flag/flag"
import { FSUtil } from "../fs-util"
import { Git } from "../git"
import { Location } from "../location"
import { lazy } from "../util/lazy"
import { Ignore } from "./ignore"
import { Protected } from "./protected"

declare const OPENCODE_LIBC: string | undefined

const SUBSCRIBE_TIMEOUT_MS = 10_000

export const Event = FileSystemWatcher.Event

const watcher = lazy((): typeof import("@parcel/watcher") | undefined => {
  try {
    const libc = typeof OPENCODE_LIBC === "undefined" ? undefined : OPENCODE_LIBC
    const binding = require(
      `@parcel/watcher-${process.platform}-${process.arch}${process.platform === "linux" ? `-${libc || "glibc"}` : ""}`,
    )
    return createWrapper(binding) as typeof import("@parcel/watcher")
  } catch {
    return
  }
})

function getBackend() {
  if (process.platform === "win32") return "windows"
  if (process.platform === "darwin") return "fs-events"
  if (process.platform === "linux") return "inotify"
}

function protecteds(dir: string) {
  return Protected.paths().filter((item) => {
    const relative = path.relative(dir, item)
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
  })
}

export const hasNativeBinding = () => !!watcher()

/** Lazunox: de dónde sale el módulo nativo. Las pruebas lo sustituyen para su servicio sin tocar el módulo global. */
export const Native = Context.Reference("@opencode/v2/FileWatcher/Native", { defaultValue: () => watcher })

export interface Interface {}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/FileWatcher") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    if (yield* Flag.OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER) return Service.of({})

    const backend = getBackend()
    const location = yield* Location.Service
    if (!backend) {
      yield* Effect.logError("watcher backend not supported", {
        directory: location.directory,
        platform: process.platform,
      })
      return Service.of({})
    }

    const native = yield* Native
    const w = native()
    if (!w) return Service.of({})

    yield* Effect.logInfo("watcher backend", { directory: location.directory, platform: process.platform, backend })
    const events = yield* EventV2.Service
    const fs = yield* FSUtil.Service
    const git = yield* Git.Service
    const context = yield* Effect.context()
    const runFork = Effect.runForkWith(context)
    const scope = yield* Effect.scope

    const callback: ParcelWatcher.SubscribeCallback = (_error, updates) => {
      for (const update of updates) {
        if (update.type === "create") runFork(events.publish(Event.Updated, { file: update.path, event: "add" }))
        if (update.type === "update") runFork(events.publish(Event.Updated, { file: update.path, event: "change" }))
        if (update.type === "delete") runFork(events.publish(Event.Updated, { file: update.path, event: "unlink" }))
      }
    }

    // Adaptado de OpenCode v2.6.7, packages/core/src/filesystem/watcher.ts (MIT): `subscribeDirectory`.
    // Si la fibra se interrumpe o vence el plazo, la suscripción pendiente se cierra en cuanto llega.
    // Lazunox: la que llega a tiempo queda como finalizador del servicio, y los fallos tardíos se anotan.
    // La fibra arranca en el acto: interrumpida antes de empezar, no habría pedido ni anotado nada.
    const subscribe = (directory: string, ignore: string[]) => {
      const report = (message: string, error: unknown) =>
        Effect.logError(message, { directory, cause: Cause.pretty(Cause.fail(error)) })
      const release = (subscription: ParcelWatcher.AsyncSubscription) =>
        Effect.tryPromise(() => subscription.unsubscribe()).pipe(
          Effect.catch((error) => report("failed to unsubscribe", error)),
        )
      return Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() => {
          const pending = w.subscribe(directory, callback, { ignore, backend }).catch((error) => {
            runFork(report("failed to subscribe", error))
            return undefined
          })
          return restore(Effect.promise(() => pending).pipe(Effect.timeout(SUBSCRIBE_TIMEOUT_MS))).pipe(
            Effect.onError(() =>
              Effect.sync(() => void pending.then((subscription) => subscription && runFork(release(subscription)))),
            ),
            Effect.flatMap((subscription) =>
              subscription ? Scope.addFinalizer(scope, release(subscription)) : Effect.void,
            ),
          )
        }),
      ).pipe(
        Effect.catchTag("TimeoutError", (error) => report("failed to subscribe", error)),
        Effect.forkScoped({ startImmediately: true }),
      )
    }

    const config = (yield* (yield* Config.Service).entries())
      .filter((entry): entry is Config.Document => entry.type === "document")
      .flatMap((item) => item.info.watcher?.ignore ?? [])
    if (location.vcs && (yield* Flag.OPENCODE_EXPERIMENTAL_FILEWATCHER)) {
      yield* subscribe(location.directory, [...Ignore.PATTERNS, ...config, ...protecteds(location.directory)])
    }

    if (location.vcs?.type === "git") {
      const resolved = (yield* git.repo.discover(location.directory))?.gitDirectory
      const vcs = resolved ? yield* fs.realPath(resolved).pipe(Effect.catch(() => Effect.succeed(resolved))) : undefined
      if (vcs && !config.includes(".git") && !config.includes(vcs) && (!resolved || !config.includes(resolved))) {
        const ignore = (yield* fs.readDirectoryEntries(vcs).pipe(Effect.catch(() => Effect.succeed([])))).flatMap(
          (entry) => (entry.name === "HEAD" ? [] : [entry.name]),
        )
        yield* subscribe(vcs, ignore)
      }
    }

    return Service.of({})
  }).pipe(
    Effect.catchCause((cause) => {
      return Effect.logError("failed to init watcher service", { cause: Cause.pretty(cause) }).pipe(
        Effect.as(Service.of({})),
      )
    }),
  ),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [FSUtil.node, Location.node, Config.node, Git.node, EventV2.node],
})
