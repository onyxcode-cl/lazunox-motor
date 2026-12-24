// Las pruebas no instalan paquetes de la red (ver `test/preload.ts`): el primer turno espera esas instalaciones, así que una prueba con
// plazo pasaba o no según la red y el archivo que corriera antes en el mismo proceso.
import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { NpmConfig } from "@opencode-ai/core/npm-config"
import { Effect } from "effect"
import { tmpdir } from "../fixture/fixture"
import { temporales } from "../fixture/temporales"

test("el registro de npm es un puerto local cerrado y no se reintenta", async () => {
  await using carpeta = await tmpdir()
  const config = await Effect.runPromise(NpmConfig.load(carpeta.path))
  expect(config.registry).toBe("http://127.0.0.1:9/")
  expect(config.retry).toMatchObject({ retries: 0 })
  expect(
    await fetch("http://127.0.0.1:9/").then(
      () => "responde",
      () => "cerrado",
    ),
  ).toBe("cerrado")
})

test("cada carpeta temporal queda anotada mientras vive, también si su preparación falla", async () => {
  const dir = await (async () => {
    await using carpeta = await tmpdir()
    expect(temporales.has(carpeta.path)).toBe(true)
    return carpeta.path
  })()
  expect(temporales.has(dir)).toBe(false)
  expect(existsSync(dir)).toBe(false)

  const vista = { dir: "" }
  await expect(
    tmpdir({
      init: async (ruta) => {
        vista.dir = ruta
        throw new Error("a propósito")
      },
    }),
  ).rejects.toThrow("a propósito")
  // Nadie recibió esta carpeta: la borra el cierre del proceso (`test/preload.ts`).
  expect(temporales.has(vista.dir)).toBe(true)
})
