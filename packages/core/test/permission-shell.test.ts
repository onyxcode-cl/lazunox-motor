import { expect, test } from "bun:test"
import { Effect } from "effect"
import { ShellAnalysis } from "../src/permission/shell-analysis"
import { ShellRules } from "../src/permission/shell-rules"
import { PermissionReview } from "../src/permission/review"

for (const [shell, command] of [
  ["powershell", String.raw`Get-ChildItem; [System.IO.File]::Delete('C:\x')`],
  ["powershell", String.raw`ls; 'a' > C:\x`],
  ["powershell", String.raw`ls; (New-Object Net.WebClient).DownloadFile('http://a','C:\b')`],
  ["powershell", "ls; $x = 1"],
  ["bash", "ls; > src/index.ts"],
  ["bash", "ls && export PATH=/tmp/evil:/usr/bin"],
  ["bash", "ls; FOO=1"],
  ["bash", "ls; ((x++))"],
  ["bash", "ls; unset PATH"],
  ["bash", "FOO=1 npm test"],
  ["cmd", "cmd,/c,del x"],
  ["cmd", "python,-c,1"],
  ...["bash", "powershell", "cmd"].flatMap((shell) =>
    [">", ">>", ">|", "&>"].map((redirect) => [shell, `echo x ${redirect} package.json`]),
  ),
  ["bash", "echo x > .git/hooks/pre-commit"],
]) {
  test(`${shell}: executable syntax cannot use a learned prefix: ${command}`, async () => {
    const tree = await ShellAnalysis.parse(command!, shell === "powershell")
    try {
      const result = ShellAnalysis.analyze(tree.rootNode, shell!, "/project", "/project")
      expect(result.unparsed).toBe(true)
      expect(result.always).toEqual([])
      expect(result.subcommands.every((part) => part.rule === null)).toBe(true)
    } finally {
      tree.delete()
    }
  })
}

for (const program of [
  "bunx",
  "uvx",
  "pipx",
  "ts-node",
  "builtin",
  "stdbuf",
  "setsid",
  "watch",
  "flock",
  "parallel",
  "Set-Alias",
  "npm x",
  "npm exec pkg",
  "uv run",
  "tsx",
  "deno run",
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
  "python3.12",
  "python3.99",
  "python2",
  "python3 x.py",
  "python script.py",
  "docker run",
  "docker exec",
  "kubectl exec",
  "kubectl delete",
  "ssh host",
  "ri",
  "del",
  "rd",
  "rmdir",
  "erase",
  "saps",
  "start",
  "icm",
  "Invoke-Command",
  "iex",
  "iwr",
  "@del",
]) {
  test(`program veto survives arguments and extensions: ${program}`, () => {
    for (const extension of ["", ".exe", ".cmd", ".bat", ".ps1", ".com"]) {
      const words = program.split(" ")
      words[0] += extension
      expect(ShellRules.valid(words.join(" ") + " *")).toBe(false)
      expect(ShellRules.suggest(words)).toBeNull()
    }
  })
}

for (const shell of ["cmd", "powershell"]) {
  for (const [command, outside] of [
    ["type D:secret.txt", "D:\\"],
    ["gc D:secret.txt", "D:\\"],
    ["D: & del x", "D:\\"],
    ["curl -o/tmp/x", "C:\\tmp"],
    ["dd of=/etc/passwd", "C:\\etc"],
    ["tar --directory=/etc", "C:\\"],
    [String.raw`Invoke-WebRequest -OutFile:C:\x`, "C:\\"],
  ]) {
    test(`${shell}: conservative outside path: ${command}`, async () => {
      const tree = await ShellAnalysis.parse(command!, shell === "powershell")
      try {
        const result = ShellAnalysis.analyze(tree.rootNode, shell, "C:\\project", "C:\\project")
        expect(result.externalDirectories).toContain(outside!)
        expect(await ShellAnalysis.externalDirectories(result, "C:\\project")).toContain(outside!)
      } finally {
        tree.delete()
      }
    })
  }
}

for (const [shell, cd] of [
  ["bash", "cd"],
  ["bash", "pushd"],
  ["powershell", "Set-Location"],
  ["cmd", "cd"],
]) {
  test(`${shell}: ${cd} is not a bash pattern`, async () => {
    const tree = await ShellAnalysis.parse(`${cd} packages/app && git status`, shell === "powershell")
    try {
      const result = ShellAnalysis.analyze(tree.rootNode, shell!, "/project", "/project")
      expect(result.patterns).toEqual(["git status"])
      expect(result.always).toEqual(["git status *"])
      expect(result.unparsed).toBe(false)
    } finally {
      tree.delete()
    }
  })
}

test("repeated and sixth distinct suggestions retain their rules", async () => {
  const tree = await ShellAnalysis.parse(
    "npm test a && npm test b && git status && pnpm test && yarn test && cargo test && ls",
    false,
  )
  try {
    const result = ShellAnalysis.analyze(tree.rootNode, "bash", "/project", "/project")
    expect(result.subcommands.slice(0, 2).map((part) => part.rule)).toEqual(["npm test *", "npm test *"])
    expect(result.subcommands.every((part) => part.rule !== null)).toBe(true)
    expect(result.always).toHaveLength(5)
  } finally {
    tree.delete()
  }
})

test("review strips JSON fences", async () => {
  expect(
    await Effect.runPromise(
      PermissionReview.run(Effect.succeed('```json\n{"decision":"allow","reason":"Pedido autorizado."}\n```')),
    ),
  ).toEqual({ decision: "allow", reason: "Pedido autorizado." })
})

for (const [shell, redirects] of [
  ["bash", ["2>&1", ">&2", "1>&2", ">/dev/null", "2>/dev/null", ">> /dev/null", "&>/dev/null"]],
  ["zsh", ["2>&1", ">&2", "1>&2", ">/dev/null"]],
  ["cmd", ["2>&1", ">&2", "1>&2", ">NUL", "> nul"]],
  ["powershell", ["2>&1", "*> $null", "> $null", ">$null", "> NUL", "> /dev/null"]],
] as const) {
  for (const redirect of redirects) {
    test(`${shell}: harmless redirect preserves learned rules: ${redirect}`, async () => {
      const tree = await ShellAnalysis.parse(`npm test ${redirect} | tail -20`, shell === "powershell")
      try {
        const result = ShellAnalysis.analyze(tree.rootNode, shell, "/project", "/project")
        expect(result.unparsed).toBe(false)
        expect(result.externalDirectories).toEqual([])
        expect(result.always).toEqual(["npm test *", "tail *"])
        expect(result.subcommands.map((part) => part.rule)).toEqual(["npm test *", "tail *"])
      } finally {
        tree.delete()
      }
    })
  }
}

for (const shell of ["bash", "cmd", "powershell"]) {
  for (const command of [
    "git log --format=%H",
    "git log --pretty=format:'%h %s'",
    String.raw`printf '%s\n'`,
    "curl -w '%{http_code}'",
    "kill $pid",
    'echo "$var:"',
    "echo $FOO",
    String.raw`sed -n 's/a$/b/p' src/x.ts`,
    "curl -s -o /dev/null -w '%{http_code}' http://localhost:3000",
  ]) {
    test(`${shell}: formatting and non-path variables do not imply outside access: ${command}`, async () => {
      const tree = await ShellAnalysis.parse(command, shell === "powershell")
      try {
        const cwd = shell === "bash" ? "/project" : "C:\\project"
        const result = ShellAnalysis.analyze(tree.rootNode, shell, cwd, cwd)
        expect(result.externalDirectories).toEqual([])
        expect(await ShellAnalysis.externalDirectories(result, cwd)).toEqual([])
        if (shell === "bash" && command === "git log --format=%H") {
          expect(result.unparsed).toBe(false)
          expect(result.always).toEqual(["git log *"])
        }
      } finally {
        tree.delete()
      }
    })
  }
}

for (const shell of ["bash", "cmd", "powershell"]) {
  for (const command of [
    "echo hi > $V29_UNKNOWN_VARIABLE",
    "cd $V29_UNKNOWN_VARIABLE",
    "rm $V29_UNKNOWN_VARIABLE",
    "cp $V29_UNKNOWN_VARIABLE ./x",
    "mv ./x $V29_UNKNOWN_VARIABLE",
    "Remove-Item $V29_UNKNOWN_VARIABLE",
    "Get-Item -Path $V29_UNKNOWN_VARIABLE",
    "curl -o $V29_UNKNOWN_VARIABLE",
    "dd of=$V29_UNKNOWN_VARIABLE",
    "cat $V29_UNKNOWN_VARIABLE/x",
    ...(shell === "cmd" ? [String.raw`type %V29_UNKNOWN_VARIABLE%\x`] : []),
  ]) {
    test(`${shell}: unresolved path disables rules without inventing a root: ${command}`, async () => {
      const tree = await ShellAnalysis.parse(command, shell === "powershell")
      try {
        const cwd = shell === "bash" ? "/project" : "C:\\project"
        const result = ShellAnalysis.analyze(tree.rootNode, shell, cwd, cwd)
        expect(result.unparsed).toBe(true)
        expect(result.always).toEqual([])
        expect(result.externalDirectories).toEqual([])
        expect(await ShellAnalysis.externalDirectories(result, cwd)).toEqual([])
      } finally {
        tree.delete()
      }
    })
  }
}

test("server, curl and owned process cleanup only report /tmp", async () => {
  const tree = await ShellAnalysis.parse(
    "python3 -m http.server 3000 >/tmp/caf-server.log 2>&1 & pid=$!; curl -s -o /dev/null -w '%{http_code}' http://localhost:3000; kill $pid",
    false,
  )
  try {
    const result = ShellAnalysis.analyze(tree.rootNode, "bash", "/project", "/project")
    expect(result.externalDirectories).toEqual(["/tmp"])
    expect(result.unparsed).toBe(true)
    expect(result.always).toEqual([])
  } finally {
    tree.delete()
  }
})

for (const prefix of [
  "bun test",
  "npm test",
  "pnpm test",
  "yarn test",
  "bun run build",
  "npm run build",
  "pnpm run build",
]) {
  test(`named test and script prefixes can be suggested and saved: ${prefix}`, () => {
    expect(ShellRules.valid(`${prefix} *`)).toBe(true)
    expect(ShellRules.suggest([...prefix.split(" "), "--verbose"])).toBe(`${prefix} *`)
    expect(ShellRules.selected([`${prefix} *`])).toEqual([`${prefix} *`])
  })
}

for (const prefix of [
  "bun",
  "bun run",
  "npm run",
  "pnpm run",
  "bun file.ts",
  "bun ./test.ts",
  "bun x",
  "bun run *",
  "npm run b*",
  "pnpm run --help",
]) {
  test(`broad launchers and script wildcards remain forbidden: ${prefix}`, () => {
    expect(ShellRules.valid(`${prefix} *`)).toBe(false)
    expect(ShellRules.suggest(prefix.split(" "))).toBeNull()
  })
}

for (const [shell, command] of [
  ["bash", "npm test 2>&1 > package.json"],
  ["bash", "npm test > /dev/null > package.json"],
  ["bash", "npm test >$null"],
  ["bash", 'npm test >"/dev/null".log'],
  ["bash", "npm test >'/dev/null'.log"],
  ["powershell", "npm test > $null > package.json"],
  ["powershell", "npm test > '$null'"],
  ["cmd", "npm test >NUL >package.json"],
]) {
  test(`${shell}: harmless redirects never hide file writes: ${command}`, async () => {
    const tree = await ShellAnalysis.parse(command!, shell === "powershell")
    try {
      const result = ShellAnalysis.analyze(tree.rootNode, shell!, "/project", "/project")
      expect(result.unparsed).toBe(true)
      expect(result.always).toEqual([])
    } finally {
      tree.delete()
    }
  })
}
