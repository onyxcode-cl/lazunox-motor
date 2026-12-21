import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { describe, expect } from "bun:test"
import { Cause, Effect, Exit, Fiber, Layer } from "effect"
import path from "node:path"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ShellTool } from "@/tool/shell"
import type { Tool } from "@/tool/tool"
import { Truncate } from "@/tool/truncate"
import { MessageID, SessionID } from "@/session/schema"
import { provideInstance, testInstanceStoreLayer, tmpdirScoped } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(
    LayerNode.compile(
      LayerNode.group([
        Permission.node,
        Plugin.node,
        Agent.node,
        Config.node,
        CrossSpawnSpawner.node,
        FSUtil.node,
        Truncate.node,
        RuntimeFlags.node,
      ]),
    ),
    testInstanceStoreLayer,
  ),
)

describe.skipIf(process.platform === "win32")("V29 R7: shell y Permission reales, tarjeta única", () => {
  for (const capas of ["0", "1"]) {
    for (const origen of ["usuario", "agente"] as const) {
      for (const caso of ["external_directory", "read", "nested"] as const) {
        for (const decision of caso === "nested"
          ? (["deny"] as const)
          : (["deny", "reject", "once", "allow"] as const)) {
          it.live(`${origen}, capas=${capas}, ${caso}: ${decision}`, () =>
            Effect.gen(function* () {
              const previous = process.env.LAZUNOX_PERMISOS_CAPAS
              process.env.LAZUNOX_PERMISOS_CAPAS = capas
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  if (previous === undefined) delete process.env.LAZUNOX_PERMISOS_CAPAS
                  else process.env.LAZUNOX_PERMISOS_CAPAS = previous
                }),
              )
              const outside = yield* tmpdirScoped()
              const action = decision === "reject" || decision === "once" ? "ask" : decision
              const rules: NonNullable<ConfigV1.Info["permission"]> =
                caso === "external_directory"
                  ? { external_directory: { [outside + "/*"]: action } }
                  : caso === "read"
                    ? { read: { "*.env": action } }
                    : { bash: { "*": "allow" as const, "rm *": "deny" as const } }
              const directory = yield* tmpdirScoped({
                git: true,
                config: {
                  shell: "/bin/bash",
                  permission: { "*": "allow", ...(origen === "usuario" ? rules : {}) },
                  ...(origen === "agente" ? { agent: { build: { permission: rules } } } : {}),
                },
              })
              yield* provideInstance(directory)(
                Effect.gen(function* () {
                  const agents = yield* Agent.Service
                  const agent = yield* agents.get("build")
                  const permission = yield* Permission.Service
                  const shell = yield* ShellTool
                  const tool = yield* shell.init()
                  const marker = path.join(caso === "external_directory" ? outside : directory, "marca.txt")
                  yield* Effect.promise(() => Bun.write(path.join(directory, ".env"), "SECRETO_R7"))
                  if (caso === "nested") yield* Effect.promise(() => Bun.write(marker, "CONSERVAR"))
                  const requests: Parameters<Tool.Context["ask"]>[0][] = []
                  const fiber = yield* tool
                    .execute(
                      {
                        command:
                          caso === "external_directory"
                            ? `printf ejecutado > '${marker}'`
                            : caso === "read"
                              ? "cat .env > marca.txt"
                              : "bash -c 'rm marca.txt'",
                      },
                      {
                        sessionID: SessionID.make("ses_r7_shell"),
                        messageID: MessageID.make("msg_r7_shell"),
                        callID: "call_r7",
                        agent: "build",
                        abort: AbortSignal.any([]),
                        messages: [],
                        metadata: () => Effect.void,
                        ask: (request) => {
                          requests.push(request)
                          const efectivo = Permission.efectivo({ agent, directory })
                          return permission
                            .ask({
                              ...request,
                              sessionID: SessionID.make("ses_r7_shell"),
                              ruleset: efectivo.ruleset,
                              efectivo,
                            })
                            .pipe(Effect.orDie)
                        },
                      },
                    )
                    .pipe(Effect.exit, Effect.forkChild)
                  if (decision === "reject" || decision === "once") {
                    const pending = yield* pollWithTimeout(
                      permission.list().pipe(Effect.map((list) => (list.length ? list : undefined))),
                      "el acceso debía preguntar en la tarjeta bash",
                    )
                    expect(pending).toHaveLength(1)
                    expect(pending[0]!.permission).toBe("bash")
                    expect(fiber.pollUnsafe()).toBeUndefined()
                    expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
                    yield* permission.reply({ requestID: pending[0]!.id, reply: decision })
                  }
                  const result = yield* Fiber.join(fiber).pipe(Effect.timeout("5 seconds"))
                  expect(requests).toHaveLength(1)
                  expect(requests[0]!.permission).toBe("bash")
                  if (caso === "external_directory") {
                    expect(requests[0]!.metadata.externalDirectories).toContain(outside)
                    expect(requests[0]!.metadata.patterns).toContain(outside + "/*")
                  }
                  if (caso === "read") expect(requests[0]!.metadata.readPatterns).toContain(".env")
                  if (caso === "nested") expect(requests[0]!.patterns).toContain("rm marca.txt")
                  expect(yield* permission.list()).toEqual([])
                  if (decision === "deny" || decision === "reject") {
                    expect(Exit.isFailure(result)).toBe(true)
                    if (Exit.isFailure(result))
                      expect(Cause.squash(result.cause)).toBeInstanceOf(
                        decision === "deny" ? PermissionV1.DeniedError : PermissionV1.CorrectedError,
                      )
                    expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(caso === "nested")
                    if (caso === "nested")
                      expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("CONSERVAR")
                    return
                  }
                  expect(Exit.isSuccess(result)).toBe(true)
                  if (Exit.isSuccess(result)) expect(result.value.metadata.exit).toBe(0)
                  expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe(
                    caso === "read" ? "SECRETO_R7" : "ejecutado",
                  )
                }),
              )
            }),
          )
        }
      }
    }
  }
})
