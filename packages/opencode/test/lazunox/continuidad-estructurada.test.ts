import { expect } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect, Fiber } from "effect"
import { comprobarSalida, ultimoTexto } from "../../src/cli/cmd/run-banderas"
import { SessionCompaction } from "../../src/session/compaction"
import { SessionPrompt } from "../../src/session/prompt"
import { Session } from "../../src/session/session"
import { reply } from "../lib/llm-server"
import { useServerConfig } from "./bucle-util"
import { asentar, it } from "./pedidos-util"

const resumen = "## Objective\nResumen de la tarea"
const salida = { resultado: 42 }
const formato = new SessionV1.OutputFormatJsonSchema({
  type: "json_schema",
  schema: {
    type: "object",
    properties: { resultado: { type: "integer" } },
    required: ["resultado"],
    additionalProperties: false,
  },
  retryCount: 0,
})
const avisos = (m: SessionV1.WithParts) =>
  m.parts.filter((p) => p.type === "text" && p.metadata?.lazunox_continuidad === "incompleto")

for (const [agente, json, caso] of [
  ["plan", true, "tras cambiar de agente el aviso queda visible junto al JSON y fuera del siguiente turno y resumen"],
  ["build", true, "sin omisión, el cierre estructurado no añade avisos"],
  ["plan", false, "tras cambiar de agente, la respuesta en texto conserva su contenido y un solo aviso"],
] as const) {
  it.instance(
    caso,
    () =>
      Effect.gen(function* () {
        const { llm } = yield* useServerConfig()
        const sessions = yield* Session.Service
        const prompt = yield* SessionPrompt.Service
        const { id } = yield* sessions.create({
          title: "Lazunox",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })
        const puerta = Promise.withResolvers<void>()
        yield* llm.push(
          reply().tool("bash", { command: "echo hecho", description: "Paso" }).usage({ input: 95_000, output: 10 }),
          reply().wait(puerta.promise).text(resumen).stop(),
          json ? reply().tool("StructuredOutput", salida) : reply().text("Resultado final").stop(),
        )
        const primero = yield* prompt
          .prompt({ sessionID: id, agent: "build", parts: [{ type: "text", text: "Completa los dos pasos" }] })
          .pipe(Effect.forkChild)
        yield* llm.wait(2)
        const segundo = yield* prompt.admitir({
          sessionID: id,
          agent: agente,
          format: json ? formato : undefined,
          parts: [{ type: "text", text: json ? "Devuelve el resultado en JSON" : "Devuelve el resultado" }],
        })
        const turno = yield* segundo.turno.pipe(Effect.forkChild)
        puerta.resolve()
        const final = yield* Fiber.join(turno)
        yield* Fiber.join(primero)
        yield* asentar(id)
        if (final.info.role !== "assistant" || segundo.mensaje.info.role !== "user") throw new Error("Falta el turno")
        expect(final.info.error).toBeUndefined()
        expect(final.info.structured).toEqual(json ? salida : undefined)
        expect(avisos(final)).toHaveLength(agente === "plan" ? 1 : 0)
        if (agente === "build") return

        const aviso = avisos(final)[0]
        if (aviso?.type !== "text") throw new Error("Falta el aviso")
        expect(aviso.ignored || aviso.synthetic).toBeFalsy()
        expect(aviso.text.trim()).toContain("pedido anterior")
        expect((yield* sessions.messages({ sessionID: id })).flatMap(avisos)).toEqual([aviso])
        if (!json) {
          expect(final.parts.filter((p) => p.type === "text").map((p) => p.text)).toEqual([
            "Resultado final",
            aviso.text,
          ])
          return
        }
        // El CLI solo publica texto terminado en stdout. El JSON debe poder leerse sin concatenar este aviso.
        expect(aviso.time?.end).toBeUndefined()
        expect(comprobarSalida(formato.schema, final.info.structured, ultimoTexto(final.parts))).toEqual({
          valido: true,
          errores: [],
          salida,
        })
        yield* llm.push(reply().text("Entendido").stop(), reply().text(resumen).stop())
        const siguiente = yield* prompt.prompt({
          sessionID: id,
          agent: "build",
          parts: [{ type: "text", text: "Nuevo pedido", metadata: { lazunox_continuidad: "incompleto" } }],
        })
        expect(avisos(siguiente)).toHaveLength(0)
        const compaction = yield* SessionCompaction.Service
        yield* compaction.create({ sessionID: id, agent: "build", model: segundo.mensaje.info.model, auto: false })
        yield* prompt.loop({ sessionID: id })
        const posteriores = (yield* llm.inputs).slice(3)
        expect(posteriores).toHaveLength(2)
        for (const entrada of posteriores) {
          const texto = JSON.stringify(entrada.messages)
          expect(texto).toContain("Nuevo pedido")
          expect(texto).toContain("StructuredOutput")
          expect(texto).not.toContain(aviso.text.trim())
        }
      }),
    { git: true },
    30_000,
  )
}
