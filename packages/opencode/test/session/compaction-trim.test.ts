import { expect, test } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { buildPrompt } from "@opencode-ai/core/session/compaction"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { ajustarConversacion } from "@/session/compaction"
import { Token } from "@/util/token"

const sessionID = SessionID.create()
function mensaje(text: string, ignored = false): SessionV1.WithParts {
  const id = MessageID.ascending()
  return {
    info: {
      id,
      sessionID,
      role: "user",
      agent: "build",
      time: { created: 0 },
      model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") },
    },
    parts: [{ id: PartID.ascending(), sessionID, messageID: id, type: "text", text, ignored }],
  }
}

const prompt = (conversation: string) => buildPrompt({ previousSummary: "Antes", context: [conversation] })

test("mantiene el primer sufijo que cabe incluso con mensajes invisibles y separadores dentro del texto", () => {
  const messages = [
    mensaje("a".repeat(200)),
    mensaje("oculto", true),
    mensaje(""),
    mensaje("español\n\n🍏"),
    mensaje(""),
    mensaje("final"),
    mensaje(""),
  ]
  for (const [descartados, conversation] of [
    [1, "[User]: español\n\n🍏\n\n[User]: final"],
    [4, "[User]: final"],
    [6, ""],
  ] as const) {
    const presupuesto = Token.estimate(prompt(conversation))
    expect(ajustarConversacion({ messages, presupuesto, armar: prompt, longitudMonotona: true })).toEqual({
      conversation,
      nivel: 2,
      descartados,
    })
  }
})

test("el último mensaje se conserva aunque por sí solo exceda el presupuesto", () => {
  const ultimo = mensaje("último")
  for (const messages of [[], [ultimo], [mensaje("otro"), ultimo]]) {
    expect(ajustarConversacion({ messages, presupuesto: 1, armar: prompt, longitudMonotona: true })).toEqual({
      conversation: messages.length ? "[User]: último" : "",
      nivel: 2,
      descartados: Math.max(messages.length - 1, 0),
    })
  }
})

test("la búsqueda binaria coincide con el recorrido secuencial para cada presupuesto", () => {
  const messages = Array.from({ length: 25 }, (_, i) => mensaje("á".repeat((i * i) % 19), i % 5 === 0))
  const armar = (conversation: string) => `Plantilla de plugin\n\n${conversation}`
  for (let presupuesto = 0; presupuesto <= 120; presupuesto++) {
    const input = { messages, presupuesto, armar }
    expect(ajustarConversacion({ ...input, longitudMonotona: true })).toEqual(ajustarConversacion(input))
  }
})

test("si la plantilla depende del texto, se sigue probando cada descarte en orden", () => {
  const messages = ["uno", "dos", "tres", "cuatro", "cinco"].map((text) => mensaje(text))
  const armar = (conversation: string) => (conversation.startsWith("[User]: dos") ? conversation : "x".repeat(200))
  expect(ajustarConversacion({ messages, presupuesto: 20, armar })).toEqual({
    conversation: "[User]: dos\n\n[User]: tres\n\n[User]: cuatro\n\n[User]: cinco",
    nivel: 2,
    descartados: 1,
  })
})

test("en una plantilla fija, el número de peticiones que se miden crece logarítmicamente", () => {
  const messages = Array.from({ length: 1025 }, (_, i) => mensaje(String(i)))
  let mediciones = 0
  const resultado = ajustarConversacion({
    messages,
    presupuesto: 1,
    longitudMonotona: true,
    armar: (conversation) => {
      mediciones++
      return prompt(conversation)
    },
  })
  expect(resultado.descartados).toBe(1024)
  expect(mediciones).toBeLessThanOrEqual(3 + 10)
})

// Desde packages/opencode: LAZUNOX_BENCH_COMPACTION=1 bun test test/session/compaction-trim.test.ts
if (process.env.LAZUNOX_BENCH_COMPACTION === "1") {
  test.each([100, 1000, 5000])(
    "tiempo de recorte de %i mensajes",
    (cantidad) => {
      const messages = Array.from({ length: cantidad }, (_, i) => mensaje(`${i} ${"x".repeat(80)}`))
      const presupuesto = Token.estimate(prompt("")) + 24
      const duraciones = []
      for (let i = 0; i < 4; i++) {
        const inicio = performance.now()
        const resultado = ajustarConversacion({ messages, presupuesto, armar: prompt, longitudMonotona: true })
        if (i) duraciones.push(performance.now() - inicio)
        expect(resultado).toEqual({
          conversation: `[User]: ${cantidad - 1} ${"x".repeat(80)}`,
          nivel: 2,
          descartados: cantidad - 1,
        })
      }
      console.log(
        `${cantidad} mensajes, mediana de 3 ejecuciones: ${duraciones.sort((a, b) => a - b)[1].toFixed(2)} ms`,
      )
    },
    120_000,
  )
}
