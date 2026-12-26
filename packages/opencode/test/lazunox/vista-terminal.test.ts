import { expect, test } from "bun:test"
import { Effect } from "effect"
import fs from "node:fs"
import path from "node:path"
import { avisoLinea, avisoSalida, vistaModelo } from "../../src/tool/shell/vista"
import { reply } from "../lib/llm-server"
import { conEntorno, it, sesionConPeticion, todasLasPartes, useServerConfig } from "./bucle-util"

const clave = "sk-FALSAq1w2e3r4t5y6u7i8o9p0aAsSdDfFgGhHjJkKlL"
const datos = "cabecera de prueba\n" + "a".repeat(2012) + "\n" + clave + "\n" + "🙂界".repeat(6100) + "fin de prueba"
const correr = Effect.fn("vistaTerminal")(function* (opciones: { error?: boolean; tope?: boolean } = {}) {
  const { dir, llm } = yield* useServerConfig()
  if (opciones.tope) {
    const ruta = path.join(dir, "opencode.json")
    const cfg = JSON.parse(fs.readFileSync(ruta, "utf8"))
    fs.writeFileSync(ruta, JSON.stringify({ ...cfg, tool_output: { max_bytes: 30000 } }))
  }
  fs.writeFileSync(path.join(dir, "muestra.txt"), datos)
  const { prompt, session } = yield* sesionConPeticion("Inspecciona el resultado")
  fs.writeFileSync(
    path.join(dir, "listar.cjs"),
    "process.stdout.write(require('node:fs').readFileSync('muestra.txt'))\nprocess.exitCode = Number(process.argv[2])",
  )
  const command = "node listar.cjs " + (opciones.error ? "3" : "0")
  yield* llm.push(reply().tool("bash", { command, description: "Inspeccionar muestra" }))
  yield* llm.text("listo")
  yield* prompt.loop({ sessionID: session.id })
  const { partes } = yield* todasLasPartes(session.id)
  const parte = partes.find((p) => p.type === "tool")
  if (parte?.state.status !== "completed") throw new Error("El comando no terminó")
  const { output, metadata } = parte.state
  const archivo = metadata.outputPath
  if (typeof archivo !== "string") throw new Error("Falta el archivo de salida")
  expect(output).toContain(archivo)
  expect(output).toContain("fin de prueba")
  expect(output).not.toContain("\ufffd")
  expect(fs.readFileSync(archivo, "utf8")).toBe(datos.replace(clave, "[REDACTED_SECRET]"))
  const mensajes = JSON.stringify((yield* llm.inputs).at(-1))
  expect(mensajes).toContain("fin de prueba")
  expect(mensajes).not.toContain(clave.slice(0, 12))
  return { mensajes, output, metadata }
})

it.instance("la siguiente petición conserva los extremos y la ruta, sin reenviar 30 kB ni trozos de secretos", () =>
  Effect.gen(function* () {
    const { mensajes, output, metadata } = yield* correr()
    expect(mensajes).toContain("cabecera de prueba")
    expect(mensajes).toContain("Middle omitted")
    expect(output).not.toContain(clave.slice(0, 12))
    expect(Buffer.byteLength(output)).toBeLessThan(9000)
    expect(Buffer.byteLength(String(metadata.output))).toBeGreaterThan(29000)
  }),
)

it.instance("un comando fallido mantiene el diagnóstico completo que permitía el tope", () =>
  Effect.gen(function* () {
    const { output } = yield* correr({ error: true })
    expect(output).toContain("Exit code: 3")
    expect(Buffer.byteLength(output)).toBeGreaterThan(29000)
  }),
)

it.instance("un límite explícito conserva la vista solicitada aunque coincida con el de fábrica", () =>
  Effect.gen(function* () {
    const { output } = yield* correr({ tope: true })
    expect(Buffer.byteLength(output)).toBeGreaterThan(29000)
  }),
)

it.instance("desactivar el ahorro mantiene la salida anterior", () =>
  conEntorno("LAZUNOX_AHORRO_TOKENS", "0", () =>
    Effect.gen(function* () {
      const { output } = yield* correr()
      expect(Buffer.byteLength(output)).toBeGreaterThan(29000)
    }),
  ),
)

test("conserva los avisos añadidos y no sustituye una respuesta modificada o breve", () => {
  const muestra = avisoSalida("ruta") + avisoLinea + datos.slice(-12000)
  const nota = "\n\nRevisar el plan pendiente"
  const vista = vistaModelo(muestra + nota, "ruta", datos, datos, muestra.length)
  expect(vista).toStartWith(avisoSalida("ruta") + "cabecera de prueba")
  expect(vista).toEndWith("fin de prueba" + nota)
  expect(vista).not.toContain(avisoLinea)
  expect(vistaModelo(muestra, "otra", datos, datos, muestra.length)).toBeUndefined()
  expect(vistaModelo(muestra.replace("fin", "FIN"), "ruta", datos, datos, muestra.length)).toBeUndefined()
  const corta = avisoSalida("ruta") + datos.slice(-100)
  expect(vistaModelo(corta, "ruta", datos, datos, corta.length)).toBeUndefined()
})
