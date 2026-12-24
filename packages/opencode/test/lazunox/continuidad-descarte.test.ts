// Tras compactar solas varias veces, lo antiguo tiene que salir de verdad del envío y lo que pidió la persona tiene que seguir.
import { expect } from "bun:test"
import { Effect } from "effect"
import { reply } from "../lib/llm-server"
import { it, sesionConPeticion, useServerConfig } from "./bucle-util"

const RESUMEN = "## Objetivo\nPreparar la guía.\n\n## Hecho\nVarias salas.\n\n## Siguiente\nContinuar."
const esResumen = (cuerpo: unknown) => {
  const { tools } = cuerpo as { tools?: unknown[] }
  return !tools?.length
}
/** Unas 10.000 fichas de texto que no se repite: caben pocas en la parte reciente que se conserva. */
const sala = (n: number) =>
  `SALA-${n} ` + Array.from({ length: 1500 }, (_, k) => `pieza ${n}-${k} ${(k * 7919 + n).toString(36)}`).join(", ")

it.instance(
  "dos compactaciones con un resumen que olvida todo: sale lo antiguo, quedan las condiciones y sus cambios",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const pedidos = [
        "Prepara la guía del museo. Nunca menciones los precios. Escribe las fechas como 2026-03-01.",
        "Redacta la sala de cerámica.",
        "Desde ahora escribe las fechas como 1 de marzo de 2026.",
        "Redacta el patio.",
        "Redacta la tienda.",
        "Cierra con los horarios.",
      ]
      const { prompt, session } = yield* sesionConPeticion(pedidos[0])
      for (const [i, texto] of pedidos.entries()) {
        if (i)
          yield* prompt.prompt({
            sessionID: session.id,
            agent: "build",
            noReply: true,
            parts: [{ type: "text", text: texto }],
          })
        // Los pedidos 2 y 4 dejan el contexto lleno.
        const llena = i === 1 || i === 3
        yield* llm.pushMatch(
          (hit) => !esResumen(hit.body),
          reply()
            .text(sala(i + 1))
            .usage({ input: llena ? 95_000 : 1_000, output: 10 })
            .stop(),
        )
        yield* llm.pushMatch(
          (hit) => esResumen(hit.body),
          reply().text(RESUMEN).usage({ input: 1_000, output: 10 }).stop(),
        )
        yield* prompt.loop({ sessionID: session.id })
      }
      const enviados = yield* llm.inputs
      expect(enviados.filter(esResumen).length).toBeGreaterThanOrEqual(2)
      const ultimo = JSON.stringify(enviados.filter((x) => !esResumen(x)).at(-1)!.messages)
      const salas = [1, 2, 3, 4, 5].filter((n) => ultimo.includes(`SALA-${n} `))
      expect(salas).not.toContain(1)
      expect(salas).not.toContain(2)
      expect(salas).toContain(5)
      // La palabra de la persona sigue entera y en orden, aunque el resumen no la mencione.
      const lugar = pedidos.map((p) => ultimo.indexOf(p))
      expect(lugar.every((x) => x >= 0)).toBe(true)
      expect(lugar).toEqual(lugar.toSorted((a, b) => a - b))
    }),
  { git: true },
  60_000,
)
