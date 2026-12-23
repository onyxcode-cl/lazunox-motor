// Cambiar el nombre de un archivo son dos cambios: desaparece uno y aparece otro. Deshacer tiene que conocer los dos.
// Git los junta en uno solo si no se le pide lo contrario, y entonces Deshacer quitaba el nuevo sin devolver el original.
import { afterEach, describe, expect } from "bun:test"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
import { SessionRevert } from "../../src/session/revert"
import { Session } from "../../src/session/session"
import { SessionSummary } from "../../src/session/summary"
import { Snapshot } from "../../src/snapshot"
import { disposeAllInstances, TestInstance, testInstanceStoreLayer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { turno } from "./rebobinar-util"

const it = testEffect(
  Layer.mergeAll(
    LayerNode.compile(
      LayerNode.group([
        Snapshot.node,
        FSUtil.node,
        Session.node,
        SessionSummary.node,
        SessionRevert.node,
        SessionProjector.node,
        CrossSpawnSpawner.node,
      ]),
    ),
    testInstanceStoreLayer,
  ),
)

afterEach(async () => {
  await disposeAllInstances()
})

const bytes = (file: string) =>
  Effect.promise(() =>
    fs.readFile(file).then(
      (b) => b.toString("hex"),
      () => null,
    ),
  )
const escribir = (file: string, contenido: string | Uint8Array) =>
  Effect.promise(async () => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, contenido)
  })
const mover = (de: string, a: string) =>
  Effect.promise(async () => {
    await fs.mkdir(path.dirname(a), { recursive: true })
    await fs.rename(de, a)
  })

const texto = "Mismo contenido antes y después.\n".repeat(8)
const binario = new Uint8Array(4096).map((_, i) => (i * 7) % 256)
const casos: { nombre: string; de: string; a: string; contenido: string | Uint8Array; retoque?: string }[] = [
  { nombre: "texto", de: "original.txt", a: "nuevo.txt", contenido: texto },
  { nombre: "binario", de: "foto.bin", a: "portada.bin", contenido: binario },
  { nombre: "saltos de Windows", de: "w.txt", a: "w2.txt", contenido: texto.replaceAll("\n", "\r\n") },
  { nombre: "a otra carpeta", de: "uno/a.txt", a: "dos/tres/a.txt", contenido: texto },
  { nombre: "con espacios y tildes", de: "mi informe ñandú.txt", a: "informe final 日本.txt", contenido: texto },
  { nombre: "y con un retoque", de: "borrador.txt", a: "final.txt", contenido: texto, retoque: "una línea más\n" },
  // Windows no admite nombres que empiecen o terminen en espacio ni con salto de línea.
  ...(process.platform === "win32"
    ? []
    : [{ nombre: "con espacios en los extremos", de: " orillas ", a: " otras\norillas ", contenido: texto }]),
]

describe("deshacer un cambio de nombre", () => {
  for (const caso of casos)
    it.instance(
      `${caso.nombre}: vuelve el original con sus bytes, se va el nuevo y lo ajeno queda igual`,
      Effect.gen(function* () {
        const dir = (yield* TestInstance).directory
        const snap = yield* Snapshot.Service
        const [de, a, ajeno] = [path.join(dir, caso.de), path.join(dir, caso.a), path.join(dir, "ajeno.txt")]
        yield* escribir(de, caso.contenido)
        yield* escribir(ajeno, "antes\n")
        const original = yield* bytes(de)
        const antes = (yield* snap.track())!
        yield* mover(de, a)
        if (caso.retoque) yield* Effect.promise(() => fs.appendFile(a, caso.retoque!))
        const patch = yield* snap.patch(antes)
        yield* escribir(ajeno, "de la persona\n")
        expect(patch.files.toSorted()).toEqual([a, de].map((f) => f.replaceAll("\\", "/")).toSorted())
        yield* snap.revert([patch])
        expect(yield* bytes(de)).toBe(original)
        expect(yield* bytes(a)).toBe(null)
        expect(yield* bytes(ajeno)).toBe(Buffer.from("de la persona\n").toString("hex"))
      }),
      { git: true },
    )

  it.instance(
    "desde la conversación: Deshacer devuelve el original y Rehacer deja otra vez el nuevo",
    Effect.gen(function* () {
      const dir = (yield* TestInstance).directory
      const sessionID = (yield* Session.Service.use((s) => s.create({}))).id
      const [de, a, ajeno] = ["original.txt", "nuevo.txt", "ajeno.txt"].map((f) => path.join(dir, f)) as [
        string,
        string,
        string,
      ]
      yield* escribir(de, texto)
      yield* escribir(ajeno, "antes\n")
      const original = yield* bytes(de)
      const t = yield* turno({ sessionID, dir, mutar: mover(de, a) })
      yield* escribir(ajeno, "de la persona\n")

      const revert = yield* SessionRevert.Service
      const hecho = yield* revert.revertir({ sessionID, messageID: t.user.id })
      expect(hecho.omitidos).toEqual([])
      expect(hecho.restaurados).toEqual(["original.txt"])
      expect(hecho.borrados).toEqual(["nuevo.txt"])
      expect(yield* bytes(de)).toBe(original)
      expect(yield* bytes(a)).toBe(null)

      yield* revert.deshacer({ sessionID })
      expect(yield* bytes(de)).toBe(null)
      expect(yield* bytes(a)).toBe(original)
      expect(yield* bytes(ajeno)).toBe(Buffer.from("de la persona\n").toString("hex"))
    }),
    { git: true },
  )
})
