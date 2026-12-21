export * as ConfigDependencias from "./dependencias"

// Lazunox (primer arranque sin npm): decide si las carpetas de config necesitan `npm install` de `@opencode-ai/plugin`.
//
// Antes bastaba un complemento cualquiera (también los de la app, que son JS sin ningún import) o cualquier archivo suelto
// (`.lazunox-version`, `opencode.json`) para instalar `@opencode-ai/plugin` en TODAS las carpetas de config con npm: minutos de CPU,
// ~3 GB de RAM y red obligatoria en el primer arranque, y `/provider`, `/session` y `/api/pty` esperando a esa instalación.
//
// Ahora se instala solo si hay algo que PUEDA necesitar un paquete. Ante cualquier duda se instala (como antes):
//  - una carpeta que no se puede leer, un enlace u otro tipo de entrada, un `package.json` (en la raíz o dentro de plugin(s)/tool(s)),
//    un `node_modules` o cualquier subcarpeta que no sea de agentes, skills, complementos o herramientas;
//  - en plugin(s)/ y tool(s)/ (recursivo) y en la raíz: un archivo de código que importe un paquete (especificador que no sea
//    relativo, absoluto, `file:`, `node:`, `bun:` ni un módulo de Node), o con un `import(…)`/`require(…)` no literal, `createRequire`
//    o `import.meta.resolve`; un archivo de código que no se puede leer o demasiado grande; demasiadas entradas o demasiada profundidad;
//  - un complemento declarado (config, inline, administrada) que no sea un archivo de plugin(s)/ de una de estas carpetas: paquetes npm
//    y archivos de fuera conservan el comportamiento de siempre.
// Los archivos que no son código (Markdown, JSON de config, `.gitignore`, sellos) no pueden importar nada: no cuentan.

import fs from "fs/promises"
import path from "path"
import { builtinModules } from "module"
import { fileURLToPath } from "url"

const CODIGO = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx"])
/** Subcarpetas de solo texto (agentes y skills): sus scripts los ejecuta bash, el motor no los importa. */
const NEUTRAS = new Set(["agent", "agents", "skill", "skills"])
/** Subcarpetas cuyo código importa el motor: se revisan los imports. */
const REVISADAS = new Set(["plugin", "plugins", "tool", "tools"])
const MAX_ENTRADAS = 500
const MAX_PROFUNDIDAD = 6
const MAX_BYTES = 2 * 1024 * 1024

const NATIVOS = new Set(builtinModules.flatMap((m) => [m, m.split("/")[0]]))

/** `true` si el especificador necesita un paquete instalado (no relativo, ni absoluto, ni un módulo de Node o de Bun). */
export function especificadorDePaquete(spec: string): boolean {
  if (spec.startsWith(".") || spec.startsWith("/") || /^[A-Za-z]:[\\/]/.test(spec)) return false
  if (/^(file|node|bun|data):/.test(spec)) return false
  if (spec === "bun" || spec.startsWith("bun/")) return false
  return !NATIVOS.has(spec)
}

/** `true` si el código fuente puede necesitar un paquete (import de un paquete o import/require que no se puede resolver leyendo). */
export function codigoNecesitaPaquete(fuente: string): boolean {
  if (/\bcreateRequire\b|import\.meta\.resolve\b/.test(fuente)) return true
  // import … from "x" / export … from "x"
  for (const m of fuente.matchAll(/\bfrom\s*(["'`])([^"'`]*)\1/g)) if (especificadorDePaquete(m[2])) return true
  // import "x" (solo efectos)
  for (const m of fuente.matchAll(/\bimport\s*(["'`])([^"'`]*)\1/g)) if (especificadorDePaquete(m[2])) return true
  // import(…) y require(…): con un literal se revisa; con cualquier otra cosa no se sabe qué carga.
  for (const m of fuente.matchAll(/\b(?:import|require)\s*\(\s*([^)]*)\)/g)) {
    const arg = m[1].trim()
    const lit = /^(["'])([^"'`]*)\1$/.exec(arg)
    if (!lit) return true
    if (especificadorDePaquete(lit[2])) return true
  }
  return false
}

type Estado = { entradas: number }

async function archivoNecesita(file: string, nombre: string): Promise<boolean> {
  if (nombre === "package.json") return true
  if (!CODIGO.has(path.extname(nombre).toLowerCase())) return false
  try {
    const st = await fs.stat(file)
    if (st.size > MAX_BYTES) return true
    return codigoNecesitaPaquete(await fs.readFile(file, "utf8"))
  } catch {
    return true
  }
}

async function carpetaRevisadaNecesita(dir: string, profundidad: number, estado: Estado): Promise<boolean> {
  if (profundidad > MAX_PROFUNDIDAD) return true
  let entradas
  try {
    entradas = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return true
  }
  for (const e of entradas) {
    if (++estado.entradas > MAX_ENTRADAS) return true
    const p = path.join(dir, e.name)
    if (e.isFile()) {
      if (await archivoNecesita(p, e.name)) return true
      continue
    }
    if (e.isDirectory()) {
      if (e.name === "node_modules") return true
      if (await carpetaRevisadaNecesita(p, profundidad + 1, estado)) return true
      continue
    }
    return true // enlace, socket…: duda
  }
  return false
}

/** `true` si la carpeta de config necesita la instalación de dependencias. Una carpeta que no existe no necesita nada. */
export async function carpetaNecesitaInstalar(dir: string): Promise<boolean> {
  let entradas
  try {
    entradas = await fs.readdir(dir, { withFileTypes: true })
  } catch (e: any) {
    if (e?.code === "ENOENT") return false
    return true
  }
  const estado: Estado = { entradas: 0 }
  for (const e of entradas) {
    if (++estado.entradas > MAX_ENTRADAS) return true
    const p = path.join(dir, e.name)
    if (e.isFile()) {
      if (await archivoNecesita(p, e.name)) return true
      continue
    }
    if (e.isDirectory()) {
      if (NEUTRAS.has(e.name)) continue
      if (REVISADAS.has(e.name)) {
        if (await carpetaRevisadaNecesita(p, 1, estado)) return true
        continue
      }
      return true // node_modules, command/, mode/ u otra carpeta: como antes
    }
    return true // enlace u otro tipo de entrada: duda
  }
  return false
}

/** Ruta del archivo de un complemento declarado como `file://` (o `null` si es un paquete u otra cosa). */
function rutaDeComplemento(spec: unknown): string | null {
  const s = Array.isArray(spec) ? spec[0] : spec
  if (typeof s !== "string" || !s.startsWith("file://")) return null
  try {
    return fileURLToPath(s)
  } catch {
    return null
  }
}

/** `true` si el complemento es un archivo de `plugin(s)/` de una de las carpetas revisadas (su código ya se revisó). */
export function complementoCubierto(spec: unknown, carpetas: string[]): boolean {
  const ruta = rutaDeComplemento(spec)
  if (!ruta) return false
  return carpetas.some((dir) =>
    ["plugin", "plugins"].some((sub) => {
      const rel = path.relative(path.join(dir, sub), ruta)
      return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel)
    }),
  )
}

/**
 * Decide si hay que instalar dependencias en las carpetas de config: si algún complemento declarado no está cubierto por las carpetas,
 * o si alguna carpeta lo necesita. Se instala en todas o en ninguna (una herramienta de una carpeta puede importar de otra).
 */
export async function necesitaInstalar(input: { carpetas: string[]; complementos: readonly unknown[] }): Promise<boolean> {
  if (input.complementos.some((spec) => !complementoCubierto(spec, input.carpetas))) return true
  for (const dir of input.carpetas) if (await carpetaNecesitaInstalar(dir)) return true
  return false
}
