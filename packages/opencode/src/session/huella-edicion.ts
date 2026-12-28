import { createHash } from "node:crypto"
import { constants, type BigIntStats } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"
import path from "node:path"
import { esProtegida } from "@/permission/rutas-protegidas"
import { esCodigo } from "./cambio-logica"
import { esSensible } from "./imports"

export type HuellaEdicion = { identidad: string; contenido: string }

function identidad(s: BigIntStats) {
  if (!s.isFile() || s.nlink !== 1n || s.size < 0n || s.size > 256n * 1024n) return
  if (typeof s.mtimeNs !== "bigint" || typeof s.ctimeNs !== "bigint") return
  return createHash("sha256").update([s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":")).digest("hex")
}

// Solo para archivos ya editados cuya lectura permita la sesión. La huella no contiene la ruta ni el texto.
export async function huellaEdicion(
  cwd: string,
  archivo: string,
  previa?: HuellaEdicion,
): Promise<HuellaEdicion | undefined> {
  try {
    if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK || !path.isAbsolute(cwd)) return
    if (archivo.split(/[\\/]/).includes("..") || (path.sep === "/" && archivo.includes("\\"))) return
    if (/[\\/]\.?$/.test(archivo)) return
    const ruta = path.resolve(cwd, archivo)
    const rel = path.relative(cwd, ruta)
    if (!esCodigo(rel) || rel.startsWith(".." + path.sep) || path.isAbsolute(rel) || rel.includes(":")) return
    if (ruta.split(path.sep).some((p) => p.startsWith("."))) return
    if (esProtegida(ruta, {}) || esSensible(...rel.split(path.sep))) return
    const dir = path.dirname(ruta)
    if ((await realpath(dir)) !== dir) return
    const estado = await lstat(ruta, { bigint: true })
    const id = identidad(estado)
    if (!id) return
    if (previa?.identidad === id) return previa

    // La entrada puede cambiar por un enlace o una tubería entre lstat y open.
    const fd = await open(ruta, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (identidad(await fd.stat({ bigint: true })) !== id || (await realpath(dir)) !== dir) return
      const bytes = Buffer.alloc(Number(estado.size))
      if (bytes.length && (await fd.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length) return
      if (identidad(await fd.stat({ bigint: true })) !== id) return
      if (identidad(await lstat(ruta, { bigint: true })) !== id || (await realpath(dir)) !== dir) return
      return { identidad: id, contenido: createHash("sha256").update(bytes).digest("hex") }
    } finally {
      await fd.close()
    }
  } catch {
    return undefined
  }
}
