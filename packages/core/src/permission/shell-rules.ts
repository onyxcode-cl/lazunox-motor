export * as ShellRules from "./shell-rules"

import { BashArity } from "./arity"

// Exact contract prefixes supplement program-wide vetoes for launchers and destructive tools.
const banned = new Set([
  "/bin/bash",
  "/bin/bash -c",
  "/bin/bash -lc",
  "/bin/sh",
  "/bin/sh -c",
  "/bin/sh -lc",
  "/bin/zsh",
  "/bin/zsh -c",
  "/bin/zsh -lc",
  "rscript",
  "bash",
  "bash -c",
  "bash -lc",
  "bun",
  "bun -e",
  "bun run",
  "cmd",
  "cmd /c",
  "cmd /k",
  "cmd.exe",
  "cmd.exe /c",
  "cmd.exe /k",
  "dash",
  "dash -c",
  "deno",
  "deno eval",
  "env",
  "fish",
  "fish -c",
  "git",
  "julia",
  "julia -e",
  "ksh",
  "ksh -c",
  "lua",
  "lua -e",
  "node",
  "node -e",
  "nodejs",
  "nodejs -e",
  "npm run",
  "osascript",
  "perl",
  "perl -e",
  "php",
  "php -r",
  "pnpm run",
  "powershell",
  "powershell -command",
  "powershell -encodedcommand",
  "powershell -file",
  "powershell -c",
  "powershell.exe",
  "powershell.exe -command",
  "powershell.exe -encodedcommand",
  "powershell.exe -file",
  "powershell.exe -c",
  "pwsh",
  "pwsh -command",
  "pwsh -encodedcommand",
  "pwsh -file",
  "pwsh -c",
  "pwsh -e",
  "pwsh -ec",
  "pwsh -f",
  "py",
  "py -3",
  "pypy",
  "pypy3",
  "python",
  "python -",
  "python -c",
  "python3",
  "python3 -",
  "python3 -c",
  "pythonw",
  "pyw",
  "rm",
  "ruby",
  "ruby -e",
  "sh",
  "sh -c",
  "sh -lc",
  "sudo",
  "yarn run",
  "zsh",
  "zsh -c",
  "zsh -lc",
  "npx",
  "xargs",
  "eval",
  "remove-item",
  "invoke-expression",
  "iex",
  "start-process",
  "exec",
  "nohup",
  "time",
  "npm",
  "pnpm",
  "yarn",
  "docker",
  "kubectl",
  "ssh",
])

const programs = new Set([
  "env",
  "xargs",
  "sudo",
  "eval",
  "exec",
  "nohup",
  "time",
  "node",
  "nodejs",
  "bunx",
  "deno",
  "ruby",
  "perl",
  "php",
  "osascript",
  "docker",
  "kubectl",
  "ssh",
  "npx",
  "uv",
  "uvx",
  "pipx",
  "tsx",
  "ts-node",
  "builtin",
  "stdbuf",
  "setsid",
  "watch",
  "flock",
  "parallel",
  "set-alias",
  "command",
  "timeout",
  "nice",
  "doas",
  "su",
  "busybox",
  "wsl",
  "find",
  "source",
  ".",
  "bash",
  "sh",
  "zsh",
  "dash",
  "fish",
  "ksh",
  "cmd",
  "powershell",
  "pwsh",
  "py",
  "pyw",
  "rscript",
  "julia",
  "lua",
  "rm",
  "remove-item",
  "ri",
  "del",
  "rd",
  "rmdir",
  "erase",
  "start-process",
  "saps",
  "start",
  "invoke-command",
  "icm",
  "invoke-expression",
  "iex",
  "invoke-webrequest",
  "iwr",
  "cd",
  "chdir",
  "pushd",
  "set-location",
  "push-location",
])

export function valid(pattern: string) {
  const prefix = pattern.replace(/\s+\*$/, "").trim()
  if (!prefix || prefix.length > 500 || /[|&;<>$`(){}\n\r\0]/.test(prefix)) return false
  const words = prefix.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
  const normalized = words.map((word) => word.replace(/["']/g, ""))
  if (normalized[0]?.includes("\\") && !/^(?:[a-z]:[\\/]|\\\\)/i.test(normalized[0])) return false
  normalized[0] =
    normalized[0]
      ?.replaceAll("\\", "/")
      .split("/")
      .pop()
      ?.replace(/^@/, "")
      .replace(/\.(?:exe|cmd|bat|ps1|com)$/i, "")
      .toLowerCase() ?? ""
  if (/[*?\[\],;=]/.test(normalized[0] ?? "")) return false
  if (programs.has(normalized[0]) || /^(?:pythonw?|pypy)\d*(?:\.\d+)*$/.test(normalized[0])) return false
  if (normalized[0] === "npm" && /^(?:x|exec)$/i.test(normalized[1] ?? "")) return false
  if (normalized[0] === "bun" && normalized[1] !== "test" && normalized[1] !== "run") return false
  if (["bun", "npm", "pnpm"].includes(normalized[0]) && normalized[1] === "run") {
    // Persist a literal script name, never a wildcard or a launcher option.
    if (!normalized[2] || /^[-/]/.test(normalized[2]) || /[*?\[\]]/.test(normalized[2])) return false
  }
  // Keep legacy narrow argument globs (ls *.txt); a glob cannot broaden a vetoed launcher.
  const wildcard = normalized.findIndex((word) => /[*?\[\]]/.test(word))
  if (wildcard >= 0 && banned.has(normalized.slice(0, wildcard).join(" ").toLowerCase())) return false
  // A flag at the boundary could take arbitrary code or another executable as its value.
  if (normalized.length > 1 && /^[-/]/.test(normalized.at(-1)!)) return false
  return !!normalized[0] && !banned.has(normalized.join(" ").toLowerCase())
}

export function suggest(tokens: string[]) {
  const rule = BashArity.prefix(tokens).join(" ") + " *"
  return valid(rule) ? rule : null
}

export function selected(suggestions: readonly string[], rules?: readonly string[]) {
  return [...new Set(rules ?? suggestions)].filter((rule) => suggestions.includes(rule) && valid(rule)).slice(0, 5)
}
