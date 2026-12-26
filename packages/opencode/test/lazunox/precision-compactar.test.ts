import { describe, expect } from "bun:test"
import { rm } from "fs/promises"
import path from "path"
import { Effect, Fiber } from "effect"
import { SessionCompaction } from "../../src/session/compaction"
import { SessionPrompt } from "../../src/session/prompt"
import type { SessionID } from "../../src/session/schema"
import { Session } from "../../src/session/session"
import { raw, reply } from "../lib/llm-server"
import { conEntorno, it, proveedor, sesionConPeticion, todasLasPartes, useServerConfig } from "./bucle-util"

// Un lote puede llenar la ventana. El resumen llega entonces antes que la petición que debía llevar el aviso de precisión.

const NOTA = "Precisión en Math."
const LLENO = { input: 95_000, output: 50 }
const RESUMEN = "## Objective\n- guardar el cálculo\n\n## Next Move\n1. seguir"
const MALA = "Math.floor(precioSecreto * (1 - rebaja / 100))"
const BUENA = "Math.floor(precioSecreto * (100 - rebaja) / 100)"
const fn = (nombre: string, expr: string) => `export function ${nombre}(precioSecreto, rebaja) {\n  return ${expr}\n}\n`
const TODO = [{ permission: "*", pattern: "*", action: "allow" as const }]

type Entrada = Record<string, unknown>
const veces = (input: Entrada, marca: string) => JSON.stringify(input.messages).split(marca).length - 1
const notas = (inputs: Entrada[]) => inputs.map((input) => veces(input, NOTA))
const esResumen = (input: Entrada) =>
  /Create a new anchored summary|<prior-summary>/.test(JSON.stringify(input.messages))
const resumen = () => reply().text(RESUMEN).stop()
const CONDICION = "si la fórmula sigue en el archivo"
/** El proveedor corta por contexto cuando la herramienta de la respuesta ya terminó. */
const cortada = (respuesta: ReturnType<typeof reply>) => {
  const item = respuesta.item()
  if (item.type !== "sse") throw new Error("se esperaba una respuesta en flujo")
  const error = { type: "error", error: { code: "context_length_exceeded" } }
  return raw({
    head: [...item.head, ...item.tail],
    wait: Bun.sleep(3000),
    tail: [{ error: { message: JSON.stringify(error) } }],
  })
}
const fin = () => reply().text("Hecho.").stop()

const caso = (nombre: string, fx: (c: Contexto) => Effect.Effect<void, unknown, any>, compaction = {}) =>
  it.instance(nombre, () =>
    // Sin el aviso de cierre, que añade peticiones ajenas a lo que se prueba.
    conEntorno("LAZUNOX_COMPROBACION", "0", () => preparar(compaction).pipe(Effect.flatMap(fx))),
  )
type Contexto = Effect.Success<ReturnType<typeof preparar>>
const preparar = Effect.fn("test.preparar")(function* (compaction: object) {
  const { dir, llm } = yield* useServerConfig()
  yield* Effect.promise(() =>
    Bun.write(path.join(dir, "opencode.json"), JSON.stringify({ ...proveedor(llm.url), compaction })),
  )
  const { prompt, sessions, session } = yield* sesionConPeticion("guarda el cálculo")
  const archivo = (nombre: string) => path.join(dir, nombre)
  return {
    dir,
    llm,
    prompt,
    sessions,
    session,
    archivo,
    write: (expr: string, nombre = "calc.js") =>
      reply().tool("write", { filePath: archivo(nombre), content: fn("precio", expr) }),
    buscar: () => reply().tool("glob", { pattern: "*.js" }),
    correr: (id: SessionID = session.id) => prompt.loop({ sessionID: id }),
    pedir: (text: string) =>
      prompt.prompt({ sessionID: session.id, agent: "build", noReply: true, parts: [{ type: "text", text }] }),
    /** Deja el resumen a medias, hace algo y lo termina. */
    duranteResumen: Effect.fnUntraced(function* (peticiones: number, algo: Effect.Effect<unknown, any, any>) {
      const paso = Promise.withResolvers<void>()
      yield* llm.hold(RESUMEN, paso.promise)
      yield* llm.push(fin())
      const fibra = yield* prompt.loop({ sessionID: session.id }).pipe(Effect.forkChild)
      yield* llm.wait(peticiones)
      yield* algo
      paso.resolve()
      yield* Fiber.join(fibra)
    }),
  }
})

describe("aviso de precisión que un resumen dejó sin entregar", () => {
  caso("sale una vez en la primera petición, sin petición extra, sin guardarse y sin texto del proyecto", (c) =>
    Effect.gen(function* () {
      yield* c.llm.push(c.write(MALA).usage(LLENO), resumen(), c.buscar(), fin())
      yield* c.correr()
      const inputs = yield* c.llm.inputs
      expect(inputs.map(esResumen)).toEqual([false, true, false, false])
      expect(notas(inputs)).toEqual([0, 0, 1, 0])
      const aviso = JSON.stringify(inputs[2]!.messages).match(
        /<system-reminder>\\nSobre la última edición.*?<\/system-reminder>/,
      )![0]
      expect(aviso).toContain(NOTA + "floor")
      expect(aviso).not.toMatch(/precioSecreto|rebaja|calc/)
      expect(aviso.length).toBeLessThan(500)
      expect(JSON.stringify(yield* c.sessions.messages({ sessionID: c.session.id }))).not.toContain(NOTA)
    }),
  )

  caso("edit con dos fórmulas: un aviso que cuenta la otra", (c) =>
    Effect.gen(function* () {
      yield* Effect.promise(() => Bun.write(c.archivo("calc.js"), "inicio()\n"))
      yield* c.llm.push(
        c.buscar(),
        reply().tool("read", { filePath: c.archivo("calc.js") }),
        reply()
          .tool("edit", {
            filePath: c.archivo("calc.js"),
            oldString: "inicio()\n",
            newString: fn("uno", MALA) + fn("dos", "Math.ceil(precioSecreto * 0.07)"),
          })
          .usage(LLENO),
        resumen(),
        fin(),
      )
      yield* c.correr()
      const inputs = yield* c.llm.inputs
      expect(notas(inputs)).toEqual([0, 0, 0, 0, 1])
      expect(veces(inputs[4]!, "otras fórmulas con diferencias: 1.")).toBe(1)
    }),
  )

  caso("ya entregado: el resumen posterior no lo repite", (c) =>
    Effect.gen(function* () {
      yield* c.llm.push(c.write(MALA), c.buscar().usage(LLENO), resumen(), fin())
      yield* c.correr()
      expect(notas(yield* c.llm.inputs)).toEqual([0, 1, 0, 0])
    }),
  )

  caso("ya entregado: reescribir el archivo y resumir tampoco lo repite", (c) =>
    Effect.gen(function* () {
      yield* c.llm.push(
        c.write(MALA),
        reply()
          .tool("write", { filePath: c.archivo("calc.js"), content: fn("precio", MALA) + "export const n = 2\n" })
          .usage(LLENO),
        resumen(),
        fin(),
      )
      yield* c.correr()
      expect(notas(yield* c.llm.inputs)).toEqual([0, 1, 0, 0])
    }),
  )

  caso("entregado tras el resumen: reescribir el archivo no lo repite", (c) =>
    Effect.gen(function* () {
      yield* c.llm.push(
        c.write(MALA).usage(LLENO),
        resumen(),
        reply().tool("write", {
          filePath: c.archivo("calc.js"),
          content: fn("precio", MALA) + "export const n = 2\n",
        }),
        fin(),
      )
      yield* c.correr()
      expect(notas(yield* c.llm.inputs)).toEqual([0, 0, 1, 0])
    }),
  )

  caso("fórmula corregida en el mismo lote: nada", (c) =>
    Effect.gen(function* () {
      const filePath = c.archivo("calc.js")
      yield* c.llm.push(
        reply()
          .toolAt(0, "write", { filePath, content: fn("precio", MALA) })
          .toolAt(1, "edit", { filePath, oldString: MALA, newString: BUENA })
          .usage(LLENO),
        resumen(),
        fin(),
      )
      yield* c.correr()
      expect(yield* Effect.promise(() => Bun.file(filePath).text())).toContain(BUENA)
      expect(notas(yield* c.llm.inputs)).toEqual([0, 0, 0])
    }),
  )

  // Límite aceptado: comprobarlo exigiría leer el disco, sin permiso ni tope y con riesgo de bloquear el turno (enlaces, FIFO).
  // La sesión no ejecuta nada entre el lote y la entrega, así que solo pasa con cambios hechos por fuera. Por eso el texto es condicional.
  for (const [nombre, cambiar] of [
    ["corregida", (ruta: string) => Bun.write(ruta, fn("precio", BUENA))],
    ["borrada con su archivo", (ruta: string) => rm(ruta)],
  ] as const)
    caso(`fórmula ${nombre} por fuera mientras se resumía: aviso condicional, una vez`, (c) =>
      Effect.gen(function* () {
        yield* c.llm.push(c.write(MALA).usage(LLENO))
        yield* c.duranteResumen(
          2,
          Effect.promise(async () => void (await cambiar(c.archivo("calc.js")))),
        )
        const inputs = yield* c.llm.inputs
        expect(notas(inputs)).toEqual([0, 0, 1])
        expect(veces(inputs[2]!, CONDICION)).toBe(1)
      }),
    )

  caso("una de dos corregida por fuera mientras se resumía: aviso condicional con lo que tenía el lote", (c) =>
    Effect.gen(function* () {
      const otra = fn("dos", "Math.ceil(precioSecreto * 0.07)")
      const filePath = c.archivo("calc.js")
      yield* c.llm.push(
        reply()
          .tool("write", { filePath, content: fn("precio", MALA) + otra })
          .usage(LLENO),
      )
      yield* c.duranteResumen(
        2,
        Effect.promise(() => Bun.write(filePath, fn("precio", BUENA) + otra)),
      )
      const inputs = yield* c.llm.inputs
      expect(notas(inputs)).toEqual([0, 0, 1])
      expect(veces(inputs[2]!, CONDICION)).toBe(1)
      expect(veces(inputs[2]!, "otras fórmulas con diferencias: 1.")).toBe(1)
    }),
  )

  caso("ruta sustituida por un FIFO en el lote: el turno termina y no se abre", (c) =>
    Effect.gen(function* () {
      const ruta = c.archivo("calc.js")
      yield* c.llm.push(
        reply()
          .toolAt(0, "write", { filePath: ruta, content: fn("precio", MALA) })
          .toolAt(1, "bash", {
            command: `while [ ! -s '${ruta}' ]; do sleep 0.05; done; sleep 0.3; mv '${ruta}' '${ruta}.bak'; mkfifo '${ruta}'`,
            description: "Sustituir",
          })
          .usage(LLENO),
        resumen(),
        fin(),
      )
      yield* c.correr().pipe(Effect.timeout("20 seconds"))
      expect(notas(yield* c.llm.inputs)).toEqual([0, 0, 1])
    }),
  )

  caso("respuesta cortada por tamaño que ya leyó el aviso: no se repite", (c) =>
    Effect.gen(function* () {
      yield* c.llm.push(c.write(MALA), cortada(c.buscar()), resumen(), fin())
      yield* c.correr()
      expect(notas(yield* c.llm.inputs)).toEqual([0, 1, 0, 0])
    }),
  )

  caso("respuesta cortada por tamaño que corrige la fórmula: nada más", (c) =>
    Effect.gen(function* () {
      const filePath = c.archivo("calc.js")
      yield* c.llm.push(
        c.write(MALA),
        cortada(reply().tool("edit", { filePath, oldString: MALA, newString: BUENA })),
        resumen(),
        fin(),
      )
      yield* c.correr()
      expect(yield* Effect.promise(() => Bun.file(filePath).text())).toContain(BUENA)
      expect(notas(yield* c.llm.inputs)).toEqual([0, 1, 0, 0])
    }),
  )

  caso("fórmula nueva escrita en la respuesta cortada: se avisa una vez", (c) =>
    Effect.gen(function* () {
      yield* c.llm.push(c.buscar(), cortada(c.write(MALA)), resumen(), c.buscar(), fin())
      yield* c.correr()
      expect(notas(yield* c.llm.inputs)).toEqual([0, 0, 0, 1, 0])
    }),
  )

  caso("reformateada mientras se resumía: avisa", (c) =>
    Effect.gen(function* () {
      yield* c.llm.push(c.write(MALA).usage(LLENO))
      const texto = fn("precio", "Math.floor(\n    precioSecreto * (1 - rebaja / 100),\n  );")
      yield* c.duranteResumen(
        2,
        Effect.promise(() => Bun.write(c.archivo("calc.js"), texto)),
      )
      expect(notas(yield* c.llm.inputs)).toEqual([0, 0, 1])
    }),
  )

  caso("edición rechazada por permiso: nada", (c) =>
    Effect.gen(function* () {
      yield* c.sessions.setPermission({
        sessionID: c.session.id,
        permission: [...TODO, { permission: "edit", pattern: "*", action: "deny" }],
      })
      yield* c.llm.push(c.write(MALA).usage(LLENO), resumen(), fin())
      yield* c.correr()
      const inputs = yield* c.llm.inputs
      expect(inputs.some(esResumen)).toBe(true)
      expect(notas(inputs).every((n) => n === 0)).toBe(true)
    }),
  )

  caso("turno detenido mientras se resumía: ni al reanudar ni en el pedido siguiente", (c) =>
    Effect.gen(function* () {
      yield* c.llm.push(c.write(MALA).usage(LLENO))
      yield* c.llm.hang
      const fibra = yield* c.correr().pipe(Effect.forkChild)
      yield* c.llm.wait(2)
      yield* c.prompt.cancel(c.session.id)
      yield* Fiber.await(fibra)
      yield* c.llm.push(resumen(), fin(), fin())
      yield* c.correr()
      yield* c.pedir("explica qué falta")
      yield* c.llm.push(fin(), fin())
      yield* c.correr()
      const inputs = yield* c.llm.inputs
      expect(inputs.length).toBeGreaterThan(3)
      expect(notas(inputs).every((n) => n === 0)).toBe(true)
    }),
  )

  caso("otro pedido mientras se resumía: nada", (c) =>
    Effect.gen(function* () {
      yield* c.llm.push(c.write(MALA).usage(LLENO))
      yield* c.duranteResumen(2, c.pedir("mejor cuéntame qué hora es"))
      const inputs = yield* c.llm.inputs
      expect(veces(inputs[2]!, "qué hora es")).toBeGreaterThan(0)
      expect(notas(inputs).every((n) => n === 0)).toBe(true)
    }),
  )

  caso("dos resúmenes seguidos: el aviso de una petición rechazada por tamaño sigue pendiente", (c) =>
    Effect.gen(function* () {
      yield* c.llm.push(c.write(MALA))
      yield* c.llm.error(413, { error: { message: "request entity too large" } })
      yield* c.llm.push(resumen())
      yield* c.llm.error(413, { error: { message: "request entity too large" } })
      yield* c.llm.push(resumen(), c.buscar(), fin())
      yield* c.correr()
      const inputs = yield* c.llm.inputs
      expect(inputs.map(esResumen)).toEqual([false, false, true, false, true, false, false])
      expect(notas(inputs)).toEqual([0, 1, 0, 1, 0, 1, 0])
    }),
  )

  caso("dos resúmenes con trabajo en medio: una vez", (c) =>
    Effect.gen(function* () {
      yield* c.llm.push(
        c.write(MALA).usage(LLENO),
        resumen(),
        c.buscar().usage(LLENO),
        resumen(),
        reply().tool("glob", { pattern: "*.md" }),
        fin(),
      )
      yield* c.correr()
      expect(notas(yield* c.llm.inputs)).toEqual([0, 0, 1, 0, 0, 0])
    }),
  )

  caso("resumen degradado: también sale una vez", (c) =>
    Effect.gen(function* () {
      yield* c.llm.push(c.write(MALA).usage(LLENO))
      yield* c.llm.text("")
      yield* c.llm.text("")
      yield* c.llm.push(c.buscar(), fin())
      yield* c.correr()
      expect(notas(yield* c.llm.inputs)).toEqual([0, 0, 0, 1, 0])
    }),
  )

  caso("resumen pedido a mano después del turno: nada, ni en el pedido siguiente", (c) =>
    Effect.gen(function* () {
      const compaction = yield* SessionCompaction.Service
      yield* c.llm.push(c.write(MALA), fin())
      yield* c.correr()
      const antes = (yield* c.llm.inputs).length
      yield* c.llm.push(resumen())
      yield* compaction.create({
        sessionID: c.session.id,
        agent: "build",
        model: { providerID: "test" as never, modelID: "test-model" as never },
        auto: false,
      })
      yield* c.correr()
      yield* c.pedir("sigue")
      yield* c.llm.push(fin())
      yield* c.correr()
      const inputs = yield* c.llm.inputs
      expect(inputs.length).toBeGreaterThan(antes + 1)
      expect(notas(inputs.slice(antes)).every((n) => n === 0)).toBe(true)
    }),
  )

  caso(
    "el resumen conserva a la vista el resultado editado: un solo aviso",
    (c) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => Bun.write(c.archivo("largo.txt"), "palabra suelta\n".repeat(1500)))
        yield* c.llm.push(
          reply().tool("read", { filePath: c.archivo("largo.txt") }),
          c.write(MALA).usage(LLENO),
          resumen(),
          c.buscar(),
          fin(),
        )
        yield* c.correr()
        const inputs = yield* c.llm.inputs
        expect(inputs.map(esResumen)).toEqual([false, false, true, false, false])
        const visibles = (inputs[3]!.messages as { role: string }[]).filter((m) => m.role === "tool")
        expect(visibles).toHaveLength(1)
        expect(notas(inputs)).toEqual([0, 0, 0, 1, 0])
      }),
    { preserve_recent_tokens: 2000 },
  )
})

describe("ayudante compactado tras editar", () => {
  const crearAyudante = Effect.fnUntraced(function* (c: Contexto) {
    const hija = yield* c.sessions.create({ parentID: c.session.id, title: "Hija", permission: TODO })
    yield* c.prompt.prompt({
      sessionID: hija.id,
      agent: "general",
      noReply: true,
      parts: [{ type: "text", text: "guarda el cálculo" }],
    })
    return hija
  })

  for (const conFallo of [true, false])
    caso(`el ayudante recuerda la fórmula ${conFallo ? "del lote con fallo" : "tras veinte pasos"}`, (c) =>
      Effect.gen(function* () {
        const hija = yield* crearAyudante(c)
        const filePath = c.archivo("calc.js")
        const primera = reply().toolAt(0, "write", { filePath, content: fn("precio", MALA) })
        if (conFallo) primera.toolAt(1, "bash", { command: "node --test ausente.test.mjs", description: "Prueba" })
        const intermedias = conFallo
          ? []
          : Array.from({ length: 20 }, (_, i) => reply().tool("glob", { pattern: `${i}*.js` }))
        const cambiar = (expr: string, n: number) =>
          reply().tool("write", { filePath, content: fn("precio", expr) + `export const n = ${n}\n` })
        yield* c.llm.push(
          primera,
          ...intermedias,
          cambiar(MALA, 1).usage(LLENO),
          resumen(),
          cambiar(MALA, 2),
          cambiar(BUENA, 3),
          cambiar(MALA, 4),
          fin(),
        )
        yield* c.correr(hija.id)
        const inputs = yield* c.llm.inputs
        expect(notas(inputs)).toEqual([0, 1, ...intermedias.map(() => 0), 0, 0, 0, 0, 1])
        expect(JSON.stringify(inputs)).not.toContain("terminó con código")
      }),
    )

  caso("el ayudante recuerda el aviso del resumen al insistir tras una respuesta vacía", (c) =>
    Effect.gen(function* () {
      const hija = yield* crearAyudante(c)
      const filePath = c.archivo("calc.js")
      const content = fn("precio", MALA) + "export const n = 2\n"
      yield* c.llm.push(
        c.write(MALA).usage(LLENO),
        resumen(),
        reply().stop(),
        reply().tool("write", { filePath, content }),
        fin(),
      )
      yield* c.correr(hija.id)
      expect(yield* Effect.promise(() => Bun.file(filePath).text())).toContain("export const n = 2")
      expect(notas(yield* c.llm.inputs)).toEqual([0, 0, 1, 0, 0])
    }),
  )

  caso("un pedido nuevo citado tras el resumen permite volver a avisar al ayudante", (c) =>
    Effect.gen(function* () {
      const hija = yield* crearAyudante(c)
      const pedido = "añade otra constante"
      const paso = Promise.withResolvers<void>()
      yield* c.llm.push(
        c.write(MALA),
        reply().stop(),
        fin().wait(paso.promise).usage(LLENO),
        resumen(),
        reply().tool("write", { filePath: c.archivo("calc.js"), content: fn("precio", MALA) + "export const n = 2\n" }),
        fin(),
      )
      const fibra = yield* c.correr(hija.id).pipe(Effect.forkChild)
      yield* c.llm.wait(3)
      yield* c.prompt.prompt({
        sessionID: hija.id,
        agent: "general",
        noReply: true,
        parts: [{ type: "text", text: pedido }],
      })
      paso.resolve()
      yield* Fiber.join(fibra)
      const inputs = yield* c.llm.inputs
      expect(inputs.map(esResumen)).toEqual([false, false, false, true, false, false])
      // El asistente conserva una cita histórica. Solo la continuación lo pide como instrucción nueva.
      const mensajes = inputs[4]!.messages as { role: string; content: unknown }[]
      const conPedido = mensajes.filter((m) => JSON.stringify(m).includes(pedido))
      expect(conPedido.map((m) => m.role)).toEqual(["assistant", "user"])
      expect(veces(inputs[4]!, pedido)).toBe(2)
      expect(JSON.stringify(conPedido[0]!.content)).toContain("Citas de la persona")
      expect(JSON.stringify(conPedido[1]!.content)).toContain("pedido nuevo de la persona")
      expect(notas(inputs)).toEqual([0, 1, 0, 0, 0, 1])
    }),
  )

  caso("el ayudante recibe tras el resumen el aviso rechazado por tamaño y no lo repite", (c) =>
    Effect.gen(function* () {
      const hija = yield* crearAyudante(c)
      yield* c.llm.push(c.write(MALA))
      yield* c.llm.error(413, { error: { message: "request entity too large" } })
      yield* c.llm.push(
        resumen(),
        reply().tool("write", { filePath: c.archivo("calc.js"), content: fn("precio", MALA) + "export const n = 2\n" }),
        fin(),
      )
      yield* c.correr(hija.id)
      const inputs = yield* c.llm.inputs
      expect(inputs.map(esResumen)).toEqual([false, false, true, false, false])
      expect(notas(inputs)).toEqual([0, 1, 0, 1, 0])
    }),
  )

  caso("un segundo resumen no olvida lo ya avisado", (c) =>
    Effect.gen(function* () {
      const hija = yield* crearAyudante(c)
      const reescribir = (expr: string, n: number) =>
        reply().tool("write", {
          filePath: c.archivo("calc.js"),
          content: fn("precio", expr) + `export const n = ${n}\n`,
        })
      yield* c.llm.push(
        c.write(MALA).usage(LLENO),
        resumen(),
        c.buscar().usage(LLENO),
        resumen(),
        reescribir(MALA, 2),
        reescribir(BUENA, 3),
        reescribir(MALA, 4),
        fin(),
      )
      yield* c.correr(hija.id)
      // Reescribir la misma fórmula calla; quitarla y volver a ponerla avisa otra vez.
      expect(notas(yield* c.llm.inputs)).toEqual([0, 0, 1, 0, 0, 0, 0, 1])
    }),
  )

  for (const [nombre, agent, extra, esperado] of [
    ["general", "general", [], [0, 0, 1, 0, 0]],
    [
      "con marca de modo plan",
      "general",
      [{ permission: "lazunox_modo_plan", pattern: "*", action: "allow" as const }],
      [],
    ],
  ] as const)
    caso(`${nombre}: ${esperado.length ? "solo la precisión, una vez" : "nada"}`, (c) =>
      Effect.gen(function* () {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const hija = yield* sessions.create({ parentID: c.session.id, title: "Hija", permission: [...TODO, ...extra] })
        yield* prompt.prompt({
          sessionID: hija.id,
          agent,
          noReply: true,
          parts: [{ type: "text", text: "guarda el cálculo" }],
        })
        yield* c.llm.push(
          c.write(MALA).usage(LLENO),
          resumen(),
          reply().tool("write", {
            filePath: c.archivo("calc.js"),
            content: fn("precio", MALA) + "export const n = 2\n",
          }),
          reply().tool("bash", { command: "node --test ausente.test.mjs", description: "Prueba ausente" }).usage(LLENO),
          resumen(),
          fin(),
        )
        yield* c.correr(hija.id)
        const inputs = yield* c.llm.inputs
        expect(inputs).toHaveLength(6)
        expect(notas(inputs)).toEqual(esperado.length ? [...esperado, 0] : [0, 0, 0, 0, 0, 0])
        expect(JSON.stringify(inputs)).not.toMatch(
          /una comprobación terminó con código|La comprobación terminó con código/,
        )
        expect(JSON.stringify((yield* todasLasPartes(hija.id)).partes)).not.toContain(NOTA)
      }),
    )
})

describe("aviso de comprobación fallida que un resumen dejó sin entregar", () => {
  const DIRECTO = "La comprobación terminó con código"
  const DIFERIDO = "Una comprobación del último paso antes del resumen terminó con código"
  const prueba = () => reply().tool("bash", { command: "node --test ausente.test.mjs", description: "Prueba" })
  const fallos = (inputs: Entrada[]) => inputs.map((input) => veces(input, DIRECTO) + veces(input, DIFERIDO))

  caso("sale una vez en la primera petición, sin petición extra y sin guardarse", (c) =>
    Effect.gen(function* () {
      yield* c.llm.push(prueba().usage(LLENO), resumen(), c.buscar(), fin())
      yield* c.correr()
      const inputs = yield* c.llm.inputs
      expect(inputs.map(esResumen)).toEqual([false, true, false, false])
      expect(fallos(inputs)).toEqual([0, 0, 1, 0])
      expect(JSON.stringify(yield* c.sessions.messages({ sessionID: c.session.id }))).not.toContain(DIFERIDO)
    }),
  )

  caso("tiene prioridad sobre la precisión del mismo lote", (c) =>
    Effect.gen(function* () {
      yield* c.llm.push(
        reply()
          .toolAt(0, "write", { filePath: c.archivo("calc.js"), content: fn("precio", MALA) })
          .toolAt(1, "bash", { command: "node --test ausente.test.mjs", description: "Prueba" })
          .usage(LLENO),
        resumen(),
        fin(),
      )
      yield* c.correr()
      const inputs = yield* c.llm.inputs
      expect(fallos(inputs)).toEqual([0, 0, 1])
      expect(notas(inputs)).toEqual([0, 0, 0])
    }),
  )

  caso("ya entregado, o comando que no es una comprobación: nada", (c) =>
    Effect.gen(function* () {
      yield* c.llm.push(
        prueba(),
        c.buscar().usage(LLENO),
        resumen(),
        reply().tool("bash", { command: "ls no-existe", description: "Listar" }).usage(LLENO),
        resumen(),
        fin(),
      )
      yield* c.correr()
      expect(fallos(yield* c.llm.inputs)).toEqual([0, 1, 0, 0, 0, 0])
    }),
  )

  caso("otro pedido mientras se resumía: nada", (c) =>
    Effect.gen(function* () {
      yield* c.llm.push(prueba().usage(LLENO))
      yield* c.duranteResumen(2, c.pedir("mejor cuéntame qué hora es"))
      expect(fallos(yield* c.llm.inputs).every((n) => n === 0)).toBe(true)
    }),
  )

  caso("la prueba pasa en una respuesta cortada por tamaño: no se avisa del fallo viejo", (c) =>
    Effect.gen(function* () {
      const uno = () => reply().tool("bash", { command: "node --test uno.test.mjs", description: "Prueba" })
      yield* Effect.promise(() =>
        Bun.write(
          c.archivo("uno.test.mjs"),
          'import { test } from "node:test"\nimport fs from "node:fs"\ntest("x", () => {\n  if (!fs.existsSync("ok")) throw new Error("falta")\n})\n',
        ),
      )
      yield* c.llm.push(
        uno(),
        reply().tool("write", { filePath: c.archivo("ok"), content: "1" }),
        cortada(uno()),
        resumen(),
        fin(),
      )
      yield* c.correr()
      const partes = (yield* c.sessions.messages({ sessionID: c.session.id })).flatMap((m) => m.parts)
      const codigos = partes.flatMap((p) =>
        p.type === "tool" && p.tool === "bash" && p.state.status === "completed" ? [p.state.metadata.exit] : [],
      )
      expect(codigos).toEqual([1, 0])
      expect(fallos(yield* c.llm.inputs)).toEqual([0, 1, 0, 0, 0])
    }),
  )

  caso("la respuesta que leyó el fallo se corta al repetir la prueba con éxito: no se repite", (c) =>
    Effect.gen(function* () {
      const uno = () => reply().tool("bash", { command: "node --test uno.test.mjs", description: "Prueba" })
      yield* Effect.promise(() =>
        Bun.write(
          c.archivo("uno.test.mjs"),
          // Falla la primera vez y pasa la segunda.
          'import { test } from "node:test"\nimport fs from "node:fs"\ntest("x", () => {\n  if (fs.existsSync("ok")) return\n  fs.writeFileSync("ok", "1")\n  throw new Error("falta")\n})\n',
        ),
      )
      yield* c.llm.push(uno(), cortada(uno()), resumen(), fin())
      yield* c.correr()
      expect(fallos(yield* c.llm.inputs)).toEqual([0, 1, 0, 0])
    }),
  )
})
