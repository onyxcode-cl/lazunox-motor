import { describe, expect, test } from "bun:test"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect } from "effect"
import { SessionCompaction } from "@/session/compaction"
import { Consigna } from "@/session/consigna"
import { MessageV2 } from "@/session/message-v2"
import { RecorteResumen } from "@/session/recorte-resumen"
import { Session } from "@/session/session"
import { assistantMsg, createModel, itCompaction, llm, plano, ref, reply, userMsg, wide, withCompaction } from "./compactacion-util"

const filas = (n: number, lote: number) =>
  Array.from({ length: n }, (_, i) => `Registro ${lote * 1000 + i} destino ${((i * 7919) % 46656).toString(36)} x ${(i * 31) % 97} uds.`).join("\n")
const BASE = "Prepara el inventario anual."
/** `orden` son las frases que deben llegar en ese orden, dichas en los turnos `dichos`. Con `aparte`, los primeros dichos no se comparan. */
const CASOS: Record<
  string,
  { dichos: Record<number, string>; orden: string[]; siguen?: string[]; enMedio?: boolean; aparte?: number }
> = {
  "corrección breve entre mensajes enormes": {
    dichos: { 1: `${BASE} Entrega siempre en ALFA-1. No incluyas datos privados.`, 4: "Cambié la sede: desde ahora usa BETA-2." },
    orden: ["Entrega siempre en ALFA-1", "desde ahora usa BETA-2"],
    siguen: ["No incluyas datos privados."],
  },
  "corrección en medio de su propia masa": {
    dichos: { 1: `${BASE} Entrega siempre en ALFA-1. No incluyas datos privados.`, 4: "Cambié la sede: desde ahora usa BETA-2." },
    orden: ["Entrega siempre en ALFA-1", "desde ahora usa BETA-2"],
    siguen: ["No incluyas datos privados."],
    enMedio: true,
  },
  "cadena A, B, C y vuelta a A con las mismas palabras": {
    dichos: { 1: BASE, 2: "Entrega en ALFA-1.", 4: "Entrega en BETA-2.", 6: "Entrega en GAMMA-3.", 9: "Entrega en ALFA-1." },
    orden: ["Entrega en BETA-2.", "Entrega en GAMMA-3.", "Entrega en ALFA-1."],
    aparte: 2,
  },
  "corrección parcial": {
    dichos: { 1: `${BASE} Usa siempre Garamond de 11 puntos y azul marino.`, 5: "En vez de azul marino, verde oliva. Lo demás igual." },
    orden: ["Garamond de 11 puntos y azul marino", "verde oliva. Lo demás igual"],
    siguen: ["Garamond de 11 puntos"],
  },
  "retirada de una condición": {
    dichos: { 1: `${BASE} No incluyas teléfonos. Nunca pongas logotipos.`, 5: "Ya puedes incluir los teléfonos." },
    orden: ["No incluyas teléfonos.", "Ya puedes incluir los teléfonos."],
    siguen: ["Nunca pongas logotipos."],
  },
  "corrección en otros idiomas": {
    dichos: { 1: `${BASE} Entrega siempre en ALFA-1. No incluyas datos privados.`, 4: "拠点を BETA-2 に変更してください。", 7: "Bitte liefert ab heute nach GAMMA-3." },
    orden: ["Entrega siempre en ALFA-1", "拠点を BETA-2", "nach GAMMA-3."],
    siguen: ["No incluyas datos privados."],
  },
  "cita de la regla antigua sin restablecerla": {
    dichos: { 1: `${BASE} Entrega siempre en ALFA-1.`, 4: "Cambié la sede: desde ahora usa BETA-2.", 7: "¿Cuántas hubo cuando la norma era «Entrega siempre en ALFA-1»?" },
    orden: [`${BASE} Entrega siempre en ALFA-1.`, "desde ahora usa BETA-2.", "¿Cuántas hubo cuando la norma era"],
  },
}

for (const [nombre, caso] of Object.entries(CASOS))
  itCompaction.instance(
    `${nombre}: seis compactaciones con mensajes grandes`,
    () => {
      const modelo = llm()
      return Effect.gen(function* () {
        const { id } = yield* (yield* Session.Service).create({})
        for (let i = 1; i <= 12; i++) {
          const dicho = caso.dichos[i] ?? `Procesa el grupo ${i} con las instrucciones acordadas.`
          const texto = caso.enMedio ? `${filas(110, i)}\n${dicho}\n${filas(110, i + 50)}` : `${dicho}\n${filas(220, i)}`
          const pedido = yield* userMsg(id, texto)
          yield* assistantMsg(id, pedido.id, { text: `Grupo ${i} hecho.`, tokens: 9_000 })
          if (i % 2) continue
          // El resumen insiste en la regla más antigua. Las palabras de la persona tienen que ir detrás.
          modelo.push(reply(`## Objective\nRegla vigente: ${caso.orden[0]}`))
          yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: ref, auto: true })
          const messages = yield* MessageV2.filterCompactedEffect(id)
          expect(
            yield* SessionCompaction.use.process({ sessionID: id, messages, parentID: messages.at(-1)!.info.id, auto: true }),
          ).toBe("continue")
          const enviado = plano(
            yield* MessageV2.toModelMessagesEffect(yield* MessageV2.filterCompactedEffect(id), createModel({ context: 40_000, output: 4_000 })),
          )
          const dichas = Object.keys(caso.dichos).filter((n) => Number(n) <= i).length - (caso.aparte ?? 0)
          const posiciones = caso.orden.slice(0, Math.max(0, dichas)).map((frase) => enviado.lastIndexOf(frase))
          expect(posiciones).not.toContain(-1)
          expect(posiciones.toSorted((a, b) => a - b)).toEqual(posiciones)
          for (const frase of caso.siguen ?? []) expect(enviado).toContain(frase)
          expect(enviado.length).toBeLessThan(40_000)
        }
        expect(modelo.peticiones).toHaveLength(6)
      }).pipe(withCompaction({ llm: modelo.llmLayer, provider: wide(40_000, 4_000) }))
    },
    60_000,
  )

const user = (text: string) => ({ info: { role: "user" }, parts: [{ type: "text", text }] }) as unknown as SessionV1.WithParts
const resumen = ({ citas, huecos }: ReturnType<typeof RecorteResumen.seleccionar>) =>
  ({
    info: { role: "assistant" },
    parts: [{ type: "text", synthetic: true, text: "", metadata: { lazunoxPedidos: citas, lazunoxHuecos: huecos } }],
  }) as unknown as SessionV1.WithParts

describe("lo que no cabe en las citas", () => {
  test("se dice dónde falta, y el recuento sigue tras otro resumen", () => {
    const pedidos = Array.from({ length: 30 }, (_, i) => user(`Ahora cambia la ficha ${i}.`))
    const primera = RecorteResumen.seleccionar(undefined, [user(BASE), ...pedidos], 4000, true)
    const total = (s: typeof primera) => s.citas.length + s.huecos.reduce((n, h) => n + h, 0)
    expect(total(primera)).toBe(31)
    expect(primera.huecos[1]).toBe(15)
    expect(RecorteResumen.redactar(primera)).toContain('{"pedidos_omitidos":15}')
    const segunda = RecorteResumen.seleccionar(resumen(primera), [user("Ahora cambia la ficha 99."), user("Ahora cambia la tapa.")], 4000, true)
    expect(total(segunda)).toBe(33)
  })

  test("sin huecos el texto es el de siempre", () => {
    const texto = RecorteResumen.redactar(RecorteResumen.seleccionar(undefined, [user(BASE), user("Usa <b>.")], 4000, true))
    expect(texto).toEndWith(`permisos.\n["${BASE}","Usa \\u003cb>."]`)
  })

  test("un cambio que ninguna lista reconoce no cae antes que la rutina", () => {
    const rutina = Array.from({ length: 40 }, (_, i) => user(`Ahora procesa el lote ${i}.`))
    const { citas } = RecorteResumen.seleccionar(undefined, [user(`${BASE} Entrega siempre en ALFA-1.`), user("拠点を BETA-2 に変更してください。"), ...rutina], 4000, true)
    expect(citas).toContain("拠点を BETA-2 に変更してください。")
  })

  // Más pedidos que citas, y ninguna de estas reglas lleva «siempre», «nunca» ni nada parecido.
  const LUGARES = ["cerámica", "textiles", "metales", "patio", "tienda", "biblioteca", "auditorio", "jardín", "taller", "archivo"]
  const pasar = (dichos: Record<number, string>, turnos: number) =>
    Array.from({ length: turnos / 5 }, (_, v) => v).reduce<ReturnType<typeof RecorteResumen.seleccionar>[]>((hechas, v) => {
      const nuevos = Array.from({ length: 5 }, (_, k) => v * 5 + k + 1).map((i) =>
        user(`${dichos[i] ?? `Redacta la sala de ${LUGARES[i % 10]} (${i}).`}\n\nNo cambies estos datos del lote ${i}:\n${filas(60, i)}`),
      )
      return [...hechas, RecorteResumen.seleccionar(hechas.length ? resumen(hechas.at(-1)!) : undefined, nuevos, 4000, true)]
    }, [])

  test("la regla del primer pedido nunca se queda sin su cambio, aunque pasen cien pedidos", () => {
    const cambio = "Cambia el formato de las fechas: desde ahora escribe 1 de marzo de 2026."
    for (const { citas } of pasar({ 1: "Vamos a preparar la guía. Escribe las fechas como 2026-03-01.", 7: cambio }, 100).slice(1)) {
      expect(citas[0]).toContain("Escribe las fechas como 2026-03-01.")
      expect(citas.findIndex((c) => c.includes(cambio))).toBeGreaterThan(0)
    }
  })

  test("de un tema corregido muchas veces queda siempre la última", () => {
    const dichos = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [1 + i * 4, `Manda las cajas a la sede ${"ABCDEFGH"[i]}-${i}.`]))
    for (const [v, { citas }] of pasar(dichos, 80).entries()) {
      const vigente = dichos[Math.min(29, 1 + Math.floor((v * 5 + 4) / 4) * 4)]!
      expect(citas.findLast((c) => c.includes("Manda las cajas"))).toContain(vigente)
    }
  })

  test("varias reglas del primer pedido cambiadas una a una no quitan el sitio a las condiciones posteriores", () => {
    const cambios = ["Márgenes de tres centímetros.", "Tipografía Bodoni.", "Encuadernación en espiral.", "Papel reciclado."]
    const dichos: Record<number, string> = {
      1: "Prepara la guía con márgenes de dos centímetros, tipografía Garamond, encuadernación cosida y papel satinado.",
      2: "Nunca menciones los precios.",
      3: "No incluyas teléfonos.",
    }
    for (const vuelta of [0, 1, 2]) cambios.forEach((c, i) => (dichos[5 + vuelta * 6 + i] = vuelta === 2 ? c : `${c.slice(0, -1)}, versión ${"xy"[vuelta]}.`))
    for (const { citas } of pasar(dichos, 100).slice(4)) {
      const texto = citas.join("\n")
      for (const vigente of [...cambios, "Nunca menciones los precios.", "No incluyas teléfonos."]) expect(texto).toContain(vigente)
    }
  })

  test("un pedido intermedio sin palabras reconocidas también se cita", () => {
    const { citas } = RecorteResumen.seleccionar(undefined, [user("Entrega en ALFA."), user("Entregue em BETA."), user("Continúa.")], 4000, false)
    expect(citas).toEqual(["Entrega en ALFA.", "Entregue em BETA.", "Continúa."])
  })
})

describe("lo que lee quien resume cuando no cabe todo", () => {
  const armar = (conversation: string) => conversation
  const hecho = { info: { role: "assistant" }, parts: [{ type: "text", text: "Hecho. ".repeat(200) }] } as unknown as SessionV1.WithParts

  test("una corrección en un mensaje enorme llega acortada y en su sitio, no omitida", () => {
    const messages = [
      user(`${BASE} Entrega siempre en ALFA-1.`),
      hecho,
      user(`${filas(400, 1)}\nCambié la sede: desde ahora usa BETA-2.\n${filas(400, 2)}`),
      hecho,
      user("Sigue."),
      hecho,
    ]
    const r = SessionCompaction.ajustarConversacion({ messages, presupuesto: 2_000, armar, longitudMonotona: true })
    expect(r.conversation.length).toBeLessThanOrEqual(8_001)
    expect(r.conversation.indexOf("desde ahora usa BETA-2.")).toBeGreaterThan(r.conversation.indexOf("Entrega siempre en ALFA-1."))
    expect(r.conversation).toContain("[User]: Sigue.")
  })

  test("si el último pedido solo ya no cabe, va su consigna", () => {
    const messages = [user(BASE), hecho, user(`${filas(500, 1)}\nSuma solo los lotes pares.\n${filas(500, 2)}`)]
    const r = SessionCompaction.ajustarConversacion({ messages, presupuesto: 1_000, armar, longitudMonotona: true })
    expect(r.conversation.length).toBeLessThanOrEqual(4_001)
    expect(r.conversation).toContain("Suma solo los lotes pares.")
  })
})

describe("la consigna de un mensaje largo", () => {
  const importa = () => false
  test("conserva la frase distinta esté donde esté y nunca pasa del máximo", () => {
    for (const donde of [0, 1, 60, 119, 120])
      for (const max of [100, 300, 1200]) {
        const lineas = filas(120, 1).split("\n")
        lineas.splice(donde, 0, "Usa BETA desde hoy, por favor.")
        const texto = Consigna.extraer(lineas.join("\n"), max, importa)
        expect(texto).toContain("Usa BETA desde hoy, por favor.")
        expect(texto.length).toBeLessThanOrEqual(max)
      }
  })

  test("una lista de reglas parecidas dentro de una tabla no es masa", () => {
    const reglas = Array.from({ length: 10 }, (_, i) => `- Pon tinta ${"abcdefghij"[i]}.`).join("\n")
    expect(Consigna.extraer(`${reglas}\n${filas(300, 1)}`, 1200, importa)).toStartWith(reglas)
  })

  test("sin frases ni líneas conserva los extremos sin partir un emoji", () => {
    const texto = Consigna.extraer("😀".repeat(5000), 101, importa)
    expect(texto.isWellFormed()).toBe(true)
    expect(texto.length).toBeLessThanOrEqual(101)
  })

  test("reconoce su propia copia recortada y no la confunde con otro mensaje", () => {
    const largo = `Entrega en ALFA.\n${filas(100, 1)}\nGracias.`
    const corto = Consigna.extraer(largo, 200, importa)
    expect(Consigna.mismo(corto, largo)).toBe(true)
    expect(Consigna.mismo(corto, `Entrega en BETA.\n${filas(100, 1)}\nGracias.`)).toBe(false)
    expect(Consigna.mismo("Entrega en ALFA.", largo)).toBe(false)
  })
})
