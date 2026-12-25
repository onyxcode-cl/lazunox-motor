// Verificación independiente del presupuesto total del pedido. Solo se usan textos sintéticos del ensayo.
import { test, expect } from 'bun:test'
import { PedidoPendiente } from '@/session/pedido-pendiente'
import type { SessionV1 } from '@opencode-ai/core/v1/session'

for (const [n, largo, hueco] of [[1, 48000, 8000], [12, 600, 1200], [80, 600, 8000], [120, 400, 8000]]) {
  test(`el recorte reduce el peso cuando hay ${n} partes de ${largo} caracteres y ${hueco} tokens`, () => {
    const partes = Array.from({ length: n }, (_, i) => ({ type: 'text', text: 'palabra '.repeat(largo / 8), id: 'prt_' + i }))
    const m = {parts: partes} as unknown as SessionV1.WithParts
    const inicial = PedidoPendiente.peso([m])
    const marcas = PedidoPendiente.ajustar(m,hueco)
    const cortes = new Map(marcas.map(({part,max})=> [part.id,PedidoPendiente.marcar(part,max)]))
    const modificado = { ...m, parts: m.parts.map(p => cortes.get(p.id) ?? p) }
    const fin = PedidoPendiente.peso([modificado])
    console.log(JSON.stringify({n,largo,hueco,inicial,fin,cortes:cortes.size}))
    expect(inicial).toBeGreaterThan(hueco)
    expect(fin).toBeLessThan(inicial)
  })
}
