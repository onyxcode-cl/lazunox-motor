import { describe, expect, test } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { resolverModeloPedido, varianteAnterior } from "@/session/modelo-pedido"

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
