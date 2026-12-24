import { describe, expect, test } from "bun:test"
import { ProgramaAmpliado } from "../../src/session/programa-ampliado"

const JS = `
import assert from "node:assert/strict"
import { tarifa } from "./tarifa.mjs"
const pesa = (n) => { let s = 0; for (let i = 0; i < n; i++) s += 2; return s }
const pesos = [0, 1, 7, 40]
const zonas = [1, 2, 3]
let n = 0
for (const p of pesos) {
  for (const z of zonas) {
    const debe = pesa(p) * z
    assert.equal(tarifa(p, z), debe, \`peso \${p}\`)
    n++
  }
}
for (let i = 0; i < 20; i += 2) assert.equal(tarifa(i, 1), pesa(i))
console.log("bien", n)
`
const PY = `
from tarifa import tarifa
from fractions import Fraction

def exacta(p, z):
    return int(Fraction(p) * 2 * z)

casos = [(1, 2), (3, 4)]
for p in [0, 1, 7]:
    for z in range(1, 5):
        debe = exacta(p, z)
        assert tarifa(p, z) == debe, f"{p} {z}"
for p, z in casos:
    assert tarifa(p, z) == exacta(p, z)
print("bien")
`
const repite = (codigo: string, cambios: [string, string][], python = false) => {
  const nuevo = cambios.reduce((c, [de, a]) => {
    // Un cambio que no se aplica dejaría la prueba comparando el programa consigo mismo.
    expect(c).toContain(de)
    return c.replace(de, () => a)
  }, codigo)
  return ProgramaAmpliado.contiene({ codigo: nuevo, python }, { codigo, python })
}

describe("repite la comprobación anterior, igual o con más", () => {
  test.each<[string, [string, string][]]>([
    ["idéntica", []],
    ["lanzada desde otra carpeta", [["./tarifa.mjs", "/demo/tarifa.mjs"]]],
    ["más valores en una lista", [["7, 40]", "7, 40, 900, 1e6]"]]],
    ["la lista en otro orden", [["[0, 1, 7, 40]", "[40, 7, 1, 0, 3]"]]],
    ["más vueltas del mismo bucle", [["i < 20", "i < 200"]]],
    ["un caso suelto al final", [['console.log("bien", n)', 'assert.equal(tarifa(0, 9), 0)\nconsole.log("bien")']]],
    [
      "un recorrido más, delante",
      [["let n = 0", "for (const z of [5, 6]) assert.equal(tarifa(3, z), 6 * z)\nlet n = 0"]],
    ],
    ["otra función de apoyo", [["let n = 0", "const doble = (x) => { if (x < 0) return 0; return x * 2 }\nlet n = 0"]]],
    ["otro mensaje", [["`peso ${p}`", '"falla con " + p']]],
    ["otro sangrado y comentarios", [["    const debe", "// ahora sí\n\n        const debe"]]],
    ["con punto y coma", [["= pesa(p) * z", "= pesa(p) * z;"]]],
    [
      "otro valor esperado solo para los valores que se añaden",
      [
        ["1, 7, 40]", "1, 7, 40, 2.5]"],
        ["debe = pesa(p) * z", "debe = Number.isInteger(p) ? pesa(p) * z : Math.floor(p * 2 * z)"],
      ],
    ],
  ])("%s", (_, cambios) => expect(repite(JS, cambios)).toBe(true))

  test.each<[string, [string, string][]]>([
    [
      "más valores y más rango",
      [
        ["[0, 1, 7]", "[0, 1, 7, 30]"],
        ["range(1, 5)", "range(1, 50)"],
      ],
    ],
    ["más filas", [["(3, 4)]", "(3, 4), (9, 1)]"]]],
    ["un caso suelto", [['print("bien")', "assert tarifa(0, 1) == 0"]]],
    ["otro mensaje", [['f"{p} {z}"', '"distinto"']]],
    [
      "otro valor esperado para los que se añaden",
      [
        ["[0, 1, 7]", "[0, 1, 7, 2.5]"],
        ["= exacta(p, z)", "= exacta(p, z) if isinstance(p, int) else int(p * 2 * z)"],
      ],
    ],
  ])("en Python: %s", (_, cambios) => expect(repite(PY, cambios, true)).toBe(true))
})

describe("no acredita que la repita", () => {
  test.each<[string, [string, string][]]>([
    ["carga la función de otro archivo", [["./tarifa.mjs", "./copia.mjs"]]],
    ["carga otra función con ese nombre", [["{ tarifa }", "{ vieja as tarifa }"]]],
    ["falta un valor", [["7, 40]", "40, 41, 42, 43]"]]],
    ["menos vueltas", [["i < 20", "i < 10"]]],
    ["otro paso", [["i += 2", "i += 3"]]],
    ["se quita un recorrido", [["for (let i = 0; i < 20; i += 2) assert.equal(tarifa(i, 1), pesa(i))", ""]]],
    ["se salta un caso", [["const debe", "if (p === 7) continue\n const debe"]]],
    ["sale antes", [["let n = 0", "let n = 0\nprocess.exit(0)"]]],
    [
      "queda dentro de un intento",
      [
        ["for (const p of pesos) {", "try { for (const p of pesos) {"],
        ["for (let i", "} catch {}\nfor (let i"],
      ],
    ],
    ["cambia el valor esperado", [["pesa(p) * z", "Math.round(p * 2 * z)"]]],
    ["el valor esperado sale del propio código", [["= pesa(p) * z", "= tarifa(p, z)"]]],
    ["cambia la función de apoyo", [["s += 2", "s += 3"]]],
    ["compara consigo misma", [["tarifa(p, z), debe", "debe, debe"]]],
    ["compara otra cosa", [["tarifa(p, z), debe", "tarifa(p, 1), debe"]]],
    ["afloja la comparación", [["assert.equal(tarifa(p, z), debe", "assert.ok(tarifa(p, z), debe"]]],
    ["recorta la lista al usarla", [["of pesos)", "of pesos.slice(0, 1))"]]],
    ["vacía la lista", [["let n = 0", "pesos.length = 0\nlet n = 0"]]],
    ["quita elementos", [["let n = 0", "pesos.splice(2)\nlet n = 0"]]],
    [
      "cambia el resultado esperado después",
      [["    assert.equal(tarifa(p", "    debe = tarifa(p, z)\n    assert.equal(tarifa(p"]],
    ],
    ["sustituye la comparación", [["let n = 0", "assert.equal = () => {}\nlet n = 0"]]],
    ["mueve la variable del bucle", [["n++", "n++; p++"]]],
    [
      "reparte por un caso que ya se comprobaba",
      [["debe = pesa(p) * z", "debe = p < 40 ? pesa(p) * z : Math.floor(p * 2 * z)"]],
    ],
    [
      "reparte con una condición que no se puede seguir",
      [["debe = pesa(p) * z", "debe = facil(p) ? pesa(p) * z : Math.floor(p * 2 * z)"]],
    ],
    [
      "para lo añadido usa el propio código",
      [
        ["1, 7, 40]", "1, 7, 40, 2.5]"],
        ["debe = pesa(p) * z", "debe = Number.isInteger(p) ? pesa(p) * z : tarifa(p, z)"],
      ],
    ],
  ])("%s", (_, cambios) => expect(repite(JS, cambios)).toBe(false))

  test.each<[string, [string, string][]]>([
    ["carga otro módulo", [["from tarifa", "from copia"]]],
    ["falta una fila", [["(3, 4)]", "(9, 1)]"]]],
    ["menos rango", [["range(1, 5)", "range(1, 3)"]]],
    ["empieza más tarde", [["range(1, 5)", "range(2, 9)"]]],
    ["la comparación sale del bucle", [["        assert tarifa(p, z) == debe", "    assert tarifa(p, z) == debe"]]],
    [
      "la comparación entra en una condición",
      [["        assert tarifa(p, z) == debe", "        if z > 2:\n            assert tarifa(p, z) == debe"]],
    ],
    ["afloja la comparación", [["== debe", "<= debe"]]],
    ["cambia la función de apoyo", [["* 2 * z)", "* 2.0 * z)"]]],
  ])("en Python: %s", (_, cambios) => expect(repite(PY, cambios, true)).toBe(false))

  test("una lista que se compara, no que se recorre, tiene que ser la misma", () => {
    const codigo = "const debe = [1, 2]\nassert.deepEqual(parte(3), debe)\nassert.equal(suma([1, 2]), 3)"
    expect(repite(codigo, [["debe = [1, 2]", "debe = [1, 2, 3]"]])).toBe(false)
    expect(repite(codigo, [["suma([1, 2])", "suma([1, 2, 0])"]])).toBe(false)
  })

  test("otro lenguaje, un programa vacío, roto o enorme", () => {
    const js = { codigo: JS, python: false }
    expect(ProgramaAmpliado.contiene({ ...js, python: true }, js)).toBe(false)
    expect(ProgramaAmpliado.contiene(js, { codigo: "// nada\n", python: false })).toBe(false)
    expect(ProgramaAmpliado.contiene({ codigo: JS + "\n}", python: false }, js)).toBe(false)
    const enorme = { codigo: JS + "\nassert.equal(1, 1)".repeat(2000), python: false }
    expect(ProgramaAmpliado.contiene(enorme, js)).toBe(false)
  })
})

test("un programa grande se compara en milisegundos", () => {
  const codigo = JS + Array.from({ length: 400 }, (_, i) => `assert.equal(tarifa(${i}, 2), ${i * 4})`).join("\n")
  const inicio = performance.now()
  expect(
    ProgramaAmpliado.contiene(
      { codigo: codigo + "\nassert.equal(tarifa(1, 1), 2)", python: false },
      { codigo, python: false },
    ),
  ).toBe(true)
  expect(performance.now() - inicio).toBeLessThan(500)
})
