// Respuestas seguidas que no avanzan, mezcladas entre sí o con acciones repetidas. Cada clase tenía su cuenta y las demás la borraban: al
// alternarlas, el turno no terminaba nunca. Bucle real contra un proveedor HTTP falso.
import { describe, expect, test } from "bun:test"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { Cause, Effect, Exit, Fiber } from "effect"
import fs from "fs/promises"
import path from "path"
import { Bucles } from "../../src/session/bucles"
import { CierreTurno } from "../../src/session/cierre-turno"
import { RespuestaVacia } from "../../src/session/respuesta-vacia"
import * as SalidaCortada from "../../src/session/salida-cortada"
import { reply, type Item, type Reply } from "../lib/llm-server"
import { it, sesionConPeticion, todasLasPartes, useServerConfig } from "./bucle-util"

/** Cualquier cierre que no trae el arnés: `finish_reason` tal cual. */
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
const anuncio = (texto?: string) => (texto ? reply().text(texto) : reply()).toolCalls().item()
const usa = (tool: string, input: object) => reply().tool(tool, input).item()
const busca = () => usa("glob", { pattern: "*.nunca" })
const anota = (dir: string, n: number) =>
  usa("bash", { command: `echo ${n} >> ${JSON.stringify(path.join(dir, "notas.txt"))}`, description: "Anota" })
const dice = (texto: string) => reply().text(texto).stop().item()
const repite = (veces: number, ...pasos: (() => Item)[]) =>
  Array.from({ length: veces }, () => pasos.map((paso) => paso())).flat()

const MODOS = { chat: "chat", code: "build", overdrive: "tasks" }

const abrir = Effect.fnUntraced(function* (agente = "build") {
  const { dir, llm } = yield* useServerConfig()
  yield* Effect.promise(async () => {
    const f = path.join(dir, "opencode.json")
    await Bun.write(
      f,
      JSON.stringify({
        ...(await Bun.file(f).json()),
        agent: { chat: { mode: "primary" }, tasks: { mode: "primary" } },
      }),
    )
  })
  const { prompt, session } = yield* sesionConPeticion("Haz el encargo.")
  const pedir = (texto: string) =>
    prompt.prompt({ sessionID: session.id, agent: agente, parts: [{ type: "text", text: texto }] })
  const estado = Effect.fnUntraced(function* (r: SessionV1.WithParts) {
    return {
      peticiones: yield* llm.calls,
      error:
        r.info.role === "assistant" ? (r.info.error?.data as { message?: string } | undefined)?.message : undefined,
      texto: r.parts.flatMap((p) => (p.type === "text" && p.text ? [p.text] : [])).at(-1),
      notas: yield* Effect.promise(() => fs.readFile(path.join(dir, "notas.txt"), "utf8").catch(() => "")),
    }
  })
  return { dir, llm, prompt, session, pedir, estado }
})

const mezclas: [string, () => Item[], number][] = [
  ["cierre vacío y herramienta anunciada sin pedir", () => repite(12, vacia, anuncio), 3],
  ["cierre vacío y corte vacío", () => repite(12, vacia, corte), 3],
  ["corte vacío y herramienta anunciada sin pedir", () => repite(12, corte, anuncio), 3],
  ["las tres clases por turnos", () => repite(8, vacia, corte, anuncio), 3],
  // La primera búsqueda sí es nueva. Después, ni las búsquedas iguales ni los cierres vacíos aportan nada.
  ["la misma búsqueda y un cierre vacío", () => repite(12, busca, vacia), 6],
  ["un cierre vacío y la misma búsqueda", () => repite(12, vacia, busca), 7],
  ["la misma búsqueda y las tres clases", () => repite(5, busca, vacia, busca, corte, busca, anuncio), 6],
]

describe("qué cuenta como avance", () => {
  const con = (finish: string, parts: object[] = [], info: object = {}) =>
    ({ info: { role: "assistant", finish, ...info }, parts }) as unknown as SessionV1.WithParts
  const persona = { info: { role: "user" }, parts: [{ type: "text", text: "Hola" }] } as unknown as SessionV1.WithParts
  const aviso = (...notas: object[]) =>
    ({
      info: { role: "user" },
      parts: [{ type: "text", synthetic: true, metadata: { [RespuestaVacia.MARCA]: "aviso" } }, ...notas],
    }) as unknown as SessionV1.WithParts
  const usada = (tool: string, input: object, output: string, metadata: object = {}) =>
    con("tool-calls", [{ type: "tool", tool, state: { status: "completed", input, output, metadata } }])
  const nada = con("stop")
  const entre = (medio: () => SessionV1.WithParts) =>
    CierreTurno.sinAvance([persona, usada("glob", { pattern: "*" }, "a.txt"), nada, medio(), nada, medio(), nada])

  test("repetir una acción con el mismo resultado no borra la cuenta", () => {
    expect(entre(() => usada("glob", { pattern: "*" }, "a.txt"))).toContain("3 vacías")
    expect(entre(() => usada("invalid", {}, "argumentos"))).toContain("sin avanzar")
  })

  test("sí la borran otro resultado, un archivo, un cambio en la carpeta y esperar a alguien", () => {
    const salidas = ["b.txt", "c.txt"]
    expect(entre(() => usada("glob", { pattern: "*" }, salidas.pop()!))).toBeUndefined()
    expect(entre(() => con("tool-calls", [{ type: "tool", tool: "x", state: {} }, { type: "file" }]))).toBeUndefined()
    const cambio = [
      { type: "tool", tool: "x", state: {} },
      { type: "patch", files: ["a.txt"] },
    ]
    expect(entre(() => con("tool-calls", cambio))).toBeUndefined()
    expect(entre(() => usada("question", {}, "Sí"))).toBeUndefined()
    expect(entre(() => usada("shell_wait", { shell_id: "1" }, "Sigue en marcha"))).toBeUndefined()
  })

  test("un pedido nuevo, un error ya mostrado o un resumen empiezan otra cuenta; una nota del motor en el aviso no", () => {
    expect(
      CierreTurno.sinAvance([
        persona,
        nada,
        aviso(),
        con("tool-calls"),
        aviso({ type: "text", synthetic: true }),
        nada,
      ]),
    ).toBeDefined()
    expect(CierreTurno.sinAvance([persona, nada, nada, persona, nada])).toBeUndefined()
    expect(CierreTurno.sinAvance([persona, nada, nada, con("stop", [], { error: {} }), nada])).toBeUndefined()
    expect(CierreTurno.sinAvance([persona, nada, nada, con("stop", [], { summary: true }), nada])).toBeUndefined()
  })
})

describe("respuestas seguidas sin avance (bucle real)", () => {
  for (const [modo, agente] of Object.entries(MODOS))
    for (const [nombre, guion, peticiones] of mezclas)
      it.instance(`${nombre}: se detiene y lo dice (${modo})`, () =>
        Effect.gen(function* () {
          const { llm, pedir, estado } = yield* abrir(agente)
          yield* llm.push(...guion())
          const r = yield* estado(yield* pedir("Empieza."))
          expect(r.peticiones).toBe(peticiones)
          expect(r.error).toContain("3 respuestas sin avanzar")
        }),
      )

  it.instance("el error cuenta lo que pasó y otro pedido empieza de nuevo", () =>
    Effect.gen(function* () {
      const { llm, pedir, estado } = yield* abrir()
      yield* llm.push(vacia(), corte(), vacia())
      expect((yield* estado(yield* pedir("Empieza."))).error).toContain("2 vacías y 1 cortada por el límite de salida")
      yield* llm.push(anuncio(), vacia(), dice("Hecho."))
      const r = yield* estado(yield* pedir("Continúa."))
      expect(r).toMatchObject({ peticiones: 6, texto: "Hecho.", error: undefined })
    }),
  )

  it.instance("un cierre vacío no borra la cuenta de acciones idénticas: se avisa y se corta igual", () =>
    Effect.gen(function* () {
      const { llm, pedir, estado } = yield* abrir()
      yield* llm.push(...repite(7, busca), vacia(), ...repite(7, busca), vacia(), ...repite(16, busca))
      const r = yield* estado(yield* pedir("Empieza."))
      expect(r.error).toBe(Bucles.ERROR_INSISTE)
      expect(r.peticiones).toBe(18)
      const avisadas = (yield* llm.inputs).filter((x) =>
        JSON.stringify(x.messages).includes("Se repiten las mismas acciones"),
      )
      expect(avisadas).toHaveLength(15)
    }),
  )

  it.instance("tampoco la de cambios que fallan", () =>
    Effect.gen(function* () {
      const { dir, llm, pedir, estado } = yield* abrir()
      yield* Effect.promise(() => fs.writeFile(path.join(dir, "a.txt"), "uno\n"))
      const falla = (n: number) =>
        usa("edit", { filePath: path.join(dir, "a.txt"), oldString: `no está ${n}`, newString: "dos" })
      yield* llm.push(...Array.from({ length: 24 }, (_, n) => (n % 4 === 3 ? vacia() : falla(n))))
      const r = yield* estado(yield* pedir("Empieza."))
      expect(r.error).toBe(Bucles.ERROR_ATASCADO)
      expect(r.peticiones).toBe(10)
    }),
  )

  it.instance("las entregas de texto cortadas conservan su tope aunque se cuelen cierres vacíos", () =>
    Effect.gen(function* () {
      const { llm, pedir, estado } = yield* abrir()
      yield* llm.push(
        ...Array.from({ length: 20 }, (_, n) => [corte(`Apartado número ${n} terminado.`), vacia()]).flat(),
      )
      const r = yield* estado(yield* pedir("Empieza."))
      expect(r.error).toBe(SalidaCortada.ERROR_ENTREGAS)
      expect(r.peticiones).toBe(SalidaCortada.MAX_ENTREGAS * 2 - 1)
    }),
  )
})

describe("lo que avanza o se recupera sigue (bucle real)", () => {
  for (const [modo, agente] of Object.entries(MODOS)) {
    it.instance(`trabajo real entre respuestas vacías de las tres clases: termina y no repite nada (${modo})`, () =>
      Effect.gen(function* () {
        const { dir, llm, pedir, estado } = yield* abrir(agente)
        const huecos = [vacia, corte, anuncio]
        yield* llm.push(
          ...Array.from({ length: 9 }, (_, n) => [anota(dir, n), huecos[n % 3](), huecos[(n + 1) % 3]()]).flat(),
          dice("Hecho."),
        )
        const r = yield* estado(yield* pedir("Empieza."))
        expect(r).toMatchObject({ peticiones: 28, error: undefined, texto: "Hecho." })
        expect(r.notas).toBe("0\n1\n2\n3\n4\n5\n6\n7\n8\n")
      }),
    )
    it.instance(`una alternancia corta se recupera (${modo})`, () =>
      Effect.gen(function* () {
        const { dir, llm, pedir, estado } = yield* abrir(agente)
        yield* llm.push(vacia(), anuncio(), anota(dir, 1), corte(), vacia(), dice("Hecho."))
        const r = yield* estado(yield* pedir("Empieza."))
        expect(r).toMatchObject({ peticiones: 6, error: undefined, texto: "Hecho.", notas: "1\n" })
      }),
    )
  }

  it.instance("la misma orden con otro resultado es avance", () =>
    Effect.gen(function* () {
      const { dir, llm, pedir, estado } = yield* abrir()
      yield* Effect.promise(() => fs.writeFile(path.join(dir, "cola.txt"), "a\nb\nc\nd\ne\n"))
      const siguiente = () =>
        usa("bash", { command: "head -1 cola.txt; sed 1d cola.txt > resto; mv resto cola.txt", description: "Saca" })
      yield* llm.push(...repite(5, siguiente, vacia), dice("Hecho."))
      const r = yield* estado(yield* pedir("Empieza."))
      expect(r).toMatchObject({ peticiones: 11, error: undefined, texto: "Hecho." })
    }),
  )

  it.instance("intentos distintos que fallan, con vacías en medio, no se cortan", () =>
    Effect.gen(function* () {
      const { dir, llm, pedir, estado } = yield* abrir()
      const lee = (n: number) => usa("read", { filePath: path.join(dir, `no-existe-${n}.txt`) })
      yield* llm.push(...Array.from({ length: 6 }, (_, n) => [lee(n), vacia()]).flat(), dice("No está."))
      const r = yield* estado(yield* pedir("Empieza."))
      expect(r).toMatchObject({ peticiones: 13, error: undefined, texto: "No está." })
    }),
  )

  it.instance("tras Detener a mitad de la recuperación no se pide nada más", () =>
    Effect.gen(function* () {
      const { dir, llm, prompt, session, pedir } = yield* abrir()
      yield* llm.push(anota(dir, 1), vacia(), anuncio(), reply().hang().item(), ...repite(5, vacia))
      const fibra = yield* pedir("Empieza.").pipe(Effect.forkChild)
      yield* llm.wait(4)
      yield* prompt.cancel(session.id)
      const fin = yield* Fiber.await(fibra)
      if (Exit.isFailure(fin)) expect(Cause.hasInterruptsOnly(fin.cause)).toBe(true)
      yield* Effect.sleep("200 millis")
      expect(yield* llm.calls).toBe(4)
      expect(yield* Effect.promise(() => fs.readFile(path.join(dir, "notas.txt"), "utf8"))).toBe("1\n")
      const { msgs } = yield* todasLasPartes(session.id)
      expect(msgs.at(-1)!.info).toMatchObject({ role: "assistant", error: { name: "MessageAbortedError" } })
    }),
  )
})
