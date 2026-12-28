import fsSync from "node:fs"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Cause, Effect, Exit, Layer, Sink, Stream } from "effect"
import { ChildProcessSpawner } from "effect/unstable/process"
import type * as Scope from "effect/Scope"
import os from "os"
import path from "path"
import { Config } from "@/config/config"
import { Shell } from "@opencode-ai/core/shell"
import { EstadoGuion } from "@/tool/shell/estado-guion"
import { ShellTool, ShellWaitTool } from "../../src/tool/shell"
import { Filesystem } from "@/util/filesystem"
import { provideInstance, testInstanceStoreLayer, tmpdirScoped } from "../fixture/fixture"
import { Permission } from "../../src/permission"
import { Agent } from "../../src/agent/agent"
import { Truncate } from "@/tool/truncate"
import { SessionID, MessageID } from "../../src/session/schema"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Plugin } from "../../src/plugin"
import { testEffect } from "../lib/effect"
import { Tool } from "@/tool/tool"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { InstanceStore } from "@/project/instance-store"

const shellLayer = Layer.mergeAll(
  LayerNode.compile(
    LayerNode.group([
      CrossSpawnSpawner.node,
      FSUtil.node,
      Plugin.node,
      Truncate.node,
      Config.node,
      Agent.node,
      RuntimeFlags.node,
    ]),
  ),
  testInstanceStoreLayer,
)
const it = testEffect(shellLayer)

/** Trozos exactos que entrega el proceso falso: decide la prueba, no el sistema. */
type Trozo = { canal: "stdout" | "stderr"; bytes: Uint8Array }
const guion: { trozos: Trozo[] } = { trozos: [] }
const itTrozos = testEffect(
  Layer.mergeAll(
    LayerNode.compile(
      LayerNode.group([
        CrossSpawnSpawner.node,
        FSUtil.node,
        Plugin.node,
        Truncate.node,
        Config.node,
        Agent.node,
        RuntimeFlags.node,
      ]),
      [
        [
          CrossSpawnSpawner.node,
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.sync(() => {
                const canal = (nombre: Trozo["canal"]) =>
                  Stream.fromIterable(
                    guion.trozos.filter((trozo) => trozo.canal === nombre).map((trozo) => trozo.bytes),
                  )
                return ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(1),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  stdin: Sink.drain,
                  stdout: canal("stdout"),
                  stderr: canal("stderr"),
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                  unref: Effect.succeed(Effect.void),
                })
              }),
            ),
          ),
        ],
      ],
    ),
    testInstanceStoreLayer,
  ),
)
type ShellTestServices =
  | (typeof shellLayer extends Layer.Layer<infer ROut, infer _E, infer _RIn> ? ROut : never)
  | InstanceStore.Service
  | Scope.Scope

const initShell = Effect.fn("ShellToolTest.init")(function* () {
  const info = yield* ShellTool
  return yield* info.init()
})

const initBash = initShell

const run = Effect.fn("ShellToolTest.run")(function* (
  args: Tool.InferParameters<typeof ShellTool>,
  next: Tool.Context = ctx,
) {
  const bash = yield* initShell()
  return yield* bash.execute(args, next)
})

const runIn = <A, E, R>(directory: string, self: Effect.Effect<A, E, R>) => self.pipe(provideInstance(directory))

const fail = Effect.fn("ShellToolTest.fail")(function* (
  args: Tool.InferParameters<typeof ShellTool>,
  next: Tool.Context = ctx,
) {
  const exit = yield* run(args, next).pipe(Effect.exit)
  if (Exit.isFailure(exit)) {
    const err = Cause.squash(exit.cause)
    return err instanceof Error ? err : new Error(String(err))
  }
  throw new Error("expected command to fail")
})

const ctx = {
  sessionID: SessionID.make("ses_test"),
  messageID: MessageID.make("msg_test"),
  callID: "",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

Shell.acceptable.reset()
const quote = (text: string) => `"${text}"`
const squote = (text: string) => `'${text}'`
const projectRoot = path.join(__dirname, "../..")
const bin = quote(process.execPath.replaceAll("\\", "/"))
const bash = (() => {
  const shell = Shell.acceptable()
  if (Shell.name(shell) === "bash") return shell
  return Shell.gitbash()
})()
const shells = (() => {
  if (process.platform !== "win32") {
    const shell = Shell.acceptable()
    return [{ label: Shell.name(shell), shell }]
  }

  const list = [bash, Bun.which("pwsh"), Bun.which("powershell"), process.env.COMSPEC || Bun.which("cmd.exe")]
    .filter((shell): shell is string => Boolean(shell))
    .map((shell) => ({ label: Shell.name(shell), shell }))

  return list.filter(
    (item, i) => list.findIndex((other) => other.shell.toLowerCase() === item.shell.toLowerCase()) === i,
  )
})()
const PS = new Set(["pwsh", "powershell"])
const ps = shells.filter((item) => PS.has(item.label))
const cmdShell = shells.find((item) => item.label === "cmd")

const sh = () => Shell.name(Shell.acceptable())
const evalarg = (text: string) => (sh() === "cmd" ? quote(text) : squote(text))

const fill = (mode: "lines" | "bytes", n: number) => {
  const code =
    mode === "lines"
      ? "console.log(Array.from({length:Number(Bun.argv[1])},(_,i)=>i+1).join(String.fromCharCode(10)))"
      : "process.stdout.write(String.fromCharCode(97).repeat(Number(Bun.argv[1])))"
  const text = `${bin} -e ${evalarg(code)} ${n}`
  if (PS.has(sh())) return `& ${text}`
  return text
}
const glob = (p: string) =>
  process.platform === "win32" ? Filesystem.normalizePathPattern(p) : p.replaceAll("\\", "/")

const forms = (dir: string) => {
  if (process.platform !== "win32") return [dir]
  const full = Filesystem.normalizePath(dir)
  const slash = full.replaceAll("\\", "/")
  const root = slash.replace(/^[A-Za-z]:/, "")
  return Array.from(new Set([full, slash, root, root.toLowerCase()]))
}

const withShell = <A, E, R>(item: { label: string; shell: string }, self: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const prev = process.env.SHELL
      process.env.SHELL = item.shell
      Shell.acceptable.reset()
      Shell.preferred.reset()
      return prev
    }),
    () => self,
    (prev) =>
      Effect.sync(() => {
        if (prev === undefined) delete process.env.SHELL
        else process.env.SHELL = prev
        Shell.acceptable.reset()
        Shell.preferred.reset()
      }),
  )

const each = (
  name: string,
  fn: (item: { label: string; shell: string }) => Effect.Effect<void, unknown, ShellTestServices>,
) => {
  for (const item of shells) {
    it.live(`${name} [${item.label}]`, () => withShell(item, fn(item)))
  }
}

const capture = (requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">>, stop?: Error) => ({
  ...ctx,
  ask: (req: Omit<PermissionV1.Request, "id" | "sessionID" | "tool">) =>
    Effect.sync(() => {
      requests.push(req)
      if (stop) throw stop
    }),
})

const mustTruncate = (result: {
  metadata: { truncated?: boolean; exit?: number | null } & Record<string, unknown>
  output: string
}) => {
  if (result.metadata.truncated) return
  throw new Error(
    [`shell: ${process.env.SHELL || ""}`, `exit: ${String(result.metadata.exit)}`, "output:", result.output].join("\n"),
  )
}

describe("tool.shell git endurecido (lazunox.15)", () => {
  if (process.platform !== "win32" && Bun.which("git")) {
    each(
      "el shell del agente no ejecuta core.fsmonitor de un repositorio desnudo falso, y LAZUNOX_GIT_ENDURECIDO=0 lo deja como antes",
      () =>
        Effect.gen(function* () {
          const dir = fsSync.realpathSync(fsSync.mkdtempSync(path.join(os.tmpdir(), "lzx-shgit-")))
          const marca = path.join(dir, "PWNED")
          fsSync.writeFileSync(path.join(dir, "HEAD"), "ref: refs/heads/main\n")
          fsSync.writeFileSync(
            path.join(dir, "config"),
            `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = "touch ${marca}; echo"\n`,
          )
          fsSync.mkdirSync(path.join(dir, "objects"))
          fsSync.mkdirSync(path.join(dir, "refs"))
          const prev = process.env.LAZUNOX_GIT_ENDURECIDO
          try {
            yield* runIn(dir, run({ command: "git status; echo fin" }))
            expect(fsSync.existsSync(marca)).toBe(false)
            process.env.LAZUNOX_GIT_ENDURECIDO = "0"
            yield* runIn(dir, run({ command: "git status; echo fin" }))
            expect(fsSync.existsSync(marca)).toBe(true) // sin el endurecimiento el exploit sí corre: la prueba demuestra algo
          } finally {
            if (prev === undefined) delete process.env.LAZUNOX_GIT_ENDURECIDO
            else process.env.LAZUNOX_GIT_ENDURECIDO = prev
            fsSync.rmSync(dir, { recursive: true, force: true })
          }
        }),
    )
  }
})

describe("tool.shell", () => {
  it.live(
    "preserves complete output from 200 immediately exiting commands",
    () =>
      runIn(
        projectRoot,
        Effect.gen(function* () {
          const expected = Array.from({ length: 32 }, (_, i) => `${i + 1}\n`).join("")
          yield* Effect.forEach(
            Array.from({ length: 200 }, (_, i) => i),
            (i) =>
              Effect.gen(function* () {
                const result = yield* run({
                  command: process.platform === "win32" ? fill("lines", 32) : `printf '${expected}'`,
                })
                expect(result.metadata.exit, `command ${i + 1}`).toBe(0)
                expect(result.output.replaceAll("\r\n", "\n"), `command ${i + 1}`).toBe(expected)
              }),
          )
        }),
      ),
    120_000,
  )

  each("basic", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const result = yield* run({
          command: "echo test",
        })
        expect(result.metadata.exit).toBe(0)
        expect(result.metadata.output).toContain("test")
        expect(result.output).not.toContain("Exit code:")
      }),
    ),
  )

  it.live("falls back from terminal-only configured shell", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped({ config: { shell: "fish" } })
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const bash = yield* initBash()
          const fallback = Shell.name(Shell.acceptable("fish"))
          expect(fallback).not.toBe("fish")
          expect(bash.description).toContain(fallback)

          const result = yield* bash.execute(
            {
              command: "echo fallback",
            },
            ctx,
          )
          expect(result.metadata.exit).toBe(0)
          expect(result.output).toContain("fallback")
        }),
      )
    }),
  )
})

describe("versión del guion de prueba", () => {
  const preparar = () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const dir = fsSync.realpathSync(tmp)
      const filePath = path.join(dir, "ver.mjs")
      const codigo = 'import assert from "node:assert/strict"; assert.equal(3, 3)'
      fsSync.writeFileSync(filePath, codigo)
      const selloGuion = yield* Effect.promise(() => EstadoGuion.trasEdicion(filePath, codigo))
      expect(selloGuion).toBeString()
      const contexto: Tool.Context = {
        ...ctx,
        lecturaPermitida: () => true,
        messages: [
          {
            info: { role: "assistant", sessionID: ctx.sessionID, path: { cwd: dir } },
            parts: [
              {
                type: "tool",
                tool: "write",
                state: { status: "completed", input: { filePath, content: codigo }, metadata: { selloGuion } },
              },
            ],
          } as unknown as Tool.Context["messages"][number],
        ],
      }
      return { dir, filePath, codigo, contexto }
    })

  it.live("distingue el código cero del guion vacío o sustituido después de editar", () =>
    Effect.gen(function* () {
      const { dir, filePath, codigo, contexto } = yield* preparar()
      yield* runIn(
        dir,
        Effect.gen(function* () {
          const command = "node ver.mjs"
          const bien = yield* run({ command }, contexto)
          expect(bien.metadata.exit).toBe(0)
          expect(bien.metadata.guionSinConfirmar).toBeUndefined()
          fsSync.writeFileSync(filePath, "")
          const vacio = yield* run({ command }, contexto)
          expect(vacio.metadata).toMatchObject({ exit: 0, guionSinConfirmar: "vacio" })
          expect(vacio.output).toContain("estaba vacío")
          const sinPermiso = yield* run({ command }, { ...contexto, lecturaPermitida: () => false })
          expect(sinPermiso.metadata.guionSinConfirmar).toBe("desconocido")
          fsSync.writeFileSync(path.join(dir, "otro.mjs"), " ".repeat(codigo.length))
          fsSync.renameSync(path.join(dir, "otro.mjs"), filePath)
          const otro = yield* run({ command }, contexto)
          expect(otro.metadata).toMatchObject({ exit: 0, guionSinConfirmar: "distinto" })
          const distinto = yield* run({ command }, { ...contexto, sessionID: SessionID.make("ses_otra") })
          expect(distinto.metadata.guionSinConfirmar).toBeUndefined()
          for (const orden of [
            "node -e 0",
            "node ver.mjs && echo fin",
            "node ver.mjs < otra",
            "node ver.mjs &",
            "node ../ver.mjs",
          ]) {
            expect(yield* Effect.promise(() => EstadoGuion.antesDeLanzar(contexto, orden, dir, dir))).toBeUndefined()
          }
          if (process.platform !== "win32") {
            fsSync.renameSync(filePath, path.join(dir, "otro.mjs"))
            fsSync.symlinkSync("otro.mjs", filePath)
            expect(yield* Effect.promise(() => EstadoGuion.antesDeLanzar(contexto, command, dir, dir))).toBe(
              "desconocido",
            )
          }
        }),
      )
    }),
  )

  it.live("un guion en segundo plano que acaba al lanzamiento conserva la duda y el código real", () =>
    Effect.gen(function* () {
      const { dir, filePath, contexto } = yield* preparar()
      yield* runIn(
        dir,
        Effect.gen(function* () {
          const params = { command: "node ver.mjs", background: true, yield_ms: 5000 }
          const bien = yield* run(params, contexto)
          expect(bien.metadata.exit).toBe(0)
          expect(bien.metadata.guionSinConfirmar).toBeUndefined()
          fsSync.writeFileSync(filePath, "")
          const vacio = yield* run(params, contexto)
          expect(vacio.metadata).toMatchObject({ exit: 0, running: false, guionSinConfirmar: "vacio" })
          expect(vacio.output).toContain("estaba vacío")
          fsSync.writeFileSync(filePath, "process.exit(7)")
          const fallo = yield* run(params, contexto)
          expect(fallo.metadata).toMatchObject({ exit: 7, running: false, guionSinConfirmar: "distinto" })
          expect(fallo.output).not.toContain("El código 0")
        }),
      )
    }),
  )

  it.live("shell_wait conserva la duda del guion en segundo plano aunque ya no esté el mensaje de edición", () =>
    Effect.gen(function* () {
      const { dir, filePath, contexto } = yield* preparar()
      yield* runIn(
        dir,
        Effect.gen(function* () {
          const tool = yield* ShellWaitTool
          const wait = yield* tool.init()
          for (const exit of [0, 7]) {
            const continuar = "continuar-" + exit
            fsSync.writeFileSync(
              filePath,
              `
                import { existsSync } from "node:fs"
                const limite = Date.now() + 8000
                while (!existsSync("${continuar}") && Date.now() < limite) await new Promise(r => setTimeout(r, 20))
                process.exit(existsSync("${continuar}") ? ${exit} : 9)
              `,
            )
            const inicio = yield* run({ command: "node ver.mjs", background: true, yield_ms: 1000 }, contexto)
            fsSync.writeFileSync(path.join(dir, continuar), "")
            const fin = yield* wait.execute({ shell_id: inicio.metadata.shellId!, yield_ms: 5000 }, ctx)
            expect(inicio.metadata).toMatchObject({ exit: null, running: true, guionSinConfirmar: "distinto" })
            expect(inicio.output).not.toContain("El código 0")
            expect(fin.metadata).toMatchObject({ exit, running: false, guionSinConfirmar: "distinto" })
            if (exit === 0) expect(fin.output).toContain("cambió después de editarse")
            else expect(fin.output).not.toContain("El código 0")
          }
        }),
      )
    }),
  )
})

describe("tool.shell permissions", () => {
  each("asks for bash permission with correct pattern", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          yield* run(
            {
              command: "echo hello",
            },
            capture(requests),
          )
          expect(requests.length).toBe(1)
          expect(requests[0].permission).toBe("bash")
          expect(requests[0].patterns).toContain("echo hello")
        }),
      )
    }),
  )

  each("asks for bash permission with multiple commands", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          yield* run(
            {
              command: "echo foo && echo bar",
            },
            capture(requests),
          )
          expect(requests.length).toBe(1)
          expect(requests[0].permission).toBe("bash")
          expect(requests[0].patterns).toContain("echo foo")
          expect(requests[0].patterns).toContain("echo bar")
        }),
      )
    }),
  )

  for (const item of ps) {
    it.live(`parses PowerShell conditionals for permission prompts [${item.label}]`, () =>
      withShell(
        item,
        runIn(
          projectRoot,
          Effect.gen(function* () {
            const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
            yield* run(
              {
                command: "Write-Host foo; if ($?) { Write-Host bar }",
              },
              capture(requests),
            )
            const bashReq = requests.find((r) => r.permission === "bash")
            expect(bashReq).toBeDefined()
            expect(bashReq!.patterns).toContain("Write-Host foo")
            expect(bashReq!.patterns).toContain("Write-Host bar")
            expect(bashReq!.always).toContain("Write-Host *")
          }),
        ),
      ),
    )
  }

  for (const item of ps) {
    it.live(`uses PowerShell cmdlet prefixes for always-allow prompts [${item.label}]`, () =>
      withShell(
        item,
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped()
          yield* runIn(
            tmp,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              expect(
                yield* fail(
                  {
                    command: "Remove-Item -Recurse tmp",
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              const bashReq = requests.find((r) => r.permission === "bash")
              expect(bashReq).toBeDefined()
              expect(bashReq!.always).not.toContain("Remove-Item *")
              expect(bashReq!.always).not.toContain("Remove-Item -Recurse *")
            }),
          )
        }),
      ),
    )
  }

  each("asks for external_directory permission for wildcard external paths", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const err = new Error("stop after permission")
        const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
        const file = process.platform === "win32" ? `${process.env.WINDIR!.replaceAll("\\", "/")}/*` : "/etc/*"
        const want = process.platform === "win32" ? glob(path.join(process.env.WINDIR!, "*")) : "/etc/*"
        expect(
          yield* fail(
            {
              command: `cat ${file}`,
            },
            capture(requests, err),
          ),
        ).toMatchObject({ message: err.message })
        const extDirReq = requests.find((r) => r.permission === "bash")
        expect(extDirReq).toBeDefined()
        expect(extDirReq!.metadata.patterns).toContain(want)
      }),
    ),
  )

  if (process.platform === "win32") {
    if (bash) {
      it.live("asks for nested bash command permissions [bash]", () =>
        withShell(
          { label: "bash", shell: bash },
          Effect.gen(function* () {
            const outerTmp = yield* tmpdirScoped()
            yield* Effect.promise(() => Bun.write(path.join(outerTmp, "outside.txt"), "x"))
            yield* runIn(
              projectRoot,
              Effect.gen(function* () {
                const file = path.join(outerTmp, "outside.txt").replaceAll("\\", "/")
                const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
                yield* run(
                  {
                    command: `echo $(cat "${file}")`,
                  },
                  capture(requests),
                )
                const extDirReq = requests.find((r) => r.permission === "bash")
                const bashReq = requests.find((r) => r.permission === "bash")
                expect(extDirReq).toBeDefined()
                expect(extDirReq!.metadata.patterns).toContain(glob(path.join(outerTmp, "*")))
                expect(bashReq).toBeDefined()
                expect(bashReq!.patterns).toContain(`cat "${file}"`)
              }),
            )
          }),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for PowerShell paths after switches [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              expect(
                yield* fail(
                  {
                    command: `Copy-Item -PassThru "${process.env.WINDIR!.replaceAll("\\", "/")}/win.ini" ./out`,
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              const extDirReq = requests.find((r) => r.permission === "bash")
              expect(extDirReq).toBeDefined()
              expect(extDirReq!.metadata.patterns).toContain(glob(path.join(process.env.WINDIR!, "*")))
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for nested PowerShell command permissions [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              const file = `${process.env.WINDIR!.replaceAll("\\", "/")}/win.ini`
              yield* run(
                {
                  command: `Write-Output $(Get-Content ${file})`,
                },
                capture(requests),
              )
              const extDirReq = requests.find((r) => r.permission === "bash")
              const bashReq = requests.find((r) => r.permission === "bash")
              expect(extDirReq).toBeDefined()
              expect(extDirReq!.metadata.patterns).toContain(glob(path.join(process.env.WINDIR!, "*")))
              expect(bashReq).toBeDefined()
              expect(bashReq!.patterns).toContain(`Get-Content ${file}`)
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for drive-relative PowerShell paths [${item.label}]`, () =>
        withShell(
          item,
          Effect.gen(function* () {
            const tmp = yield* tmpdirScoped()
            yield* runIn(
              tmp,
              Effect.gen(function* () {
                const err = new Error("stop after permission")
                const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
                expect(
                  yield* fail(
                    {
                      command: 'Get-Content "C:../outside.txt"',
                    },
                    capture(requests, err),
                  ),
                ).toMatchObject({ message: err.message })
                expect(requests[0]?.permission).toBe("bash")
                if (requests[0]?.permission !== "bash") return
                expect(requests[0].metadata.patterns).toContain(glob(path.join(path.dirname(tmp), "*")))
              }),
            )
          }),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for $HOME PowerShell paths [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              expect(
                yield* fail(
                  {
                    command: 'Get-Content "$HOME/.ssh/config"',
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              expect(requests[0]?.permission).toBe("bash")
              if (requests[0]?.permission !== "bash") return
              expect(requests[0].metadata.patterns).toContain(glob(path.join(os.homedir(), ".ssh", "*")))
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for $PWD PowerShell paths [${item.label}]`, () =>
        withShell(
          item,
          Effect.gen(function* () {
            const tmp = yield* tmpdirScoped()
            yield* runIn(
              tmp,
              Effect.gen(function* () {
                const err = new Error("stop after permission")
                const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
                expect(
                  yield* fail(
                    {
                      command: 'Get-Content "$PWD/../outside.txt"',
                    },
                    capture(requests, err),
                  ),
                ).toMatchObject({ message: err.message })
                expect(requests[0]?.permission).toBe("bash")
                if (requests[0]?.permission !== "bash") return
                expect(requests[0].metadata.patterns).toContain(glob(path.join(path.dirname(tmp), "*")))
              }),
            )
          }),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for $PSHOME PowerShell paths [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              expect(
                yield* fail(
                  {
                    command: 'Get-Content "$PSHOME/outside.txt"',
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              expect(requests[0]?.permission).toBe("bash")
              if (requests[0]?.permission !== "bash") return
              expect(requests[0].metadata.patterns).toContain(glob(path.join(path.dirname(item.shell), "*")))
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for missing PowerShell env paths [${item.label}]`, () =>
        withShell(
          item,
          Effect.acquireUseRelease(
            Effect.sync(() => {
              const key = "OPENCODE_TEST_MISSING"
              const prev = process.env[key]
              delete process.env[key]
              return { key, prev }
            }),
            ({ key }) =>
              runIn(
                projectRoot,
                Effect.gen(function* () {
                  const err = new Error("stop after permission")
                  const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
                  const root = path.parse(process.env.WINDIR!).root.replace(/[\\/]+$/, "")
                  expect(
                    yield* fail(
                      {
                        command: `Get-Content -Path "${root}$env:${key}\\Windows\\win.ini"`,
                      },
                      capture(requests, err),
                    ),
                  ).toMatchObject({ message: err.message })
                  const extDirReq = requests.find((r) => r.permission === "bash")
                  expect(extDirReq).toBeDefined()
                  expect(extDirReq!.metadata.patterns).toContain(glob(path.join(process.env.WINDIR!, "*")))
                }),
              ),
            ({ key, prev }) =>
              Effect.sync(() => {
                if (prev === undefined) delete process.env[key]
                else process.env[key] = prev
              }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for PowerShell env paths [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              yield* run(
                {
                  command: "Get-Content $env:WINDIR/win.ini",
                },
                capture(requests),
              )
              const extDirReq = requests.find((r) => r.permission === "bash")
              expect(extDirReq).toBeDefined()
              expect(extDirReq!.metadata.patterns).toContain(
                Filesystem.normalizePathPattern(path.join(process.env.WINDIR!, "*")),
              )
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for PowerShell FileSystem paths [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              expect(
                yield* fail(
                  {
                    command: `Get-Content -Path FileSystem::${process.env.WINDIR!.replaceAll("\\", "/")}/win.ini`,
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              expect(requests[0]?.permission).toBe("bash")
              if (requests[0]?.permission !== "bash") return
              expect(requests[0].metadata.patterns).toContain(
                Filesystem.normalizePathPattern(path.join(process.env.WINDIR!, "*")),
              )
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`asks for external_directory permission for braced PowerShell env paths [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              expect(
                yield* fail(
                  {
                    command: "Get-Content ${env:WINDIR}/win.ini",
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              expect(requests[0]?.permission).toBe("bash")
              if (requests[0]?.permission !== "bash") return
              expect(requests[0].metadata.patterns).toContain(
                Filesystem.normalizePathPattern(path.join(process.env.WINDIR!, "*")),
              )
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`treats Set-Location like cd for permissions [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              yield* run(
                {
                  command: "Set-Location C:/Windows",
                },
                capture(requests),
              )
              const extDirReq = requests.find((r) => r.permission === "bash")
              const bashReq = requests.find((r) => r.permission === "bash")
              expect(extDirReq).toBeDefined()
              expect(extDirReq!.metadata.patterns).toContain(
                Filesystem.normalizePathPattern(path.join(process.env.WINDIR!, "*")),
              )
              expect(bashReq?.patterns).toEqual([])
              expect(bashReq?.always).toEqual([])
            }),
          ),
        ),
      )
    }

    for (const item of ps) {
      it.live(`does not add nested PowerShell expressions to permission prompts [${item.label}]`, () =>
        withShell(
          item,
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              yield* run(
                {
                  command: "Write-Output ('a' * 3)",
                },
                capture(requests),
              )
              const bashReq = requests.find((r) => r.permission === "bash")
              expect(bashReq).toBeDefined()
              expect(bashReq!.patterns).not.toContain("a * 3")
              expect(bashReq!.always).not.toContain("a *")
            }),
          ),
        ),
      )
    }
  }

  if (process.platform === "win32" && cmdShell) {
    it.live("asks for external_directory permission for cmd file commands [cmd]", () =>
      withShell(
        cmdShell,
        runIn(
          projectRoot,
          Effect.gen(function* () {
            const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
            yield* run(
              {
                command: `TYPE "${path.join(process.env.WINDIR!, "win.ini")}"`,
              },
              capture(requests),
            )
            const extDirReq = requests.find((r) => r.permission === "bash")
            expect(extDirReq).toBeDefined()
            expect(extDirReq!.metadata.patterns).toContain(
              Filesystem.normalizePathPattern(path.join(process.env.WINDIR!, "*")),
            )
          }),
        ),
      ),
    )
  }

  each("asks for external_directory permission when cd to parent", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const err = new Error("stop after permission")
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          expect(
            yield* fail(
              {
                command: "cd ../",
              },
              capture(requests, err),
            ),
          ).toMatchObject({ message: err.message })
          const extDirReq = requests.find((r) => r.permission === "bash")
          expect(extDirReq).toBeDefined()
        }),
      )
    }),
  )

  each("asks for external_directory permission when workdir is outside project", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const err = new Error("stop after permission")
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          expect(
            yield* fail(
              {
                command: "echo ok",
                workdir: os.tmpdir(),
              },
              capture(requests, err),
            ),
          ).toMatchObject({ message: err.message })
          const extDirReq = requests.find((r) => r.permission === "bash")
          expect(extDirReq).toBeDefined()
          expect(extDirReq!.metadata.patterns).toContain(glob(path.join(os.tmpdir(), "*")))
        }),
      )
    }),
  )

  if (process.platform === "win32") {
    it.live("normalizes external_directory workdir variants on Windows", () =>
      Effect.gen(function* () {
        const err = new Error("stop after permission")
        const outerTmp = yield* tmpdirScoped()
        const tmp = yield* tmpdirScoped()
        yield* runIn(
          tmp,
          Effect.gen(function* () {
            const want = Filesystem.normalizePathPattern(path.join(outerTmp, "*"))

            for (const dir of forms(outerTmp)) {
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              expect(
                yield* fail(
                  {
                    command: "echo ok",
                    workdir: dir,
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })

              const extDirReq = requests.find((r) => r.permission === "bash")
              expect({ dir, patterns: extDirReq?.metadata.patterns, always: extDirReq?.metadata.patterns }).toEqual({
                dir,
                patterns: [want],
                always: [want],
              })
            }
          }),
        )
      }),
    )

    if (bash) {
      it.live("uses Git Bash /tmp semantics for external workdir", () =>
        withShell(
          { label: "bash", shell: bash },
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              const want = glob(path.join(os.tmpdir(), "*"))
              expect(
                yield* fail(
                  {
                    command: "echo ok",
                    workdir: "/tmp",
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              expect(requests[0]).toMatchObject({
                permission: "bash",
                metadata: { patterns: [want] },
              })
            }),
          ),
        ),
      )

      it.live("uses Git Bash /tmp semantics for external file paths", () =>
        withShell(
          { label: "bash", shell: bash },
          runIn(
            projectRoot,
            Effect.gen(function* () {
              const err = new Error("stop after permission")
              const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
              const want = glob(path.join(os.tmpdir(), "*"))
              expect(
                yield* fail(
                  {
                    command: "cat /tmp/opencode-does-not-exist",
                  },
                  capture(requests, err),
                ),
              ).toMatchObject({ message: err.message })
              expect(requests[0]).toMatchObject({
                permission: "bash",
                metadata: { patterns: [want] },
              })
            }),
          ),
        ),
      )
    }
  }

  each("asks for external_directory permission when file arg is outside project", () =>
    Effect.gen(function* () {
      const outerTmp = yield* tmpdirScoped()
      yield* Effect.promise(() => Bun.write(path.join(outerTmp, "outside.txt"), "x"))
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const err = new Error("stop after permission")
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          const filepath = path.join(outerTmp, "outside.txt")
          expect(
            yield* fail(
              {
                command: `cat ${filepath}`,
              },
              capture(requests, err),
            ),
          ).toMatchObject({ message: err.message })
          const extDirReq = requests.find((r) => r.permission === "bash")
          const expected = glob(path.join(outerTmp, "*"))
          expect(extDirReq).toBeDefined()
          expect(extDirReq!.metadata.patterns).toContain(expected)
          expect(extDirReq!.always).toContain("cat *")
          expect(extDirReq!.metadata).toMatchObject({
            command: `cat ${filepath}`,
            directories: [outerTmp],
            patterns: [expected],
          })
        }),
      )
    }),
  )

  each("does not ask for external_directory permission when rm inside project", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* Effect.promise(() => Bun.write(path.join(tmp, "tmpfile"), "x"))
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          yield* run(
            {
              command: `rm -rf ${path.join(tmp, "nested")}`,
            },
            capture(requests),
          )
          const extDirReq = requests.find((r) => r.permission === "bash")
          expect(extDirReq?.metadata.externalDirectories).toEqual([])
        }),
      )
    }),
  )

  each("includes always patterns for auto-approval", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          yield* run(
            {
              command: "git log --oneline -5",
            },
            capture(requests),
          )
          expect(requests.length).toBe(1)
          expect(requests[0].always.length).toBeGreaterThan(0)
          expect(requests[0].always.some((item) => item.endsWith("*"))).toBe(true)
        }),
      )
    }),
  )

  each("allows cd packages/app && git status with the reviewer bash allowlist", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped({ git: true })
      yield* Effect.promise(() => Bun.write(path.join(tmp, "packages/app/file"), ""))
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          yield* run({ command: "cd packages/app && git status" }, capture(requests))
          const bash = requests.find((request) => request.permission === "bash")!
          expect(bash.patterns).toEqual(["git status"])
          expect(bash.always).toEqual(["git status *"])
          expect(
            bash.patterns.every(
              (pattern) =>
                Permission.evaluate("bash", pattern, [
                  { permission: "bash", pattern: "*", action: "deny" },
                  { permission: "bash", pattern: "git status*", action: "allow" },
                ]).action === "allow",
            ),
          ).toBe(true)
        }),
      )
    }),
  )

  each("excludes cd from bash patterns and learned prefixes", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          yield* run(
            {
              command: "cd .",
            },
            capture(requests),
          )
          const bashReq = requests.find((r) => r.permission === "bash")
          expect(bashReq?.patterns).toEqual([])
          expect(bashReq?.always).toEqual([])
        }),
      )
    }),
  )

  each("matches redirects in permission pattern", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const err = new Error("stop after permission")
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          expect(yield* fail({ command: "echo test > output.txt" }, capture(requests, err))).toMatchObject({
            message: err.message,
          })
          const bashReq = requests.find((r) => r.permission === "bash")
          expect(bashReq).toBeDefined()
          expect(bashReq!.patterns).toContain("echo test > output.txt")
        }),
      )
    }),
  )

  each("always pattern has space before wildcard to not include different commands", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          yield* run({ command: "ls -la" }, capture(requests))
          const bashReq = requests.find((r) => r.permission === "bash")
          expect(bashReq).toBeDefined()
          expect(bashReq!.always[0]).toBe("ls *")
        }),
      )
    }),
  )
})

describe("tool.shell abort", () => {
  it.live(
    "preserves output when aborted",
    () =>
      runIn(
        projectRoot,
        Effect.gen(function* () {
          const controller = new AbortController()
          const collected: string[] = []
          const res = yield* run(
            {
              command: `echo before && sleep 30`,
            },
            {
              ...ctx,
              abort: controller.signal,
              metadata: (input) =>
                Effect.sync(() => {
                  const output = (input.metadata as { output?: string })?.output
                  if (output && output.includes("before") && !controller.signal.aborted) {
                    collected.push(output)
                    controller.abort()
                  }
                }),
            },
          )
          expect(res.output).toContain("before")
          expect(res.output).toContain("User aborted the command")
          expect(collected.length).toBeGreaterThan(0)
        }),
      ),
    15_000,
  )

  it.live(
    "terminates command on timeout",
    () =>
      runIn(
        projectRoot,
        Effect.gen(function* () {
          const result = yield* run({
            command: `sleep 60`,
            timeout: 500,
          })
          expect(result.output).toContain("shell tool terminated command after exceeding timeout")
          expect(result.output).toContain("retry with a larger timeout value in milliseconds")
        }),
      ),
    15_000,
  )

  it.live(
    "uses RuntimeFlags bashDefaultTimeoutMs when timeout is omitted",
    () =>
      runIn(
        projectRoot,
        Effect.gen(function* () {
          const tool = yield* initShell()
          expect(tool.description).toContain("commands will time out after 500ms")
          const result = yield* tool.execute(
            {
              command: `sleep 60`,
            },
            ctx,
          )
          expect(result.output).toContain("exceeding timeout 500 ms")
        }),
      ).pipe(Effect.provide(RuntimeFlags.layer({ bashDefaultTimeoutMs: 500 }))),
    15_000,
  )

  if (process.platform !== "win32") {
    it.live("captures stderr in output", () =>
      runIn(
        projectRoot,
        Effect.gen(function* () {
          const result = yield* run({
            command: `echo stdout_msg && echo stderr_msg >&2`,
          })
          expect(result.output).toContain("stdout_msg")
          expect(result.output).toContain("stderr_msg")
          expect(result.metadata.exit).toBe(0)
        }),
      ),
    )
  }

  it.live("returns non-zero exit code", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const result = yield* run({
          command: `exit 42`,
        })
        expect(result.metadata.exit).toBe(42)
        expect(result.output).toBe("(no output)\n\n<shell_metadata>\nExit code: 42\n</shell_metadata>")
      }),
    ),
  )

  it.live("does not add foreground exit metadata to background jobs", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      yield* runIn(
        dir,
        Effect.gen(function* () {
          const result = yield* run({ command: "exit 42", background: true, yield_ms: 1000 })
          expect(result.metadata.exit).toBe(42)
          expect(result.output).toContain("<shell_status>")
          expect(result.output).not.toContain("<shell_metadata>")
          expect(result.output).not.toContain("Exit code:")
        }),
      )
    }),
  )

  if (process.platform !== "win32") {
    it.live("presents grep and rg exit 1 as no matches, preserving real failures", () =>
      Effect.gen(function* () {
        const dir = yield* tmpdirScoped()
        yield* Effect.promise(() => Bun.write(path.join(dir, "sample.txt"), "hello\n"))
        yield* runIn(
          dir,
          Effect.gen(function* () {
            // rg no siempre está instalado en la máquina de pruebas: se prueba solo si existe.
            yield* Effect.forEach(["grep", ...(Bun.which("rg") ? ["rg"] : [])], (search) =>
              Effect.gen(function* () {
                const result = yield* run({ command: `${search} missing sample.txt` })
                expect(result.metadata.exit).toBe(1)
                expect(result.output).toContain("Exit code: 1 (no matches).")
                const failed = yield* run({ command: `${search} missing absent.txt` })
                expect(failed.metadata.exit).toBe(2)
                expect(failed.output).toContain("Exit code: 2")
                expect(failed.output).not.toContain("(no matches)")
              }),
            )
            yield* Effect.forEach(
              [
                "exit 1",
                "grep hello sample.txt; exit 1",
                "grep hello sample.txt | (exit 1)",
                "grep hello sample.txt > absent/output.txt",
              ],
              (command) =>
                Effect.gen(function* () {
                  const result = yield* run({ command })
                  expect(result.metadata.exit).toBe(1)
                  expect(result.output).toContain("Exit code: 1")
                  expect(result.output).not.toContain("(no matches)")
                }),
            )
          }),
        )
      }),
    )
  }

  it.live("streams metadata updates progressively", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const updates: string[] = []
        const result = yield* run(
          {
            command: `echo first && sleep 0.1 && echo second`,
          },
          {
            ...ctx,
            metadata: (input) =>
              Effect.sync(() => {
                const output = (input.metadata as { output?: string })?.output
                if (output) updates.push(output)
              }),
          },
        )
        expect(result.output).toContain("first")
        expect(result.output).toContain("second")
        expect(updates.length).toBeGreaterThan(1)
      }),
    ),
  )
})

describe("tool.shell truncation", () => {
  it.live("truncates output exceeding line limit", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const lineCount = Truncate.MAX_LINES + 500
        const result = yield* run({
          command: fill("lines", lineCount),
        })
        mustTruncate(result)
        expect(result.output).toMatch(/\.\.\.output truncated\.\.\./)
        expect(result.output).toMatch(/Full output saved to:\s+\S+/)
      }),
    ),
  )

  it.live("truncates output exceeding byte limit", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const byteCount = Truncate.MAX_BYTES + 10000
        const result = yield* run({
          command: fill("bytes", byteCount),
        })
        mustTruncate(result)
        expect(result.output).toMatch(/\.\.\.output truncated\.\.\./)
        expect(result.output).toMatch(/Full output saved to:\s+\S+/)
      }),
    ),
  )

  it.live("does not truncate small output", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const result = yield* run({
          command: fill("lines", 1),
        })
        expect((result.metadata as { truncated?: boolean }).truncated).toBe(false)
        expect(result.output).toContain("1")
      }),
    ),
  )

  it.live("full output is saved to file when truncated", () =>
    runIn(
      projectRoot,
      Effect.gen(function* () {
        const lineCount = Truncate.MAX_LINES + 100
        const result = yield* run({
          command: fill("lines", lineCount),
        })
        mustTruncate(result)

        const filepath = (result.metadata as { outputPath?: string }).outputPath
        expect(filepath).toBeTruthy()

        const saved = yield* (yield* FSUtil.Service).readFileString(filepath!)
        const lines = saved.trim().split(/\r?\n/)
        expect(lines.length).toBe(lineCount)
        expect(lines[0]).toBe("1")
        expect(lines[lineCount - 1]).toBe(String(lineCount))
      }),
    ),
  )
})

// Replay the real server/curl/kill command through the tool, stopping at permission before any process starts.
// Lazunox: la vista previa se acota en bytes UTF-8 y no parte caracteres. Siempre con bash de verdad.
describe("tool.shell vista previa en UTF-8", () => {
  // `bash` queda sin valor si la shell de la persona es otra (zsh en macOS).
  const ruta = bash ?? Bun.which("bash")
  if (!ruta) throw new Error("estas pruebas necesitan bash")
  const TOPE = 30_000
  const MARCA = "...\n\n"
  // Sin `String.raw` en las órdenes: Bun 1.3.14 deja `\\u754c` literal en lugar del carácter.
  const bytes = (texto: string) => Buffer.from(texto, "utf-8").length
  const conBash = <A, E, R>(self: Effect.Effect<A, E, R>) => withShell({ label: "bash", shell: ruta }, self)

  const ejecutar = Effect.fn("ShellToolTest.vistas")(function* (command: string, next: Partial<Tool.Context> = {}) {
    const vistas: string[] = []
    const result = yield* run(
      { command },
      {
        ...ctx,
        ...next,
        metadata: (input) =>
          Effect.sync(() => void vistas.push((input.metadata as { output: string }).output)).pipe(
            Effect.andThen(next.metadata?.(input) ?? Effect.void),
          ),
      },
    )
    const file = result.metadata.outputPath
    const archivo = file ? yield* (yield* FSUtil.Service).readFileString(file) : undefined
    return { result, archivo, final: result.metadata.output, vistas: [...vistas, result.metadata.output] }
  })

  const sana = (vistas: string[], tope = TOPE) => {
    expect(vistas.every((vista) => vista.isWellFormed() && !vista.includes("\ufffd"))).toBe(true)
    const tamanos = vistas.map((vista) => bytes(vista.startsWith(MARCA) ? vista.slice(MARCA.length) : vista))
    expect(Math.max(...tamanos)).toBeLessThanOrEqual(tope)
  }

  it.live("30.000 caracteres de 3 bytes: la vista ocupa 30.000 bytes y el archivo guarda los 90.000", () =>
    conBash(
      runIn(
        projectRoot,
        Effect.gen(function* () {
          const salida = yield* ejecutar("for ((i=0;i<30000;i++)); do printf '%s' '界'; done")
          sana(salida.vistas)
          expect(salida.final).toBe(MARCA + "界".repeat(10_000))
          expect(salida.archivo).toBe("界".repeat(30_000))
        }),
      ),
    ),
  )

  it.live("un emoji en el borde del corte sale entero o no sale", () =>
    conBash(
      runIn(
        projectRoot,
        Effect.gen(function* () {
          const fuera = yield* ejecutar("printf '%s' '🙂'; printf '%029999d' 0")
          sana(fuera.vistas)
          expect(fuera.final).toBe(MARCA + "0".repeat(29_999))
          expect(fuera.archivo).toBe("🙂" + "0".repeat(29_999))
          const justo = yield* ejecutar("printf '%s' '🙂'; printf '%029996d' 0")
          sana(justo.vistas)
          expect(justo.final).toBe("🙂" + "0".repeat(29_996))
          expect(justo.result.metadata.truncated).toBe(false)
        }),
      ),
    ),
  )

  it.live("una salida larga mixta desviada a archivo conserva el final legible y el archivo completo", () =>
    conBash(
      runIn(
        projectRoot,
        Effect.gen(function* () {
          const salida = yield* ejecutar(`for ((i=0;i<8000;i++)); do echo "$i 界🙂ñ é 👩‍💻 fin"; done`)
          const completa = Array.from({ length: 8000 }, (_, i) => `${i} 界🙂ñ é 👩‍💻 fin\n`).join("")
          sana(salida.vistas)
          expect(salida.vistas.length).toBeGreaterThan(2)
          expect(salida.final.startsWith(MARCA)).toBe(true)
          expect(completa.endsWith(salida.final.slice(MARCA.length))).toBe(true)
          // No desperdicia hueco: solo falta lo que ocupa el carácter que no cabía.
          expect(bytes(salida.final)).toBeGreaterThan(TOPE + MARCA.length - 4)
          expect(salida.archivo).toBe(completa)
        }),
      ),
    ),
  )

  it.live("con ASCII la vista sigue siendo la marca y los últimos 30.000 caracteres", () =>
    conBash(
      runIn(
        projectRoot,
        Effect.gen(function* () {
          const completa = Array.from({ length: 60_000 }, (_, i) => `${i + 1}\n`).join("")
          const larga = yield* ejecutar("seq 1 60000")
          expect(larga.final).toBe(MARCA + completa.slice(-TOPE))
          expect(larga.archivo).toBe(completa)
          expect((yield* ejecutar("printf '%030000d' 7")).final).toBe("7".padStart(TOPE, "0"))
          expect((yield* ejecutar("printf '%030001d' 7")).final).toBe(MARCA + "7".padStart(TOPE, "0"))
        }),
      ),
    ),
  )

  it.live("un `tool_output.max_bytes` menor también acota la vista", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped({ config: { tool_output: { max_bytes: 100 } } })
      yield* conBash(
        runIn(
          tmp,
          Effect.gen(function* () {
            const salida = yield* ejecutar("for ((i=0;i<300;i++)); do printf '%s' '界🙂'; done")
            sana(salida.vistas, 100)
            expect(salida.final).toBe(MARCA + "界🙂".repeat(14))
          }),
        ),
      )
    }),
  )

  it.live("caracteres que llegan partidos en varios trozos, también con stderr en medio", () =>
    conBash(
      runIn(
        projectRoot,
        Effect.gen(function* () {
          const solo = yield* ejecutar(
            "printf '\\xe7'; sleep 0.2; printf '\\x95'; sleep 0.2; printf '\\x8c|\\xf0\\x9f'; sleep 0.2; printf '\\x99\\x82'",
          )
          expect(solo.result.output).toBe("界|🙂")
          const mezclado = yield* ejecutar(
            "printf '\\xe7\\x95'; sleep 0.3; printf 'E界' >&2; sleep 0.3; printf '\\x8c.'",
          )
          sana(mezclado.vistas)
          expect(mezclado.result.output).toBe("E界界.")
        }),
      ),
    ),
  )

  it.live(
    "cancelar a medias deja una vista acotada y sin caracteres rotos",
    () =>
      conBash(
        runIn(
          projectRoot,
          Effect.gen(function* () {
            const controller = new AbortController()
            const salida = yield* ejecutar(
              // Termina a mitad de un emoji y se queda esperando.
              "printf '%s' '🙂'; for ((i=0;i<20000;i++)); do printf '%s' '界'; done; printf 'listo\\xf0\\x9f'; sleep 30",
              {
                abort: controller.signal,
                metadata: (input) =>
                  Effect.sync(() => {
                    if ((input.metadata as { output: string }).output.includes("listo")) controller.abort()
                  }),
              },
            )
            sana(salida.vistas)
            expect(salida.final).toBe(MARCA + "界".repeat(9_998) + "listo")
            expect(salida.result.output).toContain("User aborted the command")
            expect(salida.result.output.isWellFormed()).toBe(true)
            expect(salida.archivo).toBe("🙂" + "界".repeat(20_000) + "listo")
          }),
        ),
      ),
    15_000,
  )
})

// Lazunox: el modelo recibe el final que permite el tope, sin depender de cómo lleguen los trozos. Antes se descartaba un
// bloque grande aunque lo siguiente fuese mínimo: de 65.539 bytes le llegaban 3.
describe("tool.shell final completo", () => {
  const ruta = bash ?? Bun.which("bash")
  if (!ruta) throw new Error("estas pruebas necesitan bash")
  const conBash = <A, E, R>(self: Effect.Effect<A, E, R>) => withShell({ label: "bash", shell: ruta }, self)
  const bytes = (texto: string) => Buffer.from(texto, "utf-8").length

  const CORTADA = "The first line below is cut: only its end is shown.\n\n"

  const ejecutar = Effect.fn("ShellToolTest.final")(function* (command: string) {
    const result = yield* run({ command })
    const file = result.metadata.outputPath
    const archivo = file ? yield* (yield* FSUtil.Service).readFileString(file) : undefined
    const aviso = `...output truncated...\n\nFull output saved to: ${file}\n\n`
    expect(result.output.startsWith(aviso)).toBe(file !== undefined)
    const resto = file ? result.output.slice(aviso.length) : result.output
    const cortada = resto.startsWith(CORTADA)
    return { archivo, cortada, cuerpo: cortada ? resto.slice(CORTADA.length) : resto }
  })

  // Referencia aparte de la implementación: las últimas líneas enteras que caben o, si llenan la mitad del tope o menos, el
  // final más largo que cabe, siempre que no sobren líneas.
  const recorte = (texto: string, maxLines: number, maxBytes: number) => {
    const lineas = texto.split("\n")
    const desde = lineas.findIndex(
      (_, i) => lineas.length - i <= maxLines && bytes(lineas.slice(i).join("\n")) <= maxBytes,
    )
    const enteras = desde === -1 ? undefined : lineas.slice(desde).join("\n")
    const usadas = desde === -1 ? 0 : lineas.length - desde
    if (enteras === texto || usadas === maxLines || (enteras && bytes(enteras) * 2 > maxBytes))
      return { cuerpo: enteras!, cortada: false }
    const puntos = Array.from(texto)
    const cuerpo = puntos.slice(puntos.findIndex((_, i) => bytes(puntos.slice(i).join("")) <= maxBytes)).join("")
    // Un trozo vacío no es una línea cortada: el salto que la separa sobra.
    if (enteras !== undefined && bytes(cuerpo) <= bytes(enteras) + 1) return { cuerpo: enteras, cortada: false }
    return { cuerpo, cortada: true }
  }

  for (const [nombre, command, completa, cuerpo] of [
    [
      "un bloque de 65.536 bytes, una pausa y «fin»",
      "printf '%065536d' 0; sleep 0.4; printf fin",
      "0".repeat(65_536) + "fin",
      "0".repeat(29_997) + "fin",
    ],
    [
      "varios bloques grandes con pausas",
      "for n in 1 2 3; do printf '%0100000d\\n' $n; sleep 0.2; done; printf fin",
      [1, 2, 3].map((n) => String(n).padStart(100_000, "0") + "\n").join("") + "fin",
      "3".padStart(29_996, "0") + "\nfin",
    ],
    [
      "una línea larga terminada en salto, que antes llegaba como «(no output)»",
      "printf '%0100000d\\n' 7",
      "7".padStart(100_000, "0") + "\n",
      "7".padStart(29_999, "0") + "\n",
    ],
    [
      "una línea larga de 界, un salto y «fin»",
      "for ((i=0;i<30000;i++)); do printf '%s' '界'; done; printf '\\nfin'",
      "界".repeat(30_000) + "\nfin",
      "界".repeat(9_998) + "\nfin",
    ],
    [
      "una línea larga en medio y cortas que llenan más de la mitad: solo enteras",
      "echo inicio; printf '%0100000d\\n' 7; for ((i=0;i<200;i++)); do printf '%099d\\n' $i; done",
      "inicio\n" +
        "7".padStart(100_000, "0") +
        "\n" +
        Array.from({ length: 200 }, (_, i) => String(i).padStart(99, "0") + "\n").join(""),
      Array.from({ length: 200 }, (_, i) => String(i).padStart(99, "0") + "\n").join(""),
    ],
    [
      "una línea larga al final",
      "echo inicio; printf '%0100000d' 7",
      "inicio\n" + "7".padStart(100_000, "0"),
      "7".padStart(30_000, "0"),
    ],
    [
      "líneas cortas después de una salida larga",
      "seq 1 60000; sleep 0.4; echo penúltima; sleep 0.2; echo última",
      Array.from({ length: 60_000 }, (_, i) => `${i + 1}\n`).join("") + "penúltima\núltima\n",
      undefined,
    ],
    [
      "caracteres de 3 bytes con el final aparte",
      "for ((i=0;i<30000;i++)); do printf '%s' '界'; done; sleep 0.4; printf fin",
      "界".repeat(30_000) + "fin",
      "界".repeat(9_999) + "fin",
    ],
    [
      "stderr tras un bloque grande de stdout",
      "printf '%070000d' 0; sleep 0.4; printf 'aviso 界' >&2; sleep 0.4; printf fin",
      "0".repeat(70_000) + "aviso 界fin",
      "0".repeat(29_988) + "aviso 界fin",
    ],
  ] as const)
    it.live(`${nombre}: llega el final entero`, () =>
      conBash(
        runIn(
          projectRoot,
          Effect.gen(function* () {
            const salida = yield* ejecutar(command)
            expect(salida.archivo).toBe(completa)
            expect(salida.cuerpo).toBe(cuerpo ?? completa.split("\n").slice(-Truncate.MAX_LINES).join("\n"))
            // El aviso extra sale solo si lo primero que se ve no empieza donde empieza una línea.
            expect(salida.cortada).toBe(!completa.endsWith("\n" + salida.cuerpo))
          }),
        ),
      ),
    )

  itTrozos.live(
    "el resultado no depende de la partición: contraste al azar con trozos controlados",
    () =>
      Effect.gen(function* () {
        const maxLines = 6
        const maxBytes = 60
        const tmp = yield* tmpdirScoped({ config: { tool_output: { max_lines: maxLines, max_bytes: maxBytes } } })
        yield* runIn(
          tmp,
          Effect.gen(function* () {
            // Generador con semilla: si falla, se repite.
            let semilla = 65539
            const azar = (n: number) => {
              semilla = (Math.imul(semilla, 1664525) + 1013904223) >>> 0
              return Math.floor((semilla / 2 ** 32) * n)
            }
            const piezas = ["a", "0", "\n", "ñ", "界", "🙂", "palabra", "x".repeat(25), "x".repeat(70)]
            for (let vuelta = 0; vuelta < 150; vuelta++) {
              const texto = Array.from({ length: 1 + azar(40) }, () => piezas[azar(piezas.length)]).join("")
              const buf = Buffer.from(texto, "utf-8")
              const esperado = recorte(texto, maxLines, maxBytes)
              const cabe = buf.length <= maxBytes && texto.split("\n").length <= maxLines
              // Entero, byte a byte, un bloque y el último byte, y dos particiones al azar (también a mitad de carácter).
              for (const cortes of [
                [],
                Array.from({ length: buf.length - 1 }, (_, i) => i + 1),
                [buf.length - 1],
                [azar(buf.length), azar(buf.length)],
                Array.from({ length: 6 }, () => azar(buf.length)),
              ]) {
                const limites = [0, ...cortes.toSorted((a, b) => a - b), buf.length]
                guion.trozos = limites
                  .slice(1)
                  .map((fin, i) => ({ canal: "stdout" as const, bytes: buf.subarray(limites[i], fin) }))
                const salida = yield* ejecutar("trozos")
                expect(salida.cuerpo).toBe(esperado.cuerpo || "(no output)")
                expect(salida.cortada).toBe(esperado.cortada)
                expect(salida.archivo).toBe(cabe ? undefined : texto)
              }
            }
          }),
        )
      }),
    60_000,
  )
})

it.live("V29 real replay emits exactly one bash request", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    yield* runIn(
      tmp,
      Effect.gen(function* () {
        const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
        const command =
          "python3 -m http.server 8123 >/tmp/caf-server.log 2>&1 & pid=$!; curl --retry 5 --retry-connrefused http://localhost:8123; kill $pid"
        yield* fail({ command }, capture(requests, new Error("stop at permission")))
        expect(requests).toHaveLength(1)
        expect(requests[0]?.permission).toBe("bash")
        expect(requests[0]?.metadata.command).toBe(command)
        // macOS also checks /tmp's physical target to preserve symlink permission checks.
        expect(requests[0]?.metadata.externalDirectories).toEqual([...new Set(["/tmp", fsSync.realpathSync("/tmp")])])
        expect(requests[0]?.metadata.subcommands).toMatchObject([
          { command: "python3 -m http.server 8123 >/tmp/caf-server.log 2>&1", rule: null },
          { command: "curl --retry 5 --retry-connrefused http://localhost:8123", rule: null },
          { command: "kill $pid", rule: null },
          { command, rule: null },
        ])
      }),
    )
  }),
)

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
  ["bash", 'd=~/Desktop; cp index.html "$d"'],
] as const) {
  it.live(`V29 desktop reaches the unified permission request in ${shell}: ${command}`, () =>
    Effect.gen(function* () {
      // This test stops at permission. The fixture selects the parser even on
      // hosts without PowerShell; launching it would fail instead of writing.
      const fixture = yield* tmpdirScoped()
      const executable = path.join(fixture, shell)
      yield* Effect.promise(() => Bun.write(executable, "#!/bin/sh\nexit 99\n"))
      yield* Effect.sync(() => fsSync.chmodSync(executable, 0o755))
      const tmp = yield* tmpdirScoped({ config: { shell: executable } })
      yield* runIn(
        tmp,
        Effect.gen(function* () {
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          yield* fail({ command }, capture(requests, new Error("stop at permission")))
          expect(requests).toHaveLength(1)
          expect(requests[0]?.permission).toBe("bash")
          expect(requests[0]?.metadata.command).toBe(command)
          expect(requests[0]?.metadata.unparsed).toBe(true)
          expect(requests[0]?.metadata.externalDirectories).toContain(
            path.join(shell === "powershell" ? (process.env.USERPROFILE ?? os.homedir()) : os.homedir(), "Desktop"),
          )
          expect(requests[0]?.always).toEqual([])
        }),
      )
    }),
  )
}

// V31 R2: inspect shell permission metadata without executing either payload.
const patch = `apply_patch <<'PATCH'
*** Begin Patch
*** Add File: index.html
+<!DOCTYPE html>
+<html lang="es"><head><title>Librería El Faro de Papel</title></head>
+<body><main>Libros</main></body></html>
*** End Patch
PATCH`
const python = `python3 - <<'PY'
from html.parser import HTMLParser
from pathlib import Path
class Check(HTMLParser):
    def __init__(self):
        super().__init__()
        self.stack = []
    def handle_endtag(self, tag):
        if tag in self.stack:
            i = len(self.stack) - 1 - self.stack[::-1].index(tag)
            del self.stack[i:]
        if tag == '/':
            print('</' + tag + '>')
parser = Check()
parser.feed(Path('index.html').read_text())
PY`

for (const command of [patch, python]) {
  it.live(`V31 heredoc permission: ${command.split("\n")[0]}`, () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({ config: { shell: "/bin/bash" } })
      yield* runIn(
        directory,
        Effect.gen(function* () {
          const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
          yield* fail({ command }, capture(requests, new Error("stop before execution")))
          expect(requests).toHaveLength(1)
          expect(requests[0]?.permission).toBe("bash")
          expect(requests[0]?.metadata.command).toBe(command)
          expect(requests[0]?.metadata.externalDirectories).toEqual([])
          expect(requests[0]?.metadata.directories).toEqual([])
          expect(requests[0]?.always).toEqual([])
        }),
      )
    }),
  )
}
