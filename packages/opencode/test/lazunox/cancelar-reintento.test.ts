// Cancelar mientras se espera para reintentar: se detiene al momento, lo dice y no se atribuye cambios que no hizo.
import { describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Effect, Fiber } from "effect"
import path from "path"
import { SessionStatus } from "../../src/session/status"
import { ShellBackground } from "../../src/tool/shell/background"
import { testEffect } from "../lib/effect"
import { raizSinServidor, reemplazos } from "./bucle-util"
import { aMedias, conGuion, orden, texto, type Paso } from "./guion-util"

const it = testEffect(LayerNode.compile(raizSinServidor, reemplazos))

/** Corre el turno, espera a `cuando`, hace `antes` y cancela. */
const cancelar = Effect.fnUntraced(function* (
  paso: Paso,
  cuando: "retry" | "herramienta",
  antes: (dir: string, sesion: string) => Effect.Effect<void> = () => Effect.void,
) {
  const g = yield* conGuion([paso])
  const estados = yield* SessionStatus.Service
  const turno = yield* g.prompt.loop({ sessionID: g.session.id }).pipe(Effect.forkChild)
  const llego = Effect.gen(function* () {
    if (cuando === "retry") return (yield* estados.get(g.session.id)).type === "retry"
    return (yield* g.estado()).herramientas.includes("completed")
  })
  while (!(yield* llego)) yield* Effect.sleep(20)
  yield* antes(g.dir, g.session.id)
  const inicio = Date.now()
  yield* g.prompt.cancel(g.session.id)
  const ms = Date.now() - inicio
  yield* Fiber.await(turno)
  return { ...(yield* g.estado()), ms, estado: (yield* estados.get(g.session.id)).type }
})

const escribir = (dir: string) =>
  Effect.promise(() => Bun.write(path.join(dir, "ajeno.txt"), "hola")).pipe(Effect.asVoid)

describe("cancelar durante la espera entre reintentos", () => {
  it.instance(
    "el mensaje queda cancelado, con el texto recibido, y no se vuelve a pedir nada",
    () =>
      Effect.gen(function* () {
        const r = yield* cancelar({ envia: texto("Parte uno"), corta: 200 }, "retry")
        expect(r.error?.name).toBe("MessageAbortedError")
        expect(r.cerrado).toBe(true)
        expect(r.textos).toEqual(["Parte uno"])
        expect(r.estado).toBe("idle")
        yield* Effect.sleep(3000)
        expect(r.peticiones).toBe(1)
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "una llamada que no llegó completa no retrasa la cancelación: nunca se ejecutó",
    () =>
      Effect.gen(function* () {
        const r = yield* cancelar({ envia: aMedias("call_1"), corta: 200 }, "retry")
        expect(r.herramientas).toEqual(["error"])
        expect(r.error?.name).toBe("MessageAbortedError")
        // Esperar a que acabara costaba 250 ms fijos.
        expect(r.ms).toBeLessThan(250)
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "lo que la persona edita durante la espera no se apunta como cambio del asistente",
    () =>
      Effect.gen(function* () {
        const r = yield* cancelar({ corta: 0 }, "retry", escribir)
        expect(r.parches).toEqual([])
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "con un comando en segundo plano en marcha se siguen buscando sus cambios",
    () =>
      Effect.gen(function* () {
        const r = yield* cancelar({ corta: 0 }, "retry", (dir, sessionID) =>
          Effect.gen(function* () {
            const job: ShellBackground.Job = {
              id: ShellBackground.newId(),
              sessionID,
              directory: dir,
              command: "falso",
              startedAt: Date.now(),
              file: path.join(dir, ".git", "falso.log"),
              written: 0,
              capped: false,
              readOffset: 0,
              running: true,
              code: null,
              finished: Promise.resolve(),
              kill: Effect.void,
            }
            ShellBackground.register(job)
            yield* escribir(dir)
          }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              for (const job of ShellBackground.all()) if (job.command === "falso") job.running = false
            }),
          ),
        )
        expect(r.parches).toEqual(["ajeno.txt"])
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "cancelar tras ejecutar una herramienta conserva su resultado y sus cambios",
    () =>
      Effect.gen(function* () {
        const r = yield* cancelar({ envia: orden("call_1", "echo hecho >> efecto.txt"), mudo: true }, "herramienta")
        expect(r.herramientas).toEqual(["completed"])
        expect(r.parches).toEqual(["efecto.txt"])
        expect(r.error?.name).toBe("MessageAbortedError")
        expect(r.estado).toBe("idle")
      }),
    { git: true },
    30_000,
  )
})
