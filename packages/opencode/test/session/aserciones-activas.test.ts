// Terminar con código 0 no dice cuántas comparaciones se ejecutaron. Cada caso que no acredita tiene al lado su gemelo que sí.
import { describe, expect, test } from "bun:test"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect } from "effect"
import path from "node:path"
import { AsercionesActivas } from "@/session/aserciones-activas"
import { ComprobacionCambio } from "@/session/comprobacion-cambio"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { it, sesionConPeticion, todasLasPartes, useServerConfig } from "../lazunox/bucle-util"

const sessionID = SessionID.make("ses_activas")
const model = { providerID: ProviderV2.ID.make("local"), modelID: ModelV2.ID.make("prueba") }

type Hecho = {
  tool: string
  input: Record<string, unknown>
  metadata?: Record<string, unknown>
  output?: string
  intactas?: boolean
  marcas?: object
}
/** Una respuesta por herramienta, con el reloj avanzando. */
function resumir(...hechos: Hecho[]) {
  const id = MessageID.ascending()
  const pedido: SessionV1.WithParts = {
    info: { role: "user", sessionID, id, model, agent: "build", time: { created: 1 } },
    parts: [{ type: "text", id: PartID.ascending(), sessionID, messageID: id, text: "Corrige el cálculo" }],
  }
  const ids = hechos.map(() => PartID.ascending())
  const respuestas = hechos.map((h, i): SessionV1.WithParts => {
    // Lo que anota la herramienta de la shell sobre los archivos ya editados.
    const versiones = ids.slice(0, i).map((id) => ({ id, indice: 0, igual: h.intactas, ...h.marcas }))
    const messageID = MessageID.ascending()
    const start = 100 * (i + 1)
    return {
      info: {
        role: "assistant",
        sessionID,
        id: messageID,
        parentID: id,
        ...model,
        mode: "build",
        agent: "build",
        path: { cwd: "/p", root: "/p" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: start },
      },
      parts: [
        {
          id: ids[i]!,
          sessionID,
          messageID,
          type: "tool",
          tool: h.tool,
          callID: "c" + i,
          state: {
            status: "completed",
            input: h.input,
            metadata: {
              ...h.metadata,
              ...(h.intactas === undefined && !h.marcas ? {} : { lazunox_versiones: versiones }),
            },
            title: "",
            output: h.output ?? "",
            time: { start, end: start + 50 },
          },
        },
      ],
    }
  })
  return ComprobacionCambio.resumir([pedido, ...respuestas])
}
const editar = (archivo: string, mas: string, menos = "  return a"): Hecho => ({
  tool: "edit",
  input: { filePath: `/p/${archivo}` },
  metadata: { diff: `@@ -1,3 +1,4 @@\n ${menos ? "function tarifa(a, b)" : ""}\n${menos && `-${menos}\n`}+${mas}\n` },
})
const escribir = (archivo: string, content: string): Hecho => ({
  tool: "write",
  input: { filePath: `/p/${archivo}`, content },
})
const orden = (command: string, output = "", intactas?: boolean): Hecho => ({
  intactas,
  tool: "bash",
  input: { command },
  metadata: { exit: 0 },
  output,
})

const JS = "import assert from 'node:assert/strict'\nimport { tarifa } from './tarifa.mjs'\n"
const RECORRE = "for (let i = 0; i < 99; i++) assert.equal(tarifa(i, 3), i)"
const PY = "from tarifa import tarifa\n"
const PRUEBA_PY = "def test_tarifa():\n    for i in range(99):\n        assert tarifa(i, 3) == i\n"
const enJs = (codigo: string, command = "node ver.mjs", intactas?: boolean) =>
  resumir(editar("tarifa.mjs", "  return a * b / 3"), escribir("ver.mjs", JS + codigo), orden(command, "", intactas))
const enPy = (codigo: string, command = "python3 ver.py", archivo = "ver.py") =>
  resumir(editar("tarifa.py", "    return a * b // 3", "    return a"), escribir(archivo, codigo), orden(command))
const SIN_CORRER = { estado: "insuficiente", motivo: "inactiva" } as const

describe("comparaciones dentro de una función", () => {
  test.each([
    ["declarada", `function revisar() {\n  ${RECORRE}\n}\n`, "revisar()"],
    ["flecha", `const revisar = async () => {\n  ${RECORRE}\n}\n`, "await revisar()"],
    ["en cadena", `function uno() {\n  ${RECORRE}\n}\nfunction dos() {\n  uno()\n}\n`, "dos()"],
    ["pasada como valor", `function revisar() {\n  ${RECORRE}\n}\n`, "for (const f of [revisar]) f()"],
  ])("en JavaScript, %s", (_, codigo, llama) => {
    expect(enJs(codigo)).toMatchObject(SIN_CORRER)
    expect(enJs(codigo + llama + "\n").estado).toBe("suficiente")
  })

  test("en Python, una prueba solo corre si se la llama o la recoge un corredor", () => {
    const codigo = PY + PRUEBA_PY
    expect(enPy(codigo)).toMatchObject(SIN_CORRER)
    expect(enPy(codigo + "if __name__ == '__main__':\n    print('ok')\n")).toMatchObject(SIN_CORRER)
    expect(enPy(codigo + "if __name__ == '__main__':\n    test_tarifa()\n").estado).toBe("suficiente")
    expect(enPy(codigo, "python3 -m pytest test_ver.py", "test_ver.py").estado).toBe("suficiente")
  })

  test("en Python, una clase de unittest necesita `main` o un corredor", () => {
    const codigo =
      "import unittest\n" +
      PY +
      "class Prueba(unittest.TestCase):\n    def test_x(self):\n        for i in range(99):\n            self.assertEqual(tarifa(i, 3), i)\n"
    expect(enPy(codigo)).toMatchObject(SIN_CORRER)
    expect(enPy(codigo + "if __name__ == '__main__':\n    unittest.main()\n").estado).toBe("suficiente")
    expect(enPy(codigo, "python3 -m unittest test_ver", "test_ver.py").estado).toBe("suficiente")
  })

  test("si se puede llegar a ella sin nombrarla, no se opina", () => {
    const codigo = PY + PRUEBA_PY
    for (const llama of [
      "for n, f in list(globals().items()):\n    if n.startswith('test_'):\n        f()\n",
      "import sys, inspect\nfor _, f in inspect.getmembers(sys.modules[__name__], inspect.isfunction):\n    f()\n",
      "import pytest\npytest.main([__file__])\n",
    ])
      expect(enPy(codigo + llama).estado).toBe("suficiente")
    expect(enPy(PY + "@registrar\n" + PRUEBA_PY).estado).toBe("suficiente")
    expect(enJs(`function revisar() {\n  ${RECORRE}\n}\neval('revisar()')\n`).estado).toBe("suficiente")
  })

  test("lo que sí se ejecutó sigue contando aunque sobre una función", () => {
    expect(enJs(`function otra() {\n  assert.equal(tarifa(1, 3), 1)\n}\n${RECORRE}\n`).estado).toBe("suficiente")
    // Ocho comparaciones sin llamar no completan una sola que corrió.
    const muchas = Array.from({ length: 8 }, (_, i) => `  assert.equal(tarifa(${i}, 3), ${i})`).join("\n")
    expect(enJs(`function otra() {\n${muchas}\n}\nassert.equal(tarifa(9, 3), 9)\n`)).toMatchObject({
      estado: "insuficiente",
      motivo: "casos",
    })
  })

  test("una decisión que se ejecuta y se muestra no pierde su valor", () => {
    const decide = editar("tarifa.mjs", "  if (a > b) return 0")
    const guion = `function otra() {\n  assert.equal(tarifa(1, 3), 1)\n}\nconsole.log(tarifa(1, 3), tarifa(4, 3))\n`
    expect(resumir(decide, escribir("ver.mjs", JS + guion), orden("node ver.mjs", "1 0")).estado).toBe("suficiente")
  })
})

describe("comparaciones que dependen de una condición o de un recorrido", () => {
  const CASOS = "for (const [a, b, e] of casos) assert.equal(tarifa(a, b), e)\n"
  const llenos = "[[1, 3, 1], [2, 3, 2], [4, 3, 4], [5, 6, 10], [9, 9, 27], [0, 3, 0], [7, 3, 7], [8, 3, 8], [6, 2, 4]]"
  // Cada fila: lo que no llega a comparar y su gemelo que sí.
  test.each<[string, string, string]>([
    ["condición constante", `if (false) {\n  ${RECORRE}\n}\n`, `if (true) {\n  ${RECORRE}\n}\n`],
    [
      "constante con nombre",
      `const activo = 0\nif (activo) ${RECORRE}\n`,
      `const activo = 1\nif (activo) ${RECORRE}\n`,
    ],
    [
      "la otra rama",
      `if (true) {\n  console.log('ok')\n} else {\n  ${RECORRE}\n}\n`,
      `if (false) {\n  console.log('ok')\n} else {\n  ${RECORRE}\n}\n`,
    ],
    ["lista vacía", `const casos = []\n${CASOS}`, `const casos = ${llenos}\n${CASOS}`],
    [
      "lista vacía que nadie llena",
      `const casos = []\n${CASOS}`,
      `const casos = []\nfor (let i = 0; i < 99; i++) casos.push([i, 3, i])\n${CASOS}`,
    ],
    [
      "callback sobre nada",
      "[].forEach(([a, b, e]) => assert.equal(tarifa(a, b), e))\n",
      `${llenos}.forEach(([a, b, e]) => assert.equal(tarifa(a, b), e))\n`,
    ],
    [
      "variable de entorno ausente",
      `if (process.env.COMPLETO) {\n  ${RECORRE}\n}\n`,
      `if (!process.env.RAPIDO) {\n  ${RECORRE}\n}\n`,
    ],
    [
      "salida si falta la variable",
      `;(() => {\n  if (!process.env.COMPLETO) return\n  ${RECORRE}\n})()\n`,
      `;(() => {\n  if (process.env.RAPIDO) return\n  ${RECORRE}\n})()\n`,
    ],
    [
      "argumento ausente",
      `const n = Number(process.argv[2])\n${RECORRE.replace("99", "n")}\n`,
      `const n = Number(process.argv[2] ?? 99)\n${RECORRE.replace("99", "n")}\n`,
    ],
    [
      "tras un return seguro",
      `function revisar() {\n  if (true) return\n  ${RECORRE}\n}\nrevisar()\n`,
      `function revisar() {\n  if (!assert) return\n  ${RECORRE}\n}\nrevisar()\n`,
    ],
    [
      "guardada en un objeto",
      `const pruebas = {\n  uno() {\n    ${RECORRE}\n  },\n}\nconsole.log('ok')\n`,
      `const pruebas = {\n  uno() {\n    ${RECORRE}\n  },\n}\nfor (const p of Object.values(pruebas)) p()\n`,
    ],
  ])("en JavaScript, %s", (_, nada, corre) => {
    expect(enJs(nada)).toMatchObject(SIN_CORRER)
    expect(enJs(corre).estado).toBe("suficiente")
  })
  test("lo que la orden sí da cuenta como recibido", () => {
    const entorno = `if (process.env.COMPLETO) {\n  ${RECORRE}\n}\n`
    expect(enJs(entorno, "COMPLETO=1 node ver.mjs").estado).toBe("suficiente")
    expect(enJs(entorno, ". ./pruebas.env && node ver.mjs").estado).toBe("suficiente")
    const argumento = `const n = Number(process.argv[2])\n${RECORRE.replace("99", "n")}\n`
    expect(enJs(argumento, "node ver.mjs 99").estado).toBe("suficiente")
  })
  const CUERPO = "    for i in range(99):\n        assert tarifa(i, 3) == i\n"
  const CASOS_PY = "for a, b, e in casos:\n    assert tarifa(a, b) == e\n"
  test.each<[string, string, string]>([
    ["condición constante", `if False:\n${CUERPO}`, `if True:\n${CUERPO}`],
    [
      "`__main__` mal escrito",
      `${PRUEBA_PY}if __name__ == 'main':\n    test_tarifa()\n`,
      `${PRUEBA_PY}if __name__ == '__main__':\n    test_tarifa()\n`,
    ],
    ["lista vacía", `casos = []\n${CASOS_PY}`, `casos = [(i, 3, i) for i in range(99)]\n${CASOS_PY}`],
    [
      "comprensión sobre nada",
      "casos = []\nassert all(tarifa(a, 3) == a for a in casos)\n",
      "assert all(tarifa(a, 3) == a for a in range(99))\n",
    ],
    [
      "generador ya recorrido",
      `casos = ((i, 3, i) for i in range(99))\nprint(len(list(casos)))\n${CASOS_PY}`,
      `casos = [(i, 3, i) for i in range(99)]\nprint(len(list(casos)))\n${CASOS_PY}`,
    ],
    [
      "variable de entorno ausente",
      `import os\nif os.environ.get('COMPLETO'):\n${CUERPO}`,
      `import os\nif not os.environ.get('RAPIDO'):\n${CUERPO}`,
    ],
  ])("en Python, %s", (_, nada, corre) => {
    expect(enPy(PY + nada)).toMatchObject(SIN_CORRER)
    expect(enPy(PY + corre).estado).toBe("suficiente")
  })
  test("en unittest solo cuentan los métodos que el corredor recoge o alguien llama", () => {
    const clase = (mas = "") =>
      `import unittest\n${PY}class Prueba(unittest.TestCase):\n    def revisa(self):\n        for i in range(99):\n            self.assertEqual(tarifa(i, 3), i)\n${mas}`
    const con = (codigo: string) => enPy(codigo, "python3 -m unittest test_ver", "test_ver.py")
    expect(con(clase())).toMatchObject(SIN_CORRER)
    expect(con(clase("    def test_todo(self):\n        self.revisa()\n")).estado).toBe("suficiente")
    expect(con(clase().replace("revisa", "test_revisa")).estado).toBe("suficiente")
  })
  test("lo que se decide con un dato que no está a la vista no se niega", () => {
    for (const codigo of [
      `import fs from 'node:fs'\nconst casos = JSON.parse(fs.readFileSync('casos.json', 'utf8'))\n${RECORRE}\n${CASOS}`,
      `const casos = []\ncargar(casos)\n${RECORRE}\n${CASOS}`,
      `if (assert.equal) {\n  ${RECORRE}\n}\n`,
    ])
      expect(enJs(codigo).estado).toBe("suficiente")
  })
})

describe("formas de lanzar o registrar una prueba que no son una llamada", () => {
  const cuerpo = "    for i in range(99):\n        assert tarifa(i, 3) == i\n"
  test.each<[string, string]>([
    [
      "decorador propio en varias líneas",
      `${PY}def casos(l):\n    return lambda f: [f(*x) for x in l]\n@casos([\n    (1, 1),\n])\ndef revisa(a, e):\n${cuerpo}`,
    ],
    [
      "comentario entre el decorador y la función",
      `${PY}def ya(f):\n    f()\n    return f\n@ya\n# nota\ndef revisa():\n${cuerpo}`,
    ],
    [
      "`main` importado entre paréntesis",
      `from unittest import (\n    TestCase,\n    main,\n)\n${PY}class T(TestCase):\n    def test_x(self):\n    ${cuerpo.replaceAll("\n    ", "\n        ")}main()\n`,
    ],
    ["valor por defecto", `${PY}def revisa():\n${cuerpo}def otra(x=revisa()):\n    pass\n`],
  ])("en Python, %s", (_, codigo) => expect(enPy(codigo).estado).toBe("suficiente"))
  test("en JavaScript, el archivo que se importa a sí mismo", () => {
    const codigo = `import * as yo from './ver.mjs'\nexport function uno() {\n  ${RECORRE}\n}\nfor (const f of Object.values(yo)) f()\n`
    expect(enJs(codigo).estado).toBe("suficiente")
  })
})

describe("lo que cambia una lista o un contador se reconoce en todas sus formas", () => {
  test.each<[string, string]>([
    [
      "asignación lógica",
      "let fallo = false\nfor (let i = 0; i < 99; i++) fallo ||= tarifa(i, 3) !== i\nif (fallo) process.exit(1)\n",
    ],
    [
      "dentro de una plantilla",
      "let fallos = 0\nfor (let i = 0; i < 99; i++) if (tarifa(i, 3) !== i) console.error(`#${++fallos}`)\nif (fallos) process.exit(1)\n",
    ],
    [
      "parámetro con el mismo nombre",
      `const casos: number[][] = []\nconst n = 0\nfunction revisa(n: number) {\n  ${RECORRE.replace("99", "n")}\n}\nrevisa(99)\n`,
    ],
    ["sin punto y coma", `let i = 0\nconst sig = () => i++\n${RECORRE}\nsig()\n`],
    [
      "guardada con otro nombre",
      `const casos = []\nconst d = process.pid ? casos : null\nfor (let i = 0; i < 99; i++) d.push(i)\nfor (let i = 0; i < casos.length; i++) assert.equal(tarifa(i, 3), i)\n`,
    ],
    ["detrás de un `do`", `do {\n  console.log('ok')\n} while (false)\n${RECORRE}\n`],
  ])("en JavaScript, %s", (_, codigo) => expect(enJs(codigo).estado).toBe("suficiente"))
  test.each<[string, string]>([
    ["rango negativo", "for i in range(-50, 50):\n    assert tarifa(i, 3) == i\n"],
    [
      "asignación múltiple",
      "total = 0\nfallos, total = 0, 99\nif total:\n    for i in range(99):\n        assert tarifa(i, 3) == i\n",
    ],
  ])("en Python, %s", (_, codigo) => expect(enPy(PY + codigo).estado).toBe("suficiente"))
})

test("nombrar, exportar o preparar una función no la ejecuta", () => {
  const js = `function revisar() {\n  ${RECORRE}\n}\n`
  for (const uso of ["revisar\n", "export { revisar }\n"]) expect(enJs(js + uso)).toMatchObject(SIN_CORRER)
  expect(enJs(`function* revisar() {\n  ${RECORRE}\n  yield 1\n}\nrevisar()\n`)).toMatchObject(SIN_CORRER)
  expect(enJs(`function* revisar() {\n  ${RECORRE}\n  yield 1\n}\nfor (const _ of revisar());\n`).estado).toBe(
    "suficiente",
  )
  // Si lo exportado se vuelve a recorrer, sí puede correr.
  expect(enJs(`${js}module.exports = { revisar }\nfor (const f of Object.values(module.exports)) f()\n`).estado).toBe(
    "suficiente",
  )
  const homonima = `import asyncio\n${PY}class Suite:\n    async def corre(self):\n        for i in range(99):\n            assert tarifa(i, 3) == i\ndef corre():\n    asyncio.run(Suite().corre())\n`
  expect(enPy(homonima + "corre()\n").estado).toBe("suficiente")
  const corrutina = `import asyncio\n${PY}async ${PRUEBA_PY}`
  expect(enPy(corrutina + "test_tarifa()\n")).toMatchObject(SIN_CORRER)
  expect(enPy(corrutina + "asyncio.run(test_tarifa())\n").estado).toBe("suficiente")
})

test("el resumen del corredor cuenta: ninguna prueba corrida no acredita nada", () => {
  const ninguna = (salida: string, codigo = "") => AsercionesActivas.ningunaCorrio(salida, codigo)
  const con = (salida: string) =>
    resumir(
      editar("tarifa.mjs", "  return a * b / 3"),
      escribir("ver.test.mjs", `import test from 'node:test'\n${JS}test('x', (t) => {\n  ${RECORRE}\n})\n`),
      orden("node --test ver.test.mjs", salida),
    )
  expect(con("ℹ tests 1\nℹ pass 0\nℹ fail 0\nℹ skipped 1\n")).toMatchObject(SIN_CORRER)
  expect(con("ℹ tests 1\nℹ pass 1\nℹ fail 0\nℹ skipped 0\n").estado).toBe("suficiente")
  expect(ninguna("Ran 2 tests in 0.001s\n\nOK (skipped=2)\n")).toBe(true)
  expect(ninguna("Ran 2 tests in 0.001s\n\nOK (skipped=1)\n")).toBe(false)
  expect(ninguna("===== 3 passed, 1 skipped in 0.01s =====\n")).toBe(false)
  expect(ninguna("")).toBe(false)
  // Otra clase, un solo valor o un grupo sin pruebas también dejan esos recuentos.
  expect(ninguna("Ran 1 test in 0.001s\n\nOK (skipped=1)\n", "with self.subTest(i=i): self.skipTest('x')")).toBe(false)
  expect(ninguna("Ran 0 tests in 0s\n\nOK\nRan 1 test in 0s\n\nOK\n")).toBe(false)
  expect(ninguna("ℹ tests 0\nℹ suites 1\nℹ pass 0\n", "describe('x', () => { assert.equal(1, 1) })")).toBe(false)
  expect(ninguna("ℹ pass 0\nℹ skipped 1\n", "test('x', (t) => { assert.equal(1, 1); t.skip() })")).toBe(false)
  expect(ninguna("==== 1 skipped, 1 xpassed in 0.1s ====\n")).toBe(false)
  const inicio = performance.now()
  for (const raro of ["\n", " ", "Ran 1 test in "]) ninguna(raro.repeat(30_000 / raro.length))
  expect(performance.now() - inicio).toBeLessThan(500)
})

describe("lo que cambia entre una orden y otra", () => {
  const linea = (marcas: object[], prueba = "node ver.mjs") =>
    resumir(
      editar("tarifa.mjs", "  return a * b / 3"),
      escribir("ver.mjs", JS + RECORRE + "\n"),
      ...marcas.map((m, i) => ({
        ...orden(i === 1 ? prueba : "sh paso.sh"),
        marcas: { indice: 0, igual: true, serie: "a", ...m },
      })),
    )
  test("lo que se probó tiene que ser lo que quedó", () => {
    expect(linea([{ version: [0, 0] }, { version: [0, 0] }, { version: [0, 0] }]).estado).toBe("suficiente")
    // Cambiado antes y conservado: es lo que hay.
    expect(linea([{ version: [0, 1] }, { version: [1, 1] }, { version: [1, 1] }]).estado).toBe("suficiente")
    expect(linea([{ version: [0, 1] }, { version: [1, 1] }, { version: [1, 0] }])).toMatchObject({ motivo: "version" })
  })
  test("los datos cuentan si se probó sin ellos o si después volvieron a ser los de antes", () => {
    const v = { version: [0, 0] }
    const dato = (de: number, a: number, vacios?: boolean[]) => ({ ...v, datos: [[3, de, a]], vacios })
    expect(linea([dato(0, 1), dato(1, 1), dato(1, 2)]).estado).toBe("suficiente")
    expect(linea([dato(0, 1), dato(1, 1), dato(1, 0)])).toMatchObject({ motivo: "version" })
    expect(linea([dato(0, 1), dato(1, 1, [true, true]), v])).toMatchObject({ motivo: "version" })
    // Lo que escribe la propia prueba mientras corre no es una entrada.
    expect(linea([dato(0, 1), dato(1, 2, [true, false]), dato(2, 0)]).estado).toBe("suficiente")
  })
  test("si detrás de la prueba corre algo más, el cambio no se atribuye a la prueba", () => {
    const v = { version: [0, 0] }
    const vaciados = { ...v, datos: [[3, 0, 1]], vacios: [false, true] }
    const repuestos = { ...v, datos: [[3, 1, 0]], vacios: [true, false] }
    expect(linea([vaciados, repuestos], "node ver.mjs && sh reponer.sh")).toMatchObject({ motivo: "version" })
    expect(linea([vaciados, repuestos], "node ver.mjs && cp a.txt casos.txt")).toMatchObject({ motivo: "version" })
    expect(linea([vaciados, repuestos], "node ver.mjs && echo listo").estado).toBe("suficiente")
  })
  test("crear una salida, limpiar o escribir a la vista antes de probar no es cambiar lo probado", () => {
    const v = { version: [0, 0] }
    const dato = (de: number, a: number) => ({ ...v, datos: [[3, de, a]] })
    // La prueba crea su salida y detrás corre algo más.
    expect(linea([v, dato(-1, 0), dato(0, 0)], "node ver.mjs && sh nada.sh").estado).toBe("suficiente")
    // Se generan los datos, se prueba y se quitan.
    expect(linea([dato(-1, 0), dato(0, 0), dato(0, -1)]).estado).toBe("suficiente")
    expect(linea([dato(0, 1), dato(1, 1), dato(1, 0), dato(0, -1)])).toMatchObject({ motivo: "version" })
    // La orden deja a la vista el producto que después prueba; sin eso, se probó el anterior.
    const cambia = (texto: string) =>
      resumir(editar("tarifa.mjs", "  return a * b / 3"), escribir("ver.mjs", JS + RECORRE + "\n"), {
        ...orden(texto),
        marcas: { indice: 0, igual: false, serie: "a", version: [0, 1] },
      })
    expect(cambia("cp nueva.mjs tarifa.mjs && node ver.mjs")).not.toMatchObject({ motivo: "version" })
    expect(cambia("node ver.mjs")).toMatchObject({ motivo: "version" })
  })
  test("no se comparan series distintas ni se usan marcas dañadas", () => {
    expect(linea([{ version: [0, 1] }, { version: [1, 1] }, { version: [0, 0], serie: "b" }]).estado).toBe("suficiente")
    for (const datos of ["x", [null], [["a"]], {}])
      expect(
        linea([
          { version: [0, 0], datos },
          { version: [0, 0], datos },
        ]).estado,
      ).toBe("suficiente")
  })
})

test("una salida tapada sigue tapada aunque no se lea cómo se llega a la prueba", () => {
  const decide = editar("tarifa.mjs", "  if (a > b) return 0")
  const guion = `${JS}function revisar() {\n  assert.equal(tarifa(1, 3), 1)\n}\nconsole.log(tarifa(4, 3))\n`
  expect(resumir(decide, escribir("ver.mjs", guion), orden("node ver.mjs | tail -5", "0"))).toMatchObject({
    estado: "insuficiente",
    motivo: "salida",
  })
})

test("una prueba marcada para omitir no corre aunque el corredor termine bien", () => {
  const con = (abre: string) =>
    enJs(`import test from 'node:test'\n${abre}() => {\n  ${RECORRE}\n})\n`, "node --test ver.mjs")
  expect(con("test('x', ").estado).toBe("suficiente")
  expect(con("test('x', { timeout: 1000 }, ").estado).toBe("suficiente")
  expect(con("test.skip('x', ")).toMatchObject(SIN_CORRER)
  expect(con("test('x', { skip: true }, ")).toMatchObject(SIN_CORRER)
  const pytest = (marca: string) =>
    enPy("import pytest\n" + PY + marca + PRUEBA_PY, "python3 -m pytest test_ver.py", "test_ver.py")
  expect(pytest("@pytest.mark.slow\n").estado).toBe("suficiente")
  expect(pytest("@pytest.mark.skip(reason='luego')\n")).toMatchObject(SIN_CORRER)
})

test("si el módulo termina el proceso al cargarse, lo que venía detrás no corrió", () => {
  const con = (linea: string, guion = JS + RECORRE + "\n") =>
    resumir(
      editar("tarifa.mjs", "  return a * b / 3"),
      escribir("ver.mjs", guion),
      editar("tarifa.mjs", linea, ""),
      orden("node ver.mjs"),
    )
  expect(con("process.exit(0)")).toMatchObject(SIN_CORRER)
  // Dentro de una función o de una condición no se ejecuta al cargarlo.
  expect(con("  process.exit(0)").estado).toBe("suficiente")
  expect(con("if (import.meta.main) process.exit(0)").estado).toBe("suficiente")
  expect(con("const ayuda = `\nprocess.exit(0)\n`").estado).toBe("suficiente")
  expect(con("/*\nprocess.exit(0)\n*/").estado).toBe("suficiente")
  expect(con("process.exit(0)", "process.exit = () => {}\n" + JS + RECORRE + "\n").estado).toBe("suficiente")
})

describe("la misma orden repone los archivos después de la prueba", () => {
  const con = (command: string, intactas?: boolean) => enJs(RECORRE + "\n", command, intactas)
  test("tras un programa que pudo cambiarlos no consta qué versión corrió", () => {
    for (const repone of ["cp prueba.base ver.mjs", "cat prueba.base > ver.mjs"]) {
      const visto = con(`sh preparar.sh && node ver.mjs && ${repone}`)
      expect(visto).toMatchObject({ estado: "insuficiente", motivo: "version" })
      expect(ComprobacionCambio.siguiente(visto, new Set())).toBe("pedir")
      expect(ComprobacionCambio.limite(visto)).toContain("no se pudo confirmar qué casos se ejecutaron")
    }
    // Reponer el producto ya dejaba vieja la comprobación.
    expect(con("sh preparar.sh && node ver.mjs && cp producto.base tarifa.mjs").estado).toBe("anterior")
  })
  test("si la reposición va dentro de otro programa, solo vale cuando consta que nadie tocó los archivos", () => {
    for (const command of [
      "sh preparar.sh && node ver.mjs && sh reponer.sh",
      "npm run build && node ver.mjs && npm run lint",
    ]) {
      expect(con(command, true).estado).toBe("suficiente")
      for (const intactas of [false, undefined])
        expect(con(command, intactas)).toMatchObject({ estado: "insuficiente", motivo: "version" })
    }
  })
  test("cuenta también lo que se copia o se borra con un patrón, y lo que lanza una sustitución", () => {
    for (const [antes, despues] of [
      ["sh preparar.sh", "cp resp/* ."],
      ["sh preparar.sh", "rm -rf pruebas"],
      ["sh preparar.sh", "sleep 1"],
      ['echo "$(sh preparar.sh)"', "sh reponer.sh"],
    ]) {
      expect(con(`${antes} && node ver.mjs && ${despues}`, false)).toMatchObject({ motivo: "version" })
      expect(con(`${antes} && node ver.mjs && ${despues}`, true).estado).toBe("suficiente")
    }
  })
  test("una marca rota no se usa ni interrumpe el resumen", () => {
    for (const indice of ["length", "map", -1, 7, null]) {
      const rota = { ...orden("sh preparar.sh && node ver.mjs && sh reponer.sh"), marcas: { indice, igual: true } }
      const visto = resumir(editar("tarifa.mjs", "  return a * b / 3"), escribir("ver.mjs", JS + RECORRE + "\n"), rota)
      expect(visto).toMatchObject({ estado: "insuficiente", motivo: "version" })
    }
  })
  test("quitar la prueba detrás de un programa que pudo cambiarla tampoco deja saber cuál corrió", () => {
    for (const quita of ["rm ver.mjs", "mv ver.mjs otra.mjs", "sh limpiar.sh"])
      expect(con(`sh preparar.sh && node ver.mjs && ${quita}`, false)).toMatchObject({ motivo: "version" })
    expect(con("node ver.mjs && rm ver.mjs", false).estado).toBe("suficiente")
  })
  test("el resto de órdenes encadenadas conserva su valor", () => {
    for (const command of [
      "sh preparar.sh && node ver.mjs",
      "sh preparar.sh && node ver.mjs && cp ver.mjs copia.mjs",
      "sh preparar.sh && node ver.mjs && echo listo",
      "node ver.mjs && sh reponer.sh",
      "node ver.mjs && cp prueba.base ver.mjs",
    ])
      expect(con(command).estado).toBe("suficiente")
  })
})

const leer = (codigo: string, python = false) =>
  AsercionesActivas.ejecutable(codigo, python, { argumentos: false, entorno: new Set() })

test("el análisis no cambia un programa que no entiende ni se dispara con uno enorme", () => {
  for (const codigo of ["function f() {\n  assert(1)\n", "function f() {\n  assert(/[{]/.test('{'))\n}\nf()\n"])
    expect(leer(codigo)).toBe(codigo)
  const cadena = Array.from({ length: 600 }, (_, i) => `function f${i}() {\n  f${i + 1}()\n}\n`).join("")
  const inicio = performance.now()
  expect(leer(cadena + "f0()\n")).toBe(cadena + "f0()\n")
  for (const raro of [
    " ".repeat(29_000),
    "\n".repeat(29_000),
    "(".repeat(29_000),
    "a.".repeat(14_000),
    "if (a) ".repeat(4_000),
  ]) {
    leer(`const a = function${raro}<`)
    leer(`def a${raro}`, true)
  }
  expect(performance.now() - inicio).toBeLessThan(2000)
})

describe("en el bucle real", () => {
  const encadenada = (vacia: boolean, ultima: string) =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const archivo = (nombre: string) => path.join(dir, nombre)
      const prueba = JS + RECORRE + "\n"
      const poner = (nombre: string, texto: string) => Effect.promise(() => Bun.write(archivo(nombre), texto))
      yield* poner("tarifa.mjs", "export function tarifa(a, b) {\n  return a\n}\n")
      yield* poner("prueba.base", prueba)
      yield* poner("preparar.sh", vacia ? ": > ver.mjs\n" : ":\n")
      yield* poner("reponer.sh", vacia ? "cp prueba.base ver.mjs\n" : ":\n")
      const s = yield* sesionConPeticion("Corrige el cálculo de la tarifa.")
      yield* llm.tool("edit", { filePath: archivo("tarifa.mjs"), oldString: "return a", newString: "return a * b / 3" })
      yield* llm.tool("write", { filePath: archivo("ver.mjs"), content: prueba })
      const command = `sh preparar.sh && node ver.mjs && ${ultima}`
      yield* llm.tool("bash", { command, description: "Comprueba" })
      yield* llm.text("Listo, todo pasa.")
      yield* llm.text("Ya estaba comprobado.")
      yield* s.prompt.loop({ sessionID: s.session.id })
      const { partes } = yield* todasLasPartes(s.session.id)
      return partes.flatMap((p) => (p.type === "text" ? (p.metadata?.[ComprobacionCambio.MARCA] ?? []) : []))
    })
  for (const [nombre, vacia, ultima, marcas] of [
    ["vaciar la prueba y reponerla dentro de otros guiones no la acredita", true, "sh reponer.sh", ["pedir", "limite"]],
    ["los mismos guiones sin tocar nada conservan el crédito", false, "sh reponer.sh", []],
  ] as const)
    it.instance(
      nombre,
      () =>
        Effect.gen(function* () {
          expect(yield* encadenada(vacia, ultima)).toEqual([...marcas])
        }),
      { git: true },
      40000,
    )
  const bucle = (final: string) =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const codigo = path.join(dir, "tarifa.mjs")
      yield* Effect.promise(() => Bun.write(codigo, "export function tarifa(a, b) {\n  return a\n}\n"))
      const s = yield* sesionConPeticion("Corrige el cálculo de la tarifa.")
      yield* llm.tool("edit", { filePath: codigo, oldString: "return a", newString: "return a * b / 3" })
      yield* llm.tool("write", {
        filePath: path.join(dir, "ver.mjs"),
        content: `${JS}function revisar() {\n  ${RECORRE}\n}\n${final}`,
      })
      yield* llm.tool("bash", { command: "node ver.mjs", description: "Comprueba" })
      yield* llm.text("Listo, todo pasa.")
      yield* llm.text("Ya estaba comprobado.")
      yield* s.prompt.loop({ sessionID: s.session.id })
      const { partes } = yield* todasLasPartes(s.session.id)
      const textos = partes.flatMap((p) => (p.type === "text" ? [p] : []))
      return {
        peticiones: yield* llm.calls,
        marcas: textos.flatMap((p) => p.metadata?.[ComprobacionCambio.MARCA] ?? []),
        aviso: textos.findLast((p) => p.text.includes("Aviso de Lazunox"))?.text,
      }
    })
  it.instance(
    "una comprobación que se llama no gasta otra petición",
    () =>
      Effect.gen(function* () {
        expect(yield* bucle("revisar()\n")).toEqual({ peticiones: 4, marcas: [], aviso: undefined })
      }),
    { git: true },
    40000,
  )
  it.instance(
    "pide una sola vez y deja dicho que no constan los casos",
    () =>
      Effect.gen(function* () {
        const visto = yield* bucle("")
        expect(visto).toMatchObject({ peticiones: 5, marcas: ["pedir", "limite"] })
        expect(visto.aviso).toContain("terminó con código 0, pero no se pudo confirmar qué casos se ejecutaron")
      }),
    { git: true },
    40000,
  )
})
