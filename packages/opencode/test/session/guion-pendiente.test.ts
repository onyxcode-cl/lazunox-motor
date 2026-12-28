import { describe, expect, test } from "bun:test"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import path from "node:path"
import { GuionPendiente } from "@/session/guion-pendiente"
import { MessageID, PartID, SessionID } from "@/session/schema"

type Pedido = Parameters<typeof GuionPendiente.detectar>[0]

describe("las guardas de entrada no acreditan el resultado", () => {
  test("sigue el resultado calculado en una variable local después de validar un parámetro", () => {
    const py =
      "def importe(unidades, precio):\n    assert precio > 0\n    neto = unidades * precio\n    if unidades > 3:\n        neto += 1\n    return neto"
    const js = "export const importe = (u, p) => { assert.ok(p > 0); const neto = u * p; return neto }"
    expect(GuionPendiente.calculaResultado("importe.py", py)).toBe(true)
    expect(GuionPendiente.calculaResultado("importe.mjs", js)).toBe(true)
    expect(
      GuionPendiente.calculaResultado("importe.py", py.replace("return neto", "neto = precio\n    return neto")),
    ).toBe(false)
    expect(
      GuionPendiente.calculaResultado(
        "ayuda.py",
        py.replace("return neto", "assert neto == esperado\n    return neto"),
      ),
    ).toBe(false)
    expect(GuionPendiente.calculaResultado("ayuda.mjs", js.replace("p > 0", "dato > 0"))).toBe(false)
  })
  test("solo cuenta el cálculo de la función exportada, no el de la flecha que entrega o pasa", () => {
    const reconoce = (expresion: string, despues = "") =>
      GuionPendiente.calculaResultado(
        "promedio.mjs",
        `export const ponderar = (datos, n) => { assert.ok(n > 0); let r = ${expresion}; ${despues} return r }`,
      )
    expect(reconoce("datos.reduce((s, x) => s + x, 0) / n")).toBe(true)
    expect(reconoce("n * contar(datos, x => x > 0)")).toBe(true)
    expect(reconoce("x => x / n")).toBe(false)
    expect(reconoce("datos.map(x => x / n)")).toBe(false)
    expect(reconoce("datos.slice(0, n * 2).filter(x => x > 0)")).toBe(false)
    expect(reconoce("datos.map(x => x), otro = n * 2")).toBe(false)
    expect(reconoce("datos.reduce((s, x) => s + x / n, 0)")).toBe(false)
    expect(reconoce("contar(datos, x => x / n) / n", "r = n;")).toBe(false)
    expect(reconoce("contar(datos, x => x > 0) / n", "assert.equal(r, 1);")).toBe(false)
    expect(reconoce("contar(datos, x => assert.ok(x)) / n")).toBe(false)
    expect(reconoce("datos.map(x => y => y / x) / n")).toBe(false)
    expect(reconoce("contar(datos, x => x > 0) / n || otro")).toBe(false)
  })
  test("funciones y consolas que devuelven su propio cálculo", () => {
    expect(GuionPendiente.calculaResultado("operar.py", "def total(x):\n    assert x > 0\n    return x * 3")).toBe(true)
    expect(GuionPendiente.calculaResultado("cli.py", "if n < 0: sys.exit(1)\nprint(n // 4)")).toBe(true)
    expect(GuionPendiente.calculaResultado("m.js", "export function total(a){assert(a > 0); return a * 2}")).toBe(true)
  })
  test("no toma por producto un auxiliar sin resultado o una prueba que recorre casos", () => {
    expect(GuionPendiente.calculaResultado("ayuda.mjs", "export const igual = (a, b) => { assert.equal(a, b) }")).toBe(
      false,
    )
    expect(
      GuionPendiente.calculaResultado("r.py", "for n in range(100):\n    assert total(n) == n * 2\nprint(n * 3)"),
    ).toBe(false)
    expect(GuionPendiente.calculaResultado("n.py", "# def f():\n#    assert x > 2\n#    return x * 3")).toBe(false)
  })
})
const cwd = path.resolve("demo")
const ruta = (nombre: string) => path.resolve(cwd, nombre)
const cuota = "from reparto import cuota\n"
const saldo = cuota + "def saldo(t, n):\n    assert n > 0\n    return cuota(t, n) * n - t\n"
const rejilla = (max: number) =>
  cuota +
  "for t in range(" +
  max +
  "):\n    for n in range(1, 24):\n        assert cuota(t, n) == (t + n - 1) // n, (t, n)\n"
const archivo = (nombre: string, completo: string, fin = 5, nuevo = true) => ({
  archivo: ruta(nombre),
  parche: completo.replace(/^/gm, "+"),
  creado: nuevo ? completo : undefined,
  completo,
  fin,
})
const producto = archivo("saldo.py", saldo)
const prueba = archivo("mira.py", rejilla(90))
const falta = [{ archivo: producto.archivo, nivel: "calculo" as const }]
const sessionID = SessionID.make("ses_guion")
function ejecuta(command: string, start = 20, running = false) {
  const id = PartID.ascending()
  return {
    id,
    sessionID,
    type: "tool",
    tool: "bash",
    messageID: MessageID.ascending(),
    callID: id,
    state: {
      status: "completed",
      input: { command },
      title: "",
      output: "",
      metadata: { running, exit: running ? null : 0 },
      time: { start, end: start + 2 },
    },
  } satisfies SessionV1.ToolPart
}
const corre = ejecuta("python3 mira.py")
const pasos = (...parts: SessionV1.Part[]) => [{ info: { path: { cwd } }, parts }]
const entrada: Pedido = {
  pasos: pasos(corre),
  ediciones: [producto, prueba],
  revertidos: new Set(),
  comprobados: [],
  deComprobar: (e) => e.archivo === producto.archivo,
  soloLee: (s) => s.startsWith("cat "),
  nombra: (texto, nombre) => texto.includes(nombre),
  normal: (s) => s,
}

describe("la última lógica del archivo tiene que poder haber corrido", () => {
  test("antes o después de verificar otro módulo", () => {
    expect(GuionPendiente.detectar(entrada)).toEqual(falta)
    const existente = archivo("saldo.py", saldo, 25, false)
    expect(GuionPendiente.detectar({ ...entrada, ediciones: [prueba, existente] })).toEqual(falta)
    expect(GuionPendiente.detectar({ ...entrada, pasos: pasos(ejecuta("cat saldo.py")) })).toEqual(falta)
    expect(GuionPendiente.detectar({ ...entrada, revertidos: new Set([producto.archivo]) })).toEqual([])
  })

  test("editar la lógica exige repetir la ejecución, el formato no", () => {
    const una = pasos(ejecuta("python3 saldo.py"), ejecuta("python3 mira.py", 40))
    const repetir = (codigo: string) =>
      GuionPendiente.detectar({
        ...entrada,
        pasos: una,
        ediciones: [producto, prueba, archivo("saldo.py", codigo, 30, false)],
      })
    expect(repetir(saldo.replace("- t", "- t / 2"))).toEqual(falta)
    expect(repetir("# ayuda\n" + saldo.replace("- t", "-  t"))).toEqual([])
  })

  test("un archivo creado por parche y un guion reconstruido con edit se reconocen", () => {
    const alta = { ...producto, completo: undefined }
    const cambio = {
      archivo: prueba.archivo,
      completo: rejilla(120),
      fin: 10,
      parche: "-for t in range(90):\n+for t in range(120):",
    }
    const ediciones = [alta, prueba, cambio]
    expect(GuionPendiente.detectar({ ...entrada, ediciones })).toEqual(falta)
    expect(GuionPendiente.detectar({ ...entrada, ediciones, pasos: pasos(ejecuta("python3 saldo.py")) })).toEqual([])
  })

  test("la versión del programa debe ser conocida cuando se lanzó", () => {
    const parcial = { archivo: prueba.archivo, fin: 12, parche: "+print(1)" }
    const futuro = archivo("mira.py", rejilla(120), 50)
    for (const ediciones of [
      [producto, futuro],
      [producto, prueba, parcial],
      [producto, prueba, parcial, futuro],
    ]) {
      expect(GuionPendiente.detectar({ ...entrada, ediciones })).toEqual([])
    }
  })

  test.each([
    "python3 saldo.py",
    "python3 desconocido.py",
    "python3 -m unittest",
    "node --test",
    "python3 $GUION",
    "cat $(python3 saldo.py)",
  ])("no se deduce que faltó si la orden pudo cargar el archivo (%s)", (orden) =>
    expect(GuionPendiente.detectar({ ...entrada, pasos: pasos(ejecuta(orden)) })).toEqual([]),
  )
  test("se respeta la carga por importación o descubrimiento, y los procesos en marcha", () => {
    for (const codigo of ["import saldo", "import glob, runpy"]) {
      const ediciones = [producto, archivo("mira.py", codigo + "\n" + rejilla(90))]
      expect(GuionPendiente.detectar({ ...entrada, ediciones })).toEqual([])
    }
    expect(GuionPendiente.detectar({ ...entrada, pasos: pasos(ejecuta("node --watch mira.js", 1, true)) })).toEqual([])
  })
})

describe("un borrador sustituido por otro guion", () => {
  const ediciones = [archivo("saldo.py", rejilla(5)), prueba]
  const visto = { codigo: prueba.completo, python: true, base: cwd, inicio: 20 }
  test("se conservan todos los casos y la comparación", () => {
    expect(GuionPendiente.detectar({ ...entrada, ediciones, comprobados: [visto] })).toEqual([])
  })
  test("no vale una comprobación anterior, parcial, en otra carpeta o con margen", () => {
    for (const p of [
      { ...visto, inicio: 2 },
      { ...visto, codigo: rejilla(3) },
      { ...visto, base: ruta("otro") },
      { ...visto, codigo: rejilla(90).replace("from reparto", "from otro.reparto") },
      {
        ...visto,
        codigo: rejilla(90).replace("cuota(t, n) == (t + n - 1) // n", "abs(cuota(t, n) - (t + n - 1) // n) <= 1"),
      },
    ])
      expect(GuionPendiente.detectar({ ...entrada, ediciones, comprobados: [p] })).toEqual(falta)
  })
})

describe("lanzador de comprobaciones sin salida", () => {
  const codigo = "import glob, runpy\nfor fichero in sorted(glob.glob('borde_*.py')):\n    runpy.run_path(fichero)\n"
  const inicio = archivo("suite.py", codigo)
  const caso = archivo("borde_uno.py", rejilla(3))
  const corrida = { orden: "python3 suite.py", inicio: 20, exit: 0, salida: "", truncada: false }
  const datos = {
    archivo: inicio.archivo,
    cwd,
    acredita: true,
    corrida,
    objetivos: [{ ruta: ruta("reparto.py"), nombres: ["cuota"] }],
    ediciones: [inicio, caso],
  }
  test("el guion se limita a lanzar pruebas conocidas del producto", () => {
    expect(GuionPendiente.lanzador(datos)).toBe(true)
    const simple = codigo.replace("sorted(", "").replace(")):", "):")
    expect(GuionPendiente.lanzador({ ...datos, ediciones: [archivo("suite.py", simple), caso] })).toBe(true)
  })
  test("no basta que la orden termine bien", () => {
    expect(GuionPendiente.lanzador({ ...datos, acredita: false })).toBe(false)
    for (const c of [
      { ...corrida, exit: 1 },
      { ...corrida, truncada: true },
      { ...corrida, inicio: 2 },
      { ...corrida, orden: "python3 -O suite.py" },
      { ...corrida, orden: "python3 suite.py || true" },
      { ...corrida, orden: "python3 otra.py" },
    ])
      expect(GuionPendiente.lanzador({ ...datos, corrida: c })).toBe(false)
  })
  test("una coincidencia vacía, incompleta o ajena no demuestra la ejecución", () => {
    for (const ediciones of [
      [inicio],
      [inicio, prueba],
      [inicio, { ...caso, creado: undefined }],
      [{ ...inicio, creado: undefined }, caso],
      [inicio, { ...caso, fin: 21 }],
      [inicio, { ...caso, archivo: ruta("otra/borde_uno.py") }],
      [inicio, caso, archivo("glob.py", "def glob(): pass")],
      [inicio, caso, archivo("borde_dos.py", "assert True")],
      [archivo("suite.py", codigo + "cuenta = 4 * 5\n"), caso],
      [archivo("suite.py", codigo.replace("runpy.run_path(fichero)", "pass")), caso],
    ])
      expect(GuionPendiente.lanzador({ ...datos, ediciones })).toBe(false)
  })
  test("se exige un contraste alcanzable de la función importada", () => {
    for (const prueba of [
      rejilla(0),
      rejilla(3).replace("reparto", "otra"),
      rejilla(3).replace("assert", "if False: assert"),
      rejilla(3).replace("for t", "raise SystemExit(0)\nfor t"),
      rejilla(3).replace("(t + n - 1) // n", "cuota(t, n)"),
      rejilla(3).replace("(t + n - 1) // n", "0 or True"),
    ])
      expect(GuionPendiente.lanzador({ ...datos, ediciones: [inicio, archivo("borde_uno.py", prueba)] })).toBe(false)
  })
})
