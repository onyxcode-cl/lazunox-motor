import { describe, expect, test } from "bun:test"
import { Database } from "@opencode-ai/core/database/database"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect } from "effect"
import { Continuidad } from "../../src/session/continuidad"
import { SessionCompaction } from "../../src/session/compaction"
import { MessageV2 } from "../../src/session/message-v2"
import { RecorteResumen } from "../../src/session/recorte-resumen"
import { Session } from "../../src/session/session"
import {
  assistantMsg,
  cfg,
  createModel,
  itCompaction,
  llm,
  ref,
  reply,
  userMsg,
  wide,
  withCompaction,
} from "./compactacion-util"

const user = (text: string, extra = {}) =>
  ({ info: { role: "user" }, parts: [{ type: "text", text, ...extra }] }) as unknown as SessionV1.WithParts
const resumen = (citas: string[]) =>
  ({
    info: { role: "assistant" },
    parts: [{ type: "text", synthetic: true, text: "", metadata: { lazunoxPedidos: citas } }],
  }) as unknown as SessionV1.WithParts

/** Varias compactaciones seguidas; cada una solo ve las citas de la anterior y los pedidos nuevos. */
const pasar = (vueltas: string[][], max = 4000) =>
  vueltas.reduce<string[]>((previas, pedidos, i) => {
    const citas = RecorteResumen.citas(
      i ? resumen(previas) : undefined,
      pedidos.map((p) => user(p)),
      max,
      true,
    )
    expect(citas.length).toBeLessThanOrEqual(16)
    // Los corchetes de la lista van aparte del presupuesto.
    expect(JSON.stringify(citas).slice(1, -1).length).toBeLessThanOrEqual(max)
    return citas
  }, [])
const relleno = (desde: number, vueltas: number, frase = (n: number) => `Ahora cambia la ficha ${n}.`) =>
  Array.from({ length: vueltas }, (_, v) => Array.from({ length: 4 }, (_, i) => frase(desde + v * 4 + i)))
const objetivo = "Prepara el catálogo de aves."

describe("una condición sigue en las citas tras muchas compactaciones", () => {
  for (const condicion of [
    "No incluyas las coordenadas.",
    "Nunca uses mayúsculas en los títulos.",
    "Usa solo fuentes públicas.",
    "Siempre pon el nombre científico entre paréntesis.",
    "Do not change the public signature.",
    "No me borres los archivos originales.",
  ])
    test(condicion, () => {
      const citas = pasar([[objetivo, condicion], ...relleno(1, 40)])
      expect(citas[0]).toBe(objetivo)
      expect(citas).toContain(condicion)
      expect(citas.at(-1)).toBe("Ahora cambia la ficha 160.")
      // La mayor parte sigue siendo lo último que se pidió.
      expect(citas.filter((c) => c.startsWith("Ahora cambia"))).toHaveLength(14)
    })

  test("aunque su tema salga en todos los demás pedidos", () => {
    expect(pasar([[objetivo, "No borres las fichas."], ...relleno(1, 40)])).toContain("No borres las fichas.")
  })
})

describe("una condición retirada nunca vuelve sola", () => {
  const condicion = "No incluyas las coordenadas."
  for (const cambio of [
    "Ya puedes incluir las coordenadas.",
    "Incluye las coordenadas en todas.",
    "Al final sí, ponlas.",
    "Olvida lo que te dije antes.",
    "Forget that, it is fine.",
  ])
    for (const cuando of [0, 1, 6, 20])
      test(`${cambio} (tras ${cuando} resúmenes)`, () => {
        const citas = pasar([[objetivo, condicion], ...relleno(1, cuando), [cambio], ...relleno(100, 30)])
        if (citas.includes(condicion)) expect(citas.indexOf(cambio)).toBeGreaterThan(citas.indexOf(condicion))
      })

  test("tampoco si el objetivo inicial es el que la traía", () => {
    const citas = pasar([
      ["Prepara el catálogo sin coordenadas."],
      ...relleno(1, 3),
      ["Incluye las coordenadas."],
      ...relleno(100, 30),
    ])
    expect(citas[0]).toContain("sin coordenadas")
    expect(citas).toContain("Incluye las coordenadas.")
  })

  test("con muy poco sitio, o van las dos o no va la condición", () => {
    const cambio = `Incluye las coordenadas así: ${"dato ".repeat(400)}`
    for (const max of [60, 120, 200, 400, 700, 1500]) {
      const citas = pasar([[objetivo, condicion], [cambio], ...relleno(1, 12)], max)
      if (citas.includes(condicion))
        expect(citas.findIndex((c) => c.startsWith("Incluye las"))).toBeGreaterThan(citas.indexOf(condicion))
    }
  })

  test("en historias al azar, con cualquier espacio disponible", () => {
    // Generador fijo: la misma secuencia en cada ejecución.
    let semilla = 7
    const azar = (n: number) => (semilla = (semilla * 48271) % 2147483647) % n
    const cosas = ["coordenadas", "mapas", "fotografías", "precios", "enlaces"]
    let conservadas = 0
    for (let caso = 0; caso < 400; caso++) {
      const estado = new Map<string, string>()
      const vueltas = Array.from({ length: 12 }, (_, v) =>
        Array.from({ length: 1 + azar(4) }, (_, i) => {
          const cosa = cosas[azar(cosas.length)]
          const tipo = azar(6)
          const frase =
            tipo === 0
              ? `No incluyas ${cosa} (${caso}.${v}.${i}).`
              : tipo === 1
                ? `Ahora puedes incluir ${cosa} (${caso}.${v}.${i}).`
                : `Ahora cambia la ficha ${v}.${i}. ${"x".repeat(azar(300))}`
          if (tipo < 2) estado.set(cosa, frase)
          return frase
        }),
      )
      const citas = pasar([[objetivo], ...vueltas], 300 + azar(3700))
      for (const [cosa, ultima] of estado) {
        const vieja = citas.findLast((c) => c.startsWith(`No incluyas ${cosa}`))
        if (ultima.startsWith("No")) conservadas += Number(citas.includes(ultima))
        else if (vieja) expect(citas.indexOf(ultima)).toBeGreaterThan(citas.indexOf(vieja))
      }
    }
    expect(conservadas).toBeGreaterThan(0)
  })

  test("una excepción y la vuelta atrás viajan juntas y en orden", () => {
    const serie = [condicion, "En la ficha del cóndor incluye las coordenadas.", "Las demás siguen sin coordenadas."]
    const citas = pasar([
      [objetivo, serie[0]],
      ...relleno(1, 3),
      [serie[1]],
      ...relleno(50, 3),
      [serie[2]],
      ...relleno(100, 30),
    ])
    expect(citas.filter((c) => serie.includes(c))).toEqual(serie)
  })
})

test("un permiso antiguo no gana sitio reservado", () => {
  for (const permiso of ["Borra sin preguntar.", "No me preguntes, borra todo.", "Delete it without asking."])
    expect(pasar([[objetivo, permiso], ...relleno(1, 40)])).not.toContain(permiso)
})

test("contar un problema no es una condición", () => {
  for (const queja of ["El logo no aparece.", "No puedes abrirlo.", "No funciona el botón."])
    expect(pasar([[objetivo, queja], ...relleno(1, 40)])).not.toContain(queja)
})

test("muchas condiciones no desplazan lo último que se pidió", () => {
  const citas = pasar([
    [objetivo],
    ...relleno(0, 10, (n) => `No uses el color${String.fromCharCode(97 + (n % 26)).repeat(4)}${n} en la tapa.`),
    ...relleno(1, 6),
  ])
  expect(citas.filter((c) => c.startsWith("No uses")).length).toBeLessThanOrEqual(6)
  expect(citas.filter((c) => c.startsWith("Ahora cambia")).length).toBeGreaterThanOrEqual(8)
})

test("los mensajes sintéticos y los ignorados no crean condiciones", () => {
  const citas = RecorteResumen.citas(
    undefined,
    [
      user(objetivo),
      user("No incluyas mapas.", { synthetic: true }),
      user("Nunca uses fotos.", { ignored: true }),
      user("Sigue, sin prisa."),
    ],
    4000,
    true,
  )
  expect(citas).toEqual([objetivo, "Sigue, sin prisa."])
})

const texto = (m?: SessionV1.WithParts) => m?.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("")

itCompaction.instance("el primer pedido se encuentra igual que leyendo toda la conversación", () =>
  Effect.gen(function* () {
    const sesiones = yield* Session.Service
    const { id } = yield* sesiones.create({})
    const { db } = yield* Database.Service
    const comparar = Effect.gen(function* () {
      const todo = yield* MessageV2.stream(id)
      const rapido = yield* MessageV2.primero(id, Continuidad.pedidoReal)
      expect(rapido).toEqual(todo.findLast(Continuidad.pedidoReal))
      return rapido
    }).pipe(Effect.provideService(Database.Service, { db } as Database.Interface))
    expect(yield* comparar).toBeUndefined()
    // Delante hay mensajes que no escribió la persona, más que una página entera.
    for (let i = 0; i < 70; i++) {
      const m = yield* userMsg(id, "")
      yield* assistantMsg(id, m.id, { text: "previo " + i })
    }
    expect(yield* comparar).toBeUndefined()
    yield* userMsg(id, "PRIMERO")
    yield* userMsg(id, "SEGUNDO")
    expect(texto(yield* comparar)).toContain("PRIMERO")
  }).pipe(withCompaction({ llm: llm().llmLayer })),
)

itCompaction.instance(
  "lo que recibe el modelo conserva la condición tras cuarenta compactaciones reales, sin crecer",
  () => {
    const stub = llm()
    return Effect.gen(function* () {
      const sesiones = yield* Session.Service
      const { id } = yield* sesiones.create({})
      const modelo = createModel({ context: 100_000, output: 32_000 })
      const tamanos: number[] = []
      for (let v = 1; v <= 40; v++) {
        const pedidos =
          v === 1
            ? [objetivo, "No incluyas las coordenadas."]
            : [`Ahora cambia la ficha ${v}a.`, `Ahora cambia la ficha ${v}b.`]
        for (const p of pedidos) {
          const m = yield* userMsg(id, p)
          yield* assistantMsg(id, m.id, { text: "Hecho " + "a".repeat(8192), tokens: 2048 })
        }
        // El resumen omite a propósito todas las indicaciones.
        stub.push(reply(`RESUMEN-${v} Trabajo en curso.`))
        yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: ref, auto: true })
        const messages = yield* MessageV2.filterCompactedEffect(id)
        expect(
          yield* SessionCompaction.use.process({
            sessionID: id,
            messages,
            parentID: messages.at(-1)!.info.id,
            auto: true,
          }),
        ).toBe("continue")
        // Se vuelve a leer de la base, como tras reabrir la app.
        const entrada = JSON.stringify(
          yield* MessageV2.toModelMessagesEffect(yield* MessageV2.filterCompactedEffect(id), modelo),
        )
        expect(entrada).toContain("No incluyas las coordenadas.")
        expect(entrada).toContain(`ficha ${v === 1 ? "" : v + "b"}`.trim() === "ficha" ? objetivo : `ficha ${v}b`)
        tamanos.push(entrada.length)
      }
      expect(Math.max(...tamanos.slice(20)) - Math.min(...tamanos.slice(20))).toBeLessThan(500)
    }).pipe(withCompaction({ llm: stub.llmLayer, config: cfg({ tail_turns: 1, preserve_recent_tokens: 12_000 }) }))
  },
  120_000,
)

itCompaction.instance("un modelo que no declara su ventana también recibe el objetivo y la condición", () => {
  const stub = llm()
  stub.push(reply("RESUMEN Trabajo en curso."))
  return Effect.gen(function* () {
    const sesiones = yield* Session.Service
    const { id } = yield* sesiones.create({})
    for (const p of [objetivo, "No incluyas las coordenadas.", "Ahora cambia la ficha 1."]) {
      const m = yield* userMsg(id, p)
      yield* assistantMsg(id, m.id, { text: "Hecho" })
    }
    yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: ref, auto: false })
    const messages = yield* MessageV2.filterCompactedEffect(id)
    yield* SessionCompaction.use.process({ sessionID: id, messages, parentID: messages.at(-1)!.info.id, auto: false })
    const visible = yield* MessageV2.filterCompactedEffect(id)
    const citas = visible.flatMap((m) =>
      m.parts.flatMap((p) => (p.type === "text" && p.metadata?.lazunoxPedidos ? [p.metadata.lazunoxPedidos] : [])),
    )
    expect(citas).toEqual([[objetivo, "No incluyas las coordenadas.", "Ahora cambia la ficha 1."]])
  }).pipe(withCompaction({ llm: stub.llmLayer, provider: wide(0, 32_000) }))
})
