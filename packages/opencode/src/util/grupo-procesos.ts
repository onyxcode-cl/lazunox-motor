import { Effect, Result } from "effect"

const PLAZO_MS = 3_000
const PASO_MS = 50
/** SIGKILL no se puede ignorar, pero el proceso tarda un instante en desaparecer. */
const CIERRE_MS = 500

/** Señala al grupo entero y dice si aún existe. Solo ESRCH es «no queda nadie»: macOS da EPERM con procesos ya muertos sin recoger. */
const existe = (pid: number, senal: NodeJS.Signals | 0) => {
  const r = Result.try(() => process.kill(-pid, senal))
  return Result.isSuccess(r) || (r.failure as NodeJS.ErrnoException).code !== "ESRCH"
}

const vacio = Effect.fnUntraced(function* (pid: number, plazo: number, paso: number) {
  for (let ms = 0; ms < plazo && existe(pid, 0); ms += paso) yield* Effect.sleep(paso)
  return !existe(pid, 0)
})

/**
 * Espera a que acabe el grupo de una orden que ya recibió SIGTERM y, si alguien lo ignora, lo cierra con SIGKILL. El lanzador da la orden por
 * cerrada cuando la shell muere y nadie retiene su salida: un descendiente que la soltó le pasa inadvertido.
 */
export const terminarGrupo = Effect.fnUntraced(function* (pid: number) {
  if (process.platform === "win32" || (yield* vacio(pid, PLAZO_MS, PASO_MS))) return
  if (existe(pid, "SIGKILL")) yield* vacio(pid, CIERRE_MS, 5)
})
