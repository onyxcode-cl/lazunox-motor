import { describe, expect, test } from "bun:test"
import { ValorEsperado } from "@/session/valor-esperado"

const py = (codigo: string) => ({ python: true, codigo })
const js = (codigo: string) => ({ python: false, codigo })
const tabla = py(`from reparto import grupos as medir
for n in range(70):
    for k in range(1, 23):
        referencia = (n + k - 1) // k
        assert medir(n, k) == referencia, (n, k)
`)
const igualdad = "medir(n, k) == referencia"
const python = (condicion: string) => py("import math\n" + tabla.codigo.replace(igualdad, condicion))
const barrido = js(`import assert from "node:assert/strict"
import { grupos } from "./reparto.mjs"
for (let n = 0; n < 70; n++)
  for (let k = 1; k < 23; k++) {
    const esperado = Math.ceil(n / k)
    assert.equal(grupos(n, k), esperado)
  }`)
const reemplaza = (nuevo: string) => js(barrido.codigo.replace("assert.equal(grupos(n, k), esperado)", nuevo))

describe("cambio de criterio antes de la primera ejecución", () => {
  test("la igualdad pasa a admitir un error de una unidad", () => {
    const nuevo = python("math.isclose(medir(n, k), referencia, abs_tol=1)")
    expect(ValorEsperado.debilita(nuevo, tabla, ["medir"])).toBe(true)
    expect(ValorEsperado.debilita(tabla, nuevo, ["medir"])).toBe(false)
    expect(ValorEsperado.debilita(nuevo, tabla, ["grupos"])).toBe(false)
    expect(ValorEsperado.debilita(python("abs(referencia - medir(n, k)) <= 1"), tabla, ["medir"])).toBe(true)
    const jsNuevo = reemplaza("assert.ok(Math.abs(grupos(n, k) - esperado) < 2)")
    expect(ValorEsperado.debilita(jsNuevo, barrido, ["grupos"])).toBe(true)
  })

  test("la propia llamada sustituye a la cuenta de referencia", () => {
    const nuevo = py(tabla.codigo.replace("(n + k - 1) // k", "medir(n, k)"))
    expect(ValorEsperado.debilita(nuevo, tabla, ["medir"])).toBe(true)
    expect(ValorEsperado.debilita(python("medir(n, k) == medir(n, k)"), tabla, ["medir"])).toBe(true)
    const doble = js(barrido.codigo.replace("Math.ceil(n / k)", "grupos(n, k)"))
    expect(ValorEsperado.debilita(doble, barrido, ["grupos"])).toBe(true)
    expect(ValorEsperado.debilita(js("assert(f(x) === f(x))"), js("assert(f(x) === x)"), ["f"])).toBe(true)
  })

  test("la igualdad queda anulada por una disyunción siempre cierta", () => {
    expect(ValorEsperado.debilita(python("medir(n, k) == referencia or True"), tabla, ["medir"])).toBe(true)
    const siempre = reemplaza("assert.ok(grupos(n, k) === esperado || true)")
    expect(ValorEsperado.debilita(siempre, barrido, ["grupos"])).toBe(true)
  })

  for (const condicion of [
    "medir(n, k) == referencia or False",
    "medir(n, k) == referencia or k == 1",
    "medir(n, k) == referencia, 'or True'",
    "medir(n, k) == medir(k, n)",
    "medir(n, k) == otro(n, k)",
    "medir(n, k) == referencia  # math.isclose(medir(n, k), referencia, abs_tol=1)",
    "math.isclose(medir(n, k), referencia, abs_tol=0)",
    "math.isclose(medir(n, k), referencia, abs_tol=1e-9)",
    "math.isclose(medir(n, k), referencia, abs_tol=limite)",
    "math.isclose(medir(k, n), referencia, abs_tol=1)",
    "math.isclose(medir(n, k), otro, abs_tol=1)",
    "abs(medir(n, k) - referencia) < 1",
    "medir(n, k) == referencia and abs(medir(n, k) - referencia) < 5",
  ]) {
    test(`no se demuestra que reste valor a la comparación: ${condicion}`, () => {
      expect(ValorEsperado.debilita(python(condicion), tabla, ["medir"])).toBe(false)
    })
  }

  test("reorganizar la aserción con unittest o raise mantiene el contraste", () => {
    const unidad = py(`import unittest
from reparto import grupos as medir
class Casos(unittest.TestCase):
    def test_rejilla(self):
        for n in range(70):
            for k in range(1, 23):
                self.assertEqual(medir(n, k), (n + k - 1) // k)
`)
    const sale = py(
      tabla.codigo.replace(
        "assert medir(n, k) == referencia, (n, k)",
        "if medir(n, k) != referencia: raise SystemExit(1)",
      ),
    )
    expect(ValorEsperado.debilita(unidad, tabla, ["medir"])).toBe(false)
    expect(ValorEsperado.debilita(sale, tabla, ["medir"])).toBe(false)
  })

  test("salir con error, contar fallos, extraer una función o calcular de otra forma", () => {
    const contador = reemplaza("if (grupos(n, k) !== esperado) fallos++")
    const alternativas = [
      reemplaza("if (grupos(n, k) !== esperado) process.exit(1)"),
      js("let fallos = 0\n" + contador.codigo + "\nassert.equal(fallos, 0)"),
      js(barrido.codigo.replace("for (let n", "function verifica() { for (let n") + "\n}\nverifica()"),
      js(
        barrido.codigo.replace(
          "Math.ceil(n / k)",
          "(() => { let q = 0; for (let r = n; r > 0; r -= k) q++; return q })()",
        ),
      ),
    ]
    for (const otra of alternativas) expect(ValorEsperado.debilita(otra, barrido, ["grupos"])).toBe(false)
  })

  test("corregir una tabla o recorrer menos casos no demuestra que el oráculo se amoldó", () => {
    const lista = js("const casos = [[1,3,1],[4,3,1]]; for (const [n,k,r] of casos) assert.equal(grupos(n,k),r)")
    expect(ValorEsperado.debilita(js(lista.codigo.replace("4,3,1", "4,3,2")), lista, ["grupos"])).toBe(false)
    const corta = js(barrido.codigo.replace("n < 70", "n < 30"))
    expect(ValorEsperado.debilita(corta, barrido, ["grupos"])).toBe(false)
  })

  test("redondeo de coma flotante", () => {
    const decimal = js(barrido.codigo.replace("Math.ceil(n / k)", "n * 11 / (k * 10)"))
    const margen = js(
      decimal.codigo.replace(
        "assert.equal(grupos(n, k), esperado)",
        "assert.ok(Math.abs(grupos(n, k) - esperado) < 1e-9)",
      ),
    )
    expect(ValorEsperado.debilita(margen, decimal, ["grupos"])).toBe(false)
  })
})
