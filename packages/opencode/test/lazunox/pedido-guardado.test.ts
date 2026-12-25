// El pedido de la persona se confirma cuando ya está guardado entero, y repetir el envío no lo duplica ni repite acciones. Casos de reenvío
// adaptados de OpenCode v2.6.7, packages/core/test/session-prompt.test.ts:1008-1135 y 1220-1262 (MIT). Allí se admite en una bandeja; aquí el
// pedido es ya un mensaje del historial.
import { expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { Database } from "@opencode-ai/core/database/database"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { PedidoGuardado } from "@/session/pedido-guardado"
import { MessageID, type SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { SessionPrompt } from "@/session/prompt"
import { SessionRevert } from "@/session/revert"
import { GanchoRechazoError } from "@/plugin/lazunox-rechazo"
import { Plugin } from "../../src/plugin"
import { testEffect } from "../lib/effect"
import { reply, TestLLMServer } from "../lib/llm-server"
import { raizSinServidor, reemplazos, useServerConfig } from "./bucle-util"

type Compuerta = { llegada: Deferred.Deferred<void>; paso: Deferred.Deferred<void> }
const complemento: { retener?: Compuerta; rechazar?: string; avisos: number } = { avisos: 0 }
const plugin = Layer.mock(Plugin.Service)({
  trigger: <Name extends string, Input, Output>(name: Name, _: Input, output: Output) =>
    Effect.gen(function* () {
      if (name !== "chat.message") return output
      complemento.avisos++
      if (complemento.rechazar) return yield* Effect.die(new GanchoRechazoError(complemento.rechazar))
      const compuerta = complemento.retener
      if (!compuerta) return output
      complemento.retener = undefined
      yield* Deferred.succeed(compuerta.llegada, undefined)
      yield* Deferred.await(compuerta.paso)
      return output
    }),
  list: () => Effect.succeed([]),
  init: () => Effect.void,
})
const servidor = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })
const it = testEffect(
  LayerNode.compile(LayerNode.group([raizSinServidor, servidor]), [...reemplazos, [Plugin.node, plugin]]),
)

const preparar = Effect.fnUntraced(function* () {
  Object.assign(complemento, { retener: undefined, rechazar: undefined, avisos: 0 })
  const { dir, llm } = yield* useServerConfig()
  const prompt = yield* SessionPrompt.Service
  const sessions = yield* Session.Service
  const { id } = yield* sessions.create({
    title: "Lazunox",
    permission: [{ permission: "*", pattern: "*", action: "allow" }],
  })
  const pedido = (text: string, extra: Partial<SessionPrompt.PromptInput> = {}): SessionPrompt.PromptInput => ({
    sessionID: id,
    agent: "build",
    parts: [{ type: "text", text }],
    ...extra,
  })
  const mensajes = (sessionID: SessionID = id) => sessions.messages({ sessionID }).pipe(Effect.orDie)
  const textos = mensajes().pipe(
    Effect.map((todos) =>
      todos.flatMap((m) => (m.info.role === "user" ? m.parts.flatMap((p) => (p.type === "text" && !p.synthetic ? [p.text] : [])) : [])),
    ),
  )
  const retener = Effect.gen(function* () {
    const compuerta = { llegada: yield* Deferred.make<void>(), paso: yield* Deferred.make<void>() }
    complemento.retener = compuerta
    return compuerta
  })
  return { dir, llm, prompt, sessions, id, pedido, mensajes, textos, retener }
})
const noGuardado = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined)

it.instance(
  "admitir deja el pedido entero en disco, con su contrato y sus permisos, antes de llamar al modelo",
  () =>
    Effect.gen(function* () {
      const { llm, prompt, sessions, id, pedido, mensajes } = yield* preparar()
      const admitido = yield* prompt.admitir(
        pedido("Hazlo", {
          system: "SISTEMA",
          format: new SessionV1.OutputFormatJsonSchema({ type: "json_schema", schema: { type: "object" }, retryCount: 1 }),
          tools: { webfetch: false },
          parts: [
            { type: "text", text: "Hazlo" },
            { type: "file", mime: "text/plain", filename: "a.txt", url: "data:text/plain;base64,Q0FTTw==" },
          ],
        }),
      )
      expect(yield* llm.calls).toBe(0)
      const guardados = yield* mensajes()
      expect(guardados).toHaveLength(1)
      expect(guardados[0]!.info).toMatchObject({
        id: admitido.mensaje.info.id,
        agent: "build",
        system: "SISTEMA",
        format: { type: "json_schema" },
        tools: { webfetch: false },
      })
      expect(JSON.stringify(guardados[0]!.parts)).toContain("CASO")
      expect((yield* sessions.get(id)).permission).toEqual([{ permission: "webfetch", pattern: "*", action: "deny" }])
      expect(PedidoGuardado.pendientes(guardados).map((m) => m.info.id)).toEqual([admitido.mensaje.info.id])
    }),
  { git: true },
)

it.instance(
  "si la base de datos falla a mitad, no queda nada del pedido y se puede reenviar",
  () =>
    Effect.gen(function* () {
      const { llm, prompt, sessions, id, pedido, mensajes } = yield* preparar()
      const { db } = yield* Database.Service
      const revert = yield* SessionRevert.Service
      yield* revert.guardarNota(id, "NOTA-DE-REBOBINADO")
      const envio = pedido("Hazlo", { messageID: MessageID.ascending(), tools: { webfetch: false } })
      yield* db.run(sql.raw("CREATE TRIGGER lleno BEFORE INSERT ON part BEGIN SELECT RAISE(ABORT, 'disco lleno'); END")).pipe(Effect.orDie)
      const exit = yield* prompt.admitir(envio).pipe(Effect.exit)
      yield* db.run(sql.raw("DROP TRIGGER lleno")).pipe(Effect.orDie)
      expect(Exit.isFailure(exit) && PedidoGuardado.rechazo(exit.cause)).toMatchObject({ status: 500 })
      expect(yield* mensajes()).toHaveLength(0)
      expect((yield* sessions.get(id)).permission).toEqual([{ permission: "*", pattern: "*", action: "allow" }])

      yield* llm.push(reply().text("Hecho").stop())
      yield* prompt.prompt(envio)
      const partes = (yield* mensajes())[0]!.parts
      expect(partes.filter((p) => p.type === "text" && p.text === "NOTA-DE-REBOBINADO")).toHaveLength(1)
      expect(yield* llm.calls).toBe(1)
    }),
  { git: true },
)

it.instance(
  "lo que rechaza un gancho no se guarda y el motivo llega claro",
  () =>
    Effect.gen(function* () {
      const { prompt, pedido, mensajes } = yield* preparar()
      complemento.rechazar = "lleva una clave"
      const exit = yield* prompt.admitir(pedido("Hazlo")).pipe(Effect.exit)
      const rechazo = Exit.isFailure(exit) ? PedidoGuardado.rechazo(exit.cause) : undefined
      expect(rechazo).toMatchObject({ status: 400, error: { data: { message: expect.stringContaining("lleva una clave") } } })
      expect(yield* mensajes()).toHaveLength(0)
    }),
  { git: true },
)

it.instance(
  "un recurso que no se puede leer no deja el pedido a medias",
  () =>
    Effect.gen(function* () {
      const { prompt, pedido, mensajes } = yield* preparar()
      const exit = yield* prompt
        .admitir(
          pedido("Hazlo", {
            parts: [
              { type: "text", text: "Hazlo" },
              {
                type: "file",
                mime: "text/plain",
                filename: "recurso",
                url: "prueba://roto",
                source: { type: "resource", clientName: "x", uri: "prueba://roto", text: { value: "", start: 0, end: 0 } },
              },
            ],
          }),
        )
        .pipe(Effect.exit)
      expect(noGuardado(exit)).toMatchObject({ status: 400, message: expect.stringContaining("«recurso»") })
      expect(yield* mensajes()).toHaveLength(0)
    }),
  { git: true },
)

it.instance(
  "reenviar el mismo mensaje, a la vez o ya contestado, lo guarda y lo contesta una sola vez",
  () =>
    Effect.gen(function* () {
      const { dir, llm, prompt, pedido, mensajes, textos } = yield* preparar()
      const efectos = path.join(dir, "efectos.txt")
      const envio = pedido("Anota", { messageID: MessageID.ascending() })
      yield* llm.push(
        reply().tool("bash", { command: `echo efecto >> '${efectos}'`, description: "anotar" }),
        reply().text("Hecho").stop(),
      )
      const respuestas = yield* Effect.all(
        Array.from({ length: 5 }, () => prompt.prompt(envio)),
        { concurrency: "unbounded" },
      )
      expect(new Set(respuestas.map((m) => m.info.id)).size).toBe(1)
      // Vale lo que se guardó la primera vez, aunque el reenvío traiga otra cosa.
      const tardio = yield* prompt.prompt({ ...envio, parts: [{ type: "text", text: "Otra cosa" }], tools: { bash: false } })
      expect(tardio.info.id).toBe(respuestas[0]!.info.id)
      const usuario = (yield* mensajes()).filter((m) => m.info.role === "user")
      expect(usuario).toHaveLength(1)
      expect(yield* textos).toEqual(["Anota"])
      expect(readFileSync(efectos, "utf8")).toBe("efecto\n")
      expect(yield* llm.calls).toBe(2)
      expect(complemento.avisos).toBe(1)
    }),
  { git: true },
)

it.instance(
  "el id de un mensaje de otra sesión se rechaza sin tocar ninguna de las dos",
  () =>
    Effect.gen(function* () {
      const { prompt, sessions, pedido, mensajes } = yield* preparar()
      const primero = yield* prompt.admitir(pedido("Mío"))
      const otra = yield* sessions.create({ title: "Otra" })
      const exit = yield* prompt
        .admitir({ ...pedido("Suyo"), sessionID: otra.id, messageID: primero.mensaje.info.id })
        .pipe(Effect.exit)
      expect(noGuardado(exit)).toMatchObject({ status: 409 })
      expect(yield* mensajes(otra.id)).toHaveLength(0)
      expect((yield* mensajes())[0]).toMatchObject({ parts: [{ text: "Mío" }] })
    }),
  { git: true },
)

it.instance(
  "guardado y sin empezar, como tras una caída: el reenvío lo contesta una vez; con trabajo empezado no lo repite",
  () =>
    Effect.gen(function* () {
      const { llm, prompt, sessions, id, pedido, mensajes } = yield* preparar()
      const envio = pedido("Hazlo", { messageID: MessageID.ascending() })
      yield* prompt.admitir(envio)
      yield* llm.push(reply().text("Hecho").stop())
      yield* prompt.prompt(envio)
      yield* prompt.prompt(envio)
      expect(yield* llm.calls).toBe(1)
      expect(PedidoGuardado.pendientes(yield* mensajes())).toEqual([])

      const cortado = pedido("Sigue", { messageID: MessageID.ascending() })
      const { mensaje } = yield* prompt.admitir(cortado)
      const anterior = (yield* mensajes()).find((m) => m.info.role === "assistant")!.info
      if (anterior.role !== "assistant") throw new Error("falta la respuesta")
      yield* sessions.updateMessage({
        ...anterior,
        id: MessageID.ascending(),
        sessionID: id,
        parentID: mensaje.info.id,
        time: { created: mensaje.info.time.created + 1 },
        finish: undefined,
      })
      yield* prompt.prompt(cortado)
      expect(yield* llm.calls).toBe(1)
    }),
  { git: true },
)

it.instance(
  "Detener entre el guardado y el turno: no arranca, ni al reenviarlo, ni llega con el siguiente",
  () =>
    Effect.gen(function* () {
      const { llm, prompt, id, pedido, mensajes, textos } = yield* preparar()
      const envio = pedido("DETENIDO", { messageID: MessageID.ascending() })
      const admitido = yield* prompt.admitir(envio)
      yield* prompt.cancel(id)
      yield* admitido.turno
      yield* prompt.prompt(envio)
      yield* prompt.prompt(envio)
      expect(yield* llm.calls).toBe(0)
      // Anulado: ya no es un pedido por contestar, pero la persona lo sigue viendo.
      expect(PedidoGuardado.pendientes(yield* mensajes())).toEqual([])
      expect(yield* textos).toEqual(["DETENIDO"])

      yield* llm.push(reply().text("Hecho").stop())
      yield* prompt.prompt(pedido("SIGUIENTE"))
      const enviado = JSON.stringify((yield* llm.inputs)[0]!.messages)
      expect(enviado).not.toContain("DETENIDO")
      expect(enviado).toContain("SIGUIENTE")
      expect(yield* textos).toEqual(["DETENIDO", "SIGUIENTE"])
      expect(PedidoGuardado.pendientes(yield* mensajes())).toEqual([])
      yield* prompt.prompt(envio)
      expect(yield* llm.calls).toBe(1)
    }),
  { git: true },
)

it.instance(
  "Detener mientras se prepara uno y otro espera su turno: los dos se guardan, en orden, y ninguno arranca",
  () =>
    Effect.gen(function* () {
      const { llm, prompt, id, pedido, textos, retener } = yield* preparar()
      const compuerta = yield* retener
      const a = yield* prompt.prompt(pedido("A")).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(compuerta.llegada)
      const b = yield* prompt.prompt(pedido("B")).pipe(Effect.forkChild({ startImmediately: true }))
      yield* prompt.cancel(id)
      expect(yield* textos).toEqual([])
      yield* Deferred.succeed(compuerta.paso, undefined)
      yield* Fiber.join(a)
      yield* Fiber.join(b)
      expect(yield* textos).toEqual(["A", "B"])
      expect(yield* llm.calls).toBe(0)
    }),
  { git: true },
)

it.instance(
  "un pedido lento no deja pasar al siguiente de su sesión, sí a una nota y a otra sesión",
  () =>
    Effect.gen(function* () {
      const { prompt, sessions, pedido, mensajes, textos, retener } = yield* preparar()
      const compuerta = yield* retener
      const a = yield* prompt.admitir(pedido("A")).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(compuerta.llegada)
      const b = yield* prompt.admitir(pedido("B")).pipe(Effect.forkChild({ startImmediately: true }))
      yield* prompt.admitir(pedido("NOTA", { noReply: true }))
      const otra = yield* sessions.create({ title: "Otra" })
      yield* prompt.admitir({ ...pedido("X"), sessionID: otra.id })
      expect(yield* textos).toEqual(["NOTA"])
      expect(yield* mensajes(otra.id)).toHaveLength(1)
      yield* Deferred.succeed(compuerta.paso, undefined)
      yield* Fiber.join(a)
      yield* Fiber.join(b)
      expect(yield* textos).toEqual(["NOTA", "A", "B"])
      // Una nota no es un pedido que alguien deba contestar.
      expect(PedidoGuardado.pendientes(yield* mensajes())).toHaveLength(2)
    }),
  { git: true },
)

it.instance(
  "cortar un envío que aún se prepara no guarda nada y deja pasar al siguiente",
  () =>
    Effect.gen(function* () {
      const { prompt, pedido, textos, retener } = yield* preparar()
      const compuerta = yield* retener
      const a = yield* prompt.admitir(pedido("A")).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(compuerta.llegada)
      const b = yield* prompt.admitir(pedido("B")).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Fiber.interrupt(a)
      yield* Fiber.join(b)
      expect(yield* textos).toEqual(["B"])
    }),
  { git: true },
)

it.instance(
  "reenviar un comando no vuelve a ejecutar las órdenes de su plantilla",
  () =>
    Effect.gen(function* () {
      const { dir, llm, prompt, id } = yield* preparar()
      const efectos = path.join(dir, "efectos.txt")
      yield* Effect.promise(() =>
        Bun.write(path.join(dir, ".opencode/command/anotar.md"), `Mira esto: !\`echo efecto >> '${efectos}'\``),
      )
      const envio = { sessionID: id, messageID: MessageID.ascending(), agent: "build", command: "anotar", arguments: "" }
      yield* llm.push(reply().text("Hecho").stop())
      const primera = yield* prompt.command(envio)
      const segunda = yield* prompt.command(envio)
      expect(segunda.info.id).toBe(primera.info.id)
      expect(existsSync(efectos) && readFileSync(efectos, "utf8")).toBe("efecto\n")
      expect(yield* llm.calls).toBe(1)
    }),
  { git: true },
)
