import { describe, expect, test } from "bun:test"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { ComprobacionCambio } from "@/session/comprobacion-cambio"
import { MessageID, PartID, SessionID } from "@/session/schema"

const sessionID = SessionID.make("ses_estrictos")
const model = { providerID: ProviderV2.ID.make("local"), modelID: ModelV2.ID.make("prueba") }

/** Hechos ya guardados. Cada elemento es una respuesta; el reloj avanza con cada herramienta. */
type Hecho = { tool: string; input: Record<string, unknown>; metadata?: Record<string, unknown>; output?: string }
function historia(...respuestas: Hecho[][]) {
  let reloj = 10
  const id = MessageID.ascending()
  const mensajes: SessionV1.WithParts[] = [
    {
      info: { role: "user", sessionID, id, model, agent: "build", time: { created: 1 } },
      parts: [{ type: "text", id: PartID.ascending(), sessionID, messageID: id, text: "Corrige el cálculo" }],
    },
  ]
  for (const hechos of respuestas) {
    const messageID = MessageID.ascending()
    mensajes.push({
      info: {
        role: "assistant",
        sessionID,
        id: messageID,
        parentID: id,
        ...model,
        mode: "build",
        agent: "build",
        path: { cwd: "/p", root: "/p" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: reloj },
      },
      parts: hechos.map((h) => ({
        id: PartID.ascending(),
        sessionID,
        messageID,
        type: "tool" as const,
        tool: h.tool,
        callID: "c" + reloj,
        state: {
          status: "completed" as const,
          input: h.input,
          metadata: h.metadata ?? {},
          title: "",
          output: h.output ?? "",
          time: { start: (reloj += 10), end: (reloj += 5) },
        },
      })),
    })
  }
  return mensajes
}
const estado = (...respuestas: Hecho[][]) => ComprobacionCambio.resumir(historia(...respuestas))

const editar = (archivo = "tarifa.mjs", nombre = "tarifa", cuenta = "a * b / 3"): Hecho => ({
  tool: "edit",
  input: { filePath: `/p/${archivo}` },
  metadata: { diff: `@@ -1,3 +1,3 @@\n export function ${nombre}(a, b) {\n-  return a\n+  return ${cuenta}\n }\n` },
})
const escribir = (archivo: string, content: string): Hecho => ({
  tool: "write",
  input: { filePath: `/p/${archivo}`, content },
})
const orden = (command: string, metadata: Record<string, unknown> = {}, output = ""): Hecho => ({
  tool: "bash",
  input: { command },
  metadata: { exit: 0, ...metadata },
  output,
})

const BUCLE = "for (let i = 0; i < 99; i++) for (let j = 1; j < 20; j++) assert.equal(tarifa(i, j), suma(i, j))"
const PY = `from tarifa import tarifa
def test_rejilla():
    for i in range(99):
        for j in range(1, 20):
            assert tarifa(i, j) == suma(i, j)
`
/** Líneas añadidas a un archivo que ya existía. Con otra cabecera, un archivo creado con un parche. */
const anadir = (archivo: string, lineas: string, cabecera = "@@ -9,1 +9,9 @@\n contexto"): Hecho => ({
  tool: "edit",
  input: { filePath: `/p/${archivo}` },
  metadata: { diff: `${cabecera}\n${lineas.trimEnd().replace(/^/gm, "+")}\n` },
})
const enPy = (escrita: Hecho, o: string) => estado([editar("tarifa.py")], [escrita], [orden(o)]).estado

describe("una palabra negada en -k", () => {
  const con = (escrita: Hecho, k: string) => enPy(escrita, `pytest test_nueva.py -k '${k}'`)

  test.each(["not lenta", "rejilla and not lenta", "not LENTA"])("solo acredita si consta que no está: %s", (k) => {
    expect(con(escribir("test_nueva.py", PY), k)).toBe("suficiente")
    expect(con(anadir("test_nueva.py", PY, "@@ -0,0 +1,6 @@"), k)).toBe("suficiente")
    // Una marca de todo el archivo puede estar en lo que no se ve.
    expect(con(anadir("test_nueva.py", PY), k)).toBe("ninguna")
    expect(con(escribir("test_nueva.py", `import pytest\npytestmark = pytest.mark.lenta\n${PY}`), k)).toBe("ninguna")
    expect(con(escribir("test_nueva.py", PY.replace("def ", "@pytest.mark.lenta\ndef ")), k)).toBe("ninguna")
  })
  test("no estorba si otra alternativa la elige", () =>
    expect(con(anadir("test_nueva.py", PY), "rejilla or not lenta")).toBe("suficiente"))
  test("un número puede ser el de un caso", () => {
    expect(con(escribir("test_nueva.py", PY), "not caso2")).toBe("suficiente")
    expect(con(escribir("test_nueva.py", PY.replace("rejilla()", "rejilla(caso)")), "not caso2")).toBe("ninguna")
  })
  test("una expresión enorme no se comprueba", () => {
    const larga = Array.from({ length: 5_000 }, (_, i) => `not ajena${i}`).join(" and ")
    const inicio = performance.now()
    expect(con(escribir("test_nueva.py", `${PY}# ${"x".repeat(1_000_000)}\n`), larga)).toBe("ninguna")
    expect(performance.now() - inicio).toBeLessThan(1_000)
  })
})

describe("un ancla en -t", () => {
  const suelta = `test("rejilla fina", () => {\n  ${BUCLE}\n})\n`
  const con = (escrita: Hecho, t: string) =>
    estado([editar()], [escrita], [orden(`jest nueva.test.mjs -t '${t}'`)]).estado

  test.each(["^rejilla", "^rejilla fina$"])("no acredita si puede haber un grupo que no se ve: %s", (t) => {
    expect(con(anadir("nueva.test.mjs", suelta.replace(/^(?=.)/gm, "  ")), t)).toBe("ninguna")
    expect(con(anadir("nueva.test.mjs", suelta), t)).toBe("suficiente")
    expect(con(escribir("nueva.test.mjs", `import { tarifa } from "./tarifa.mjs"\n${suelta}`), t)).toBe("suficiente")
  })
  test("sin `^`, el grupo no estorba", () => {
    const sangrada = anadir("nueva.test.mjs", suelta.replace(/^(?=.)/gm, "  "))
    expect(con(sangrada, "rejilla")).toBe("suficiente")
    expect(con(sangrada, "fina$")).toBe("suficiente")
  })
})

describe("-k de unittest", () => {
  const CLASE = `import unittest\nfrom tarifa import tarifa\nclass Tarifa(unittest.TestCase):\n${PY.split("\n")
    .slice(1, -1)
    .map((l) => `    ${l.replace("()", "(self)")}\n`)
    .join("")}`

  test.each<[string, ComprobacionCambio.Estado]>([
    ["rejilla", "suficiente"],
    ["Tarifa", "suficiente"],
    ["test_nueva", "suficiente"],
    [".", "suficiente"],
    // No es una expresión: busca justo ese texto, y si no lo encuentra termina bien sin correr nada.
    ["rejilla or borde", "ninguna"],
    ["rejilla and test_", "ninguna"],
    ["not ajena", "ninguna"],
    // Distingue mayúsculas, y el módulo no lleva extensión.
    ["REJILLA", "ninguna"],
    ["tarifa", "ninguna"],
    ["test_nueva.py", "ninguna"],
  ])("es un texto literal: %s", (k, espera) =>
    expect(enPy(escribir("test_nueva.py", CLASE), `python3 -m unittest test_nueva.py -k '${k}'`)).toBe(espera),
  )
  test("en pytest sigue siendo una expresión", () =>
    expect(enPy(escribir("test_nueva.py", CLASE), "python3 -m pytest test_nueva.py -k 'REJILLA or borde'")).toBe(
      "suficiente",
    ))
})
