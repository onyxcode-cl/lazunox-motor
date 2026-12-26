// Al cerrar un paso, los archivos cambiados salen de las dos instantáneas ya tomadas. Tiene que dar lo mismo que barrer otra vez.
import { afterEach, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Effect, Layer } from "effect"
import { Snapshot } from "../../src/snapshot"
import { disposeAllInstances, testInstanceStoreLayer, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(LayerNode.compile(LayerNode.group([Snapshot.node, FSUtil.node])), testInstanceStoreLayer),
)

afterEach(async () => {
  await disposeAllInstances()
})

const escribir = (dir: string, archivos: Record<string, string | Uint8Array>) =>
  Effect.promise(async () => {
    for (const [nombre, contenido] of Object.entries(archivos)) {
      await fs.mkdir(path.dirname(path.join(dir, nombre)), { recursive: true })
      await fs.writeFile(path.join(dir, nombre), contenido)
    }
  })
const borrar = (dir: string, nombre: string) => Effect.promise(() => fs.rm(path.join(dir, nombre), { recursive: true }))
const leer = (dir: string, nombre: string) =>
  Effect.promise(() => fs.readFile(path.join(dir, nombre), "utf8").catch(() => null))

const nombres = (files: string[]) => files.map((f) => path.basename(f)).toSorted()

const base = {
  "a.txt": "uno\n",
  "borrar.txt": "adiós\n",
  "mover.txt": "contenido que se muda sin cambiar\n".repeat(5),
  "sub/con espacio.txt": "x\n",
  "sub/ñandú 日本.txt": "x\n",
  ".gitignore": "ignorada/\n",
}

it.instance(
  "da los mismos archivos que un barrido nuevo: editar, crear, borrar, mover, nombres raros, binarios, grandes e ignorados",
  Effect.gen(function* () {
    const dir = (yield* TestInstance).directory
    const snap = yield* Snapshot.Service
    yield* escribir(dir, base)
    const antes = (yield* snap.track())!
    yield* escribir(dir, {
      "a.txt": "dos\n",
      "sub/con espacio.txt": "y\n",
      "sub/ñandú 日本.txt": "y\n",
      "nuevo/profundo/b.txt": "nuevo\n",
      "binario.bin": new Uint8Array([0, 1, 2, 255]),
      "grande.bin": new Uint8Array(3 * 1024 * 1024),
      "ignorada/z.txt": "no\n",
      "movido.txt": base["mover.txt"],
    })
    yield* borrar(dir, "borrar.txt")
    yield* borrar(dir, "mover.txt")
    const final = yield* snap.capturar()
    expect(final.completa).toBe(true)
    const rapido = yield* snap.patchHasta(antes, final)
    const barrido = yield* snap.patch(antes)
    expect(rapido.hash).toBe(antes)
    expect(rapido.files.toSorted()).toEqual(barrido.files.toSorted())
    // La comparación no vale si los dos vinieran vacíos.
    expect(rapido.files.length).toBeGreaterThanOrEqual(6)
    expect(nombres(rapido.files)).toContain("a.txt")
    expect(rapido.files.some((f) => f.includes("ignorada") || f.endsWith("grande.bin"))).toBe(false)

    // Deshacer con esa lista deja la carpeta como estaba.
    yield* snap.revert([rapido])
    expect(yield* leer(dir, "a.txt")).toBe("uno\n")
    expect(yield* leer(dir, "borrar.txt")).toBe("adiós\n")
    expect(yield* leer(dir, "nuevo/profundo/b.txt")).toBe(null)
    expect(yield* leer(dir, "mover.txt")).toBe(base["mover.txt"])
    expect(yield* leer(dir, "movido.txt")).toBe(null)
  }),
  { git: true },
)

it.instance(
  "un paso que no cambia nada da una lista vacía, y uno que solo escribe archivos ignorados también",
  Effect.gen(function* () {
    const dir = (yield* TestInstance).directory
    const snap = yield* Snapshot.Service
    yield* escribir(dir, base)
    const antes = (yield* snap.track())!
    yield* escribir(dir, { "ignorada/z.txt": "no\n" })
    const final = yield* snap.capturar()
    expect(final).toEqual({ hash: antes, completa: true })
    expect(yield* snap.patchHasta(antes, final)).toEqual({ hash: antes, files: [] })
  }),
  { git: true },
)

it.instance(
  "cuenta lo que había en la captura, no lo que la persona escribió después; deshacer respeta lo suyo",
  Effect.gen(function* () {
    const dir = (yield* TestInstance).directory
    const snap = yield* Snapshot.Service
    yield* escribir(dir, base)
    const antes = (yield* snap.track())!
    yield* escribir(dir, { "a.txt": "del agente\n" })
    const final = yield* snap.capturar()
    yield* escribir(dir, { "persona.txt": "mío\n" })
    const patch = yield* snap.patchHasta(antes, final)
    expect(nombres(patch.files)).toEqual(["a.txt"])
    yield* snap.revert([patch])
    expect(yield* leer(dir, "a.txt")).toBe("uno\n")
    expect(yield* leer(dir, "persona.txt")).toBe("mío\n")
  }),
  { git: true },
)

it.instance(
  "si no se puede comparar con la captura, vuelve a barrer en vez de decir que no cambió nada",
  Effect.gen(function* () {
    const dir = (yield* TestInstance).directory
    const snap = yield* Snapshot.Service
    yield* escribir(dir, base)
    const antes = (yield* snap.track())!
    yield* escribir(dir, { "a.txt": "dos\n" })
    for (const captura of [
      { hash: "0".repeat(40), completa: true },
      { hash: undefined, completa: true },
      { hash: antes, completa: false },
    ])
      expect(nombres((yield* snap.patchHasta(antes, captura)).files)).toEqual(["a.txt"])
  }),
  { git: true },
)

it.instance(
  "varias capturas y comparaciones a la vez no se estorban",
  Effect.gen(function* () {
    const dir = (yield* TestInstance).directory
    const snap = yield* Snapshot.Service
    yield* escribir(dir, base)
    const antes = (yield* snap.track())!
    yield* escribir(dir, { "a.txt": "dos\n", "c.txt": "nuevo\n" })
    const listas = yield* Effect.all(
      Array.from({ length: 6 }, () => snap.capturar().pipe(Effect.flatMap((c) => snap.patchHasta(antes, c)))),
      { concurrency: "unbounded" },
    )
    for (const { files } of listas) expect(nombres(files)).toEqual(["a.txt", "c.txt"])
  }),
  { git: true },
)

const posix = process.platform !== "win32" ? it.instance : it.instance.skip

posix(
  "consulta info/exclude una vez por captura y vuelve a incluir archivos al quitar la regla o reducir su tamaño",
  Effect.gen(function* () {
    const dir = (yield* TestInstance).directory
    const snap = yield* Snapshot.Service
    const antes = (yield* snap.track())!
    yield* escribir(dir, {
      ".git/info/exclude": "omitido.txt\n",
      "omitido.txt": "por regla\n",
      "grande.txt": new Uint8Array(2 * 1024 * 1024 + 1),
      "normal.txt": "visible\n",
    })

    const real = Bun.which("git")!
    const previo = process.env.PATH
    const [primera, segunda, tercera] = yield* Effect.acquireUseRelease(
      Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "lzx-git-consultas-"))),
      (falso) =>
        Effect.gen(function* () {
          const guion = `#!/bin/sh
case "$*" in
  *rev-parse*--git-path*info/exclude*) printf x >> "${falso}/consultas";;
  *check-ignore*) if [ -f "${falso}/cambiar" ]; then rm "${falso}/cambiar"; : > "${dir}/.git/info/exclude"; fi;;
esac
exec "${real}" "$@"
`
          yield* Effect.promise(() => fs.writeFile(path.join(falso, "git"), guion, { mode: 0o755 }))
          process.env.PATH = `${falso}:${previo}`
          const inicial = yield* snap.capturar()
          expect(yield* leer(falso, "consultas")).toBe("x")
          yield* escribir(dir, { ".git/info/exclude": "", "grande.txt": "corto\n" })
          const final = yield* snap.capturar()
          expect(yield* leer(falso, "consultas")).toBe("xx")
          // Retirar la regla después de enumerar obliga a leer una vez más los candidatos.
          yield* escribir(dir, { ".git/info/exclude": "oculto.txt\n", "oculto.txt": "nuevo", "normal.txt": "editado" })
          yield* escribir(falso, { cambiar: "" })
          const concurrente = yield* snap.capturar()
          expect(yield* leer(falso, "consultas")).toBe("xxxx")
          return [inicial, final, concurrente] as const
        }),
      (falso) =>
        Effect.promise(async () => {
          process.env.PATH = previo
          await fs.rm(falso, { recursive: true, force: true })
        }),
    )
    expect(primera.completa && segunda.completa && tercera.completa).toBe(true)
    expect(nombres((yield* snap.patchHasta(antes, primera)).files)).toEqual(["normal.txt"])
    expect(nombres((yield* snap.patchHasta(primera.hash!, segunda)).files)).toEqual(["grande.txt", "omitido.txt"])
    expect(nombres((yield* snap.patchHasta(segunda.hash!, tercera)).files)).toEqual(["normal.txt", "oculto.txt"])
  }),
  { git: true },
)

// Un git que falla UNA vez en la orden indicada y después funciona: así se ve un fallo pasajero (antivirus, bloqueo, falta de memoria).
for (const orden of ["diff-files", "ls-files", "add", "rm"]) {
  posix(
    `un fallo pasajero de «git ${orden}» no se lee como «no cambió nada»`,
    Effect.gen(function* () {
      const dir = (yield* TestInstance).directory
      const snap = yield* Snapshot.Service
      yield* escribir(dir, { ...base, "luego-ignorado.txt": "x\n" })
      const antes = (yield* snap.track())!
      yield* escribir(dir, { "a.txt": "dos\n", "movido.txt": base["mover.txt"] })
      yield* borrar(dir, "borrar.txt")
      yield* borrar(dir, "mover.txt")
      // `rm` solo corre si un archivo ya seguido pasa a estar ignorado y cambió.
      if (orden === "rm")
        yield* escribir(dir, { ".gitignore": "ignorada/\nluego-ignorado.txt\n", "luego-ignorado.txt": "y\n" })

      const real = Bun.which("git")!
      const falso = yield* Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "lzx-git-falso-")))
      const marca = path.join(falso, "fallar")
      yield* Effect.promise(async () => {
        await fs.writeFile(marca, "")
        await fs.writeFile(
          path.join(falso, "git"),
          `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "${orden}" ] && rm "${marca}" 2>/dev/null; then exit 128; fi; done\nexec "${real}" "$@"\n`,
          { mode: 0o755 },
        )
      })
      const { final, patch, fallo } = yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          const previo = process.env.PATH
          process.env.PATH = `${falso}:${previo}`
          return previo
        }),
        () =>
          Effect.gen(function* () {
            const final = yield* snap.capturar()
            const fallo = !(yield* Effect.promise(() => Bun.file(marca).exists()))
            return { final, fallo, patch: yield* snap.patchHasta(antes, final) }
          }),
        (previo) =>
          Effect.promise(async () => {
            process.env.PATH = previo
            await fs.rm(falso, { recursive: true, force: true })
          }),
      )
      expect(fallo).toBe(true) // el fallo ocurrió de verdad durante la captura
      expect(final.completa).toBe(false)
      // El caso peligroso: con estos fallos git devuelve el mismo árbol de antes.
      if (orden !== "rm") expect(final.hash).toBe(antes)
      expect(patch.files.toSorted()).toEqual((yield* snap.patch(antes)).files.toSorted())
      expect(nombres(patch.files)).toEqual(expect.arrayContaining(["a.txt", "borrar.txt", "mover.txt", "movido.txt"]))
      yield* snap.revert([patch])
      expect(yield* leer(dir, "a.txt")).toBe("uno\n")
      expect(yield* leer(dir, "borrar.txt")).toBe("adiós\n")
      expect(yield* leer(dir, "mover.txt")).toBe(base["mover.txt"])
      expect(yield* leer(dir, "movido.txt")).toBe(null)
    }),
    { git: true },
  )
}

for (const ambigua of [false, true]) {
  posix(
    ambigua
      ? "una salida ambigua al pedir las dos rutas de Git vuelve a consultarlas por separado"
      : "la primera captura usa una sola consulta para el índice de origen y las exclusiones",
    Effect.gen(function* () {
      const dir = (yield* TestInstance).directory
      const snap = yield* Snapshot.Service
      yield* escribir(dir, { ".git/info/exclude": "oculto.txt\n", "oculto.txt": "privado", "uno.txt": "original" })
      const real = Bun.which("git")!
      const previo = process.env.PATH
      const inicial = yield* Effect.acquireUseRelease(
        Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "lzx-git-inicio-"))),
        (falso) =>
          Effect.gen(function* () {
            const guion = `#!/bin/sh
case "$*" in
  *rev-parse*--git-common-dir*--git-path*info/exclude*)
    printf d >> "${falso}/consultas"
    ${ambigua ? 'printf "/origen\\nextra\\n/excluir\\n"; exit 0' : ":"};;
  *rev-parse*--git-common-dir*) printf o >> "${falso}/consultas";;
  *rev-parse*--git-path*info/exclude*) printf e >> "${falso}/consultas";;
esac
exec "${real}" "$@"
`
            yield* Effect.promise(() => fs.writeFile(path.join(falso, "git"), guion, { mode: 0o755 }))
            process.env.PATH = `${falso}:${previo}`
            const captura = yield* snap.capturar()
            expect(yield* leer(falso, "consultas")).toBe(ambigua ? "doe" : "d")
            return captura
          }),
        (falso) =>
          Effect.promise(async () => {
            process.env.PATH = previo
            await fs.rm(falso, { recursive: true, force: true })
          }),
      )
      expect(inicial.completa).toBe(true)
      expect(inicial.hash).toBeTruthy()
      yield* escribir(dir, { "uno.txt": "modificado", "oculto.txt": "otro" })
      const cambio = yield* snap.patch(inicial.hash!)
      expect(nombres(cambio.files)).toEqual(["uno.txt"])
      yield* snap.revert([cambio])
      expect(yield* leer(dir, "uno.txt")).toBe("original")
      expect(yield* leer(dir, "oculto.txt")).toBe("otro")
    }),
    { git: true },
  )
}

posix(
  "el resumen no lanza git diff para comparar el mismo árbol y sí para árboles distintos",
  Effect.gen(function* () {
    const dir = (yield* TestInstance).directory
    const snap = yield* Snapshot.Service
    yield* escribir(dir, { "uno.txt": "primero\n" })
    const antes = (yield* snap.track())!
    yield* escribir(dir, { "uno.txt": "después\n" })
    const despues = (yield* snap.track())!
    expect(antes).toBeTruthy()
    expect(despues).toBeTruthy()
    expect(antes).not.toBe(despues)
    const real = Bun.which("git")!
    const previo = process.env.PATH
    yield* Effect.acquireUseRelease(
      Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "lzx-git-resumen-"))),
      (falso) =>
        Effect.gen(function* () {
          const guion = `#!/bin/sh
case "$*" in
  *" diff "*) printf x >> "${falso}/consultas";;
esac
exec "${real}" "$@"
`
          yield* Effect.promise(() => fs.writeFile(path.join(falso, "git"), guion, { mode: 0o755 }))
          process.env.PATH = `${falso}:${previo}`
          expect(yield* snap.diffFull(antes, antes)).toEqual([])
          expect(yield* snap.numstat(antes, antes)).toEqual([])
          expect(yield* leer(falso, "consultas")).toBeNull()
          expect((yield* snap.diffFull(antes, despues)).map((f) => f.file)).toEqual(["uno.txt"])
          expect((yield* snap.numstat(antes, despues)).map((f) => f.file)).toEqual(["uno.txt"])
          expect(yield* leer(falso, "consultas")).toBeTruthy()
        }),
      (falso) =>
        Effect.promise(async () => {
          process.env.PATH = previo
          await fs.rm(falso, { recursive: true, force: true })
        }),
    )
  }),
  { git: true },
)

posix(
  "conservar otra vez el mismo punto de control evita actualizarlo y repara una referencia cambiada o borrada",
  Effect.gen(function* () {
    const dir = (yield* TestInstance).directory
    const snap = yield* Snapshot.Service
    yield* escribir(dir, { "uno.txt": "primero\n" })
    const antes = (yield* snap.track())!
    yield* escribir(dir, { "uno.txt": "después\n" })
    const despues = (yield* snap.track())!
    expect(antes).not.toBe(despues)
    const prefijo = "refs/lazunox/sesion/turno/"
    const ref = prefijo + antes
    const real = Bun.which("git")!
    const previo = process.env.PATH
    yield* Effect.acquireUseRelease(
      Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "lzx-git-conservar-"))),
      (falso) =>
        Effect.gen(function* () {
          const guion = `#!/bin/sh
case "$*" in
  *" update-ref "*) printf x >> "${falso}/escrituras";;
  *" cat-file "*) if [ -f "${falso}/fallar" ]; then rm "${falso}/fallar"; exit 1; fi;;
esac
exec "${real}" "$@"
`
          yield* Effect.promise(() => fs.writeFile(path.join(falso, "git"), guion, { mode: 0o755 }))
          process.env.PATH = `${falso}:${previo}`
          expect(yield* snap.keep(ref, antes)).toBe(true)
          expect(yield* snap.keep(ref, antes)).toBe(true)
          expect(yield* leer(falso, "escrituras")).toBe("x")
          expect(yield* snap.keep(ref, despues)).toBe(true)
          expect(yield* snap.keep(ref, antes)).toBe(true)
          expect(yield* snap.refs(prefijo)).toEqual([{ ref, tree: antes }])
          expect(yield* leer(falso, "escrituras")).toBe("xxx")
          expect(yield* snap.forget(prefijo)).toBe(1)
          expect(yield* snap.keep(ref, antes)).toBe(true)
          expect(yield* snap.refs(prefijo)).toEqual([{ ref, tree: antes }])
          yield* escribir(falso, { fallar: "" })
          expect(yield* snap.keep(prefijo + despues, despues)).toBe(true)
          expect((yield* snap.refs(prefijo)).length).toBe(2)
          expect(yield* snap.keep(prefijo + "0".repeat(40), "0".repeat(40))).toBe(false)
          expect((yield* snap.refs(prefijo)).length).toBe(2)
        }),
      (falso) =>
        Effect.promise(async () => {
          process.env.PATH = previo
          await fs.rm(falso, { recursive: true, force: true })
        }),
    )
  }),
  { git: true },
)

posix(
  "una captura limpia solapa consultas y descarta el árbol adelantado si se incorporan archivos",
  Effect.gen(function* () {
    const dir = (yield* TestInstance).directory
    const snap = yield* Snapshot.Service
    yield* escribir(dir, { "uno.txt": "original" })
    const antes = (yield* snap.track())!
    const real = Bun.which("git")!
    const previo = process.env.PATH
    yield* Effect.acquireUseRelease(
      Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "lzx-arbol-"))),
      (falso) =>
        Effect.gen(function* () {
          // Espera acotada por una señal, sin asumir una velocidad de disco concreta.
          const guion = `#!/bin/sh
case "$*" in
  *rev-parse*--git-path*info/exclude*)
    i=0
    while [ ! -f "${falso}/arbol" ] && [ "$i" -lt 100 ]; do i=$((i+1)); sleep 0.01; done
    if [ -f "${falso}/arbol" ]; then : > "${falso}/solape"; fi;;
  *write-tree*)
    printf x >> "${falso}/arbol"
    if [ -f "${falso}/intercalar" ]; then
      mv "${falso}/intercalar" "${falso}/intercalado"
      "${real}" "$@" || exit 1
      while [ "$#" -gt 0 ] && [ "$1" != "--git-dir" ]; do shift; done
      [ "$#" -gt 1 ] || exit 1
      unset GIT_INDEX_FILE
      printf ajeno > "${dir}/uno.txt"
      "${real}" --git-dir "$2" --work-tree "${dir}" add -- uno.txt
      exit $?
    fi;;
esac
exec "${real}" "$@"
`
          yield* Effect.promise(() => fs.writeFile(path.join(falso, "git"), guion, { mode: 0o755 }))
          process.env.PATH = `${falso}:${previo}`
          const inicial = yield* snap.capturar()
          expect(inicial).toEqual({ completa: true, hash: antes })
          expect(yield* leer(falso, "arbol")).toBe("x")
          expect(yield* leer(falso, "solape")).toBe("")

          // Otro proceso guarda un cambio justo después del write-tree. Ambos listados dan cero.
          yield* escribir(falso, { intercalar: "" })
          const externo = yield* snap.capturar()
          expect(yield* leer(falso, "intercalado")).toBe("")
          expect(yield* leer(dir, "uno.txt")).toBe("ajeno")
          expect(externo.completa).toBe(true)
          expect(externo.hash).not.toBe(antes)
          expect(nombres((yield* snap.patchHasta(antes, externo)).files)).toEqual(["uno.txt"])

          yield* escribir(dir, { "nuevo.txt": "nuevo", "uno.txt": "externo" })
          const final = yield* snap.capturar()
          expect(final.completa).toBe(true)
          expect(final.hash).not.toBe(antes)
          const cambio = yield* snap.patchHasta(antes, final)
          expect(nombres(cambio.files)).toEqual(["nuevo.txt", "uno.txt"])
          yield* snap.revert([cambio])
          expect(yield* leer(dir, "uno.txt")).toBe("original")
          expect(yield* leer(dir, "nuevo.txt")).toBeNull()
        }),
      (falso) =>
        Effect.promise(async () => {
          process.env.PATH = previo
          await fs.rm(falso, { recursive: true, force: true })
        }),
    )
  }),
  { git: true },
)
