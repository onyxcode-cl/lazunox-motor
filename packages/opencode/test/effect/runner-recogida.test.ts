// Lazunox: tras Detener, nada nuevo empieza hasta que lo detenido termina de recoger, aunque el corredor ya se vea libre.
import { describe, expect } from "bun:test"
import { Deferred, Effect, Fiber, Scope } from "effect"
import { Runner } from "../../src/effect/runner"
import { it } from "../lib/effect"

const ceder = Effect.forEach(Array.from({ length: 100 }), () => Effect.yieldNow, { discard: true })

/** Un trabajo detenido cuya recogida sigue retenida. */
const recogiendo = Effect.gen(function* () {
  const runner = Runner.make<string>(yield* Scope.Scope, { onInterrupt: Effect.succeed("detenido") })
  const orden: string[] = []
  const anotar = (texto: string) => Effect.sync(() => void orden.push(texto))
  const empezado = yield* Deferred.make<void>()
  const recoge = yield* Deferred.make<void>()
  const puerta = yield* Deferred.make<void>()
  const trabajo = Deferred.succeed(empezado, undefined).pipe(
    Effect.andThen(Effect.never),
    Effect.onInterrupt(() =>
      Deferred.succeed(recoge, undefined).pipe(Effect.andThen(Deferred.await(puerta)), Effect.andThen(anotar("recogido"))),
    ),
  )
  const pedir = (id: string) =>
    Effect.gen(function* () {
      const envio = yield* runner
        .ensureRunning(anotar(id).pipe(Effect.as(id)), { id, stops: runner.stops })
        .pipe(Effect.forkChild)
      yield* ceder
      return envio
    })
  const detener = Effect.gen(function* () {
    runner.stop()
    const parada = yield* runner.cancelStopped.pipe(Effect.forkChild)
    yield* ceder
    return parada
  })
  return { runner, orden, anotar, trabajo, empezado, recoge, soltar: Deferred.succeed(puerta, undefined), pedir, detener }
})

describe("Runner: recogida tras detener", () => {
  it.live(
    "un turno nuevo espera a que termine de recoger el detenido",
    Effect.gen(function* () {
      const s = yield* recogiendo
      const primero = yield* s.runner.ensureRunning(s.trabajo, { id: "a", stops: 0 }).pipe(Effect.forkChild)
      yield* Deferred.await(s.empezado)
      const parada = yield* s.detener
      yield* Deferred.await(s.recoge)
      const nuevo = yield* s.pedir("b")
      expect(s.orden).toEqual([])
      yield* s.soltar
      expect(yield* Fiber.join(nuevo)).toBe("b")
      expect(yield* Fiber.join(primero)).toBe("detenido")
      yield* Fiber.join(parada)
      expect(s.orden).toEqual(["recogido", "b"])
      expect(s.runner.busy).toBe(false)
    }),
  )

  it.live(
    "una orden manual también espera, y a la orden detenida la espera el turno",
    Effect.gen(function* () {
      const s = yield* recogiendo
      yield* s.runner.startShell(s.trabajo).pipe(Effect.forkChild)
      yield* Deferred.await(s.empezado)
      yield* s.detener
      yield* Deferred.await(s.recoge)
      const orden = yield* s.runner.startShell(s.anotar("orden").pipe(Effect.as("orden"))).pipe(Effect.forkChild)
      yield* ceder
      const turno = yield* s.pedir("b")
      expect(s.orden).toEqual([])
      yield* s.soltar
      expect(yield* Fiber.join(orden)).toBe("orden")
      expect(yield* Fiber.join(turno)).toBe("b")
      expect(s.orden).toEqual(["recogido", "orden", "b"])
    }),
  )

  it.live(
    "detener también al que esperaba no deja pasar al siguiente ni da por terminada la parada",
    Effect.gen(function* () {
      const s = yield* recogiendo
      yield* s.runner.ensureRunning(s.trabajo, { id: "a", stops: 0 }).pipe(Effect.forkChild)
      yield* Deferred.await(s.empezado)
      yield* s.detener
      yield* Deferred.await(s.recoge)
      const segundo = yield* s.pedir("b")
      const parada = yield* s.detener
      const tercero = yield* s.pedir("c")
      expect(s.orden).toEqual([])
      expect(parada.pollUnsafe()).toBeUndefined()
      yield* s.soltar
      expect(yield* Fiber.join(segundo)).toBe("detenido")
      expect(yield* Fiber.join(tercero)).toBe("c")
      yield* Fiber.join(parada)
      expect(s.orden).toEqual(["recogido", "c"])
    }),
  )

  it.live(
    "otra sesión avanza mientras tanto",
    Effect.gen(function* () {
      const s = yield* recogiendo
      const otra = yield* recogiendo
      yield* s.runner.ensureRunning(s.trabajo, { id: "a", stops: 0 }).pipe(Effect.forkChild)
      yield* Deferred.await(s.empezado)
      yield* s.detener
      expect(yield* Fiber.join(yield* otra.pedir("b"))).toBe("b")
      yield* s.soltar
    }),
  )
})
