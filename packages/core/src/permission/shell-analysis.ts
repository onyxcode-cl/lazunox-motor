export * as ShellAnalysis from "./shell-analysis"

import path from "node:path"
import os from "node:os"
import { realpath, stat } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { Language, type Node } from "web-tree-sitter"
import { ShellRules } from "./shell-rules"

const resolveWasm = (asset: string) => {
  if (asset.startsWith("file://")) return fileURLToPath(asset)
  if (asset.startsWith("/") || /^[a-z]:/i.test(asset)) return asset
  const url = new URL(asset, import.meta.url)
  return fileURLToPath(url)
}

const initialize = async () => {
  const { Parser } = await import("web-tree-sitter")
  const { default: treeWasm } = await import("web-tree-sitter/tree-sitter.wasm" as string, {
    with: { type: "wasm" },
  })
  const treePath = resolveWasm(treeWasm)
  await Parser.init({
    locateFile() {
      return treePath
    },
  })
  const { default: bashWasm } = await import("tree-sitter-bash/tree-sitter-bash.wasm" as string, {
    with: { type: "wasm" },
  })
  const { default: psWasm } = await import("tree-sitter-powershell/tree-sitter-powershell.wasm" as string, {
    with: { type: "wasm" },
  })
  const bashPath = resolveWasm(bashWasm)
  const psPath = resolveWasm(psWasm)
  const [bashLanguage, psLanguage] = await Promise.all([Language.load(bashPath), Language.load(psPath)])
  const bash = new Parser()
  bash.setLanguage(bashLanguage)
  const ps = new Parser()
  ps.setLanguage(psLanguage)
  return { bash, ps }
}

let initialized: ReturnType<typeof initialize> | undefined
export async function parse(command: string, powershell: boolean) {
  const parsers = await (initialized ??= initialize())
  const tree = (powershell ? parsers.ps : parsers.bash).parse(command)
  if (!tree) throw new Error("Failed to parse shell command")
  return tree
}

export const unquote = (value: string) => value.replace(/^(["'])(.*)\1$/s, "$2")
export const words = (command: string) => command.match(/(?:[^\s"'<>|&;]+|"[^"]*"|'[^']*')+/g) ?? []

function nullDestination(value: string, shell: string) {
  return (
    unquote(value) === "/dev/null" ||
    (["cmd", "powershell", "pwsh"].includes(shell) && /^nul$/i.test(unquote(value))) ||
    (["powershell", "pwsh"].includes(shell) && /^"?\$null"?$/i.test(value))
  )
}

// Skip quoted text so a literal '>' is never mistaken for a shell operator.
function redirects(command: string, shell: string) {
  return [
    ...command.matchAll(
      /"(?:\\.|[^"\\])*"|'[^']*'|(?:\d*|\*|&)>>?\|?\s*(&[^\s;&|<>]+|(?:[^\s;&|<>"']+|"[^"]*"|'[^']*')+)/g,
    ),
  ]
    .filter((match) => match[1] !== undefined)
    .map((match) => ({
      text: match[0],
      start: match.index,
      end: match.index + match[0].length,
      destination: match[1]!,
      harmless: /^(?:\d*|\*)>\s*&\d+$/.test(match[0]) || nullDestination(match[1]!, shell),
    }))
}

// cmd has no tree-sitter grammar here. Split only outside quotes, honor ^ escapes,
// and never suggest a persistent rule for expansion, blocks, or incomplete quoting.
export function cmdCommands(command: string) {
  const result: string[] = []
  let quote = false
  let start = 0
  for (let i = 0; i < command.length; i++) {
    if (command[i] === "^") {
      i++
      continue
    }
    if (command[i] === '"') quote = !quote
    if (quote || !/[&|\r\n]/.test(command[i]!)) continue
    if (command[i] === "&" && command[i - 1] === ">") continue
    if (command.slice(start, i).trim()) result.push(command.slice(start, i).trim())
    start = i + 1
  }
  if (command.slice(start).trim()) result.push(command.slice(start).trim())
  return result
}

export function parts(root: Node, shell: string) {
  if (shell === "cmd")
    return cmdCommands(root.text).map((command) => {
      const plain = redirects(command, shell).reduceRight(
        (text, redirect) => text.slice(0, redirect.start) + text.slice(redirect.end),
        command,
      )
      return {
        command,
        tokens: words(plain),
        certain:
          !/^@?(?:if|for|call|start|set)\b/i.test(plain) &&
          !/[()!^>,;=]|%[a-z_][a-z0-9_]*%/i.test(plain) &&
          (plain.match(/"/g)?.length ?? 0) % 2 === 0,
      }
    })
  return root
    .descendantsOfType("command")
    .filter((node): node is Node => !!node)
    .map((node) => {
      const redirections = redirects(node.text, shell)
      const children = node.namedChildren
        .flatMap((child) => (child?.type === "command_elements" ? child.namedChildren : [child]))
        .filter(
          (child): child is Node =>
            !!child &&
            ![
              "variable_assignment",
              "file_redirect",
              "heredoc_redirect",
              "herestring_redirect",
              "redirection",
              "comment",
              "command_argument_sep",
            ].includes(child.type),
        )
      return {
        command: (node.parent?.type === "redirected_statement" ? node.parent.text : node.text).trim(),
        tokens: children
          .filter((child) => !redirections.some((redirect) => child.startIndex - node.startIndex === redirect.start))
          .map((child) => child.text),
        certain:
          !root.hasError &&
          !/[\$`]/.test(
            redirections.reduceRight(
              (text, redirect) => (redirect.harmless ? text.slice(0, redirect.start) + text.slice(redirect.end) : text),
              node.text,
            ),
          ),
      }
    })
}

function covered(node: Node): boolean {
  if (
    ["command", "comment", "empty_statement", "pipeline_chain_tail", "file_redirect", "redirection"].includes(node.type)
  )
    return true
  if (
    ![
      "program",
      "statement_list",
      "pipeline",
      "pipeline_chain",
      "list",
      "redirected_statement",
      "subshell",
      "compound_statement",
    ].includes(node.type)
  )
    return false
  return node.namedChildren.every((child) => child && covered(child))
}

export function analyze(root: Node, shell: string, cwd: string, project: string) {
  const windows = shell === "cmd" || shell === "powershell" || shell === "pwsh"
  const flavor = windows && (/^[a-z]:/i.test(cwd) || cwd.startsWith("\\\\")) ? path.win32 : path
  const commands = parts(root, shell)
  // Commands do not cover executable expressions, assignments, or redirects without a command.
  // In PowerShell, a pipeline expression can invoke arbitrary .NET methods.
  const uncovered =
    shell !== "cmd" &&
    (root.hasError ||
      !covered(root) ||
      root.descendantsOfType(["variable_assignment", "assignment_expression", "declaration_command"]).length > 0 ||
      root
        .descendantsOfType("pipeline_chain")
        .some((node) => node?.namedChildren.some((child) => child?.type !== "command")) ||
      root.descendantsOfType("redirected_statement").some((node) => !node?.descendantsOfType("command").length))
  const writes = redirects(root.text, shell).some((redirect) => !redirect.harmless)
  const directoryChange = (part: (typeof commands)[number]) =>
    /^(?:cd|chdir|pushd|set-location|push-location)$/i.test(unquote(part.tokens[0] ?? ""))
  const directories = new Set<string>()
  const paths = new Set<string>()
  const cwds = [cwd]
  let unknownPath = false
  const resolve = (raw: string, base: string) => {
    if (nullDestination(raw, shell) || /^&\d+$/.test(raw)) return
    const value = unquote(raw)
      .replace(/^FileSystem::/i, "")
      .replace(
        /\$\{env:([^}]+)\}|\$env:([a-z_][a-z0-9_]*)|%([a-z_][a-z0-9_]*)%/gi,
        (original, braced: string | undefined, plain: string | undefined, cmd: string | undefined) => {
          const key = Object.keys(process.env).find(
            (key) => key.toLowerCase() === (braced ?? plain ?? cmd)?.toLowerCase(),
          )
          return key ? (process.env[key] ?? original) : original
        },
      )
      .replace(/^~(?=$|[\\/])/, os.homedir())
      .replace(/^\$\{?PWD\}?(?=$|[\\/])/i, base)
      .replace(/^\$\{HOME\}(?=$|[\\/])/i, os.homedir())
      .replace(/^\$(?:env:)?(?:HOME|USERPROFILE)(?=$|[\\/])/i, os.homedir())
      .replace(/^%USERPROFILE%(?=$|[\\/])/i, os.homedir())
    if (!value || /^(?:https?|ftp):/i.test(value)) return
    // Unknown expansion is not evidence of access to the filesystem root.
    if (
      (shell === "cmd" && /%[a-z_][a-z0-9_]*%|![a-z_][a-z0-9_]*!/i.test(value)) ||
      (!/^'[^']*'$/.test(raw) && /\$(?:[a-z_\d{(@*!?#$-])|`/i.test(value))
    ) {
      unknownPath = true
      return
    }
    if (windows && /^[a-z]:(?:[^\\/]|$)/i.test(value)) return value.slice(0, 2) + "\\"
    const api = windows && (/^[a-z]:/i.test(value) || value.startsWith("\\\\")) ? path.win32 : flavor
    return api.resolve(base, windows ? value.replaceAll("\\", "/") : value)
  }
  const add = (resolved: string, directory = false) => {
    paths.add(resolved)
    const api = /^[a-z]:/i.test(resolved) || resolved.startsWith("\\\\") ? path.win32 : flavor
    const relative = api.relative(project, resolved)
    if (!relative || (!relative.startsWith(".." + api.sep) && relative !== ".." && !api.isAbsolute(relative))) return
    if (/^(?:[a-z]:)?[\\/]dev[\\/]null$/i.test(resolved)) return
    directories.add(directory ? resolved : api.dirname(resolved))
  }
  for (const part of [
    ...commands,
    ...(uncovered || !commands.length ? [{ command: root.text, tokens: words(root.text) }] : []),
  ]) {
    const tokens = part.tokens.map(unquote)
    const name = tokens[0]?.replaceAll("\\", "/").split("/").pop()?.toLowerCase()
    const cd = ["cd", "chdir", "pushd", "set-location", "push-location"].includes(name ?? "")
    if (windows && /^[a-z]:$/i.test(tokens[0] ?? "")) {
      const drive = tokens[0] + "\\"
      add(drive, true)
      cwds.push(drive)
    }
    // Explicit paths in any command, git options, file cmdlets, and redirection destinations.
    const args = tokens.slice(1).flatMap((token, index) => {
      const raw = part.tokens[index + 1]!
      if (shell === "cmd" && /^\/(?:[abdsqfvyipw]|[adt]:[^\\/]+)$/i.test(token)) return []
      const attached =
        token.match(/^[^=]+=(.+)$/)?.[1] ?? token.match(/^-[a-z]+:(.+)$/i)?.[1] ?? token.match(/^-[a-z](\/.*)$/i)?.[1]
      const pathOption =
        /^(?:-C|--git-dir|--work-tree|-Path|-LiteralPath|-Destination|-o|--output|-OutFile|--directory|of|if)$/i
      if (attached) {
        const option = token.slice(0, token.indexOf(attached)).replace(/[=:]$/, "")
        if (pathOption.test(option) || /^[a-z]:|^[\\/]|^\.\.?[\\/]|^~[\\/]/i.test(unquote(attached))) return [attached]
        return []
      }
      if (/^[a-z]:|^[\\/]|^\.\.?[\\/]|^~[\\/]/i.test(token)) return [raw]
      if (
        !/^[-/]/.test(token) &&
        (/[\\/]/.test(token) ||
          [
            "cat",
            "cp",
            "mv",
            "rm",
            "mkdir",
            "touch",
            "type",
            "copy",
            "move",
            "del",
            "dir",
            "get-content",
            "set-content",
            "add-content",
            "copy-item",
            "move-item",
            "remove-item",
            "new-item",
          ].includes(name ?? ""))
      )
        return [raw]
      if (cd || pathOption.test(tokens[index] ?? "")) return /^[-/]/.test(token) ? [] : [raw]
      return []
    })
    args.push(
      ...redirects(part.command, shell)
        .filter((redirect) => !redirect.harmless)
        .map((redirect) => redirect.destination),
    )
    for (const match of part.command.matchAll(/<\s*("[^"]*"|'[^']*'|[^\s;&|]+)/g)) if (match[1]) args.push(match[1])
    for (const arg of args)
      for (const base of [...cwds]) {
        const resolved = resolve(arg, base)
        if (!resolved) continue
        add(resolved, cd)
        if (cd && !cwds.includes(resolved) && cwds.length < 8) cwds.push(resolved)
      }
  }
  // Include paths in executable expressions and standalone redirects as well.
  if (uncovered || !commands.length) {
    for (const match of root.text.matchAll(
      /(?:\d*>>?\|?|<)\s*("[^"]*"|'[^']*'|[^\s;&|]+)|["']((?:[a-z]:|\/|\\\\)[^"']+)["']/gi,
    )) {
      for (const base of cwds) {
        const resolved = resolve(match[1] ?? match[2]!, base)
        if (resolved) add(resolved)
      }
    }
  }
  add(cwd, true)
  const unparsed = uncovered || writes || unknownPath || commands.some((part) => !part.certain) || !commands.length
  const suggestions = new Set<string>()
  const subcommands = commands.map((part) => {
    const rule = !unparsed && !directoryChange(part) ? ShellRules.suggest(part.tokens) : null
    if (rule && suggestions.size < 5) suggestions.add(rule)
    return { command: part.command, rule }
  })
  if (!subcommands.length || uncovered) subcommands.push({ command: root.text, rule: null })
  return {
    paths: [...paths],
    subcommands,
    patterns: [
      ...commands.filter((part) => !directoryChange(part)).map((part) => part.command),
      ...(uncovered || !commands.length ? [root.text] : []),
    ],
    externalDirectories: [...directories],
    always: [...suggestions],
    unparsed,
  }
}

// Resolve the existing ancestor too: a new file below an in-project symlink can live outside the project.
async function canonical(file: string): Promise<string> {
  const resolved = await realpath(file).catch(() => undefined)
  if (resolved) return resolved
  const parent = path.dirname(file)
  if (parent === file) return file
  return path.join(await canonical(parent), path.basename(file))
}

export async function externalDirectories(analysis: ReturnType<typeof analyze>, project: string) {
  const root = await canonical(project)
  const directories = await Promise.all(
    analysis.paths
      .filter((file) => path.isAbsolute(file))
      .map(async (file) => {
        const resolved = await canonical(file)
        const relative = path.relative(root, resolved)
        if (!relative || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative)))
          return []
        if (resolved === "/dev/null") return []
        const directory = (await stat(resolved).catch(() => undefined))?.isDirectory()
        const original = path.relative(project, file)
        const outside = original === ".." || original.startsWith(".." + path.sep) || path.isAbsolute(original)
        return [
          ...(outside ? [directory ? file : path.dirname(file)] : []),
          directory ? resolved : path.dirname(resolved),
        ]
      }),
  )
  return [
    ...new Set([
      ...directories.flat(),
      ...(analysis.paths.some((file) => !path.isAbsolute(file)) ? analysis.externalDirectories : []),
    ]),
  ]
}
