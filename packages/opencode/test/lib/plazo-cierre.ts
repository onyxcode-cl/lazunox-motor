import { Clock, Duration, Effect } from "effect"

/** El plazo del cierre (250 ms) vence cuando lo decide la prueba. Las demás esperas usan el reloj de verdad. */
export const plazoDelCierre = Effect.gen(function* () {
  const real = yield* Clock.Clock
  const abiertos = new Set<() => void>()
  const reloj: Clock.Clock = Object.assign(Object.create(real), {
    sleep: (duracion: Duration.Duration) =>
      Duration.toMillis(duracion) !== 250
        ? real.sleep(duracion)
        : Effect.callback<void>((seguir) => {
            const vencer = () => seguir(Effect.void)
            abiertos.add(vencer)
            return Effect.sync(() => void abiertos.delete(vencer))
          }),
  })
  return {
    abiertos: () => abiertos.size,
    vencer: () => abiertos.forEach((vencer) => vencer()),
    con: Effect.provideService(Clock.Clock, reloj),
  }
})
