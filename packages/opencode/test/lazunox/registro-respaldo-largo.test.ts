// El registro de efectos viaja como una parte separada del texto de respaldo. Verificar qué recibe
// el modelo al retomar, al pasar por dos compactaciones y al cambiar de pedido.
import { expect } from "bun:test"
import { Effect, Fiber } from "effect"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { SessionCompaction } from "../../src/session/compaction"
import { ResumenDegradado } from "../../src/session/resumen-degradado"
import { pollWithTimeout } from "../lib/effect"
import { reply } from "../lib/llm-server"
import { it } from "./bucle-util"
import { modelo, montar } from "./paradas-util"

for (const largo of [false, true]) {
  it.instance(
    `Un registro ${largo ? "recortado" : "breve"} conserva la acción interrumpida tras dos resúmenes de respaldo`,
    () =>
      Effect.gen(function* () {
        const x = yield* montar()
        const { id } = yield* x.nueva()
        yield* x.hecho(id, "Conserva DATO-ANTERIOR.")
        const acciones = reply()
        for (let i = 0; i < (largo ? 12 : 1); i++)
          acciones.toolAt(i, "bash", {
            command: `echo HECHA-${i}-${largo ? "x".repeat(560) : "corta"}`,
            description: "paso de prueba",
          })
        yield* x.llm.push(acciones)
        yield* x.llm.tool("bash", { command: "echo A-MEDIAS; sleep 30; echo LA-CORTADA", description: "último paso" })
        const bus = yield* EventV2Bridge.Service
        let salida = false
        const quitar = yield* bus.listen((evento) =>
          Effect.sync(() => {
            if (JSON.stringify(evento.data).includes("A-MEDIAS\\n")) salida = true
          }),
        )
        const fibra = yield* x.pide(id, "Continúa el lote PEDIDO-ORIGINAL.").pipe(Effect.forkChild)
        yield* pollWithTimeout(
          Effect.sync(() => salida || undefined),
          "el comando no llegó a imprimir la salida parcial",
          "15 seconds",
        ).pipe(Effect.ensuring(quitar))
        yield* x.prompt.cancel(id)
        yield* Fiber.await(fibra)
        const compactar = Effect.fnUntraced(function* (extra = "") {
          yield* x.llm.text("## Objective\n- Conserva DATO-ANTERIOR." + extra)
          yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: modelo, auto: false })
          yield* x.prompt.loop({ sessionID: id })
        })
        const entradas = x.llm.hits.pipe(Effect.map((hits) => hits.map((h) => JSON.stringify(h.body.messages))))
        yield* compactar(largo ? "y".repeat(3600) + "FIN-DEL-CONTEXTO" : "")
        expect((yield* entradas).at(-1)).not.toContain("LA-CORTADA")
        // El contexto previo y los pedidos intermedios no caben juntos en el texto del respaldo.
        if (largo) {
          for (let i = 0; i < 12; i++) yield* x.hecho(id, `Detalle ${i}: ${"z".repeat(620)}`)
        }
        yield* x.llm.reset
        for (const paso of ["UNO", "DOS"]) {
          yield* x.llm.push(
            reply()
              .tool("bash", { command: `echo NUEVO-${paso}`, description: "paso" })
              .usage({ input: 99_000, output: 50 }),
          )
          // El primer resumen y el reintento llegan vacíos. El motor tiene que construir su propio respaldo.
          yield* x.llm.text("")
          yield* x.llm.text("")
        }
        yield* x.llm.text("Lote terminado.")
        yield* x.pide(id, "Retoma la tarea que detuve.")
        const solicitudes = yield* entradas
        const resumenes = (yield* x.sessions.messages({ sessionID: id })).filter(
          (m) =>
            m.info.role === "assistant" &&
            m.info.summary &&
            m.parts.some((p) => p.type === "text" && p.metadata?.lazunox_resumen === ResumenDegradado.MARCA_DEGRADADO),
        )
        const notas = resumenes.map((m) =>
          m.parts.flatMap((p) => (p.type === "text" && p.metadata?.[ResumenDegradado.EJECUTADO] ? [p.text] : [])),
        )
        yield* x.hecho(id, "Dime el color de ORDEN-NUEVA.")
        const otra = (yield* entradas).at(-1)!
        yield* compactar()
        yield* x.hecho(id, "Ahora pregunta por OTRA-DISTINTA.")
        const despues = (yield* entradas).at(-1)!
        const cuerpos = resumenes.flatMap((m) =>
          m.parts.flatMap((p) => (p.type === "text" && !p.synthetic ? [p.text] : [])),
        )
        // El primer resumen automático sí recibió el contexto largo. Su texto se recortó y el
        // registro separado no quedó sujeto al mismo tope, ni siquiera en el segundo resumen.
        if (largo) {
          expect(solicitudes[1]).toContain("FIN-DEL-CONTEXTO")
          expect(cuerpos).toHaveLength(2)
          for (const cuerpo of cuerpos) {
            expect(cuerpo).not.toContain("FIN-DEL-CONTEXTO")
            expect(cuerpo.length).toBeLessThanOrEqual(ResumenDegradado.MAX_CARACTERES)
            expect(cuerpo.length + notas[0]![0]!.length).toBeGreaterThan(ResumenDegradado.MAX_CARACTERES)
          }
        }
        expect(solicitudes).toHaveLength(7)
        expect(notas).toHaveLength(2)
        for (const nota of notas) {
          expect(nota).toHaveLength(1)
          expect(nota[0]!.includes("Faltan ")).toBe(largo)
        }
        expect(notas[0]).toEqual(notas[1])
        for (const i of [0, 3, 6]) {
          const t = solicitudes[i]!
          expect(t.match(/LA-CORTADA/g)).toHaveLength(1)
          expect(t).toContain("PEDIDO-ORIGINAL")
          expect(t).toMatch(/Se cortó.*comprueba.*echo LA-CORTADA → A-MEDIAS/)
        }
        // Hasta la compactación siguiente, el registro puede seguir en el historial. No se vuelve a copiar.
        expect(otra).toContain("ORDEN-NUEVA")
        expect(otra.match(/LA-CORTADA/g)?.length ?? 0).toBeLessThanOrEqual(1)
        expect(despues).toContain("OTRA-DISTINTA")
        expect(despues).not.toContain("LA-CORTADA")
        expect(despues).not.toContain("lo que se alcanzó a ejecutar")
      }),
    45_000,
  )
}
