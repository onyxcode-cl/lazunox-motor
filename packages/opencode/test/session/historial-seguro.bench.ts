// Ejecutar desde packages/opencode con bun run test/session/historial-seguro.bench.ts.
// Mide una sola normalización local. Excluye la creación del historial, el SDK y la red.
import { strictEqual } from "node:assert"
import type { ModelMessage } from "ai"
import { HistorialSeguro } from "../../src/session/historial-seguro"

for (const repetido of [false, true]) {
  const pares = 1_000
  const historial = Array.from({ length: pares }, (_, i): ModelMessage[] => {
    const toolCallId = repetido ? "call" : `call_${i}`
    const toolName = "read"
    return [
      { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName, input: { filePath: `${i}.txt` } }] },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId, toolName, output: { type: "text", value: String(i) } }],
      },
    ]
  }).flat()
  const lote = repetido ? 2 : 50
  const medir = () => {
    let cambios = 0
    const inicio = performance.now()
    for (let i = 0; i < lote; i++) cambios += HistorialSeguro.normalizar(historial).cambios.length
    const ms = (performance.now() - inicio) / lote
    strictEqual(cambios, repetido ? lote * (pares - 1) : 0)
    return ms
  }
  for (let i = 0; i < 4; i++) medir()
  const mediana = Array.from({ length: 15 }, medir).sort((a, b) => a - b)[7]
  console.log(`${pares} pares, ids ${repetido ? "repetidos" : "únicos"}, mediana ${mediana.toFixed(3)} ms`)
}
