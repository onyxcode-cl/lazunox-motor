// Un corte de red a mitad de un paso: qué se repite, qué se conserva y si el turno termina el encargo.
import { describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Effect } from "effect"
import fs from "fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import path from "path"
import * as Presupuesto from "../../src/session/presupuesto"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { conEntorno, proveedor, raizSinServidor, reemplazos, sesionConPeticion, todasLasPartes } from "./bucle-util"

const it = testEffect(LayerNode.compile(raizSinServidor, reemplazos))

const trozo = (delta: unknown, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
const orden = (command: string) => JSON.stringify({ command, description: "Añade una línea" })
const pedir = (id: string, args: string, index = 0) =>
  trozo({ role: "assistant", tool_calls: [{ index, id, type: "function", function: { name: "bash", arguments: args } }] })
const FIN = "data: [DONE]\n\n"
const ANOTAR = "echo hecho >> efecto.txt"

type Paso = { envia: string; corta?: number; estado?: number }

/** Proveedor local que sigue el guion; al acabarse, repite el último paso. `corta` mata la conexión sin el cierre de HTTP. */
async function conGuion(guion: Paso[], sinCuota?: string, alAgotar?: () => void) {
  const recibidos: { role: string; tool_call_id?: string }[][] = []
  const modelos: string[] = []
  const server = createServer(async (req, res) => {
    let cuerpo = ""
    for await (const parte of req) cuerpo += parte
    const pedido = JSON.parse(cuerpo)
    modelos.push(pedido.model)
    if (pedido.model === sinCuota) {
      alAgotar?.()
      res.writeHead(429, { "content-type": "application/json", "retry-after": "36000" })
      return res.end('{"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage exceeded"}}')
    }
    recibidos.push(pedido.messages)
    const paso = guion[Math.min(recibidos.length, guion.length) - 1]!
    if (paso.estado) return res.writeHead(paso.estado, { "content-type": "application/json" }).end(paso.envia)
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write(paso.envia)
    if (paso.corta === undefined) res.end(FIN)
    else setTimeout(() => res.socket?.destroy(), paso.corta)
  })
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    recibidos,
    modelos,
    cerrar: () => (server.closeAllConnections(), server.close()),
  }
}

type Opciones = { pasos?: number; minutos?: number; respaldo?: boolean; alAgotar?: (sesion: string) => void }

const correr = (guion: Paso[], { pasos, minutos, respaldo, alAgotar }: Opciones = {}) =>
  Effect.gen(function* () {
    let sesion = ""
    const limites = pasos || minutos ? { pasos, minutos } : undefined
    const servidor = yield* Effect.acquireRelease(
      Effect.promise(() => conGuion(guion, respaldo ? "test-model" : undefined, () => alAgotar?.(sesion))),
      (s) => Effect.sync(() => void s.cerrar()),
    )
    const { directory: dir } = yield* TestInstance
    const base = proveedor(servidor.url)
    const { models } = base.provider.test
    Object.assign(models, { "free-b": { ...models["test-model"], id: "free-b", name: "Libre B" } })
    yield* Effect.promise(() => Bun.write(path.join(dir, "opencode.json"), JSON.stringify(base)))
    const { prompt, sessions, session } = yield* sesionConPeticion("añade una línea")
    sesion = session.id
    if (limites) yield* sessions.setMetadata({ sessionID: session.id, metadata: { presupuesto: limites } })
    yield* conEntorno(
      "OPENCODE_CONFIG_CONTENT",
      respaldo ? JSON.stringify({ respaldo: { modelos: ["test/free-b"] } }) : undefined,
      () => prompt.loop({ sessionID: session.id }),
    )
    const { msgs, partes } = yield* todasLasPartes(session.id)
    const final = msgs.at(-1)!
    const textos = (marca: string) => partes.flatMap((p) => (p.type === "text" && p.metadata?.[marca] ? [p.metadata[marca]] : []))
    const cfg = Presupuesto.leer({ presupuesto: limites })
    return {
      efecto: yield* Effect.promise(() => fs.readFile(path.join(dir, "efecto.txt"), "utf8").catch(() => "")),
      llamadas: servidor.recibidos.length,
      modelos: servidor.modelos,
      ultima: servidor.recibidos.at(-1)!,
      herramientas: partes.flatMap((p) => (p.type === "tool" ? [p.state.status] : [])),
      texto: final.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(""),
      error: final.info.role === "assistant" ? final.info.error : undefined,
      firma: final.info.role === "assistant" ? String(final.info.modelID) : undefined,
      respaldos: textos("lazunox_respaldo"),
      gastado: cfg && Presupuesto.estado(session.id, cfg),
      tokens: msgs.flatMap((m) => (m.info.role === "assistant" ? [m.info.tokens.input + m.info.tokens.output] : [])),
    }
  })

const listo: Paso = { envia: trozo({ role: "assistant", content: "listo" }) + trozo({}, "stop") }

describe("corte de red a mitad de un paso", () => {
  it.instance(
    "la herramienta terminó antes del corte: no se repite y el turno sigue con su resultado",
    () =>
      Effect.gen(function* () {
        const r = yield* correr([{ envia: pedir("call_1", orden(ANOTAR)), corta: 1500 }, listo])
        expect(r.efecto).toBe("hecho\n")
        expect(r.herramientas).toEqual(["completed"])
        expect(r.error).toBeUndefined()
        expect(r.texto).toBe("listo")
        expect(r.llamadas).toBe(2)
        expect(r.ultima.some((m) => m.role === "tool")).toBe(true)
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "el corte interrumpe la herramienta en marcha: no se da por hecha ni se vuelve a ejecutar sola",
    () =>
      Effect.gen(function* () {
        const r = yield* correr([{ envia: pedir("call_1", orden(`sleep 5; ${ANOTAR}`)), corta: 700 }, listo])
        expect(r.efecto).toBe("")
        expect(r.error).toBeDefined()
        expect(r.llamadas).toBe(1)
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "un proveedor que se corta siempre no deja el turno dando vueltas",
    () =>
      Effect.gen(function* () {
        const r = yield* correr([1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ envia: pedir(`call_${n}`, orden(`echo ${n} >> efecto.txt`)), corta: 900 })))
        expect(r.error).toBeDefined()
        expect(r.llamadas).toBeLessThanOrEqual(4)
        // Cada orden, una sola vez y en su orden.
        expect(r.efecto).toBe(Array.from({ length: r.llamadas }, (_, i) => `${i + 1}\n`).join(""))
      }),
    { git: true },
    40_000,
  )

  it.instance(
    "el paso cortado descuenta una vez del presupuesto, sin inventar tokens, y si lo agota no hay otra petición",
    () =>
      Effect.gen(function* () {
        const r = yield* correr([{ envia: pedir("call_1", orden(ANOTAR)), corta: 1500 }, listo], { pasos: 1 })
        expect(r.efecto).toBe("hecho\n")
        expect(r.herramientas).toEqual(["completed"])
        expect(r.gastado).toMatchObject({ pasos: 1, tokens: 0 })
        expect(r.tokens).toEqual([0])
        expect(r.llamadas).toBe(1)
        expect(r.error).toBeUndefined()
        expect(r.texto).toContain("Presupuesto agotado (pasos 1/1)")
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "si el cierre del paso ya agotó el presupuesto, el corte posterior no lo convierte en error",
    () =>
      Effect.gen(function* () {
        const r = yield* correr([{ envia: pedir("call_1", orden(ANOTAR)) + trozo({}, "tool_calls"), corta: 1500 }, listo], { pasos: 1 })
        expect(r.efecto).toBe("hecho\n")
        expect(r.gastado).toMatchObject({ pasos: 1 })
        expect(r.llamadas).toBe(1)
        expect(r.error).toBeUndefined()
        expect(r.texto.split("Presupuesto agotado")).toHaveLength(2)
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "un corte justo después del cierre del paso no lo descuenta dos veces",
    () =>
      Effect.gen(function* () {
        const r = yield* correr([{ envia: pedir("call_1", orden(ANOTAR)) + trozo({}, "tool_calls"), corta: 1500 }, listo], { pasos: 5 })
        expect(r.efecto).toBe("hecho\n")
        expect(r.texto).toBe("listo")
        expect(r.gastado).toMatchObject({ pasos: 2 })
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "si trabajaba el modelo de respaldo, se anuncia una vez y sigue él con el resultado",
    () =>
      Effect.gen(function* () {
        const r = yield* correr([{ envia: pedir("call_1", orden(ANOTAR)), corta: 1500 }, listo], { respaldo: true })
        expect(r.efecto).toBe("hecho\n")
        expect(r.modelos).toEqual(["test-model", "free-b", "free-b"])
        expect(r.respaldos).toEqual([{ de: "test/test-model", a: "test/free-b", motivo: "cuota" }])
        expect(r.ultima.some((m) => m.role === "tool")).toBe(true)
        expect(r.texto).toBe("listo")
        expect(r.error).toBeUndefined()
      }),
    { git: true },
    30_000,
  )

  const AVISO = { de: "test/test-model", a: "test/free-b", motivo: "cuota" }

  it.instance(
    "el respaldo escribe, se corta y agota el presupuesto: se anuncia una vez, sin otra petición",
    () =>
      Effect.gen(function* () {
        const r = yield* correr([{ envia: pedir("call_1", orden(ANOTAR)), corta: 1500 }, listo], { respaldo: true, pasos: 1 })
        expect(r.efecto).toBe("hecho\n")
        expect(r.modelos).toEqual(["test-model", "free-b"])
        expect(r.gastado).toMatchObject({ pasos: 1, tokens: 0 })
        expect(r.respaldos).toEqual([AVISO])
        expect(r.firma).toBe("free-b")
        expect(r.texto.split("Presupuesto agotado (pasos 1/1)")).toHaveLength(2)
        expect(r.error).toBeUndefined()
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "el respaldo cierra el paso con normalidad y agota el presupuesto: también se anuncia una vez",
    () =>
      Effect.gen(function* () {
        const r = yield* correr([{ envia: pedir("call_1", orden(ANOTAR)) + trozo({}, "tool_calls") }, listo], { respaldo: true, pasos: 1 })
        expect(r.efecto).toBe("hecho\n")
        expect(r.modelos).toEqual(["test-model", "free-b"])
        expect(r.respaldos).toEqual([AVISO])
        expect(r.texto.split("Presupuesto agotado (pasos 1/1)")).toHaveLength(2)
        expect(r.error).toBeUndefined()
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "el respaldo termina el encargo con normalidad dentro del presupuesto: un aviso en todo el turno",
    () =>
      Effect.gen(function* () {
        const r = yield* correr([{ envia: pedir("call_1", orden(ANOTAR)) + trozo({}, "tool_calls") }, listo], { respaldo: true, pasos: 5 })
        expect(r.efecto).toBe("hecho\n")
        expect(r.modelos).toEqual(["test-model", "free-b", "free-b"])
        expect(r.respaldos).toEqual([AVISO])
        expect(r.texto).toBe("listo")
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "el tiempo se agota antes de llamar al respaldo: no se anuncia ni se le atribuye el mensaje",
    () =>
      Effect.gen(function* () {
        const r = yield* correr([listo], {
          respaldo: true,
          minutos: 1,
          // El proveedor sin cuota tardó: al contestar, el minuto ya pasó.
          alAgotar: (sesion) => {
            const est = Presupuesto.estado(sesion, Presupuesto.leer({ presupuesto: { minutos: 1 } })!)
            est.inicio -= 61_000
          },
        })
        expect(r.modelos).toEqual(["test-model"])
        expect(r.respaldos).toEqual([])
        expect(r.firma).toBe("test-model")
        expect(r.texto).toContain("Presupuesto agotado (minutos 1/1)")
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "el respaldo tampoco tiene cuota y no hace nada: hay error y no se anuncia que trabajó",
    () =>
      Effect.gen(function* () {
        const cuota = '{"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage exceeded"}}'
        const r = yield* correr([{ envia: cuota, estado: 429 }], { respaldo: true, pasos: 1 })
        expect(r.efecto).toBe("")
        expect(r.modelos).toEqual(["test-model", "free-b"])
        expect(r.respaldos).toEqual([])
        expect(r.gastado).toMatchObject({ pasos: 0 })
        expect(r.error).toBeDefined()
      }),
    { git: true },
    30_000,
  )
})
