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

test("los mensajes invisibles no desplazan el último pedido y se respetan los separadores internos", () => {
  const messages = [
    mensaje("a".repeat(200)),
    mensaje("oculto", true),
    mensaje(""),
    mensaje("español\n\n🍏"),
    mensaje(""),
    mensaje("final"),
    mensaje(""),
  ]
  const ajustar = (presupuesto: number) =>
    ajustarConversacion({ messages, presupuesto, armar: prompt, longitudMonotona: true })
  const presupuesto = Token.estimate(prompt("")) + 40
  const resultado = ajustar(presupuesto)
  expect(resultado.conversation).toContain("[User]: español\n\n🍏")
  expect(resultado.conversation).toContain("[User]: final")
  expect(resultado.conversation).not.toContain("oculto")
  expect(resultado.conversation).toContain("[Omitted:")
  expect(Token.estimate(prompt(resultado.conversation))).toBeLessThanOrEqual(presupuesto)
  expect(ajustar(Token.estimate(prompt(""))).conversation).toBe("[User]: final")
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

test("las dos rutas conservan los mismos turnos con una plantilla de tamaño fijo", () => {
  const messages = Array.from({ length: 25 }, (_, i) => mensaje("á".repeat((i * i) % 19), i % 5 === 0))
  const armar = (conversation: string) => `Plantilla de plugin\n\n${conversation}`
  for (let presupuesto = 0; presupuesto <= 120; presupuesto++) {
    const input = { messages, presupuesto, armar }
    expect(ajustarConversacion({ ...input, longitudMonotona: true })).toEqual(ajustarConversacion(input))
  }
})

test("la plantilla fija conserva los límites de redondeo, los huecos y los reintentos sin montar las candidatas", () => {
  const messages = [
    mensaje("Primero\n[User]: dato"),
    mensaje("", true),
    respuesta("Resultado de prueba ".repeat(40)),
    mensaje("Sí, con 🍏"),
  ]
  for (const extra of ["", "x", "xy", "xyz"]) {
    const armar = (s: string) => (extra.length % 2 ? prompt(s) : buildPrompt({ context: [s] })) + extra
    const completo = ajustarConversacion({ messages, presupuesto: 0, armar })
    const total = Token.estimate(armar(completo.conversation))
    for (const presupuesto of [0, 1, total - 1, total, total + 1, Math.floor(total * 0.7)]) {
      const input = { messages, presupuesto, armar, longitudMonotona: true }
      const mediciones: string[] = []
      const rapido = ajustarConversacion({
        ...input,
        plantillaFija: true,
        armar: (s) => {
          mediciones.push(s)
          return armar(s)
        },
      })
      expect(rapido).toEqual(ajustarConversacion(input))
      expect(mediciones).toEqual(presupuesto > 0 ? [""] : [])
    }
  }
})

test("una plantilla monótona puede duplicar el historial y necesita medir la petición completa", () => {
  const messages = [mensaje("a".repeat(500)), mensaje("último")]
  const armar = (texto: string) => texto + texto
  const input = { messages, presupuesto: 180, armar }
  const resultado = ajustarConversacion({ ...input, longitudMonotona: true })
  expect(resultado).toEqual({ conversation: "[User]: último", nivel: 2, descartados: 1 })
})

test("si la plantilla depende del texto, se sigue probando cada descarte en orden", () => {
  const messages = ["uno", "dos", "tres", "cuatro", "cinco"].map((text) => mensaje(text))
  const armar = (conversation: string) => (conversation.startsWith("[User]: dos") ? conversation : "x".repeat(200))
  expect(ajustarConversacion({ messages, presupuesto: 20, armar })).toEqual({
    conversation: "[User]: dos\n\n[User]: tres\n\n[User]: cuatro\n\n[User]: cinco\n\n[Omitted: 1 message]",
    nivel: 2,
    descartados: 1,
  })
})

test("en una plantilla fija, el número de peticiones que se miden se mantiene acotado", () => {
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

function respuesta(text: string): SessionV1.WithParts {
  const user = mensaje(text)
  return {
    info: {
      id: user.info.id,
      sessionID,
      role: "assistant",
      parentID: MessageID.ascending(),
      agent: "build",
      mode: "build",
      time: { created: 0 },
      modelID: ModelV2.ID.make("test"),
      providerID: ProviderV2.ID.make("test"),
      path: { cwd: "/", root: "/" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: user.parts,
  }
}

test.each([5728, 5729, 5849])(
  "16k con %i caracteres al final conserva el cambio de destino y la prohibición",
  (longitud) => {
    const correccion = "Cambia el destino a la carpeta de revisión. No publiques nada."
    const confirmacion = "Entendido, lo haré allí."
    const messages = [
      mensaje("Prepara un informe de ventas ficticio"),
      respuesta("Borrador: " + "a".repeat(25000)),
      mensaje(correccion),
      respuesta(confirmacion),
      ...Array.from({ length: 16 }, (_, i) => [
        mensaje("Comprueba la sección " + i),
        respuesta("Detalle de la revisión " + i + " " + "x".repeat(i === 15 ? longitud : 3800)),
      ]).flat(),
    ]
    const { conversation, descartados } = ajustarConversacion({
      messages,
      presupuesto: 16_000,
      armar: (texto) => texto,
      longitudMonotona: true,
    })
    expect(Token.estimate(conversation)).toBeLessThanOrEqual(16_000)
    expect(conversation).toContain(`[User]: ${correccion}\n\n[Assistant]: ${confirmacion}`)
    expect(conversation).toContain("Prepara un informe")
    expect(conversation).toContain("Detalle de la revisión 7 ")
    expect(conversation).toContain("Comprueba la sección 15")
    const huecos = [...conversation.matchAll(/\[Omitted: (\d+) messages?\]/g)]
    expect(huecos.length).toBeGreaterThan(0)
    expect(huecos.reduce((n, m) => n + Number(m[1]), 0)).toBe(descartados)
  },
)

test("si la respuesta no cabe, la corrección prevalece sobre las continuaciones sintéticas y la respuesta", () => {
  const continuar = mensaje("Continúa")
  const parte = continuar.parts[0]
  if (parte.type !== "text") throw new Error("Falta el texto")
  parte.synthetic = true
  parte.metadata = { compaction_continue: true }
  const messages = [
    mensaje("Pedido inicial"),
    respuesta("b".repeat(4000)),
    mensaje("Ahora guarda en revisión. No publiques."),
    respuesta("x".repeat(4000)),
    continuar,
    respuesta("Última respuesta"),
  ]
  const { conversation } = ajustarConversacion({ messages, presupuesto: 80, armar: (s) => s, longitudMonotona: true })
  expect(Token.estimate(conversation)).toBeLessThanOrEqual(80)
  expect(conversation).toContain("Ahora guarda en revisión. No publiques.")
  expect(conversation).not.toContain("Última respuesta")
  expect(conversation).not.toContain("Continúa")
  expect(conversation).toContain("[Omitted:")
})
