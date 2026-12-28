import { describe, expect, test } from "bun:test"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { RecorteResumen } from "@/session/recorte-resumen"
import { AJUSTE } from "./conversaciones-ajuste"
import { tanda } from "./conversaciones-medir"
import { RESERVA } from "./conversaciones-reserva"
import { RESERVA2 } from "./conversaciones-reserva2"
import { RESERVA3 } from "./conversaciones-reserva3"

const user = (text: string) =>
  ({ info: { role: "user" }, parts: [{ type: "text", text }] }) as unknown as SessionV1.WithParts
type Elegido = ReturnType<typeof RecorteResumen.seleccionar>
const resumen = ({ citas, huecos, dudosas }: Elegido) =>
  ({
    info: { role: "assistant" },
    parts: [
      {
        type: "text",
        synthetic: true,
        text: "",
        metadata: { lazunoxPedidos: citas, lazunoxHuecos: huecos, lazunoxDudosas: dudosas },
      },
    ],
  }) as unknown as SessionV1.WithParts
/** Una compactación cada cuatro mensajes. Devuelve lo que se cita tras cada una. */
const pasar = (dichos: string[], max = 4000) =>
  Array.from({ length: Math.ceil(dichos.length / 4) }, (_, v) => dichos.slice(v * 4, v * 4 + 4)).reduce<Elegido[]>(
    (hechas, nuevos) => [
      ...hechas,
      RecorteResumen.seleccionar(hechas.length ? resumen(hechas.at(-1)!) : undefined, nuevos.map(user), max, true),
    ],
    [],
  )
const serie = (n: number, pide = (i: number) => `Ahora procesa el lote ${i}.`) =>
  Array.from({ length: n }, (_, i) => pide(i + 1))
const REGLA = ["Haz el catálogo con una foto por producto.", "Cambia a dos fotos por producto."]

describe("en conversaciones al azar, lo último que se dijo de cada tema", () => {
  for (const [nombre, idiomas, tope] of [
    ["con las que se ajustó", AJUSTE, 0],
    ["con la primera reserva", RESERVA, 0.002],
    ["con la segunda reserva", RESERVA2, 0.002],
    ["con la tercera, que no sirvió para ajustar nada", RESERVA3, 0],
  ] as const)
    test(
      nombre,
      () => {
        const filas = tanda(idiomas, 16)
        const suma = (k: "revisadas" | "vigentes" | "obsoletas") => filas.reduce((n, f) => n + f[k], 0)
        expect(filas.flatMap((f) => f.fallos.filter((x) => x.startsWith("TOPE")))).toEqual([])
        expect(suma("obsoletas") / suma("revisadas")).toBeLessThanOrEqual(tope)
        expect(suma("vigentes") / suma("revisadas")).toBeGreaterThan(0.85)
      },
      60_000,
    )
})

describe("una respuesta breve va con lo que contesta", () => {
  test("no se separa de la regla que cambia, aunque no nombre el tema", () => {
    for (const { citas } of pasar([...REGLA, "Mejor tres.", ...serie(60)]))
      expect(citas.slice(0, 3)).toEqual([...REGLA, "Mejor tres."])
  })

  test("si contesta a otra cosa, no queda detrás de la regla como si la cambiara", () => {
    for (const { citas, huecos } of pasar([
      ...REGLA,
      ...serie(3),
      "Haz dos portadas de prueba.",
      "Mejor tres.",
      ...serie(60),
    ])) {
      const i = citas.indexOf("Mejor tres.")
      if (i < 0) continue
      expect(citas[i - 1]).toBe("Haz dos portadas de prueba.")
      expect(huecos[i]).toBe(0)
    }
  })

  test("con rutina en medio no se sabe a qué contesta: van las dos en su orden", () => {
    const { citas } = pasar([...REGLA, "Ahora procesa el lote 1.", "Mejor tres.", ...serie(40).slice(1)]).at(-1)!
    expect(citas.slice(0, 4)).toEqual([...REGLA, "Ahora procesa el lote 1.", "Mejor tres."])
  })

  test("la misma respuesta a dos preguntas se cita las dos veces", () => {
    const { citas } = pasar([...REGLA, "Mejor tres.", "Haz dos portadas de prueba.", "Mejor tres.", ...serie(40)]).at(
      -1,
    )!
    expect(citas.slice(0, 5)).toEqual([...REGLA, "Mejor tres.", "Haz dos portadas de prueba.", "Mejor tres."])
  })

  test("tras dos resúmenes cada uno de tres encargos conserva su propia corrección idéntica", () => {
    const dichos = [
      "Prepara dos fotos para cada producto del catálogo.",
      "Mejor tres.",
      "Escribe dos versiones de la carta de presentación.",
      "Mejor tres.",
      "Incluye dos ejemplos en la guía de uso.",
      "Mejor tres.",
    ]
    const [primero, segundo] = pasar(dichos)
    expect(primero.citas).toEqual(dichos.slice(0, 4))
    expect(segundo.citas).toEqual(dichos)
    expect(segundo.huecos).toEqual([0, 0, 0, 0, 0, 0])
  })

  test("dos pedidos iguales y acumulativos conservan ambos pasos", () => {
    const dichos = ["El total es diez.", "Suma uno.", "Suma uno."]
    expect(pasar(dichos)[0].citas).toEqual(dichos)
  })

  test("repetir la misma instrucción breve en cadena no desplaza la corrección anterior", () => {
    const { citas } = pasar([...REGLA, ...serie(40, () => "Continúa.")]).at(-1)!
    expect(citas.slice(0, 2)).toEqual(REGLA)
    expect(citas.filter((c) => c === "Continúa.").length).toBeLessThanOrEqual(2)
    expect(citas.at(-1)).toBe("Continúa.")
  })

  test("si también se repite el antecedente, las copias de la respuesta siguen acotadas", () => {
    const par = ["Haz dos versiones de la misma portada.", "Mejor tres."]
    const { citas } = pasar([...REGLA, ...Array.from({ length: 20 }, () => par).flat()]).at(-1)!
    expect(citas.slice(0, 2)).toEqual(REGLA)
    expect(citas.filter((c) => c === par[1]).length).toBeLessThanOrEqual(2)
    expect(citas.at(-1)).toBe(par[1])
  })
})

describe("una serie de pedidos iguales cuenta como uno", () => {
  test("que repita el tema de una regla no rompe su cadena de cambios", () => {
    const dichos = [
      "Usa siempre azul en los títulos.",
      "Desde ahora el color de los títulos es verde.",
      "Ahora los títulos en rojo.",
    ]
    for (const { citas } of pasar([...dichos, ...serie(60, (i) => `Cambia los títulos del bloque ${i}.`)]))
      expect(citas.slice(0, 3)).toEqual(dichos)
  })

  test("uno de la serie que sí cambia algo no se pierde entre los demás", () => {
    const { citas } = pasar([
      REGLA[0],
      ...serie(6),
      "Ahora procesa el lote 7, pero en rojo.",
      ...serie(40).slice(7),
    ]).at(-1)!
    expect(citas).toContain("Ahora procesa el lote 7, pero en rojo.")
  })

  test("si lo que cambia es una cifra, queda la última", () => {
    const cambios = [3, 4, 5, 6].map((n) => `Pon ${n} fotos por producto.`)
    for (const { citas } of pasar(["Haz el catálogo.", ...cambios, ...serie(60)]).slice(1))
      expect(citas.findLast((c) => c.startsWith("Pon "))).toBe("Pon 6 fotos por producto.")
  })
})

describe("si no cabe lo que cambió una regla", () => {
  const cambio = `Cambia a dos fotos por producto, y ten en cuenta ${Array.from({ length: 60 }, (_, i) => `asunto${"abcdefghij"[i % 10]}${i}`).join(" ")}.`
  const [primera, segunda] = pasar([REGLA[0], cambio, ...serie(10)], 100)

  test("la cita lo dice, y lo sigue diciendo tras otro resumen", () => {
    expect(primera.citas).not.toContain(cambio)
    for (const elegido of [primera, segunda]) {
      expect(elegido.dudosas[0]).toBe(true)
      expect(RecorteResumen.redactar(elegido)).toContain(
        `{"cita":${JSON.stringify(elegido.citas[0])},"sin_confirmar":true}`,
      )
    }
  })

  test("si cabe no se avisa de nada", () => {
    const [elegido] = pasar([...REGLA, "Mejor tres."])
    expect(elegido.dudosas).toEqual([false, false, false])
    expect(RecorteResumen.redactar(elegido)).not.toContain("sin_confirmar")
  })
})
