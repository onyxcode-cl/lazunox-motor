// Qué resultado de una herramienta cuenta como avance entre respuestas vacías. Antes solo se miraba el texto: una captura distinta, otro
// campo confirmado u otro código de salida parecían la misma acción repetida y el turno se detenía a mitad del trabajo.
import { describe, expect, test } from "bun:test"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect } from "effect"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Bucles } from "../../src/session/bucles"
import { CierreTurno } from "../../src/session/cierre-turno"
import { RespuestaVacia } from "../../src/session/respuesta-vacia"
import * as SalidaCortada from "../../src/session/salida-cortada"
import { reply } from "../lib/llm-server"
import { it, sesionConPeticion, useServerConfig } from "./bucle-util"

type Uso = {
  tool?: string
  input?: Record<string, unknown>
  output?: string
  error?: string
  metadata?: Record<string, unknown>
  imagenes?: string[]
  archivos?: string[]
}

let serie = 0
const uso = ({
  tool = "bash",
  input = { command: "estado" },
  output,
  error,
  metadata = {},
  imagenes,
  archivos,
}: Uso) => {
  const n = ++serie
  const time = { start: n * 1000, end: n * 1000 + n }
  const attachments = imagenes?.map((data, i) => ({
    type: "file",
    id: `adjunto_${n}_${i}`,
    messageID: `mensaje_${n}`,
    mime: "image/png",
    url: `data:image/png;base64,${data}`,
  }))
  const state = error
    ? { status: "error", input, error, metadata, time }
    : { status: "completed", input, output: output ?? "igual", title: `título ${n}`, metadata, attachments, time }
  return {
    info: { role: "assistant", id: `mensaje_${n}`, parentID: "pedido", finish: "tool-calls" },
    parts: [
      { type: "tool", id: `parte_${n}`, callID: `llamada_${n}`, tool, state },
      ...(archivos ? [{ type: "patch", files: archivos }] : []),
    ],
  } as unknown as SessionV1.WithParts
}
const persona = { info: { role: "user", id: "pedido" }, parts: [{ type: "text", text: "Hazlo" }] }
const nada = { info: { role: "assistant", id: "nada", parentID: "pedido", finish: "stop" }, parts: [] }
const aviso = {
  info: { role: "user", id: "aviso" },
  parts: [{ type: "text", synthetic: true, metadata: { [RespuestaVacia.MARCA]: "aviso" } }],
}
const historial = (...msgs: unknown[]) => [persona, ...msgs] as SessionV1.WithParts[]
const para = (...msgs: unknown[]) => CierreTurno.sinAvance(historial(...msgs))
const intercala = (usos: Uso[]) => usos.flatMap((u) => [uso(u), nada, aviso])
/** Tres veces, con un cierre vacío detrás de cada una. */
const tres = (base: Uso, campo: (n: number) => Uso) =>
  intercala([0, 1, 2].map((n) => ({ ...base, ...campo(n) }))).slice(0, -1)
const detiene = (base: Uso, campo: (n: number) => Uso) => para(...tres(base, campo)) !== undefined

const control = (id: string) => ({ lazunoxControl: { version: 2, campo: true, id: id.repeat(32) } })
const CASOS: [string, Uso, (n: number) => Uso][] = [
  ["captura", { tool: "computer_screenshot", input: {}, imagenes: ["AAA0"] }, (n) => ({ imagenes: [`AAA${n}`] })],
  [
    "clic",
    { tool: "computer_left_click", input: { x: 7, y: 9 }, imagenes: ["AAA0"] },
    (n) => ({ imagenes: [`AAA${n}`] }),
  ],
  [
    "escribir texto",
    { tool: "computer_type_text", input: { text: "hola" }, metadata: control("0") },
    (n) => ({ metadata: control(String(n)) }),
  ],
  ["comando", { metadata: { exit: 0 } }, (n) => ({ metadata: { exit: n } })],
]

describe("qué resultado es nuevo", () => {
  for (const [nombre, base, otro] of CASOS) {
    test(`${nombre}: repetir lo mismo se detiene`, () => {
      expect(detiene(base, () => ({}))).toBe(true)
      // La regla de OpenCode v2.6.7 no lo ve: para ella cualquier herramienta es salida.
      expect(RespuestaVacia.exhausted(historial(...tres(base, () => ({}))))).toBe(false)
    })
    test(`${nombre}: otro texto es avance`, () => expect(detiene(base, (n) => ({ output: `vuelta ${n}` }))).toBe(false))
    test(`${nombre}: otro resultado con el mismo texto es avance`, () => expect(detiene(base, otro)).toBe(false))
  }

  test("también el segundo adjunto, las tareas, una prueba que falla o pasar de error a acierto", () => {
    expect(detiene({}, (n) => ({ imagenes: ["AAAA", `AAA${n}`] }))).toBe(false)
    expect(detiene({}, (n) => ({ metadata: { todos: [{ content: "Uno", status: String(n) }] } }))).toBe(false)
    expect(detiene({}, (n) => ({ metadata: { verificacionesFallidas: [n] } }))).toBe(false)
    expect(detiene({}, (n) => [{ error: "igual" }, {}, { metadata: { exit: 1 } }][n])).toBe(false)
  })

  test("no lo son el orden de los argumentos, la vía de la llamada ni las rutas al azar del motor", () => {
    const args = { x: 7, y: { b: 1, a: 2 } }
    const vias: Uso[] = [
      { tool: "computer_left_click", input: args },
      { tool: "computer_left_click", input: { y: { a: 2, b: 1 }, x: 7 } },
      { tool: "mcp_call", input: { tool: "computer_left_click", arguments: args } },
    ]
    expect(detiene({}, (n) => vias[n])).toBe(true)
    expect(detiene({}, (n) => ({ output: `Todo en /tmp/s_${n}`, metadata: { outputPath: `/tmp/s_${n}` } }))).toBe(true)
  })

  const guardada = (n: number, bytes = 10): Uso => ({
    output: `[Imagen guardada en /tmp/i_${n}.png]`,
    metadata: { lazunoxBinarios: [{ path: `/tmp/i_${n}.png`, mime: "image/png", bytes }] },
  })
  test("una captura guardada con otro nombre es la misma; otra imagen u otro tamaño no", () => {
    expect(detiene({}, (n) => ({ ...guardada(n), imagenes: ["AAAA"] }))).toBe(true)
    expect(detiene({}, (n) => ({ ...guardada(n), imagenes: [`AAA${n}`] }))).toBe(false)
    expect(detiene({}, (n) => guardada(n))).toBe(true)
    expect(detiene({}, (n) => guardada(n, 10 + n))).toBe(false)
  })

  test("el aviso de acciones repetidas usa el mismo criterio", () => {
    const clic = (n: number, imagen: string) =>
      uso({ tool: "computer_left_click", input: { x: 7, y: 9 }, ...guardada(n), imagenes: [imagen] })
    expect(Bucles.avisoSinCambios([1, 2, 3].map((n) => clic(n, "AAAA")))).toBeDefined()
    expect(Bucles.avisoSinCambios([1, 2, 3].map((n) => clic(n, `AAA${n}`)))).toBeUndefined()
  })
})

describe("último recurso", () => {
  const MAX = SalidaCortada.MAX_RESCATES
  /** Tras el último margen hacen falta las tres respuestas sin avanzar de siempre. */
  const TOPE = MAX + SalidaCortada.MAX_RACHA
  /** Cuántos cierres vacíos se aguantan, o nada si nunca se detiene. */
  const aguanta = (usos: (n: number) => Uso[], vueltas = MAX * 3) => {
    const msgs = Array.from({ length: vueltas }, (_, n) => [...usos(n).map(uso), nada, aviso])
    const n = msgs.findIndex((_, i) =>
      para(
        ...msgs
          .slice(0, i + 1)
          .flat()
          .slice(0, -1),
      ),
    )
    return n < 0 ? undefined : n + 1
  }

  test("lo que cambia siempre sin que se pida nada nuevo acaba, haga lo que haga", () => {
    expect(aguanta((n) => [{ output: `hora ${n}` }])).toBe(TOPE)
    expect(aguanta((n) => [{ tool: "computer_screenshot", input: {}, imagenes: [`reloj${n}`] }])).toBe(TOPE)
    expect(aguanta(() => [{ input: { command: "sleep 5; cat estado" } }])).toBe(TOPE)
    expect(aguanta((n) => [{ archivos: [`registro-${n}`] }])).toBe(TOPE)
    // Alternar dos llamadas no dobla el margen: solo se suma la vuelta en que la segunda era nueva.
    expect(aguanta((n) => [{ input: { command: n % 2 ? "uno" : "dos" }, output: `${n}` }])).toBe(TOPE + 1)
  })

  test("consultar mucho rato sin respuestas vacías no gasta el margen", () => {
    const largo = Array.from({ length: MAX * 10 }, (_, n) => uso({ output: `${n} %` }))
    const final = [nada, aviso, uso({ output: "casi" }), nada, aviso, uso({ output: "ya" }), nada]
    expect(para(...largo, ...final)).toBeUndefined()
  })

  test("pedir algo nuevo devuelve el margen, y un error ya mostrado también", () => {
    const trabaja = (n: number) => [
      { output: `estado ${n}` },
      ...(n % 20 === 19 ? [{ input: { command: `paso ${n}` } }] : []),
    ]
    expect(aguanta(trabaja)).toBeUndefined()
    const gasta = (texto: string) => intercala(Array.from({ length: MAX }, (_, n) => ({ output: `${texto} ${n}` })))
    const error = { info: { role: "assistant", finish: "stop", error: {} }, parts: [] }
    expect(para(...gasta("a"), ...gasta("b").slice(0, -1))).toBeDefined()
    expect(para(...gasta("a"), error, ...gasta("b").slice(0, -1))).toBeUndefined()
  })
})

describe("bucle real", () => {
  const vacia = () => reply().stop().item()
  const abrir = Effect.fnUntraced(function* () {
    const { llm } = yield* useServerConfig()
    // Fuera de la carpeta del encargo: un archivo cambiado dentro ya sería avance por sí solo.
    const cuenta = path.join(os.tmpdir(), `avance-${crypto.randomUUID()}`)
    yield* Effect.addFinalizer(() => Effect.promise(() => fs.rm(cuenta, { force: true })))
    const { prompt, session } = yield* sesionConPeticion("Haz el encargo.")
    const orden = (final: string) => () =>
      reply()
        .tool("bash", {
          command: `F="$TMPDIR"/${path.basename(cuenta)}; echo x >> "$F"; N=$(grep -c x "$F"); ${final}`,
          description: "Prueba",
        })
        .item()
    const pedir = Effect.fnUntraced(function* () {
      const r = yield* prompt.prompt({ sessionID: session.id, agent: "build", parts: [{ type: "text", text: "Ya." }] })
      return {
        peticiones: yield* llm.calls,
        ejecuciones: yield* Effect.promise(() => fs.readFile(cuenta, "utf8").then((t) => t.length / 2)),
        error:
          r.info.role === "assistant" ? (r.info.error?.data as { message?: string } | undefined)?.message : undefined,
        texto: r.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).at(-1),
      }
    })
    return { llm, orden, pedir }
  })

  it.instance("el mismo comando con otro código de salida sigue hasta terminar", () =>
    Effect.gen(function* () {
      const { llm, orden, pedir } = yield* abrir()
      const prueba = orden("echo listo; exit $N")
      yield* llm.push(
        ...Array.from({ length: 6 }, () => [prueba(), vacia()]).flat(),
        reply().text("Hecho.").stop().item(),
      )
      expect(yield* pedir()).toEqual({ peticiones: 13, ejecuciones: 6, error: undefined, texto: "Hecho." })
    }),
  )

  it.instance("con el mismo código y el mismo texto se detiene a la tercera vacía", () =>
    Effect.gen(function* () {
      const { llm, orden, pedir } = yield* abrir()
      const prueba = orden("echo listo; exit 1")
      yield* llm.push(...Array.from({ length: 12 }, () => [prueba(), vacia()]).flat())
      const r = yield* pedir()
      expect(r).toMatchObject({ peticiones: 6, ejecuciones: 3 })
      expect(r.error).toContain("3 respuestas sin avanzar: 3 vacías")
    }),
  )

  it.instance(
    "un comando que siempre dice otra cosa acaba en el último recurso",
    () =>
      Effect.gen(function* () {
        const { llm, orden, pedir } = yield* abrir()
        const prueba = orden('echo "vuelta $N"')
        yield* llm.push(...Array.from({ length: 60 }, () => [prueba(), vacia()]).flat())
        const r = yield* pedir()
        const vueltas = SalidaCortada.MAX_RESCATES + SalidaCortada.MAX_RACHA
        expect(r).toMatchObject({ peticiones: vueltas * 2, ejecuciones: vueltas })
        expect(r.error).toContain("respuestas sin avanzar")
      }),
    60_000,
  )
})
