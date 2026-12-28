import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Effect, Layer, PlatformError } from "effect"
import type { Agent } from "../../src/agent/agent"
import { NamedError } from "@opencode-ai/core/util/error"
import { Skill } from "../../src/skill"
import { Permission } from "../../src/permission"
import type { Provider } from "../../src/provider/provider"
import { SystemPrompt } from "../../src/session/system"
import { MCP } from "../../src/mcp"
import { testEffect } from "../lib/effect"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { TestInstance, testInstanceStoreLayer } from "../fixture/fixture"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import { Config } from "../../src/config/config"
import { InstanceState } from "../../src/effect/instance-state"
import { InstanceRef } from "../../src/effect/instance-ref"

const original = {
  LAZUNOX_VISTAZO_CARPETA: process.env.LAZUNOX_VISTAZO_CARPETA,
  LAZUNOX_LINEAS_COMPRENSION: process.env.LAZUNOX_LINEAS_COMPRENSION,
  LAZUNOX_AHORRO_TOKENS: process.env.LAZUNOX_AHORRO_TOKENS,
}

beforeEach(() => {
  for (const key of Object.keys(original)) delete process.env[key]
})

afterEach(() => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

const skills: Skill.Info[] = [
  {
    name: "zeta-skill",
    description: "Zeta skill.",
    location: "/tmp/zeta-skill/SKILL.md",
    content: "# zeta-skill",
  },
  {
    name: "alpha-skill",
    description: "Alpha skill.",
    location: "/tmp/alpha-skill/SKILL.md",
    content: "# alpha-skill",
  },
  {
    name: "middle-skill",
    description: "Middle skill.",
    location: "/tmp/middle-skill/SKILL.md",
    content: "# middle-skill",
  },
  {
    name: "manual-skill",
    location: "/tmp/manual-skill/SKILL.md",
    content: "# manual-skill",
  },
]

const build: Agent.Info = {
  name: "build",
  mode: "primary",
  permission: Permission.fromConfig({ "*": "allow" }),
  options: {},
}

const it = testEffect(
  LayerNode.compile(SystemPrompt.node, [
    [
      MCP.node,
      Layer.mock(MCP.Service, {
        instructions: () =>
          Effect.succeed([
            {
              name: "guide-server",
              instructions: "Use lookup before mutate.",
              tools: [],
            },
            {
              name: "tool-server",
              instructions: "Prefer search before update.",
              tools: ["tool-server_search", "tool-server_update"],
            },
          ]),
      }),
    ],
    [
      Skill.node,
      Layer.succeed(
        Skill.Service,
        Skill.Service.of({
          get: (name) => Effect.succeed(skills.find((skill) => skill.name === name)),
          require: (name) => {
            const info = skills.find((skill) => skill.name === name)
            if (info) return Effect.succeed(info)
            return Effect.fail(new Skill.NotFoundError({ name, available: skills.map((skill) => skill.name) }))
          },
          all: () => Effect.succeed(skills),
          dirs: () => Effect.succeed([]),
          available: () => Effect.succeed(skills),
          meta: () =>
            Effect.succeed({
              allowedTools: [],
              disallowedTools: [],
              fork: false,
              paths: [],
              disableModelInvocation: false,
              avisos: [],
            }),
          invocable: () => Effect.succeed({ ok: true as const }),
          tocar: () => Effect.succeed([]),
        }),
      ),
    ],
  ]),
)

const environment = testEffect(
  Layer.mergeAll(
    LayerNode.compile(LayerNode.group([SystemPrompt.node, FSUtil.node, Config.node])),
    testInstanceStoreLayer,
  ),
)
const model = { providerID: "test", api: { id: "gpt-6-luna" } } as Provider.Model

describe("session.system", () => {
  test("preview construction: empty directory", () => {
    expect(SystemPrompt.directoryPreview([])).toBe("  Working directory (all 0 entries):\n  []")
  })

  test("preview construction: three entries, sorted with directory suffix", () => {
    expect(
      SystemPrompt.directoryPreview([
        { name: "zeta.txt", type: "file" },
        { name: "carpeta", type: "directory" },
        { name: "alfa.txt", type: "file" },
      ]),
    ).toBe('  Working directory (all 3 entries):\n  ["alfa.txt","carpeta/","zeta.txt"]')
  })

  test("preview construction: regression with all ten files, including archivo-8.dat", () => {
    expect(
      SystemPrompt.directoryPreview(
        ["LEEME.txt", ...Array.from({ length: 8 }, (_, index) => `archivo-${index + 1}.dat`), "recuerdo.txt"].map(
          (name) => ({ name, type: "file" }),
        ),
      ),
    ).toBe(
      '  Working directory (all 10 entries):\n  ["LEEME.txt","archivo-1.dat","archivo-2.dat","archivo-3.dat","archivo-4.dat","archivo-5.dat","archivo-6.dat","archivo-7.dat","archivo-8.dat","recuerdo.txt"]',
    )
  })

  for (const total of [30, 31, 200, 250]) {
    test(`preview construction: ${total} entries`, () => {
      const entries = Array.from({ length: total }, (_, index) => ({
        name: `archivo-${String(index + 1).padStart(3, "0")}.dat`,
        type: "file" as const,
      })).reverse()
      const names = JSON.stringify(
        Array.from({ length: 30 }, (_, index) => `archivo-${String(index + 1).padStart(3, "0")}.dat`),
      )
      expect(SystemPrompt.directoryPreview(entries)).toBe(
        total === 30
          ? `  Working directory (all 30 entries):\n  ${names}`
          : total > 200
            ? `  Working directory (showing 0 of ${total} entries; INCOMPLETE — list the directory before acting on its files):`
            : `  Working directory (showing 30 of ${total} entries; INCOMPLETE — list the directory before acting on its files):\n  ${names}`,
      )
    })
  }

  test("preview construction: long names fit within 1200 characters, keeping ellipsis and directory suffix", () => {
    const output = SystemPrompt.directoryPreview(
      Array.from({ length: 30 }, (_, index) => ({
        name: `${String(index).padStart(2, "0")}-${"a".repeat(200)}`,
        type: "directory" as const,
      })),
    )
    expect(output).toBe(
      "  Working directory (showing 30 of 30 entries; INCOMPLETE — list the directory before acting on its files):\n  " +
        JSON.stringify(
          Array.from({ length: 30 }, (_, index) => `${String(index).padStart(2, "0")}-${"a".repeat(28)}…/`),
        ),
    )
    expect(output.length).toBeLessThanOrEqual(1200)
  })

  test("preview construction: hidden-only folders show names; hidden entries still count when omitted", () => {
    expect(SystemPrompt.directoryPreview([{ name: ".oculto", type: "directory" }])).toBe(
      '  Working directory (all 1 entries):\n  [".oculto/"]',
    )
    expect(
      SystemPrompt.directoryPreview([
        { name: ".oculto", type: "file" },
        { name: "visible.txt", type: "file" },
      ]),
    ).toBe(
      '  Working directory (showing 1 of 2 entries; INCOMPLETE — only hidden entries omitted. Read known files directly in parallel without listing first. List including hidden entries for discovery, absence checks or folder-wide changes):\n  ["visible.txt"]',
    )
  })

  test("a Git directory alone does not require discovery before reading known files", () => {
    const git = { name: ".git", type: "directory" as const }
    const files = ["code.py", "app.py"].map((name) => ({ name, type: "file" as const }))
    const preview = SystemPrompt.directoryPreview([git, ...files])
    expect(preview).toContain("Read known files directly in parallel")
    expect(preview).toContain("List including hidden entries for discovery, absence checks or folder-wide changes")
    expect(preview).not.toContain(".git")
    expect(JSON.parse(preview.split("\n")[1]!)).toEqual(["app.py", "code.py"])
    for (const [total, width] of [
      [31, 2],
      [201, 2],
      [28, 140],
      [1, 1300],
      [30, 30],
    ] as const) {
      const entries = Array.from({ length: total }, (_, i) => ({
        name: String(i).padStart(width, "x"),
        type: "file" as const,
      }))
      const limited = SystemPrompt.directoryPreview([git, ...entries])
      expect(limited).toContain("list the directory before acting on its files")
      expect(limited).not.toContain("only hidden entries omitted")
      expect(limited.length).toBeLessThanOrEqual(1200)
    }
  })

  test("preview construction: JSON escaping and Unicode truncation obey the block budget", () => {
    const output = SystemPrompt.directoryPreview(
      Array.from({ length: 30 }, (_, index) => ({
        name: `${String(index).padStart(2, "0")}-` + '\n"😀'.repeat(50),
        type: "file" as const,
      })),
    )
    expect(output.length).toBeLessThanOrEqual(1200)
    expect(output.split("\n")).toHaveLength(2)
    const names: string[] = JSON.parse(output.split("\n")[1].trim())
    expect(names).toHaveLength(30)
    expect(names.every((name) => name.endsWith("…") && name.isWellFormed())).toBe(true)
  })

  for (const preview of ["0", "1"]) {
    for (const mask of Array.from({ length: 16 }, (_, index) => index)) {
      environment.instance(`contexto: vistazo=${preview}, subconjunto=${mask}`, () =>
        Effect.gen(function* () {
          const dir = yield* TestInstance
          const ctx = yield* InstanceState.context
          const fs = yield* FSUtil.Service
          const prompt = yield* SystemPrompt.Service
          yield* fs.writeFileString(path.join(dir.directory, "carta.txt"), "CONTENIDO PRIVADO")
          process.env.LAZUNOX_VISTAZO_CARPETA = preview
          process.env.LAZUNOX_LINEAS_COMPRENSION =
            [1, 2, 3, 4].filter((_, index) => (mask & (1 << index)) !== 0).join(",") || "0"
          // Bloque exacto de 6945916 (7bac581^), con los recortes por defecto.
          const previous = [
            `You are powered by the model named gpt-6-luna. The exact model ID is test/gpt-6-luna
Here is some useful information about the environment you are running in:
<env>
  Working directory: ${dir.directory}
  Workspace root folder: ${ctx.worktree}
  Is directory a git repo: no
  Platform: ${process.platform}
  Temporary directory (exists, pre-approved for external directory access): ${Global.Path.tmp}
  Today's date: ${SystemPrompt.stableDate()}
</env>`,
          ]
          const output = yield* prompt.environment(model)
          expect(output).toEqual(
            preview === "0"
              ? previous
              : [
                  previous[0].replace(
                    "\n</env>",
                    `\n  Directory snapshot taken earlier in this conversation. It may include files you created. A later <directory-snapshot> replaces it. Verify later changes with tools before relying on this list.\n  Working directory (all 1 entries):\n  ["carta.txt"]\n</env>`,
                  ),
                ],
          )
          // También se comprueba el ensamblado: instrucciones, MCP, skills y entorno.
          expect(
            SystemPrompt.assemble({ env: output, instructions: ["instrucciones"], mcp: "MCP", skills: "skills" }),
          ).toEqual(["instrucciones", "MCP", "skills", ...output])
        }),
      )
    }
  }

  environment.instance(
    "apagado conserva el entorno anterior sin recortes y no lee la carpeta; cambia en el mismo servicio",
    () =>
      Effect.gen(function* () {
        const dir = yield* TestInstance
        const ctx = yield* InstanceState.context
        const fs = yield* FSUtil.Service
        const prompt = yield* SystemPrompt.Service
        yield* fs.writeFileString(path.join(dir.directory, "carta.txt"), "carta")
        process.env.LAZUNOX_AHORRO_TOKENS = "0"
        process.env.LAZUNOX_LINEAS_COMPRENSION = "0"
        process.env.LAZUNOX_VISTAZO_CARPETA = " 0 "
        const read = spyOn(fs, "readDirectoryEntries")
        yield* Effect.gen(function* () {
          // Se reutiliza el mismo Effect, además del servicio, al cambiar el interruptor.
          const request = prompt.environment(model)
          expect(yield* request).toEqual([
            `You are powered by the model named gpt-6-luna. The exact model ID is test/gpt-6-luna
Here is some useful information about the environment you are running in:
<env>
  Working directory: ${dir.directory}
  Workspace root folder: ${ctx.worktree}
  Is directory a git repo: no
  Platform: ${process.platform}
  Today's date: ${SystemPrompt.stableDate()}
</env>`,
          ])
          expect(read).not.toHaveBeenCalled()
          process.env.LAZUNOX_VISTAZO_CARPETA = "1"
          expect((yield* request).join("\n")).toContain('["carta.txt"]')
          expect(read).toHaveBeenCalledTimes(1)
          process.env.LAZUNOX_VISTAZO_CARPETA = "0"
          expect((yield* request).join("\n")).not.toContain("Working directory (")
          expect(read).toHaveBeenCalledTimes(1)
        }).pipe(Effect.ensuring(Effect.sync(() => read.mockRestore())))
      }),
  )

  // Cada archivo elige entre `references` y la clave antigua `reference`. Lo que se anuncia tiene que salir igual venga de donde venga.
  const guia = (path: string, description = `Guía ${path}`) => ({ path, description })
  type Archivos = Record<string, object>
  const conArchivos = (archivos: Archivos) =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const fs = yield* FSUtil.Service
      for (const [archivo, datos] of Object.entries(archivos))
        yield* fs.writeWithDirs(
          path.join(directory, archivo),
          JSON.stringify({ $schema: "https://opencode.ai/config.json", ...datos }),
        )
      const texto = (yield* (yield* SystemPrompt.Service).environment(model)).join("\n")
      return {
        alias: [...texto.matchAll(/<name>(.*?)<\/name>/g)].map((m) => m[1]).toSorted(),
        cfg: yield* (yield* Config.Service).get(),
        directory,
      }
    })
  const raiz = "opencode.json"
  const interior = ".opencode/opencode.json"
  for (const [nombre, archivos, alias] of [
    ["la clave de ahora", { [raiz]: { references: { a: guia("./a") } } }, ["a"]],
    ["la clave antigua", { [raiz]: { reference: { a: guia("./a") } } }, ["a"]],
    [
      "vacía en un archivo y la antigua en otro",
      { [raiz]: { references: {} }, [interior]: { reference: { a: guia("./a") } } },
      ["a"],
    ],
    [
      "la antigua primero y vacía después",
      { [raiz]: { reference: { a: guia("./a") } }, [interior]: { references: {} } },
      ["a"],
    ],
    [
      "una en cada archivo",
      { [raiz]: { reference: { a: guia("./a") } }, [interior]: { references: { b: guia("./b") } } },
      ["a", "b"],
    ],
    [
      "las dos en el mismo archivo: manda la de ahora",
      { [raiz]: { references: { a: guia("./a") }, reference: { b: guia("./b") } } },
      ["a"],
    ],
    ["sin descripción no se anuncia", { [raiz]: { references: { a: "./a", b: guia("./b") } } }, ["b"]],
    ["las dos vacías", { [raiz]: { references: {}, reference: {} } }, []],
    ["ninguna", { [raiz]: {} }, []],
  ] as [string, Archivos, string[]][])
    environment.instance(`referencias: ${nombre}`, () =>
      Effect.gen(function* () {
        const visto = yield* conArchivos(archivos)
        expect(visto.alias).toEqual(alias)
        // Solo se deja de esperar cuando ningún archivo trae nada.
        const algo = Object.values(archivos).some((x) => Object.values(x).some((v) => Object.keys(v).length))
        expect(visto.cfg.puede_referenciar === true).toBe(algo)
      }),
    )

  for (const [nombre, archivos] of [
    ["la clave nueva, que aquí se descarta", { [raiz]: { plugins: ["./nada.ts"] } }],
    ["la clave clásica", { [raiz]: { plugin: ["./nada.ts"] } }],
  ] as [string, Archivos][])
    environment.instance(`un complemento puede añadir referencias: ${nombre}`, () =>
      Effect.gen(function* () {
        expect((yield* conArchivos(archivos)).cfg.puede_referenciar).toBe(true)
      }),
    )

  environment.instance("un complemento suelto en la carpeta también cuenta", () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      yield* (yield* FSUtil.Service).writeWithDirs(
        path.join(directory, ".opencode/plugin/nada.ts"),
        "export default { id: 'nada', effect: () => {} }\n",
      )
      expect((yield* conArchivos({})).cfg.plugin_origins).toHaveLength(1)
    }),
  )

  environment.instance("cerrar mientras la carpeta aún arranca no falla ni se queda esperando", () =>
    Effect.gen(function* () {
      const ctx = yield* InstanceState.context
      const inicio = Date.now()
      for (const _ of [1, 2, 3])
        yield* Effect.gen(function* () {
          const texto = yield* (yield* SystemPrompt.Service).environment(model)
          expect(texto).toHaveLength(1)
        }).pipe(
          Effect.provideService(InstanceRef, ctx),
          Effect.provide(LayerNode.compile(SystemPrompt.node), { local: true }),
          Effect.scoped,
        )
      expect(Date.now() - inicio).toBeLessThan(15_000)
    }),
  )

  environment.instance("environment includes today's date, folder and a names-only preview before any tool call", () =>
    Effect.gen(function* () {
      const dir = yield* TestInstance
      const fs = yield* FSUtil.Service
      const prompt = yield* SystemPrompt.Service
      yield* fs.writeFileString(path.join(dir.directory, "carta.txt"), "CONTENIDO-QUE-NO-DEBE-ENTRAR")
      yield* fs.writeFileString(path.join(dir.directory, "LEEME.txt"), "otra nota")
      yield* fs.writeFileString(path.join(dir.directory, ".oculto"), "oculto")
      yield* fs.makeDirectory(path.join(dir.directory, "carpeta"))
      yield* fs.writeFileString(path.join(dir.directory, "carpeta", "interior.txt"), "interior")
      const output = (yield* prompt.environment(model)).join("\n")
      expect(output).toContain(`Working directory: ${dir.directory}`)
      expect(output).toContain(`Today's date: ${SystemPrompt.stableDate()}`)
      expect(output).toContain(
        'Working directory (showing 3 of 4 entries; INCOMPLETE — only hidden entries omitted. Read known files directly in parallel without listing first. List including hidden entries for discovery, absence checks or folder-wide changes):\n  ["LEEME.txt","carpeta/","carta.txt"]',
      )
      expect(output).not.toContain("CONTENIDO-QUE-NO-DEBE-ENTRAR")
      expect(output).not.toContain(".oculto")
      expect(output).not.toContain("interior.txt")
    }),
  )

  environment.instance("preview caps names and count, escapes filenames and remains stable without changes", () =>
    Effect.gen(function* () {
      const dir = yield* TestInstance
      const fs = yield* FSUtil.Service
      const prompt = yield* SystemPrompt.Service
      yield* Effect.forEach(
        Array.from({ length: 12 }, (_, i) => `${String(i).padStart(2, "0")}-${"a".repeat(80)}`),
        (name) => fs.writeFileString(path.join(dir.directory, name), ""),
      )
      const escaped = process.platform === "win32" ? "00-carta.txt" : '00-"carta\n.txt'
      yield* fs.writeFileString(path.join(dir.directory, escaped), "")
      const first = yield* prompt.environment(model)
      expect(yield* prompt.environment(model)).toEqual(first)
      const line = first
        .join("\n")
        .split("\n")
        .find((line) => line.trim().startsWith("["))!
      const names: string[] = JSON.parse(line.slice(line.indexOf("[")))
      expect(names).toHaveLength(13)
      expect(names.filter((name) => name !== escaped).every((name) => name.endsWith("…"))).toBe(true)
      expect(names).toContain(escaped)
      expect(names).toEqual(names.toSorted())
      expect(first.join("\n")).toContain("Working directory (showing 13 of 13 entries; INCOMPLETE")
      expect(line.length).toBeLessThan(1200)
    }),
  )

  environment.instance("preview refreshes after files change and represents an empty directory explicitly", () =>
    Effect.gen(function* () {
      const dir = yield* TestInstance
      const fs = yield* FSUtil.Service
      const prompt = yield* SystemPrompt.Service
      expect((yield* prompt.environment(model)).join("\n")).toContain("Working directory (all 0 entries):\n  []")
      yield* fs.writeFileString(path.join(dir.directory, "carta.txt"), "carta")
      expect((yield* prompt.environment(model)).join("\n")).toContain('["carta.txt"]')
      yield* fs.remove(path.join(dir.directory, "carta.txt"))
      expect((yield* prompt.environment(model)).join("\n")).toContain("Working directory (all 0 entries):\n  []")
    }),
  )

  environment.instance("a failed directory read is unavailable, never an empty search result", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const prompt = yield* SystemPrompt.Service
      const failed = spyOn(fs, "readDirectoryEntries").mockReturnValueOnce(
        Effect.fail(
          PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method: "readDirectoryEntries" }),
        ),
      )
      const output = (yield* prompt
        .environment(model)
        .pipe(Effect.ensuring(Effect.sync(() => failed.mockRestore())))).join("\n")
      expect(output).toContain(
        "Working directory (total unknown, showing 0 entries; INCOMPLETE — list the directory before acting on its files): unavailable",
      )
      expect(output).not.toContain("Working directory (all 0 entries):\n  []")
      expect(output).toContain(`Today's date: ${SystemPrompt.stableDate()}`)
    }),
  )

  test("selects the Meta prompt for Muse Spark model IDs", () => {
    for (const id of ["meta/muse-spark-preview", "muse-spark-1.1", "muse-spark-1.2"]) {
      const prompt = SystemPrompt.provider({ api: { id } } as Provider.Model)[0]
      expect(prompt).toContain("powered by Muse Spark,")
      expect(prompt).toContain("using Meta Muse Spark.")
      expect(prompt).not.toContain("{{MODEL_NAME}}")
    }
  })

  test("selects the Meta prompt for Muse Glimmer model IDs", () => {
    for (const id of ["meta/muse-glimmer", "meta/muse-glimmer-30b", "muse-glimmer-30b"]) {
      const prompt = SystemPrompt.provider({ api: { id } } as Provider.Model)[0]
      expect(prompt).toContain("powered by Muse Glimmer,")
      expect(prompt).toContain("using Meta Muse Glimmer.")
      expect(prompt).not.toContain("{{MODEL_NAME}}")
    }
  })

  test("selects the Kimi prompt for official provider model IDs", () => {
    for (const providerID of ["kimi-for-coding", "moonshotai", "moonshotai-cn"]) {
      const prompt = SystemPrompt.provider({ providerID, api: { id: "k3" } } as Provider.Model)[0]
      expect(prompt).toContain("# Prompt and Tool Use")
    }
  })

  it.effect("skills output is sorted by name and stable across calls", () =>
    Effect.gen(function* () {
      const prompt = yield* SystemPrompt.Service
      const first = yield* prompt.skills(build)
      const second = yield* prompt.skills(build)
      const output = first ?? (yield* Effect.fail(new NamedError.Unknown({ message: "missing skills output" })))

      expect(first).toBe(second)

      const alpha = output.indexOf("<name>alpha-skill</name>")
      const middle = output.indexOf("<name>middle-skill</name>")
      const zeta = output.indexOf("<name>zeta-skill</name>")

      expect(alpha).toBeGreaterThan(-1)
      expect(middle).toBeGreaterThan(alpha)
      expect(zeta).toBeGreaterThan(middle)
      expect(output).not.toContain("manual-skill")
    }),
  )

  it.effect("MCP output includes connected server instructions", () =>
    Effect.gen(function* () {
      const prompt = yield* SystemPrompt.Service
      const output = yield* prompt.mcp(build)

      expect(output).toBe(
        [
          "<mcp_instructions>",
          '  <server name="guide-server">',
          "    Use lookup before mutate.",
          "  </server>",
          '  <server name="tool-server">',
          "    Prefer search before update.",
          "  </server>",
          "</mcp_instructions>",
        ].join("\n"),
      )
    }),
  )

  it.effect("MCP output omits servers when all advertised tools are denied", () =>
    Effect.gen(function* () {
      const prompt = yield* SystemPrompt.Service
      const output = yield* prompt.mcp(build, Permission.fromConfig({ "tool-server_*": "deny" }))

      expect(output).toBe(
        [
          "<mcp_instructions>",
          '  <server name="guide-server">',
          "    Use lookup before mutate.",
          "  </server>",
          "</mcp_instructions>",
        ].join("\n"),
      )
    }),
  )
})
