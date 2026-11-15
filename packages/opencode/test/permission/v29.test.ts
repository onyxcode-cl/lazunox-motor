import path from "node:path"
import { symlink } from "node:fs/promises"
import { tmpdir } from "../fixture/fixture"
import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { ShellAnalysis } from "@opencode-ai/core/permission/shell-analysis"
import { ShellRules } from "@opencode-ai/core/permission/shell-rules"
import { PermissionReview } from "@opencode-ai/core/permission/review"
import { testEffect } from "../lib/effect"

for (const shell of ["bash", "zsh", "powershell", "cmd"]) {
  test(`${shell}: parts and at most five suggestions`, async () => {
    const command = "npm test && git status && npm run dev && pnpm test && yarn test && cargo test && rm x"
    const tree = await ShellAnalysis.parse(command, shell === "powershell")
    try {
      const result = ShellAnalysis.analyze(tree.rootNode, shell, "/project", "/project")
      expect(result.subcommands).toHaveLength(7)
      expect(result.always).toEqual(["npm test *", "git status *", "npm run dev *", "pnpm test *", "yarn test *"])
      expect(result.subcommands.at(-1)?.rule).toBeNull()
    } finally {
      tree.delete()
    }
  })
}

for (const shell of ["powershell", "cmd"]) {
  for (const target of [
    String.raw`C:\outside\file.txt`,
    String.raw`..\..\x\file.txt`,
    String.raw`\\servidor\x\file.txt`,
  ]) {
    test(`${shell}: external path ${target}`, async () => {
      const tree = await ShellAnalysis.parse(`echo hi > "${target}"`, shell === "powershell")
      try {
        const result = ShellAnalysis.analyze(tree.rootNode, shell, String.raw`C:\project\child`, String.raw`C:\project`)
        expect(result.externalDirectories).toEqual([
          target.startsWith("..") ? "C:\\x" : target.startsWith("\\\\") ? "\\\\servidor\\x\\" : "C:\\outside",
        ])
        expect(result.subcommands).toHaveLength(1)
      } finally {
        tree.delete()
      }
    })
  }
  test(`${shell}: cd, git -C, quoting, drive case`, async () => {
    const tree = await ShellAnalysis.parse(
      String.raw`cd ..\..\outside && git -C "D:\other project" status && type .\file.txt`,
      shell === "powershell",
    )
    try {
      const result = ShellAnalysis.analyze(tree.rootNode, shell, "C:\\Project\\child", "c:\\project")
      expect(result.externalDirectories).toContain("C:\\outside")
      expect(result.externalDirectories.some((directory) => directory.startsWith("D:"))).toBe(true)
      expect(result.subcommands).toHaveLength(3)
    } finally {
      tree.delete()
    }
  })
}

for (const prefix of [
  "python",
  "python3",
  "python -c",
  "python3 -e",
  "node",
  "node -e",
  "bun",
  "bun run",
  "deno eval",
  "ruby",
  "perl",
  "bash",
  "bash -lc",
  "sh",
  "zsh",
  "pwsh",
  "powershell -EncodedCommand",
  "cmd /c",
  "git",
  "npm run",
  "pnpm run",
  "yarn run",
  "npx",
  "rm",
  "sudo",
  "env",
  "xargs",
  "eval",
  "Remove-Item",
  "Invoke-Expression",
  "iex",
  "Start-Process",
  "Rscript",
  "julia -e",
  "lua",
  "php -r",
  "py -3",
  "pypy3",
  "pythonw",
  "pyw",
  "/bin/bash",
  '"C:\\Windows\\System32\\cmd.exe" /c',
]) {
  test(`banned prefix: ${prefix}`, () => expect(ShellRules.valid(prefix + " *")).toBe(false))
}
for (const prefix of ["npm test", "npm run dev", "git status", "Remove-ItemSafe", "environment"]) {
  test(`exact veto keeps narrow prefix: ${prefix}`, () => expect(ShellRules.valid(prefix + " *")).toBe(true))
}

const it = testEffect(Layer.empty)
it.effect("review deadline fails closed at 20 seconds", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const fiber = yield* PermissionReview.run(
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
    ).pipe(Effect.forkScoped)
    yield* Deferred.await(started)
    yield* TestClock.adjust("20 seconds")
    expect((yield* Fiber.join(fiber)).decision).toBe("unavailable")
  }),
)
it.effect("review accepts only strict decisions and handles provider failure", () =>
  Effect.gen(function* () {
    for (const decision of ["allow", "block"] as const) {
      expect(yield* PermissionReview.run(Effect.succeed(JSON.stringify({ decision, reason: "Una frase." })))).toEqual({
        decision,
        reason: "Una frase.",
      })
    }
    for (const response of [
      "allow",
      '{"decision":"allow"}',
      '{"decision":"allow","reason":" "}',
      '{"decision":"maybe","reason":"ok"}',
    ]) {
      expect((yield* PermissionReview.run(Effect.succeed(response))).decision).toBe("unavailable")
    }
    expect((yield* PermissionReview.run(Effect.fail(new Error("provider failed")))).decision).toBe("unavailable")
  }),
)

test("review payload caps user text and excludes all additional metadata", () => {
  const data = {
    userMessages: ["old".repeat(4000), "último pedido"],
    command: "npm test",
    shell: "bash",
    os: "darwin",
    cwd: "/project",
    project: "/project",
    externalDirectories: [],
    toolOutput: "TOOL_SECRET",
    assistant: "AI_SECRET",
  }
  const encoded = PermissionReview.payload(data)
  expect(JSON.parse(encoded).userMessages).toHaveLength(8000)
  expect(encoded).toContain("último pedido")
  expect(encoded).not.toContain("TOOL_SECRET")
  expect(encoded).not.toContain("AI_SECRET")
})

for (const prefix of ["b''ash", String.raw`ba\sh`, "p'y'thon3", "n'px'"]) {
  test(`quoted or escaped launcher stays banned: ${prefix}`, () => expect(ShellRules.valid(prefix + " *")).toBe(false))
}

for (const shell of ["bash", "powershell", "cmd"]) {
  test(`${shell}: redirection through an internal symlink reports the external target`, async () => {
    await using project = await tmpdir()
    await using outside = await tmpdir()
    await symlink(outside.path, path.join(project.path, "link"), process.platform === "win32" ? "junction" : "dir")
    const tree = await ShellAnalysis.parse("echo hi > ./link/new.txt", shell === "powershell")
    try {
      const scan = ShellAnalysis.analyze(tree.rootNode, shell, project.path, project.path)
      expect(await ShellAnalysis.externalDirectories(scan, project.path)).toEqual([outside.path])
    } finally {
      tree.delete()
    }
  })
}

test("cmd switches are not exterior paths", async () => {
  const tree = await ShellAnalysis.parse(String.raw`cd /d C:\project && dir /b /s .`, false)
  try {
    expect(
      ShellAnalysis.analyze(tree.rootNode, "cmd", String.raw`C:\project`, String.raw`C:\project`).externalDirectories,
    ).toEqual([])
  } finally {
    tree.delete()
  }
})

test("PowerShell redirections resolve PWD before checking the project boundary", async () => {
  const tree = await ShellAnalysis.parse('echo hi > "$PWD/../../outside/file"', true)
  try {
    expect(
      ShellAnalysis.analyze(tree.rootNode, "powershell", String.raw`C:\project\child`, String.raw`C:\project`)
        .externalDirectories,
    ).toEqual([String.raw`C:\outside`])
  } finally {
    tree.delete()
  }
})
