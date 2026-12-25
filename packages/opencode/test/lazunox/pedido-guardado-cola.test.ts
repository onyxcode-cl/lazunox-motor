// La fila de envíos de una sesión: nadie prepara ni escribe un pedido mientras el anterior siga ocupado, venza lo que venza.
import { describe, expect } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { PedidoGuardado } from "@/session/pedido-guardado"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)

const preparar = Effect.fnUntraced(function* () {
  const enOrden = PedidoGuardado.cola()
  const pasos: string[] = []
  const ocupados = new Map<string, number>()
  const solapes: string[] = []
  /** Un envío que no termina hasta que se abre su puerta. */
  const enviar = Effect.fnUntraced(function* (quien: string, clave = "uno", fin: Effect.Effect<void> = Effect.void) {
    const puerta = yield* Deferred.make<void>()
    const fibra = yield* enOrden(
      clave,
      Effect.gen(function* () {
        pasos.push(quien)
        ocupados.set(clave, (ocupados.get(clave) ?? 0) + 1)
        if (ocupados.get(clave) !== 1) solapes.push(quien)
        yield* Deferred.await(puerta)
        yield* fin
      }).pipe(Effect.ensuring(Effect.sync(() => ocupados.set(clave, (ocupados.get(clave) ?? 0) - 1)))),
    ).pipe(Effect.forkChild({ startImmediately: true }))
    return { fibra, abrir: Deferred.succeed(puerta, undefined) }
  })
  return { enviar, pasos, solapes, enOrden }
})
const motivo = (exit: Exit.Exit<unknown, never>) => (Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined)

describe("fila de envíos", () => {
  it.effect("si vence la espera, el que espera se rechaza y el que ocupa el puesto lo conserva", () =>
    Effect.gen(function* () {
      const { enviar, pasos, solapes } = yield* preparar()
      const a = yield* enviar("A")
      const b = yield* enviar("B")
      const c = yield* enviar("C")
      yield* TestClock.adjust(PedidoGuardado.PLAZO_ANTERIOR + 500)
      expect(pasos).toEqual(["A"])
      for (const espera of [b, c]) {
        const error = motivo(yield* Fiber.await(espera.fibra))
        expect(error).toBeInstanceOf(PedidoGuardado.NoGuardadoError)
        expect(error).toMatchObject({ status: 503 })
      }
      // A sigue dentro: quien llega ahora también espera, aunque la fila se haya vaciado detrás.
      const d = yield* enviar("D")
      yield* TestClock.adjust(1000)
      expect(pasos).toEqual(["A"])
      yield* a.abrir
      yield* d.abrir
      yield* Fiber.join(d.fibra)
      expect(pasos).toEqual(["A", "D"])
      expect(solapes).toEqual([])
    }),
  )

  it.effect("los vencimientos encadenados cuentan desde la llegada de cada uno", () =>
    Effect.gen(function* () {
      const { enviar, pasos, solapes } = yield* preparar()
      const a = yield* enviar("A")
      const b = yield* enviar("B")
      yield* TestClock.adjust(30_000)
      const c = yield* enviar("C")
      yield* TestClock.adjust(20_000)
      expect(motivo(yield* Fiber.await(b.fibra))).toBeInstanceOf(PedidoGuardado.NoGuardadoError)
      expect(pasos).toEqual(["A"])
      yield* a.abrir
      yield* c.abrir
      yield* Fiber.join(c.fibra)
      expect(pasos).toEqual(["A", "C"])
      expect(solapes).toEqual([])
    }),
  )

  it.effect("otra sesión avanza aunque esta siga ocupada", () =>
    Effect.gen(function* () {
      const { enviar, pasos } = yield* preparar()
      yield* enviar("A")
      yield* enviar("B")
      const otra = yield* enviar("X", "dos")
      yield* otra.abrir
      yield* Fiber.join(otra.fibra)
      expect(pasos).toEqual(["A", "X"])
    }),
  )

  it.effect("conserva el orden de llegada con varios en espera y uno cancelado en medio", () =>
    Effect.gen(function* () {
      const { enviar, pasos, solapes } = yield* preparar()
      const [a, b, c, d] = [yield* enviar("A"), yield* enviar("B"), yield* enviar("C"), yield* enviar("D")]
      yield* Fiber.interrupt(c.fibra)
      for (const envio of [d, b, a]) yield* envio.abrir
      yield* Fiber.join(d.fibra)
      expect(pasos).toEqual(["A", "B", "D"])
      expect(solapes).toEqual([])
    }),
  )

  for (const [nombre, fin] of [
    ["falla por un defecto", Effect.die("roto")],
    ["se interrumpe a sí mismo", Effect.interrupt],
  ] as const) {
    it.effect(`si el primero ${nombre}, sigue el siguiente`, () =>
      Effect.gen(function* () {
        const { enviar, pasos, solapes } = yield* preparar()
        const a = yield* enviar("A", "uno", fin)
        const b = yield* enviar("B")
        yield* a.abrir
        expect(Exit.isFailure(yield* Fiber.await(a.fibra))).toBe(true)
        yield* b.abrir
        yield* Fiber.join(b.fibra)
        expect(pasos).toEqual(["A", "B"])
        expect(solapes).toEqual([])
      }),
    )
  }

  it.effect("al cancelar al que ocupa el puesto, el siguiente espera a que termine de recoger", () =>
    Effect.gen(function* () {
      const { enOrden } = yield* preparar()
      const recoger = yield* Deferred.make<void>()
      const pasos: string[] = []
      const a = yield* enOrden(
        "uno",
        Effect.never.pipe(
          Effect.ensuring(Deferred.await(recoger).pipe(Effect.andThen(Effect.sync(() => pasos.push("A recogido"))))),
        ),
      ).pipe(Effect.forkChild({ startImmediately: true }))
      const b = yield* enOrden("uno", Effect.sync(() => pasos.push("B"))).pipe(Effect.forkChild({ startImmediately: true }))
      const corte = yield* Fiber.interrupt(a).pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust(1000)
      expect(pasos).toEqual([])
      yield* Deferred.succeed(recoger, undefined)
      yield* Fiber.join(corte)
      yield* Fiber.join(b)
      expect(pasos).toEqual(["A recogido", "B"])
    }),
  )

  it.effect("no deja nada en memoria cuando la fila se vacía", () =>
    Effect.gen(function* () {
      const filas = new Map<string, Deferred.Deferred<void>[]>()
      const enOrden = PedidoGuardado.cola(1000, filas)
      const a = yield* enOrden("uno", Effect.never).pipe(Effect.forkChild({ startImmediately: true }))
      const b = yield* enOrden("uno", Effect.void).pipe(Effect.forkChild({ startImmediately: true }))
      const c = yield* enOrden("uno", Effect.void).pipe(Effect.forkChild({ startImmediately: true }))
      expect(filas.get("uno")).toHaveLength(3)
      yield* Fiber.interrupt(b)
      yield* TestClock.adjust(1000)
      yield* Fiber.await(c)
      expect(filas.get("uno")).toHaveLength(1)
      yield* Fiber.interrupt(a)
      expect(filas.size).toBe(0)
    }),
  )
})
