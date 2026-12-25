// Lazunox: si la carpeta desaparece mientras se cierra el servicio, el fallo del vigilante no puede quedar suelto.
import { $ } from "bun"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { ConfigProvider, Effect, Layer } from "effect"
import { Config } from "@opencode-ai/core/config"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { Watcher } from "@opencode-ai/core/filesystem/watcher"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { location } from "../fixture/location"
import { tmpdir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([FSUtil.node, EventV2.node])))

/** Arranca el servicio en un repositorio que se borra al leerlo, y lo cierra tras `espera`. */
const arrancar = (espera: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    )
    const repo = path.join(tmp.path, "repo")
    yield* Effect.promise(() => $`git init ${repo}`.quiet())
    const real = yield* FSUtil.Service
    const fsLayer = Layer.succeed(
      FSUtil.Service,
      FSUtil.Service.of({
        ...real,
        readDirectoryEntries: (dir) =>
          real
            .readDirectoryEntries(dir)
            .pipe(Effect.tap(() => Effect.promise(() => fs.rm(repo, { recursive: true, force: true })))),
      }),
    )
    const lugar = location(
      { directory: AbsolutePath.make(repo) },
      { vcs: { type: "git", store: AbsolutePath.make(path.join(repo, ".git")) } },
    )
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Watcher.Service
        yield* espera
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(Watcher.node, [
            [Config.node, Layer.succeed(Config.Service, Config.Service.of({ entries: () => Effect.succeed([]) }))],
            [Location.node, Layer.succeed(Location.Service, Location.Service.of(lugar))],
            [FSUtil.node, fsLayer],
          ]).pipe(
            Layer.provide(
              ConfigProvider.layer(ConfigProvider.fromUnknown({ OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: "false" })),
            ),
          ),
        ),
      ),
    )
    // El rechazo llega desde el hilo del vigilante.
    yield* Effect.sleep("300 millis")
    expect(yield* real.existsSafe(repo)).toBe(false)
  })

describe.if(Watcher.hasNativeBinding())("carpeta borrada al arrancar el vigilante", () => {
  it.live("cerrando enseguida", () => arrancar(Effect.void))
  it.live("cerrando después", () => arrancar(Effect.sleep("200 millis")))
})
