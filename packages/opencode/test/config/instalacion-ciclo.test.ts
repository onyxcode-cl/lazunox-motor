// La instalación de dependencias de una carpeta de configuración pertenece a su instancia: al cerrarla no queda nada corriendo que
// vuelva a crear la carpeta. Se usa el npm real del motor contra un registro local; ninguna prueba sale a la red.
import { afterEach, beforeEach, describe, expect } from "bun:test"
import { Npm } from "@opencode-ai/core/npm"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Deferred, Effect, Exit, Fiber } from "effect"
import fs from "fs/promises"
import path from "path"
import { Config } from "@/config/config"
import { InstanceRef } from "@/effect/instance-ref"
import { InstanceStore } from "@/project/instance-store"
import { Account } from "../../src/account/account"
import { Auth } from "../../src/auth"
import { Env } from "../../src/env"
import { AccountTest } from "../fake/account"
import { AuthTest } from "../fake/auth"
import { provideInstanceEffect, testInstanceStoreLayer, tmpdir, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const capa = () =>
  LayerNode.compile(LayerNode.group([Config.node, FSUtil.node, Env.node, CrossSpawnSpawner.node, Npm.node]), [
    [Auth.node, AuthTest.empty],
    [Account.node, AccountTest.empty],
  ])
const it = testEffect(capa())

const existe = (ruta: string) =>
  fs.stat(ruta).then(
    () => true,
    () => false,
  )

/** Registro con `@opencode-ai/plugin`. `pausar` retiene las descargas; `pedidas` avisa de la primera retenida. */
async function registro() {
  const raiz = await tmpdir()
  const paquete = path.join(raiz.path, "package")
  await fs.mkdir(paquete)
  await Bun.write(
    path.join(paquete, "package.json"),
    JSON.stringify({ name: "@opencode-ai/plugin", version: "1.0.0", main: "index.js" }),
  )
  await Bun.write(path.join(paquete, "index.js"), "exports.tool = (x) => x\n")
  const tgz = path.join(raiz.path, "plugin.tgz")
  if ((await Bun.spawn(["tar", "-czf", tgz, "-C", raiz.path, "package"]).exited) !== 0) throw new Error("tar")
  const estado = { pausa: false, llegada: Promise.withResolvers<void>(), puerta: Promise.withResolvers<void>() }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (estado.pausa) {
        estado.llegada.resolve()
        await estado.puerta.promise
      }
      if (url.pathname.endsWith(".tgz")) return new Response(await Bun.file(tgz).bytes())
      return Response.json({
        name: "@opencode-ai/plugin",
        "dist-tags": { latest: "1.0.0" },
        versions: {
          "1.0.0": { name: "@opencode-ai/plugin", version: "1.0.0", dist: { tarball: `${url.origin}/plugin.tgz` } },
        },
      })
    },
  })
  return {
    url: server.url.href,
    cache: path.join(raiz.path, "npm-cache"),
    pausar: () => (estado.pausa = true),
    pedidas: estado.llegada.promise,
    soltar: () => {
      estado.pausa = false
      estado.puerta.resolve()
    },
    cerrar: async () => {
      estado.puerta.resolve()
      await server.stop(true)
      await raiz[Symbol.asyncDispose]()
    },
  }
}

const ENTORNO = ["npm_config_registry", "npm_config_cache"] as const
const previo = { config: Global.Path.config, env: ENTORNO.map((clave) => [clave, process.env[clave]] as const) }
let npm: Awaited<ReturnType<typeof registro>>
let global: Awaited<ReturnType<typeof tmpdir>>

beforeEach(async () => {
  npm = await registro()
  global = await tmpdir()
  ;(Global.Path as { config: string }).config = global.path
  process.env.npm_config_registry = npm.url
  process.env.npm_config_cache = npm.cache
})

afterEach(async () => {
  ;(Global.Path as { config: string }).config = previo.config
  for (const [clave, valor] of previo.env) {
    if (valor === undefined) delete process.env[clave]
    if (valor !== undefined) process.env[clave] = valor
  }
  await npm.cerrar()
  await global[Symbol.asyncDispose]()
})

const HERRAMIENTA = 'import { tool } from "@opencode-ai/plugin"\nexport default tool({ description: "x", args: {} })\n'
const proyecto = Effect.gen(function* () {
  const dir = yield* tmpdirScoped()
  yield* FSUtil.use.writeWithDirs(path.join(dir, ".opencode", "tool", "x.ts"), HERRAMIENTA)
  return dir
})
const instalado = (dir: string) => existe(path.join(dir, "node_modules", "@opencode-ai", "plugin", "index.js"))
const pedidas = Effect.promise(() => npm.pedidas)
/** Una instalación huérfana tarda décimas con este registro. */
const margen = Effect.promise(() => Bun.sleep(1_000))

describe("instalación de dependencias y cierre de la instancia", () => {
  it.live("fin normal: la herramienta carga con lo instalado y al salir no queda la carpeta", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.gen(function* () {
        const dir = yield* proyecto
        yield* Config.use.waitForDependencies().pipe(provideInstanceEffect(dir))
        expect(yield* Effect.promise(() => instalado(path.join(dir, ".opencode")))).toBe(true)
        const modulo = yield* Effect.promise(() => import(path.join(dir, ".opencode", "tool", "x.ts")))
        expect(modulo.default.description).toBe("x")
        return dir
      }).pipe(Effect.provide(testInstanceStoreLayer), Effect.scoped)
      yield* margen
      expect(yield* Effect.promise(() => existe(dir))).toBe(false)
    }),
  )

  for (const [caso, terminar] of [
    ["fin sin esperar la instalación", Effect.void],
    ["error a mitad de la instalación", Effect.fail("a propósito")],
  ] as const)
    it.live(`${caso}: no queda nada`, () =>
      Effect.gen(function* () {
        npm.pausar()
        const visto = { dir: "" }
        const salida = yield* Effect.gen(function* () {
          visto.dir = yield* proyecto
          yield* Config.use.get().pipe(provideInstanceEffect(visto.dir))
          yield* pedidas
          yield* terminar
        }).pipe(Effect.provide(testInstanceStoreLayer), Effect.scoped, Effect.exit)
        expect(Exit.isFailure(salida)).toBe(caso.startsWith("error"))
        npm.soltar()
        yield* margen
        expect(yield* Effect.promise(() => existe(visto.dir))).toBe(false)
      }),
    )

  it.live("cancelación de quien esperaba la instalación: no queda nada", () =>
    Effect.gen(function* () {
      npm.pausar()
      const carpeta = yield* Deferred.make<string>()
      const fibra = yield* Effect.gen(function* () {
        const dir = yield* proyecto
        yield* Deferred.succeed(carpeta, dir)
        yield* Config.use.waitForDependencies().pipe(provideInstanceEffect(dir))
      }).pipe(Effect.provide(testInstanceStoreLayer), Effect.scoped, Effect.forkChild)
      yield* pedidas
      yield* Fiber.interrupt(fibra)
      npm.soltar()
      yield* margen
      expect(yield* Effect.promise(async () => existe(await Effect.runPromise(Deferred.await(carpeta))))).toBe(false)
    }),
  )

  // Un turno que aún termina puede volver a pedir la configuración con la instancia ya cerrada: esa entrada la cierra la capa.
  it.live("carga posterior al cierre y carpeta borrada a mitad: al cerrar el motor no reaparece", () =>
    Effect.gen(function* () {
      const visto = { dir: "" }
      yield* Effect.gen(function* () {
        const dir = yield* proyecto
        visto.dir = dir
        yield* Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          const contexto = yield* store.load({ directory: dir })
          yield* store.disposeAll()
          npm.pausar()
          yield* Config.use.get().pipe(Effect.provideService(InstanceRef, contexto))
          yield* pedidas
          yield* Effect.promise(() => fs.rm(dir, { recursive: true }))
        }).pipe(Effect.provide(testInstanceStoreLayer))
        expect(yield* Effect.promise(() => existe(dir))).toBe(false)
      }).pipe(Effect.provide(capa(), { local: true }), Effect.scoped)
      npm.soltar()
      yield* margen
      expect(yield* Effect.promise(() => existe(visto.dir))).toBe(false)
    }),
  )

  it.live("concurrencia: cerrar una carpeta no estropea la instalación de la otra ni la compartida", () =>
    Effect.gen(function* () {
      npm.pausar()
      const [una, otra] = [yield* proyecto, yield* proyecto]
      const store = yield* InstanceStore.Service
      yield* Config.use.get().pipe(provideInstanceEffect(una))
      const espera = yield* Config.use.waitForDependencies().pipe(provideInstanceEffect(otra), Effect.forkChild)
      yield* pedidas
      yield* store.disposeDirectory(una)
      npm.soltar()
      yield* Fiber.join(espera)
      expect(yield* Effect.promise(() => instalado(path.join(otra, ".opencode")))).toBe(true)
      expect(yield* Effect.promise(() => instalado(global.path))).toBe(true)
      yield* margen
      expect(yield* Effect.promise(() => existe(path.join(una, ".opencode", "node_modules")))).toBe(false)
    }).pipe(Effect.provide(testInstanceStoreLayer)),
  )

  it.live("recargar a mitad de la instalación: la instancia nueva la completa", () =>
    Effect.gen(function* () {
      npm.pausar()
      const dir = yield* proyecto
      const store = yield* InstanceStore.Service
      yield* Config.use.get().pipe(provideInstanceEffect(dir))
      yield* pedidas
      yield* store.reload({ directory: dir })
      npm.soltar()
      yield* Config.use.waitForDependencies().pipe(provideInstanceEffect(dir))
      expect(yield* Effect.promise(() => instalado(path.join(dir, ".opencode")))).toBe(true)
    }).pipe(Effect.provide(testInstanceStoreLayer)),
  )
})
