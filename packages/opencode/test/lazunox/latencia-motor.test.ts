// Lazunox: medición optativa y local de cada intento de llamada al modelo (util/latencia-motor.ts). El bucle real de la sesión contra el
// proveedor HTTP falso, el WebSocket real contra un servidor local, y las garantías del archivo. Sin red externa.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createOpenAI } from "@ai-sdk/openai"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { streamText, wrapLanguageModel } from "ai"
import { Effect, Exit, Fiber } from "effect"
import { WebSocketServer } from "ws"
import { LLMAISDK } from "../../src/session/llm/ai-sdk"
import { OpenAIWebSocketPool } from "../../src/plugin/openai/ws-pool"
import { SessionPrompt } from "../../src/session/prompt"
import { Session } from "../../src/session/session"
import { LatenciaMotor } from "../../src/util/latencia-motor"
import { TestInstance } from "../fixture/fixture"
import { httpError, reply, TestLLMServer } from "../lib/llm-server"
import { pollWithTimeout } from "../lib/effect"
import { Provider } from "../../src/provider/provider"
import { conEntorno, it } from "./bucle-util"

let dir: string
let archivo: string
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "lzx-latencia-motor-"))
  archivo = path.join(dir, "medicion.jsonl")
})
afterEach(() => {
  LatenciaMotor.iniciar("")
  rmSync(dir, { recursive: true, force: true })
})

type Linea = Record<string, string | number> & { hito: string; t: number }
const leer = (): Linea[] =>
  existsSync(archivo)
    ? readFileSync(archivo, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : []
const lineas = Effect.promise(async () => {
  await LatenciaMotor.terminar()
  return leer()
})
const hitos = (filas: Linea[]) => filas.map((f) => f.hito)
const deIntento = (filas: Linea[], vuelta: number, intento: number) =>
  filas.filter((f) => f.vuelta === vuelta && f.intento === intento)

const modelo = (id: string) => ({
  id,
  name: id,
  tool_call: true,
  release_date: "2025-01-01",
  limit: { context: 100000, output: 10000 },
  cost: { input: 0, output: 0 },
  options: {},
})

/** Los gratuitos de `opencode` SIN tocar su configuración: lo que saldría a su dirección pública va al proveedor falso local. */
const opencodeLocal = Effect.fn("test.opencodeLocal")(function* () {
  const llm = yield* TestLLMServer
  const real = globalThis.fetch
  const urls: string[] = []
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const local = async (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input)
        if (url.startsWith("http://127.0.0.1")) return real(input, init)
        // Las tareas de fondo del motor también usan `fetch`: se bloquean y no cuentan como llamadas al modelo.
        if (!url.startsWith("https://opencode.ai/zen/v1/")) throw new Error("red externa no permitida en esta prueba")
        urls.push(url)
        return real(url.replace("https://opencode.ai/zen/v1", llm.url), init)
      }
      globalThis.fetch = Object.assign(local, { preconnect: real.preconnect })
    }),
    () => Effect.sync(() => void (globalThis.fetch = real)),
  )
  return { llm, urls }
})

/** Proveedores con id público servidos por el proveedor falso local, y uno propio de la persona. */
const configurar = Effect.fn("test.configurar")(function* () {
  const { directory } = yield* TestInstance
  const llm = yield* TestLLMServer
  const fs = yield* FSUtil.Service
  const base = {
    env: [],
    npm: "@ai-sdk/openai-compatible",
    options: { apiKey: "clave-sembrada-123", baseURL: llm.url },
  }
  yield* fs.writeWithDirs(
    path.join(directory, "opencode.json"),
    JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      provider: {
        deepseek: {
          ...base,
          name: "DeepSeek",
          models: {
            "deepseek-prueba": { ...modelo("deepseek-prueba"), variants: { high: { reasoningEffort: "high" } } },
          },
        },
        "empresa-sembrada": { ...base, name: "Empresa", models: { "modelo-sembrado": modelo("modelo-sembrado") } },
      },
    }),
  )
  return { llm, directory }
})

const ref = (providerID = "deepseek", modelID = "deepseek-prueba") => ({
  providerID: ProviderV2.ID.make(providerID),
  modelID: ModelV2.ID.make(modelID),
})
const gratis = ref("opencode", "deepseek-v4-flash-free")
const sesion = Effect.fn("test.sesion")(function* (title?: string) {
  const prompt = yield* SessionPrompt.Service
  const sessions = yield* Session.Service
  const chat = yield* sessions.create({
    ...(title ? { title } : {}),
    permission: [{ permission: "*", pattern: "*", action: "allow" }],
  })
  const pedir = (texto: string, model = ref(), variant?: string) =>
    prompt.prompt({ sessionID: chat.id, agent: "build", model, variant, parts: [{ type: "text", text: texto }] })
  return { prompt, chat, pedir }
})

describe("latencia del motor (bucle real, proveedor falso)", () => {
  it.instance("turno normal: una línea por hito, en orden, y el título no se cuela", () =>
    Effect.gen(function* () {
      const { llm, urls } = yield* opencodeLocal()
      expect(LatenciaMotor.iniciar(archivo)).toBe(true)
      const { pedir } = yield* sesion() // sin título: el motor pide uno en paralelo
      yield* llm.push(reply().reason("pienso").text("hola").stop())
      const antes = Date.now()
      // Un pedido largo: los breves sirven de título sin llamar al modelo.
      yield* pedir("explica con detalle este asunto y compara varias alternativas ".repeat(5), gratis, "high")
      yield* llm.wait(2).pipe(Effect.timeout("10 seconds"))
      expect(urls).toHaveLength(2)
      const filas = yield* lineas
      expect(hitos(filas)).toEqual([
        "inicio_intento",
        "peticion",
        "salida",
        "cabeceras",
        "primer_razonamiento",
        "primer_texto",
        "fin_intento",
      ])
      expect(filas[0]).toEqual({
        v: 1,
        origen: "motor",
        proceso: expect.stringMatching(/^[0-9a-f]{6}$/),
        t: expect.any(Number),
        hito: "inicio_intento",
        sesion: 1,
        turno: 1,
        vuelta: 1,
        intento: 1,
        papel: "principal",
        proveedor: "opencode",
        modelo: "deepseek-v4-flash-free",
        variante: "high",
      } as never)
      expect(filas[2]).toMatchObject({ n: 1, transporte: "http" })
      expect(filas[3]).toMatchObject({ n: 1, estado: 200 })
      expect(filas.at(-1)).toMatchObject({ resultado: "bien", motivo: "stop" })
      expect(filas.at(-1)).not.toHaveProperty("servicio") // el proveedor no la devolvió
      const tiempos = filas.map((f) => f.t)
      expect(tiempos).toEqual([...tiempos].sort((a, b) => a - b))
      expect(tiempos[0]).toBeGreaterThanOrEqual(antes)
    }),
  )

  it.instance("la salida y las cabeceras son las de la red: el servidor lento separa cabeceras de primer texto", () =>
    Effect.gen(function* () {
      const { llm } = yield* configurar()
      LatenciaMotor.iniciar(archivo)
      const { pedir } = yield* sesion("Fija")
      // La espera empieza cuando el servidor ya mandó las cabeceras.
      const espera = { then: (listo: () => void) => setTimeout(listo, 400) } as unknown as PromiseLike<unknown>
      yield* llm.push(reply().wait(espera).text("tarde").stop())
      yield* pedir("hola")
      const filas = yield* lineas
      const t = (hito: string) => filas.find((f) => f.hito === hito)!.t
      expect(t("primer_texto") - t("cabeceras")).toBeGreaterThanOrEqual(300)
    }),
  )

  it.instance("reintento tras un 503: dos intentos de la misma vuelta", () =>
    Effect.gen(function* () {
      const { llm } = yield* configurar()
      LatenciaMotor.iniciar(archivo)
      const { pedir } = yield* sesion("Fija")
      yield* llm.push(
        httpError(503, { error: { message: "caido" } }, { "retry-after-ms": "1" }),
        reply().text("ya").stop(),
      )
      yield* pedir("hola")
      const filas = yield* lineas
      expect(deIntento(filas, 1, 1).map((f) => [f.hito, f.estado ?? f.resultado])).toEqual([
        ["inicio_intento", undefined],
        ["peticion", undefined],
        ["salida", undefined],
        ["cabeceras", 503],
        ["fin_intento", "error"],
      ] as never)
      expect(deIntento(filas, 1, 2).map((f) => [f.hito, f.estado ?? f.resultado])).toEqual([
        ["inicio_intento", undefined],
        ["peticion", undefined],
        ["salida", undefined],
        ["cabeceras", 200],
        ["primer_texto", undefined],
        ["fin_intento", "bien"],
      ] as never)
      expect(new Set(filas.map((f) => `${f.sesion}/${f.turno}/${f.vuelta}`))).toEqual(new Set(["1/1/1"]))
    }),
  )

  it.instance(
    "respaldo: cada intento lleva el modelo que de verdad se usó y solo la variante que ese modelo aplica",
    () =>
      conEntorno("OPENCODE_CONFIG_CONTENT", JSON.stringify({ respaldo: { modelos: ["opencode/big-pickle"] } }), () =>
        Effect.gen(function* () {
          const { llm } = yield* opencodeLocal()
          LatenciaMotor.iniciar(archivo)
          const { pedir } = yield* sesion("Fija")
          yield* llm.push(
            httpError(429, { error: { message: "You exceeded your current quota", type: "insufficient_quota" } }),
            reply().text("respaldo").stop(),
          )
          const r = yield* pedir("hola", gratis, "high")
          expect(r.info).toMatchObject({ providerID: "opencode", modelID: "big-pickle" })
          const inicios = (yield* lineas).filter((f) => f.hito === "inicio_intento")
          expect(inicios).toHaveLength(2)
          expect(inicios[0]).toMatchObject({
            vuelta: 1,
            intento: 1,
            modelo: "deepseek-v4-flash-free",
            variante: "high",
          })
          expect(inicios[1]).toMatchObject({ vuelta: 1, intento: 2, proveedor: "opencode", modelo: "big-pickle" })
          expect(inicios[1]).not.toHaveProperty("variante")
        }),
      ),
  )

  it.instance("herramienta y segunda vuelta; el turno siguiente cuenta aparte", () =>
    Effect.gen(function* () {
      const { llm, directory } = yield* configurar()
      LatenciaMotor.iniciar(archivo)
      const { pedir } = yield* sesion("Fija")
      const nota = path.join(directory, "nota.txt")
      writeFileSync(nota, "contenido")
      yield* llm.push(
        reply()
          .toolAt(0, "read", { filePath: nota })
          .toolAt(1, "glob", { pattern: "*.txt" })
          .toolAt(2, "bash", { command: "true", description: "nada" }),
        reply().text("leído").stop(),
        reply().text("otro").stop(),
      )
      yield* pedir("lee la nota")
      yield* pedir("otra cosa")
      const filas = yield* lineas
      const uno = filas.filter((f) => f.turno === 1)
      expect(hitos(deIntento(uno, 1, 1))).toEqual([
        "inicio_intento",
        "peticion",
        "salida",
        "cabeceras",
        "primera_herramienta",
        "fin_intento",
      ])
      // Cuántas herramientas pidió la respuesta y cuántas solo leen. Sin herramientas, los campos no aparecen.
      expect(deIntento(uno, 1, 1).at(-1)).toMatchObject({
        resultado: "bien",
        motivo: "tool-calls",
        llamadas: 3,
        lecturas: 2,
        delegadas: 0,
        lecturas_mcp: 0,
      })
      expect(hitos(deIntento(uno, 2, 1))).toContain("primer_texto")
      expect(deIntento(uno, 2, 1).at(-1)).not.toHaveProperty("llamadas")
      expect(filas.filter((f) => f.turno === 2 && f.hito === "inicio_intento")).toMatchObject([
        { vuelta: 1, intento: 1 },
      ])
    }),
  )

  it.instance("cancelar a mitad: el intento termina como cancelado y no aparece nada después", () =>
    Effect.gen(function* () {
      const { llm } = yield* configurar()
      LatenciaMotor.iniciar(archivo)
      const { prompt, chat, pedir } = yield* sesion("Fija")
      yield* llm.push(reply().text("a medias").hang())
      const fibra = yield* pedir("hola").pipe(Effect.forkChild)
      yield* pollWithTimeout(
        lineas.pipe(Effect.map((f) => (hitos(f).includes("primer_texto") ? true : undefined))),
        "no llegó el primer texto",
      )
      yield* prompt.cancel(chat.id)
      expect(Exit.isSuccess(yield* Fiber.await(fibra))).toBe(true)
      const filas = yield* lineas
      expect(filas.at(-1)).toMatchObject({ hito: "fin_intento", resultado: "cancelado" })
      expect(filas.at(-1)).not.toHaveProperty("motivo")
      expect(filas.filter((f) => f.hito === "fin_intento")).toHaveLength(1)
    }),
  )

  it.instance("cancelar antes de las cabeceras: hay salida y no hay cabeceras inventadas", () =>
    Effect.gen(function* () {
      yield* configurar()
      const colgado = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) })
      yield* Effect.addFinalizer(() => Effect.promise(() => colgado.stop(true)))
      const { directory } = yield* TestInstance
      const config = path.join(directory, "opencode.json")
      const llm = yield* TestLLMServer
      writeFileSync(config, readFileSync(config, "utf8").replaceAll(llm.url, `http://127.0.0.1:${colgado.port}/v1`))
      LatenciaMotor.iniciar(archivo)
      const { prompt, chat, pedir } = yield* sesion("Fija")
      const fibra = yield* pedir("hola").pipe(Effect.forkChild)
      yield* pollWithTimeout(
        lineas.pipe(Effect.map((f) => (hitos(f).includes("salida") ? true : undefined))),
        "no salió la petición",
      )
      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fibra)
      const filas = yield* lineas
      expect(hitos(filas)).toEqual(["inicio_intento", "peticion", "salida", "fin_intento"])
      expect(filas.at(-1)).toMatchObject({ resultado: "cancelado" })
    }),
  )

  it.instance("apagada: el turno va igual y no se crea ningún archivo", () =>
    Effect.gen(function* () {
      const { llm } = yield* configurar()
      expect(LatenciaMotor.iniciar("")).toBe(false)
      const { pedir } = yield* sesion("Fija")
      yield* llm.push(reply().text("hola").stop())
      yield* pedir("hola")
      expect(existsSync(archivo)).toBe(false)
      expect(LatenciaMotor.red(fetch)).toBe(fetch)
      expect(LatenciaMotor.capas(undefined)).toEqual([])
    }),
  )

  it.instance("nada privado llega al archivo", () =>
    Effect.gen(function* () {
      const { llm, directory } = yield* configurar()
      LatenciaMotor.iniciar(archivo)
      const { chat, pedir } = yield* sesion("Titulo sembrado")
      const secreto = path.join(directory, "ruta-sembrada.txt")
      writeFileSync(secreto, "contenido sembrado")
      yield* llm.push(
        reply().reason("razon sembrada").text("texto sembrado").tool("read", { filePath: secreto }),
        httpError(503, { error: { message: "error sembrado" } }, { "retry-after-ms": "1" }),
        reply().text("respuesta sembrada").stop(),
      )
      const r = yield* pedir("pedido sembrado", ref("empresa-sembrada", "modelo-sembrado"))
      const filas = yield* lineas
      expect(filas.filter((f) => f.hito === "inicio_intento")).toHaveLength(3)
      expect(filas[0]).toMatchObject({ proveedor: "otro", modelo: "otro" })
      const crudo = readFileSync(archivo, "utf8")
      expect(crudo).not.toMatch(/sembrad|127\.0\.0\.1|localhost|http:|read"/i)
      for (const privado of [chat.id, r.info.id, directory, path.basename(directory), "ses_", "msg_"])
        expect(crudo).not.toContain(privado)
      const claves = new Set(filas.flatMap((f) => Object.keys(f)))
      expect([...claves].sort()).toEqual(
        // prettier-ignore
        ["delegadas", "estado", "hito", "intento", "lecturas", "lecturas_mcp", "llamadas", "modelo", "motivo", "n", "origen", "papel", "proceso", "proveedor", "resultado", "sesion", "t", "transporte", "turno", "v", "vuelta"],
      )
    }),
  )

  if (process.platform !== "win32")
    it.instance("si no se puede escribir, el turno termina igual", () =>
      Effect.gen(function* () {
        const { llm } = yield* configurar()
        writeFileSync(archivo, "")
        expect(LatenciaMotor.iniciar(archivo)).toBe(true)
        chmodSync(archivo, 0o400)
        const { pedir } = yield* sesion("Fija")
        yield* llm.push(reply().text("llega").stop())
        const r = yield* pedir("hola")
        yield* lineas
        expect(r.parts.some((p) => p.type === "text" && p.text === "llega")).toBe(true)
        expect(statSync(archivo).size).toBe(0)
      }),
    )
})

// ---------------------------------------------------------------- WebSocket real (servidor local) con el SDK real
const publico = {
  id: "gpt-5.5",
  providerID: "openai",
  release_date: "2026-01-01",
  api: { id: "gpt-5.5", npm: "@ai-sdk/openai", url: "" },
}
const abrir = (extra: { parentSessionID?: string; model?: object; summary?: boolean; variant?: string } = {}) =>
  LatenciaMotor.abrir(
    {
      sessionID: "ses_x",
      parentSessionID: extra.parentSessionID,
      user: { id: "msg_u", model: { variant: extra.variant } } as never,
      model: conCatalogo({ ...publico, ...extra.model }),
    },
    { id: "msg_a", summary: extra.summary } as never,
  )

/** Pasa el modelo por la misma comprobación que hace el motor al cargar los proveedores, contra un catálogo con un solo modelo. */
const conCatalogo = (model: typeof publico) => {
  LatenciaMotor.acreditar(
    { [model.providerID]: { options: {}, models: { [model.id]: model } } } as never,
    { openai: { options: {}, models: { "gpt-5.5": publico } } } as never,
  )
  return model as never
}

const eventosWS = (servicio?: string) => {
  const response = { id: "r", created_at: 1, model: "gpt-5.5" }
  return [
    // Lo pedido y lo devuelto al empezar no cuentan: vale la clase final.
    { type: "response.created", response: { ...response, service_tier: "auto" } },
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "m" } },
    { type: "response.output_text.delta", item_id: "m", delta: "hola" },
    { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "m" } },
    {
      type: "response.completed",
      response: {
        ...response,
        ...(servicio ? { service_tier: servicio } : {}),
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
  ]
}

async function llamarOpenAI(url: string, red: ReturnType<typeof OpenAIWebSocketPool.createWebSocketFetch>) {
  const intento = abrir()
  const result = streamText({
    model: wrapLanguageModel({
      model: createOpenAI({ apiKey: "x", baseURL: url, fetch: red as never })("gpt-5.5"),
      middleware: LatenciaMotor.capas(intento),
    }),
    prompt: "hola",
    maxRetries: 0,
    headers: { "session-id": "s" },
    providerOptions: { openai: { serviceTier: "flex" } },
    onError: () => {},
  })
  const estado = LLMAISDK.adapterState()
  const exit = await Effect.runPromiseExit(
    Effect.promise(async () => {
      for await (const parte of result.fullStream)
        for (const e of (await Effect.runPromise(LLMAISDK.toLLMEvents(estado, parte) as never)) as never[])
          intento?.evento(e)
    }),
  )
  intento?.fin(exit)
  await LatenciaMotor.terminar()
}

// Catálogo público (el de las pruebas del repositorio) y proveedores cargados por el motor de verdad, con la configuración mezclada.
describe("latencia del motor (nombre del modelo)", () => {
  const nombres = Effect.fn("test.nombres")(function* (config: object, pares: [string, string][]) {
    const { directory } = yield* TestInstance
    writeFileSync(path.join(directory, "opencode.json"), JSON.stringify(config))
    LatenciaMotor.iniciar(archivo)
    const provider = yield* Provider.Service
    for (const [p, m] of pares) {
      const model = yield* provider.getModel(ProviderV2.ID.make(p), ModelV2.ID.make(m))
      LatenciaMotor.abrir({ sessionID: "s", user: { id: "u", model: {} } as never, model }, { id: "a" } as never)
    }
    const filas = yield* lineas
    expect(filas).toHaveLength(pares.length)
    expect(readFileSync(archivo, "utf8")).not.toMatch(/interno|sembrad/)
    return filas.map((f) => f.modelo)
  })
  const clave = { apiKey: "x" }

  it.instance("público sin tocar: sale su nombre, también con solo una clave", () =>
    Effect.gen(function* () {
      expect(
        yield* nombres({ provider: { groq: { options: clave }, openai: { options: clave } } }, [
          ["opencode", "big-pickle"],
          ["groq", "llama-3.1-8b-instant"],
          ["openai", "gpt-5.4"],
        ]),
      ).toEqual(["big-pickle", "llama-3.1-8b-instant", "gpt-5.4"])
    }),
  )

  it.instance("Azure: ni el despliegue con fecha escrita a mano ni un nombre público en un recurso propio", () =>
    Effect.gen(function* () {
      const azure = {
        options: { ...clave, resourceName: "recurso-sembrado" },
        models: { "proyecto-interno-ejemplo": { release_date: "2026-01-01" } },
      }
      expect(
        yield* nombres({ provider: { azure } }, [
          ["azure", "proyecto-interno-ejemplo"],
          ["azure", "codex-mini"],
        ]),
      ).toEqual(["otro", "otro"])
    }),
  )

  it.instance("nombre público en un proveedor con dirección propia", () =>
    Effect.gen(function* () {
      const propio = { ...clave, baseURL: "http://127.0.0.1:1/interno" }
      expect(
        yield* nombres(
          { provider: { groq: { options: propio }, deepseek: { api: "http://127.0.0.1:1/interno", options: clave } } },
          [
            ["groq", "llama-3.1-8b-instant"],
            ["deepseek", "deepseek-chat"],
          ],
        ),
      ).toEqual(["otro", "otro"])
    }),
  )

  it.instance("nombre público que apunta a otro id, alias propio y modelo nuevo con fecha", () =>
    Effect.gen(function* () {
      const models = {
        "llama-3.1-8b-instant": { id: "despliegue-interno" },
        "alias-interno": { id: "llama-3.3-70b-versatile" },
        "nuevo-interno": { release_date: "2026-01-01" },
      }
      expect(
        yield* nombres({ provider: { groq: { options: clave, models } } }, [
          ["groq", "llama-3.1-8b-instant"],
          ["groq", "alias-interno"],
          ["groq", "nuevo-interno"],
          ["groq", "llama-3.3-70b-versatile"], // este no lo tocó nadie
        ]),
      ).toEqual(["otro", "otro", "otro", "llama-3.3-70b-versatile"])
    }),
  )

  it.instance("una dirección puesta en el entorno del SDK tampoco acredita", () =>
    conEntorno("OPENAI_BASE_URL", "http://127.0.0.1:1/interno", () =>
      Effect.gen(function* () {
        expect(yield* nombres({ provider: { openai: { options: clave } } }, [["openai", "gpt-5.4"]])).toEqual(["otro"])
      }),
    ),
  )
})

describe("latencia del motor (WebSocket)", () => {
  test("salida al enviar por el socket, primer evento, y la clase de servicio devuelta (no la pedida)", async () => {
    const servidor = new WebSocketServer({ port: 0, host: "127.0.0.1" })
    await new Promise((r) => servidor.once("listening", r))
    let recibido = 0
    servidor.on("connection", (s) =>
      s.on("message", () => {
        recibido = Date.now()
        for (const e of eventosWS("priority")) s.send(JSON.stringify(e))
      }),
    )
    const red = OpenAIWebSocketPool.createWebSocketFetch()
    try {
      LatenciaMotor.iniciar(archivo)
      await llamarOpenAI(`http://127.0.0.1:${(servidor.address() as { port: number }).port}/v1`, red)
      const filas = leer()
      expect(hitos(filas)).toEqual(["inicio_intento", "salida", "primer_evento", "primer_texto", "fin_intento"])
      expect(filas[1]).toMatchObject({ n: 1, transporte: "websocket" })
      expect(filas[1]!.t).toBeLessThanOrEqual(recibido)
      expect(filas[2]).toMatchObject({ n: 1 })
      expect(filas[2]).not.toHaveProperty("estado")
      expect(filas.at(-1)).toMatchObject({ resultado: "bien", servicio: "priority" })
    } finally {
      red.close()
      servidor.close()
    }
  })

  test("si el WebSocket no abre y se usa HTTP, solo se anota el transporte que se usó", async () => {
    const servidor = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) =>
        req.headers.get("upgrade")
          ? new Response("no", { status: 400 })
          : new Response(
              eventosWS()
                .map((e) => `data: ${JSON.stringify(e)}\n\n`)
                .join(""),
              { headers: { "content-type": "text/event-stream" } },
            ),
    })
    LatenciaMotor.iniciar(archivo)
    const red = OpenAIWebSocketPool.createWebSocketFetch({ streamRetries: 0, httpFetch: LatenciaMotor.red(fetch) })
    try {
      await llamarOpenAI(`http://127.0.0.1:${servidor.port}/v1`, red)
      const filas = leer()
      expect(hitos(filas)).toEqual(["inicio_intento", "salida", "cabeceras", "primer_texto", "fin_intento"])
      expect(filas[1]).toMatchObject({ n: 1, transporte: "http" })
      expect(filas.at(-1)).not.toHaveProperty("servicio")
    } finally {
      red.close()
      await servidor.stop(true)
    }
  })
})

// ---------------------------------------------------------------- archivo y saneado
describe("latencia del motor (archivo)", () => {
  test("solo rutas absolutas .jsonl nuevas, vacías o de otra medición del motor", () => {
    const aviso = spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      expect(LatenciaMotor.iniciar("relativa.jsonl")).toBe(false)
      expect(LatenciaMotor.iniciar(path.join(dir, "notas.txt"))).toBe(false)
      expect(LatenciaMotor.iniciar(dir)).toBe(false)
      // Ajeno, y también la medición del escritorio: dos procesos no comparten archivo.
      for (const ajeno of ['{"nota":"mia"}\n', '{"v":1,"proceso":"abcdef","t":1,"hito":"clic"}\n']) {
        writeFileSync(archivo, ajeno)
        expect(LatenciaMotor.iniciar(archivo)).toBe(false)
        expect(readFileSync(archivo, "utf8")).toBe(ajeno)
      }
      expect(aviso.mock.calls.flat().join(" ")).not.toContain(dir)
    } finally {
      aviso.mockRestore()
    }
  })

  test.skipIf(process.platform === "win32")("no sigue enlaces, ni los puestos después de arrancar", async () => {
    const aviso = spyOn(console, "warn").mockImplementation(() => undefined)
    const real = path.join(dir, "real.jsonl")
    writeFileSync(real, "")
    symlinkSync(real, archivo)
    expect(LatenciaMotor.iniciar(archivo)).toBe(false)
    rmSync(archivo)
    linkSync(real, archivo)
    expect(LatenciaMotor.iniciar(archivo)).toBe(false)
    rmSync(archivo)
    aviso.mockRestore()
    expect(LatenciaMotor.iniciar(archivo)).toBe(true)
    symlinkSync(real, archivo)
    abrir()
    await LatenciaMotor.terminar()
    expect(statSync(real).size).toBe(0)
  })

  test("continúa una medición anterior y separa los arranques", async () => {
    LatenciaMotor.iniciar(archivo)
    abrir()
    await LatenciaMotor.terminar()
    expect(LatenciaMotor.iniciar(archivo)).toBe(true)
    abrir()
    await LatenciaMotor.terminar()
    expect(new Set(leer().map((f) => f.proceso)).size).toBe(2)
    if (process.platform !== "win32") expect(statSync(archivo).mode & 0o777).toBe(0o600)
  })

  test("al llegar al tope lo dice una vez y nunca lo pasa, tampoco en otro arranque", async () => {
    for (let i = 0; i < 3; i++) {
      LatenciaMotor.iniciar(archivo, 2_000)
      for (let j = 0; j < 30; j++) abrir()
      await LatenciaMotor.terminar()
      abrir()
      await LatenciaMotor.terminar()
    }
    const filas = leer()
    expect(filas.at(-1)).toMatchObject({ hito: "tope" })
    expect(statSync(archivo).size).toBeLessThanOrEqual(2_000)
  })

  test("papel, variante y modelo: solo valores conocidos", async () => {
    LatenciaMotor.iniciar(archivo)
    abrir({ parentSessionID: "ses_p" })
    abrir({ summary: true })
    abrir({ variant: "high" }) // el modelo no la tiene: no se aplica
    abrir({ variant: "la-de-ana", model: { variants: { "la-de-ana": {} } } })
    abrir({ model: { id: "ft:gpt-4o:mi-empresa::abc123" } })
    abrir({ model: { id: "/Users/ana/modelo.gguf" } })
    abrir({ model: { api: { ...publico.api, id: "despliegue-de-ana" } } })
    await LatenciaMotor.terminar()
    const [hijo, resumen, sinVariante, rara, ...ocultos] = leer()
    expect(hijo).toMatchObject({ papel: "ayudante", modelo: "gpt-5.5" })
    expect(resumen).toMatchObject({ papel: "resumen" })
    expect(sinVariante).not.toHaveProperty("variante")
    expect(rara).toMatchObject({ variante: "otra" })
    expect(ocultos.map((f) => f.modelo)).toEqual(["otro", "otro", "otro"])
    expect(readFileSync(archivo, "utf8")).not.toMatch(/ana|empresa/)
  })

  test("una fecha escrita a mano no acredita un modelo público", async () => {
    LatenciaMotor.iniciar(archivo)
    abrir({ model: { providerID: "azure", id: "proyecto-interno-ejemplo", release_date: "2026-01-01" } })
    await LatenciaMotor.terminar()
    expect(leer()[0]).toMatchObject({ modelo: "otro" })
    expect(readFileSync(archivo, "utf8")).not.toContain("proyecto-interno")
  })

  test("clase de servicio: la que viene en la respuesta, o nada", () => {
    expect(LatenciaMotor.claseServicio({ openai: { responseId: "r", serviceTier: "default" } })).toBe("default")
    expect(LatenciaMotor.claseServicio({ anthropic: { usage: { service_tier: "standard" } } })).toBe("standard")
    expect(LatenciaMotor.claseServicio({ google: { serviceTier: null } })).toBeUndefined()
    expect(LatenciaMotor.claseServicio({ openai: { serviceTier: "plan de ana" } })).toBe("otra")
    expect(LatenciaMotor.claseServicio({ openai: null })).toBeUndefined()
    expect(LatenciaMotor.claseServicio(undefined)).toBeUndefined()
  })

  test("proceso real: se activa solo con la variable y no pierde líneas al salir", async () => {
    const guion = path.join(dir, "guion.ts")
    const modulo = path.join(import.meta.dir, "../../src/util/latencia-motor.ts")
    writeFileSync(
      guion,
      `import { LatenciaMotor } from ${JSON.stringify(modulo)}
LatenciaMotor.abrir({ sessionID: "s", user: { id: "u", model: {} }, model: { id: "gpt-5.5", providerID: "openai", release_date: "2026" } } as never, { id: "a" } as never)
process.exit(0)`,
    )
    const { LAZUNOX_MEDIR_LATENCIA_MOTOR: _, ...env } = process.env
    const correr = (extra: Record<string, string>) =>
      Bun.spawn([process.execPath, guion], { env: { ...env, ...extra }, stdout: "ignore", stderr: "inherit" }).exited
    expect(await correr({})).toBe(0)
    expect(existsSync(archivo)).toBe(false)
    expect(await correr({ LAZUNOX_MEDIR_LATENCIA_MOTOR: archivo })).toBe(0)
    expect(hitos(leer())).toEqual(["inicio_intento"])
  })
})
