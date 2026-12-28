import { describe, expect, test } from "bun:test"
import { constants } from "node:fs"
import { link, mkdir, rename, symlink, unlink, utimes, writeFile } from "node:fs/promises"
import path from "node:path"
import { huellaEdicion } from "@/session/huella-edicion"
import { tmpdir } from "../fixture/fixture"

describe("huella de una edición", () => {
  const lectura = test.skipIf(!constants.O_NOFOLLOW || !constants.O_NONBLOCK)

  lectura("reutiliza la huella y distingue un cambio de fecha, una edición y una restauración", async () => {
    await using tmp = await tmpdir()
    const ruta = path.join(tmp.path, "importe.ts")
    await writeFile(ruta, "return 1")
    const inicial = await huellaEdicion(tmp.path, "importe.ts")
    expect(inicial).toBeDefined()
    expect(await huellaEdicion(tmp.path, ruta, inicial)).toBe(inicial)

    await utimes(ruta, 100, 100)
    const fecha = await huellaEdicion(tmp.path, ruta, inicial)
    expect(fecha?.identidad).not.toBe(inicial?.identidad)
    expect(fecha?.contenido).toBe(inicial?.contenido)

    await writeFile(ruta, "return 2")
    const cambio = await huellaEdicion(tmp.path, ruta, fecha)
    expect(cambio).toBeDefined()
    expect(cambio?.contenido).not.toBe(inicial?.contenido)
    const otra = path.join(tmp.path, "otra.ts")
    await writeFile(otra, "return 1")
    await rename(otra, ruta)
    const vuelta = await huellaEdicion(tmp.path, ruta, cambio)
    expect(vuelta?.identidad).not.toBe(inicial?.identidad)
    expect(vuelta?.contenido).toBe(inicial?.contenido)
    await unlink(ruta)
    expect(await huellaEdicion(tmp.path, ruta, vuelta)).toBeUndefined()
  })

  lectura("compara bytes hasta 256 KiB inclusive y descarta archivos mayores", async () => {
    await using tmp = await tmpdir()
    const ruta = path.join(tmp.path, "codigo.py")
    const max = 256 * 1024
    await writeFile(ruta, Buffer.alloc(max, 0xff))
    const primera = await huellaEdicion(tmp.path, ruta)
    expect(primera).toBeDefined()
    await writeFile(ruta, Buffer.alloc(max, 0xfe))
    await utimes(ruta, 100, 100)
    const segunda = await huellaEdicion(tmp.path, ruta, primera)
    expect(segunda).toBeDefined()
    expect(segunda?.contenido).not.toBe(primera?.contenido)
    await writeFile(ruta, Buffer.alloc(max + 1))
    expect(await huellaEdicion(tmp.path, ruta, segunda)).toBeUndefined()
  })

  test("descarta rutas externas, ocultas, protegidas, sensibles y ajenas al código", async () => {
    await using tmp = await tmpdir()
    const cwd = path.join(tmp.path, "proyecto")
    for (const rel of ["../proyecto-2/a.ts", ".local/a.ts", "GIT~1/a.ts", "secrets.py", ".a.ts", "notas.md"]) {
      const ruta = path.resolve(cwd, rel)
      await mkdir(path.dirname(ruta), { recursive: true })
      await writeFile(ruta, "texto")
      expect(await huellaEdicion(cwd, rel)).toBeUndefined()
      expect(await huellaEdicion(cwd, ruta)).toBeUndefined()
    }
  })

  lectura("rechaza directorios, enlaces intermedios y finales y archivos con más de un enlace", async () => {
    await using tmp = await tmpdir()
    const dir = path.join(tmp.path, "src.ts")
    const ruta = path.join(dir, "a.ts")
    await mkdir(dir)
    await writeFile(ruta, "texto")
    const anterior = await huellaEdicion(tmp.path, ruta)
    expect(anterior).toBeDefined()
    expect(await huellaEdicion(tmp.path, dir)).toBeUndefined()
    await symlink(dir, path.join(tmp.path, "alias"))
    await symlink(ruta, path.join(tmp.path, "alias.ts"))
    expect(await huellaEdicion(tmp.path, "alias/a.ts", anterior)).toBeUndefined()
    expect(await huellaEdicion(tmp.path, "alias.ts", anterior)).toBeUndefined()
    await link(ruta, path.join(tmp.path, "otro.ts"))
    expect(await huellaEdicion(tmp.path, ruta, anterior)).toBeUndefined()
  })

  test.skipIf(!Bun.which("mkfifo"))("descarta una tubería sin esperar a un escritor", async () => {
    await using tmp = await tmpdir()
    const ruta = path.join(tmp.path, "tuberia.ts")
    expect(Bun.spawnSync(["mkfifo", ruta]).exitCode).toBe(0)
    expect(await huellaEdicion(tmp.path, ruta)).toBeUndefined()
  })
})
