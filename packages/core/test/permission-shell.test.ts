import { expect, test } from "bun:test"
import { Effect } from "effect"
import os from "node:os"
import path from "node:path"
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
    "echo $x",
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

for (const command of [
  "Copy-Item",
  "Move-Item",
  "New-Item",
  "Set-Content",
  "Out-File",
  "Remove-Item",
  "Rename-Item",
  "Invoke-WebRequest",
]) {
  for (const option of ["", "-Destination ", "-Path ", "-LiteralPath ", "-OutFile ", "-Destination:"]) {
    test(`powershell: unknown write path in ${command} ${option}`, async () => {
      const tree = await ShellAnalysis.parse(`${command} ${option}$V29_UNKNOWN_DESTINATION`, true)
      try {
        const result = ShellAnalysis.analyze(tree.rootNode, "powershell", "C:\\project", "C:\\project")
        expect(result.unparsed).toBe(true)
        expect(result.always).toEqual([])
        expect(result.externalDirectories).toEqual([])
        expect(await ShellAnalysis.externalDirectories(result, "C:\\project")).toEqual([])
      } finally {
        tree.delete()
      }
    })
  }
}

for (const command of ["cp", "mv", "rm", "tee", "install", "ln", "rsync", "echo x >", "echo x >>"]) {
  test(`bash: unknown write path in ${command}`, async () => {
    const tree = await ShellAnalysis.parse(`${command} "$V29_UNKNOWN_DESTINATION"`, false)
    try {
      const result = ShellAnalysis.analyze(tree.rootNode, "bash", "/project", "/project")
      expect(result.unparsed).toBe(true)
      expect(result.always).toEqual([])
      expect(result.externalDirectories).toEqual([])
      expect(await ShellAnalysis.externalDirectories(result, "/project")).toEqual([])
    } finally {
      tree.delete()
    }
  })
}

for (const [shell, command] of [
  ["powershell", "$d = [Environment]::GetFolderPath('Desktop'); Copy-Item index.html -Destination $d"],
  ["powershell", "Copy-Item -LiteralPath index.html -Destination ([Environment]::GetFolderPath('Desktop'))"],
  [
    "powershell",
    "Copy-Item -LiteralPath index.html -Destination ([Environment]::GetFolderPath('Desktop')) -PassThru | Select-Object FullName, Length",
  ],
  [
    "powershell",
    "$d = [Environment]::GetFolderPath('Desktop'); Copy-Item -LiteralPath index.html -Destination (Join-Path $d 'index-copia.html')",
  ],
  ["bash", 'cp index.html "$(echo ~)/Desktop/"'],
  ["powershell", '$d = "$HOME/Desktop"; Copy-Item index.html -Destination $d'],
  ["powershell", '$d = "$env:USERPROFILE/Desktop"; Copy-Item index.html -Destination $d'],
  ["powershell", '$d = "~/Desktop"; Copy-Item index.html -Destination $d'],
  ["powershell", "$d = [System.Environment]::GetFolderPath('DesktopDirectory'); Out-File -FilePath $d"],
  ["bash", 'd=~/Desktop; cp index.html "$d"'],
  ["bash", 'd="$HOME/Desktop"; cp index.html "${d}"'],
  ["bash", 'd=~/Desktop; next="$d"; cp index.html "$next"'],
  ["bash", 'd=~/Desktop; echo x > "$d/index.html"'],
] as const) {
  test(`${shell}: assigned desktop is visible to permission review: ${command}`, async () => {
    const tree = await ShellAnalysis.parse(command, shell === "powershell")
    try {
      const cwd = "/project"
      const result = ShellAnalysis.analyze(tree.rootNode, shell, cwd, cwd)
      const desktop = path.join(
        shell === "powershell" ? (process.env.USERPROFILE ?? os.homedir()) : os.homedir(),
        "Desktop",
      )
      expect(result.unparsed).toBe(true)
      expect(result.always).toEqual([])
      expect(result.externalDirectories).toContain(desktop)
      expect(await ShellAnalysis.externalDirectories(result, cwd)).toContain(desktop)
    } finally {
      tree.delete()
    }
  })
}

for (const [shell, command, outside] of [
  ["bash", 'd=/outside/file.html; cp index.html "$d"', "/outside"],
  ["powershell", "$d = 'D:\\outside\\file.html'; Copy-Item index.html -Destination $d", "D:\\outside"],
  ["powershell", "$d = 'D:\\outside\\file.html'; Rename-Item -Path $D new.html", "D:\\outside"],
] as const) {
  test(`${shell}: assigned literal path: ${command}`, async () => {
    const tree = await ShellAnalysis.parse(command, shell === "powershell")
    try {
      const cwd = shell === "bash" ? "/project" : "C:\\project"
      const result = ShellAnalysis.analyze(tree.rootNode, shell, cwd, cwd)
      expect(result.externalDirectories).toContain(outside)
      expect(await ShellAnalysis.externalDirectories(result, cwd)).toContain(outside)
    } finally {
      tree.delete()
    }
  })
}

for (const [shell, command] of [
  ["bash", 'cp index.html "$d"; d=/outside/file.html'],
  ["bash", 'd=/outside/file.html; d=$(pwd); cp index.html "$d"'],
  ["bash", 'd=/outside/file.html; d+=$unknown; cp index.html "$d"'],
  ["bash", "d='~/Desktop'; cp index.html \"$d\""],
  ["bash", 'if false; then d=/outside/file.html; fi; cp index.html "$d"'],
  ["bash", 'd=/outside/file.html cp index.html "$d"'],
  ["powershell", "Copy-Item index.html -Destination $d; $d = [Environment]::GetFolderPath('Desktop')"],
  ["powershell", "$d = 'D:\\outside\\file.html'; $d = Get-Location; Copy-Item index.html -Destination $d"],
  ["powershell", "if ($false) { $d = 'D:\\outside\\file.html' }; Copy-Item index.html -Destination $d"],
] as const) {
  test(`${shell}: uncertain or later assignment never resolves an earlier path: ${command}`, async () => {
    const tree = await ShellAnalysis.parse(command, shell === "powershell")
    try {
      const result = ShellAnalysis.analyze(tree.rootNode, shell, "/project", "/project")
      expect(result.unparsed).toBe(true)
      expect(result.paths).not.toContain("/outside/file.html")
      expect(result.paths).not.toContain(path.join(os.homedir(), "Desktop"))
      expect(result.externalDirectories).not.toContain("/")
    } finally {
      tree.delete()
    }
  })
}

for (const command of [
  'Copy-Item -LiteralPath index.html -Destination ("$HOME/Desktop")',
  'Copy-Item index.html -Destination ("$env:USERPROFILE/Desktop")',
  "Copy-Item index.html -Destination (~/Desktop)",
  "Copy-Item index.html -Destination (Join-Path ($HOME) 'Desktop/index.html')",
  "Copy-Item index.html -Destination ((Join-Path ([Environment]::GetFolderPath('Desktop')) 'index.html'))",
  "$d = ([Environment]::GetFolderPath('Desktop')); Copy-Item index.html -Destination $d",
  '$d = ("$HOME/Desktop"); Copy-Item index.html -Destination $d',
  '$d = ("$env:USERPROFILE/Desktop"); Copy-Item index.html -Destination $d',
  "$d = (~/Desktop); Copy-Item index.html -Destination $d",
  "$d = (Join-Path $HOME 'Desktop'); Copy-Item index.html -Destination $d",
  "$base = ($HOME); $d = (Join-Path $base 'Desktop'); Copy-Item index.html -Destination $d",
  "Copy-Item index.html -Destination:([Environment]::GetFolderPath('Desktop'))",
  "Move-Item index.html -Destination ([Environment]::GetFolderPath('Desktop'))",
  "New-Item -Path (Join-Path $HOME 'Desktop/index.html')",
  "Set-Content -LiteralPath (Join-Path $HOME 'Desktop/index.html') -Value hello",
  "Add-Content -Path (Join-Path $HOME 'Desktop/index.html') -Value hello",
  "Out-File (Join-Path $HOME 'Desktop/index.html')",
  "Out-File -FilePath (Join-Path $HOME 'Desktop/index.html')",
  "Remove-Item (Join-Path $HOME 'Desktop/index.html')",
  "Rename-Item -LiteralPath (Join-Path $HOME 'Desktop/index.html') renamed.html",
  "Invoke-WebRequest https://example.com -OutFile (Join-Path $HOME 'Desktop/index.html')",
  "echo hello > (Join-Path $HOME 'Desktop/index.html')",
  "echo hello >> ([Environment]::GetFolderPath('Desktop'))",
]) {
  test(`powershell: parenthesized desktop reaches permission review: ${command}`, async () => {
    const tree = await ShellAnalysis.parse(command, true)
    try {
      const result = ShellAnalysis.analyze(tree.rootNode, "powershell", "/project", "/project")
      const desktop = path.join(process.env.USERPROFILE ?? os.homedir(), "Desktop")
      expect(result.unparsed).toBe(true)
      expect(result.always).toEqual([])
      expect(result.externalDirectories).toContain(desktop)
      expect(await ShellAnalysis.externalDirectories(result, "/project")).toContain(desktop)
    } finally {
      tree.delete()
    }
  })
}

for (const [command, target, outside] of [
  ["Copy-Item index.html -Destination ('D:\\outside\\index.html')", "D:\\outside\\index.html", "D:\\outside"],
  ["$d = ('D:\\outside\\index.html'); Copy-Item index.html -Destination $d", "D:\\outside\\index.html", "D:\\outside"],
  [
    "Copy-Item index.html -Destination (Join-Path ('D:\\outside') 'index.html')",
    "D:\\outside\\index.html",
    "D:\\outside",
  ],
  ["Copy-Item index.html -Destination ('./index.html')", "C:\\project\\index.html", undefined],
] as const) {
  test(`powershell: parenthesized literal uses the actual location: ${command}`, async () => {
    const tree = await ShellAnalysis.parse(command, true)
    try {
      const result = ShellAnalysis.analyze(tree.rootNode, "powershell", "C:\\project", "C:\\project")
      expect(result.paths).toContain(target)
      expect(result.externalDirectories).toEqual(outside ? [outside] : [])
      expect(await ShellAnalysis.externalDirectories(result, "C:\\project")).toEqual(outside ? [outside] : [])
      expect(result.unparsed).toBe(true)
      expect(result.always).toEqual([])
    } finally {
      tree.delete()
    }
  })
}

for (const [shell, command] of [
  ["powershell", "Copy-Item index.html -Destination (Get-Location)"],
  ["powershell", "Copy-Item index.html -Destination (Join-Path $V29_UNKNOWN_BASE 'index.html')"],
  ["powershell", "Copy-Item index.html -Destination (Join-Path $HOME $V29_UNKNOWN_CHILD)"],
  ["powershell", "Copy-Item index.html -Destination ($HOME; Get-Location)"],
  ["powershell", "Copy-Item index.html -Destination ([Environment]::GetFolderPath($folder))"],
  ["powershell", "$d = (Get-Location); Copy-Item index.html -Destination $d"],
  ["powershell", "$d = (Join-Path $V29_UNKNOWN_BASE 'index.html'); Copy-Item index.html -Destination $d"],
  ["powershell", "echo hello > (Get-Location)"],
  ["bash", 'cp index.html "$(echo $V29_UNKNOWN_BASE)/Desktop/"'],
  ["bash", 'cp index.html "$(pwd)/Desktop/"'],
] as const) {
  test(`${shell}: unresolved expression stays unknown: ${command}`, async () => {
    const tree = await ShellAnalysis.parse(command, shell === "powershell")
    try {
      const result = ShellAnalysis.analyze(tree.rootNode, shell, "/project", "/project")
      expect(result.unparsed).toBe(true)
      expect(result.always).toEqual([])
      expect(result.externalDirectories).toEqual([])
      expect(await ShellAnalysis.externalDirectories(result, "/project")).toEqual([])
      expect(result.paths.filter((file) => file !== "/project")).toEqual(
        command.startsWith("echo ") ? [] : ["/project/index.html"],
      )
    } finally {
      tree.delete()
    }
  })
}
