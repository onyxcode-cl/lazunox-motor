// Aunque se empaten las fechas de la corrección y del reenvío, un segundo corte debe respetar el primer orden.
import { expect, spyOn } from "bun:test"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionCompaction } from "@/session/compaction"
import { SessionPrompt } from "@/session/prompt"
import { MessageV2 } from "@/session/message-v2"
import { Session } from "@/session/session"
import { Continuidad } from "@/session/continuidad"
import { Plugin } from "@/plugin"
import { Provider } from "@/provider/provider"
import { LLM } from "@/session/llm"
import { testEffect } from "../lib/effect"
import { raizSinServidor, reemplazos } from "./bucle-util"
import { assistantMsg, llm, ref, reply, wide } from "./compactacion-util"

const P = "BASE-P-031"
const CLAVE = "CENTRO-X-034"
const notas = (desde: number) => Array.from({ length: 80 }, (_, i) => "Lote " + (desde + i) + ", sala central.").join(" ")
const A = "CORRECCION-A-032 " + notas(1) + " " + CLAVE + " " + notas(81)
const B = "SIGUIENTE-B-033"
const stub = llm()
const provider = wide()
provider.model.api.id = ref.modelID // El bucle requiere ID de API además del de modelo.
let retener: { llegada: Deferred.Deferred<void>; paso: Deferred.Deferred<void> } | undefined
const complemento = Layer.mock(Plugin.Service)({
  trigger: <Name extends string, Input, Output>(name: Name, _: Input, output: Output) =>
    Effect.gen(function* () {
      if (name !== "chat.message" || !retener) return output
      const pausa = retener
      retener = undefined
      yield* Deferred.succeed(pausa.llegada, undefined)
      yield* Deferred.await(pausa.paso)
      return output
    }),
  list: () => Effect.succeed([]),
  init: () => Effect.void,
})
const it = testEffect(LayerNode.compile(raizSinServidor, [
  ...reemplazos, [Plugin.node, complemento], [Provider.node, provider.layer], [LLM.node, stub.llmLayer],
]))

for (const overflow of [true, false]) {
  for (const auto of [true, false]) {
    for (const empate of [false, true]) {
      const nombre = ["orden", overflow ? "reenvio" : "continuacion", auto ? "C2-auto" : "C2-manual", empate ? "empate" : "control"].join(" ")
      it.instance(nombre, () => Effect.gen(function* () {
        stub.reset()
        stub.push(reply("## Objective\nResumen primero"))
        stub.push(reply("## Objective\nResumen segundo"))
        stub.push(reply("Terminado"))
        const ssn = yield* Session.Service
        const prompt = yield* SessionPrompt.Service
        const { id: sessionID } = yield* ssn.create({ title: "Banco local" })
        const enviar = (text: string) =>
          prompt.prompt({ sessionID, agent: "build", model: ref, noReply: true, parts: [{ type: "text", text }] })
        const previo = yield* enviar("Antecedente")
        yield* assistantMsg(sessionID, previo.info.id, { text: "Hecho." })
        const original = yield* enviar(P)
        const crear = (auto: boolean, overflow: boolean) => Effect.gen(function* () {
          yield* SessionCompaction.use.create({ sessionID, agent: "build", model: ref, auto, overflow })
          const messages = yield* MessageV2.filterCompactedEffect(sessionID)
          return { sessionID, messages, parentID: messages.at(-1)!.info.id, auto, overflow }
        })
        const c1 = yield* crear(true, overflow)
        const pausa = { llegada: yield* Deferred.make<void>(), paso: yield* Deferred.make<void>() }
        retener = pausa
        const envio = yield* enviar(A).pipe(Effect.forkChild)
        yield* Deferred.await(pausa.llegada)

        // En A el ID ya existe. Se termina de guardar cuando posteriores() ya leyó los encabezados.
        const leer = MessageV2.page
        let guardado = false
        let ahora = Date.now() + 100
        const reloj = spyOn(Date, "now").mockImplementation(() => ahora)
        const pagina = spyOn(MessageV2, "page").mockImplementation((input) => leer(input).pipe(
          Effect.tap(() => input.partType === "compaction" && input.limit === 8 && !guardado
            ? Effect.gen(function* () {
                guardado = true
                if (!empate) ahora += 10
                yield* Deferred.succeed(pausa.paso, undefined)
                yield* Fiber.join(envio)
              }).pipe(Effect.orDie)
            : Effect.void),
        ))
        const estado = yield* SessionCompaction.use.process(c1).pipe(Effect.ensuring(Effect.sync(() => {
          pagina.mockRestore()
          reloj.mockRestore()
        })))
        expect(estado).toBe("continue")
        expect(guardado).toBe(true)
        const a = (yield* Fiber.join(envio)).info
        const v1 = yield* MessageV2.filterCompactedEffect(sessionID)
        const r1 = v1.find(m => m.parts.some(p => p.type === "text" && p.metadata?.[MessageV2.DE_COMPACTACION] === c1.parentID))!
        expect(r1).toBeDefined()
        // Se registra el desempate físico sin exigir que el motor futuro siga guardando R1 con la misma fecha.
        expect(Continuidad.pedidoReal(r1)).toBe(overflow)
        if (overflow) expect(Continuidad.identidad(r1)).toBe(original.info.id)
        expect(MessageV2.latest(v1).user?.id).toBe(a.id)
        expect(v1.indexOf(r1)).toBeLessThan(v1.findIndex(m => m.info.id === a.id))
        // Tras bifurcar, también los enlaces del reenvío deben señalar al marcador de la copia.
        const fork = yield* ssn.fork({ sessionID })
        const copia = yield* MessageV2.filterCompactedEffect(fork.id)
        const reenviado = copia.at(-2)!
        const vinculo = reenviado.parts.find((p) => p.type === "text" && p.metadata?.[MessageV2.DE_COMPACTACION])
        expect(copia.at(-1)?.parts.some((p) => p.type === "text" && p.text === A)).toBe(true)
        expect(MessageV2.latest(copia).user?.id).toBe(copia.at(-1)!.info.id)
        expect(copia[0]!.info.id).not.toBe(c1.parentID)
        expect(vinculo?.type === "text" && vinculo.metadata?.[MessageV2.DE_COMPACTACION]).toBe(copia[0]!.info.id)
        if (overflow) expect(vinculo?.type === "text" && vinculo.metadata?.lazunox_reenvio).toBe(copia[0]!.info.id)
        const c2 = yield* crear(auto, false)
        expect(yield* SessionCompaction.use.process(c2)).toBe("continue")
        const b = yield* enviar(B)
        const v2 = yield* MessageV2.filterCompactedEffect(sessionID)
        const filas = (yield* MessageV2.stream(sessionID)).toReversed()
        const esperados = (overflow ? [r1, { info: a }] : [original, r1, { info: a }]).map((m) => m.info.id)
        const vista = v2.map((m) => m.info.id)
        expect(vista).toEqual(MessageV2.filterCompacted(filas.toReversed()).map((m) => m.info.id))
        expect(vista.filter((id) => esperados.includes(id))).toEqual(esperados)
        const respuesta = yield* prompt.loop({ sessionID })
        const cuerpo = stub.peticiones.at(-1)
        const completo = JSON.stringify(cuerpo).includes(A)
        const lotes = (x: unknown) => new Set(JSON.stringify(x).match(/Lote [0-9]+, sala central\./g)).size
        const usuarios = cuerpo!.filter(m => m.role === "user")
        const activa = v2.some(m => m.info.id === a.id)
        const datos = { activa, completo, lotes: lotes(cuerpo), lotesDeUsuario: lotes(usuarios) }
        expect(filas.find(m => m.info.id === a.id)?.parts.some(p => p.type === "text" && p.text === A)).toBe(true)
        expect(MessageV2.latest(v2).user?.id).toBe(b.info.id)
        expect(respuesta.info).toMatchObject({role: "assistant", parentID: b.info.id})
        expect(stub.peticiones).toHaveLength(3)
        expect(lotes(stub.peticiones[1])).toBe(160)
        expect(datos).toEqual({ activa: true, completo: true, lotes: 160, lotesDeUsuario: 160 })
      }))
    }
  }
}
