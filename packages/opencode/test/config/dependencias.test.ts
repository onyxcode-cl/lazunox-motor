import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { pathToFileURL } from "url"
import { ConfigDependencias } from "../../src/config/dependencias"

// Lazunox (primer arranque sin npm): criterio de instalación de `@opencode-ai/plugin` en las carpetas de config.

const temporales: string[] = []
afterEach(async () => {
  for (const d of temporales.splice(0)) {
    await fs.chmod(d, 0o755).catch(() => {})
    await fs.rm(d, { recursive: true, force: true })
  }
})

async function carpeta(archivos: Record<string, string>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lzx-deps-"))
  temporales.push(dir)
  for (const [rel, txt] of Object.entries(archivos)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fs.writeFile(path.join(dir, rel), txt)
  }
  return dir
}

// Lo que escribe `prepareOpencodeConfigDir` de la app (forma real: complementos JS sin imports, sello, agentes y skills con scripts).
const APP = {
  ".gitignore": "node_modules\npackage.json\npackage-lock.json\nbun.lock\n.gitignore",
  ".lazunox-version": "1.0.0",
  "agents/chat.md": "---\nmode: primary\n---\nHola",
  "skills/docx/SKILL.md": "---\nname: docx\n---\n",
  "skills/docx/scripts/build_chat_docx.cjs": 'const docx = require("docx")\n',
  "plugins/lazunox-env.js": "export const LazunoxEnv = async () => ({ 'shell.env': async (_i, o) => { delete o.env.X } })\n",
  "plugins/lazunox-plan-gate.js":
    "export const PlanGate = async () => ({ 'tool.execute.before': async () => { await fetch(process.env.U + '/plan-status') } })\n",
}

const instalar = (carpetas: string[], complementos: unknown[] = []) =>
  ConfigDependencias.necesitaInstalar({ carpetas, complementos })

const complementosDe = async (dir: string) =>
  (await fs.readdir(path.join(dir, "plugins")).catch(() => [] as string[])).map(
    (f) => pathToFileURL(path.join(dir, "plugins", f)).href,
  )

describe("criterio de instalación de dependencias de config", () => {
  test("carpeta solo con lo que escribe la app (y la global con su .gitignore): no instala", async () => {
    const app = await carpeta(APP)
    const global = await carpeta({ ".gitignore": "node_modules", "opencode.json": "{}" })
    expect(await instalar([global, app], await complementosDe(app))).toBe(false)
  })

  test("carpeta vacía o inexistente: no instala", async () => {
    const vacia = await carpeta({})
    expect(await instalar([vacia, path.join(vacia, "no-existe")])).toBe(false)
  })

  test("con un complemento de la persona que importa un paquete: instala", async () => {
    const app = await carpeta({ ...APP, "plugins/mio.ts": 'import type { Plugin } from "@opencode-ai/plugin"\nexport const P: Plugin = async () => ({})\n' })
    expect(await instalar([app], await complementosDe(app))).toBe(true)
  })

  test("con un complemento que importa otro archivo que importa un paquete: instala", async () => {
    const app = await carpeta({
      ...APP,
      "plugins/mio.js": 'import { x } from "./lib/x.js"\nexport const P = async () => ({})\n',
      "plugins/lib/x.js": 'export { x } from "zod"\n',
    })
    expect(await instalar([app], await complementosDe(app))).toBe(true)
  })

  test("complemento con import dinámico no literal o require de paquete: instala", async () => {
    for (const fuente of ["const m = await import(nombre)", 'const z = require("zod")', "import.meta.resolve('x')", 'import "zod"']) {
      const app = await carpeta({ ...APP, "plugins/mio.js": fuente })
      expect(await instalar([app], await complementosDe(app))).toBe(true)
    }
  })

  test("complemento que solo usa módulos de Node/Bun y rutas relativas: no instala", async () => {
    const app = await carpeta({
      ...APP,
      "plugins/mio.ts":
        'import fs from "node:fs"\nimport path from "path"\nimport { x } from "./x.ts"\nconst y = await import("node:os")\nimport { $ } from "bun"\nexport const P = async () => ({})\n',
      "plugins/x.ts": "export const x = 1\n",
    })
    expect(await instalar([app], await complementosDe(app))).toBe(false)
  })

  test("con tool/x.ts que importa @opencode-ai/plugin: instala (también en la otra carpeta)", async () => {
    const app = await carpeta(APP)
    const global = await carpeta({ "tool/x.ts": 'import { tool } from "@opencode-ai/plugin"\nexport default tool({})\n' })
    expect(await instalar([global, app], await complementosDe(app))).toBe(true)
  })

  test("con package.json: instala", async () => {
    const app = await carpeta({ ...APP, "package.json": '{"dependencies":{"@opencode-ai/plugin":"1.0.0"}}' })
    expect(await instalar([app], await complementosDe(app))).toBe(true)
  })

  test("package.json dentro de plugins/ o node_modules en la raíz: instala", async () => {
    expect(await instalar([await carpeta({ ...APP, "plugins/sub/package.json": "{}" })])).toBe(true)
    expect(await instalar([await carpeta({ ...APP, "node_modules/x/index.js": "" })])).toBe(true)
  })

  test("otra subcarpeta desconocida o un enlace: instala (como antes)", async () => {
    expect(await instalar([await carpeta({ ...APP, "command/x.md": "hola" })])).toBe(true)
    const app = await carpeta(APP)
    await fs.symlink(path.join(app, "agents"), path.join(app, "enlace"))
    expect(await instalar([app])).toBe(true)
  })

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("carpeta ilegible: instala", async () => {
    const app = await carpeta(APP)
    await fs.chmod(app, 0o000)
    expect(await instalar([app])).toBe(true)
  })

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("archivo de código ilegible: instala", async () => {
    const app = await carpeta({ ...APP, "plugins/mio.js": "export const P = 1" })
    await fs.chmod(path.join(app, "plugins", "mio.js"), 0o000)
    expect(await instalar([app])).toBe(true)
    await fs.chmod(path.join(app, "plugins", "mio.js"), 0o644)
  })

  test("complemento npm o archivo fuera de las carpetas: instala (como antes)", async () => {
    const app = await carpeta(APP)
    expect(await instalar([app], ["opencode-wakatime@1.0.0"])).toBe(true)
    expect(await instalar([app], [pathToFileURL(path.join(os.tmpdir(), "externo.js")).href])).toBe(true)
    expect(await instalar([app], [[pathToFileURL(path.join(app, "plugins", "lazunox-env.js")).href, {}]])).toBe(false)
  })

  test("especificadores", () => {
    const { especificadorDePaquete: p } = ConfigDependencias
    expect(["./a", "../a", "/a", "file:///a", "node:fs", "fs", "fs/promises", "bun", "bun:sqlite", "C:\\a"].map(p)).toEqual(
      Array(10).fill(false),
    )
    expect(["@opencode-ai/plugin", "zod", "lodash/fp"].map(p)).toEqual([true, true, true])
  })
})
