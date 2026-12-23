import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { describe, expect, test } from "bun:test"
import { Continuidad } from "../../src/session/continuidad"

const texto = (text: string, extra = {}) => ({ type: "text", text, ...extra })
const m = (id: string, role: string, parts: unknown[], info = {}) =>
  ({
    info: { id, role, agent: "build", model: { providerID: "p", modelID: "m" }, ...info },
    parts,
  }) as unknown as SessionV1.WithParts
const pide = (id: string, text: string, info = {}) => m(id, "user", [texto(text)], info)
const hace = (id: string) => m(id, "assistant", [{ type: "tool", tool: "read", state: { input: {} } }])
const resume = (id: string) => m(id, "assistant", [texto("resumen")], { summary: true })
const sigue = (id: string) => m(id, "user", [texto("sigue", { synthetic: true, metadata: { compaction_continue: true } })])
type ID = SessionV1.WithParts["info"]["id"]

/** Como lo lee el bucle: de lo más nuevo a lo más viejo, hasta que `hastaPedido` dice basta. */
function nuevos(historial: SessionV1.WithParts[], id: string) {
  const basta = Continuidad.hastaPedido(id as ID)
  const leidos: SessionV1.WithParts[] = []
  for (const x of historial.toReversed()) {
    leidos.push(x)
    if (basta(x)) break
  }
  return Continuidad.sinEmpezar(leidos.toReversed(), id as ID).map((x) => String(x.info.id))
}

describe("pedidos sin empezar al reanudar tras un resumen", () => {
  test("el último, si llegó justo antes del resumen", () => {
    expect(nuevos([pide("1", "A"), hace("2"), pide("3", "B"), resume("4"), sigue("5")], "5")).toEqual(["3"])
  })
  test("ninguno si ya tenía trabajo propio", () => {
    expect(nuevos([pide("1", "A"), hace("2"), resume("3"), sigue("4")], "4")).toEqual([])
  })
  test("todos los que llegaron mientras se trabajaba en otro, en orden", () => {
    expect(nuevos([pide("1", "A"), hace("2"), pide("3", "B"), pide("4", "C"), resume("5"), sigue("6")], "6")).toEqual(["3", "4"])
  })
  test("un reinicio a mitad del trabajo no cambia la respuesta", () => {
    const h = [pide("1", "A"), hace("2"), pide("3", "B"), pide("4", "C"), resume("5"), sigue("6"), hace("7"), hace("8")]
    expect(nuevos(h, "6")).toEqual(["3", "4"])
  })
  test("en la segunda reanudación ya cuenta lo hecho tras la primera", () => {
    const h = [pide("1", "A"), hace("2"), pide("3", "B"), resume("4"), sigue("5"), hace("6"), resume("7"), sigue("8")]
    expect(nuevos(h, "8")).toEqual([])
  })
  test("un pedido y su reenvío automático cuentan una sola vez", () => {
    const copia = m("4", "user", [texto("", { synthetic: true, metadata: { [Continuidad.ORIGINAL]: "2" } }), texto("B")])
    const h = [hace("1"), pide("2", "B"), resume("3"), copia, pide("5", "C"), resume("6"), sigue("7")]
    expect(nuevos(h, "7")).toEqual(["4", "5"])
  })
  test("el orden es el de llegada, no el de los ids", () => {
    expect(nuevos([pide("m5", "A"), hace("m6"), pide("z9", "B"), resume("m7"), sigue("m8")], "m8")).toEqual(["z9"])
  })
  test("juntos, sin mezclar los de otro agente o proveedor", () => {
    const otro = { agent: "plan" }
    expect(Continuidad.referencias([pide("1", "A"), pide("2", "B", otro), pide("3", "C")])?.texto).toBe("A\n\nC")
    expect(Continuidad.referencias([])).toBeUndefined()
  })
})
