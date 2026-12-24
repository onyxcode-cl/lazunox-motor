import fs from "fs/promises"
import path from "path"
import { pathToFileURL } from "url"
import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Option } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Global } from "@opencode-ai/core/global"
import { Npm } from "@opencode-ai/core/npm"
import { which } from "@opencode-ai/core/util/which"
import { tmpdir } from "./fixture/tmpdir"

const win = process.platform === "win32"

const writePackage = (dir: string, pkg: Record<string, unknown>) =>
  Bun.write(
    path.join(dir, "package.json"),
    JSON.stringify({
      version: "1.0.0",
      ...pkg,
    }),
  )

const npmLayer = (cache: string) =>
  AppNodeBuilder.build(Npm.node, [[Global.node, Global.layerWith({ cache, state: path.join(cache, "state") })]])

describe("Npm.sanitize", () => {
  test("keeps normal scoped package specs unchanged", () => {
    expect(Npm.sanitize("@opencode/acme")).toBe("@opencode/acme")
    expect(Npm.sanitize("@opencode/acme@1.0.0")).toBe("@opencode/acme@1.0.0")
    expect(Npm.sanitize("prettier")).toBe("prettier")
  })

  test("handles git https specs", () => {
    const spec = "acme@git+https://github.com/opencode/acme.git"
    const expected = win ? "acme@git+https_//github.com/opencode/acme.git" : spec
    expect(Npm.sanitize(spec)).toBe(expected)
  })
})

describe("Npm.add", () => {
  test("reifies when package cache directory exists without the package installed", async () => {
    await using tmp = await tmpdir()
    await fs.mkdir(path.join(tmp.path, "fixture-provider"))
    await writePackage(path.join(tmp.path, "fixture-provider"), {
      name: "fixture-provider",
      main: "index.js",
    })
    await Bun.write(path.join(tmp.path, "fixture-provider", "index.js"), "export const fixture = true\n")

    const spec = `fixture-provider@file:${path.join(tmp.path, "fixture-provider")}`
    await fs.mkdir(path.join(tmp.path, "cache", "packages", Npm.sanitize(spec)), { recursive: true })

    const entry = await Effect.gen(function* () {
      const npm = yield* Npm.Service
      return yield* npm.add(spec)
    }).pipe(Effect.scoped, Effect.provide(npmLayer(path.join(tmp.path, "cache"))), Effect.runPromise)

    expect(entry.entrypoint).toBeDefined()
  })

  // The Desktop sidecar runs the server under Node, where import.meta.resolve cannot take a
  // parent URL. Exercise the real Node branch instead of the Bun one the test runner uses.
  test("resolves an importable file URL under Node", async () => {
    await using tmp = await tmpdir()
    const node = which("node")
    if (!node) throw new Error("Node is required for the Npm Node runtime test")

    const bundle = await Bun.build({
      entrypoints: [path.join(import.meta.dir, "../src/npm.ts")],
      target: "node",
      format: "esm",
    })
    expect(bundle.success).toBe(true)
    const entry = path.join(tmp.path, "npm.mjs")
    await Bun.write(entry, bundle.outputs[0])

    const dual = path.join(tmp.path, "dual-provider")
    await writePackage(dual, {
      name: "dual-provider",
      exports: { ".": { import: "./dist/index.mjs", require: "./dist/index.js" } },
    })
    await Bun.write(path.join(dual, "dist", "index.mjs"), "export const createDual = () => 'esm'\n")
    await Bun.write(path.join(dual, "dist", "index.js"), "exports.createDual = () => 'cjs'\n")

    const scoped = path.join(tmp.path, "scoped-provider")
    await writePackage(scoped, {
      name: "@fixture/scoped-provider",
      type: "module",
      exports: "./dist/index.js",
    })
    await Bun.write(path.join(scoped, "dist", "index.js"), "export const createScoped = () => 'scoped'\n")

    const proc = Bun.spawn(
      [
        node,
        "--input-type=module",
        "-e",
        `
        import assert from "node:assert/strict"
        import { Npm } from ${JSON.stringify(pathToFileURL(entry).href)}
        assert.equal(typeof Bun, "undefined")
        for (const [spec, name] of [
          [${JSON.stringify(`dual-provider@file:${dual}`)}, "createDual"],
          [${JSON.stringify(`@fixture/scoped-provider@file:${scoped}`)}, "createScoped"],
        ]) {
          const result = await Npm.add(spec)
          assert.ok(result.entrypoint?.startsWith("file://"), "entrypoint is a file URL: " + result.entrypoint)
          const mod = await import(result.entrypoint)
          assert.equal(typeof mod[name], "function", "module exports " + name)
        }
        process.exit(0)
      `,
      ],
      {
        env: { ...process.env, XDG_CACHE_HOME: path.join(tmp.path, "cache") },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(stderr, stdout).toBe("")
    expect(code).toBe(0)
  }, 30_000)
})

describe("Npm.install", () => {
  test("respects omit from project .npmrc", async () => {
    await using tmp = await tmpdir()

    await writePackage(tmp.path, {
      name: "fixture",
      dependencies: {
        "prod-pkg": "file:./prod-pkg",
      },
      devDependencies: {
        "dev-pkg": "file:./dev-pkg",
      },
    })
    await Bun.write(path.join(tmp.path, ".npmrc"), "omit=dev\n")
    await fs.mkdir(path.join(tmp.path, "prod-pkg"))
    await fs.mkdir(path.join(tmp.path, "dev-pkg"))
    await writePackage(path.join(tmp.path, "prod-pkg"), { name: "prod-pkg" })
    await writePackage(path.join(tmp.path, "dev-pkg"), { name: "dev-pkg" })

    await Npm.install(tmp.path)

    await expect(fs.stat(path.join(tmp.path, "node_modules", "prod-pkg"))).resolves.toBeDefined()
    await expect(fs.stat(path.join(tmp.path, "node_modules", "dev-pkg"))).rejects.toThrow()
  })

  // La auditoría de npm compara cada versión publicada de cada paquete afectado: con `@opencode-ai/plugin` (miles de versiones)
  // el motor llegó a más de 20 GB. Nadie lee su informe.
  test("installs from the registry without requesting an npm audit", async () => {
    await using tmp = await tmpdir()
    const packed = path.join(tmp.path, "packed")
    await writePackage(path.join(packed, "acme", "package"), { name: "acme", dependencies: { "acme-dep": "1.0.0" } })
    await writePackage(path.join(packed, "acme-dep", "package"), { name: "acme-dep" })
    for (const name of ["acme", "acme-dep"]) {
      const tar = Bun.spawn(["tar", "-czf", path.join(packed, `${name}.tgz`), "-C", path.join(packed, name), "package"])
      expect(await tar.exited).toBe(0)
    }

    const requests: string[] = []
    await using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        requests.push(url.pathname)
        if (url.pathname.startsWith("/-/npm/v1/security/")) return Response.json({})
        if (url.pathname.endsWith(".tgz")) return new Response(Bun.file(path.join(packed, path.basename(url.pathname))))
        const name = url.pathname.slice(1)
        return Response.json({
          name,
          "dist-tags": { latest: "1.0.0" },
          versions: {
            "1.0.0": {
              name,
              version: "1.0.0",
              dependencies: name === "acme" ? { "acme-dep": "1.0.0" } : {},
              dist: { tarball: `${url.origin}/${name}.tgz` },
            },
          },
        })
      },
    })
    const dir = path.join(tmp.path, "config")
    await fs.mkdir(dir)
    await Bun.write(
      path.join(dir, ".npmrc"),
      `registry=${server.url.href}\ncache=${path.join(tmp.path, "npm-cache").replaceAll("\\", "/")}\n`,
    )

    // El preload apaga la auditoría por entorno; aquí se prueba el motor como corre de verdad.
    const audit = process.env.NPM_CONFIG_AUDIT
    delete process.env.NPM_CONFIG_AUDIT
    await Npm.install(dir, { add: [{ name: "acme", version: "1.0.0" }] }).finally(() => {
      if (audit !== undefined) process.env.NPM_CONFIG_AUDIT = audit
    })

    await expect(fs.stat(path.join(dir, "node_modules", "acme-dep", "package.json"))).resolves.toBeDefined()
    expect(requests).toContain("/acme.tgz")
    expect(requests.filter((item) => item.includes("/security/"))).toEqual([])
  })

  // Interrumpir a quien pidió la instalación tiene que detener npm. Antes seguía sin dueño y volvía a crear carpetas ya borradas.
  describe("cancelar", () => {
    /** Registro local con un paquete. `retener` decide qué peticiones se quedan sin respuesta hasta `soltar`. */
    const registro = async (raiz: string, retener: (ruta: string) => boolean, aMedias = false) => {
      await writePackage(path.join(raiz, "acme", "package"), { name: "acme" })
      const tar = Bun.spawn(["tar", "-czf", path.join(raiz, "acme.tgz"), "-C", path.join(raiz, "acme"), "package"])
      expect(await tar.exited).toBe(0)
      const llegada = Promise.withResolvers<void>()
      const puerta = Promise.withResolvers<void>()
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const url = new URL(request.url)
          if (retener(url.pathname)) {
            llegada.resolve()
            await puerta.promise
          }
          if (url.pathname.endsWith(".tgz")) {
            const bytes = await Bun.file(path.join(raiz, "acme.tgz")).bytes()
            if (!aMedias) return new Response(bytes)
            return new Response(
              new ReadableStream({
                async start(salida) {
                  salida.enqueue(bytes.slice(0, 40))
                  llegada.resolve()
                  await puerta.promise
                  salida.close()
                },
              }),
            )
          }
          return Response.json({
            name: "acme",
            "dist-tags": { latest: "1.0.0" },
            versions: { "1.0.0": { name: "acme", version: "1.0.0", dist: { tarball: `${url.origin}/acme.tgz` } } },
          })
        },
      })
      const carpeta = async (nombre: string) => {
        const dir = path.join(raiz, nombre)
        await fs.mkdir(dir)
        await Bun.write(
          path.join(dir, ".npmrc"),
          `registry=${server.url.href}\ncache=${path.join(raiz, "npm-cache").replaceAll("\\", "/")}\n`,
        )
        return dir
      }
      return {
        carpeta,
        retenida: llegada.promise,
        soltar: puerta.resolve,
        [Symbol.asyncDispose]: async () => {
          puerta.resolve()
          await server.stop(true)
        },
      }
    }
    const instalar = (raiz: string, dir: string) =>
      Npm.Service.use((npm) => npm.install(dir, { add: [{ name: "acme", version: "1.0.0" }] })).pipe(
        Effect.provide(npmLayer(path.join(raiz, "cache"))),
      )
    const existe = (ruta: string) =>
      fs.stat(ruta).then(
        () => true,
        () => false,
      )

    for (const [fase, retener] of [
      ["al leer el paquete", (ruta: string) => ruta === "/acme"],
      ["al pedir la descarga", (ruta: string) => ruta.endsWith(".tgz")],
      ["con la descarga a medias", () => false],
    ] as const)
      test(`${fase}: npm ya terminó cuando la cancelación vuelve`, async () => {
        await using tmp = await tmpdir()
        await using npm = await registro(tmp.path, retener, fase === "con la descarga a medias")
        const dir = await npm.carpeta("config")
        const fibra = Effect.runFork(instalar(tmp.path, dir))
        await npm.retenida
        await Effect.runPromise(Fiber.interrupt(fibra))
        expect(await existe(path.join(dir, "node_modules", "acme"))).toBe(false)
        await fs.rm(dir, { recursive: true })
        npm.soltar()
        // Tiempo de sobra para que una instalación huérfana termine: tarda décimas con este registro.
        await Bun.sleep(1_000)
        expect(await existe(dir)).toBe(false)
      })

    test("quien esperaba la misma carpeta la instala completa", async () => {
      await using tmp = await tmpdir()
      const primera = { retener: true }
      await using npm = await registro(tmp.path, (ruta) => ruta.endsWith(".tgz") && primera.retener)
      const dir = await npm.carpeta("config")
      const cancelada = Effect.runFork(instalar(tmp.path, dir))
      await npm.retenida
      const otra = Effect.runFork(instalar(tmp.path, dir))
      primera.retener = false
      await Effect.runPromise(Fiber.interrupt(cancelada))
      await Effect.runPromise(Fiber.join(otra))
      expect(await Bun.file(path.join(dir, "node_modules", "acme", "package.json")).json()).toMatchObject({
        name: "acme",
      })
    })

    test("se puede volver a instalar después de cancelar", async () => {
      await using tmp = await tmpdir()
      const red = { lenta: true }
      await using npm = await registro(tmp.path, (ruta) => ruta.endsWith(".tgz") && red.lenta)
      const dir = await npm.carpeta("config")
      const fibra = Effect.runFork(instalar(tmp.path, dir))
      await npm.retenida
      await Effect.runPromise(Fiber.interrupt(fibra))
      red.lenta = false
      await Effect.runPromise(instalar(tmp.path, dir))
      expect(await existe(path.join(dir, "node_modules", "acme", "package.json"))).toBe(true)
    })

    test("un fallo de npm sigue llegando como InstallFailedError", async () => {
      await using tmp = await tmpdir()
      const dir = path.join(tmp.path, "config")
      await fs.mkdir(dir)
      await Bun.write(path.join(dir, ".npmrc"), "registry=http://127.0.0.1:9/\nfetch-retries=0\n")
      const error = await Effect.runPromise(instalar(tmp.path, dir).pipe(Effect.flip))
      expect(error).toBeInstanceOf(Npm.InstallFailedError)
    })
  })
})
