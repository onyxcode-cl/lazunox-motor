import { describe, expect, test } from "bun:test"
import { finalUtf8, principioUtf8, recortarLineas, splitCharacter } from "@/util/recorte-utf8"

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

  test("un sustituto que ya venía suelto sale como U+FFFD y cuenta 3 bytes", () => {
    const alto = "\ud83d"
    const bajo = "\ude42"
    expect(principioUtf8(`a${alto}b`, 5)).toBe("a\ufffdb")
    expect(principioUtf8(`a${alto}b`, 4)).toBe("a\ufffd")
    expect(principioUtf8(`a${alto}b`, 3)).toBe("a")
    expect(finalUtf8(`a${bajo}b`, 4)).toBe("\ufffdb")
    expect(finalUtf8(`a${bajo}b`, 3)).toBe("b")
    // Uno suelto pegado a una pareja válida, y una pareja partida por la ventana que se codifica.
    expect(principioUtf8(alto + "🙂", 6)).toBe("\ufffd")
    expect(finalUtf8("🙂" + bajo, 6)).toBe("\ufffd")
    expect(principioUtf8("aa🙂", 3)).toBe("aa")
    expect(finalUtf8("🙂aa", 3)).toBe("aa")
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
      expect(principio).toBe(principioIngenuo(texto, max).toWellFormed())
      expect(final).toBe(finalIngenuo(texto, max).toWellFormed())
      expect(texto.toWellFormed().startsWith(principio) && texto.toWellFormed().endsWith(final)).toBe(true)
      expect(Math.max(bytes(principio), bytes(final))).toBeLessThanOrEqual(max)
      expect(principio.isWellFormed() && final.isWellFormed()).toBe(true)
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

  // Contrato con el que lo usa OpenCode v2.6.7 (packages/core/src/shell.ts) al leer una ventana de bytes.
  test("splitCharacter: carácter que cruza el corte, final aún abierto y bytes rotos", () => {
    const texto = Buffer.from("a界🙂")
    expect([0, 1, 4, 8].map((corte) => splitCharacter(texto, corte, false))).toEqual(Array(4).fill(undefined))
    expect([2, 3].map((corte) => splitCharacter(texto, corte, false))).toEqual(Array(2).fill({ start: 1, end: 4 }))
    expect([5, 6, 7].map((corte) => splitCharacter(texto, corte, false))).toEqual(Array(3).fill({ start: 4, end: 8 }))
    const abierto = Buffer.from([0x61, 0xe7, 0x95])
    expect(splitCharacter(abierto, 3, true)).toEqual({ start: 1, end: undefined })
    expect(splitCharacter(abierto, 3, false)).toBeUndefined()
    expect(splitCharacter(Buffer.from([0x80, 0x80, 0x80, 0x80]), 4, true)).toBeUndefined()
    expect(splitCharacter(Buffer.from([0xe7, 0x41, 0x42]), 1, true)).toBeUndefined()
  })
})

describe("recorte por líneas", () => {
  const tope = { maxLines: 100, maxBytes: 1000 }
  const tail = (texto: string) => recortarLineas(texto.split("\n"), { ...tope, direction: "tail" })
  const head = (texto: string) => recortarLineas(texto.split("\n"), { ...tope, direction: "head" })

  // Adaptado de OpenCode v2.6.7, packages/core/test/tool-output.test.ts (MIT): un solo extremo con todo el tope.
  test("snaps to whole lines around a long line when they fill over half of the limit", () => {
    const texto = ["a".repeat(600), "x".repeat(5000), "b".repeat(600)].join("\n")
    expect(head(texto)).toEqual({ text: "a".repeat(600), lines: 1, porBytes: true, cortada: false })
    expect(tail(texto)).toEqual({ text: "b".repeat(600), lines: 1, porBytes: true, cortada: false })
  })

  test("si las líneas enteras llenan la mitad o menos, se corta dentro de la larga", () => {
    const texto = ["a".repeat(300), "x".repeat(5000), "b".repeat(300)].join("\n")
    expect(head(texto)).toEqual({
      text: "a".repeat(300) + "\n" + "x".repeat(699),
      lines: 2,
      porBytes: true,
      cortada: true,
    })
    expect(tail(texto)).toEqual({
      text: "x".repeat(699) + "\n" + "b".repeat(300),
      lines: 2,
      porBytes: true,
      cortada: true,
    })
    // El borde: 500 de 1.000 aún corta; 501 ya no.
    expect(tail("x".repeat(5000) + "\n" + "b".repeat(500)).cortada).toBe(true)
    expect(tail("x".repeat(5000) + "\n" + "b".repeat(501))).toMatchObject({ text: "b".repeat(501), cortada: false })
  })

  test("línea larga al final, con salto, y con caracteres de 3 bytes", () => {
    expect(tail("corta\n" + "x".repeat(5000)).text).toBe("x".repeat(1000))
    expect(tail("x".repeat(5000) + "\n").text).toBe("x".repeat(999) + "\n")
    expect(head("\n" + "x".repeat(5000)).text).toBe("\n" + "x".repeat(999))
    expect(tail("界".repeat(5000) + "\nfin").text).toBe("界".repeat(332) + "\nfin")
    expect(head("fin\n" + "界".repeat(5000)).text).toBe("fin\n" + "界".repeat(332))
  })

  test("el tope de líneas manda: no se añade un trozo de más", () => {
    const lineas = ["x".repeat(5000), "a", "b"]
    expect(recortarLineas(lineas, { maxLines: 2, maxBytes: 1000, direction: "tail" })).toEqual({
      text: "a\nb",
      lines: 2,
      porBytes: false,
      cortada: false,
    })
  })

  test("contraste al azar: igual que antes si las enteras pasan de la mitad; si no, el extremo más largo que cabe", () => {
    // Lo que se hacía hasta ahora: solo líneas enteras.
    const soloEnteras = (lineas: string[], maxLines: number, maxBytes: number, direction: "head" | "tail") => {
      const cuantas = lineas.findIndex((_, i) => {
        const trozo = direction === "head" ? lineas.slice(0, i + 1) : lineas.slice(lineas.length - i - 1)
        return trozo.length > maxLines || bytes(trozo.join("\n")) > maxBytes
      })
      if (cuantas === -1) return lineas
      return direction === "head" ? lineas.slice(0, cuantas) : lineas.slice(lineas.length - cuantas)
    }
    let semilla = 116
    const azar = (n: number) => {
      semilla = (Math.imul(semilla, 1664525) + 1013904223) >>> 0
      return Math.floor((semilla / 2 ** 32) * n)
    }
    const piezas = ["a", "\n", "\n", "ñ", "界", "🙂", "palabra", "x".repeat(20), "界".repeat(30)]
    const vistos = { iguales: 0, cortadas: 0 }
    for (let vuelta = 0; vuelta < 3000; vuelta++) {
      const texto = Array.from({ length: 1 + azar(30) }, () => piezas[azar(piezas.length)]).join("")
      const lineas = texto.split("\n")
      const maxLines = 1 + azar(8)
      const maxBytes = 1 + azar(80)
      for (const direction of ["head", "tail"] as const) {
        const enteras = soloEnteras(lineas, maxLines, maxBytes, direction)
        const visto = recortarLineas(lineas, { maxLines, maxBytes, direction })
        expect(bytes(visto.text)).toBeLessThanOrEqual(maxBytes)
        expect(visto.lines).toBeLessThanOrEqual(maxLines)
        expect(visto.text.isWellFormed() && !visto.text.includes("\ufffd")).toBe(true)
        expect(direction === "head" ? texto.startsWith(visto.text) : texto.endsWith(visto.text)).toBe(true)
        const pasaDeLaMitad = bytes(enteras.join("\n")) * 2 > maxBytes
        // Sin cortar solo por un motivo: ya llenan más de la mitad, no quedan líneas o no cabe ni un carácter más.
        if (!visto.cortada && !pasaDeLaMitad && enteras.length < Math.min(maxLines, lineas.length))
          expect(maxBytes - bytes(enteras.join("\n")) - (enteras.length ? 1 : 0)).toBeLessThan(4)
        if (pasaDeLaMitad || !visto.cortada) {
          expect(visto).toMatchObject({ text: enteras.join("\n"), lines: enteras.length, cortada: false })
          vistos.iguales++
          continue
        }
        expect(visto.lines).toBe(enteras.length + 1)
        // El trozo es el más largo que cabe: con un carácter más se pasaría.
        expect(bytes(visto.text)).toBeGreaterThan(maxBytes - 4)
        vistos.cortadas++
      }
    }
    expect(Math.min(vistos.iguales, vistos.cortadas)).toBeGreaterThan(500)
  })
})
