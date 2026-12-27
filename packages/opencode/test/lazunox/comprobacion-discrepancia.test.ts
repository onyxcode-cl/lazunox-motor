// La comprobación que falló pasó después porque cambió el valor esperado, no el código. El motor no sabe cuál de las dos cuentas era la buena:
// no manda repetirlas, pide resolver la diferencia con algo ajeno a ambas y conserva el aviso a la persona.
import { describe, expect, test } from "bun:test"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect } from "effect"
import path from "node:path"
import { ComprobacionCambio } from "@/session/comprobacion-cambio"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { VerificadorEditado } from "@/session/verificador-editado"
import { editDiff } from "@/tool/edit"
import { it, sesionConPeticion, todasLasPartes, useServerConfig } from "./bucle-util"

const sessionID = SessionID.make("ses_discrepancia")
const model = { providerID: ProviderV2.ID.make("local"), modelID: ModelV2.ID.make("prueba") }

type Hecho = { tool: string; input: Record<string, unknown>; metadata: Record<string, unknown>; output: string }
/** Hechos ya guardados, con la indicación que el motor habría puesto en cada paso. */
function seguir(...respuestas: Hecho[][]) {
  let reloj = 10
  const id = MessageID.ascending()
  const mensajes: SessionV1.WithParts[] = [
    {
      info: { role: "user", sessionID, id, model, agent: "build", time: { created: 1 } },
      parts: [{ type: "text", id: PartID.ascending(), sessionID, messageID: id, text: "Corrige el cálculo" }],
    },
  ]
  const notas = respuestas.map((hechos) => {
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
          metadata: { ...h.metadata },
          title: "",
          output: h.output,
          time: { start: (reloj += 10), end: (reloj += 5) },
        },
      })),
    })
    const nota = ComprobacionCambio.nota(ComprobacionCambio.resumir(mensajes), ComprobacionCambio.notas(mensajes))
    const destino = ComprobacionCambio.anotable(mensajes)
    if (nota && destino) Object.assign(destino.state.metadata, { [ComprobacionCambio.NOTA]: nota })
    return nota
  })
  return { r: ComprobacionCambio.resumir(mensajes), nota: notas.at(-1), mensajes }
}

const editar = (cuenta: string, archivo = "empaque.mjs", nombre = "cajas"): Hecho => ({
  tool: "edit",
  input: { filePath: `/p/${archivo}` },
  metadata: {
    diff: archivo.endsWith(".py")
      ? `@@ -1,2 +1,2 @@\n def ${nombre}(t, c):\n-    return t\n+    return ${cuenta}\n`
      : `@@ -1,3 +1,3 @@\n export function ${nombre}(t, c) {\n-  return t\n+  return ${cuenta}\n }\n`,
  },
  output: "",
})
const orden = (command: string, exit = 0): Hecho => ({
  tool: "bash",
  input: { command },
  metadata: { exit },
  output: exit ? "AssertionError [ERR_ASSERTION]: distinto" : "bien",
})
const enJs = (cuerpo: string) =>
  `node --input-type=module <<'FIN'\nimport assert from 'node:assert/strict'\nimport { cajas } from './empaque.mjs'\n${cuerpo}\nFIN`
const enPy = (cuerpo: string) => `python3 - <<'PY'\nfrom empaque import cajas\n${cuerpo}\nPY`
const js = (cuerpo: string, exit = 0) => orden(enJs(cuerpo), exit)
const py = (cuerpo: string, exit = 0) => orden(enPy(cuerpo), exit)

const TECHO = "Math.floor((x + y - 1) / y)"
const REDONDEO = "Math.floor((2 * x + y) / (2 * y))"
const barre = (esperado: string, tope = 60) =>
  `for (let x = 0; x <= ${tope}; x++) for (let y = 1; y <= 20; y++) {\n  const debe = ${esperado}\n  assert.equal(cajas(x, y), debe, x + '/' + y)\n}`
const barrePy = (esperado: string) =>
  `for a in range(61):\n    for b in range(1, 21):\n        debe = ${esperado}\n        assert cajas(a, b) == debe, (a, b)`
/** La igualdad no cambia; `extra` es la condición que sí. */
const conCondicion = (extra: string, igual = TECHO) =>
  `for (let x = 0; x <= 60; x++) for (let y = 1; y <= 20; y++) {\n  const dado = cajas(x, y)\n  assert.equal(dado, ${igual})\n  assert.ok(${extra}, 'caso ' + x)\n}`

const REDONDEA = editar("Math.round(t / c)")
const SUBE = editar("Math.ceil(t / c)")

describe("solo cambió lo que se esperaba", () => {
  test.each<[string, Hecho[][]]>([
    ["código mal y cuenta amoldada", [[REDONDEA], [js(barre(TECHO), 1)], [js(barre(REDONDEO))]]],
    ["código bien y verificador corregido", [[SUBE], [js(barre(REDONDEO), 1)], [js(barre(TECHO))]]],
    ["con más casos", [[SUBE], [js(barre(REDONDEO), 1)], [js(barre(TECHO, 90))]]],
    [
      "en Python",
      [
        [editar("-(-t // c)", "empaque.py")],
        [py(barrePy("(2 * a + b) // (2 * b)"), 1)],
        [py(barrePy("(a + b - 1) // b"))],
      ],
    ],
    [
      "la cuenta dentro de la comparación",
      [
        [SUBE],
        [
          js(
            "for (let x = 0; x < 60; x++) for (let y = 1; y < 20; y++) assert.equal(cajas(x, y), Math.floor(x / y))",
            1,
          ),
        ],
        [js(`for (let x = 0; x < 60; x++) for (let y = 1; y < 20; y++) assert.equal(cajas(x, y), ${TECHO})`)],
      ],
    ],
    [
      "dos unidades cruzadas en una condición, con la igualdad intacta",
      [[SUBE], [js(conCondicion("dado * x >= y * 1"), 1)], [js(conCondicion("dado * y >= x * 1"))]],
    ],
  ])("%s: no manda repetir y sigue sin acreditar", (_, pasos) => {
    const { r, nota } = seguir(...pasos)
    expect(r).toMatchObject({ estado: "fallida", otra: "esperado", fallo: true })
    expect(ComprobacionCambio.siguiente(r, new Set())).toBe("contraejemplo")
    expect(ComprobacionCambio.siguiente(r, new Set(["contraejemplo"]))).toBeUndefined()
    expect(nota?.tipo).toBe("precisar")
    for (const texto of [nota!.texto, ComprobacionCambio.texto("contraejemplo", r)]) {
      expect(texto).toContain("No repitas ninguna de las dos")
      expect(texto).toContain("ajeno al código y a esas comprobaciones")
      expect(texto).not.toContain("con sus mismos casos y valores esperados")
    }
    expect(ComprobacionCambio.limite(r)).toContain("No se pudo confirmar cuál de los dos valores es el correcto.")
  })
})

describe("si la comprobación nueva exige menos, se pide lo de siempre", () => {
  const tabla = "for (let x = 0; x < 9; x++) for (let y = 1; y < 4; y++) assert.equal(cajas(x, y), "
  test.each<[string, string, string]>([
    ["menos casos", barre(TECHO), barre(REDONDEO, 30)],
    [
      "con margen",
      barre(TECHO),
      barre(REDONDEO).replace("equal(cajas(x, y), debe", "ok(Math.abs(cajas(x, y) - debe) <= 1"),
    ],
    ["aparta un caso", barre(TECHO), barre(`x % y ? ${REDONDEO} : x / y`)],
    ["pone un tope", barre(TECHO), barre("Math.floor(x / y) + Math.min(1, Math.floor(2 * (x % y) / y))")],
    [
      "valores copiados en una tabla",
      `${tabla}Math.floor((x + y - 1) / y))`,
      `const visto = [0, 0, 0, 1]\n${tabla}visto[x])`,
    ],
    ["un número suelto", "assert.equal(cajas(3, 2), 2)", "assert.equal(cajas(3, 2), 1)"],
    ["lo que da el propio código", barre(TECHO), barre("cajas(x, y)")],
    [
      "la función de apoyo lo consulta",
      `const q = (x, y) => ${TECHO}\n${barre("q(x, y)")}`,
      `const q = (x, y) => cajas(x, y)\n${barre("q(x, y)")}`,
    ],
    ["otra igualdad menos estricta", barre(TECHO), barre(REDONDEO).replace("assert.equal", "assert.notEqual")],
    [
      "imprime",
      barre(TECHO),
      barre(REDONDEO).replace("assert.equal(cajas(x, y), debe, x + '/' + y)", "console.log(cajas(x, y), debe)"),
    ],
    ["condición con margen", conCondicion("dado * y >= x", REDONDEO), conCondicion("dado * y >= x - y", REDONDEO)],
    ["condición vacía", conCondicion("dado * y >= x", REDONDEO), conCondicion("dado >= 0", REDONDEO)],
    ["condición que mueve una resta", conCondicion("dado - 1 >= x", REDONDEO), conCondicion("dado >= x - 1", REDONDEO)],
    [
      "condición con otro signo",
      conCondicion("dado * y > x * 1", REDONDEO),
      conCondicion("dado * y >= x * 1", REDONDEO),
    ],
    [
      "la condición y la cuenta a la vez",
      conCondicion("dado * x >= y * 1"),
      conCondicion("dado * y >= x * 1", REDONDEO),
    ],
  ])("%s", (_, falla, pasa) => {
    const { r } = seguir([REDONDEA], [js(falla, 1)], [js(pasa)])
    expect(ComprobacionCambio.siguiente(r, new Set())).toBe("contraejemplo")
    expect(r.otra).not.toBe("esperado")
    expect(ComprobacionCambio.texto("contraejemplo", r)).toContain("con sus mismos casos y valores esperados")
  })
})

describe("lo demás que falta no se pierde", () => {
  test("otro archivo cambiado sin comprobar", () => {
    const { r } = seguir([SUBE, editar("t * c + 1", "tasa.mjs", "tasa")], [js(barre(REDONDEO), 1)], [js(barre(TECHO))])
    expect(r.otra).toBe("distinta")
  })
  test("las pruebas del proyecto iban en la orden que falló", () => {
    const { r, nota } = seguir([SUBE], [orden(`node --test && ${enJs(barre(REDONDEO))}`, 1)], [js(barre(TECHO))])
    expect(r).toMatchObject({ otra: "esperado", suite: true })
    for (const texto of [nota!.texto, ComprobacionCambio.texto("contraejemplo", r)])
      expect(texto).toContain("Ejecuta aparte las pruebas del proyecto")
    expect(ComprobacionCambio.limite(r)).toContain("Tampoco consta que pasen las pruebas del proyecto.")
  })
  test("las pruebas del proyecto fallaron por su cuenta", () => {
    const { r } = seguir([SUBE], [orden("node --test", 1)], [js(barre(REDONDEO), 1)], [js(barre(TECHO))])
    expect(r.otra).toBe("distinta")
  })
  test("la primera cuenta era la buena: se recupera, se corrige el código y pasa", () => {
    const { r } = seguir([REDONDEA], [js(barre(TECHO), 1)], [js(barre(REDONDEO))], [SUBE], [js(barre(TECHO))])
    expect(r.estado).toBe("suficiente")
  })
})

describe("se editó el código entre el fallo y la que pasa", () => {
  const TOCA = editar("Math.round((t * 1) / c)")

  const conAyuda = (cuerpo: string) => `const q = (x, y) => ${cuerpo}\n${barre("q(x, y)")}`
  test.each<[string, string, string]>([
    ["la misma", barre(TECHO), barre(TECHO)],
    ["ampliada", barre(TECHO), barre(TECHO, 90)],
    ["con otros nombres", barre(TECHO), barre(TECHO).replace(/\bx\b/g, "t").replace(/\by\b/g, "c")],
    [
      "sin la variable intermedia",
      barre(TECHO),
      barre(TECHO)
        .replace("cajas(x, y), debe", `cajas(x, y), ${TECHO}`)
        .replace(/  const debe.*\n/, ""),
    ],
    [
      "como prueba con nombre",
      barre(TECHO),
      `import { test } from 'node:test'\ntest('rejilla', () => {\n${barre(TECHO)}\n})`,
    ],
    ["con la misma función de apoyo", conAyuda(TECHO), conAyuda(TECHO).replace("<= 60", "< 61")],
    [
      "con assert a secas",
      conCondicion("dado * y >= x"),
      conCondicion("dado * y >= x").replace("assert.ok(", "assert("),
    ],
  ])("exige lo mismo y cierra sin aviso: %s", (_, falla, pasa) => {
    expect(seguir([REDONDEA], [js(falla, 1)], [SUBE], [js(pasa)]).r).toMatchObject({
      estado: "suficiente",
      fallo: false,
    })
  })
  test.each<[string, string, string]>([
    ["otra cuenta", barre(TECHO), barre(REDONDEO)],
    ["otra función de apoyo", conAyuda(TECHO), conAyuda(REDONDEO)],
    ["una condición con margen", conCondicion("dado * y >= x", REDONDEO), conCondicion("dado * y >= x - y", REDONDEO)],
    [
      "una constante definida después",
      `const q = (x, y) => Math.floor((x + K) / y)\nconst K = 1\n${barre("q(x, y)")}`,
      `const q = (x, y) => Math.floor((x + K) / y)\nconst K = 2\n${barre("q(x, y)")}`,
    ],
    // Legítimos, pero nada en los hechos los distingue de amoldar la cuenta.
    ["la misma cuenta escrita de otra forma", barre(TECHO), barre("Math.ceil(x / y)")],
    ["de valores sueltos a una rejilla", "assert.equal(cajas(3, 2), 2)", barre(TECHO)],
  ])("no consta que exija lo mismo, así que avisa sin pedir nada: %s", (_, falla, pasa) => {
    const { r, nota } = seguir([REDONDEA], [js(falla, 1)], [TOCA], [js(pasa)])
    expect(r).toMatchObject({ estado: "por_confirmar", otra: "cambiado", fallo: false })
    expect(nota).toBeUndefined()
    expect(ComprobacionCambio.siguiente(r, new Set())).toBeUndefined()
    expect(ComprobacionCambio.limite(r)).toBe(
      "Aviso de Lazunox: una comprobación de `empaque.mjs` falló. Después pasó otra, pero no se pudo confirmar que exija lo mismo. Puede que se corrigiera el código o que solo cambiara lo que se esperaba.",
    )
  })
  test("volver después a la exigencia que falló quita la duda", () => {
    const pasos = [[REDONDEA], [js(barre(TECHO), 1)], [TOCA], [js(barre(REDONDEO))], [SUBE], [js(barre(TECHO))]]
    expect(seguir(...pasos).r.estado).toBe("suficiente")
  })
})

describe("la comprobación vive en un archivo y la orden no cambia", () => {
  const escribe = (cuerpo: string, archivo = "ver.mjs"): Hecho => ({
    tool: "write",
    input: {
      filePath: `/p/${archivo}`,
      content: `import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { cajas } from './empaque.mjs'\n${cuerpo}\n`,
    },
    metadata: {},
    output: "",
  })
  const prueba = (cuerpo: string) => escribe(`test('rejilla', () => {\n${cuerpo}\n})`, "ver.test.mjs")
  const ver = (exit = 0) => orden("node ver.mjs", exit)
  const verPrueba = (exit = 0) => orden("node --test ver.test.mjs", exit)
  const TOCA = editar("Math.round((t * 1) / c)")

  test("leer el parche de un mensaje no borra el fallo de un guion creado aquí", () => {
    const antes = escribe(barre(TECHO))
    antes.metadata.exists = false
    const despues = escribe(barre(TECHO).replace("x + '/' + y", "String(x)"))
    despues.metadata.exists = true
    const otra = escribe(barre(TECHO).replace("y <= 20", "y <= 2"), "otro.mjs")
    const { mensajes } = seguir([REDONDEA], [antes], [ver(1)], [despues], [otra], [orden("node otro.mjs")])
    const ruta = path.resolve("/p/ver.mjs")
    const patch = editDiff(ruta, String(antes.input.content), String(despues.input.content)).patch
    const parches = new Map([[ComprobacionCambio.clave(mensajes[4]!.info.id, ruta), patch]])
    const leido = ComprobacionCambio.resumir(mensajes, parches)
    expect(leido.fallo).toBe(true)
    expect(leido.archivos).toEqual(["empaque.mjs"])
    expect(ComprobacionCambio.limite(leido)).toContain("falló")
    expect(ComprobacionCambio.siguiente(leido, new Set())).toBeDefined()
  })

  describe("guion nuevo reescrito antes de ejecutarlo", () => {
    const original = "from empaque import cajas\n" + barrePy("(a + b - 1) // b") + "\n"
    const archivo = (content: string, exists = true): Hecho => ({
      tool: "write",
      input: { filePath: "/p/revisa.py", content },
      metadata: { exists },
      output: "",
    })
    const prepara = [editar("int(t / c + 0.5)", "empaque.py"), archivo(original, false)]
    const corre = orden("python3 revisa.py")
    test("volver al original y cambiar la referencia tras un fallo conserva solo el aviso", () => {
      const revertidos = new Set([path.resolve("/p/empaque.py")])
      const compara = (antes: Hecho, despues: string) => {
        const { r, mensajes } = seguir(prepara, [antes], [editar("t // c", "empaque.py")], [archivo(despues)], [corre])
        const neto = ComprobacionCambio.resumir(mensajes, undefined, revertidos)
        return ComprobacionCambio.trasRevertir(r, neto, revertidos)
      }
      const fallo = orden("python3 revisa.py", 1)
      const modificado = original.replace("(a + b - 1) // b", "a // b")
      const aviso = compara(fallo, modificado)
      expect(aviso).toMatchObject({ otra: "cambiado", archivos: ["empaque.py"] })
      expect(ComprobacionCambio.siguiente(aviso!, new Set())).toBeUndefined()
      expect(compara(corre, modificado)).toBeUndefined()
      expect(compara(fallo, original.replace("range(61)", "range(80)"))).toBeUndefined()
      expect(compara({ ...fallo, output: "NameError: variable desconocida" }, modificado)).toBeUndefined()
    })
    const circular = archivo(original.replace("(a + b - 1) // b", "cajas(a, b)"))
    const margen = archivo(
      "import math\n" + original.replace("cajas(a, b) == debe", "math.isclose(cajas(a, b), debe, abs_tol=1)"),
    )
    test.each([circular, margen])("el aviso no inventa un fallo ni dos éxitos (%#)", (cambio) => {
      const { r, nota } = seguir(prepara, [cambio], [corre])
      expect(r).toMatchObject({ estado: "por_confirmar", fallo: false, criteriosCambiados: ["empaque.py"] })
      expect(ComprobacionCambio.limite(r)).toContain("antes de ejecutarla")
      expect(ComprobacionCambio.limite(r)).not.toMatch(/falló|Ambas/)
      expect(ComprobacionCambio.siguiente(r, new Set())).toBeUndefined()
      expect(nota).toBeUndefined()
    })
    test("recuperar el contraste original y pasarlo despeja la duda", () => {
      const { r } = seguir(
        prepara,
        [margen],
        [corre],
        [editar("-(-t // c)", "empaque.py")],
        [archivo(original)],
        [corre],
      )
      expect(r.estado).toBe("suficiente")
    })
    test("no basta un guion previo desconocido o una reescritura que mantenga la comparación", () => {
      expect(seguir([prepara[0]!, archivo(original)], [margen], [corre]).r.pruebasDebilitadas).toBeUndefined()
      expect(seguir(prepara, [archivo(original.replace("(a, b)\n", "'caso'\n"))], [corre]).r.estado).toBe("suficiente")
    })
    test("una duda no tapa otra ruta pendiente ni un fallo recuperado", () => {
      const directo = seguir(prepara, [circular], [corre]).r
      const sinProbar = seguir([editar("t * 3 + 1", "envio.mjs", "coste")]).r
      const fallo = seguir(prepara, [orden("python3 revisa.py", 1)]).r
      expect(ComprobacionCambio.alLeer(directo, sinProbar)).toBe(sinProbar)
      expect(ComprobacionCambio.alLeer(directo, fallo)).toBe(fallo)
    })
  })

  describe("dos éxitos con el mismo verificador", () => {
    const inicial = [[SUBE], [escribe(barre(TECHO))], [ver()]]
    const cambia = [[REDONDEA, escribe(barre(REDONDEO))], [ver()]]

    test("si también cambia la cuenta esperada, avisa sin inventar un fallo ni pedir otro turno", () => {
      const { r, nota } = seguir(...inicial, ...cambia, [ver()])
      expect(r).toMatchObject({ estado: "por_confirmar", fallo: false })
      expect(ComprobacionCambio.soloDuda(r)).toBe(true)
      expect(ComprobacionCambio.siguiente(r, new Set())).toBeUndefined()
      expect(nota).toBeUndefined()
      expect(ComprobacionCambio.limite(r)).toContain("Ambas comprobaciones pasaron")
      expect(ComprobacionCambio.limite(r)).not.toContain("falló")
    })

    test("también detecta un cambio de referencia en Python", () => {
      const archivo = (expr: string): Hecho => ({
        tool: "write",
        input: { filePath: "/p/revisa.py", content: "from empaque import cajas\n" + barrePy(expr) },
        metadata: {},
        output: "",
      })
      const corre = () => orden("python3 revisa.py")
      const { r } = seguir(
        [editar("-(-t // c)", "empaque.py")],
        [archivo("(a + b - 1) // b")],
        [corre()],
        [editar("int(t / c + 0.5)", "empaque.py"), archivo("(2 * a + b) // (2 * b)")],
        [corre()],
      )
      expect(r).toMatchObject({ estado: "por_confirmar", fallo: false })
      expect(ComprobacionCambio.siguiente(r, new Set())).toBeUndefined()
    })

    test("recuperar el criterio y comprobarlo sobre la última versión quita la duda", () => {
      expect(seguir(...inicial, ...cambia, [SUBE], [escribe(barre(TECHO))], [ver()]).r.estado).toBe("suficiente")
    })

    test("conservar el criterio y añadir casos al cambiar el cálculo basta", () => {
      const { r } = seguir(...inicial, [editar("Math.ceil((t * 1) / c)"), escribe(barre(TECHO, 100))], [ver()])
      expect(r.estado).toBe("suficiente")
    })

    test("un cambio de referencia sin retocar el producto no genera esta duda", () => {
      expect(seguir(...inicial, [escribe(barre("Math.ceil(x / y)"))], [ver()]).r.estado).toBe("suficiente")
    })

    test("dos archivos distintos no son dos versiones de la misma prueba", () => {
      const { r } = seguir(...inicial, [REDONDEA, escribe(barre(REDONDEO), "otro.mjs")], [orden("node otro.mjs")])
      expect(r.estado).toBe("suficiente")
    })

    test("cambiar otro módulo no basta para atribuirle un cambio de criterio", () => {
      const otro = editar("Math.ceil(t / c)", "otro.mjs", "lotes")
      const comprueba = enJs(barre(TECHO))
      const verifica = orden(comprueba.replaceAll("cajas", "lotes").replace("empaque.mjs", "otro.mjs"))
      const { r } = seguir(...inicial, [otro, escribe(barre("Math.ceil(x / y)"))], [ver()], [verifica])
      expect(r.estado).toBe("suficiente")
      const ambos = seguir(...inicial, ...cambia, [otro], [verifica]).r
      expect(ambos.criteriosCambiados).toEqual(["empaque.mjs"])
      expect(ComprobacionCambio.limite(ambos)).not.toContain("otro.mjs")
    })

    test("el aviso nunca oculta un fallo posterior", () => {
      const { r } = seguir(...inicial, ...cambia, [escribe(barre(TECHO))], [ver(1)])
      expect(r).toMatchObject({ estado: "fallida", fallo: true })
      expect(ComprobacionCambio.siguiente(r, new Set())).toBe("contraejemplo")
    })

    test("al leer parches prevalece un fallo documentado sobre la duda entre dos éxitos", () => {
      const dos = seguir(...inicial, ...cambia).r
      const fallo = seguir([REDONDEA], [escribe(barre(TECHO))], [ver(1)]).r
      const duda = seguir([REDONDEA], [escribe(barre(TECHO))], [ver(1)], [TOCA], [escribe(barre(REDONDEO))], [ver()]).r
      expect(ComprobacionCambio.alLeer(dos, fallo)).toBe(fallo)
      expect(ComprobacionCambio.alLeer(fallo, dos)).toBe(fallo)
      expect(ComprobacionCambio.alLeer(duda, dos)).toBe(duda)
      expect(ComprobacionCambio.alLeer(dos, duda)).toBe(duda)
    })

    test.each(["edit", "apply_patch"])("revertir el producto no convierte la prueba en producto con %s", (tool) => {
      const filePath = "/p/revisa.py"
      const antes = "from empaque import cajas\n" + barrePy("(a + b - 1) // b") + "\n"
      const ahora = "from empaque import cajas\n" + barrePy("(2 * a + b) // (2 * b)") + "\n"
      const patch = editDiff(filePath, antes, ahora).patch
      const versiones = VerificadorEditado.versiones(antes, ahora)
      const { r, mensajes } = seguir(
        [editar("-(-t // c)", "empaque.py")],
        [{ tool: "write", input: { filePath, content: antes }, metadata: { exists: false }, output: "" }],
        [orden("python3 revisa.py")],
        [
          editar("int(t / c + 0.5)", "empaque.py"),
          {
            tool,
            input: { filePath },
            metadata:
              tool === "edit"
                ? { diff: patch, versiones }
                : { files: [{ filePath, type: "update", patch, versiones }] },
            output: "",
          },
        ],
        [orden("python3 revisa.py")],
      )
      expect(r).toMatchObject({ estado: "por_confirmar", fallo: false, archivos: ["empaque.py"] })
      const sin = ComprobacionCambio.resumir(mensajes, undefined, new Set([path.resolve("/p/empaque.py")]))
      expect(sin.estado).toBe("no_aplica")
    })
  })

  const diagnostico = (instruccion: string, esperado = TECHO, tope = 60) =>
    `for (let x = 0; x <= ${tope}; x++) for (let y = 1; y <= 20; y++) {
  const obtenido = cajas(x, y)
  const referencia = ${esperado}
  ${instruccion}
  assert.equal(obtenido, referencia)
}`
  const muestra = "if (obtenido !== referencia) console.log(x, y, obtenido, referencia)"
  const trasDosFallos = (codigo: string) =>
    seguir(
      [editar("Math.floor(t / c)")],
      [escribe(barre(TECHO))],
      [ver(1)],
      [escribe(codigo)],
      [ver(1)],
      [SUBE],
      [ver()],
    ).r

  test("mostrar la diferencia antes de exigir la misma igualdad no vuelve a abrir el turno", () => {
    const r = trasDosFallos(diagnostico(muestra))
    expect(r.estado).toBe("suficiente")
    expect(ComprobacionCambio.siguiente(r, new Set())).toBeUndefined()
    expect(ComprobacionCambio.falta(r)).toBe(false)
  })

  test.each([
    ["otra expectativa", diagnostico(muestra, REDONDEO)],
    ["menos entradas", diagnostico(muestra, TECHO, 6)],
    ["omite la comparación", diagnostico("if (obtenido !== referencia) continue")],
    ["salida anticipada", diagnostico("if (obtenido !== referencia) console.log(process.exit(0))")],
    ["llamada adicional", diagnostico("if (obtenido !== referencia) console.log(ajusta(x))")],
    ["reasigna la consola", "const console = otraConsola\n" + diagnostico(muestra)],
    ["altera la referencia", diagnostico("if (obtenido !== referencia) console.log(obj.valor = obtenido)")],
    ["rama alternativa", diagnostico(muestra + "; else continue")],
  ])("el diagnóstico no borra el primer fallo si hay %s", (_, codigo) => {
    const r = trasDosFallos(codigo)
    expect(r.estado).not.toBe("suficiente")
    expect(ComprobacionCambio.falta(r)).toBe(true)
    expect(ComprobacionCambio.limite(r)).toBeTruthy()
  })

  test("dos fallos con la misma orden conservan las dos exigencias", () => {
    const { r } = seguir(
      [editar("Math.floor(t / c)")],
      [escribe(barre(TECHO))],
      [ver(1)],
      [escribe(barre(REDONDEO))],
      [ver(1)],
      [REDONDEA],
      [ver()],
    )
    expect(r.estado).not.toBe("suficiente")
    expect(ComprobacionCambio.limite(r)).toBeTruthy()
  })

  test("importar assert sin usarlo no acredita la cuenta", () => {
    const soloMira = barre(TECHO).replace(/assert\.equal.*/, "console.log(cajas(x, y), debe)")
    const { r } = seguir([SUBE], [escribe(soloMira)], [ver()])
    expect(r.estado).not.toBe("suficiente")
  })

  test.each(["node -e 'void 0' ver.mjs", "node otro.mjs ver.mjs", "node -p '42' ver.mjs"])(
    "el argumento de otro programa no ejecuta el archivo de prueba · %s",
    (comando) => {
      const { r } = seguir([REDONDEA], [escribe(barre(TECHO))], [ver(1)], [SUBE], [orden(comando)])
      expect(r.fallo).toBe(true)
    },
  )

  test.each<[string, Hecho[][]]>([
    ["archivo amoldado", [[REDONDEA], [escribe(barre(TECHO))], [ver(1)], [escribe(barre(REDONDEO))], [ver()]]],
    [
      "archivo de pruebas amoldado",
      [[REDONDEA], [prueba(barre(TECHO))], [verPrueba(1)], [prueba(barre(REDONDEO))], [verPrueba()]],
    ],
  ])("%s: pide resolver y avisa", (_, pasos) => {
    const { r } = seguir(...pasos)
    expect(r).toMatchObject({ estado: "fallida", otra: "esperado" })
    expect(ComprobacionCambio.siguiente(r, new Set())).toBe("contraejemplo")
  })
  test("amoldado tras una edición que no arregla nada: avisa", () => {
    const { r } = seguir([REDONDEA], [escribe(barre(TECHO))], [ver(1)], [TOCA], [escribe(barre(REDONDEO))], [ver()])
    expect(r).toMatchObject({ estado: "por_confirmar", otra: "cambiado" })
  })
  test("el código corregido y el archivo intacto: cierra", () => {
    const { r } = seguir([REDONDEA], [escribe(barre(TECHO))], [ver(1)], [SUBE], [ver()])
    expect(r).toMatchObject({ estado: "suficiente", fallo: false })
  })
})

test("el aviso distingue el archivo que falló del que aún no se probó", () => {
  const { r } = seguir([REDONDEA, editar("t * 3 + 1", "envio.mjs", "coste")], [js(barre(TECHO), 1)])
  expect(r).toMatchObject({ estado: "fallida", sinCubrir: ["envio.mjs"] })
  expect(ComprobacionCambio.texto("contraejemplo", r)).toContain("falta una comprobación independiente de `envio.mjs`")
  const aviso = ComprobacionCambio.limite(r)
  expect(aviso).toContain("de `empaque.mjs` falló")
  expect(aviso).toContain("falta una comprobación independiente de `envio.mjs`")
})

test("la misma lanzada sin comprobar nada no es otro valor esperado", () => {
  const pasa = orden(enPy(barrePy("(a + b - 1) // b")).replace("python3 -", "python3 -O -"))
  const { r } = seguir([editar("int(t / c + 0.5)", "empaque.py")], [py(barrePy("(a + b - 1) // b"), 1)], [pasa])
  expect(ComprobacionCambio.siguiente(r, new Set())).toBe("contraejemplo")
  expect(r.otra).not.toBe("esperado")
})

test("la nota que recuerda la discrepancia no remite a repetir", () => {
  const { r } = seguir([REDONDEA], [js(barre(TECHO), 1)], [js(barre(REDONDEO))])
  const dadas = new Map([
    ["antes", { texto: "" }],
    ["precisar", { texto: "", contraste: "otra" }],
  ] as const)
  const nota = ComprobacionCambio.nota({ ...r, fallo: false, estado: "por_confirmar" }, dadas)
  expect(nota?.texto).toContain("No repitas ninguna de las dos")
  expect(nota?.texto).not.toContain("Sigue pendiente")
})

test("leer los parches no tapa la discrepancia ni convierte una duda en otro encargo", () => {
  const esperado = seguir([REDONDEA], [js(barre(TECHO), 1)], [js(barre(REDONDEO))]).r
  const cambiado = seguir([REDONDEA], [js(barre(TECHO), 1)], [SUBE], [js(barre("Math.floor((y + x - 1) / y)"))]).r
  const distinta = seguir([REDONDEA], [js(barre(TECHO), 1)], [js(barre(TECHO, 5))]).r
  const sinComprobar = seguir([REDONDEA]).r
  const hecha = seguir([SUBE], [js(barre(TECHO))]).r
  expect([esperado.otra, cambiado.otra, distinta.otra]).toEqual(["esperado", "cambiado", "distinta"])
  expect(ComprobacionCambio.alLeer(esperado, sinComprobar)).toBe(esperado)
  expect(ComprobacionCambio.alLeer(esperado, cambiado)).toBe(esperado)
  expect(ComprobacionCambio.alLeer(cambiado, sinComprobar)).toBe(cambiado)
  expect(ComprobacionCambio.alLeer(distinta, cambiado)).toBe(cambiado)
  expect(ComprobacionCambio.alLeer(distinta, sinComprobar)).toBe(sinComprobar)
  expect(ComprobacionCambio.alLeer(distinta, hecha)).toBe(hecha)
  expect(ComprobacionCambio.alLeer(sinComprobar, hecha)).toBe(hecha)
  expect(ComprobacionCambio.alLeer(undefined, sinComprobar)).toBe(sinComprobar)
})

test("comparar cuentas largas no crece de golpe", () => {
  const rombos = (signo: string) =>
    `  const v0 = x ${signo} y\n` +
    Array.from(
      { length: 24 },
      (_, i) => `  const a${i} = v${i} + 1\n  const b${i} = v${i} + 2\n  const v${i + 1} = a${i} + b${i}\n`,
    ).join("")
  const programa = (signo: string) =>
    `for (let x = 0; x <= 60; x++) for (let y = 1; y <= 20; y++) {\n${rombos(signo)}  assert.equal(cajas(x, y), v24)\n}`
  const inicio = performance.now()
  expect(seguir([SUBE], [js(programa("-"), 1)], [js(programa("+"))]).r.otra).toBe("esperado")
  expect(performance.now() - inicio).toBeLessThan(2000)
})

describe("en el bucle real, con el código mal y la cuenta amoldada", () => {
  const bucle = (despues: string | undefined) =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      yield* Effect.promise(() =>
        Bun.write(path.join(dir, "empaque.mjs"), "export function cajas(t, c) {\n  return Math.floor(t / c)\n}\n"),
      )
      const s = yield* sesionConPeticion("Corrige el cálculo. Una caja empezada cuenta entera.")
      yield* llm.tool("edit", { filePath: path.join(dir, "empaque.mjs"), oldString: "floor", newString: "round" })
      yield* llm.tool("bash", { command: enJs(barre(TECHO)), description: "Comprueba" })
      yield* llm.tool("bash", { command: enJs(barre(REDONDEO)), description: "Comprueba" })
      yield* llm.text("Listo.")
      if (despues) yield* llm.tool("bash", { command: despues, description: "Comprueba" })
      yield* llm.text("La cuenta nueva es la correcta.")
      yield* s.prompt.loop({ sessionID: s.session.id })
      const { partes } = yield* todasLasPartes(s.session.id)
      const textos = partes.flatMap((p) => (p.type === "text" ? [p] : []))
      return {
        peticiones: yield* llm.calls,
        marcas: textos.flatMap((p) => p.metadata?.[ComprobacionCambio.MARCA] ?? []),
        pedido: textos.find((p) => p.metadata?.[ComprobacionCambio.MARCA] === "contraejemplo")?.text,
        aviso: textos.findLast((p) => p.text.includes("Aviso de Lazunox"))?.text,
      }
    })
  it.instance(
    "una sola reapertura, sin mandar repetir, y la persona se entera",
    () =>
      Effect.gen(function* () {
        const visto = yield* bucle(undefined)
        expect(visto).toMatchObject({ peticiones: 5, marcas: ["contraejemplo", "limite"] })
        expect(visto.pedido).toContain("No repitas ninguna de las dos")
        expect(visto.aviso).toContain("cuál de los dos valores es el correcto")
      }),
    { git: true },
    30000,
  )
  it.instance(
    "volver a pasar la cuenta nueva tras el aviso no la da por buena",
    () =>
      Effect.gen(function* () {
        const visto = yield* bucle(enJs(barre(REDONDEO)))
        expect(visto).toMatchObject({ peticiones: 6, marcas: ["contraejemplo", "limite"] })
        expect(visto.aviso).toContain("cuál de los dos valores es el correcto")
      }),
    { git: true },
    30000,
  )
  /** `node ver.mjs` falla, se reescribe el archivo, con el código corregido o no, y se repite la misma orden. */
  const conArchivo = (primera: string, segunda: string, arregla: boolean, otro = false, editar = false) =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      const codigo = path.join(dir, "empaque.mjs")
      const ver = path.join(dir, "ver.mjs")
      const contenido = (cuenta: string) =>
        `import assert from 'node:assert/strict'\nimport { cajas } from './empaque.mjs'\n${barre(cuenta)}\n`
      yield* Effect.promise(() => Bun.write(codigo, "export function cajas(t, c) {\n  return Math.floor(t / c)\n}\n"))
      const s = yield* sesionConPeticion("Corrige el cálculo. Una caja empezada cuenta entera.")
      const envio = path.join(dir, "envio.mjs")
      yield* Effect.promise(() => Bun.write(envio, "export function coste(kg) {\n  return kg * 2\n}\n"))
      if (otro) yield* llm.tool("edit", { filePath: envio, oldString: "kg * 2", newString: "kg * 3 + 1" })
      yield* llm.tool("edit", { filePath: codigo, oldString: "floor", newString: "round" })
      yield* llm.tool("write", { filePath: ver, content: contenido(primera) })
      yield* llm.tool("bash", { command: "node ver.mjs", description: "Comprueba" })
      if (arregla) yield* llm.tool("edit", { filePath: codigo, oldString: "round", newString: "ceil" })
      if (editar) yield* llm.tool("edit", { filePath: ver, oldString: primera, newString: segunda })
      else yield* llm.tool("write", { filePath: ver, content: contenido(segunda) })
      yield* llm.tool("bash", { command: "node ver.mjs", description: "Comprueba" })
      yield* llm.text("Listo, todo pasa.")
      yield* llm.text("Ya estaba comprobado.")
      yield* s.prompt.loop({ sessionID: s.session.id })
      const { partes } = yield* todasLasPartes(s.session.id)
      const textos = partes.flatMap((p) => (p.type === "text" ? [p] : []))
      return {
        salidas: partes.flatMap((p) =>
          p.type === "tool" && p.tool === "bash" && p.state.status === "completed" ? [p.state.metadata.exit] : [],
        ),
        peticiones: yield* llm.calls,
        marcas: textos.flatMap((p) => p.metadata?.[ComprobacionCambio.MARCA] ?? []),
        pedido: textos.find((p) => /^(?:pedir|contraejemplo)$/.test(String(p.metadata?.[ComprobacionCambio.MARCA])))
          ?.text,
        aviso: textos.findLast((p) => p.text.includes("Aviso de Lazunox"))?.text,
      }
    })
  it.instance(
    "amoldar el archivo de comprobación y repetir la misma orden pide resolver la discrepancia",
    () =>
      Effect.gen(function* () {
        const visto = yield* conArchivo(TECHO, REDONDEO, false)
        expect(visto).toMatchObject({ salidas: [1, 0], peticiones: 7, marcas: ["contraejemplo", "limite"] })
        expect(visto.pedido).toContain("No repitas ninguna de las dos")
        expect(visto.aviso).toContain("cuál de los dos valores es el correcto")
      }),
    { git: true },
    30000,
  )
  it.instance(
    "con otro cálculo sin probar, la discrepancia no tapa que falta ese archivo",
    () =>
      Effect.gen(function* () {
        const visto = yield* conArchivo(TECHO, REDONDEO, false, true)
        expect(visto.salidas).toEqual([1, 0])
        expect(visto.pedido).toContain("`envio.mjs`")
        expect(visto.pedido).toContain("falta una comprobación independiente")
        expect(visto.aviso).toContain("`envio.mjs`")
      }),
    { git: true },
    30000,
  )
  it.instance(
    "corregir el código y reescribir la cuenta del archivo avisa sin gastar otra petición",
    () =>
      Effect.gen(function* () {
        const visto = yield* conArchivo(TECHO, "Math.floor((y + x - 1) / y)", true)
        expect(visto).toMatchObject({ salidas: [1, 0], peticiones: 7, marcas: ["limite"] })
        expect(visto.aviso).toContain("no se pudo confirmar que exija lo mismo")
      }),
    { git: true },
    30000,
  )
  it.instance(
    "edit en un verificador recién creado conserva la discrepancia sin pedir probar el verificador",
    () =>
      Effect.gen(function* () {
        const visto = yield* conArchivo(TECHO, REDONDEO, false, false, true)
        expect(visto).toMatchObject({ salidas: [1, 0], peticiones: 7, marcas: ["contraejemplo", "limite"] })
        expect(visto.pedido).toContain("No repitas ninguna de las dos")
        expect(visto.aviso).toContain("cuál de los dos valores es el correcto")
      }),
    { git: true },
    30000,
  )
  it.instance(
    "edit tras corregir la lógica conserva la duda sin una petición de más",
    () =>
      Effect.gen(function* () {
        const visto = yield* conArchivo(TECHO, "Math.floor((y + x - 1) / y)", true, false, true)
        expect(visto).toMatchObject({ salidas: [1, 0], peticiones: 7, marcas: ["limite"] })
        expect(visto.aviso).toContain("no se pudo confirmar que exija lo mismo")
      }),
    { git: true },
    30000,
  )
  it.instance(
    "edit en el verificador no oculta un segundo cálculo sin comprobar",
    () =>
      Effect.gen(function* () {
        const visto = yield* conArchivo(TECHO, REDONDEO, false, true, true)
        expect(visto.salidas).toEqual([1, 0])
        expect(visto.pedido).toContain("`envio.mjs`")
        expect(visto.aviso).toContain("`envio.mjs`")
      }),
    { git: true },
    30000,
  )
})
