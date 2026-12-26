import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import path from "node:path"
import { ComprobacionCambio } from "../../src/session/comprobacion-cambio"
import { ProgramaAmpliado } from "../../src/session/programa-ampliado"
import { it, sesionConPeticion, todasLasPartes, useServerConfig } from "./bucle-util"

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

describe("el tope de range respeta el sentido del recorrido", () => {
  test.each<[string, string, boolean]>([
    ["10", "20", true],
    ["1, 10, 2", "1, 20, 2", true],
    ["1, 10, 2", "1, 8, 2", false],
    ["60, 0, -1", "60, 1, -1", false],
    ["60, 0, -2", "60, -10, -2", true],
    ["60, -10, -2", "60, -6, -2", false],
    ["60, 0, -1", "60, -10, -2", false],
    ["1, 10, paso", "1, 20, paso", false],
    ["60, 0, -paso", "60, 1, -paso", false],
    ["1, 10, paso", "1, 10, paso", true],
    ["20 + 50", "21", false],
    ["1, 20 * 3", "1, 25", false],
    ["1, 30", "1, 40 - 20", false],
    ["9007199254740993", "9007199254740992", false],
  ])("de range(%s) a range(%s)", (antes, ahora, vale) => {
    const codigo = PY.replace("range(1, 5)", `range(${antes})`)
    expect(repite(codigo, [[`range(${antes})`, `range(${ahora})`]], true)).toBe(vale)
  })

  it.instance(
    "quitar la fila que falló en una rejilla descendente deja el aviso pendiente",
    () =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useServerConfig()
        const s = yield* sesionConPeticion("Corrige el cálculo de cajas.")
        const archivo = path.join(dir, "empaque.py")
        const probar = (tope: number) =>
          llm.tool("bash", {
            command: `python3 -B - <<'PY'
from empaque import cajas
for x in range(60, ${tope}, -1):
    for y in range(1, 21):
        assert cajas(x, y) == (x + y - 1) // y
PY`,
            description: "Comprueba la rejilla",
          })
        yield* llm.tool("write", {
          filePath: archivo,
          content: "def cajas(t, c):\n    return 0 if t == 1 else max(0, -(-t // c))\n",
        })
        yield* probar(0)
        yield* llm.tool("edit", { filePath: archivo, oldString: "t == 1", newString: "t < 2" })
        yield* probar(1)
        yield* llm.text("Listo.")
        yield* llm.text("Sin más cambios.")
        yield* s.prompt.loop({ sessionID: s.session.id })
        const { partes } = yield* todasLasPartes(s.session.id)
        const salidas = partes.flatMap((p) =>
          p.type === "tool" && p.tool === "bash" && p.state.status === "completed" ? [p.state.metadata?.exit] : [],
        )
        const marcas = partes.flatMap((p) => (p.type === "text" ? (p.metadata?.[ComprobacionCambio.MARCA] ?? []) : []))
        expect(salidas).toEqual([1, 0])
        expect(marcas).toEqual(["contraejemplo", "limite"])
      }),
    { git: true },
    30000,
  )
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

describe("cambios que parecen ampliar y cambian lo comprobado", () => {
  const cabecera = "import assert from 'node:assert/strict'; import { doble } from './doble.mjs'; "
  const contiene = (nuevo: string, viejo: string, python = false) =>
    ProgramaAmpliado.contiene({ codigo: cabecera + nuevo, python }, { codigo: cabecera + viejo, python })

  test.each<[string, string, string]>([
    [
      "imprimir extrae el último valor",
      "const e = [1, 2, 9]; const x = e.at(-1); assert.equal(doble(x), x + x)",
      "const e = [1, 2, 9]; console.log(e.pop()); const x = e.at(-1); assert.equal(doble(x), x + x)",
    ],
    [
      "imprimir vacía lo que se recorre",
      "const e = [1, 2, 9]; for (const x of e) assert.equal(doble(x), x + x)",
      "const e = [1, 2, 9]; console.log(`${e.splice(0)}`); for (const x of e) assert.equal(doble(x), x + x)",
    ],
    [
      "quita elementos con el método entre corchetes",
      "const e = [1, 2, 9]; for (const x of e) assert.equal(doble(x), x + x)",
      "const e = [1, 2, 9]; e['pop'](); for (const x of e) assert.equal(doble(x), x + x)",
    ],
    [
      "la posición entra en la cuenta",
      "[9, 1, 2].forEach((x, i) => assert.equal(doble(x + i), (x + i) * 2))",
      "[1, 9, 2].forEach((x, i) => assert.equal(doble(x + i), (x + i) * 2))",
    ],
    [
      "la lista se lee por posición",
      "const e = [9, 1]; for (let i = 0; i < 2; i++) assert.equal(doble(e[i] + i), (e[i] + i) * 2)",
      "const e = [1, 9]; for (let i = 0; i < 2; i++) assert.equal(doble(e[i] + i), (e[i] + i) * 2)",
    ],
    [
      "la longitud es el propio valor",
      "const x = Array.from({ length: 9 }).length; assert.equal(doble(x), x + x)",
      "const x = Array.from({ length: 10 }).length; assert.equal(doble(x), x + x)",
    ],
    [
      "cada vuelta depende de las anteriores",
      "let t = 0; for (const x of [1, 2, 9]) { t += x; assert.equal(doble(t), t + t) }",
      "let t = 0; for (const x of [5, 1, 2, 9]) { t += x; assert.equal(doble(t), t + t) }",
    ],
  ])("%s", (_, viejo, nuevo) => {
    expect(contiene(viejo, viejo)).toBe(true)
    expect(contiene(nuevo, viejo)).toBe(false)
  })

  test("en Python 9.0 no es un entero", () => {
    const py = "for x in [1.0, 2.0, 9.0]:\n    debe = x + x\n    assert doble(x) == debe"
    const reparte = (codigo: string) =>
      codigo.replace("debe = x + x", "debe = x + x if isinstance(x, int) else int(x * 2)")
    const mide = (codigo: string) =>
      ProgramaAmpliado.contiene({ codigo: reparte(codigo), python: true }, { codigo, python: true })
    expect(mide(py)).toBe(false)
    expect(mide(py.replaceAll(".0", ""))).toBe(true)
  })

  test("un nombre propio de una función de apoyo no se confunde con el de fuera", () => {
    const viejo =
      "const suma = (n) => { let s = 0; for (let i = 0; i < n; i++) s += 2; return s }; let n = 0; for (const x of [1, 9]) { assert.equal(doble(x), suma(x)); n++ }"
    expect(contiene(viejo.replace("[1, 9]", "[1, 9, 30]"), viejo)).toBe(true)
  })
})

describe("pasa por las entradas que probaba otro programa", () => {
  const carga = "import assert from 'node:assert/strict'; import { doble } from './doble.mjs'; "
  const funciones = [{ local: "doble", propio: "doble" }]
  const incluye = (nuevo: string, viejo: string) =>
    ProgramaAmpliado.incluye([{ programa: { codigo: carga + nuevo, python: false }, funciones }], {
      programa: { codigo: carga + viejo, python: false },
      funciones,
    })
  const viejo = "for (const x of [1, 2, 9]) assert.equal(doble(x), x + x)"

  test.each<[string, string]>([
    ["un barrido que las contiene", "for (let i = 0; i <= 9; i++) assert.equal(doble(i), i + i)"],
    ["una a una", "assert.equal(doble(1), 2); assert.equal(doble(9), 18); assert.equal(doble(2), 4)"],
    [
      "con el valor guardado antes",
      "for (let i = 0; i < 40; i++) { const v = doble(i); assert.strictEqual(v, i + i) }",
    ],
  ])("sí: %s", (_, nuevo) => expect(incluye(nuevo, viejo)).toBe(true))

  test.each<[string, string]>([
    ["el barrido se queda antes", "for (let i = 0; i < 9; i++) assert.equal(doble(i), i + i)"],
    ["el paso se la salta", "for (let i = 1; i < 90; i += 3) assert.equal(doble(i), i + i)"],
    ["se salta un caso", "for (let i = 0; i < 40; i++) { if (i === 9) continue; assert.equal(doble(i), i + i) }"],
    ["se compara consigo misma", "for (let i = 0; i < 40; i++) assert.equal(doble(i), doble(i))"],
    [
      "vacía la lista al mostrarla",
      "const e = [1, 2, 9]; for (const x of e) { console.log(`${e.shift()}`); assert.equal(doble(x), x + x) }",
    ],
    ["anula la comparación", "for (const x of [1, 2, 9]) { assert.equal = () => {}; assert.equal(doble(x), x + x) }"],
    ["no se compara", "for (let i = 0; i < 40; i++) doble(i)"],
    ["no se sabe qué recibe", "for (let i = 0; i < 40; i++) assert.equal(doble(otra(i)), i + i)"],
    ["valores al azar", "for (let i = 0; i < 40; i++) { const r = Math.random(); assert.equal(doble(i), i + i) }"],
    [
      "dentro de una función que quizá no corre",
      "const f = () => { for (let i = 0; i < 40; i++) assert.equal(doble(i), i + i) }",
    ],
  ])("no: %s", (_, nuevo) => expect(incluye(nuevo, viejo)).toBe(false))

  // Cada una se corta sola si el análisis no acaba: antes estas formas lo dejaban dando vueltas o llenando la memoria.
  const sesenta = `[${Array.from({ length: 60 }, (_, k) => k).join(", ")}]`
  const cuatro =
    ["a", "b", "c", "d"].map((x) => `for (const ${x} of ${sesenta})`).join(" ") + " assert.equal(doble(a, b, c, d), 1)"
  test.each<[string, string, string]>([
    ["sumar no avanza", "for (let i = 1e16; i < 1e17; i++) assert.equal(doble(i), i)", ""],
    ["un paso diminuto", "for (let i = 0; i < 5; i += 0.0000001) assert.equal(doble(i), i)", ""],
    ["millones de combinaciones y ninguna comparación igual", cuatro, "assert.equal(doble(1), 2)"],
    ["un recorrido sin vueltas", "for (let i = 5; i < 5; i++) assert.equal(doble(i), i)", "assert.equal(doble(5), 5)"],
  ])(
    "acaba enseguida y no acredita: %s",
    (_, viejo, nuevo) => {
      const inicio = performance.now()
      expect(incluye(nuevo || viejo, viejo)).toBe(false)
      expect(performance.now() - inicio).toBeLessThan(1000)
    },
    5000,
  )

  test("range de Python en el límite de los enteros exactos", () => {
    const p = (desde: string, hasta: string) => ({
      programa: {
        codigo: `from doble import doble\nfor x in range(${desde}, ${hasta}):\n    assert doble(x) == x + x`,
        python: true,
      },
      funciones,
    })
    const fuera = p("9007199254740992", "9007199254740994")
    expect(ProgramaAmpliado.incluye([fuera], fuera)).toBe(false)
    const dentro = p("9007199254740988", "9007199254740991")
    expect(ProgramaAmpliado.incluye([dentro], dentro)).toBe(true)
  }, 5000)

  test("una condición que no es una igualdad también probaba su entrada", () => {
    const previo = "const a = doble(1); assert.equal(a, 2); const b = doble(9); assert.ok(b > 2)"
    expect(incluye("assert.equal(doble(1), 2)", previo)).toBe(false)
    expect(incluye("for (let i = 0; i < 40; i++) assert.equal(doble(i), i + i)", previo)).toBe(true)
  })

  test("si no se sabe qué probaba la que falló, no se da por incluida", () => {
    const todo = "for (let i = 0; i < 99; i++) assert.equal(doble(i), i + i)"
    expect(incluye(todo, "for (const x of leer()) assert.equal(doble(x), x + x)")).toBe(false)
  })
})

describe("pasa por las mismas entradas cuando no son números sueltos", () => {
  const funciones = ["reparte", "limpia"].map((n) => ({ local: n, propio: n }))
  const js = (cuerpo: string) => ({
    programa: {
      codigo: `import assert from 'node:assert/strict'; import { reparte, limpia } from './turnos.mjs'\n${cuerpo}`,
      python: false,
    },
    funciones,
  })
  const py = (cuerpo: string) => ({
    programa: { codigo: `from turnos import reparte, limpia\n${cuerpo}`, python: true },
    funciones,
  })
  const incluye = (nuevo: string, viejo: string, en = js) => ProgramaAmpliado.incluye([en(nuevo)], en(viejo))
  const cuadro = (
    dias = "[1, 5, 30]",
    grupos = "['a', 'b']",
    debe = "Math.ceil(d / 2)",
    llamada = "reparte(gente, { dias: d })",
  ) => `
const dias = ${dias}
let vistos = 0
for (const g of ${grupos}) {
  for (const d of dias) {
    const gente = [{ grupo: g, horas: d * 2 }, { grupo: 'z', horas: 1 }]
    const debe = ${debe}
    assert.equal(${llamada}, debe, 'mal con ' + JSON.stringify({ g, d }))
    vistos++
  }
}
console.log(vistos)`

  test.each<[string, string, string]>([
    [
      "más valores y otra forma de calcular lo esperado",
      cuadro("[1, 5, 12, 30]", "['a', 'b', 'c']", "medio(d)"),
      cuadro(),
    ],
    [
      "los bucles en otro orden",
      cuadro().replace(
        /for \(const g of (.*)\) \{\n  for \(const d of dias\)/,
        "for (const d of dias) {\n  for (const g of $1)",
      ),
      cuadro(),
    ],
    [
      "una constante escrita en su sitio",
      "for (const t of ['x', 'y']) assert.equal(limpia(' ' + t + ' '), t)",
      "for (const t of ['x', 'y']) { const con = ' ' + t + ' '; assert.equal(limpia(con), t) }",
    ],
    [
      "otra comilla y otros nombres",
      'for (const r of ["x", "y"]) assert.equal(limpia(r), r)',
      "for (const t of ['x', 'y']) assert.equal(limpia(t), t)",
    ],
    [
      "un bucle que arranca donde va otro",
      "const v = ['a', 'b', 'c']; for (let i = 0; i < v.length; i++) for (let j = i; j < v.length; j++) assert.deepEqual(reparte([v[i], v[j]]), otra(i, j))",
      "const v = ['a', 'b', 'c']; for (let i = 0; i < v.length; i++) for (let j = i; j < v.length; j++) assert.deepEqual(reparte([v[i], v[j]]), [i, j])",
    ],
    [
      "parejas repartidas en la cabecera",
      "for (const [t, n] of [['x', 1], ['y', 2], ['z', 3]]) assert.equal(limpia(t, n), n)",
      "for (const [a, b] of [['x', 1], ['y', 2]]) assert.equal(limpia(a, b), b)",
    ],
    [
      "un caso suelto",
      "assert.deepEqual(reparte([]), []); assert.deepEqual(reparte(['b']), ['b'])",
      "assert.deepEqual(reparte(['b']), ['b'])",
    ],
    [
      "el segundo de cada pareja",
      "for (const [, t] of [['a', 'x'], ['b', 'y']]) assert.equal(limpia(t), t)",
      "for (const [, t] of [['a', 'x']]) assert.equal(limpia(t), t)",
    ],
    [
      "la misma posición con otro nombre al lado",
      "for (const [, t] of [['a', 'x']]) assert.equal(limpia(t), t)",
      "for (const [k, t] of [['a', 'x']]) assert.equal(limpia(t), k)",
    ],
    [
      "una coma final",
      "for (const t of ['x', 'y',]) assert.equal(limpia(t), t)",
      "for (const t of ['x', 'y']) assert.equal(limpia(t), t)",
    ],
  ])("sí: %s", (_, nuevo, viejo) => expect(incluye(nuevo, viejo)).toBe(true))

  test.each<[string, string, string]>([
    ["falta un valor", cuadro("[1, 5, 12]"), cuadro()],
    ["falta un texto", cuadro("[1, 5, 30]", "['a']"), cuadro()],
    ["otra entrada con los mismos valores", cuadro().replace("horas: d * 2", "horas: d * 3"), cuadro()],
    ["otro campo", cuadro().replace("{ dias: d }", "{ horas: d }"), cuadro()],
    [
      "dos campos con los valores cruzados",
      "const a = 1; const b = 2; assert.equal(reparte({ b: a, a: b }), 1)",
      "const a = 1; const b = 2; assert.equal(reparte({ a, b }), 1)",
    ],
    [
      "otra posición de la pareja",
      "for (const [, x] of [[-1, 1]]) assert.equal(limpia([x]), 1)",
      "for (const [x] of [[-1, 1]]) assert.equal(limpia([x]), 1)",
    ],
    [
      "otra posición, con el número suelto",
      "for (const [, x] of [[-1, 1]]) assert.equal(limpia(x), 1)",
      "for (const [x] of [[-1, 1]]) assert.equal(limpia(x), 1)",
    ],
    [
      "dos huecos en vez de uno",
      "for (const [, , x] of [['a', 'b', 'c']]) assert.equal(limpia(x), 1)",
      "for (const [, x] of [['a', 'b', 'c']]) assert.equal(limpia(x), 1)",
    ],
    [
      "un valor por defecto",
      "for (const [x = 'z'] of [['a']]) assert.equal(limpia(x), 1)",
      "for (const [x] of [['a']]) assert.equal(limpia(x), 1)",
    ],
    [
      "el resto de la lista",
      "for (const [...x] of [['a']]) assert.equal(limpia(x), 1)",
      "for (const [x] of [['a']]) assert.equal(limpia(x), 1)",
    ],
    [
      "un campo en vez de una posición",
      "for (const { x } of [{ x: 'a' }]) assert.equal(limpia(x), 1)",
      "for (const { x } of [{ x: 'a' }]) assert.equal(limpia(x), 1)",
    ],
    [
      "falta el hueco de la lista recorrida",
      "for (const t of ['x']) assert.equal(limpia(t), t)",
      "for (const t of [, 'x']) assert.equal(limpia(t), t)",
    ],
    [
      "falta el hueco de una lista de números",
      "for (const t of [1]) assert.equal(limpia(t), t)",
      "for (const t of [, 1]) assert.equal(limpia(t), t)",
    ],
    ["una expresión regular con otro espacio", "assert.equal(limpia(/[0-9]/), 1)", "assert.equal(limpia(/[0-9] /), 1)"],
    [
      "un nombre conocido con otro significado",
      "function String(x) { return 'z' }; assert.equal(limpia(String(1)), 1)",
      "assert.equal(limpia(String(1)), 1)",
    ],
    [
      "un parámetro que se llama igual",
      "const t = 'x'; test('a', (t) => { assert.equal(limpia([t]), 1) })",
      "assert.equal(limpia(['x']), 1)",
    ],
    [
      "se compara a través de otra función escrita después",
      "const debe = g('x'); assert.equal(limpia('x'), debe); function g(t) { return limpia(t) }",
      "assert.equal(limpia('x'), 'x')",
    ],
    [
      "la misma variable dos veces",
      "for (const a of ['x', 'y']) for (const b of ['x', 'y']) assert.equal(limpia([a, a]), a)",
      "for (const a of ['x', 'y']) for (const b of ['x', 'y']) assert.equal(limpia([a, b]), a)",
    ],
    [
      "la lista por posición es otra",
      "const v = ['b', 'a', 'c']; for (let i = 0; i < 2; i++) assert.equal(limpia(v[i]), i)",
      "const v = ['a', 'b']; for (let i = 0; i < 2; i++) assert.equal(limpia(v[i]), i)",
    ],
    [
      "dentro de un bucle sin vueltas",
      "for (const n of []) assert.equal(limpia('x'), 'x')",
      "assert.equal(limpia('x'), 'x')",
    ],
    [
      "dentro de un bucle que quizá no gira",
      "for (const n of leer()) assert.equal(limpia('x'), 'x')",
      "assert.equal(limpia('x'), 'x')",
    ],
    [
      "no se sabe qué recibe",
      "for (const t of leer()) assert.equal(limpia(t), t)",
      "for (const t of leer()) assert.equal(limpia(t), t)",
    ],
    [
      "la entrada sale de una función propia",
      "const hace = () => 'x'; assert.equal(limpia(hace()), 'x')",
      "const hace = () => 'x'; assert.equal(limpia(hace()), 'x')",
    ],
    [
      "se compara con lo que ella misma da",
      "const debe = limpia('x') + ''; assert.equal(limpia('x'), debe)",
      "assert.equal(limpia('x'), 'x')",
    ],
    [
      "se compara a través de otra función",
      "const debe = (t) => limpia(t); assert.equal(limpia('x'), debe('x'))",
      "assert.equal(limpia('x'), 'x')",
    ],
    [
      "una variable que cambia",
      "let t = 'x'; for (const n of [1]) { t = 'y' }; assert.equal(limpia(t), 'x')",
      "assert.equal(limpia('x'), 'x')",
    ],
    [
      "un texto con valores dentro",
      "for (const t of ['x']) assert.equal(limpia(`${t}`), t)",
      "for (const t of ['x']) assert.equal(limpia(`${t}`), t)",
    ],
    [
      "se salta un caso",
      "for (const t of ['x', 'y']) { if (t === 'y') continue; assert.equal(limpia(t), t) }",
      "for (const t of ['x', 'y']) assert.equal(limpia(t), t)",
    ],
    [
      "la lista se cambia después",
      "const v = ['x']; v.push('y'); assert.equal(limpia(v), 'x')",
      "const v = ['x']; assert.equal(limpia(v), 'x')",
    ],
  ])("no: %s", (_, nuevo, viejo) => expect(incluye(nuevo, viejo)).toBe(false))

  // Tres reglas: qué posición se toma, con qué se mezcla lo que se sustituye y qué se recorre.
  test.each<[string, string, string]>([
    [
      "resta delante",
      "assert.equal(reparte({ n: 9 - 3 - 1 }), 1)",
      "const x = 3 - 1; assert.equal(reparte({ n: 9 - x }), 1)",
    ],
    [
      "en un campo",
      "assert.equal(reparte({ n: 1 + 2 * 3 }), 1)",
      "const x = 1 + 2; assert.equal(reparte({ n: x * 3 }), 1)",
    ],
    ["en una lista", "assert.equal(reparte([1 + 2 * 3]), 1)", "const x = 1 + 2; assert.equal(reparte([x * 3]), 1)"],
    [
      "con un método detrás",
      "assert.equal(limpia('a' + 'b'.trim()), 1)",
      "const x = 'a' + 'b'; assert.equal(limpia(x.trim()), 1)",
    ],
    [
      "una lista abierta dentro de otra",
      "const v = ['a']; assert.equal(limpia([...v]), 1)",
      "const v = ['b']; assert.equal(limpia([...v]), 1)",
    ],
    [
      "un nombre tapado en un bloque",
      "const t = 'x'; for (const n of [1]) { const a = 1, t = 'y'; assert.equal(limpia([t]), 1) }",
      "assert.equal(limpia(['x']), 1)",
    ],
    [
      "un número tapado en la cabecera",
      "const x = 5; for (const [x] of [[-1]]) assert.equal(limpia(x), 1)",
      "assert.equal(limpia(5), 1)",
    ],
    [
      "tapado dentro de otro grupo",
      "const x = 'a'; for (const [[x]] of [[['b']]]) assert.equal(limpia([x]), 1)",
      "assert.equal(limpia(['a']), 1)",
    ],
    [
      "una variable que otro bloque cambia",
      "let x = 5; for (const n of [1]) { x = 6 }; assert.equal(limpia(x), 1)",
      "assert.equal(limpia(5), 1)",
    ],
    [
      "la coma de JavaScript",
      "for (const x of ('a', 'b')) assert.equal(limpia(x), 1)",
      "for (const x of ['a', 'b']) assert.equal(limpia(x), 1)",
    ],
    [
      "un texto recorrido letra a letra",
      "for (const x of ('ab')) assert.equal(limpia(x), 1)",
      "for (const x of ['ab']) assert.equal(limpia(x), 1)",
    ],
  ])("la misma escritura con otro valor, no: %s", (_, nuevo, viejo) => expect(incluye(nuevo, viejo)).toBe(false))
  test.each<[string, string, string]>([
    [
      "entre paréntesis",
      "assert.equal(reparte({ n: (1 + 2) * 3 }), 1)",
      "const x = 1 + 2; assert.equal(reparte({ n: x * 3 }), 1)",
    ],
    [
      "una lista abierta",
      "const w = ['a', 'b']; assert.equal(limpia([...w]), 1)",
      "const v = ['a', 'b']; assert.equal(limpia([...v]), 1)",
    ],
    [
      "el mismo nombre con el mismo valor en un bloque",
      "const t = 'x'; for (const n of [1]) { const t = 'y'; assert.equal(limpia([t]), 1) }",
      "assert.equal(limpia(['y']), 1)",
    ],
  ])("lo mismo escrito de otra forma, sí: %s", (_, nuevo, viejo) => expect(incluye(nuevo, viejo)).toBe(true))

  // Escrito dos veces son dos objetos; con nombre, uno solo, que además puede cambiar de una llamada a otra.
  const igual = " assert.equal(reparte("
  test.each<[string, string, string]>([
    ["el mismo objeto dos veces", `${igual}[1], [1]), 1)`, `const a = [1];${igual}a, a), 1)`],
    ["y al revés", `const a = [1];${igual}a, a), 1)`, `${igual}[1], [1]), 1)`],
    [
      "con otro nombre",
      `const a = [1]; const b = [1];${igual}a, b), 1)`,
      `const a = [1]; const b = a;${igual}a, b), 1)`,
    ],
    ["dentro de otro objeto", `${igual}{ p: [1], q: [1] }), 1)`, `const a = [1];${igual}{ p: a, q: a }), 1)`],
    ["un elemento de una lista", `${igual}[[1]][0], [[1]][0]), 1)`, `const v = [[1]];${igual}v[0], v[0]), 1)`],
    [
      "el elemento que recorre un bucle",
      `for (const x of [[1]])${igual}x, [1]), 1)`,
      `const v = [[1]]; for (const x of v)${igual}x, v[0]), 1)`,
    ],
    ["lo que da la función", `${igual}limpia(1), limpia(1)), 1)`, `const a = limpia(1);${igual}a, a), 1)`],
    [
      "el mismo en dos llamadas",
      `${igual}[2, 1]), 1);${igual}[2, 1]), 1)`,
      `const a = [2, 1];${igual}a), 1);${igual}a), 1)`,
    ],
    [
      "el mismo en todas las vueltas",
      `for (const n of [1, 2])${igual}[2, 1], n), 1)`,
      `const a = [2, 1]; for (const n of [1, 2])${igual}a, n), 1)`,
    ],
    [
      "creado fuera del bucle de dentro",
      `for (const n of [1, 2]) for (const m of [1, 2]) { const a = [n];${igual}a, m), 1) }`,
      `for (const n of [1, 2]) { const a = [n]; for (const m of [1, 2])${igual}a, m), 1) }`,
    ],
    [
      "la lista recorrida otra vez",
      `for (const n of [1, 2]) for (const x of [[1]])${igual}x, n), 1)`,
      `const v = [[1]]; for (const n of [1, 2]) for (const x of v)${igual}x, n), 1)`,
    ],
    ["también se pasa a otra función", `const a = [2, 1];${igual}a), 1)`, `const a = [2, 1]; limpia(a);${igual}a), 1)`],
  ])("otro objeto con el mismo contenido, no: %s", (_, nuevo, viejo) => expect(incluye(nuevo, viejo)).toBe(false))
  test.each<[string, string, string]>([
    ["el mismo dos veces, con otro nombre", `const b = [1];${igual}b, b), 1)`, `const a = [1];${igual}a, a), 1)`],
    ["usado una vez es como escribirlo", `${igual}[1], 2), 1)`, `const a = [1];${igual}a, 2), 1)`],
    [
      "el mismo en más vueltas",
      `const a = [2, 1]; for (const n of [1, 2, 3])${igual}a, n), 9)`,
      `const a = [2, 1]; for (const n of [1, 2])${igual}a, n), 1)`,
    ],
    [
      "el mismo en más vueltas, con el resultado guardado y otro mensaje",
      `for (const m of [1]) { const a = [2, m]; for (const n of [1, 2, 3]) { const r = reparte(a, n); assert.equal(r, otra(n), JSON.stringify({ a, n })) } }`,
      `for (const m of [1]) { const a = [2, m]; for (const n of [1, 2]) { const r = reparte(a, n); assert.equal(r, n) } }`,
    ],
    [
      "un texto o un número da igual cuántas veces",
      `${igual}'x', 'x', 3), 1)`,
      `const a = 'x'; const n = 3;${igual}a, a, n), 1)`,
    ],
    [
      "elementos de una lista de valores",
      `const v = ['x', 'y']; for (const n of [1])${igual}v[0], v[0]), 1)`,
      `const v = ['x', 'y'];${igual}v[0], v[0]), 1)`,
    ],
  ])("el mismo objeto o un valor, sí: %s", (_, nuevo, viejo) => expect(incluye(nuevo, viejo)).toBe(true))
  test.each<[string, string, boolean]>([
    ["assert limpia([1], [1]) == 1", "a = [1]\nassert limpia(a, a) == 1", false],
    ["b = [1]\nassert limpia(b, b) == 1", "a = [1]\nassert limpia(a, a) == 1", true],
    [
      "for n in [1, 2]:\n    assert limpia([1], n) == 1",
      "a = [1]\nfor n in [1, 2]:\n    assert limpia(a, n) == 1",
      false,
    ],
    [
      "a = [1]\nfor n in [1, 2, 3]:\n    assert limpia(a, n) == 1",
      "a = [1]\nfor n in [1, 2]:\n    assert limpia(a, n) == 1",
      true,
    ],
    ["assert limpia([1] + [2], [1] + [2]) == 1", "a = [1] + [2]\nassert limpia(a, a) == 1", false],
  ])("identidad en Python: %j frente a %j", (nuevo, viejo, bien) => expect(incluye(nuevo, viejo, py)).toBe(bien))

  const listas = (lista: string) => `for x in ${lista}:\n    assert limpia(x) == 1`
  test.each<[string, string, boolean]>([
    [listas('("ab",)'), listas('["ab"]'), true],
    [listas('("ab", "c")'), listas('("ab",)'), true],
    [listas('("ab")'), listas('["ab"]'), false],
    [listas('("ab")'), listas('("ab",)'), false],
    [listas("(5)"), listas("[5]"), false],
    [listas("(5,)"), listas("[5]"), true],
    ["x = 1, 2\nassert limpia(x) == 1", "assert limpia(1, 2) == 1", false],
    ["a = 5\na, b = 1, 2\nassert limpia(a) == 1", "assert limpia(5) == 1", false],
    ["a = 5\na, b = 1, 2\nassert limpia([a]) == 1", "assert limpia([5]) == 1", false],
    [
      'for *r, x in [("a", "b", "c")]:\n    assert limpia(x) == 1',
      'for r, x in [("a", "b", "c")]:\n    assert limpia(x) == 1',
      false,
    ],
    [
      'for a, b in [("a", 1), ("b", 2)]:\n    assert limpia(a, b) == 1',
      'for x, y in [("a", 1)]:\n    assert limpia(x, y) == 1',
      true,
    ],
  ])("Python: %j frente a %j", (nuevo, viejo, bien) => expect(incluye(nuevo, viejo, py)).toBe(bien))

  const recorre = (textos: string, debe = "t.strip()") =>
    `for t in ${textos}:\n    fila = {"texto": t, "n": 2}\n    assert limpia(fila) == ${debe}, t`
  test.each<[string, string, boolean]>([
    ["más textos y otro cálculo", recorre('["a ", " b", "c"]', "a_mano(t)"), true],
    ["un texto menos", recorre('["a "]'), false],
    ["otra clave", recorre('["a ", " b"]').replace('"n": 2', '"n": 3'), false],
    ["una comprobación fuera del bucle", recorre('["a ", " b"]').replace("    assert", "assert"), false],
  ])("Python: %s", (_, nuevo, bien) => expect(incluye(nuevo, recorre('["a ", " b"]'), py)).toBe(bien))

  test("un dato preparado con otra función vale si viene del mismo archivo", () => {
    const con = (cuerpo: string, de = "./turnos.mjs", nombre = "arma") => ({
      programa: {
        codigo: `import assert from 'node:assert'; import { reparte } from './turnos.mjs'; import { ${nombre} } from '${de}'; ${cuerpo}`,
        python: false,
      },
      funciones,
    })
    const viejo = "const d = [arma(1)]; assert.equal(reparte(d), 1)"
    const nuevo = "assert.equal(reparte([arma(1)]), otra(1))"
    expect(ProgramaAmpliado.incluye([con(nuevo)], con(viejo))).toBe(true)
    expect(ProgramaAmpliado.incluye([con(nuevo, undefined, "vieja as arma")], con(viejo))).toBe(false)
    expect(ProgramaAmpliado.incluye([con(nuevo, "./azar.mjs")], con(viejo, "./azar.mjs"))).toBe(false)
    expect(ProgramaAmpliado.incluye([con(nuevo.replace("arma(1)", "arma(2)"))], con(viejo))).toBe(false)
  })

  test.each([
    "const v = [v]; assert.equal(limpia(v), 1)",
    "const v = w; const w = v; assert.equal(limpia([v]), 1)",
    "const v = w; const w = v; for (const x of v) assert.equal(limpia(x), 1)",
  ])(
    "una constante que se nombra a sí misma no lo deja dando vueltas: %s",
    (p) => expect(incluye(p, p)).toBe(false),
    5000,
  )

  test("sustituir constantes encadenadas no crece sin fin", () => {
    const nombres = Array.from({ length: 40 }, (_, k) => `v${k}`)
    const cadena = `const v0 = ['x', 'y'];${nombres
      .slice(1)
      .map((n, k) => `const ${n} = [v${k}, v${k}];`)
      .join("")} assert.equal(limpia(v39), 1)`
    const inicio = performance.now()
    expect(incluye(cadena, cadena)).toBe(false)
    expect(performance.now() - inicio).toBeLessThan(1000)
  }, 5000)
})

describe("una lista con huecos no es la misma sin ellos", () => {
  const en = (lista: string) =>
    `import assert from 'node:assert'; import { doble } from './doble.mjs'; for (const x of ${lista}) assert.equal(doble(x), x + x)`
  test.each<[string, string, boolean]>([
    ["[1, 2]", "[, 1]", false],
    ["[, 1, 2]", "[, 1]", false],
    ["[1, 2,]", "[1]", true],
    ["(1, 2)", "(1, 2, 3)", false],
  ])("%s frente a %s", (nuevo, viejo, bien) =>
    expect(ProgramaAmpliado.contiene({ codigo: en(nuevo), python: false }, { codigo: en(viejo), python: false })).toBe(
      bien,
    ),
  )
})

test("en Python un paréntesis sin coma no es una lista que se amplía", () => {
  const en = (lista: string) => ({
    codigo: `from doble import doble\nfor x in ${lista}:\n    assert doble(x) == x + x`,
    python: true,
  })
  expect(ProgramaAmpliado.contiene(en('("ab", "c")'), en('("ab")'))).toBe(false)
  expect(ProgramaAmpliado.contiene(en('("ab", "c")'), en('("ab",)'))).toBe(true)
})

/** La función es opaca y puede cambiar lo que recibe: con un objeto compartido cuentan la identidad, el orden y las repeticiones. */
describe("un objeto que pasa por varias llamadas", () => {
  const funciones = [{ local: "extrae", propio: "extrae" }]
  // Una instrucción por línea, igual en los dos lenguajes. Lo que va tras `=>` es el valor esperado.
  const js = (lineas: string) => {
    const una = (l: string): string => {
      const bucle = /^(\s*)for (\w+) in (.*?):(.*)$/.exec(l)
      if (bucle) return `${bucle[1]}for (const ${bucle[2]} of ${bucle[3]}) ${bucle[4] ? una(bucle[4].trim()) : "{"}`
      const [hace, debe] = l.split(" => ")
      if (debe) return `assert.deepEqual(${hace!.trim()}, ${debe})`
      return l.replace(/^(\w+) = /, "const $1 = ")
    }
    const cuerpo = lineas.split("\n").map(una).join("\n")
    return {
      codigo: `import assert from 'node:assert/strict'; import { extrae } from './m.mjs'\n${cuerpo}${cuerpo.includes("{\n") ? "\n}" : ""}`,
      python: false,
    }
  }
  const py = (lineas: string) => ({
    codigo: `from m import extrae\n${lineas.replace(/^(\s*(?:for .*: )?)(.*) => (.*)$/gm, "$1assert $2 == $3")}`,
    python: true,
  })
  const juzga = (nuevo: string, viejo: string) =>
    [js, py].flatMap((en) => [
      ProgramaAmpliado.incluye([{ programa: en(nuevo), funciones }], { programa: en(viejo), funciones }),
      ProgramaAmpliado.contiene(en(nuevo), en(viejo)),
    ])
  const a = "a = [2, 1]\n"

  test.each<[string, string, string]>([
    ["las dos líneas al revés", a + "extrae(a, 2) => 1\nextrae(a, 1) => 1", a + "extrae(a, 1) => 1\nextrae(a, 2) => 1"],
    ["otra llamada delante", a + "extrae(a, 2) => 1\nextrae(a, 1) => 1", a + "extrae(a, 1) => 1"],
    ["una llamada sin comparar delante", a + "extrae(a, 2)\nextrae(a, 1) => 1", a + "extrae(a, 1) => 1"],
    ["una repetición menos", a + "extrae(a, 2) => 1", a + "extrae(a, 2) => 1\nextrae(a, 2) => 1"],
    ["el recorrido al revés", a + "for x in [2, 1]: extrae(a, x) => 1", a + "for x in [1, 2]: extrae(a, x) => 1"],
    ["el recorrido sin la repetición", a + "for x in [2]: extrae(a, x) => 1", a + "for x in [2, 2]: extrae(a, x) => 1"],
    [
      "un valor más en medio del recorrido",
      a + "for x in [2, 3, 1]: extrae(a, x) => 1",
      a + "for x in [2, 1]: extrae(a, x) => 1",
    ],
    [
      "más vueltas del bucle de dentro",
      a + "for x in [1, 2]:\n  for y in [1, 2, 3]: extrae(a, y) => 1",
      a + "for x in [1, 2]:\n  for y in [1, 2]: extrae(a, y) => 1",
    ],
    [
      "con otro nombre para el mismo objeto",
      a + "b = a\nextrae(b, 2) => 1\nextrae(a, 1) => 1",
      a + "b = a\nextrae(a, 1) => 1\nextrae(b, 2) => 1",
    ],
    [
      "el objeto dentro de otro",
      a + "c = [a, 5]\nextrae(c, 2) => 1\nextrae(a, 1) => 1",
      a + "c = [a, 5]\nextrae(a, 1) => 1\nextrae(c, 2) => 1",
    ],
    [
      "un elemento de la lista que se recorre",
      "v = [[2, 1], [3]]\nextrae(v, 1) => 1\nfor x in v: extrae(x, 1) => 1",
      "v = [[2, 1], [3]]\nfor x in v: extrae(x, 1) => 1\nextrae(v, 1) => 1",
    ],
    [
      "una llamada delante, en un bucle sobre la lista que la función alarga",
      "a = [1]\nfor x in a:\n  extrae([8], a) => 1\n  extrae(a, x) => 1",
      "a = [1]\nfor x in a:\n  extrae(a, x) => 1",
    ],
    [
      "un objeto que otra llamada unió al primero",
      a + "b = [3]\nextrae(a, b) => 1\nextrae(b, 1) => 1\nextrae(a, 1) => 1",
      a + "b = [3]\nextrae(a, b) => 1\nextrae(a, 1) => 1\nextrae(b, 1) => 1",
    ],
    [
      "un valor leído de un objeto ya cambiado",
      a + "extrae(a, 1) => 1\nx = a[0]\nextrae(x, 1) => 1",
      a + "x = a[0]\nextrae(a, 1) => 1\nextrae(x, 1) => 1",
    ],
    ["sin mirar cómo quedó la entrada", a + "extrae(a, 1) => 1", a + "extrae(a, 1) => 1\na => [2, 1]"],
    [
      "el resultado se mira después de otra llamada",
      a + "r = extrae(a, 1)\nextrae(a, 2) => 1\nr => 1",
      a + "r = extrae(a, 1)\nr => 1\nextrae(a, 2) => 1",
    ],
  ])("no: %s", (_, nuevo, viejo) => {
    expect(juzga(nuevo, viejo)).toEqual([false, false, false, false])
    // El mismo programa se reconoce siempre: el «no» viene del cambio.
    expect(juzga(viejo, viejo).filter((_, k) => k % 2)).toEqual([true, true])
  })

  test.each<[string, string, string]>([
    ["otra llamada detrás", a + "extrae(a, 2) => 1\nextrae(a, 1) => 1", a + "extrae(a, 2) => 1"],
    ["más vueltas al final", a + "for x in [2, 1, 3]: extrae(a, x) => 1", a + "for x in [2, 1]: extrae(a, x) => 1"],
    [
      "un objeto nuevo en cada vuelta, en otro orden",
      "for x in [3, 1, 2]: extrae([x, 1], x) => 1",
      "for x in [1, 2, 3]: extrae([x, 1], x) => 1",
    ],
    [
      "otro objeto, delante",
      a + "extrae([9], 1) => 1\nextrae(a, 2) => 1\nextrae(a, 1) => 1",
      a + "extrae(a, 2) => 1\nextrae(a, 1) => 1",
    ],
    ["valores sueltos en otro orden", "extrae(2, 1) => 1\nextrae(1, 1) => 1", "extrae(1, 1) => 1\nextrae(2, 1) => 1"],
  ])("sí: %s", (_, nuevo, viejo) => {
    const [incluyeJs, contieneJs, incluyePy, contienePy] = juzga(nuevo, viejo)
    expect([incluyeJs || contieneJs, incluyePy || contienePy]).toEqual([true, true])
  })

  test("el recorrido escrito vuelta a vuelta vale solo en el mismo orden", () => {
    const viejo = a + "for x in [2, 1]: extrae(a, x) => 1"
    expect(juzga(a + "extrae(a, 2) => 1\nextrae(a, 1) => 1", viejo)).toEqual([true, false, true, false])
    expect(juzga(a + "extrae(a, 1) => 1\nextrae(a, 2) => 1", viejo)).toEqual([false, false, false, false])
  })

  test("dentro de pruebas con nombre, y con lo suelto que quizá corre antes", () => {
    const en = (cuerpo: string) => ({
      codigo: `import assert from 'node:assert'; import { extrae } from './m.mjs'\nconst a = [2, 1]\n${cuerpo}`,
      python: false,
    })
    const prueba = (n: number) => `test('p${n}', () => { assert.equal(extrae(a, ${n}), 1) })\n`
    expect(ProgramaAmpliado.contiene(en(prueba(2) + prueba(1)), en(prueba(2)))).toBe(true)
    expect(ProgramaAmpliado.contiene(en(prueba(1) + prueba(2)), en(prueba(2)))).toBe(false)
    expect(ProgramaAmpliado.contiene(en(prueba(2) + "assert.equal(extrae(a, 1), 1)"), en(prueba(2)))).toBe(false)
  })

  test("dos bucles en la misma línea son dos instrucciones", () => {
    const en = (cuerpo: string) => ({
      programa: {
        codigo: `import assert from 'node:assert'; import { extrae } from './m.mjs'; ${cuerpo}`,
        python: false,
      },
      funciones,
    })
    const uno = "for (const x of ['a']) { assert.equal(extrae(x, 1), 1) }"
    const dos = `${uno} for (const y of ['b']) { assert.equal(extrae(y, 2), 1) }`
    expect(ProgramaAmpliado.incluye([en(uno)], en(dos))).toBe(false)
    expect(ProgramaAmpliado.incluye([en(dos)], en(dos))).toBe(true)
  })

  test("muchas vueltas sobre el mismo objeto no bloquean", () => {
    const en = (n: number) =>
      js(a + "extrae(a, 1) => 1").codigo +
      `\nfor (let i = 0; i < ${n}; i++) for (let j = 0; j < ${n}; j++) assert.equal(extrae(a, i), j)`
    const inicio = performance.now()
    const p = (n: number) => ({ codigo: en(n), python: false })
    expect(ProgramaAmpliado.contiene(p(5000), p(4999))).toBe(false)
    expect(ProgramaAmpliado.incluye([{ programa: p(5000), funciones }], { programa: p(4999), funciones })).toBe(false)
    expect(performance.now() - inicio).toBeLessThan(3000)
  })
})
