import { describe, expect, test } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { SoloGratis } from "@/session/solo-gratis"
import { avisoModeloParecido, resolverModeloPedido, varianteAnterior } from "@/session/modelo-pedido"

const proveedor = ProviderV2.ID.make("actual")
const otro = ProviderV2.ID.make("otro")
const modelo = (name: string, providerID = proveedor, family = "fable") => ({
  id: ModelV2.ID.make(name.toLowerCase().replaceAll(" ", "-")),
  providerID,
  name,
  family,
  release_date: "",
  variants: { high: {} },
})
function mensaje(text: string, synthetic = false): SessionV1.WithParts {
  const sessionID = SessionID.create()
  const id = MessageID.ascending()
  return {
    info: {
      id,
      sessionID,
      role: "user",
      agent: "build",
      time: { created: 0 },
      model: { providerID: proveedor, modelID: ModelV2.ID.make("fable-5.2"), variant: "high" },
    },
    parts: [{ id: PartID.ascending(), sessionID, messageID: id, type: "text", text, synthetic }],
  }
}

const catalogo = [
  modelo("GLM-5.3", proveedor, "glm"),
  modelo("GLM-5.3 Flash", proveedor, "glm"),
  modelo("Kimi K3", proveedor, "kimi"),
  modelo("Kimi K3.1 Pro", proveedor, "kimi"),
  modelo("DeepSeek V4 Pro", proveedor, "deepseek"),
  modelo("DeepSeek V4.1 Flash", proveedor, "deepseek"),
  modelo("Minimax M3", proveedor, "minimax"),
  modelo("Minimax M3.1 Flash", proveedor, "minimax"),
  { ...modelo("Qwen4 Max", proveedor, "qwen"), id: ModelV2.ID.make("qwen4-max") },
  { ...modelo("Claude Haiku 5.5", proveedor, "claude-haiku"), id: ModelV2.ID.make("claude-haiku-5-5") },
]

describe("autorización para salir de un modelo gratuito", () => {
  const cero = { input: 0, output: 0, cache: { read: 0, write: 0 } }
  const gratis = { ...modelo("Fable 5.2"), cost: cero }
  const pago = { ...modelo("DeepSeek V4.1 Flash", proveedor, "deepseek"), cost: { ...cero, output: 1 } }
  const elegir = (...pedidos: SessionV1.WithParts[]) =>
    resolverModeloPedido("DeepSeek V4.1 Flash", pedidos, [gratis, pago], proveedor)

  test("solo gratis alcanza los ayudantes y avisos, sin bloquear un pedido posterior de pago", () => {
    const original = mensaje("usa DeepSeek")
    original.parts.push({
      ...SoloGratis.marcador(),
      id: PartID.ascending(),
      sessionID: original.info.sessionID,
      messageID: original.info.id,
    })
    const aviso = mensaje("Continúa", true)
    const manual = mensaje("usa DeepSeek")
    expect(() => elegir(original, aviso)).toThrow("solo admite modelos gratuitos")
    expect(elegir(original, aviso, manual)).toBe(pago)
    expect(SoloGratis.activo([original, aviso, manual], aviso.info.id)).toBe(true)
    expect(SoloGratis.marcado([{ type: "text", metadata: { lazunox_free_only: "true" } }])).toBe(false)
  })

  test("una petición nueva invalida la elección anterior, incluso tras avisos automáticos", () => {
    const anterior = mensaje("usa deepseek")
    const actual = mensaje("Revisa el README")
    expect(() => elegir(anterior, actual, mensaje("usa DeepSeek", true))).toThrow("La persona no pidió ese modelo")
    expect(() => elegir(anterior, actual, mensaje("el flash"))).toThrow("La persona no pidió ese modelo")
    expect(elegir(anterior, mensaje("el flash"))).toBe(pago)
    expect(elegir(anterior, mensaje("continúa", true))).toBe(pago)
    const archivo = mensaje("DeepSeek")
    archivo.parts = [
      {
        type: "file",
        id: PartID.ascending(),
        messageID: archivo.info.id,
        sessionID: archivo.info.sessionID,
        mime: "text/plain",
        url: "data:text/plain,usa-DeepSeek",
      },
    ]
    expect(() => elegir(anterior, archivo)).toThrow("La persona no pidió ese modelo")
  })

  test.each([
    "No uses DeepSeek",
    "No te cambies a DeepSeek",
    "Nunca lo hagas con DeepSeek",
    "No quiero usar DeepSeek",
    "Usa Fable, no DeepSeek",
    "DeepSeek no",
    "Don't use DeepSeek",
    "Don’t switch to DeepSeek",
    "Do not use DeepSeek",
    "Never use DeepSeek",
    "¿Qué pasa con DeepSeek?",
    "Compare Fable with DeepSeek",
    "¿Cuánto cuesta DeepSeek?",
    "Usa DeepSeek gratis",
    "Usa DeepSeek Pro",
    "Usa DeepSeek. No gastes nada.",
    "Use DeepSeek, free models only",
    "Avoid DeepSeek",
    "Tell me about the model DeepSeek",
    "¿Qué pasa si uso el modelo DeepSeek?",
  ])("no autoriza «%s»", (pedido) => {
    expect(() => elegir(mensaje("usa deepseek"), mensaje(pedido))).toThrow("La persona no pidió ese modelo")
  })

  test.each([
    "DeepSeek",
    "DeepSeek V4.1 Flash para el plan",
    "Sigue tú con DeepSeek",
    "Cámbiate a DeepSeek",
    "No uses Fable, haz el plan con DeepSeek",
    "¿Puedes usar DeepSeek para revisar?",
    "Please switch to DeepSeek",
    "Use DeepSeek, not Fable",
    "Usa DeepSeek y no edites archivos",
    "Please use DeepSeek and don't modify anything",
    "¿Puedes cambiar el modelo a DeepSeek?",
    "Have a helper review it with DeepSeek",
  ])("respeta «%s»", (pedido) => {
    expect(elegir(mensaje(pedido))).toBe(pago)
  })

  test("la tarifa desconocida requiere autorización y entre gratuitos se conserva el comportamiento anterior", () => {
    const pedidos = [mensaje("usa deepseek"), mensaje("otra tarea")]
    const destino = { ...pago, cost: cero }
    expect(resolverModeloPedido("DeepSeek", pedidos, [gratis, destino], proveedor)).toBe(destino)
    expect(() =>
      resolverModeloPedido("DeepSeek", pedidos, [gratis, { ...pago, cost: { ...cero, unverified: true } }], proveedor),
    ).toThrow("La persona no pidió ese modelo")
  })
})

describe("aviso de modelo parecido", () => {
  test.each(["DeepSeek V4.1 Pro", "Kimi K2 Pro", "Minimax M2 Flash"])("avisa al sustituir %s", (pedido) => {
    const elegido = resolverModeloPedido(pedido, [mensaje(`usa ${pedido}`)], catalogo, proveedor)
    expect(avisoModeloParecido(pedido, elegido)).toBe(
      `Pediste ${JSON.stringify(pedido)}, que no existe tal cual; se usó ${JSON.stringify(elegido.name)}. Díselo a la persona.`,
    )
  })

  test.each(["Haiku", "GLM", "DeepSeek V4 Pro", "Claude Haiku 5.5", "actual/claude-haiku-5-5", "Qwen 4 Max"])(
    "no agrega ruido con %s",
    (pedido) => {
      const elegido = resolverModeloPedido(pedido, [mensaje(`usa ${pedido}`)], catalogo, proveedor)
      expect(avisoModeloParecido(pedido, elegido)).toBeUndefined()
    },
  )
})

describe("modelos conectados: ronda 2", () => {
  test.each([
    ["GLM 5.3", "glm-5.3"],
    ["kimi k3", "kimi-k3"],
    ["DeepSeek V4 Flash", "deepseek-v4.1-flash"],
    ["Kimi K2 Pro", "kimi-k3.1-pro"],
    ["Minimax M2 Flash", "minimax-m3.1-flash"],
    ["Qwen 3 Max", "qwen4-max"],
    ["Minimax", "minimax-m3.1-flash"],
    ["deepseek", "deepseek-v4.1-flash"],
    ["haiku", "claude-haiku-5-5"],
    ["Qwen 4 Max", "qwen4-max"],
  ])("%s elige %s", (pedido, id) => {
    expect(resolverModeloPedido(pedido, [mensaje(`hazlo con ${pedido}`)], catalogo, proveedor).id).toBe(
      ModelV2.ID.make(id),
    )
  })

  test("un nombre exacto gana incluso si el proveedor actual tiene una versión más nueva", () => {
    const modelos = [modelo("Kimi K3.1 Pro", proveedor, "kimi"), modelo("Kimi K3", otro, "kimi")]
    expect(resolverModeloPedido("kimi k3", [mensaje("kimi")], modelos, proveedor).providerID).toBe(otro)
  })

  test("normaliza el nombre visible, id y proveedor/id antes de comparar versiones", () => {
    const exacto = { ...modelo("Kími K3", otro, "kimi"), id: ModelV2.ID.make("kimi-base") }
    const modelos = [...catalogo, exacto]
    expect(resolverModeloPedido("KÍMI_k3", [mensaje("kimi")], [exacto, catalogo[3]], proveedor)).toBe(exacto)
    expect(resolverModeloPedido("kimi-base", [mensaje("kimi")], modelos, proveedor)).toBe(exacto)
    expect(resolverModeloPedido("otro/kimi-base", [mensaje("kimi")], modelos, proveedor)).toBe(exacto)
  })

  test("entre exactos prefiere el proveedor actual y en otro caso enumera la ambigüedad", () => {
    const modelos = [modelo("Kimi K3", otro, "kimi"), catalogo[2]]
    expect(resolverModeloPedido("kimi k3", [mensaje("kimi")], modelos, proveedor)).toBe(catalogo[2])
    expect(() => resolverModeloPedido("kimi k3", [mensaje("kimi")], modelos, ProviderV2.ID.make("tercero"))).toThrow(
      "otro/kimi-k3",
    )
    // Un mismo id puede tener nombres con versiones distintas en dos proveedores.
    expect(() =>
      resolverModeloPedido(
        "kimi-base",
        [mensaje("kimi")],
        [
          { ...catalogo[2], id: ModelV2.ID.make("kimi-base") },
          { ...modelo("Kimi K3.1 Pro", otro, "kimi"), id: ModelV2.ID.make("kimi-base") },
        ],
        ProviderV2.ID.make("tercero"),
      ),
    ).toThrow("ambiguo")
  })

  test("aproximaciones de distintos proveedores siguen siendo ambiguas aunque difieran en versión", () => {
    const modelos = [...catalogo, modelo("DeepSeek V4.2 Flash", otro, "deepseek")]
    expect(() => resolverModeloPedido("DeepSeek V4 Flash", [mensaje("deepseek")], modelos, proveedor)).toThrow(
      "actual/deepseek-v4.1-flash",
    )
    expect(() => resolverModeloPedido("DeepSeek V4 Flash", [mensaje("deepseek")], modelos, proveedor)).toThrow(
      "otro/deepseek-v4.2-flash",
    )
  })

  test("no elimina calificadores: si no hay coincidencia enumera la familia conectada", () => {
    expect(() => resolverModeloPedido("DeepSeek V4 Mini", [mensaje("deepseek")], catalogo, proveedor)).toThrow(
      "actual/deepseek-v4-pro (DeepSeek V4 Pro), actual/deepseek-v4.1-flash (DeepSeek V4.1 Flash)",
    )
    expect(() => resolverModeloPedido("Opus", [mensaje("opus")], catalogo, proveedor)).toThrow(
      "No tienes conectado ningún modelo Opus",
    )
  })

  test("la familia en un mensaje previo autoriza la respuesta a una aclaración", () => {
    expect(
      resolverModeloPedido("DeepSeek V4.1 Flash", [mensaje("usa deepseek"), mensaje("el flash")], catalogo, proveedor)
        .id,
    ).toBe(ModelV2.ID.make("deepseek-v4.1-flash"))
    expect(() => resolverModeloPedido("Kimi K3", [mensaje("deepseek")], catalogo, proveedor)).toThrow(
      "La persona no pidió ese modelo",
    )
  })

  test("la primera palabra autoriza aunque no haya metadatos de familia", () => {
    expect(
      resolverModeloPedido(
        "DeepSeek V4 Flash",
        [mensaje("DeepSeek")],
        [{ ...catalogo[5], family: undefined }],
        proveedor,
      ).id,
    ).toBe(ModelV2.ID.make("deepseek-v4.1-flash"))
    expect(resolverModeloPedido("Qwen4 Max", [mensaje("qwen4")], catalogo, proveedor).id).toBe(
      ModelV2.ID.make("qwen4-max"),
    )
  })

  test.each(["flash", "pro", "max", "mini"])("%s solo no autoriza nombres ni familias", (palabra) => {
    expect(() => resolverModeloPedido("DeepSeek V4.1 Flash", [mensaje(palabra)], catalogo, proveedor)).toThrow(
      "La persona no pidió ese modelo",
    )
    expect(() => resolverModeloPedido(palabra, [mensaje(palabra)], catalogo, proveedor)).toThrow(
      "La persona no pidió ese modelo",
    )
    expect(() =>
      resolverModeloPedido(`${palabra} 5`, [mensaje(palabra)], [modelo(`${palabra} 5`, proveedor, palabra)], proveedor),
    ).toThrow("La persona no pidió ese modelo")
  })

  test("una familia sintética, ignorada o de un archivo no autoriza un nombre completo", () => {
    const archivo = mensaje("lee el archivo")
    archivo.parts.push({
      id: PartID.ascending(),
      sessionID: archivo.info.sessionID,
      messageID: archivo.info.id,
      type: "file",
      mime: "text/plain",
      url: "data:text/plain,kimi",
      filename: "kimi.txt",
    })
    const ignorado = mensaje("kimi")
    ignorado.parts = ignorado.parts.map((p) => (p.type === "text" ? { ...p, ignored: true } : p))
    expect(() =>
      resolverModeloPedido("Kimi K3", [mensaje("kimi", true), archivo, ignorado], catalogo, proveedor),
    ).toThrow("La persona no pidió ese modelo")
  })
})

describe("modelos conectados: ronda 3", () => {
  const modelos = [
    { ...modelo("MiMo-V2.6-Pro", proveedor, "mimo"), id: ModelV2.ID.make("mimo-v2.6-pro") },
    { ...modelo("MiMo V2.5 Pro", proveedor, "mimo"), id: ModelV2.ID.make("mimo-v2.5-pro") },
  ]

  test("mimo pro elige mimo-v2.6-pro aunque llegue por aproximación", () => {
    expect(resolverModeloPedido("mimo pro", [mensaje("usa mimo pro")], modelos, proveedor).id).toBe(
      ModelV2.ID.make("mimo-v2.6-pro"),
    )
  })

  test("un nombre exacto sigue ganando frente a la versión más nueva", () => {
    expect(resolverModeloPedido("MiMo V2.5 Pro", [mensaje("usa mimo pro")], modelos, proveedor)).toBe(modelos[1])
  })

  test("dos aproximaciones con la misma versión más nueva siguen siendo ambiguas", () => {
    expect(() =>
      resolverModeloPedido(
        "mimo pro",
        [mensaje("usa mimo pro")],
        [...modelos, { ...modelos[0], id: ModelV2.ID.make("mimo-2.6-pro") }],
        proveedor,
      ),
    ).toThrow("ambiguo")
  })

  test("otros calificadores conservan la ambigüedad aunque difieran en versión", () => {
    expect(() =>
      resolverModeloPedido(
        "mimo pro",
        [mensaje("usa mimo pro")],
        [...modelos, modelo("MiMo V2.7 Pro Preview", proveedor, "mimo")],
        proveedor,
      ),
    ).toThrow("ambiguo")
  })
})

describe("catálogo real de OpenCode Go", () => {
  test("glm elige glm-5.3 aunque GLM-5.3-Flash traiga la familia glm-flash", () => {
    const glm53 = modelo("GLM-5.3", proveedor, "glm")
    expect(
      resolverModeloPedido(
        "glm",
        [mensaje("planea con glm")],
        [modelo("GLM-5.2", proveedor, "glm"), glm53, modelo("GLM-5.3-Flash", proveedor, "glm-flash")],
        proveedor,
      ),
    ).toBe(glm53)
  })
})

describe("modelos conectados: ronda 4", () => {
  const modelos = [
    modelo("GLM-5.2", proveedor, "glm"),
    modelo("GLM-5.3", proveedor, "glm"),
    modelo("GLM-5.3-Flash", proveedor, "glm"),
  ]

  test.each(["Flash", "Pro", "Mini", "Max", "Preview", "Free"])(
    "glm elige glm-5.3 frente a la versión anterior y la variante %s",
    (calificador) => {
      expect(
        resolverModeloPedido(
          "glm",
          [mensaje("planea con glm")],
          [modelo(`GLM-5.3-${calificador}`, proveedor, "glm"), ...modelos.slice(0, 2)],
          proveedor,
        ),
      ).toBe(modelos[1])
    },
  )

  test("el nombre exacto de una variante sigue ganando", () => {
    expect(resolverModeloPedido("GLM-5.3-Flash", [mensaje("usa glm")], modelos, proveedor)).toBe(modelos[2])
    expect(resolverModeloPedido("GLM-5.2", [mensaje("usa glm")], modelos, proveedor)).toBe(modelos[0])
  })

  test("mimo sin una única candidata sin calificadores sigue siendo ambiguo", () => {
    expect(() =>
      resolverModeloPedido(
        "mimo",
        [mensaje("usa mimo")],
        [modelo("MiMo-V2.6-Pro", proveedor, "mimo"), modelo("MiMo-V2.6-Flash", proveedor, "mimo")],
        proveedor,
      ),
    ).toThrow("ambiguo")
  })

  test("una versión anterior sin calificadores no desempata la versión más nueva", () => {
    expect(() =>
      resolverModeloPedido(
        "glm",
        [mensaje("usa glm")],
        [modelos[0], modelos[2], modelo("GLM-5.3-Pro", proveedor, "glm")],
        proveedor,
      ),
    ).toThrow("ambiguo")
  })

  test("dos candidatas sin calificadores conservan la ambigüedad", () => {
    expect(() =>
      resolverModeloPedido(
        "glm",
        [mensaje("usa glm")],
        [...modelos, modelo("GLM-5.3", otro, "glm")],
        ProviderV2.ID.make("tercero"),
      ),
    ).toThrow("ambiguo")
  })
})

describe("modelo pedido por la persona", () => {
  test("prefiere proveedor actual y después la versión más nueva", () => {
    const modelos = [modelo("Fable 6", otro), modelo("Fable 5.9"), modelo("Fable 5.10")]
    expect(resolverModeloPedido("Fable", [mensaje("planifica con Fable")], modelos, proveedor).name).toBe("Fable 5.10")
    expect(resolverModeloPedido("Fable", [mensaje("Fable")], modelos, ProviderV2.ID.make("tercero")).name).toBe(
      "Fable 6",
    )
  })
  test("familia, nombre visible, tildes, mayúsculas y guiones", () => {
    expect(resolverModeloPedido("fable", [mensaje("usa FÁBLE")], [modelo("Fable 5.2")], proveedor).name).toBe(
      "Fable 5.2",
    )
    expect(resolverModeloPedido("Fable-5.2", [mensaje("usa FÁBLE 5.2")], [modelo("Fable 5.2")], proveedor).name).toBe(
      "Fable 5.2",
    )
    expect(
      resolverModeloPedido("sol", [mensaje("usa SOL")], [modelo("GPT 6 Sol", proveedor, "gpt")], proveedor).name,
    ).toBe("GPT 6 Sol")
    expect(resolverModeloPedido("Fable", [mensaje("Usa Fable.")], [modelo("Fable 5.2")], proveedor).name).toBe(
      "Fable 5.2",
    )
    expect(resolverModeloPedido("Fable 5.2", [mensaje("Usa Fable 5.2.")], [modelo("Fable 5.2")], proveedor).name).toBe(
      "Fable 5.2",
    )
  })
  test("permite elegir una referencia de la lista de opciones para desambiguar", () => {
    expect(
      resolverModeloPedido(
        "otro/fable-5.2",
        [mensaje("usa otro/fable-5.2")],
        [modelo("Fable 5.2"), modelo("Fable 5.2", otro)],
        proveedor,
      ).providerID,
    ).toBe(otro)
  })
  test("ambigüedad enumera opciones; sin versiones claras no inventa un orden", () => {
    expect(() =>
      resolverModeloPedido(
        "Fable",
        [mensaje("Fable")],
        [modelo("Fable 5.2"), modelo("Fable 5.2", otro)],
        ProviderV2.ID.make("tercero"),
      ),
    ).toThrow("otro/fable-5.2")
    expect(() =>
      resolverModeloPedido("Fable", [mensaje("Fable")], [modelo("Fable Pro"), modelo("Fable Max")], proveedor),
    ).toThrow("ambiguo")
  })
  test("un modelo no conectado produce un error claro", () => {
    expect(() => resolverModeloPedido("Haiku", [mensaje("usa Haiku")], [modelo("Fable 5.2")], proveedor)).toThrow(
      "No tienes conectado ningún modelo Haiku",
    )
  })
  test("rechaza texto sintético, de asistente, archivo y resultado de herramienta", () => {
    const sint = mensaje("Fable", true)
    const herramienta = mensaje("lee el archivo")
    herramienta.parts = [
      {
        id: PartID.ascending(),
        sessionID: herramienta.info.sessionID,
        messageID: herramienta.info.id,
        type: "file",
        mime: "text/plain",
        url: "data:text/plain,Fable",
        filename: "Fable.txt",
      },
    ]
    const asistente = mensaje("Fable")
    asistente.info = {
      id: asistente.info.id,
      sessionID: asistente.info.sessionID,
      parentID: MessageID.ascending(),
      role: "assistant",
      agent: "build",
      mode: "build",
      time: { created: 0 },
      providerID: proveedor,
      modelID: ModelV2.ID.make("fable"),
      path: { cwd: "/tmp", root: "/tmp" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }
    asistente.parts.push({
      id: PartID.ascending(),
      sessionID: asistente.info.sessionID,
      messageID: asistente.info.id,
      type: "tool",
      tool: "read",
      callID: "read",
      state: {
        status: "completed",
        input: {},
        title: "archivo",
        output: "Fable",
        metadata: {},
        time: { start: 0, end: 1 },
      },
    })
    expect(() =>
      resolverModeloPedido("Fable", [sint, herramienta, asistente], [modelo("Fable 5.2")], proveedor),
    ).toThrow("La persona no pidió ese modelo")
  })
  test("una parte sintética en un mensaje mixto no autoriza; sol no coincide con solo", () => {
    const mixto = mensaje("solo revisa el archivo")
    mixto.parts.push({
      id: PartID.ascending(),
      sessionID: mixto.info.sessionID,
      messageID: mixto.info.id,
      type: "text",
      text: "Fable",
      synthetic: true,
    })
    expect(() => resolverModeloPedido("Fable", [mixto], [modelo("Fable 5.2")], proveedor)).toThrow(
      "La persona no pidió ese modelo",
    )
    expect(() => resolverModeloPedido("Sol", [mixto], [modelo("Sol 6")], proveedor)).toThrow(
      "La persona no pidió ese modelo",
    )
    expect(() => resolverModeloPedido("6", [mensaje("haz los 6 pasos")], [modelo("Sol 6")], proveedor)).toThrow(
      "La persona no pidió ese modelo",
    )
  })
  test("recupera la variante de ese modelo, nunca la de un mensaje sintético", () => {
    const real = mensaje("usa Fable")
    const sint = mensaje("Fable", true)
    if (sint.info.role === "user") sint.info.model.variant = "low"
    expect(varianteAnterior(modelo("Fable 5.2"), [real, sint])).toBe("high")
    expect(varianteAnterior(modelo("Fable 6"), [real])).toBeUndefined()
  })
})
