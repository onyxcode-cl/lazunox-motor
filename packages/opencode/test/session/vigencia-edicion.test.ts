import { expect, test } from "bun:test"
import { constants } from "node:fs"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"
import { VIGENCIA, vigenciaEdicion } from "@/session/vigencia-edicion"

test("ni un MCP ni el proveedor pueden inyectar una observación de contenido", () => {
  const reloj = vigenciaEdicion("/proyecto")
  const datos = { normal: 1, [VIGENCIA]: [{ id: "a", indice: 0, estado: "igual" }], lazunox_id_repetido: true }
  expect(reloj.metadatos("a", datos, false)).toEqual({ normal: 1 })
  expect(reloj.metadatos("a", datos, true)).toEqual({ normal: 1, lazunox_id_repetido: true })
})

test("no observar una edición si la lectura no está permitida, la sesión cerró o se canceló", async () => {
  await using tmp = await tmpdir()
  const ruta = path.join(tmp.path, "datos.ts")
  await writeFile(ruta, "export const y = 0")
  const reloj = vigenciaEdicion(tmp.path)
  const registrar = await reloj.iniciar("a", (p) => p !== ruta)
  await registrar?.([ruta])
  const comprobar = await reloj.iniciar("b", () => true)
  await comprobar?.([])
  expect(reloj.metadatos("b", {}, false)).toEqual({})
  expect(await reloj.iniciar("c", () => true, AbortSignal.abort())).toBeUndefined()
  reloj.cerrar()
  expect(await reloj.iniciar("d", () => true)).toBeUndefined()
})

test.skipIf(!constants.O_NOFOLLOW || !constants.O_NONBLOCK)(
  "antes y después se registran por separado, sin adjuntar el contenido ni la ruta",
  async () => {
    await using tmp = await tmpdir()
    const ruta = path.join(tmp.path, "datos.ts")
    const reloj = vigenciaEdicion(tmp.path)
    const comenzar = async (id: string) => (await reloj.iniciar(id, () => true))!
    const inicial = await comenzar("a")
    await writeFile(ruta, "export const y = 0")
    await inicial([ruta])
    await writeFile(ruta, "export const y = 1")
    await (
      await comenzar("b")
    )([])
    expect(reloj.metadatos("b", {}, false)).toEqual({
      [VIGENCIA]: [{ id: "a", indice: 0, estado: "antes", hora: expect.any(Number) }],
    })
    expect(reloj.metadatos("b", {}, false)).toEqual({})
    const durante = await comenzar("c")
    await writeFile(ruta, "export const y = 2")
    await durante([])
    expect(reloj.metadatos("c", {}, false)).toEqual({
      [VIGENCIA]: [{ id: "a", indice: 0, estado: "despues", hora: expect.any(Number) }],
    })
  },
)

test.skipIf(!constants.O_NOFOLLOW || !constants.O_NONBLOCK)(
  "al cerrar se comprueba el contenido tras la última herramienta",
  async () => {
    await using tmp = await tmpdir()
    const ruta = path.join(tmp.path, "datos.ts")
    const reloj = vigenciaEdicion(tmp.path)
    const cerrar = await reloj.iniciar("edicion", () => true)
    await writeFile(ruta, "export const y = 0")
    await cerrar?.([ruta])
    expect((await reloj.alCierre()).size).toBe(0)
    await writeFile(ruta, "export const y = 1")
    expect((await reloj.alCierre()).get("edicion")).toEqual([
      { id: "edicion", indice: 0, estado: "despues", hora: expect.any(Number) },
    ])
    reloj.cerrar()
    expect((await reloj.alCierre()).size).toBe(0)
  },
)
