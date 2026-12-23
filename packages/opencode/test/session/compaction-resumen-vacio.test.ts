// Lazunox (19-12-2026): resumen vacío de la compactación. Con un modelo con razonamiento (hy4-flash-free) la llamada de resumen terminó
// sin texto y la sesión quedó atascada (cada mensaje nuevo desbordaba, compactaba y volvía a fallar). Ahora: UN reintento con la variante
// de razonamiento mínima y, si sigue vacío, la compactación automática acepta un resumen determinista marcado como incompleto.
import { afterEach, describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import * as Stream from "effect/Stream"
import { LLMEvent, Usage } from "@opencode-ai/llm"
import { SessionCompaction } from "../../src/session/compaction"
import { ResumenDegradado } from "../../src/session/resumen-degradado"
import { Objetivo } from "../../src/session/objetivo"
import { Session as SessionNs } from "@/session/session"
import { MessageV2 } from "../../src/session/message-v2"
import { LLM } from "../../src/session/llm"
import { Todo } from "@/session/todo"
import { ProviderTest } from "../fake/provider"
import { assistantMsg, createModel, itCompaction, reply, userMsg, withCompaction } from "../lazunox/compactacion-util"

const model = { providerID: "test" as never, modelID: "test-model" as never }
const usage = (reasoning = 0) => new Usage({ inputTokens: 1, outputTokens: 1 + reasoning, reasoningTokens: reasoning, totalTokens: 2 + reasoning })

afterEach(() => {
  delete process.env.LAZUNOX_COMPACTACION_SEGURA
  delete process.env.LAZUNOX_RESUMEN_ROBUSTO
  Objetivo.reiniciarParaPruebas()
})

type Item = (input: LLM.StreamInput) => Stream.Stream<LLMEvent, unknown>

/** LLM falso que guarda la variante pedida en cada llamada (para ver con qué configuración se reintenta). */
function llm() {
  const queue: Item[] = []
  const variantes: Array<string | undefined> = []
  return {
    variantes,
    push: (item: Item) => queue.push(item),
    llmLayer: Layer.succeed(
      LLM.Service,
      LLM.Service.of({
        stream: (input) => {
          variantes.push(input.user.model.variant)
          const item = queue.shift()
          return item ? item(input) : Stream.empty
        },
      }),
    ),
  }
}

/** Respuesta sin ningún texto. */
const vacia: Item = () =>
  Stream.make(LLMEvent.stepFinish({ index: 0, reason: "stop", usage: usage() }), LLMEvent.finish({ reason: "stop", usage: usage() }))

/** Solo razonamiento, sin texto (con el motivo de cierre indicado). */
const soloRazonamiento =
  (reason: "stop" | "length"): Item =>
  () =>
    Stream.make(
      LLMEvent.reasoningStart({ id: "r-0" }),
      LLMEvent.reasoningDelta({ id: "r-0", text: "Pienso en cómo resumir la conversación…" }),
      LLMEvent.reasoningEnd({ id: "r-0" }),
      LLMEvent.stepFinish({ index: 0, reason, usage: usage(4000) }),
      LLMEvent.finish({ reason, usage: usage(4000) }),
    )

const BUENO = "## Objective\nresumen bueno\n\n## Important Details\nd\n\n## Work State\nw\n\n## Next Move\nn\n\n## Relevant Files\nf"

// Modelo con variantes de razonamiento declaradas (como las que genera el catálogo para `reasoning_options` de tipo esfuerzo).
const conVariantes = () =>
  ProviderTest.fake({
    model: { ...createModel({ context: 100_000, output: 32_000 }), variants: { none: { reasoningEffort: "none" }, high: { reasoningEffort: "high" } } },
  })

const compactar = (sessionID: any, auto: boolean) =>
  Effect.gen(function* () {
    const ssn = yield* SessionNs.Service
    yield* SessionCompaction.use.create({ sessionID, agent: "build", model, auto })
    const msgs = yield* ssn.messages({ sessionID })
    const parent = msgs.at(-1)!
    const res = yield* SessionCompaction.use.process({ parentID: parent.info.id, messages: msgs, sessionID, auto })
    const despues = yield* ssn.messages({ sessionID })
    const resumenes = despues.filter((m) => m.info.role === "assistant" && (m.info as any).summary)
    const visibles = yield* MessageV2.filterCompactedEffect(sessionID)
    return { res, resumenes, visibles }
  })

/** Sesión con un primer pedido con decisiones, herramientas sobre archivos y varios turnos. */
const sesion = () =>
  Effect.gen(function* () {
    const ssn = yield* SessionNs.Service
    const session = yield* ssn.create({})
    const u1 = yield* userMsg(session.id, "PEDIDO-INICIAL: informe.md por región; DECISION-EUR sin decimales; datos/ no se toca")
    yield* assistantMsg(session.id, u1.id, {
      text: "RESPUESTA-1",
      tokens: 100,
      tools: [
        { tool: "read", input: { filePath: "/p/datos/norte.csv" }, output: "fecha,importe" },
        { tool: "write", input: { filePath: "/p/informe.md", content: "| norte |" }, output: "ok" },
      ],
    })
    for (let i = 2; i <= 3; i++) {
      const u = yield* userMsg(session.id, `PEDIDO-${i}`)
      yield* assistantMsg(session.id, u.id, { text: `RESPUESTA-${i}`, tokens: 100 })
    }
    const todo = yield* Todo.Service
    yield* todo.update({ sessionID: session.id, todos: [{ content: "TAREA-norte", status: "completed", priority: "medium" }, { content: "TAREA-sur", status: "pending", priority: "medium" }] })
    return session
  })

/** Lo que escribió un modelo de respaldo real (23-12-2026): imita las herramientas, inventa totales y luego sigue la plantilla. */
const INVENTADO =
  'We need to run.[Assistant tool call]: bash({"command":"awk datos/oeste.csv"})\n[Tool result]: 5000\n\n' +
  BUENO.replace("\nd\n", "\noeste: 5.000 EUR (inventado)\n")

const textoDe = (m: any) => m.parts.filter((p: any) => p.type === "text").map((p: any) => p.text).join("")

describe("compactación: resumen vacío", () => {
  itCompaction.instance(
    "vacío una vez y luego bueno: un reintento con la variante de razonamiento mínima y queda UN resumen, el bueno",
    () => {
      const stub = llm()
      stub.push(vacia)
      stub.push(reply(BUENO))
      return Effect.gen(function* () {
        const session = yield* sesion()
        const { res, resumenes, visibles } = yield* compactar(session.id, true)
        expect(res).toBe("continue")
        expect(stub.variantes).toEqual([undefined, "none"])
        expect(resumenes).toHaveLength(1)
        expect(textoDe(resumenes[0])).toContain("resumen bueno")
        expect((resumenes[0]!.info as any).error).toBeUndefined()
        expect((resumenes[0]!.info as any).variant).toBe("none")
        const t = resumenes[0]!.parts.find((p) => p.type === "text") as any
        expect(t.metadata?.lazunox_resumen).toBeUndefined()
        expect(JSON.stringify(visibles)).not.toContain("RESPUESTA-1")
      }).pipe(withCompaction({ llm: stub.llmLayer, provider: conVariantes() }))
    },
    { git: true },
  )

  itCompaction.instance(
    "vacío SIEMPRE en una compactación automática: 2 peticiones como máximo y resumen determinista marcado, la sesión sigue",
    () => {
      const stub = llm()
      for (let i = 0; i < 5; i++) stub.push(vacia)
      return Effect.gen(function* () {
        const session = yield* sesion()
        Objetivo.crear(session.id, { condicion: "OBJETIVO-CLAVE: informe.md completo" }, "0")
        const { res, resumenes, visibles } = yield* compactar(session.id, true)
        expect(res).toBe("continue")
        expect(stub.variantes).toHaveLength(2)
        expect(resumenes).toHaveLength(1)
        const info = resumenes[0]!.info as any
        expect(info.error).toBeUndefined()
        expect(info.finish).toBe("stop")
        const textos = resumenes[0]!.parts.filter((p) => p.type === "text") as any[]
        expect(textos.filter((p) => !p.synthetic)).toHaveLength(1)
        const citas = textos.find((p) => p.synthetic)?.metadata?.lazunoxPedidos
        expect(citas[0]).toContain("datos/ no se toca")
        expect(citas.at(-1)).toBe("PEDIDO-3")
        expect(textos[0].metadata?.lazunox_resumen).toBe(ResumenDegradado.MARCA_DEGRADADO)
        const t = textos[0].text as string
        expect(t.startsWith(ResumenDegradado.AVISO_DEGRADADO)).toBe(true)
        for (const marca of ["OBJETIVO-CLAVE", "PEDIDO-INICIAL", "DECISION-EUR", "PEDIDO-3", "TAREA-norte", "[pending] TAREA-sur", "/p/informe.md (modificado)", "/p/datos/norte.csv", 'write: {"filePath":"/p/informe.md"'])
          expect(t).toContain(marca)
        // El historial se reemplazó: lo viejo ya no se manda al modelo, el resumen sí.
        expect(visibles.some((m) => m.info.role === "assistant" && !(m.info as any).summary)).toBe(false)
        expect(visibles.some((m) => m.info.id === resumenes[0]!.info.id)).toBe(true)
        // El objetivo sigue intacto en el motor.
        expect(Objetivo.obtener(session.id)?.condicion).toContain("OBJETIVO-CLAVE")
      }).pipe(withCompaction({ llm: stub.llmLayer, provider: conVariantes() }))
    },
    { git: true },
  )

  itCompaction.instance(
    "vacío SIEMPRE en una compactación MANUAL: error como antes, historial intacto, 2 peticiones",
    () => {
      const stub = llm()
      for (let i = 0; i < 5; i++) stub.push(vacia)
      return Effect.gen(function* () {
        const session = yield* sesion()
        const { res, resumenes, visibles } = yield* compactar(session.id, false)
        expect(res).toBe("stop")
        expect(stub.variantes).toHaveLength(2)
        expect(resumenes).toHaveLength(1)
        expect(JSON.stringify((resumenes[0]!.info as any).error)).toContain("resumen vacío")
        expect(JSON.stringify(visibles)).toContain("RESPUESTA-1")
      }).pipe(withCompaction({ llm: stub.llmLayer, provider: conVariantes() }))
    },
    { git: true },
  )

  for (const robusto of [false, true])
    itCompaction.instance(
      `resumen con herramientas inventadas: se descarta, se pide otro y no queda rastro de los datos falsos (robusto ${robusto})`,
      () => {
        if (robusto) process.env.LAZUNOX_RESUMEN_ROBUSTO = "1"
        const pedidos: string[] = []
        const stub = llm()
        stub.push(reply(INVENTADO))
        stub.push((input) => {
          pedidos.push(JSON.stringify(input.messages))
          return reply(BUENO)(input)
        })
        return Effect.gen(function* () {
          const session = yield* sesion()
          const { res, resumenes, visibles } = yield* compactar(session.id, true)
          expect(res).toBe("continue")
          expect(stub.variantes).toEqual([undefined, "none"])
          expect(pedidos[0]).toContain("tool results that never happened")
          expect(resumenes).toHaveLength(1)
          expect(textoDe(resumenes[0])).toContain("resumen bueno")
          expect(JSON.stringify(visibles)).not.toContain("5.000 EUR")
        }).pipe(withCompaction({ llm: stub.llmLayer, provider: conVariantes() }))
      },
      { git: true },
    )

  itCompaction.instance(
    "herramientas inventadas SIEMPRE: la automática usa el resumen del motor y la manual falla sin tocar la conversación",
    () => {
      const stub = llm()
      for (let i = 0; i < 5; i++) stub.push(reply(INVENTADO))
      return Effect.gen(function* () {
        const una = yield* sesion()
        const auto = yield* compactar(una.id, true)
        expect(auto.res).toBe("continue")
        expect(stub.variantes).toHaveLength(2)
        expect(auto.resumenes).toHaveLength(1)
        expect(textoDe(auto.resumenes[0])).toContain("PEDIDO-INICIAL")
        expect(JSON.stringify(auto.visibles)).not.toContain("5.000 EUR")

        const otra = yield* sesion()
        const manual = yield* compactar(otra.id, false)
        expect(manual.res).toBe("stop")
        expect(stub.variantes).toHaveLength(4)
        expect(JSON.stringify((manual.resumenes[0]!.info as any).error)).toContain("resultados inventados")
        expect(JSON.stringify(manual.visibles)).toContain("RESPUESTA-1")
        const enviado = yield* MessageV2.toModelMessagesEffect(manual.visibles, conVariantes().model)
        expect(JSON.stringify(enviado)).not.toContain("5.000 EUR")
      }).pipe(withCompaction({ llm: stub.llmLayer, provider: conVariantes() }))
    },
    { git: true },
  )

  for (const robusto of [false, true])
    for (const mensajes of [7, 8, 20])
      itCompaction.instance(
        `resumen inventado con ${mensajes} mensajes nuevos mientras se escribe: también se descarta (robusto ${robusto})`,
        () => {
          if (robusto) process.env.LAZUNOX_RESUMEN_ROBUSTO = "1"
          const stub = llm()
          return Effect.gen(function* () {
            const session = yield* sesion()
            const ssn = yield* SessionNs.Service
            stub.push((input) =>
              Stream.unwrap(
                Effect.forEach(Array.from({ length: mensajes }), (_, i) => userMsg(session.id, `CORRECCION-${i}`)).pipe(
                  Effect.provideService(SessionNs.Service, ssn),
                  Effect.as(reply(INVENTADO)(input)),
                ),
              ),
            )
            stub.push(reply(BUENO))
            const { res, resumenes, visibles } = yield* compactar(session.id, true)
            expect(res).toBe("continue")
            expect(stub.variantes).toHaveLength(2)
            expect(resumenes).toHaveLength(1)
            const vista = JSON.stringify(visibles)
            expect(vista).toContain("resumen bueno")
            expect(vista).not.toContain("5.000 EUR")
            expect(vista).toContain(`CORRECCION-${mensajes - 1}`)
          }).pipe(withCompaction({ llm: stub.llmLayer, provider: conVariantes() }))
        },
        { git: true },
      )

  itCompaction.instance(
    "un corte justo después de cerrar un resumen inventado: al volver se lee la conversación, no el resumen",
    () =>
      Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* sesion()
        yield* SessionCompaction.use.create({ sessionID: session.id, agent: "build", model, auto: true })
        const marcador = (yield* ssn.messages({ sessionID: session.id })).at(-1)!
        const cierre = yield* assistantMsg(session.id, marcador.info.id, { text: INVENTADO, tokens: 1 })
        yield* ssn.updateMessage({ ...cierre, summary: true, finish: "stop" })
        const visibles = yield* MessageV2.filterCompactedEffect(session.id)
        expect(JSON.stringify(visibles)).toContain("RESPUESTA-1")
        expect(MessageV2.latest(visibles).tasks.some((t) => t.type === "compaction")).toBe(true)
      }).pipe(withCompaction({ llm: llm().llmLayer, provider: conVariantes() })),
    { git: true },
  )

  itCompaction.instance(
    "un registro de herramientas pegado por la persona no invalida un resumen bueno",
    () => {
      const stub = llm()
      stub.push(reply(BUENO))
      return Effect.gen(function* () {
        const session = yield* sesion()
        yield* userMsg(session.id, 'Mira este registro: [Assistant tool call]: bash({"command":"ls"})\n[Tool result]: a.txt')
        const { res, resumenes, visibles } = yield* compactar(session.id, true)
        expect(res).toBe("continue")
        expect(stub.variantes).toHaveLength(1)
        expect(textoDe(resumenes[0])).toContain("[Tool result]")
        expect(MessageV2.completedSummary(resumenes[0]!)).toBe(true)
        expect(JSON.stringify(visibles)).not.toContain("RESPUESTA-1")
      }).pipe(withCompaction({ llm: stub.llmLayer, provider: conVariantes() }))
    },
    { git: true },
  )

  itCompaction.instance(
    "solo razonamiento (cierre normal): cuenta como vacío y se reintenta sin razonamiento",
    () => {
      const stub = llm()
      stub.push(soloRazonamiento("stop"))
      stub.push(reply(BUENO))
      return Effect.gen(function* () {
        const session = yield* sesion()
        const { res, resumenes } = yield* compactar(session.id, true)
        expect(res).toBe("continue")
        expect(stub.variantes).toEqual([undefined, "none"])
        expect(resumenes).toHaveLength(1)
        expect(textoDe(resumenes[0])).toContain("resumen bueno")
        expect(resumenes[0]!.parts.some((p) => p.type === "reasoning")).toBe(false)
      }).pipe(withCompaction({ llm: stub.llmLayer, provider: conVariantes() }))
    },
    { git: true },
  )

  itCompaction.instance(
    "cierre por longitud con solo razonamiento (el razonamiento agotó la salida): se reintenta; si sigue igual, resumen determinista sin razonamiento",
    () => {
      const stub = llm()
      stub.push(soloRazonamiento("length"))
      stub.push(soloRazonamiento("length"))
      stub.push(reply(BUENO))
      return Effect.gen(function* () {
        const session = yield* sesion()
        const { res, resumenes } = yield* compactar(session.id, true)
        expect(res).toBe("continue")
        expect(stub.variantes).toEqual([undefined, "none"])
        expect(resumenes).toHaveLength(1)
        expect(resumenes[0]!.parts.some((p) => p.type === "reasoning")).toBe(false)
        const t = resumenes[0]!.parts.find((p) => p.type === "text") as any
        expect(t.metadata?.lazunox_resumen).toBe(ResumenDegradado.MARCA_DEGRADADO)
        // El resumen determinista no se marca además como «incompleto por longitud».
        expect((resumenes[0]!.info as any).finish).toBe("stop")
      }).pipe(withCompaction({ llm: stub.llmLayer, provider: conVariantes() }))
    },
    { git: true },
  )

  itCompaction.instance(
    "modelo sin variantes de razonamiento: el reintento usa la misma configuración (una sola vez)",
    () => {
      const stub = llm()
      stub.push(vacia)
      stub.push(reply(BUENO))
      return Effect.gen(function* () {
        const session = yield* sesion()
        const { res } = yield* compactar(session.id, true)
        expect(res).toBe("continue")
        expect(stub.variantes).toEqual([undefined, undefined])
      }).pipe(withCompaction({ llm: stub.llmLayer }))
    },
    { git: true },
  )

  itCompaction.instance(
    "un resumen bueno no cambia: una sola petición, con la variante de la persona y sin marcas",
    () => {
      const stub = llm()
      stub.push(reply(BUENO))
      return Effect.gen(function* () {
        const session = yield* sesion()
        const { res, resumenes } = yield* compactar(session.id, true)
        expect(res).toBe("continue")
        expect(stub.variantes).toEqual([undefined])
        const t = resumenes[0]!.parts.find((p) => p.type === "text") as any
        expect(t.metadata?.lazunox_resumen).toBeUndefined()
        expect(t.text).toBe(BUENO)
      }).pipe(withCompaction({ llm: stub.llmLayer, provider: conVariantes() }))
    },
    { git: true },
  )

  itCompaction.instance(
    "interruptor apagado (LAZUNOX_COMPACTACION_SEGURA=0): comportamiento anterior, sin reintento",
    () => {
      process.env.LAZUNOX_COMPACTACION_SEGURA = "0"
      const stub = llm()
      stub.push(vacia)
      stub.push(reply(BUENO))
      return Effect.gen(function* () {
        const session = yield* sesion()
        const { res } = yield* compactar(session.id, true)
        expect(res).toBe("continue")
        expect(stub.variantes).toHaveLength(1)
      }).pipe(withCompaction({ llm: stub.llmLayer, provider: conVariantes() }))
    },
    { git: true },
  )
})

describe("varianteMinima y resumen determinista (puros)", () => {
  const { varianteMinima } = SessionCompaction
  const ok = (v: Record<string, Record<string, unknown>> | undefined) => varianteMinima({ variants: v } as any)

  itCompaction.live("elige la variante con menos razonamiento por nombre, sin depender del modelo", () =>
    Effect.sync(() => {
      expect(ok({ none: {}, high: {} })).toBe("none")
      expect(ok({ high: {}, max: {} })).toBeUndefined()
      expect(ok({ low: {}, medium: {}, high: {} })).toBe("low")
      expect(ok({ minimal: {}, low: {} })).toBe("minimal")
      expect(ok(undefined)).toBeUndefined()
    }),
  )

  itCompaction.live("respeta el presupuesto y conserva aviso, objetivo, primer y último pedido y tareas aunque recorte", () =>
    Effect.sync(() => {
      const largo = "x".repeat(5000)
      const messages = [
        { info: { role: "user" }, parts: [{ type: "text", text: "PRIMERO " + largo }] },
        ...Array.from({ length: 30 }, (_, i) => [
          { info: { role: "user" }, parts: [{ type: "text", text: `PEDIDO-${i} ${largo}` }] },
          { info: { role: "assistant" }, parts: [{ type: "text", text: `R-${i} ${largo}` }, { type: "tool", tool: "edit", state: { status: "completed", input: { filePath: `/p/f${i}.ts` } } }] },
        ]).flat(),
        { info: { role: "user" }, parts: [{ type: "text", text: "ULTIMO pedido" }, { type: "text", text: "sintético", synthetic: true }] },
      ]
      const t = ResumenDegradado.construir({ messages, objetivo: "OBJ", tareas: [{ content: "T1", status: "pending" }], previousSummary: "## Objective\nprevio", presupuesto: 6000 })
      expect(t.length).toBeLessThanOrEqual(6000)
      for (const m of [ResumenDegradado.AVISO_DEGRADADO, "OBJ", "PRIMERO", "ULTIMO pedido", "[pending] T1", "## Relevant Files"]) expect(t).toContain(m)
      expect(t).not.toContain("sintético")
      // Un encabezado copiado de la conversación queda escapado y no abre otra sección.
      expect(t).not.toMatch(/^## Objective\nprevio/m)
    }),
  )

  itCompaction.live("varias compactaciones degradadas seguidas: FUSIONA las listas del resumen anterior en vez de anidarlo", () =>
    Effect.sync(() => {
      const turno = (pedido: string, accion: string, archivo: string) => [
        { info: { role: "user" }, parts: [{ type: "text", text: pedido }] },
        { info: { role: "assistant" }, parts: [{ type: "text", text: "Hecho." }, { type: "tool", tool: "bash", state: { status: "completed", input: { command: accion } } }, { type: "tool", tool: "write", state: { status: "completed", input: { filePath: archivo } } }] },
      ]
      const r1 = ResumenDegradado.construir({
        messages: [...turno("PRIMERO\ncon salto", "cmd-A", "/p/a.md"), ...turno("SEGUNDO", "cmd-B", "/p/b.md")],
        previousSummary: "## Objective\nRESUMEN-DEL-MODELO",
      })
      const r2 = ResumenDegradado.construir({ messages: turno("TERCERO", "cmd-C", "/p/a.md"), previousSummary: r1 })
      const r3 = ResumenDegradado.construir({ messages: turno("CUARTO", "cmd-D", "/p/d.md"), previousSummary: r2 })
      // Un solo aviso: no se anida el resumen anterior.
      expect(r3.split(ResumenDegradado.AVISO_DEGRADADO)).toHaveLength(2)
      expect(r3).toContain("Primer pedido de la persona: PRIMERO con salto")
      expect(r3).toContain("- SEGUNDO")
      expect(r3).toContain("- TERCERO")
      expect(r3).toContain("Continuar con el último pedido de la persona: CUARTO")
      for (const c of ["cmd-A", "cmd-B", "cmd-C", "cmd-D"]) expect(r3).toContain(`bash: ${c}`)
      // El resumen del modelo que el primero conservaba sigue ahí.
      expect(r3).toContain("RESUMEN-DEL-MODELO")
      // Archivos fusionados sin duplicar.
      expect(r3.slice(r3.indexOf("## Relevant Files")).split("\n").slice(1)).toEqual(["- /p/b.md (modificado)", "- /p/a.md (modificado)", "- /p/d.md (modificado)"])
    }),
  )
})
