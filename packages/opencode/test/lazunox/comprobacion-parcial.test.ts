import { describe, expect, test } from "bun:test"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { ComprobacionCambio } from "@/session/comprobacion-cambio"
import { MessageID, PartID, SessionID } from "@/session/schema"

const sessionID = SessionID.make("ses_parcial")
const model = { providerID: ProviderV2.ID.make("local"), modelID: ModelV2.ID.make("prueba") }

/** Hechos ya guardados. Cada elemento es una respuesta; el reloj avanza con cada herramienta. */
type Hecho = { tool: string; input: Record<string, unknown>; metadata?: Record<string, unknown>; output?: string }
function historia(...respuestas: Hecho[][]) {
  let reloj = 10
  const id = MessageID.ascending()
  const mensajes: SessionV1.WithParts[] = [
    {
      info: { role: "user", sessionID, id, model, agent: "build", time: { created: 1 } },
      parts: [{ type: "text", id: PartID.ascending(), sessionID, messageID: id, text: "Corrige el cálculo" }],
    },
  ]
  for (const hechos of respuestas) {
    const messageID = MessageID.ascending()
    mensajes.push({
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
        time: { created: reloj },
      },
      parts: hechos.map((h) => ({
        id: PartID.ascending(),
        sessionID,
        messageID,
        type: "tool" as const,
        tool: h.tool,
        callID: "c" + reloj,
        state: {
          status: "completed" as const,
          input: h.input,
          metadata: h.metadata ?? {},
          title: "",
          output: h.output ?? "",
          time: { start: (reloj += 10), end: (reloj += 5) },
        },
      })),
    })
  }
  return mensajes
}
const estado = (...respuestas: Hecho[][]) => ComprobacionCambio.resumir(historia(...respuestas))

const editar = (archivo = "tarifa.mjs", nombre = "tarifa", cuenta = "a * b / 3"): Hecho => ({
  tool: "edit",
  input: { filePath: `/p/${archivo}` },
  metadata: { diff: `@@ -1,3 +1,3 @@\n export function ${nombre}(a, b) {\n-  return a\n+  return ${cuenta}\n }\n` },
})
const escribir = (archivo: string, content: string): Hecho => ({
  tool: "write",
  input: { filePath: `/p/${archivo}`, content },
})
const orden = (command: string, metadata: Record<string, unknown> = {}, output = ""): Hecho => ({
  tool: "bash",
  input: { command },
  metadata: { exit: 0, ...metadata },
  output,
})

const JS = `import { test, describe } from "node:test"
import assert from "node:assert"
import { tarifa } from "./tarifa.mjs"
describe("tarifa nueva", () => {
  test("rejilla completa", () => {
    for (let i = 0; i < 99; i++) for (let j = 1; j < 20; j++) assert.equal(tarifa(i, j), suma(i, j))
  })
  test("bordes", () => assert.equal(tarifa(0, 3), 0))
})
`
const PY = `from tarifa import tarifa
class TestTarifa:
    def test_rejilla(self):
        for i in range(99):
            for j in range(1, 20):
                assert tarifa(i, j) == suma(i, j)
    def test_bordes(self):
        assert tarifa(0, 3) == 0
`
const DIFERENCIA = "AssertionError [ERR_ASSERTION]: distinto"
const js = [editar()],
  py = [editar("tarifa.py")]
const nuevaJs = [escribir("nueva.test.mjs", JS)],
  nuevaPy = [escribir("test_nueva.py", PY)]

describe("una ejecución filtrada por nombre", () => {
  test.each([
    "node --test --test-name-pattern=ajena nueva.test.mjs",
    "node --test --test-name-pattern ajena nueva.test.mjs",
    'node --test --test-name-pattern="otra cosa" nueva.test.mjs',
    "node --test nueva.test.mjs --test-name-pattern ajena",
    "bun test nueva.test.mjs -t ajena",
    // Fuera de mocha no es un tiempo.
    "vitest run nueva.test.mjs -t 5s",
    "vitest run nueva.test.mjs -t ajena",
    "npm test -- --testNamePattern=ajena nueva.test.mjs",
    // Solo una de las dos.
    "bun test nueva.test.mjs -t bordes",
    // No es un texto literal: no se sabe qué elige.
    "bun test nueva.test.mjs -t 'rejilla (completa)'",
  ])("no acredita si no se ve que corrió todo lo escrito: %s", (o) =>
    expect(estado(js, nuevaJs, [orden(o)]).estado).toBe("ninguna"),
  )

  test.each([
    "python3 -m pytest -q test_nueva.py -k ajena",
    "python3 -m pytest -q -k ajena test_nueva.py",
    "pytest -kajena test_nueva.py",
    "pytest test_nueva.py -k 'not rejilla'",
    "pytest test_nueva.py -k 'not (rejilla)'",
    "pytest test_nueva.py::TestTarifa::test_bordes",
    "pytest test_nueva.py::TestTarifa::test_rejilla[3]",
  ])("tampoco en Python: %s", (o) => expect(estado(py, nuevaPy, [orden(o)]).estado).toBe("ninguna"))

  test.each([
    "node --test nueva.test.mjs",
    "bun test nueva.test.mjs -t 'tarifa nueva'",
    "bun test nueva.test.mjs -t 'rejilla|bordes'",
    "mocha -t 5000 nueva.test.mjs",
    "mocha -t 5s nueva.test.mjs",
    "npx mocha -t 500ms nueva.test.mjs",
    "bun test nueva.test.mjs -t ''",
  ])("sí acredita si elige todas: %s", (o) => expect(estado(js, nuevaJs, [orden(o)]).estado).toBe("suficiente"))

  test.each([
    "pytest test_nueva.py",
    "pytest test_nueva.py -k tarifa",
    "pytest test_nueva.py -k ''",
    "pytest test_nueva.py -k 'rejilla or bordes'",
    "pytest test_nueva.py -k 'not ajena'",
    "pytest test_nueva.py::TestTarifa",
    "pytest test_nueva.py::TestTarifa::test_rejilla test_nueva.py::TestTarifa::test_bordes",
  ])("y en Python: %s", (o) => expect(estado(py, nuevaPy, [orden(o)]).estado).toBe("suficiente"))

  test("el nombre completo lleva delante el del grupo", () => {
    const una = JS.replace(/  test\("bordes".*\n/, "")
    const corre = (filtro: string) =>
      estado(js, [escribir("nueva.test.mjs", una)], [orden(`jest nueva.test.mjs ${filtro}`)])
    expect(corre("-t 'tarifa nueva rejilla completa'").estado).toBe("suficiente")
    expect(corre("-t 'rejilla completa tarifa nueva'").estado).toBe("ninguna")
  })

  const BUCLE = "for (let i = 0; i < 99; i++) for (let j = 1; j < 20; j++) assert.equal(tarifa(i, j), suma(i, j))"
  const partida = (abre: string, detras = "") =>
    `import assert from "node:assert"\nimport { tarifa } from "./tarifa.mjs"\n${abre} () => {\n  ${BUCLE}\n})\n${detras}`
  test.each([
    ["tras `test(`", 'test(\n  "rejilla completa",\n '],
    ["tras `each([`", 'test.each([\n  [1, 2],\n  [3, "a"],\n])("rejilla %i",'],
    ["con los dos", "it.each([\n  { a: 1 },\n])(\n  'rejilla $a',\n "],
    ["en el grupo", 'describe(\n  "rejilla",\n  () => {\n    test("completa",'],
  ])("el título en otra línea también se ve: %s", (_, abre) => {
    const corre = (filtro: string, detras = "") =>
      estado(js, [escribir("nueva.test.mjs", partida(abre, detras))], [orden(`vitest run nueva.test.mjs -t ${filtro}`)])
    expect(corre("rejilla").estado).toBe("suficiente")
    expect(corre("ajena").estado).toBe("ninguna")
    expect(corre("rejilla", 'test(\n  "bordes",\n  () => assert.equal(tarifa(0, 3), 0),\n)\n').estado).toBe("ninguna")
  })

  test.each([
    ["-k uno", "-k 'uno or dos'", false],
    ["-k 'uno or dos'", "-k 'tres or dos or uno'", false],
    ["::uno", "::uno test_viejo.py::dos", false],
    ["-k uno", "-k ''", false],
    ["-k 'uno or dos'", "-k uno", true],
    ["-k uno", "-k 'uno and dos'", true],
    ["-k uno", "-k 'not uno or dos'", true],
    ["-k uno", "-k '(uno or dos)'", true],
    ["-k 'not uno'", "-k 'not uno and not dos'", true],
    ["::uno", "::dos", true],
    ["", "-k uno", true],
    ["::uno", "::uno -k dos", true],
  ])("falla con «%s», se corrige y pasa con «%s»: queda pendiente %p", (antes, ahora, queda) => {
    const corre = (filtro: string, metadata = {}) =>
      orden(`pytest test_viejo.py${filtro.startsWith("-") ? " " : ""}${filtro}`, metadata, DIFERENCIA)
    const corrige = [editar("tarifa.py", "tarifa", "a * b / 4")]
    expect(estado(py, [corre(antes, { exit: 1 })], corrige, [corre(ahora)]).fallo).toBe(queda)
  })

  test("si falla, el fallo cuenta; solo lo supera la misma u otra que la contenga", () => {
    const filtrada = "bun test nueva.test.mjs -t bordes"
    const falla = [orden(filtrada, { exit: 1 }, DIFERENCIA)]
    const corrige = [editar("tarifa.mjs", "tarifa", "a * b / 4")]
    expect(estado(js, nuevaJs, falla)).toMatchObject({ estado: "fallida", fallo: true })
    expect(estado(js, nuevaJs, falla, corrige, [orden("bun test nueva.test.mjs -t ajena")]).fallo).toBe(true)
    expect(estado(js, nuevaJs, falla, corrige, [orden(filtrada)]).fallo).toBe(false)
    const amoldada = [escribir("nueva.test.mjs", JS.replace("tarifa(0, 3), 0", "tarifa(0, 3), 1"))]
    expect(estado(js, nuevaJs, falla, corrige, amoldada, [orden(filtrada)]).fallo).toBe(true)
    expect(estado(js, nuevaJs, falla, corrige, [orden("bun test nueva.test.mjs")]).estado).toBe("suficiente")
  })

  test("no supera un fallo de las pruebas del proyecto", () => {
    const falla = [orden("npm test", { exit: 1 }, DIFERENCIA)]
    const corrige = [editar("tarifa.mjs", "tarifa", "a * b / 4")]
    expect(estado(js, falla, corrige, [orden("npm test -- -t ajena")]).fallo).toBe(true)
    expect(estado(js, falla, corrige, [orden("npm test")]).fallo).toBe(false)
    const nombrada = [orden("pytest test_viejo.py::test_uno", { exit: 1 }, DIFERENCIA)]
    expect(estado(py, nombrada, corrige, [orden("pytest test_viejo.py::test_dos")]).fallo).toBe(true)
    expect(estado(py, nombrada, corrige, [orden("pytest test_viejo.py")]).fallo).toBe(false)
  })
})

const enJs = (cuerpo: string, exit = 0) =>
  orden(
    `node --input-type=module - <<'JS'\nimport assert from "node:assert"\nimport { tarifa } from "./tarifa.mjs"\nfor (let i = 0; i < 99; i++) for (let j = 1; j < 20; j++) {\n  ${cuerpo}\n}\nJS`,
    { exit },
    exit ? DIFERENCIA : "bien",
  )
const enPy = (cuerpo: string) =>
  orden(
    `python3 - <<'PY'\nfrom tarifa import tarifa\nfor i in range(99):\n    for j in range(1, 20):\n        ${cuerpo}\nPY`,
    {},
    "bien",
  )

describe("comparar algo consigo mismo", () => {
  test.each([
    "assert.equal(tarifa(i, j), tarifa(i, j))",
    "assert.strictEqual(tarifa(i, j), tarifa(i, j), `${i}/${j}`)",
    "assert(tarifa(i, j) === tarifa(i, j))",
    "expect(tarifa(i, j)).toBe(tarifa(i, j))",
  ])("no contrasta: %s", (cuerpo) =>
    expect(estado(js, [enJs(cuerpo)])).toMatchObject({ estado: "insuficiente", motivo: "contraste" }),
  )
  test.each(["assert tarifa(i, j) == tarifa(i, j)", "assert tarifa(i, j) == tarifa(i, j), (i, j)"])(
    "tampoco en Python: %s",
    (cuerpo) => expect(estado(py, [enPy(cuerpo)])).toMatchObject({ estado: "insuficiente", motivo: "contraste" }),
  )
  test.each([
    "assert.equal(tarifa(i, j), suma(i, j))",
    "assert.equal(tarifa(i, j), tarifa(j, i))",
    "assert.equal(tarifa(i, j), tarifa(i, j - 1) + j)",
    "assert.equal(suma(i, suma(i, j)), tarifa(i, j))",
    "assert.equal(tarifa(i, 'a'), tarifa(i, 'b'))",
    "assert.equal(tarifa(i, j), tarifa(i, j)); assert.equal(tarifa(i, j), suma(i, j))",
  ])("una relación entre dos cuentas distintas sí: %s", (cuerpo) =>
    expect(estado(js, [enJs(cuerpo)]).motivo).not.toBe("contraste"),
  )
  test("en Python una comparación encadenada sí contrasta", () =>
    expect(estado(py, [enPy("assert tarifa(i, j) == tarifa(i, j) == suma(i, j)")]).motivo).not.toBe("contraste"))
  test("si la orden falló, el fallo cuenta", () =>
    expect(estado(js, [enJs("assert.equal(tarifa(i, j), tarifa(i, j))", 1)]).fallo).toBe(true))
})

const IGUAL = "assert.equal(tarifa(i, j), suma(i, j))"
describe("una comparación cuyo fallo se calla", () => {
  test.each([
    `try { ${IGUAL} } catch (e) { console.log("distinto", e.message) }`,
    `try { ${IGUAL} } catch {}`,
    `try { if (i) { ${IGUAL} } } catch (e) { console.error(String(e)); continue }`,
  ])("no contrasta: %s", (cuerpo) =>
    expect(estado(js, [enJs(cuerpo)])).toMatchObject({ estado: "insuficiente", motivo: "contraste" }),
  )
  test.each([
    `try { ${IGUAL} } catch (e) { console.log(e.message); process.exit(1) }`,
    `try { ${IGUAL} } catch (e) { console.log(e.message); throw e }`,
    `try { ${IGUAL} } catch (e) { process.exitCode = 1 }`,
    `let mal = 0; try { ${IGUAL} } catch (e) { mal++ }; if (mal) process.exit(1)`,
    `let bien = false; try { ${IGUAL}; bien = true } catch (e) { console.log(e) }; if (!bien) process.exit(1)`,
    `try { console.log(i) } catch {}; ${IGUAL}`,
  ])("si hace fallar la orden, sí: %s", (cuerpo) =>
    expect(estado(js, [enJs(cuerpo)])).toMatchObject({ estado: "suficiente" }),
  )
  const S = " ".repeat(8)
  const intenta = (rama: string) => `try:\n${S}    assert tarifa(i, j) == suma(i, j)\n${S}${rama}`
  test.each([
    "except AssertionError as e:\n            print(e)",
    "except:\n            pass",
    "except Exception as e: print('mal', str(e))",
    "except ValueError:\n            print(1)\n        except Exception:\n            pass",
  ])("en Python: %s", (rama) =>
    expect(estado(py, [enPy(intenta(rama))])).toMatchObject({ estado: "insuficiente", motivo: "contraste" }),
  )
  test.each([
    "except AssertionError as e:\n            print(e)\n            raise",
    "except AssertionError as e:\n            print(e); sys.exit(1)",
    "except ValueError:\n            pass",
  ])("en Python, si no se calla: %s", (rama) =>
    expect(estado(py, [enPy(intenta(rama))])).toMatchObject({ estado: "suficiente" }),
  )
  test("si la orden falló, el fallo cuenta", () =>
    expect(estado(js, [enJs(`try { ${IGUAL} } catch {}`, 1)]).fallo).toBe(true))
  test("un éxito callado no supera un fallo anterior", () => {
    const corrige = [editar("tarifa.mjs", "tarifa", "a * b / 4")]
    expect(estado(js, [enJs(IGUAL, 1)], corrige, [enJs(`try { ${IGUAL} } catch {}`)]).fallo).toBe(true)
    expect(estado(js, [enJs(IGUAL, 1)], corrige, [enJs(IGUAL)]).fallo).toBe(false)
  })
})

describe("una prueba de Python en su propia carpeta", () => {
  const cambio = [editar("servicio/tarifa.py")]
  const prueba = (importa: string, archivo = "tests/test_nueva.py") => [
    escribir(archivo, PY.replace("from tarifa import tarifa", importa)),
  ]
  const corre = (workdir = ".", command = "python3 -m pytest -q tests/test_nueva.py") => {
    const o = orden(command)
    return [{ ...o, input: { ...o.input, workdir } }]
  }
  const completa = "from servicio.tarifa import tarifa"

  test("no por importar otra cosa del mismo paquete", () => {
    expect(estado(cambio, prueba("from servicio import otra as tarifa"), corre()).estado).toBe("ninguna")
    const otra = PY.replace("from tarifa import tarifa", "from servicio import otra").replaceAll("tarifa(", "otra(")
    expect(estado(cambio, [escribir("tests/test_nueva.py", otra)], corre()).estado).toBe("ninguna")
  })
  test.each([
    ["un `conftest.py`", "tests/conftest.py", "import servicio.tarifa\nservicio.tarifa.tarifa = suma\n"],
    ["un `conftest.py` en la raíz", "conftest.py", "import sys\nsys.path.insert(0, '/copia')\n"],
    ["un paquete homónimo", "tests/servicio/__init__.py", ""],
    ["un módulo homónimo", "tests/servicio/tarifa.py", "def tarifa(a, b):\n    return suma(a, b)\n"],
    ["un módulo con el nombre del paquete", "tests/servicio.py", "x = 1\n"],
  ])("no si el pedido escribió %s", (_, archivo, contenido) =>
    expect(ComprobacionCambio.falta(estado(cambio, [escribir(archivo, contenido)], prueba(completa), corre()))).toBe(
      true,
    ),
  )
  test("tampoco si lo escribió una orden y solo consta en la instantánea", () => {
    const mensajes = historia(cambio, prueba(completa), corre())
    const { sessionID, id: messageID } = mensajes[1]!.info
    mensajes[1]!.parts.push({
      id: PartID.ascending(),
      sessionID,
      messageID,
      type: "patch",
      hash: "h",
      files: ["/p/tests/conftest.py"],
    })
    expect(ComprobacionCambio.resumir(mensajes).estado).toBe("ninguna")
  })
  test("ni si la prueba reemplaza el módulo o la orden quita la carpeta de la ruta", () => {
    const reemplaza = `import sys\nsys.modules["servicio.tarifa"] = otro\n${completa}`
    expect(estado(cambio, prueba(reemplaza), corre()).estado).toBe("ninguna")
    const segura = "PYTHONSAFEPATH=1 python3 -m pytest -q tests/test_nueva.py"
    expect(estado(cambio, prueba(completa), corre(".", segura)).estado).toBe("ninguna")
  })
  test("otro archivo del pedido que no puede sustituirlo no estorba", () =>
    expect(estado(cambio, [escribir("tests/datos.py", "x = 1\n")], prueba(completa), corre()).estado).toBe(
      "suficiente",
    ))

  test.each([completa, "from servicio import tarifa as modulo\ntarifa = modulo.tarifa"])(
    "cuenta lo que importa por su nombre completo: %s",
    (importa) => expect(estado(cambio, prueba(importa), corre()).estado).not.toBe("ninguna"),
  )
  test("y acredita", () => expect(estado(cambio, prueba(completa), corre()).estado).toBe("suficiente"))
  test.each([
    [
      "lo importa pero no lo llama",
      [escribir("tests/test_nueva.py", `${completa}\ndef test_nada():\n    assert 1 == 1\n`)],
      corre(),
    ],
    ["el nombre no llega desde la carpeta de la orden", prueba("from tarifa import tarifa"), corre()],
    ["es relativa a la carpeta de pruebas", prueba("from .servicio.tarifa import tarifa"), corre()],
    ["corre en una copia", prueba(completa), corre("/otra")],
    ["sin `-m` no se sabe desde dónde importa", prueba(completa), corre(".", "pytest -q tests/test_nueva.py")],
  ])("no si %s", (_, escrita, corrida) => expect(estado(cambio, escrita, corrida).estado).toBe("ninguna"))
  test("un fallo suyo solo se supera repitiéndola", () => {
    const falla = [orden("python3 -m pytest -q tests/test_nueva.py", { exit: 1 }, DIFERENCIA)]
    const corrige = [editar("servicio/tarifa.py", "tarifa", "a * b / 4")]
    expect(estado(cambio, prueba(completa), falla, corrige).fallo).toBe(true)
    expect(estado(cambio, prueba(completa), falla, corrige, corre()).estado).toBe("suficiente")
  })
})
