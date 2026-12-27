import { describe, expect, test } from "bun:test"
import path from "node:path"
import { LecturasSesion } from "@/session/lecturas"
import { VerificadorEditado } from "@/session/verificador-editado"
import { editDiff } from "@/tool/edit"

const ruta = path.resolve("ver.mjs")
const destinos = [{ ruta: path.resolve("empaque.mjs"), nombres: ["cajas"] }]
const guion = (cuerpo: string) =>
  `import assert from 'node:assert/strict'\nimport { cajas } from './empaque.mjs'\n${cuerpo}\n`
const uno = guion("assert.equal(cajas(3, 2), 2)")
const dos = guion("assert.equal(cajas(7, 3), 3)")
const tres = guion("assert(cajas(9, 3) === 3)")
const alta = { fin: 10, creado: uno, parche: "" }

test("solo se reconstruyen escrituras completas y ordenadas de un guion nuevo, sin código de producto", () => {
  const inicio = { ...alta, escritura: { inicio: 1, codigo: uno } }
  const escribe = (codigo: string, inicio = 11) => ({ fin: 20, escritura: { inicio, codigo }, parche: "" })
  const rec = (h: Parameters<typeof VerificadorEditado.reconstruir>[1]) =>
    VerificadorEditado.reconstruir(ruta, h, destinos)
  expect(rec([inicio, escribe(dos)])).toEqual([uno, dos])
  expect(rec([inicio, escribe(dos, 9)])).toBeUndefined()
  expect(rec([inicio, escribe(dos, 21)])).toBeUndefined()
  expect(rec([{ ...inicio, creado: undefined }, escribe(dos)])).toBeUndefined()
  expect(rec([alta, escribe(dos)])).toBeUndefined()
  expect(rec([inicio, escribe(dos + "export function suma(x) {return x + 1}")])).toBeUndefined()
  expect(rec([inicio, escribe(guion("assert.equal(1, 1)"))])).toBeUndefined()
})

describe("renombrado de índices en una comprobación", () => {
  const programa = (codigo: string, python = false) => ({ codigo, python, base: path.dirname(ruta) })
  const js = "for (let i=0; i<100; i++) for (let j=1; j<10; j++) assert.equal(tasa(i, j), i / j)"
  const cambia = js.replace(/\bi\b/g, "importe").replace(/\bj\b/g, "mes")
  test("renombrado coherente con dos bucles y Python con sangría", () => {
    expect(VerificadorEditado.renombraIndices(programa(js), programa(cambia))).toBe(true)
    const py = "for n in range(80):\n    assert doble(n) == n * 2"
    expect(VerificadorEditado.renombraIndices(programa(py, true), programa(py.replace(/\bn\b/g, "num"), true))).toBe(
      true,
    )
  })
  test.each([
    cambia.replace("100", "99"),
    cambia.replace("importe / mes", "mes / importe"),
    cambia.replaceAll("mes", "importe"),
    cambia.replaceAll("mes", "tasa"),
    cambia.replace("tasa(importe", "tasa(i"),
    cambia.replace("tasa(", "otra("),
  ])("no equivale si cambia otra exigencia · %s", (texto) => {
    expect(VerificadorEditado.renombraIndices(programa(js), programa(texto))).toBe(false)
  })
  test("un miembro o una clave abreviada también cambia la entrada", () => {
    for (const arg of ["obj.i", "{i}"]) {
      const original = js.replace("tasa(i,", "tasa(" + arg + ",")
      expect(VerificadorEditado.renombraIndices(programa(original), programa(original.replace(/\bi\b/g, "k")))).toBe(
        false,
      )
    }
  })
})

function editar(antes: string, despues: string, inicio: number, archivo = ruta) {
  return {
    fin: inicio + 2,
    parche: editDiff(archivo, antes, despues).patch,
    edicion: { inicio, versiones: VerificadorEditado.versiones(antes, despues) },
  }
}

describe("reconstrucción de un verificador editado", () => {
  const primera = editar(uno, dos, alta.fin)
  const segunda = editar(dos, tres, primera.fin)

  test("una hora final anterior al inicio invalida la edición", () => {
    const invertida = { ...primera, fin: primera.edicion.inicio - 1 }
    expect(VerificadorEditado.reconstruir(ruta, [alta, invertida], destinos)).toBeUndefined()
  })

  test("una función de cálculo local es válida si la comparación se ejecuta fuera", () => {
    for (const auxiliar of [
      "const mitad = (n) => Math.ceil(n / 2)",
      "const mitad = (n) => { let k = 0; for (let i = 0; i < n; i += 2) k++; return k }",
    ]) {
      const final = guion(auxiliar + "\nassert.equal(cajas(7, 2), mitad(7))")
      const historial = [alta, editar(uno, final, alta.fin)]
      expect(VerificadorEditado.reconstruir(ruta, historial, destinos)).toEqual([uno, final])
    }
  })

  test.each([
    "const probar = () => assert.equal(cajas(7, 3), 3)",
    "function probar() { assert.equal(cajas(7, 3), 3) }",
    "const esperado = (a, b) => cajas(a, b)\nassert.equal(cajas(7, 3), esperado(7, 3))",
  ])("una función sin ejecutar o dependiente del producto queda fuera · %s", (cuerpo) => {
    const historial = [alta, editar(uno, guion(cuerpo), alta.fin)]
    expect(VerificadorEditado.reconstruir(ruta, historial, destinos)).toBeUndefined()
  })

  test("conserva cada versión si la edición empieza justo al terminar la anterior", () => {
    expect(VerificadorEditado.reconstruir(ruta, [alta, primera, segunda], destinos)).toEqual([uno, dos, tres])
  })

  test("rechaza ediciones solapadas aunque las huellas encajen y los finales estén ordenados", () => {
    const solapada = editar(dos, tres, primera.fin - 1)
    expect(VerificadorEditado.reconstruir(ruta, [alta, primera, solapada], destinos)).toBeUndefined()
  })

  test("no deduce el texto inicial de un parche ni salta una edición sin metadatos", () => {
    expect(VerificadorEditado.reconstruir(ruta, [primera, segunda], destinos)).toBeUndefined()
    const incompleta = { fin: primera.fin, parche: primera.parche }
    expect(VerificadorEditado.reconstruir(ruta, [alta, incompleta, segunda], destinos)).toBeUndefined()
  })

  test("el parche aplicable no basta si falta o difiere una de las dos huellas", () => {
    const antes = LecturasSesion.hash(dos)
    const despues = LecturasSesion.hash(tres)
    const ajena = LecturasSesion.hash(uno)
    expect(segunda.edicion.versiones).toEqual({ antes, despues })
    for (const versiones of [{ antes }, { despues }, { antes: ajena, despues }, { antes, despues: ajena }]) {
      const cambio = { ...segunda, edicion: { ...segunda.edicion, versiones } }
      expect(VerificadorEditado.reconstruir(ruta, [alta, primera, cambio], destinos)).toBeUndefined()
    }
  })

  test("LF y CRLF comparten huella, pero importa si falta el último salto de línea", () => {
    const creado = uno.replaceAll("\n", "\r\n")
    const sinSalto = dos.trimEnd()
    const cambio = editar(creado, sinSalto, alta.fin)
    expect(cambio.edicion.versiones).toEqual({
      antes: LecturasSesion.hash(uno),
      despues: LecturasSesion.hash(sinSalto),
    })
    const historial = [
      { ...alta, creado },
      { ...cambio, parche: cambio.parche.replaceAll("\n", "\r\n") },
    ]
    expect(VerificadorEditado.reconstruir(ruta, historial, destinos)).toEqual([creado, sinSalto])
    expect(VerificadorEditado.aplicar(creado, cambio.parche, LecturasSesion.hash(dos))).toBeUndefined()
  })

  test("un parche recortado o con varios archivos invalida toda la reconstrucción sin lanzar", () => {
    const recortado = segunda.parche.slice(0, segunda.parche.lastIndexOf("\n+"))
    const otro = editDiff("otro.mjs", "a\n", "b\n").patch
    for (const parche of [recortado, segunda.parche + otro]) {
      expect(VerificadorEditado.reconstruir(ruta, [alta, primera, { ...segunda, parche }], destinos)).toBeUndefined()
    }
  })

  test("importar assert sin invocarlo invalida tanto el alta como una versión intermedia", () => {
    const mira = guion("console.log(cajas(7, 3))")
    expect(VerificadorEditado.reconstruir(ruta, [{ ...alta, creado: mira }], destinos)).toBeUndefined()
    const historial = [alta, editar(uno, mira, alta.fin), editar(mira, tres, primera.fin)]
    expect(VerificadorEditado.reconstruir(ruta, historial, destinos)).toBeUndefined()
  })

  test("la sentencia assert de Python no necesita paréntesis", () => {
    const archivo = path.resolve("ver.py")
    const creado = "from empaque import cajas\nassert cajas(3, 2) == 2\n"
    const final = "from empaque import cajas\nassert cajas(7, 3) == 3\n"
    const cambio = editar(creado, final, alta.fin, archivo)
    const objetivo = [{ ruta: path.resolve("empaque.py"), nombres: ["cajas"] }]
    expect(VerificadorEditado.reconstruir(archivo, [{ ...alta, creado }, cambio], objetivo)).toEqual([creado, final])
  })
})
