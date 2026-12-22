import { describe, expect, test } from "bun:test"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { Schema } from "effect"
import { proximaEntrada } from "../../src/session/proxima-entrada"
import { isOverflow, usable } from "../../src/session/overflow"
import { createModel } from "./compactacion-util"

const model = createModel({ context: 100_000, output: 20_000 })
const cfg = Schema.decodeUnknownSync(ConfigV1.Info)({}) as ConfigV1.Info
const tokens = { input: 60_000, output: 4_000, reasoning: 200, cache: { read: 10_000, write: 1_000 }, total: 75_000 }
const ultimo = {
  role: "assistant",
  id: "m",
  providerID: model.providerID,
  modelID: model.id,
  tokens,
} as SessionV1.Assistant
const text = (size: number) => ({ type: "text", text: "x".repeat(size) })
const tool = (size: number, compacted = false) => ({
  type: "tool",
  tool: "read",
  state: { input: {}, status: "completed", output: "a".repeat(size), time: compacted ? { compacted: 15 } : {} },
})
const msg = (info: object, ...parts: unknown[]) => ({ info, parts }) as SessionV1.WithParts
const first = { role: "user", id: "first" }
const next = { role: "user", id: "next" }

describe("proyección previa a la siguiente petición", () => {
  test("75k medidos más 15k devueltos por la herramienta cruzan los 80k útiles una sola vez", () => {
    const msgs = [msg(first, text(240_000)), msg(ultimo, text(16_000), tool(60_000))]
    const t = proximaEntrada(msgs, ultimo, model)
    expect(usable({ cfg, model })).toBe(80_000)
    expect(t.total).toBe(90_000)
    expect(isOverflow({ cfg, model, tokens })).toBe(false)
    expect(isOverflow({ cfg, model, tokens: t })).toBe(true)
    expect(isOverflow({ cfg: { ...cfg, compaction: { auto: false } }, model, tokens: t })).toBe(false)
    expect(tokens.total).toBe(75_000)
  })

  test("no se carga el historial anterior ni se duplican el texto o los datos de proveedor", () => {
    const msgs = [
      msg(first, text(400_000)),
      msg(ultimo, text(16_000), { ...tool(60_000), metadata: { providerExecuted: true } }),
    ]
    expect(proximaEntrada(msgs, ultimo, model)).toBe(tokens)
    expect(
      proximaEntrada([...msgs, msg(next, text(20_000), { ...text(80_000), ignored: true })], ultimo, model).total,
    ).toBe(80_000)
  })

  test("varias herramientas, salida interrumpida, caché y entrada nueva sin total del proveedor", () => {
    const last = { ...ultimo, tokens: { ...tokens, total: 0 } }
    const error = {
      type: "tool",
      state: { status: "error", error: "error", metadata: { interrupted: true, output: "x".repeat(4_000) } },
    }
    const msgs = [msg(last, tool(8_000), tool(4_000), error), msg(next, text(4_000))]
    expect(proximaEntrada(msgs, last, model).total).toBe(80_000)
  })

  test("resultados ya compactados y adjuntos no inflan el presupuesto de texto", () => {
    const msgs = [
      msg(ultimo, tool(400_000, true)),
      msg(next, { type: "file", mime: "image/png", url: "x".repeat(500_000) }),
    ]
    expect(proximaEntrada(msgs, ultimo, model).total).toBeLessThan(75_100)
  })

  test.each(["providerID", "modelID"] as const)(
    "si cambia %s descarta la medida vieja y estima la historia visible",
    (key) => {
      const old = { ...ultimo, [key]: "otro" } as SessionV1.Assistant
      const small = [msg(first, text(4_000)), msg(old, tool(4_000))]
      expect(proximaEntrada(small, old, model).total).toBeLessThan(2_100)
      const big = [msg(first, text(300_000)), msg(old, tool(60_000))]
      expect(isOverflow({ cfg, model, tokens: proximaEntrada(big, old, model) })).toBe(true)
    },
  )

  test("la medida de un respaldo vale para el modelo pedido e incluye sistema y herramientas", () => {
    const pedido = msg({ ...first, model: { providerID: model.providerID, modelID: model.id } }, text(4_000))
    const respaldo = { ...ultimo, modelID: "respaldo", parentID: "first" } as SessionV1.Assistant
    const t = proximaEntrada([pedido, msg(respaldo, tool(60_000))], respaldo, model)
    expect(t.total).toBe(90_000)
    expect(isOverflow({ cfg, model, tokens: t })).toBe(true)
  })

  test("sin medición de entrada tampoco se pierde el historial", () => {
    const last = { ...ultimo, tokens: { ...tokens, input: 0, cache: { read: 0, write: 0 }, total: 0 } }
    expect(proximaEntrada([msg(first, text(320_000)), msg(last, text(4))], last, model).total).toBe(80_001)
  })
})
