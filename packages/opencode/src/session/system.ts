import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Context, Effect, Layer, Scope } from "effect"

import { Config } from "@/config/config"
import { InstanceState } from "@/effect/instance-state"

import PROMPT_ANTHROPIC from "./prompt/anthropic.txt"
import PROMPT_DEFAULT from "./prompt/default.txt"
import PROMPT_DEFAULT_COMPACTO from "./prompt/default-compacto.txt"
import { recorteActivo } from "@/tool/ahorro-tokens"
import { Global } from "@opencode-ai/core/global"
import PROMPT_BEAST from "./prompt/beast.txt"
import PROMPT_GEMINI from "./prompt/gemini.txt"
import PROMPT_GPT from "./prompt/gpt.txt"
import PROMPT_ASTRA from "./prompt/gpt-astra.txt"
import PROMPT_KIMI from "./prompt/kimi.txt"
import PROMPT_META from "./prompt/meta.txt"

import PROMPT_CODEX from "./prompt/codex.txt"
import PROMPT_TRINITY from "./prompt/trinity.txt"
import type { Provider } from "@/provider/provider"
import type { Agent } from "@/agent/agent"
import { Permission } from "@/permission"
import { Skill } from "@/skill"
import { Location } from "@opencode-ai/core/location"
import { LocationServiceMap, locationServiceMapLayer } from "@opencode-ai/core/location-services"
import { Reference } from "@opencode-ai/core/reference"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Comprension } from "./comprension"
import { Ritmo } from "./ritmo"
import { MCP } from "@/mcp"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"

export function provider(model: Provider.Model) {
  return base(model).map((text) => Ritmo.agregar(Comprension.agregarLineas(text), model.api.id))
}

function base(model: Provider.Model) {
  if (model.api.id.includes("muse")) {
    const name = model.api.id.includes("muse-glimmer") ? "Muse Glimmer" : "Muse Spark"
    return [PROMPT_META.replaceAll("{{MODEL_NAME}}", name)]
  }
  if (model.api.id.includes("gpt-4") || model.api.id.includes("o1") || model.api.id.includes("o3"))
    return [PROMPT_BEAST]
  if (model.api.id.includes("gpt")) {
    if (model.api.id.includes("gpt-6")) return [PROMPT_ASTRA]
    if (model.api.id.includes("codex")) {
      return [PROMPT_CODEX]
    }
    return [PROMPT_GPT]
  }
  if (model.api.id.includes("gemini-")) return [PROMPT_GEMINI]
  // Ensayo acotado a la versión medida. El prompt especializado sigue siendo el predeterminado.
  if (model.api.id === "claude-haiku-5-5" && process.env.LAZUNOX_HAIKU_COMPACTO === "1" && recorteActivo("sistema"))
    return [PROMPT_DEFAULT_COMPACTO]
  if (model.api.id.includes("claude")) return [PROMPT_ANTHROPIC]
  if (model.api.id.toLowerCase().includes("trinity")) return [PROMPT_TRINITY]
  if (
    model.api.id.toLowerCase().includes("kimi") ||
    ["kimi-for-coding", "moonshotai", "moonshotai-cn"].includes(model.providerID)
  )
    return [PROMPT_KIMI]
  return [recorteActivo("sistema") ? PROMPT_DEFAULT_COMPACTO : PROMPT_DEFAULT]
}

// Lazunox (P02, caché estable): el prefijo de la petición debe ser idéntico byte a byte entre pasos
// consecutivos. Orden: instrucciones, MCP, skills y entorno AL FINAL (lo más cambiante, como el día).
// Solo cambia el orden; el contenido de cada parte no se toca.
export function assemble(input: { env: string[]; instructions: string[]; mcp?: string; skills?: string }): string[] {
  return [
    ...input.instructions,
    ...(input.mcp ? [input.mcp] : []),
    ...(input.skills ? [input.skills] : []),
    ...input.env,
  ]
}

// Fecha estable: solo el día (sin hora ni segundos); cambia una vez al día, no en cada paso.
export function stableDate(now: Date = new Date()) {
  return now.toDateString()
}

// Counts include hidden entries, even when the preview omits their names.
export function directoryPreview(entries: readonly FSUtil.DirEntry[]) {
  const visible = entries.filter((entry) => !entry.name.startsWith("."))
  const selected = (entries.length > 200 ? [] : visible.length > 0 ? visible : entries)
    .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, 30)
  const count = `  Working directory (showing ${selected.length} of ${entries.length} entries`
  const incomplete = `${count}; INCOMPLETE — list the directory before acting on its files):`
  // If only dotfiles were omitted, a direct read will verify the requested paths without a discovery round trip.
  if (selected.length && selected.length === visible.length && visible.length < entries.length) {
    const names = selected.map((entry) => entry.name + (entry.type === "directory" ? "/" : ""))
    const snapshot = `${count}; INCOMPLETE — only hidden entries omitted. Read known files directly in parallel without listing first. List including hidden entries for discovery, absence checks or folder-wide changes):\n  ${JSON.stringify(names)}`
    if (snapshot.length <= 1200) return snapshot
  }
  // Reserve the incomplete header and JSON punctuation before sharing the name budget.
  const limit = Math.floor((1200 - incomplete.length - 3 - (selected.length + 1)) / (selected.length || 1))
  const names = selected.map((entry) => previewName(entry, limit))
  const partial =
    names.length < entries.length ||
    selected.some((entry, index) => names[index] !== entry.name + (entry.type === "directory" ? "/" : ""))
  return [
    partial ? incomplete : `  Working directory (all ${entries.length} entries):`,
    ...(entries.length > 200 ? [] : [`  ${JSON.stringify(names)}`]),
  ].join("\n")
}

function previewName(entry: FSUtil.DirEntry, limit: number) {
  const suffix = entry.type === "directory" ? "/" : ""
  if (JSON.stringify(entry.name + suffix).length <= limit) return entry.name + suffix
  const prefix = Array.from(entry.name)
  while (JSON.stringify(prefix.join("") + "…" + suffix).length > limit) prefix.pop()
  return prefix.join("") + "…" + suffix
}

export interface Interface {
  /** Listado de la carpeta de trabajo, o `undefined` si está apagado. */
  readonly folder: () => Effect.Effect<string | undefined>
  /** `folder`: el listado ya fijado para la conversación. Sin él se lee la carpeta. */
  readonly environment: (model: Provider.Model, folder?: string) => Effect.Effect<string[]>
  readonly skills: (agent: Agent.Info) => Effect.Effect<string | undefined>
  // `minimo` (Lazunox 6.3): solo los servidores con alguna herramienta que el agente pueda usar; los que no declaran herramientas, fuera.
  readonly mcp: (
    agent: Agent.Info,
    permission?: PermissionV1.Ruleset,
    minimo?: boolean,
  ) => Effect.Effect<string | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SystemPrompt") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const skill = yield* Skill.Service
    const mcp = yield* MCP.Service
    const locations = yield* LocationServiceMap.Service
    const fs = yield* FSUtil.Service
    const config = yield* Config.Service
    const scope = yield* Scope.Scope

    const referencias = Effect.fn("SystemPrompt.referencias")(function* () {
      const listar = Effect.gen(function* () {
        return (yield* (yield* Reference.Service).list()).filter((reference) => reference.description !== undefined)
      }).pipe(Effect.provide(locations.get(Location.fromInstance(yield* InstanceState.context))))
      const cfg = yield* config.get()
      if (cfg.puede_referenciar || cfg.plugin_origins?.length) return yield* listar
      // Lazunox: solo la configuración o un complemento añaden referencias. Sin ellos no hay nada que listar, y esperar aquí a que
      // arranquen los servicios de la carpeta retrasaba el primer pedido. Arrancan igual, porque también vigilan los archivos.
      yield* listar.pipe(
        Effect.catchCause((cause) => Effect.logWarning("location services failed to boot", { cause })),
        Effect.forkIn(scope),
      )
      return []
    })

    const folder = Effect.fn("SystemPrompt.folder")(function* () {
      if (process.env.LAZUNOX_VISTAZO_CARPETA?.trim() === "0") return
      const ctx = yield* InstanceState.context
      return yield* fs.readDirectoryEntries(ctx.directory).pipe(
        Effect.map(directoryPreview),
        Effect.orElseSucceed(
          () =>
            "  Working directory (total unknown, showing 0 entries; INCOMPLETE — list the directory before acting on its files): unavailable",
        ),
      )
    })

    return Service.of({
      folder,

      environment: Effect.fn("SystemPrompt.environment")(function* (model: Provider.Model, fixed?: string) {
        const ctx = yield* InstanceState.context
        const preview = fixed ?? (yield* folder())
        const references = yield* referencias()
        return [
          [
            `You are powered by the model named ${model.api.id}. The exact model ID is ${model.providerID}/${model.api.id}`,
            `Here is some useful information about the environment you are running in:`,
            `<env>`,
            `  Working directory: ${ctx.directory}`,
            ...(recorteActivo("sistema") && ctx.worktree === ctx.directory
              ? []
              : [`  Workspace root folder: ${ctx.worktree}`]),
            `  Is directory a git repo: ${ctx.project.vcs === "git" ? "yes" : "no"}`,
            `  Platform: ${process.platform}`,
            ...(recorteActivo("cache")
              ? [`  Temporary directory (exists, pre-approved for external directory access): ${Global.Path.tmp}`]
              : []),
            `  Today's date: ${stableDate()}`,
            ...(preview === undefined
              ? []
              : [
                  "  Directory snapshot taken earlier in this conversation. It may include files you created. A later <directory-snapshot> replaces it. Verify later changes with tools before relying on this list.",
                  preview,
                ]),
            `</env>`,
          ].join("\n"),
          references.length === 0
            ? undefined
            : [
                "Project references provide additional directories that can be accessed when relevant.",
                "<available_references>",
                ...references
                  .toSorted((a, b) => a.name.localeCompare(b.name))
                  .flatMap((reference) => [
                    "  <reference>",
                    `    <name>${reference.name}</name>`,
                    `    <path>${reference.path}</path>`,
                    ...(reference.description === undefined
                      ? []
                      : [`    <description>${reference.description}</description>`]),
                    "  </reference>",
                  ]),
                "</available_references>",
              ].join("\n"),
        ].filter((part): part is string => part !== undefined)
      }),

      skills: Effect.fn("SystemPrompt.skills")(function* (agent: Agent.Info) {
        if (Permission.disabled(["skill"], agent.permission).has("skill")) return

        const list = yield* skill.available(agent, { paraModelo: true })

        return [
          ...(recorteActivo("sistema")
            ? ["Use the skill tool to load a skill when a task matches its description."]
            : [
                "Skills provide specialized instructions and workflows for specific tasks.",
                "Use the skill tool to load a skill when a task matches its description.",
              ]),
          // the agents seem to ingest the information about skills a bit better if we present a more verbose
          // version of them here and a less verbose version in tool description, rather than vice versa.
          Skill.fmt(list, { verbose: true }),
        ].join("\n")
      }),

      mcp: Effect.fn("SystemPrompt.mcp")(function* (
        agent: Agent.Info,
        permission?: PermissionV1.Ruleset,
        minimo?: boolean,
      ) {
        const ruleset = Permission.merge(agent.permission, permission ?? [])
        const instructions = (yield* mcp.instructions()).filter(
          (item) =>
            (item.tools.length === 0 && !minimo) ||
            (item.tools.length > 0 && Permission.disabled(item.tools, ruleset).size < item.tools.length),
        )
        if (instructions.length === 0) return

        return [
          "<mcp_instructions>",
          ...instructions.flatMap((item) => [
            `  <server name="${item.name}">`,
            ...item.instructions.split("\n").map((line) => `    ${line}`),
            "  </server>",
          ]),
          "</mcp_instructions>",
        ].join("\n")
      }),
    })
  }),
)

const locationServiceMapNode = LayerNode.make({
  service: LocationServiceMap.Service,
  layer: locationServiceMapLayer,
  deps: [],
})

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [Skill.node, MCP.node, locationServiceMapNode, FSUtil.node, Config.node],
})

export * as SystemPrompt from "./system"
