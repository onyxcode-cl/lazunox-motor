import { rmSync } from "node:fs"

/** Carpetas temporales vivas de ESTE proceso de pruebas. Cada una sale de aquí cuando su prueba la borra. */
export const temporales = new Set<string>()

/** Al interrumpir la tanda (Ctrl+C, un tope de tiempo) no corren los cierres de las pruebas: se borra solo lo registrado aquí. */
export function borrarAlInterrumpir() {
  for (const [senal, codigo] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)
    process.once(senal, () => {
      for (const dir of temporales) rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
      process.exit(codigo)
    })
}
