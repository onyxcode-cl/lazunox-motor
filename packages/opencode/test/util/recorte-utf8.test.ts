import { describe, expect, test } from "bun:test"
import { finalUtf8, principioUtf8 } from "@/util/recorte-utf8"

// Codificando de verdad: `Buffer.byteLength` de Bun 1.3.14 cuenta de menos los sustitutos sueltos.
const bytes = (texto: string) => Buffer.from(texto, "utf-8").length

// Referencia ingenua: el iterador de cadenas entrega puntos de código (y los sustitutos sueltos, de uno en uno).
const caben = (puntos: string[], max: number) => {
  const excede = puntos.findIndex((_, i) => bytes(puntos.slice(0, i + 1).join("")) > max)
  return excede === -1 ? puntos : puntos.slice(0, excede)
}
const principioIngenuo = (texto: string, max: number) => caben(Array.from(texto), max).join("")
const finalIngenuo = (texto: string, max: number) => {
  const puntos = Array.from(texto)
  const desde = puntos.findIndex((_, i) => bytes(puntos.slice(i).join("")) <= max)
  return desde === -1 ? "" : puntos.slice(desde).join("")
}

describe("recorte UTF-8", () => {
  test("con ASCII equivale a cortar por caracteres", () => {
    const texto = "abcdefghij".repeat(5000)
    expect(principioUtf8(texto, 30_000)).toBe(texto.slice(0, 30_000))
    expect(finalUtf8(texto, 30_000)).toBe(texto.slice(-30_000))
  })

  test.each([
    ["1 byte", "a", 1],
    ["2 bytes", "ñ", 2],
    ["3 bytes", "界", 3],
    ["4 bytes", "🙂", 4],
  ])("caracteres de %s: topes 0 a 9, exactos e intermedios", (_nombre, letra, ancho) => {
    const texto = letra.repeat(20)
    expect(bytes(letra)).toBe(ancho)
    for (const max of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) {
      const esperado = letra.repeat(Math.floor(max / ancho))
      expect(principioUtf8(texto, max)).toBe(esperado)
      expect(finalUtf8(texto, max)).toBe(esperado)
    }
  })

  test("un texto que cabe justo vuelve igual y con un byte menos pierde solo un carácter", () => {
    const texto = "añ界🙂界ña"
    expect(bytes(texto)).toBe(16)
    expect(principioUtf8(texto, 16)).toBe(texto)
    expect(finalUtf8(texto, 16)).toBe(texto)
    expect(principioUtf8(texto, 15)).toBe("añ界🙂界ñ")
    expect(finalUtf8(texto, 15)).toBe("ñ界🙂界ña")
  })

  test("topes sin sentido no fallan", () => {
    for (const max of [0, -1, NaN, -Infinity]) {
      expect(principioUtf8("hola", max)).toBe("")
      expect(finalUtf8("hola", max)).toBe("")
    }
    expect(principioUtf8("hola", Infinity)).toBe("hola")
    expect(finalUtf8("hola", Infinity)).toBe("hola")
    expect(principioUtf8("hola", 2.9)).toBe("ho")
    expect(finalUtf8("hola", 2.9)).toBe("la")
    expect(principioUtf8("", 5)).toBe("")
    expect(finalUtf8("", 5)).toBe("")
  })

  test("un emoji compuesto puede perder piezas, pero nunca queda media pareja", () => {
    const familia = "👨‍👩‍👧"
    expect(bytes(familia)).toBe(18)
    expect(principioUtf8(familia, 17)).toBe("👨‍👩‍")
    expect(finalUtf8(familia, 17)).toBe("‍👩‍👧")
    for (let max = 0; max <= 18; max++) {
      expect(principioUtf8(familia, max).isWellFormed()).toBe(true)
      expect(finalUtf8(familia, max).isWellFormed()).toBe(true)
    }
  })

  test("los sustitutos que ya venían sueltos se conservan y cuentan 3 bytes", () => {
    const alto = "\ud83d"
    const bajo = "\ude42"
    expect(principioUtf8(`a${alto}b`, 4)).toBe(`a${alto}`)
    expect(principioUtf8(`a${alto}b`, 3)).toBe("a")
    expect(finalUtf8(`a${bajo}b`, 4)).toBe(`${bajo}b`)
    expect(finalUtf8(`a${bajo}b`, 3)).toBe("b")
    // Orden invertido: no es una pareja.
    expect(principioUtf8(bajo + alto, 3)).toBe(bajo)
    expect(finalUtf8(bajo + alto, 3)).toBe(alto)
    // Uno suelto pegado a una pareja válida.
    expect(principioUtf8(alto + "🙂", 6)).toBe(alto)
    expect(finalUtf8("🙂" + bajo, 6)).toBe(bajo)
  })

  test("coincide con la versión ingenua en textos al azar, también rotos", () => {
    // Generador con semilla: si falla, se repite.
    let semilla = 20261224
    const azar = (n: number) => {
      semilla = (Math.imul(semilla, 1664525) + 1013904223) >>> 0
      return Math.floor((semilla / 2 ** 32) * n)
    }
    const piezas = [
      "a",
      "\n",
      "0",
      "ñ",
      "\u07ff",
      "\u0800",
      "界",
      "\uffff",
      "\ufffd",
      "🙂",
      "\u{10ffff}",
      "👩‍💻",
      "\ud83d",
      "\ude42",
    ]
    for (let vuelta = 0; vuelta < 4000; vuelta++) {
      const texto = Array.from({ length: azar(24) }, () => piezas[azar(piezas.length)]).join("")
      const max = azar(bytes(texto) + 4)
      const principio = principioUtf8(texto, max)
      const final = finalUtf8(texto, max)
      expect(principio).toBe(principioIngenuo(texto, max))
      expect(final).toBe(finalIngenuo(texto, max))
      expect(texto.startsWith(principio) && texto.endsWith(final)).toBe(true)
      expect(Math.max(bytes(principio), bytes(final))).toBeLessThanOrEqual(max)
      if (texto.isWellFormed()) expect(principio.isWellFormed() && final.isWellFormed()).toBe(true)
    }
  })

  test("recortar por el final trozo a trozo da lo mismo que recortar el texto entero", () => {
    const texto = "0123🙂界ñ\n".repeat(300)
    for (const [paso, max] of [
      [1, 10],
      [3, 100],
      [7, 101],
      [64, 1000],
    ] as const) {
      const puntos = Array.from(texto)
      const trozos = Array.from({ length: Math.ceil(puntos.length / paso) }, (_, i) =>
        puntos.slice(i * paso, (i + 1) * paso).join(""),
      )
      expect(trozos.reduce((cola, trozo) => finalUtf8(cola + trozo, max), "")).toBe(finalUtf8(texto, max))
    }
  })
})
