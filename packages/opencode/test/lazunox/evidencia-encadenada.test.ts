import { describe, expect, test } from "bun:test"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { Afirmaciones } from "../../src/session/afirmaciones"
import { ComprobacionCambio } from "../../src/session/comprobacion-cambio"
import { EvidenciaTurno } from "../../src/session/evidencia-turno"
import { OrdenShell } from "../../src/session/orden-shell"

const PRUEBA = "node --test modulo.test.mjs"
type Paso = { tool: string; input: Record<string, unknown>; metadata?: Record<string, unknown> }
const orden = (command: string, exit = 0, workdir?: string): Paso => ({
  tool: "bash",
  input: { command, workdir },
  metadata: { exit },
})
const editar: Paso = { tool: "edit", input: { filePath: "/demo/modulo.mjs" } }

/** Cada elemento es una respuesta del asistente. Los de una misma lista salieron a la vez. */
function historial(...pasos: (Paso | Paso[])[]) {
  let reloj = 0
  const mensajes = pasos.map((paso, i) => ({
    info: {
      role: "assistant",
      id: `m${i}`,
      sessionID: "s",
      parentID: "u",
      path: { cwd: "/demo", root: "/demo" },
      time: { created: i },
    },
    parts: [paso].flat().map((p, j) => ({
      type: "tool",
      id: `p${i}_${j}`,
      sessionID: "s",
      messageID: `m${i}`,
      tool: p.tool,
      state: {
        status: "completed",
        input: p.input,
        output: "",
        metadata: p.metadata ?? {},
        time: { start: ++reloj * 10, end: reloj * 10 + 5 },
      },
    })),
  }))
  const usuario = {
    info: { id: "u", role: "user", sessionID: "s" },
    parts: [{ type: "text", text: "Corrige la lógica y deja las pruebas pasando." }],
  }
  return [usuario, ...mensajes] as unknown as SessionV1.WithParts[]
}
const AFIRMA = [{ type: "text", text: "Las pruebas pasan correctamente." }] as unknown as SessionV1.Part[]
/** Falla, se corrige y después pasa `pasos`. */
const tras = (...pasos: (Paso | Paso[])[]) => {
  const h = historial(orden(PRUEBA, 1), editar, ...pasos)
  return { ...EvidenciaTurno.resumir(h), aviso: Afirmaciones.aviso(h, AFIRMA) }
}

describe("pruebas dentro de una orden con más cosas", () => {
  test.each([
    ["seguida de otra comprobación", `${PRUEBA} && node -e 'console.log(1)'`],
    ["seguida de una muy larga", `${PRUEBA} && node -e 'console.log(1)/*${"x".repeat(3000)}*/'`],
    ["detrás de otra", `node -e 'console.log(1)' && ${PRUEBA}`],
    ["la última de la lista", `git status; ${PRUEBA}`],
    ["en su carpeta", `cd /demo && ${PRUEBA}`],
    ["con el error en la salida", `${PRUEBA} 2>&1`],
    ["guardando la salida", `${PRUEBA} > /tmp/salida.txt 2>&1 && cat /tmp/salida.txt`],
    ["en líneas con set -e", `set -e\n${PRUEBA}\nnode otra.mjs`],
    ["en una tubería que conserva el fallo", `set -o pipefail; ${PRUEBA} | tail -5`],
    ["con el archivo entre comillas", `node --test "modulo.test.mjs"`],
  ])("cuenta como repetida: %s", (_, command) => {
    expect(tras(orden(command))).toMatchObject({
      correctas: 1,
      fallidas: 0,
      anteriores: 0,
      recuperadas: 1,
      aviso: undefined,
    })
  })

  test.each([
    ["el fallo se tapa", `${PRUEBA} || true`],
    ["va antes de otra cosa", `${PRUEBA}; echo fin`],
    ["una tubería se queda con el código", `${PRUEBA} | tail -5`],
    ["en segundo plano dentro de la orden", `${PRUEBA} & wait`],
    ["pudo no llegar a correr", `set -e; ls nada && ${PRUEBA}; echo fin`],
    ["después cambia el archivo", `${PRUEBA} && sed -i '' 's/a/b/' modulo.mjs`],
    ["la carpeta pudo no existir", `cd otra; ${PRUEBA}`],
    ["la carpeta es una variable", `cd "$OTRA" && ${PRUEBA}`],
    ["los archivos no se leen", "node --test $ARCHIVOS"],
    ["dentro de otra shell", `sh -c "${PRUEBA}"`],
  ])("ni acredita ni se dice que no se repitió: %s", (_, command) => {
    const r = tras(orden(command))
    expect(r).toMatchObject({ correctas: 0, fallidas: 0, anteriores: 0, dudosas: 1 })
    expect(r.aviso).toContain("Ejecútalas solas")
    expect(r.aviso).not.toContain("antes del último cambio")
    expect(EvidenciaTurno.pendientes(r)).toContain("no se distingue")
  })

  test("un código de error solo se atribuye a la prueba cuando no pudo ser de otra parte", () => {
    expect(tras(orden(`cd /demo && ${PRUEBA}`, 1))).toMatchObject({ fallidas: 1, anteriores: 0 })
    expect(tras(orden(`${PRUEBA} && node otra.mjs`, 1))).toMatchObject({ correctas: 0, fallidas: 0, dudosas: 1 })
    // Lo que ya se vio pasar en esta versión sigue visto.
    expect(tras(orden(PRUEBA), orden(`${PRUEBA} && node otra.mjs`, 1))).toMatchObject({
      correctas: 1,
      aviso: undefined,
    })
  })

  test("otra carpeta, otro archivo, otra edición y lo que corre a la vez no valen como repetición", () => {
    expect(tras(orden(`cd /otra && ${PRUEBA}`))).toMatchObject({ correctas: 1, anteriores: 1 })
    const otro = tras(orden("node --test otro.test.mjs && echo listo"))
    expect(otro).toMatchObject({ correctas: 1, anteriores: 1 })
    expect(otro.aviso).toContain("otra que habías ejecutado antes no se ha repetido")
    expect(tras(orden(`${PRUEBA} && echo listo`), editar)).toMatchObject({ correctas: 0, anteriores: 1 })
    expect(tras([orden(PRUEBA, 1), orden(`${PRUEBA} && echo listo`)])).toMatchObject({ correctas: 0, fallidas: 1 })
    const mismo = historial(orden(PRUEBA, 1), [editar, orden(`${PRUEBA} && echo listo`)])
    mismo
      .at(-1)!
      .parts.forEach(
        (p) => p.type === "tool" && p.state.status === "completed" && (p.state.time = { start: 50, end: 60 }),
      )
    expect(EvidenciaTurno.resumir(mismo)).toMatchObject({ correctas: 0, anteriores: 1 })
  })

  test("en segundo plano cuenta con el resultado de la espera y la hora del lanzamiento", () => {
    const lanzar: Paso = {
      tool: "bash",
      input: { command: `${PRUEBA} && node otra.mjs`, background: true },
      metadata: { exit: null, running: true, shellId: "sh_1" },
    }
    const esperar: Paso = {
      tool: "shell_wait",
      input: { shell_id: "sh_1" },
      metadata: { exit: 0, running: false, shellId: "sh_1" },
    }
    expect(tras(lanzar, esperar)).toMatchObject({ correctas: 1, anteriores: 0, aviso: undefined })
    expect(tras(lanzar, editar, esperar)).toMatchObject({ correctas: 0, anteriores: 1 })
  })

  test("nombrar una prueba no es ejecutarla, y sin nada anterior no se avisa", () => {
    expect(tras(orden(`echo "${PRUEBA}"`))).toMatchObject({ anteriores: 1, correctas: 0 })
    expect(tras(orden(`git commit -m "npm test"`))).toMatchObject({ anteriores: 1 })
    const h = historial(editar, orden("npm test | tail -5"))
    expect(EvidenciaTurno.resumir(h)).toEqual({ ediciones: 1, correctas: 0, fallidas: 0, anteriores: 0 })
    expect(Afirmaciones.aviso(h, AFIRMA)).toBeUndefined()
  })

  test("npm run test y npm test son la misma, y valen para lo que exige un objetivo", () => {
    const h = historial(orden("npm test", 1), editar, orden("npm run test && npm run lint"))
    expect(EvidenciaTurno.resumir(h, "npm test pasa")).toMatchObject({
      correctas: 2,
      anteriores: 0,
      exigidas: { faltan: 0 },
    })
    const tapada = historial(editar, orden("npm test; true"))
    expect(EvidenciaTurno.resumir(tapada, "npm test pasa").exigidas?.faltan).toBe(1)
  })
})

describe("pocos casos escritos a mano, aunque un bucle los recorra", () => {
  const codigo = (n: string) => `+export const ${n} = (a, b) => Math.round(a / b)`
  const filas = (n: string, cuantos: number) =>
    Array.from({ length: cuantos }, (_, i) => `[${n}(${i * 7}, ${i + 2}), ${Math.round((i * 7) / (i + 2))}]`)
  const resumir = (...casos: string[]) => {
    const h = historial(
      {
        tool: "edit",
        input: { filePath: "/demo/modulo.mjs" },
        metadata: { diff: ["cajas", "turnos", "tramos"].map(codigo).join("\n") },
      },
      orden(
        `${PRUEBA} && node -e 'import assert from "node:assert"; import { cajas, turnos, tramos } from "./modulo.mjs"; const casos = [${casos.join(", ")}]; for (const [a, e] of casos) assert.equal(a, e)'`,
      ),
    )
    return ComprobacionCambio.resumir(h)
  }
  test("repartidos entre varias funciones no bastan para ninguna", () => {
    expect(resumir(...filas("cajas", 5), ...filas("turnos", 4), ...filas("tramos", 4))).toMatchObject({
      estado: "insuficiente",
      motivo: "casos",
    })
  })
  test("bastantes para una sola no retienen el cierre, y se indica que ninguna entrada se recorre", () => {
    const r = resumir(...filas("cajas", 14))
    expect(r).toMatchObject({ estado: "suficiente", corta: true })
    expect(ComprobacionCambio.nota(r, new Set(["antes"]))?.tipo).toBe("ampliar")
  })
})

describe("si el fallo de una parte se habría visto", () => {
  const acredita = (command: string) => OrdenShell.segmentos(command).find((s) => s.texto.startsWith("node"))?.acredita
  test("una parte que se pudo saltar no se acredita, y una tubería ajena no la tapa", () => {
    expect(acredita("set -e; ls x && node a.mjs; echo b")).toBe(false)
    expect(acredita("ls x && node a.mjs")).toBe(true)
    expect(acredita("node a.mjs && cat b | head")).toBe(true)
    expect(acredita("cd x && cat b | node a.mjs")).toBe(true)
    expect(acredita("cat b && node a.mjs | head")).toBe(false)
  })
})

describe("cuando la persona no quiere pruebas", () => {
  test.each([
    "Corrige el cálculo, no ejecutes pruebas.",
    "Corrige el cálculo, no hagas pruebas.",
    "Corrige el cálculo sin pruebas.",
    "Corrígelo sin ejecutar nada",
    "Corrígelo y no lo pruebes",
    "Fix it, skip tests.",
    "Fix it without running the tests",
    "Fix it, don't run anything.",
  ])("se respeta: %s", (pedido) => expect(ComprobacionCambio.prohibe(pedido)).toBe(true))
  test.each([
    "No ejecutes el script en producción, usa pruebas locales.",
    "No pruebes en producción. Comprueba en local.",
    "El módulo está sin pruebas: añádelas.",
    "Do not skip tests.",
    "Corrige el cálculo y ejecuta las pruebas.",
    "Que no falle ninguna prueba.",
  ])("no se confunde: %s", (pedido) => expect(ComprobacionCambio.prohibe(pedido)).toBe(false))
})
