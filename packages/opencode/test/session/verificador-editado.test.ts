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

describe("reparaciones locales de un guion Python", () => {
  const ver = path.resolve("comprobar.py")
  const cambios = [{ ruta: path.resolve("tarifa.py"), nombres: ["cargo"] }]
  const calculo = "(m + d - 1) // d"
  const roto = "int(str(m) + d)"
  const igualdad = "assert cargo(m, d) == valor, (m, d)"
  const guarda = "if cargo(m, d) != valor:\n            raise SystemExit(f'{m}/{d}')"
  const programa = (cuenta: string, exige = igualdad) =>
    "from tarifa import cargo\n\nfor m in range(90):\n    for d in range(1, 15):\n        valor = " +
    cuenta +
    "\n        " +
    exige +
    "\n"
  const original = programa(calculo)
  const revisado = programa(calculo, guarda)
  const mal = programa(roto)
  const cambiosDe = (a: string, b: string) => [
    { fin: 10, parche: "", creado: a, escritura: { inicio: 1, codigo: a } },
    { fin: 30, parche: "", escritura: { inicio: 20, codigo: b } },
  ]
  const ok = { id: "segunda", inicio: 31, exit: 0, salida: "" }
  const traza =
    'Traceback (most recent call last):\n  File "' +
    ver +
    '", line 5, in <module>\n    valor = ' +
    roto +
    "\n                ~~~~~~~^~~\nTypeError: incompatible types\n"
  const fallo = { id: "primera", inicio: 11, exit: 1, salida: traza }
  const revisa = (a: string, b: string, ejecuciones = [ok]) =>
    VerificadorEditado.reparacion(ver, cambiosDe(a, b), cambios, ejecuciones)
  const previa = { ...ok, id: "inicial", inicio: 12 }
  const ambas = [previa, ok]
  const ampliar = revisado.replace("90", "200").replace("1, 15", "1, 61")
  const conParche = (a: string, b: string) =>
    VerificadorEditado.reparacion(ver, [cambiosDe(a, b)[0]!, editar(a, b, 20, ver)], cambios, ambas)

  test("una guarda inversa que termina con error exige el mismo resultado", () => {
    expect(revisa(original, revisado)).toEqual({ textos: [original, revisado] })
    const conError = revisado.replace("SystemExit(f'{m}/{d}')", "AssertionError((m, d))")
    expect(revisa(original, conError, ambas)).toEqual({ textos: [original, conError] })
    expect(conParche(original, conError)).toEqual({ textos: [original, conError] })
    expect(revisa(original, revisado, [fallo, ok])).toBeUndefined()
  })
  test("se puede ampliar cada rango tras haber ejecutado las dos versiones de la guarda", () => {
    expect(revisa(revisado, ampliar, ambas)).toEqual({ textos: [revisado, ampliar] })
    expect(conParche(revisado, ampliar)).toEqual({ textos: [revisado, ampliar] })
    expect(revisa(revisado, ampliar)).toBeUndefined()
    expect(revisa(revisado, ampliar, [fallo, ok])).toBeUndefined()
    expect(revisa(revisado, ampliar, [previa, { ...ok, exit: 1 }])).toBeUndefined()
    const alta = cambiosDe(revisado, ampliar)
    expect(VerificadorEditado.reparacion(ver, alta, [{ ruta: ver, nombres: ["cargo"] }], ambas)).toBeUndefined()
  })
  test("la guarda requiere las dos huellas y un parche completo en orden", () => {
    const inicial = cambiosDe(revisado, ampliar)[0]!
    const cambio = editar(revisado, ampliar, 20, ver)
    const valida = (e: Parameters<typeof VerificadorEditado.reparacion>[1][number]) =>
      VerificadorEditado.reparacion(ver, [inicial, e], cambios, ambas)
    const firmas = cambio.edicion.versiones
    expect(firmas).toBeDefined()
    for (const versiones of [undefined, { ...firmas, antes: "otro" }, { ...firmas, despues: "otro" }])
      expect(valida({ ...cambio, edicion: { inicio: 20, versiones } })).toBeUndefined()
    expect(valida({ ...cambio, parche: cambio.parche.replace("200", "3") })).toBeUndefined()
    expect(valida({ ...cambio, edicion: { ...cambio.edicion, inicio: 9 } })).toBeUndefined()
    expect(valida({ ...cambio, escritura: { inicio: 20, codigo: ampliar } })).toBeUndefined()
  })
  test.each([
    ampliar.replace("200", "80"),
    ampliar.replace("1, 61", "1, 10"),
    ampliar.replace("1, 61", "2, 61"),
    ampliar.replace("1, 61", "1, 61, 2"),
    ampliar.replace("200", "9007199254740993"),
    ampliar.replace("200", "limite"),
    ampliar.replace(calculo, "m // d"),
    ampliar.replace("f'{m}/{d}'", "256"),
    ampliar.replace("f'{m}/{d}'", "None"),
    ampliar.replace("f'{m}/{d}'", "False"),
    ampliar.replace("f'{m}/{d}'", "0"),
    ampliar.replace("cargo(m, d)", "cargo(d, m)"),
  ])("una ampliación no disimula una comparación perdida (%#)", (codigo) => {
    expect(revisa(revisado, codigo, ambas)).toBeUndefined()
    expect(conParche(revisado, codigo)).toBeUndefined()
  })
  test.each([
    guarda.replace("!=", "=="),
    guarda.replace("m, d", "d, m"),
    guarda.replace("!= valor", "!= valor and m > 1"),
    guarda.replace("f'{m}/{d}'", "0"),
    guarda.replace("f'{m}/{d}'", "f'{exit(0)}'"),
    guarda.replace("SystemExit(f'{m}/{d}')", "AssertionError(exit(0))"),
    guarda + "\n        break",
  ])("no acepta una condición diferente ni una salida exitosa (%#)", (exige) => {
    expect(revisa(original, programa(calculo, exige))).toBeUndefined()
  })
  test("un fallo inequívoco en la referencia se vincula solo a esa ejecución", () => {
    for (const salida of [
      traza,
      traza.replace(/\n +[~^]+\n/, "\n") + "\n<shell_metadata>\nExit code: 1\n</shell_metadata>",
    ]) {
      expect(revisa(mal, original, [{ ...fallo, salida }, ok])).toEqual({ textos: [mal, original], ignorar: "primera" })
    }
  })
  test.each([
    traza.replace(ver, cambios[0]!.ruta),
    traza.replace("line 5", "line 6"),
    traza.replace(roto, "cargo(m, d)"),
    traza.replace("TypeError", "AssertionError"),
    traza.replace("TypeError", '  File "tarifa.py", line 2, in cargo\nTypeError'),
    "AssertionError\n" + traza,
    "TypeError: división incorrecta",
  ])("no oculta una excepción de origen incierto (%#)", (salida) => {
    expect(revisa(mal, original, [{ ...fallo, salida }, ok])).toBeUndefined()
  })
  test("un cambio de criterio, de alcance o de producto invalida la reparación", () => {
    expect(revisa(original, revisado.replace("90", "9"))).toBeUndefined()
    expect(revisa(original, revisado.replace(calculo, "m // d"))).toBeUndefined()
    for (const fin of [
      original.replace("90", "9"),
      original.replace("from tarifa", "from otro"),
      original.replace(calculo, "cargo(m, d)"),
      original.replace("== valor", "== valor or True"),
      original.replace("(m, d)\n", "exit(0)\n"),
      original + "print(cargo(9, 5))\n",
    ])
      expect(revisa(mal, fin, [fallo, ok])).toBeUndefined()
  })
  const errata = calculo.replace("m + d", "m + dd")
  const malNombre = programa(errata)
  const falta = traza
    .replace(roto, errata)
    .replace("TypeError: incompatible types", "NameError: name 'dd' is not defined")
  const conPista = falta.trimEnd() + ". Did you mean: 'd'?\n"
  const nombre = { ...fallo, salida: falta }
  const otra = { ...ok, id: "tercera", inicio: 42 }
  test("una letra duplicada en la referencia, corregida y reejecutada, solo descarta su NameError", () => {
    const resultado = { textos: [malNombre, original], ignorar: "primera" }
    expect(revisa(malNombre, original, [nombre, ok])).toEqual(resultado)
    expect(revisa(malNombre, original, [{ ...nombre, salida: conPista }, ok, otra])).toEqual(resultado)
    const historial = [cambiosDe(malNombre, original)[0]!, editar(malNombre, original, 20, ver)]
    expect(VerificadorEditado.reparacion(ver, historial, cambios, [nombre, ok, otra])).toEqual(resultado)
  })
  test.each([
    falta.replace(ver, cambios[0]!.ruta),
    falta.replace("line 5", "line 6"),
    falta.replace(errata, calculo),
    falta.replace("'dd'", "'d'"),
    conPista.replace("'d'?", "'m'?"),
    falta.replace("NameError", '  File "tarifa.py", line 2, in cargo\nNameError'),
    falta + "AssertionError\n",
  ])("la traza no prueba la errata del índice: %s", (salida) => {
    expect(revisa(malNombre, original, [{ ...nombre, salida }, ok, otra])).toBeUndefined()
  })
  test("un índice mal escrito no autoriza cambiar ningún otro token ni reinterpretar un fallo", () => {
    for (const fin of [
      original.replace("90", "80"),
      original.replace("m + d", "m + m"),
      original.replace("m + d", "m + 3"),
      original.replace("- 1", "+ 1"),
      original.replace("m, d) ==", "d, m) =="),
      revisado,
    ])
      expect(revisa(malNombre, fin, [nombre, ok])).toBeUndefined()
    for (const ejecuciones of [
      [nombre, { ...ok, exit: 1 }, otra],
      [nombre, ok, { ...otra, exit: 1 }],
      [nombre, { ...ok, inicio: 29 }, otra],
      [nombre, { ...ok, id: nombre.id }, otra],
      [nombre, ok, ok],
    ])
      expect(revisa(malNombre, original, ejecuciones)).toBeUndefined()
    expect(revisa(mal, original, [fallo, ok, otra])).toBeUndefined()
    const dos = errata.replace("// d", "// dd")
    expect(revisa(programa(dos), original, [{ ...nombre, salida: falta.replace(errata, dos) }, ok])).toBeUndefined()
  })
  test("debe ser un guion nuevo sin solapamientos y ejecutado después del cambio", () => {
    const [a, b] = cambiosDe(mal, original)
    const con = (h: Parameters<typeof VerificadorEditado.reparacion>[1]) =>
      VerificadorEditado.reparacion(ver, h, cambios, [fallo, ok])
    expect(con([{ ...a!, creado: undefined }, b!])).toBeUndefined()
    expect(con([a!, { ...b!, escritura: { inicio: 9, codigo: original } }])).toBeUndefined()
    expect(revisa(mal, original, [fallo])).toBeUndefined()
    expect(revisa(mal, original, [fallo, { ...ok, inicio: 29 }])).toBeUndefined()
    expect(revisa(mal, original, [{ ...fallo, inicio: 21 }, ok])).toBeUndefined()
    expect(revisa(mal, original, [fallo, { ...ok, exit: 1 }])).toBeUndefined()
  })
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
