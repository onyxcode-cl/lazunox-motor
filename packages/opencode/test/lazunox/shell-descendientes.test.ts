import { afterEach, describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Effect, Fiber, Layer } from "effect"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Truncate } from "@/tool/truncate"
import { Agent } from "../../src/agent/agent"
import { Plugin } from "../../src/plugin"
import { MessageID, SessionID } from "../../src/session/schema"
import { ShellTool, ShellWaitTool } from "../../src/tool/shell"
import { provideInstance, testInstanceStoreLayer, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

// Lazunox: un descendiente que ignora SIGTERM y soltó la salida sobrevivía a la shell. Al soltarla, el lanzador da la orden por cerrada y no
// llega a insistir con SIGKILL.
const it = testEffect(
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
    ),
    testInstanceStoreLayer,
  ),
)

const lanzados: number[] = []
const vivo = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
afterEach(() => {
  for (const pid of lanzados.splice(0)) if (vivo(pid)) process.kill(pid, "SIGKILL")
})

const contexto = (abort: AbortSignal = AbortSignal.any([])) => ({
  sessionID: SessionID.make("ses_descendientes"),
  messageID: MessageID.make("msg_test"),
  callID: "",
  agent: "build",
  abort,
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
})

/** Descendiente que apunta su pid y sigue sin usar la salida de la orden. `sordo`: además ignora SIGTERM, y sus hijos con él. */
const descendiente = (archivo: string, sordo: boolean) =>
  `sh -c '${sordo ? 'trap "" TERM; ' : ""}echo $$ > "${archivo}"; while :; do sleep 0.1; done' >/dev/null 2>&1 </dev/null &`

/** Una carpeta de instancia por prueba: al cerrarla el motor detiene sus órdenes, y eso no debe pisar a otra. */
const enCarpeta = <A, E, R>(prueba: (s: Effect.Success<ReturnType<typeof preparar>>) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    return yield* preparar(dir).pipe(Effect.flatMap(prueba), provideInstance(dir))
  })
const preparar = Effect.fnUntraced(function* (dir: string) {
  const archivo = path.join(dir, "pid")
  return {
    archivo,
    shell: yield* (yield* ShellTool).init(),
    espera: yield* (yield* ShellWaitTool).init(),
    /** Espera al pid ya escrito: hasta entonces no hay nada que comprobar. */
    pid: Effect.promise(async () => {
      while (!existsSync(archivo) || !readFileSync(archivo, "utf8").endsWith("\n")) await Bun.sleep(10)
      const pid = Number(readFileSync(archivo, "utf8"))
      lanzados.push(pid)
      return pid
    }),
  }
})

describe.skipIf(process.platform === "win32")("bash cierra a los descendientes que ignoran SIGTERM", () => {
  for (const sordo of [true, false])
    it.live(`al detener: ${sordo ? "ignora SIGTERM" : "atiende SIGTERM"}`, () =>
      enCarpeta((s) =>
        Effect.gen(function* () {
          const control = new AbortController()
          const fibra = yield* s.shell
            .execute({ command: `${descendiente(s.archivo, sordo)} sleep 60` }, contexto(control.signal))
            .pipe(Effect.forkScoped)
          const pid = yield* s.pid
          expect(vivo(pid)).toBe(true)
          control.abort()
          const salida = yield* Fiber.join(fibra)
          expect(salida.output).toContain("User aborted the command")
          expect(vivo(pid)).toBe(false)
        }),
      ),
    )

  it.live("al vencer el plazo", () =>
    enCarpeta((s) =>
      Effect.gen(function* () {
        const salida = yield* s.shell.execute(
          { command: `${descendiente(s.archivo, true)} sleep 60`, timeout: 1500 },
          contexto(),
        )
        expect(salida.output).toContain("exceeding timeout 1500 ms")
        expect(vivo(yield* s.pid)).toBe(false)
      }),
    ),
  )

  it.live("en segundo plano, con terminate", () =>
    enCarpeta((s) =>
      Effect.gen(function* () {
        const r = yield* s.shell.execute(
          { command: `${descendiente(s.archivo, true)} sleep 60`, background: true, yield_ms: 1000 },
          contexto(),
        )
        const id = /shell_id=(sh_\w+)/.exec(r.output)?.[1]
        const pid = yield* s.pid
        expect(vivo(pid)).toBe(true)
        yield* s.espera.execute({ shell_id: id!, terminate: true }, contexto())
        expect(vivo(pid)).toBe(false)
      }),
    ),
  )

  it.live("en segundo plano, al terminar sola", () =>
    enCarpeta((s) =>
      Effect.gen(function* () {
        const r = yield* s.shell.execute(
          { command: `${descendiente(s.archivo, true)} sleep 0.3`, background: true, yield_ms: 5000 },
          contexto(),
        )
        expect(r.output).toContain("terminó con código 0")
        const pid = yield* s.pid
        // La respuesta no espera a la limpieza: el plazo es el que se da al grupo, con margen.
        yield* Effect.promise(async () => {
          for (const t0 = Date.now(); vivo(pid) && Date.now() - t0 < 6000; ) await Bun.sleep(50)
        })
        expect(vivo(pid)).toBe(false)
      }),
    ),
  )

  it.live("una orden normal que termina bien conserva lo que dejó en marcha", () =>
    enCarpeta((s) =>
      Effect.gen(function* () {
        yield* s.shell.execute({ command: `${descendiente(s.archivo, true)} sleep 0.3` }, contexto())
        expect(vivo(yield* s.pid)).toBe(true)
      }),
    ),
  )
})
