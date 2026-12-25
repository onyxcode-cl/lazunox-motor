// Detener no puede depender de que git responda: con el equipo sin memoria, lanzar un proceso llegó a tardar minutos.
import { afterAll, beforeAll, describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Effect, Fiber } from "effect"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "path"
import { testEffect } from "../lib/effect"
import { raizSinServidor, reemplazos } from "./bucle-util"
import { conGuion, orden, texto, trozo, type Paso } from "./guion-util"

const it = testEffect(LayerNode.compile(raizSinServidor, reemplazos))
const unix = process.platform === "win32" ? it.instance.skip : it.instance

// `git` de verdad detrás de una compuerta: mientras exista `cerrada`, toda orden espera (a los 8 s se abre sola, para que un
// fallo no deje colgado el desmontaje). Se cuentan solo las de la instantánea: otras partes del motor también llaman a git.
const carpeta = mkdtempSync(path.join(tmpdir(), "git-lento-"))
const compuerta = path.join(carpeta, "cerrada")
const llamadas = path.join(carpeta, "llamadas.txt")
const rutas = process.env.PATH
const retenidas = () => (existsSync(llamadas) ? readFileSync(llamadas, "utf8").trim().split("\n").length : 0)
const cerrar = Effect.sync(() => writeFileSync(compuerta, ""))
const abrir = Effect.sync(() => {
  rmSync(compuerta, { force: true })
  rmSync(llamadas, { force: true })
})

beforeAll(() => {
  const git = Bun.which("git")!
  const guion = path.join(carpeta, "git")
  writeFileSync(
    guion,
    `#!/bin/sh\nif [ -e '${compuerta}' ]; then case "$*" in *info/exclude*|*/snapshot/*) echo x >> '${llamadas}';; esac; fi\nn=0\nwhile [ -e '${compuerta}' ] && [ $n -lt 80 ]; do sleep 0.1; n=$((n+1)); done\nif [ $n -ge 80 ]; then rm -f '${compuerta}'; fi\nexec '${git}' "$@"\n`,
  )
  chmodSync(guion, 0o755)
  process.env.PATH = `${carpeta}${path.delimiter}${rutas}`
})
afterAll(() => {
  process.env.PATH = rutas
  rmSync(carpeta, { recursive: true, force: true })
})

const hasta = Effect.fnUntraced(function* <R>(que: string, listo: Effect.Effect<boolean, never, R>) {
  const limite = Date.now() + 10_000
  while (!(yield* listo)) {
    if (Date.now() > limite) throw new Error(`no llegó: ${que}`)
    yield* Effect.sleep(20)
  }
})

/** Corre el turno hasta `cuando`, cierra la compuerta y cancela sin esperar. */
const detener = Effect.fnUntraced(function* (
  paso: Paso,
  cuando: (dir: string, herramientas: string[], recibido: number) => boolean,
  antes: (dir: string) => void = () => {},
) {
  yield* Effect.addFinalizer(() => abrir)
  const g = yield* conGuion([paso])
  const turno = yield* g.prompt.loop({ sessionID: g.session.id }).pipe(Effect.forkChild)
  yield* hasta(
    "el momento de detener",
    g.estado().pipe(Effect.map((e) => cuando(g.dir, e.herramientas, e.partes.length))),
  )
  antes(g.dir)
  yield* cerrar
  const cancela = yield* g.prompt.cancel(g.session.id).pipe(Effect.forkChild)
  return { ...g, turno, cancela }
})

describe("detener con git sin responder", () => {
  unix(
    "durante el texto no se llama a git: ninguna herramienta pudo cambiar nada",
    () =>
      Effect.gen(function* () {
        // La parte de texto se crea con el primer fragmento: con ella y el inicio del paso ya son tres con el pedido.
        const g = yield* detener({ envia: texto("Parte uno"), mudo: true }, (_, __, partes) => partes >= 3, (dir) =>
          writeFileSync(path.join(dir, "ajeno.txt"), "lo edita la persona"),
        )
        yield* Fiber.join(g.cancela).pipe(Effect.timeout("5 seconds"))
        yield* Fiber.await(g.turno)
        expect(retenidas()).toBe(0)
        const r = yield* g.estado()
        expect(r.textos).toEqual(["Parte uno"])
        expect(r.error?.name).toBe("MessageAbortedError")
        expect(r.cerrado).toBe(true)
        expect(r.parches).toEqual([])
      }),
    { git: true },
    30_000,
  )

  unix(
    "tras una herramienta, lo recibido y el cierre quedan guardados antes de comparar la carpeta",
    () =>
      Effect.gen(function* () {
        const g = yield* detener(
          { envia: texto("Parte uno") + orden("call_1", "echo hecho >> efecto.txt"), mudo: true },
          (_, herramientas) => herramientas.includes("completed"),
        )
        yield* hasta("la comparación", Effect.sync(() => retenidas() > 0))
        // El motor podría caer aquí: esto es lo que se encontraría al volver.
        const durante = yield* g.estado()
        expect(durante.textos).toEqual(["Parte uno"])
        expect(durante.error?.name).toBe("MessageAbortedError")
        expect(durante.cerrado).toBe(true)
        yield* abrir
        yield* Fiber.join(g.cancela)
        yield* Fiber.await(g.turno)
        expect((yield* g.estado()).parches).toEqual(["efecto.txt"])
      }),
    { git: true },
    30_000,
  )

  unix(
    "una herramienta detenida a medias conserva sus cambios",
    () =>
      Effect.gen(function* () {
        const g = yield* detener(
          { envia: orden("call_1", "echo hecho >> efecto.txt; sleep 20") + trozo({}, "tool_calls"), mudo: true },
          (dir) => existsSync(path.join(dir, "efecto.txt")),
        )
        yield* abrir
        yield* Fiber.join(g.cancela)
        yield* Fiber.await(g.turno)
        const r = yield* g.estado()
        expect(r.parches).toEqual(["efecto.txt"])
        expect(r.cerrado).toBe(true)
      }),
    { git: true },
    30_000,
  )
})
