// Los pasos del agente son del pedido: insistir tras una respuesta vacía o cortada no los devuelve. Bucle real contra un proveedor HTTP falso.
import { describe, expect } from "bun:test"
import { MAX_STEPS_PROMPT } from "@opencode-ai/core/session/runner/max-steps"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { Cause, Effect, Exit, Fiber } from "effect"
import path from "path"
import { Agent } from "../../src/agent/agent"
import * as Exhaustividad from "../../src/agent/exhaustividad"
import { RespuestaVacia } from "../../src/session/respuesta-vacia"
import { Session } from "../../src/session/session"
import { SessionPrompt } from "../../src/session/prompt"
import { reply, type Item, type Reply } from "../lib/llm-server"
import { conEntorno, it, useServerConfig } from "./bucle-util"

const cierra = (r: Reply, finish_reason: string): Item => {
  const base = r.item()
  if (base.type !== "sse") throw new Error("se esperaba SSE")
  return {
    ...base,
    tail: [...base.tail, { id: "c", object: "chat.completion.chunk", choices: [{ delta: {}, finish_reason }] }],
  }
}
const vacia = () => reply().stop().item()
const corte = (texto?: string) => cierra(texto ? reply().text(texto) : reply(), "length")
const anuncio = () => reply().toolCalls().item()
const busca = (pattern = "*.nunca") => reply().tool("glob", { pattern }).item()
const dice = (texto: string) => reply().text(texto).stop().item()

const MODOS = { chat: "chat", code: "build", overdrive: "tasks" }
type Peticion = { tool_choice?: unknown; tools?: unknown[]; messages: unknown }

const abrir = Effect.fnUntraced(function* (agente: string, steps?: number, padre = false, otros: object = {}) {
  const { dir, llm } = yield* useServerConfig()
  yield* Effect.promise(async () => {
    const f = path.join(dir, "opencode.json")
    const agent = { chat: { mode: "primary" }, tasks: { mode: "primary" }, [agente]: { mode: "all", steps }, ...otros }
    await Bun.write(f, JSON.stringify({ ...(await Bun.file(f).json()), agent }))
  })
  const prompt = yield* SessionPrompt.Service
  const sessions = yield* Session.Service
  const permission = [{ permission: "*", pattern: "*", action: "allow" as const }]
  const madre = padre ? yield* sessions.create({ title: "Madre", permission }) : undefined
  const session = yield* sessions.create({ title: "Lazunox", permission, parentID: madre?.id })
  const pedir = (texto = "Haz el encargo.") =>
    prompt.prompt({ sessionID: session.id, agent: agente, parts: [{ type: "text", text: texto }] })
  const estado = Effect.fnUntraced(function* (r: SessionV1.WithParts) {
    const pedidas = (yield* llm.inputs) as Peticion[]
    return {
      eleccion: pedidas.map((p) => p.tool_choice),
      ultimos: pedidas.map((p) => JSON.stringify(p.messages).includes(JSON.stringify(MAX_STEPS_PROMPT).slice(1, 60))),
      error:
        r.info.role === "assistant" ? (r.info.error?.data as { message?: string } | undefined)?.message : undefined,
      texto: r.parts.flatMap((p) => (p.type === "text" && p.text ? [p.text] : [])).at(-1),
    }
  })
  return { llm, prompt, session, pedir, estado }
})

describe("los pasos se acumulan al insistir (bucle real)", () => {
  for (const [modo, agente] of Object.entries(MODOS))
    for (const [nombre, primera] of [
      ["vacía", vacia],
      ["cortada", corte],
    ] as const) {
      it.instance(`steps=2 y la primera ${nombre}: la segunda es la última y responde (${modo})`, () =>
        Effect.gen(function* () {
          const { llm, pedir, estado } = yield* abrir(agente, 2)
          yield* llm.push(primera(), dice("Hecho."), dice("No debería pedirse."))
          expect(yield* estado(yield* pedir())).toEqual({
            eleccion: ["auto", "none"],
            ultimos: [false, true],
            error: undefined,
            texto: "Hecho.",
          })
        }),
      )
      it.instance(`steps=2 y la primera ${nombre}: si la segunda tampoco trae nada, se dice (${modo})`, () =>
        Effect.gen(function* () {
          const { llm, pedir, estado } = yield* abrir(agente, 2)
          yield* llm.push(primera(), corte(), dice("No debería pedirse."))
          const r = yield* estado(yield* pedir())
          expect(r).toMatchObject({ eleccion: ["auto", "none"], error: RespuestaVacia.ERROR_SIN_PASOS })
        }),
      )
    }

  for (const [nombre, segunda, error] of [
    ["otra vacía", vacia, RespuestaVacia.ERROR_SIN_PASOS],
    ["una herramienta anunciada sin pedir", anuncio, RespuestaVacia.ERROR_SIN_PASOS],
    ["una llamada que ya no tocaba", busca, RespuestaVacia.ERROR_SIN_PASOS],
  ] as const)
    it.instance(`steps=2: tras el último paso, ${nombre} no genera otra petición`, () =>
      Effect.gen(function* () {
        const { llm, pedir, estado } = yield* abrir("build", 2)
        yield* llm.push(vacia(), segunda())
        expect(yield* estado(yield* pedir())).toMatchObject({ eleccion: ["auto", "none"], error })
        // Otro pedido trae sus propios pasos.
        yield* llm.push(busca("otro"), dice("Hecho."))
        const otro = yield* estado(yield* pedir("Continúa."))
        expect(otro).toMatchObject({ eleccion: ["auto", "none", "auto", "none"], error: undefined, texto: "Hecho." })
      }),
    )

  it.instance("steps=2: un texto cortado en el último paso se conserva, se explica y no genera otra petición", () =>
    Effect.gen(function* () {
      const { llm, pedir, estado } = yield* abrir("build", 2)
      yield* llm.push(vacia(), corte("Llevo la mitad del informe."))
      const r = yield* estado(yield* pedir())
      expect(r).toMatchObject({ eleccion: ["auto", "none"], error: undefined })
      expect(r.texto).toContain(RespuestaVacia.NOTA_SIN_PASOS)
      yield* llm.push(dice("Aquí está el resto."))
      yield* pedir("Continúa.")
      expect(JSON.stringify((yield* llm.inputs).at(-1))).toContain("Llevo la mitad del informe.")
    }),
  )

  it.instance("con pasos de sobra, varias respuestas sin nada separadas por trabajo gastan cada una el suyo", () =>
    Effect.gen(function* () {
      const { llm, pedir, estado } = yield* abrir("build", 6)
      yield* llm.push(busca("a"), vacia(), busca("b"), corte(), busca("c"), dice("Hecho."), dice("No."))
      const r = yield* estado(yield* pedir())
      expect(r.eleccion).toEqual(["auto", "auto", "auto", "auto", "auto", "none"])
      expect(r.texto).toBe("Hecho.")
    }),
  )

  it.instance("sin límite de pasos nada cambia: dos respuestas sin nada y termina con herramientas", () =>
    Effect.gen(function* () {
      const { llm, pedir, estado } = yield* abrir("build")
      yield* llm.push(vacia(), corte(), busca(), dice("Hecho."))
      const r = yield* estado(yield* pedir())
      expect(r).toMatchObject({ eleccion: ["auto", "auto", "auto", "auto"], texto: "Hecho.", error: undefined })
    }),
  )

  it.instance("con el último paso sin restringir, una herramienta se atiende como antes", () =>
    conEntorno("LAZUNOX_ULTIMO_PASO_SIN_HERRAMIENTAS", "0", () =>
      Effect.gen(function* () {
        const { llm, pedir, estado } = yield* abrir("build", 2)
        yield* llm.push(vacia(), busca(), dice("Hecho."))
        const r = yield* estado(yield* pedir())
        expect(r).toMatchObject({ eleccion: ["auto", "auto", "auto"], texto: "Hecho.", error: undefined })
      }),
    ),
  )

  // Adaptado de OpenCode v2.6.7, packages/core/test/session-runner.test.ts (MIT): «resets the configured step allowance when steering
  // input promotes».
  it.instance("lo que la persona pide a mitad del trabajo trae sus propios pasos", () =>
    Effect.gen(function* () {
      const { llm, prompt, session, pedir, estado } = yield* abrir("build", 2)
      const paso = Promise.withResolvers<void>()
      yield* llm.push(
        reply().wait(paso.promise).tool("glob", { pattern: "a" }),
        busca("b"),
        dice("Hecho."),
        dice("No."),
      )
      const fibra = yield* pedir().pipe(Effect.forkChild)
      yield* llm.wait(1)
      const parts = [{ type: "text" as const, text: "Cambia de rumbo." }]
      yield* prompt.prompt({ sessionID: session.id, agent: "build", noReply: true, parts })
      paso.resolve()
      const r = yield* estado(yield* Fiber.join(fibra))
      expect(r).toMatchObject({ eleccion: ["auto", "auto", "none"], error: undefined, texto: "Hecho." })
    }),
  )

  it.instance("Detener en el último paso no pide nada más", () =>
    Effect.gen(function* () {
      const { llm, prompt, session, pedir } = yield* abrir("build", 2)
      yield* llm.push(vacia(), reply().hang().item(), dice("No debería pedirse."))
      const fibra = yield* pedir().pipe(Effect.forkChild)
      yield* llm.wait(2)
      yield* prompt.cancel(session.id)
      const fin = yield* Fiber.await(fibra)
      if (Exit.isFailure(fin)) expect(Cause.hasInterruptsOnly(fin.cause)).toBe(true)
      yield* Effect.sleep("200 millis")
      expect(yield* llm.calls).toBe(2)
    }),
  )
})

describe("explore (bucle real)", () => {
  const explorar = Effect.fnUntraced(function* (nivel: Exhaustividad.Nivel | undefined, steps: number | undefined) {
    const abierta = yield* abrir("explore", steps, true)
    expect((yield* (yield* Agent.Service).get("explore"))?.steps).toBe(steps)
    if (nivel) Exhaustividad.fijar(abierta.session.id, nivel)
    yield* Effect.addFinalizer(() => Effect.sync(() => Exhaustividad.olvidar(abierta.session.id)))
    return abierta
  })

  it.instance("alternando respuestas sin nada se detiene a la tercera", () =>
    Effect.gen(function* () {
      const { llm, pedir, estado } = yield* explorar(undefined, undefined)
      yield* llm.push(...Array.from({ length: 12 }, () => [vacia(), anuncio(), corte()]).flat())
      const r = yield* estado(yield* pedir())
      expect(r.eleccion).toHaveLength(3)
      expect(r.error).toContain("3 respuestas sin avanzar")
    }),
  )

  it.instance("el nivel «rápida» son seis pasos contando las vacías, no seis más por cada una", () =>
    Effect.gen(function* () {
      const { llm, pedir, estado } = yield* explorar("rapida", undefined)
      yield* llm.push(
        ...Array.from({ length: 12 }, (_, n) => (n % 2 ? vacia() : busca(`${n}`))),
        dice("No debería pedirse."),
      )
      const r = yield* estado(yield* pedir())
      expect(r.eleccion).toEqual(["auto", "auto", "auto", "auto", "auto", "none"])
      expect(r.error).toBe(RespuestaVacia.ERROR_SIN_PASOS)
    }),
  )

  it.instance("manda el tope propio si es menor, y busca, se recupera y entrega", () =>
    Effect.gen(function* () {
      const { llm, pedir, estado } = yield* explorar("a_fondo", 4)
      yield* llm.push(busca("a"), vacia(), busca("b"), dice("Está en a.ts."), dice("No."))
      const r = yield* estado(yield* pedir())
      expect(r).toMatchObject({ eleccion: ["auto", "auto", "auto", "none"], error: undefined, texto: "Está en a.ts." })
    }),
  )

  it.instance("un informe cortado en el último paso se entrega, sin error que lo tire", () =>
    Effect.gen(function* () {
      const { llm, pedir, estado } = yield* explorar(undefined, 2)
      yield* llm.push(vacia(), corte("Encontré tres archivos."), dice("No debería pedirse."))
      const r = yield* estado(yield* pedir())
      expect(r).toMatchObject({ eleccion: ["auto", "none"], error: undefined, texto: "Encontré tres archivos." })
    }),
  )

  it.instance("quien lo lanzó recibe el informe cortado y sabe que está incompleto", () =>
    Effect.gen(function* () {
      const { llm, pedir, estado } = yield* abrir("build", undefined, false, { explore: { steps: 2 } })
      const encargo = { description: "Busca", prompt: "Busca los archivos.", subagent_type: "explore" }
      yield* llm.push(reply().tool("task", encargo).item(), vacia(), corte("Encontré tres archivos."), dice("Hecho."))
      const r = yield* estado(yield* pedir())
      expect(r).toMatchObject({ eleccion: ["auto", "auto", "none", "auto"], error: undefined, texto: "Hecho." })
      const recibido = JSON.stringify((yield* llm.inputs).at(-1))
      expect(recibido).toContain("Encontré tres archivos.")
      expect(recibido).toContain("[PARCIAL:")
    }),
  )
})
