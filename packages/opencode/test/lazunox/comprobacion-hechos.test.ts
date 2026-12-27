import { describe, expect, test } from "bun:test"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { ComprobacionCambio } from "@/session/comprobacion-cambio"
import { MessageID, PartID, SessionID } from "@/session/schema"

const sessionID = SessionID.make("ses_hechos")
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
const contraste = (modulo = "tarifa") =>
  `node -e "import('./${modulo}.mjs').then(m => { for (let i = 0; i < 99; i++) assert.equal(m.${modulo}(i, 3), i) })"`
const RANGO = "import { tarifa } from './tarifa.mjs'\nfor (let i = 0; i < 99; i++) assert.equal(tarifa(i, 3), i)\n"

describe("órdenes detrás de la comprobación", () => {
  const cambio: Hecho = {
    ...editar("tarifa.py"),
    metadata: { diff: "@@ -1,2 +1,2 @@\n def tarifa(a, b):\n-    return a\n+    return a * b // 3\n" },
  }
  const recorre = (cuerpo: string) =>
    `python3 - <<'PY'\nfrom tarifa import tarifa\nfor a in range(60):\n    for b in range(1, 20):\n        ${cuerpo}\nprint("todo bien")\nPY\n`
  const BIEN = recorre("assert tarifa(a, b) == sum(a for _ in range(b)) // 3")
  const ESTADO = 'echo "exit=$?"'
  const correr = (orden_: string, salida: string, metadata = {}) => estado([cambio], [orden(orden_, metadata, salida)])

  test("el estado impreso justo detrás basta, también con más órdenes", () => {
    expect(correr(BIEN + ESTADO, "todo bien\nexit=0\n").estado).toBe("suficiente")
    expect(correr(`${BIEN + ESTADO}\npython3 tarifa.py 3 4`, "todo bien\nexit=0\n4\n").estado).toBe("suficiente")
  })

  test.each<[string, string, string]>([
    ["el estado impreso no es 0", BIEN + ESTADO, "AssertionError\nexit=1\n"],
    ["un mensaje propio no es el estado", BIEN + "python3 tarifa.py 3 4", "todo bien\n4\n"],
    ["la rama no corrió", `if false; then\n${BIEN}${ESTADO}\nelse\necho "exit=0"\nfi`, "exit=0\n"],
    ["la tubería lo tapa", BIEN.replace("<<'PY'", "<<'PY' | tail -3") + ESTADO, "todo bien\nexit=0\n"],
  ])("sigue sin verse si %s", (_, orden_, salida) =>
    expect(correr(orden_, salida)).toMatchObject({ estado: "insuficiente", motivo: "salida" }),
  )

  test("sigue sin verse si la salida está recortada", () =>
    expect(correr(BIEN + ESTADO, "todo bien\nexit=0\n", { truncated: true }).motivo).toBe("salida"))

  test.each<[string, string, string]>([
    ["contraste", "no compara lo que cambió", recorre("tarifa(a, b); assert a + b == b + a")],
    ["casos", "prueba un solo valor", recorre("pass").replace("print(", "assert tarifa(3, 4) == 4\nprint(")],
    ["sueltas", "ata una entrada a la otra", recorre("assert tarifa(a, a) == sum(a for _ in range(a)) // 3")],
  ])("ver el estado no la vuelve suficiente: %s, %s", (motivo, _, programa) => {
    expect(correr(programa, "todo bien\n").motivo as string).toBe(motivo)
    expect(correr(programa + ESTADO, "todo bien\nexit=0\n").motivo as string).toBe(motivo)
  })

  test("un fallo anterior solo se supera repitiendo el mismo programa con el estado a la vista", () => {
    const tras = (orden_: string, salida: string) =>
      estado([cambio], [orden(BIEN, { exit: 1 }, "AssertionError")], [cambio], [orden(orden_, {}, salida)])
    expect(tras(BIEN + ESTADO, "todo bien\nexit=0\n").fallo).toBe(false)
    expect(tras(BIEN + ESTADO, "AssertionError\nexit=1\n")).toMatchObject({ fallo: true, otra: "tapada" })
    expect(tras(BIEN + "ls", "todo bien\nREADME\n")).toMatchObject({ fallo: true, otra: "tapada" })
  })
})

describe("salir bien antes de comparar", () => {
  const enJs = (antes: string, despues = "") =>
    `import assert from 'node:assert/strict'\nimport { tarifa } from './tarifa.mjs'\n${antes}\nfor (let a = 0; a < 60; a++) for (let b = 1; b < 20; b++) assert.equal(tarifa(a, b), Number((BigInt(a) * BigInt(b)) / 3n))\n${despues}`
  const enPy = (antes: string, despues = "") =>
    `import sys\nfrom tarifa import tarifa\n${antes}\nfor a in range(60):\n    for b in range(1, 20):\n        assert tarifa(a, b) == sum(a for _ in range(b)) // 3\n${despues}`
  const corre = (archivo: string, codigo: string, inicial?: string) => {
    const python = archivo.endsWith(".py")
    const cambio = python
      ? {
          ...editar("tarifa.py"),
          metadata: { diff: "@@ -1,2 +1,2 @@\n def tarifa(a, b):\n-    return a\n+    return a * b // 3\n" },
        }
      : editar()
    return estado(
      [cambio],
      ...(inicial ? [[escribir(archivo, inicial)]] : []),
      [escribir(archivo, codigo)],
      [orden(`${python ? "python3" : "node"} ${archivo}`)],
    )
  }

  test.each<[string, string, string]>([
    ["ver.mjs", enJs(""), enJs("console.log('ok')\nprocess.exit(0)")],
    ["ver.py", enPy(""), enPy("sys.exit(0)")],
  ])(
    "reescribir %s antes de ejecutarlo por primera vez no acredita las líneas posteriores",
    (archivo, inicial, final) => {
      const r = corre(archivo, final, inicial)
      expect(ComprobacionCambio.falta(r)).toBe(true)
      expect(ComprobacionCambio.siguiente(r, new Set())).toBe("pedir")
    },
  )

  test.each([
    ["ver.mjs", enJs("process.exit();")],
    ["ver.mjs", enJs("if (tarifa(0, 1) === 0) {\n  console.log('ok')\n}\nprocess.exit(0)")],
    ["ver.mjs", enJs("/* process.exit(0) */\nprocess.exit(0) // hecho")],
    ["ver.py", enPy("print(tarifa(1, 2)); sys.exit()")],
    ["ver.py", enPy("raise SystemExit")],
    ["ver.py", enPy("sys.exit(None)")],
    ["ver.py", enPy("sys.exit(False)")],
    ["ver.py", enPy("raise SystemExit(0) # hecho")],
  ])("lo que va detrás no corrió: %s %#", (archivo, codigo) => {
    expect(ComprobacionCambio.siguiente(corre(archivo, codigo), new Set())).toBe("pedir")
  })

  test.each([
    ["ver.mjs", enJs("", "console.log('ok')\nprocess.exit(0)\n")],
    ["ver.mjs", enJs("if (process.argv[2] === 'nada')\n  process.exit(0)")],
    ["ver.mjs", enJs("if (process.argv[2] === 'nada') { process.exit(0) }")],
    ["ver.mjs", enJs("const sal = () => {\n  process.exit(0)\n}")],
    ["ver.mjs", enJs("// process.exit(0)\nconst ayuda = 'usa process.exit(0)'")],
    ["ver.mjs", enJs("const ayuda = `\nprocess.exit(0)\n`")],
    ["ver.mjs", enJs("/* Uso:\nprocess.exit(0)\n*/")],
    ["ver.mjs", enJs("process.on('SIGINT', () => process.exit(0))")],
    ["ver.py", enPy("", "print('ok')\nsys.exit(0)\n")],
    ["ver.py", enPy("if len(sys.argv) > 3:\n    sys.exit(0)")],
    ["ver.py", enPy("if len(sys.argv) > 3: sys.exit(0)")],
    ["ver.py", enPy("if len(sys.argv) > 3: print('fin'); sys.exit(0)")],
    ["ver.py", enPy("sys.exit(0) if len(sys.argv) > 3 else None")],
    ["ver.py", enPy("def sal():\n    sys.exit(0)\n")],
    ["ver.py", enPy("# sys.exit(0)")],
    ["ver.py", '"""Uso:\nsys.exit(0)\nal terminar bien.\n"""\n' + enPy("")],
  ])("al final, condicional o dentro de un texto o una función, sí corrió: %s %#", (archivo, codigo) => {
    expect(corre(archivo, codigo).estado).toBe("suficiente")
  })
})

describe("qué acredita un cambio", () => {
  const conImportacion = (importa: string, cuerpo: string) =>
    estado(
      [editar()],
      [
        escribir(
          "ver.test.mjs",
          `${importa}\nimport { tarifa } from './tarifa.mjs'\nfor (let i = 0; i < 99; i++) ${cuerpo}\n`,
        ),
      ],
      [orden("node ver.test.mjs", {}, "ok")],
    )

  test.each([
    ["import assert, { equal } from 'node:assert/strict'", "equal(tarifa(i, 3), i)"],
    ["import { strictEqual as igual } from 'node:assert'", "igual(tarifa(i, 3), i)"],
    ["import {\n equal as igual,\n} from 'assert/strict'", "igual(tarifa(i, 3), i)"],
  ])("reconoce una comparación importada y llamada · %s", (importa, cuerpo) => {
    expect(conImportacion(importa, cuerpo).estado).toBe("suficiente")
  })

  test.each([
    ["import assert, { equal } from 'node:assert/strict'", "console.log(equal, tarifa(i, 3))"],
    ["import {\n strict as assert,\n} from 'node:assert'", "console.log(tarifa(i, 3) === i)"],
    ["import { equal as igual } from 'node:assert'", "obj.igual(tarifa(i, 3), i)"],
    ["import { equal as igual } from 'node:assert'", "obj . igual(tarifa(i, 3), i)"],
    ["import { equal as igual } from 'node:assert'", "console.log('igual(', tarifa(i, 3))"],
    ["import { equal as igual } from 'node:assert'", "try { igual(tarifa(i, 3), i) } catch {}"],
    ["import { equal as igual } from 'node:assert'", "igual(tarifa(i, 3), tarifa(i, 3))"],
    ["import { equal as igual } from './otro.mjs'", "igual(tarifa(i, 3), i)"],
    ["// import { equal as igual } from 'node:assert'", "igual(tarifa(i, 3), i)"],
    ["import { equal as igual } from 'node:assert'", "{ const igual = console.log; igual(tarifa(i, 3), i) }"],
  ])("no acredita una comparación no exigida · %s · %s", (importa, cuerpo) => {
    expect(conImportacion(importa, cuerpo)).toMatchObject({ estado: "insuficiente", motivo: "contraste" })
  })

  test("un contraste posterior; no uno anterior", () => {
    expect(estado([editar()], [orden(contraste())]).estado).toBe("suficiente")
    expect(estado([editar()], [orden(contraste())], [editar()]).estado).toBe("anterior")
    expect(estado([editar()]).estado).toBe("ninguna")
  })

  test("una prueba nueva solo cuenta si ya existía cuando corrieron las pruebas", () => {
    const nueva = escribir("tarifa.test.js", RANGO)
    expect(estado([editar()], [nueva], [orden("npm test")]).estado).toBe("suficiente")
    expect(estado([editar()], [orden("npm test")], [nueva]).estado).toBe("ninguna")
    expect(estado([editar()], [nueva], [orden("node --test otra.test.js")]).estado).toBe("ninguna")
  })

  test.each([
    "node --check tarifa.mjs",
    "node -c tarifa.mjs",
    "bun build tarifa.mjs",
    "npx tsc --noEmit tarifa.mjs",
    "npm run lint -- tarifa.mjs",
    "node tarifa.mjs --help",
    "cat tarifa.mjs",
    "git diff tarifa.mjs",
    "echo node tarifa.mjs",
  ])("no ejercita la lógica: %s", (command) => {
    const decision = editar("tarifa.mjs", "tarifa", "a > b ? a : b")
    expect(estado([decision], [orden(command)]).estado).toBe("ninguna")
  })

  test("en una decisión basta verla correr; en un cálculo hace falta contrastar varios valores", () => {
    const ver = orden("node -e \"import('./tarifa.mjs').then(m => console.log(m.tarifa(1, 2)))\"", {}, "2")
    expect(estado([editar("tarifa.mjs", "tarifa", "a > b ? a : b")], [ver]).estado).toBe("suficiente")
    expect(estado([editar()], [ver])).toMatchObject({ estado: "insuficiente", motivo: "contraste" })
  })

  test("repetir la fórmula del cambio no es otra vía, tampoco dentro de `-e`", () => {
    const cambio = editar("tarifa.mjs", "tarifa", "Math.round(a * b / 3)")
    const copia = `node -e "import('./tarifa.mjs').then(m => { for (let i = 0; i < 99; i++) assert.equal(m.tarifa(i, 3), Math.round(i * 3 / 3)) })"`
    expect(estado([cambio], [orden(copia)])).toMatchObject({ estado: "insuficiente", motivo: "copia" })
  })

  test("una salida recortada, un tiempo agotado o una señal no acreditan ni demuestran una diferencia", () => {
    for (const metadata of [{ truncated: true }, { exit: null }, { exit: 124 }, { exit: 137 }])
      expect(estado([editar()], [orden(contraste(), metadata)])).toMatchObject({
        estado: "insuficiente",
        motivo: "salida",
        fallo: false,
      })
    const escrita = orden(contraste(), { exit: 1 }, "SyntaxError: Unexpected token")
    expect(estado([editar()], [escrita])).toMatchObject({ estado: "insuficiente", fallo: false })
  })

  const PARADAS: [string, number, string][] = [
    ["zsh sin temporal", 1, "zsh:1: can't create temp file for here document: operation not permitted"],
    ["disco lleno", 1, "zsh:1: cannot create temp file for here-document: No space left on device"],
    ["bash sin temporal", 1, "bash: line 1: cannot create temp file for here-document: Read-only file system"],
    ["comodín sin archivos", 1, "zsh:1: no matches found: *.mjs"],
    ["comillas sin cerrar", 2, "/bin/bash: -c: line 1: unexpected EOF while looking for matching `\"'"],
    ["sin permiso", 126, "bash: node: Permission denied"],
    ["sin comando, en otro idioma", 127, "bash: línea 1: node: orden no encontrada"],
    ["opción desconocida", 9, "/usr/local/bin/node: bad option: --input"],
    ["PowerShell", 1, "    + FullyQualifiedErrorId : CommandNotFoundException"],
    ["módulo ausente", 1, "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'x'"],
  ]
  test.each(PARADAS)("no arrancar no es encontrar una diferencia: %s", (_, exit, salida) => {
    const r = estado([editar()], [orden(contraste(), { exit }, salida)])
    expect(r).toMatchObject({ estado: "insuficiente", motivo: "arranque", fallo: false })
    expect(ComprobacionCambio.siguiente(r, new Set(["pedir"]))).toBeUndefined()
    expect(ComprobacionCambio.siguiente(r, new Set())).toBe("pedir")
    expect(ComprobacionCambio.texto("pedir", r)).toContain("no llegó a arrancar")
    expect(ComprobacionCambio.limite(r)).toContain("no llegó a arrancar")
    // Lanzada de otra forma y en verde, basta. Y no arrancar no borra un fallo visto antes.
    const parada = orden(contraste(), { exit }, salida)
    expect(estado([editar()], [parada], [orden(contraste())]).estado).toBe("suficiente")
    expect(estado([editar()], [orden(contraste(), { exit: 1 })], [parada])).toMatchObject({ fallo: true })
  })

  test.each([
    ["sin salida", ""],
    ["aserción", "AssertionError [ERR_ASSERTION]: 0 !== 1"],
    ["Python", 'Traceback (most recent call last):\n  File "<stdin>", line 3\nAssertionError'],
    ["excepción", "TypeError: tarifa is not a function\n    at file:///x.mjs:2:3"],
    [
      "aserción sobre un texto parecido",
      "AssertionError: 'bash: x: command not found' == 'bash: x: Permission denied'",
    ],
    [
      "esperado y recibido",
      'error: expect(received).toBe(expected)\n\nExpected: "No such file or directory"\nReceived: ""',
    ],
    [
      "aviso inofensivo de la shell",
      "bash: warning: setlocale: LC_ALL: cannot change locale (es_CL.UTF-8): No such file or directory\nsuma 3 != 4",
    ],
    [
      "permiso que falla dentro del programa",
      "Error: EACCES: permission denied, open 'x'\n    at tarifa (file:///x.mjs:1:1)",
    ],
  ])("un fallo real se conserva: %s", (_, salida) => {
    const r = estado([editar()], [orden(contraste(), { exit: 1 }, salida)])
    expect(r).toMatchObject({ estado: "fallida", fallo: true })
    expect(ComprobacionCambio.siguiente(r, new Set(["pedir"]))).toBe("contraejemplo")
  })
})

describe("qué programa corrió de verdad", () => {
  const decision = editar("tarifa.mjs", "tarifa", "a > b ? a : b")
  const node = (codigo: string, extra: Record<string, unknown> = {}, output = "3"): Hecho => {
    const o = orden(`node --input-type=module -e '${codigo}'`, {}, output)
    return { ...o, input: { ...o.input, ...extra } }
  }

  test("vale la prueba tal como estaba al correr, no una versión anterior", () => {
    const [fuerte, vacia] = [
      escribir("tarifa.test.js", RANGO),
      escribir("tarifa.test.js", 'console.log("pendiente")\n'),
    ]
    const suite = orden("node --test tarifa.test.js")
    expect(estado([editar()], [fuerte], [vacia], [suite]).estado).toBe("ninguna")
    expect(estado([editar()], [vacia], [fuerte], [suite]).estado).toBe("suficiente")
    const quitar: Hecho = {
      tool: "edit",
      input: { filePath: "/p/tarifa.test.js" },
      metadata: {
        diff: "@@ -2,1 +2,1 @@\n-for (let i = 0; i < 99; i++) assert.equal(tarifa(i, 3), i)\n+console.log(tarifa)\n",
      },
    }
    expect(estado([editar()], [fuerte], [quitar], [suite]).estado).toBe("ninguna")
  })

  test.each([
    ["solo cargar", 'import("./tarifa.mjs")'],
    ["cargar y guardar", 'const { tarifa } = await import("./tarifa.mjs"); console.log(typeof tarifa)'],
    ["solo nombrarla en un texto", 'console.log("tarifa(1, 2) assert for")'],
    ["un comentario", "// tarifa(1, 2)\nconsole.log(1)"],
    [
      "una copia escrita en la comprobación",
      "function tarifa(a, b) { return a > b ? a : b }\nconsole.log(tarifa(1, 2))",
    ],
  ])("no llama a la lógica cambiada: %s", (_, codigo) =>
    expect(estado([decision], [node(codigo)]).estado).toBe("ninguna"),
  )

  test("palabras del detector dentro de un texto no son una comparación", () => {
    const r = estado(
      [editar()],
      [node('import { tarifa } from "./tarifa.mjs"; console.log(tarifa(1, 2), "for assert expect(")')],
    )
    expect(r).toMatchObject({ estado: "insuficiente", motivo: "contraste" })
  })

  test.each([
    ["con otro nombre", 'import calcular from "./tarifa.mjs"; console.log(calcular(1, 2))'],
    ["todo el módulo", 'import * as m from "./tarifa.mjs"; console.log(m.tarifa(1, 2))'],
    ["sin guardarla", 'console.log(require("./tarifa.mjs")(1, 2))'],
    ["renombrada", 'const { tarifa: t } = require("./tarifa.mjs"); console.log(t(1, 2))'],
    ["por el índice del paquete", 'import { tarifa } from "./index.mjs"; console.log(tarifa(1, 2))'],
    ["dentro de una plantilla", 'import { tarifa } from "./tarifa.mjs"; console.log(`${tarifa(1, 2)}`)'],
  ])("sí la llama: %s", (_, codigo) => expect(estado([decision], [node(codigo)]).estado).toBe("suficiente"))

  test("otra copia con el mismo nombre no es el archivo cambiado", () => {
    const ver = 'import { tarifa } from "./tarifa.mjs"; console.log(tarifa(1, 2))'
    expect(estado([decision], [node(ver, { workdir: "/otra" })]).estado).toBe("ninguna")
    expect(estado([decision], [node(ver, { workdir: "copia" })]).estado).toBe("ninguna")
    expect(estado([decision], [node(ver.replace("./", "../"), { workdir: "copia" })]).estado).toBe("suficiente")
    expect(estado([decision], [node(ver.replace("./", "/p/"), { workdir: "/otra" })]).estado).toBe("suficiente")
    for (const [cd, esperado] of [
      ["cd /otra", "ninguna"],
      ["cd copia", "ninguna"],
      ['cd "$X"', "ninguna"],
      ["cd copia && cd ..", "suficiente"],
    ] as const)
      expect(estado([decision], [orden(`${cd} && node -e '${ver}'`, {}, "3")]).estado).toBe(esperado)
    expect(
      estado([editar()], [{ ...orden("npm test", { exit: 1 }), input: { command: "npm test", workdir: "/otra" } }])
        .fallo,
    ).toBe(false)
  })

  test("Python: con formato, alias, módulo y otra carpeta", () => {
    const cambio = editar("tarifa.py", "tarifa", "a if a > b else b")
    const py = (codigo: string, workdir = ".") => {
      const o = orden(`python3 -c '${codigo}'`, {}, "3")
      return { ...o, input: { ...o.input, workdir } }
    }
    expect(estado([cambio], [py('from tarifa import tarifa as t\nprint(f"da {t(1, 2)}")')]).estado).toBe("suficiente")
    expect(estado([cambio], [py("import tarifa\nprint(tarifa.tarifa(1, 2))")]).estado).toBe("suficiente")
    expect(estado([cambio], [py("import tarifa\nprint(1)  # tarifa.tarifa(1)")]).estado).toBe("ninguna")
    expect(estado([cambio], [py("import tarifa\nprint(tarifa.tarifa(1, 2))", "/otra")]).estado).toBe("ninguna")
    expect(estado([cambio], [orden("python3 tarifa.py 1 2", {}, "2")]).estado).toBe("suficiente")
    expect(estado([cambio], [orden("python3 tarifa.py", {}, "(no output)")]).estado).toBe("ninguna")
  })

  test("un guion escrito en la misma orden, y pruebas elegidas por nombre", () => {
    const guion = `cat > ver.mjs <<'FIN'\n${RANGO}FIN\nnode ver.mjs`
    expect(estado([editar()], [orden(guion)]).estado).toBe("suficiente")
    const nueva = escribir("test/tarifa.test.js", RANGO.replace("./", "../"))
    for (const [command, esperado] of [
      ["npx vitest run", "suficiente"],
      ["npx vitest run tarifa", "suficiente"],
      ["npx vitest run test/", "suficiente"],
      ["npx vitest run cuota", "ninguna"],
      ["npm test -- --reporter dot", "suficiente"],
      ["npm test 2>&1", "suficiente"],
    ] as const)
      expect([command, estado([editar()], [nueva], [orden(command)]).estado]).toEqual([command, esperado])
  })

  test("cada cálculo cambiado necesita su comprobación, sobre su última versión", () => {
    const [a, b] = [editar(), editar("cuota.mjs", "cuota")]
    expect(estado([a, b], [orden(contraste())])).toMatchObject({ estado: "ninguna", archivos: ["cuota.mjs"] })
    expect(estado([a], [orden(contraste())], [b], [orden(contraste("cuota"))]).estado).toBe("suficiente")
    expect(estado([a, b], [orden(contraste())], [orden(contraste("cuota"))]).estado).toBe("suficiente")
  })
})

describe("un fallo queda pendiente", () => {
  const dos = [editar(), editar("cuota.mjs", "cuota")]
  test("aunque después pase la comprobación de otra cosa", () => {
    const r = estado(dos, [orden(contraste("cuota"), { exit: 1 })], [orden(contraste("tarifa"))])
    expect(r).toMatchObject({ estado: "fallida", fallo: true })
    expect(ComprobacionCambio.siguiente(r, new Set())).toBe("contraejemplo")
  })

  test("aunque pase otra de lo mismo sin tocar el código, o a la vez en la misma respuesta", () => {
    const facil = orden(contraste().replace("99", "2"))
    expect(estado([editar()], [orden(contraste(), { exit: 1 })], [facil]).estado).toBe("fallida")
    expect(estado([editar()], [orden(contraste(), { exit: 1 }), orden(contraste())]).estado).toBe("fallida")
  })

  test("hasta que pasa la misma, o una equivalente después de corregir", () => {
    const mal = orden(contraste(), { exit: 1 })
    expect(estado([editar()], [mal], [editar()], [orden(contraste())]).estado).toBe("suficiente")
    expect(estado([editar()], [mal], [editar()], [orden(contraste().replace("99", "500"))]).estado).toBe("suficiente")
    expect(estado([editar()], [mal], [editar()])).toMatchObject({ estado: "anterior", fallo: true })
  })

  test("también el de las pruebas del proyecto, salvo que ya fallaran antes del cambio", () => {
    const suite = (exit: number, command = "npm test") => orden(command, { exit })
    expect(estado([editar()], [suite(1)], [orden(contraste())]).estado).toBe("fallida")
    expect(estado([editar()], [suite(1)], [editar()], [suite(0)], [orden(contraste())]).estado).toBe("suficiente")
    expect(estado([suite(1)], [editar()], [suite(1)], [orden(contraste())]).estado).toBe("suficiente")
    const [a, b] = ["node --test a.test.js", "node --test b.test.js"]
    // Hubo comprobaciones posteriores, pero ninguna repite la que falló.
    expect(estado([editar()], [suite(1, a)], [editar()], [suite(0, b)], [orden(contraste())])).toMatchObject({
      estado: "por_confirmar",
      fallo: true,
    })
  })
})

describe("segundo plano", () => {
  const lanzar = orden(contraste(), { running: true, exit: null, shellId: "sh_1" })
  const esperar = (metadata: Record<string, unknown>, input = {}): Hecho => ({
    tool: "shell_wait",
    input: { shell_id: "sh_1", ...input },
    metadata: { shellId: "sh_1", running: false, ...metadata },
  })
  test("vale el resultado final de shell_wait, desde que arrancó", () => {
    expect(estado([editar()], [lanzar]).estado).toBe("ninguna")
    expect(estado([editar()], [lanzar], [esperar({ running: true, exit: null })]).estado).toBe("ninguna")
    expect(estado([editar()], [lanzar], [esperar({ exit: 0 })]).estado).toBe("suficiente")
    expect(estado([editar()], [lanzar], [esperar({ exit: 1 })])).toMatchObject({ estado: "fallida", fallo: true })
    expect(estado([editar()], [lanzar], [esperar({ exit: 0 }, { terminate: true })]).estado).toBe("ninguna")
    expect(estado([editar()], [lanzar], [editar()], [esperar({ exit: 0 })]).estado).toBe("anterior")
  })
})

test("los pasos se cuentan por pedido", () => {
  expect(ComprobacionCambio.pasosDados([...historia([], [], []), ...historia([], [])])).toBe(2)
})

test("los parches leídos no pasan de un pedido a otro", () => {
  const leidos = ComprobacionCambio.leidos()
  leidos.de("a").set("x", { patch: "p", binary: false })
  expect(leidos.de("a").size).toBe(1)
  expect(leidos.de("b").size).toBe(0)
  expect(leidos.de("a").size).toBe(0)
})

describe("un fallo superado y lo que aún falta son cosas distintas", () => {
  const lista = (extra = "") => `[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10${extra}]`
  const programa = (as: string, debe = "suma(a, b)") =>
    `import assert from 'node:assert'; import { tarifa } from './tarifa.mjs'; const suma = (a, b) => { let s = 0; for (let i = 0; i < b; i++) s += a; return s }; for (const a of ${as}) { for (const b of [1, 2]) { const debe = ${debe}; assert.equal(tarifa(a, b), debe) } }`
  const corre = (codigo: string, exit = 0, extra: Record<string, unknown> = {}, detras = "") =>
    orden(
      `node --input-type=module -e "${codigo}"${detras}`,
      { exit, ...extra },
      exit ? "AssertionError [ERR_ASSERTION]: distinto" : "bien",
    )
  const mal = editar()
  const bien = editar("tarifa.mjs", "tarifa", "Math.round(a * b / 3)")
  const copia = "a < 11 ? suma(a, b) : Math.round(a * b / 3)"
  const falla = corre(programa(lista()), 1)
  const amplia = programa(lista(", 90"), copia)

  test("ampliada con una fórmula copiada: superado, y falta solo esa línea", () => {
    const r = estado([mal], [falla], [bien], [corre(amplia)])
    expect(r).toMatchObject({ estado: "insuficiente", motivo: "copia", fallo: false })
    expect(r.formula).toContain("Math.round(a * b / 3)")
  })

  test.each<[string, Hecho[][]]>([
    ["sin corregir nada entre medio", [[corre(amplia)]]],
    ["con casos de menos", [[bien], [corre(programa("[0, 1, 2, 90]", copia))]]],
    ["con el fallo tapado", [[bien], [corre(amplia, 0, {}, " || true")]]],
    ["interrumpida", [[bien], [corre(amplia, 0, { interrupted: true })]]],
    ["con la salida recortada", [[bien], [corre(amplia, 0, { truncated: true })]]],
    ["a la vez que la que falla", [[bien, falla, corre(amplia)]]],
    ["sobre otro archivo", [[bien], [corre(amplia.replace("./tarifa.mjs", "./otra.mjs"))]]],
  ])("sigue pendiente: %s", (_, despues) => {
    expect(estado([mal], [falla], ...despues).fallo).toBe(true)
  })

  test.each<[string, string, boolean]>([
    ["un barrido sin el caso que falló no lo resuelve", "for (let a = 0; a < 10; a++)", true],
    ["un barrido que lo incluye sí", "for (let a = 0; a <= 10; a++)", false],
  ])("%s", (_, bucle, fallo) => {
    const otro = programa(lista()).replace(`for (const a of ${lista()})`, bucle)
    expect(otro).toContain(bucle)
    expect(estado([mal], [falla], [bien], [corre(otro)]).fallo).toBe(fallo)
  })

  test("la misma indicación no se repite sin una comprobación nueva; con ella, solo se recuerda", () => {
    const { NOTA, nota, notas, resumir } = ComprobacionCambio
    const suelta = corre(
      "import assert from 'node:assert'; import { tarifa } from './tarifa.mjs'; assert.equal(tarifa(9, 2), 18)",
    )
    const lee: Hecho = { tool: "read", input: { filePath: "/demo/tarifa.mjs" }, metadata: {} }
    const h = historia([mal], [suelta], [lee], [orden("git status --short")], [suelta], [suelta])
    // Paso a paso, como en el bucle: cada indicación queda guardada en su resultado.
    const dadas = h.slice(1).map((_, i) => {
      const hasta = h.slice(0, i + 2)
      const n = nota(resumir(hasta), notas(hasta))
      const part = hasta.at(-1)!.parts.find((p) => p.type === "tool")
      if (n && part?.type === "tool" && part.state.status === "completed")
        part.state.metadata = { ...part.state.metadata, [NOTA]: n }
      return n
    })
    expect(dadas.map((n) => n?.tipo)).toEqual(["antes", "ampliar", undefined, undefined, "precisar", undefined])
    expect(dadas[4]!.texto).toContain("La nueva comprobación tampoco basta.")
    expect(dadas[4]!.texto.length).toBeLessThan(dadas[1]!.texto.length / 2)
  })

  test("si no se ve si pasó, se dice en el momento y por qué", () => {
    const r = estado([mal], [falla], [bien], [corre(programa(lista()), 0, {}, "\ngit status --short")])
    expect(r).toMatchObject({ fallo: true, otra: "tapada" })
    const nota = ComprobacionCambio.nota(r, new Set(["antes", "repetir"]))!
    expect(nota.tipo).toBe("precisar")
    expect(nota.texto).toContain("no permite ver si falló")
    expect(nota.texto).toContain("si puede llevar decimales")
    expect(ComprobacionCambio.nota(r, new Set(["antes", "repetir", "precisar"]))?.tipo).not.toBe("precisar")
  })

  test("una exploración que solo imprime no gasta la indicación", () => {
    const mirar = corre("import { tarifa } from './tarifa.mjs'; console.log(tarifa(1, 2))")
    const r = estado([mal], [falla], [bien], [mirar])
    expect(r.fallo).toBe(true)
    expect(r.otra).toBeUndefined()
  })

  test("editar después de superarlo deja la versión final sin comprobar", () => {
    const otra = editar("tarifa.mjs", "tarifa", "Math.floor(a * b / 3)")
    expect(estado([mal], [falla], [bien], [corre(amplia)], [otra]).estado).not.toBe("suficiente")
  })

  test("mirar valores sueltos no borra el punto que falta", () => {
    const mirar = corre("import { tarifa } from './tarifa.mjs'; console.log(tarifa(1, 2))")
    expect(estado([mal], [falla], [bien], [corre(amplia)], [mirar])).toMatchObject({ motivo: "copia", fallo: false })
  })

  test("preservar la salida se indica antes de ejecutar y al recuperar una prueba tapada", () => {
    const previa = ComprobacionCambio.nota(estado([mal]), new Set())!
    expect(previa.texto).toContain("Deja la prueba al final")
    const tapada = estado([mal], [corre(programa(lista()), 0, {}, " || true")])
    expect(tapada.motivo).toBe("salida")
    const aviso = ComprobacionCambio.texto("pedir", tapada)
    expect(aviso).toContain("en una llamada separada")
    expect(aviso).toContain("ya recibe el código de salida")
    expect(aviso).toContain("sin echo")
    expect(ComprobacionCambio.siguiente(tapada, new Set(["pedir"]))).toBeUndefined()
  })

  test("la guía pide decimales solo donde caben, en el mismo recorrido", () => {
    const r = estado([mal])
    const texto = ComprobacionCambio.nota(r, new Set())!.texto
    for (const x of ["si puede llevar decimales", "en ese mismo recorrido", "si solo puede ser entera"])
      expect(texto).toContain(x)
    expect(ComprobacionCambio.nota({ ...r, nivel: "decision" }, new Set())!.texto).not.toContain("decimales")
  })
})

describe("no haber comprobado y no poder confirmarlo son cosas distintas", () => {
  const { limite, nota, siguiente, resumir, clave } = ComprobacionCambio
  const DESPUES = "después de la última edición"
  const mal = editar()
  const bien = editar("tarifa.mjs", "tarifa", "a * b")
  const falla = orden(contraste(), { exit: 1 }, "AssertionError [ERR_ASSERTION]: distinto")
  // Los mismos casos menos uno: pasa, pero no dice nada del que falta.
  const otra = contraste().replace("let i = 0", "let i = 1")

  /** Una orden que escribe el código y sigue. El cambio solo consta en las instantáneas del paso. */
  const escribe = (despues: string, exit = 0, cuenta = "a * b") => ({
    hecho: orden(`cat > tarifa.mjs <<'FIN'\nexport const x = 1\nFIN\n${despues}`, { exit }, exit ? "1 failed" : "bien"),
    parche: `@@ -1,3 +1,3 @@\n export function tarifa(a, b) {\n-  return a\n+  return ${cuenta}\n }\n`,
  })
  type Paso = Hecho | ReturnType<typeof escribe>
  const enOrden = (...pasos: Paso[]) => {
    const mensajes = historia(...pasos.map((p) => ["hecho" in p ? p.hecho : p]))
    const parches = new Map<string, string>()
    pasos.forEach((p, i) => {
      if (!("hecho" in p)) return
      const m = mensajes[i + 1]!
      const messageID = m.info.id
      m.parts.push({ type: "patch", id: PartID.ascending(), sessionID, messageID, hash: "h", files: ["/p/tarifa.mjs"] })
      parches.set(clave(messageID, "/p/tarifa.mjs"), p.parche)
    })
    return resumir(mensajes, parches)
  }

  test.each<[string, Paso[]]>([
    ["en órdenes separadas", [mal, falla, bien, orden(otra)]],
    ["en la misma orden", [mal, falla, escribe(otra)]],
  ])("pasa otra comprobación, %s: ni aprobado ni «sin comprobar»", (_, pasos) => {
    const r = enOrden(...pasos)
    expect(r).toMatchObject({ estado: "por_confirmar", fallo: true, otra: "distinta" })
    expect(limite(r)).toContain(DESPUES)
    expect(limite(r)).toContain("no se pudo confirmar que repita los casos")
    expect(limite(r)).not.toContain("sin comprobar")
    // Se sigue exigiendo repetir la que falló.
    expect(siguiente(r, new Set())).toBe("contraejemplo")
    expect(nota(r, new Set(["antes"]))?.texto).toContain("la comprobación que falló, con sus mismos casos")
  })

  test.each<[string, Paso[]]>([
    ["en órdenes separadas", [mal, falla, bien, orden(contraste())]],
    ["en la misma orden", [mal, falla, escribe(contraste())]],
  ])("repetir la que falló sí lo resuelve, %s", (_, pasos) => {
    expect(enOrden(...pasos)).toMatchObject({ estado: "suficiente", fallo: false })
  })

  test("sin nada posterior se dice así, y que antes falló", () => {
    const r = enOrden(mal, falla, bien)
    expect(r).toMatchObject({ estado: "anterior", fallo: true })
    expect(limite(r)).toContain("hubo cambios en `tarifa.mjs` después de la última comprobación")
    expect(limite(r)).toContain("Antes había fallado")
  })

  test.each<[string, Hecho, string]>([
    ["las pruebas que ya existían", orden("npm test"), "solo pasaron las pruebas que ya existían"],
    [
      "mirar valores",
      orden("node -e \"import('./tarifa.mjs').then(m => console.log(m.tarifa(1, 2)))\"", {}, "2"),
      "solo se mostraron resultados",
    ],
    ["un éxito tapado", orden(otra + " || true"), "no permite ver si falló"],
    ["un intento que no arranca", orden(otra, { exit: 127 }, "zsh: command not found: node"), "no llegó a arrancar"],
  ])("salir con 0, o intentarlo, no demuestra que se repitió: %s", (_, hecho, dicho) => {
    const r = enOrden(mal, falla, bien, hecho)
    expect(r.fallo).toBe(true)
    expect(limite(r)).toContain(dicho)
    expect(limite(r)).toContain(DESPUES)
  })

  test("si la orden que edita falla, ese fallo es de la versión final", () => {
    expect(enOrden(escribe(contraste(), 1))).toMatchObject({ estado: "fallida", fallo: true })
    // Tampoco es un fallo que ya estuviera antes del cambio.
    expect(enOrden(escribe("npm test", 1), orden(contraste()))).toMatchObject({ estado: "fallida", fallo: true })
    // Y la propia edición no cuenta como la corrección de ese fallo.
    const amplia = orden(contraste().replace("99", "500"))
    expect(enOrden(escribe(contraste(), 1), amplia).fallo).toBe(true)
    expect(enOrden(escribe(contraste(), 1), bien, amplia).fallo).toBe(false)
  })

  test("una flecha o un «mayor que» detrás no es otra escritura; una redirección sí", () => {
    const detras = (x: string) => enOrden(escribe(`${contraste()} && ${x}`))
    expect(detras(`node -e "const f = (x) => x > 1; console.log(f(2))"`).estado).toBe("suficiente")
    expect(detras("ls > /dev/null 2>&1").estado).toBe("suficiente")
    for (const x of ["cat otra.mjs > tarifa.mjs", "sh -c 'cat otra.mjs > tarifa.mjs'", "mv otra.mjs tarifa.mjs"]) {
      const r = detras(x)
      expect(r).toMatchObject({ estado: "anterior", posterior: "junto" })
      expect(limite(r)).toContain("en la misma orden")
    }
  })

  test("solo se nombra lo que cambió después", () => {
    const r = estado([editar()], [orden(contraste())], [editar("cuota.mjs", "cuota")])
    expect(limite(r)).toContain("cuota.mjs")
    expect(limite(r)).not.toContain("tarifa.mjs")
  })

  test("se recuerda una vez más solo si hay una comprobación nueva", () => {
    const r = enOrden(mal, falla, bien, orden(otra))
    const dadas = (contraste?: string) =>
      new Map([
        ["antes", { texto: "" }],
        ["precisar", { texto: "", contraste }],
      ] as const)
    expect(nota(r, dadas(r.contraste))).toBeUndefined()
    expect(nota(r, dadas("anterior"))?.tipo).toBe("repetir")
  })
})

describe("un fallo con objetos solo se da por superado si se repite de verdad", () => {
  const programa = (cuerpo: string) =>
    `import assert from 'node:assert'; import { turno } from './turno.mjs'; const cuadra = (n) => { let s = 0; for (let i = 0; i < n; i++) s += 2; return s }; ${cuerpo}`
  const barrido = (pares: string, uno = "[n, m]", dato = "{ horas: n, dias: [m] }", debe = "cuadra(n) + m") =>
    programa(
      `for (const ${uno} of ${pares}) { const debe = ${debe}; assert.equal(turno(${dato}, 1), debe) } for (let k = 0; k < 40; k++) for (const j of [1, 2, 5, 9]) assert.equal(turno(k, j), cuadra(k) * j)`,
    )
  const corre = (codigo: string, exit = 0) =>
    orden(
      `node --input-type=module -e "${codigo}"`,
      { exit },
      exit ? "AssertionError [ERR_ASSERTION]: distinto" : "bien",
    )
  const cambia = (cuenta: string) => editar("turno.mjs", "turno", cuenta)
  const tras = (codigo: string) =>
    estado(
      [cambia("a.horas * b / 3")],
      [corre(barrido("[[-1, 1], [9, 4]]"), 1)],
      [cambia("a.horas * b / 2")],
      [corre(codigo)],
    )

  test.each<[string, string]>([
    ["el mismo barrido", barrido("[[-1, 1], [9, 4]]")],
    ["más casos", barrido("[[-1, 1], [9, 4], [30, 2]]")],
    [
      "las mismas entradas con una constante",
      barrido("[[-1, 1], [9, 4]]")
        .replace("const debe", "const dias = [m]; const debe")
        .replace("dias: [m] }", "dias }"),
    ],
  ])("superado: %s", (_, codigo) => expect(tras(codigo)).toMatchObject({ fallo: false, estado: "suficiente" }))

  // Editar el código no dice que la primera cuenta estuviera mal: no se pide nada más, pero la persona se entera.
  test("más casos y otro valor esperado: queda la duda", () =>
    expect(tras(barrido("[[-1, 1], [9, 4], [30, 2]]", "[n, m]", undefined, "n * 2 + m"))).toMatchObject({
      fallo: false,
      estado: "por_confirmar",
      otra: "cambiado",
    }))

  test.each<[string, string]>([
    ["sin el caso que falló", barrido("[[9, 4], [30, 2]]")],
    ["con las posiciones cambiadas", barrido("[[-1, 1], [9, 4]]", "[m, n]")],
    ["con un hueco delante", barrido("[[-1, 1, 0], [9, 4, 0]]", "[, n, m]")],
    ["con otra cuenta en la entrada", barrido("[[-1, 1], [9, 4]]", "[n, m]", "{ horas: n + 1, dias: [m] }")],
    ["con otro campo", barrido("[[-1, 1], [9, 4]]", "[n, m]", "{ horas: m, dias: [n] }")],
    ["comparada consigo misma", barrido("[[-1, 1], [9, 4]]", "[n, m]", undefined, "turno({ horas: n, dias: [m] }, 1)")],
  ])("sigue pendiente: %s", (_, codigo) => expect(tras(codigo).fallo).toBe(true))

  test("el mismo objeto repetido no se supera con copias", () => {
    const repite = (a: string) =>
      programa(
        `${a} for (let k = 0; k < 40; k++) for (const j of [1, 2, 5, 9]) assert.equal(turno(k, j), cuadra(k) * j)`,
      )
    const viejo = repite("const x = [1]; assert.equal(turno(x, x), 0);")
    const con = (codigo: string) =>
      estado([cambia("a.horas * b / 3")], [corre(viejo, 1)], [cambia("a.horas * b / 2")], [corre(codigo)]).fallo
    expect(con(repite("assert.equal(turno([1], [1]), 0);"))).toBe(true)
    expect(con(repite("const y = [1]; assert.equal(turno(y, y), 0);"))).toBe(false)
  })

  // Sigue mal tras el cambio: solo pasa porque la primera llamada ya vació la lista de otra forma.
  const barre = "for (let i = 0; i < 40; i++) for (const j of [1, 2, 5, 9]) assert.equal(turno(i, j), i * j)"
  test.each<[string, string, string]>([
    [
      "las mismas líneas en otro orden",
      "const a = [2, 1]\nassert.equal(turno(a, 1), true)\nassert.equal(turno(a, 2), true)",
      "const a = [2, 1]\nassert.equal(turno(a, 2), true)\nassert.equal(turno(a, 1), true)",
    ],
    [
      "una consulta repetida que se quita",
      "const a = [2, 1]\nfor (const x of [2, 2]) assert.equal(turno(a, x), true)",
      "const a = [2, 1]\nfor (const x of [2]) assert.equal(turno(a, x), true)",
    ],
  ])("un objeto que la función vacía, sigue pendiente: %s", (_, viejo, nuevo) => {
    const con = (codigo: string) =>
      estado(
        [cambia("a.shift() === b / 3")],
        [corre(programa(`${viejo}\n${barre}`), 1)],
        [cambia("a.shift() === b / 2")],
        [corre(programa(`${codigo}\n${barre}`))],
      )
    expect(con(nuevo)).toMatchObject({ fallo: true })
    expect(con(viejo)).toMatchObject({ fallo: false })
  })

  test("lo mismo en Python", () => {
    const cuerpo = (lineas: string) =>
      `from turno import turno\na = [2, 1]\n${lineas}\nfor i in range(40):\n    for j in [1, 2, 5, 9]:\n        assert turno(i, j) == i * j`
    const lanza = (lineas: string, exit = 0) =>
      orden(`python3 - <<'EOF'\n${cuerpo(lineas)}\nEOF`, { exit }, exit ? "AssertionError" : "bien")
    const cambio = (cuenta: string): Hecho => ({
      tool: "edit",
      input: { filePath: "/p/turno.py" },
      metadata: { diff: `@@ -1,2 +1,2 @@\n def turno(a, b):\n-    return a\n+    return ${cuenta}\n` },
    })
    const con = (viejo: string, nuevo: string) =>
      estado([cambio("a.pop(0) == b / 3")], [lanza(viejo, 1)], [cambio("a.pop(0) == b / 2")], [lanza(nuevo)]).fallo
    const [uno, dos] = ["assert turno(a, 1) == True", "assert turno(a, 2) == True"]
    expect(con(`${uno}\n${dos}`, `${dos}\n${uno}`)).toBe(true)
    expect(con(`${dos}\n${dos}`, dos)).toBe(true)
    expect(con(`${dos}\n${uno}`, `${dos}\n${uno}`)).toBe(false)
  })
})

describe("un archivo que compara algo y cuya última lógica nadie pudo ejecutar", () => {
  const GUARDA = (cuenta: string) =>
    `import { tarifa } from './tarifa.mjs'\nexport const cobro = (a, p) => {\n  if (p < 0) process.exit(1)\n  return ${cuenta}\n}\n`
  const probado = [[editar()], [escribir("rango.mjs", RANGO)], [orden("node rango.mjs")]]

  test("calcular en una variable no convierte el segundo archivo en una prueba del primero", () => {
    const alta = escribir(
      "resumen.mjs",
      "import { tarifa } from './tarifa.mjs'\nexport function resumen(x, p) {\n  assert.ok(p > 0)\n  const coste = tarifa(x, 3) * p\n  return coste\n}",
    )
    const r = estado(...probado, [{ ...alta, metadata: { exists: true } }], [orden("node rango.mjs")])
    expect(r.archivos).toContain("resumen.mjs")
    expect(ComprobacionCambio.siguiente(r, new Set())).toBe("pedir")
  })

  test("una aserción de entrada no verifica la función exportada que ni siquiera arrancó", () => {
    const exportada = GUARDA("tarifa(a, 3) * * p").replace("if (p < 0) process.exit(1)", "assert.ok(p >= 0)")
    const intento = orden("node cobro.mjs", { exit: 1 }, "SyntaxError: Unexpected token '*'")
    const r = estado(...probado, [escribir("cobro.mjs", exportada)], [intento])
    expect(r).toMatchObject({ estado: "insuficiente", motivo: "arranque", archivos: ["cobro.mjs"] })
  })

  test("la revisión de guiones omitidos espera al cierre y conserva los fallos al leer parches", () => {
    const h = historia(...probado, [escribir("cobro.mjs", GUARDA("tarifa(a, 3) * p / 2"))])
    expect(ComprobacionCambio.resumir(h, undefined, undefined, "paso").sinLanzar).toBeUndefined()
    const cierre = ComprobacionCambio.resumir(h)
    expect(cierre.sinLanzar).toBe(true)
    const fallo = estado([editar()], [escribir("rango.mjs", RANGO)], [orden("node rango.mjs", { exit: 1 })])
    expect(fallo.fallo).toBe(true)
    expect(ComprobacionCambio.alLeer(cierre, fallo)).toBe(fallo)
  })

  test("un parche sin cambio lógico libera solo el archivo al que corresponde", () => {
    const uno = escribir("cobro.mjs", GUARDA("tarifa(a, 3) * p / 2"))
    const dos = escribir("abono.mjs", GUARDA("tarifa(a, 2) * p / 5"))
    const r = estado(...probado, [uno], [dos])
    expect(r.archivos).toEqual(["cobro.mjs", "abono.mjs"])
    expect(ComprobacionCambio.alLeer(r, { ...r, sinLanzar: false, rutas: ["/p/abono.mjs"] })).toMatchObject({
      archivos: ["abono.mjs"],
      rutas: ["/p/abono.mjs"],
      editados: ["abono.mjs"],
      sinLanzar: true,
    })
  })

  test("se pide, estuviera ya en el proyecto o sea nuevo", () => {
    for (const exists of [true, false]) {
      const r = estado(...probado, [{ ...escribir("cobro.mjs", GUARDA("tarifa(a, 3) * p / 2")), metadata: { exists } }])
      expect(r).toMatchObject({ estado: "anterior", archivos: ["cobro.mjs"], nivel: "calculo", sinLanzar: true })
      expect(ComprobacionCambio.siguiente(r, new Set())).toBe("pedir")
      expect(ComprobacionCambio.texto("pedir", r)).toContain("Si ese archivo es la propia comprobación")
      expect(ComprobacionCambio.limite(r)).toContain("no consta que se ejecutara la última versión de `cobro.mjs`")
    }
  })
  test("también si es una comprobación reforzada después de lanzarla", () => {
    expect(estado(...probado, [escribir("rango.mjs", RANGO.replace("i < 99", "i < 2 * 99"))])).toMatchObject({
      estado: "anterior",
      archivos: ["rango.mjs"],
    })
  })
  test("y si no hay ningún otro cambio de código", () => {
    const r = estado(
      [
        escribir(
          "tarifa.mjs",
          "// lo usa cobro\nexport const tarifa = (a, b) => {\n  if (!b) process.exit(1)\n  return a * b / 3\n}\n",
        ),
      ],
      [escribir("cobro.mjs", GUARDA("tarifa(a, 3) * p"))],
    )
    expect(r).toMatchObject({ estado: "ninguna", archivos: ["tarifa.mjs", "cobro.mjs"], sinLanzar: true })
  })
  test("mirar o seguir escribiendo no es ejecutarlo", () => {
    const cobro = escribir("cobro.mjs", GUARDA("tarifa(a, 3) * p / 2"))
    const lee: Hecho = { tool: "read", input: { filePath: "/p/cobro.mjs" } }
    expect(estado(...probado, [cobro], [orden("git diff && cat cobro.mjs")], [lee]).sinLanzar).toBe(true)
  })
  test("si algo pudo ejecutarlo no se afirma nada", () => {
    const cobro = escribir("cobro.mjs", GUARDA("tarifa(a, 3) * p / 2"))
    const otras: Hecho[] = [
      orden("node cobro.mjs"),
      orden("npm run -s revisa"),
      orden("for f in *.mjs; do node $f; done"),
      orden("rm cobro.mjs"),
      { tool: "task", input: { prompt: "revisa" } },
      { tool: "shell_wait", input: { shell_id: "s1" }, metadata: { exit: 0 } },
    ]
    for (const otra of otras) expect(estado(...probado, [cobro], [otra]).estado).toBe("suficiente")
    // Una vigilancia en segundo plano lo vuelve a lanzar sola.
    const vigila = orden("node --watch cobro.mjs", { running: true, shellId: "s1" })
    expect(estado([vigila], ...probado, [cobro]).estado).toBe("suficiente")
  })
  describe("si después corrió otra cosa", () => {
    const nuevo = (archivo: string, contenido: string): Hecho => ({
      ...escribir(archivo, contenido),
      metadata: { exists: false },
    })
    const cobro = nuevo("cobro.mjs", GUARDA("tarifa(a, 3) * p / 2"))
    const rango = nuevo("rango.mjs", RANGO)
    const corre = orden("node rango.mjs")

    test("se pide si era nuevo y nada de lo que corrió podía cargarlo", () => {
      const casos = [
        estado([editar()], [cobro], [rango], [corre]),
        estado([editar()], [cobro], [rango], [orden("cd /p && node ./rango.mjs")]),
        estado([editar()], [cobro], [nuevo("LEEME.md", "Usa cobro.mjs")], [rango], [corre]),
        estado(
          [editar()],
          [rango],
          [cobro],
          [orden("node rango.mjs && node cobro.mjs")],
          [{ ...escribir("cobro.mjs", GUARDA("tarifa(a, 3) * p / 5")), metadata: { exists: true } }],
          [corre],
        ),
      ]
      for (const r of casos) expect(r).toMatchObject({ archivos: ["cobro.mjs"], sinLanzar: true })
    })
    test("no, si ya existía o pudo cargarlo", () => {
      const ayuda = nuevo("rango.mjs", "import { cobro } from './cobro.mjs'\nconsole.log(cobro(1, 2))\n" + RANGO)
      const busca = nuevo(
        "rango.mjs",
        "import { readdirSync } from 'node:fs'\nfor (const f of readdirSync('.')) console.log(f)\n" + RANGO,
      )
      const casos = [
        estado([editar()], [escribir("cobro.mjs", GUARDA("tarifa(a, 3) * p / 2"))], [rango], [corre]),
        estado([editar()], [cobro], [ayuda], [corre]),
        estado([editar()], [cobro], [busca], [corre]),
        estado(
          [editar()],
          [cobro],
          [rango],
          [nuevo("package.json", '{"scripts":{"x":"node cobro.mjs"}}')],
          [corre],
          [orden("npm run x")],
        ),
        ...["npm run x", "node todo.mjs", "node $GUION", "for f in *.mjs; do node $f; done", "make", "node --test"].map(
          (o) => estado([editar()], [cobro], [rango], [corre], [orden(o)]),
        ),
      ]
      for (const r of casos) expect(r.sinLanzar).toBeUndefined()
    })
  })
  test("cambiar solo comentarios o formato no cuenta", () => {
    expect(
      estado(...probado, [escribir("rango.mjs", "// tarifas\n" + RANGO.replace("(i, 3)", "( i, 3 )"))]).estado,
    ).toBe("suficiente")
  })
  test("no se anota al escribirla: lo normal es lanzarla después", () => {
    const r = estado(...probado, [escribir("cobro.mjs", GUARDA("tarifa(a, 3) * p / 2"))])
    expect(ComprobacionCambio.nota(r, new Set())).toEqual(ComprobacionCambio.nota(estado(...probado), new Set()))
    expect(ComprobacionCambio.nota(r, new Set(["ampliar"] as const))).toBeUndefined()
  })
  test("solo se leen los parches de ese archivo, y mandan si no cambió su lógica", () => {
    const r = estado(...probado, [escribir("cobro.mjs", GUARDA("tarifa(a, 3) * p / 2"))])
    expect(ComprobacionCambio.porConfirmar(r, [{ archivo: "/p/rango.mjs" }, { archivo: "/p/cobro.mjs" }])).toEqual([
      { archivo: "/p/cobro.mjs" },
    ])
    const bien = estado(...probado)
    expect(ComprobacionCambio.alLeer(r, bien)).toBe(bien)
    expect(ComprobacionCambio.alLeer(r, { ...bien, estado: "ninguna" })).toBe(r)
  })
})
