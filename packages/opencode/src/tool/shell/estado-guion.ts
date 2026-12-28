import { Continuidad } from "@/session/continuidad"
import { guionPrincipal } from "@/session/guion-principal"
import { lstat, realpath } from "node:fs/promises"
import path from "node:path"
import { esSensible } from "@/session/imports"
import { esProtegida } from "@/permission/rutas-protegidas"
import { LecturasSesion } from "@/session/lecturas"
import { CambioLogica } from "@/session/cambio-logica"
import { OrdenShell } from "@/session/orden-shell"
import { writtenFiles } from "@/session/todo-files"
import { VerificadorEditado } from "@/session/verificador-editado"
import { huellaEdicion, type HuellaEdicion } from "@/session/huella-edicion"
import type { Tool } from "../tool"

export type Duda = "vacio" | "distinto" | "desconocido"

// Solo evidencia negativa. Una coincidencia de metadatos no demuestra que se ejecutaran los casos.
// lstat no abre archivos ni sigue enlaces finales. No se conservan rutas, inodos ni datos del archivo en la marca.
async function identidad(ruta: string) {
  const s = await lstat(ruta, { bigint: true }).catch(() => undefined)
  if (!s?.isFile() || s.nlink !== 1n) return
  if (s.size === 0n) return "vacio"
  return LecturasSesion.hash([s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":"))
}

export async function trasEdicion(ruta: string, texto: string) {
  if (
    process.env.LAZUNOX_COMPROBACION === "0" ||
    !VerificadorEditado.esGuion(texto) ||
    esSensible(ruta) ||
    esProtegida(ruta, {})
  )
    return
  return identidad(ruta)
}

// Nunca se evalúa texto de la orden. Solo un intérprete directo y una ruta literal.
// No se atribuye al lanzador la versión de un archivo que puede preparar una orden compuesta.
function literal(orden: string) {
  const palabras: string[] = []
  const token = /(?:"([\p{L}\p{N}._/ :@=-]*)"|'([\p{L}\p{N}._/ :@=-]*)'|([\p{L}\p{N}._/:@=-]+))(?:[ \t]+|$)/uy
  const texto = orden.trim()
  while (token.lastIndex < texto.length) {
    const m = token.exec(texto)
    if (!m) return
    palabras.push(m[1] ?? m[2] ?? m[3]!)
  }
  if (!palabras[0]) return
  const nombre = path.basename(palabras[0]).replace(/\.exe$/i, "")
  if (!/^(?:node(?:js)?|python(?:[23](?:\.\d+)?)?|py|bun|tsx|ts-node|deno)$/.test(nombre)) return
  if (nombre === "deno" && palabras[1] !== "run") return
  palabras[0] = nombre
  return guionPrincipal(palabras, false)
}

function anterior(ctx: Tool.Context, ruta: string) {
  for (let i = ctx.messages.length - 1; i >= 0; i--) {
    const m = ctx.messages[i]!
    if (m.info.sessionID !== ctx.sessionID) continue
    if (Continuidad.pedidoReal(m)) break
    if (m.info.role !== "assistant") continue
    for (let j = m.parts.length - 1; j >= 0; j--) {
      const p = m.parts[j]!
      if (p.type !== "tool" || p.metadata?.providerExecuted || p.state.status !== "completed") continue
      const { input, metadata } = p.state
      if (p.tool === "apply_patch" && Array.isArray(metadata?.files)) {
        const f = metadata.files.findLast(
          (item: Record<string, unknown>) => (item?.movePath ?? item?.filePath) === ruta,
        )
        if (f) return f.selloGuion
      }
      if (p.tool !== "write" && p.tool !== "edit" && p.tool !== "multiedit") continue
      if (typeof input?.filePath === "string" && path.resolve(m.info.path.cwd, input.filePath) === ruta) {
        return metadata?.selloGuion
      }
    }
  }
}

/** Dentro del proyecto, sin enlaces de carpeta y con lectura permitida en esta sesión. */
async function observable(ctx: Tool.Context, ruta: string, raiz: string, worktree: string) {
  const rel = path.relative(raiz, ruta)
  if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return false
  if (esSensible(ruta) || esProtegida(rel, {}) || rel.split(path.sep).some((parte) => parte.startsWith(".")))
    return false
  if (!ctx.lecturaPermitida?.(rel) || (worktree !== raiz && !ctx.lecturaPermitida(path.relative(worktree, ruta))))
    return false
  const dir = path.dirname(ruta)
  return (await realpath(dir).catch(() => undefined)) === dir
}

/** Marca de la orden: qué ediciones del pedido siguieron siendo el mismo archivo mientras corría. Sin rutas ni huellas. */
export const VERSIONES = "lazunox_versiones"
export interface Version {
  /** Parte del historial que hizo la edición, y cuál de sus archivos es. */
  id: string
  indice: number
  igual: boolean
  /** Al empezar la orden ya no era lo que dejó la edición. */
  inicio?: false
  /** Alguien escribió, mientras corría, un archivo que la edición nombra. */
  citados?: false
  /** Los números de versión solo se comparan dentro de una serie: al reiniciar empieza otra. */
  serie: string
  /** Qué contenido tenía al empezar y al terminar la orden, numerado por orden de aparición. */
  version: [number, number]
  /** Lo mismo para los archivos que nombra. De los que no editó el pedido solo consta el tamaño. Cada archivo lleva un número propio. */
  datos?: [archivo: number, inicio: number, fin: number][]
  /** Alguno de esos archivos tenía datos cuando se escribió la edición y ya no: al empezar y al terminar. */
  vacios?: [boolean, boolean]
}
const MAX_VIGILADOS = 64
const MAX_CITADOS = 16

/** Las últimas ediciones de código del pedido y la última escritura con herramientas de cualquier archivo, con lo que las identifica en el historial y el texto que escribieron. */
function editados(ctx: Tool.Context) {
  const inicio = ctx.messages.findLastIndex((m) => m.info.sessionID === ctx.sessionID && Continuidad.pedidoReal(m))
  const vistos = new Map<string, { id: string; indice: number; texto: string }>()
  const escritas = new Map<string, string>()
  for (const { info, parts } of ctx.messages.slice(inicio + 1)) {
    if (info.role !== "assistant" || info.sessionID !== ctx.sessionID) continue
    for (const p of parts) {
      if (p.type !== "tool" || p.metadata?.providerExecuted || p.state.status !== "completed") continue
      const { input, metadata } = p.state
      const texto = [input.content, input.newString, input.patchText].filter((x) => typeof x === "string").join("\n")
      for (const [indice, archivo] of writtenFiles(p.tool, input, metadata).entries()) {
        const ruta = path.resolve(info.path.cwd, archivo)
        escritas.set(ruta, p.id)
        if (!CambioLogica.esCodigo(archivo)) continue
        // La última edición va al final: es la que se conserva si hay demasiadas.
        const antes = vistos.get(ruta)?.texto ?? ""
        vistos.delete(ruta)
        vistos.set(ruta, { id: p.id, indice, texto: p.tool === "write" ? texto : `${antes}\n${texto}` })
      }
    }
  }
  return { lista: [...vistos].slice(-MAX_VIGILADOS), escritas }
}

/** Archivos que un programa nombra para leerlos: datos y módulos propios. Lo que escribe él mismo no cuenta. */
const citas = (texto: string, bases: readonly string[]) => {
  const todas = [...texto.matchAll(/(["'`])([^"'`\n]{1,200}\.\w{1,8})\1(\s*,\s*["'](?:[wax]|r\+))?/g)].map((m) => ({
    nombre: m[2]!,
    escribe:
      !!m[3] ||
      /\b(?:write|append|create|save|dump|to_)\w*\s*\(\s*$/i.test(texto.slice(Math.max(0, m.index - 40), m.index)),
  }))
  // Lo que el propio código escribe es una salida suya, aunque después la lea.
  const suyas = new Set(todas.filter((c) => c.escribe).map((c) => c.nombre))
  return todas
    .filter((c) => !c.escribe)
    .slice(0, MAX_CITADOS)
    .flatMap((c) => bases.map((base) => ({ citado: path.resolve(base, c.nombre), suya: suyas.has(c.nombre) })))
}

/** Lo visto de un archivo en esta sesión. `bases` son los tamaños que tenía al escribirse cada edición que lo nombra. */
type Visto = {
  numero: number
  estados: { tamaño?: bigint; contenido?: string }[]
  huella?: HuellaEdicion
  bases: Map<string, bigint>
  /** El contenido que dejó una edición: consta porque se leyó cuando el archivo aún era el mismo. */
  fiel?: { sello: string; contenido: string }
}
type Registro = { serie: string; vistos: Map<string, Visto> }
const MAX_SESIONES = 32
const registros = new Map<string, Registro>()

function registro(sesion: string) {
  const r = registros.get(sesion) ?? { serie: crypto.randomUUID().slice(0, 8), vistos: new Map<string, Visto>() }
  registros.delete(sesion)
  registros.set(sesion, r)
  for (const vieja of [...registros.keys()].slice(0, -MAX_SESIONES)) registros.delete(vieja)
  return r
}

/** El archivo no existía. No es una versión a la que se pueda volver. */
export const AUSENTE = -1
/** En dos bytes cabe un salto de línea, `[]` o `{}`: no da para casos. */
const SIN_DATOS = 2n
const vaciado = (tamaño: bigint | undefined, base: bigint) =>
  tamaño !== undefined && tamaño <= SIN_DATOS && base > SIN_DATOS

/** Sin contenido legible, el mismo tamaño no demuestra un cambio. */
function numero(v: Visto, tamaño: bigint | undefined, contenido?: string) {
  const i = v.estados.findLastIndex(
    (e) => e.tamaño === tamaño && (!contenido || !e.contenido || e.contenido === contenido),
  )
  if (i < 0) return v.estados.push({ tamaño, contenido }) - 1
  v.estados[i]!.contenido ??= contenido
  return i
}

const metadatos = async (ruta: string) => {
  const s = await lstat(ruta, { bigint: true }).catch(() => undefined)
  if (!s?.isFile()) return
  return { tamaño: s.size, unico: s.nlink === 1n, sello: [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":") }
}

/**
 * Compara los archivos del pedido antes y después de la orden, y con lo visto en las anteriores. Una orden puede vaciar un archivo, lanzarlo y
 * reponerlo: al terminar, el contenido coincide, pero el sistema anota cada escritura. Entre órdenes se compara el contenido de lo que editó el
 * pedido, para que un cambio de fecha o de permisos no cuente. De los demás archivos solo se mira el tamaño: no se abren.
 */
export async function vigilar(ctx: Tool.Context, orden: string, raiz: string, worktree = raiz, cwd = raiz) {
  if (process.env.LAZUNOX_COMPROBACION === "0" || orden.length > 4096 || !ctx.messages?.length) return
  const { lista, escritas } = editados(ctx)
  const propios = new Set(lista.map(([ruta]) => ruta))
  if (!lista.length) return
  const { serie, vistos } = registro(ctx.sessionID)
  const visto = (ruta: string) => {
    const v = vistos.get(ruta) ?? { numero: vistos.size, estados: [], bases: new Map<string, bigint>() }
    vistos.set(ruta, v)
    return v
  }
  const editado = async (ruta: string) => {
    const m = await metadatos(ruta)
    const v = visto(ruta)
    if (m) v.huella = await huellaEdicion(raiz, ruta, v.huella)
    // Con otro nombre para el mismo archivo no se lee: sin contenido, el tamaño no basta para decir que es el mismo.
    return {
      sello: m?.unico ? m.sello : undefined,
      version: numero(v, m?.tamaño, m && v.huella?.contenido),
      vacio: m?.tamaño === 0n,
    }
  }
  const antes = await Promise.all(
    lista.map(async ([ruta, { id, indice, texto }]) => {
      if (!(await observable(ctx, ruta, raiz, worktree))) return []
      const previa = await editado(ruta)
      if (!previa.sello) return []
      const sello = anterior(ctx, ruta)
      const v = visto(ruta)
      const mismo = typeof sello === "string" && sello === (await identidad(ruta))
      if (mismo && v.huella) v.fiel = { sello, contenido: v.huella.contenido }
      const distinta = typeof sello === "string" && !mismo && !(await conserva(ctx, ruta, sello, raiz))
      const nombrados = await Promise.all(
        [...new Map(citas(texto, [path.dirname(ruta), cwd]).map((c) => [c.citado, c])).values()].map(
          async ({ citado, suya }) => {
            if (citado === ruta || !(await observable(ctx, citado, raiz, worktree))) return []
            // Lo que también editó el pedido se compara por su contenido, como los demás cambios.
            if (propios.has(citado)) return [{ citado, v: visto(citado), propio: await editado(citado) }]
            const era = await metadatos(citado)
            const v = visto(citado)
            const origen = `${id}:${escritas.get(citado) ?? ""}`
            if (era && !v.bases.has(origen)) v.bases.set(origen, era.tamaño)
            return [{ citado, era, v, origen, suya }]
          },
        ),
      )
      return [{ ruta, id, indice, previa, distinta, nombrados: nombrados.flat() }]
    }),
  )
  const vigilados = antes.flat()
  if (!vigilados.length) return
  // Lo que escribe una orden a la vista es decisión de quien la escribió: pasa a ser la referencia.
  const visible = !OrdenShell.segmentos(orden).some((s) => OrdenShell.lanzaOtro(s.texto))
  return () =>
    Promise.all(
      vigilados.map(async ({ ruta, id, indice, previa, distinta, nombrados }): Promise<Version> => {
        const ahora = await editado(ruta)
        const datos = await Promise.all(
          nombrados.map(async (n) => {
            const archivo = n.v.numero
            if ("propio" in n) {
              const es = await editado(n.citado)
              const version = [archivo, n.propio.version, es.version] as [number, number, number]
              return {
                igual: es.sello === n.propio.sello,
                version,
                vacios: [false, false] as const,
                v: n.v,
                suya: false,
              }
            }
            const { citado, era, v, origen, suya } = n
            const es = await metadatos(citado)
            const base = v.bases.get(origen) ?? 0n
            if (visible && es && es.tamaño > SIN_DATOS) v.bases.set(origen, es.tamaño)
            return {
              // Un archivo que aún no existía no lo ha cambiado nadie: lo crea esta orden.
              igual: !era || es?.sello === era.sello,
              version: [archivo, era ? numero(v, era.tamaño) : AUSENTE, es ? numero(v, es.tamaño) : AUSENTE] as [
                number,
                number,
                number,
              ],
              vacios: [vaciado(era?.tamaño, base), vaciado(es?.tamaño, base)] as const,
              v,
              suya,
            }
          }),
        )
        const entradas = datos.filter((d) => !d.suya)
        const movidos = entradas.filter((d) => d.v.estados.length > 1)
        const vacios = [0, 1].map((i) => entradas.some((d) => d.vacios[i])) as [boolean, boolean]
        return {
          id,
          indice,
          igual: !previa.vacio && ahora.sello === previa.sello,
          ...(distinta ? { inicio: false } : {}),
          ...(datos.some((d) => !d.igual) ? { citados: false } : {}),
          serie,
          version: [previa.version, ahora.version],
          ...(movidos.length ? { datos: movidos.map((d) => d.version) } : {}),
          ...(vacios.some(Boolean) ? { vacios } : {}),
        }
      }),
    )
}

/** Alguien volvió a escribir el archivo, pero su contenido es el que dejó la edición. */
async function conserva(ctx: Tool.Context, ruta: string, sello: string, raiz: string) {
  const v = registros.get(ctx.sessionID)?.vistos.get(ruta)
  if (v?.fiel?.sello !== sello) return false
  return (await huellaEdicion(raiz, ruta, v.huella))?.contenido === v.fiel.contenido
}

export async function antesDeLanzar(
  ctx: Tool.Context,
  orden: string,
  cwd: string,
  raiz: string,
  worktree = raiz,
): Promise<Duda | undefined> {
  if (process.env.LAZUNOX_COMPROBACION === "0" || orden.length > 4096 || !ctx.messages?.length) return
  const arg = literal(orden)
  if (!arg || arg.startsWith("-") || arg.split("/").includes("..")) return
  const ruta = path.resolve(cwd, arg)
  const sello: unknown = anterior(ctx, ruta)
  if (typeof sello !== "string") return
  if (!(await observable(ctx, ruta, raiz, worktree))) return "desconocido"
  const actual = await identidad(ruta)
  if (!actual) return "desconocido"
  if (actual === "vacio") return "vacio"
  if (actual !== sello && !(await conserva(ctx, ruta, sello, raiz))) return "distinto"
}

export * as EstadoGuion from "./estado-guion"
