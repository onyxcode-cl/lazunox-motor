// Detener y avisos tardíos: qué turno se detuvo, y qué hace el motor con un trabajo de fondo que termina después. Bucle real y proveedor HTTP
// falso. Cada carrera se fuerza reteniendo una operación, sin pausas al azar.
// Casos adaptados de OpenCode v2.6.7 (MIT), packages/core/test: session-shell.test.ts, shell-restart.test.ts, session-background.test.ts y
// session-decline-restart.test.ts.
import { describe, expect } from "bun:test"
import { Database } from "@opencode-ai/core/database/database"
import { SessionParadaTable } from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { eq } from "drizzle-orm"
import { Deferred, Effect, Exit, Fiber } from "effect"
import path from "path"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Session } from "@/session/session"
import { SessionCompaction } from "../../src/session/compaction"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionRevert } from "../../src/session/revert"
import { SessionStatus } from "../../src/session/status"
import { MessageID, type SessionID } from "../../src/session/schema"
import { TestInstance } from "../fixture/fixture"
import { pollWithTimeout } from "../lib/effect"
import { it, useServerConfig } from "./bucle-util"

const modelo = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") }
const texto = (text: string) => [{ type: "text" as const, text }]

const montar = Effect.fn("test.montar")(function* () {
  const { llm, dir } = yield* useServerConfig()
  const prompt = yield* SessionPrompt.Service
  const sessions = yield* Session.Service
  const revert = yield* SessionRevert.Service
  const { db } = yield* Database.Service
  const nueva = (parentID?: SessionID) =>
    sessions.create({ title: "Lazunox", parentID, permission: [{ permission: "*", pattern: "*", action: "allow" }] })
  const pide = (sessionID: SessionID, t: string) =>
    prompt.prompt({ sessionID, agent: "build", model: modelo, parts: texto(t) })
  const usuarios = (sessionID: SessionID) =>
    sessions.messages({ sessionID }).pipe(Effect.map((ms) => ms.filter((m) => m.info.role === "user")))
  const ultimo = (sessionID: SessionID) => usuarios(sessionID).pipe(Effect.map((ms) => ms.at(-1)!.info.id))
  /** Pedido completo. Devuelve su turno. */
  const hecho = Effect.fnUntraced(function* (sessionID: SessionID, t: string) {
    yield* llm.text("listo")
    yield* pide(sessionID, t)
    return (yield* usuarios(sessionID)).findLast((m) => m.parts.some((p) => p.type === "text" && p.text === t))!.info.id
  })
  /** Pedido que se queda en marcha dentro del modelo. */
  const enMarcha = Effect.fnUntraced(function* (sessionID: SessionID, t: string) {
    const n = yield* llm.calls
    yield* llm.hang
    const fibra = yield* pide(sessionID, t).pipe(Effect.forkChild)
    yield* llm.wait(n + 1)
    return { fibra, turno: yield* ultimo(sessionID) }
  })
  const detenido = Effect.fnUntraced(function* (sessionID: SessionID, t: string) {
    const { fibra, turno } = yield* enMarcha(sessionID, t)
    yield* prompt.cancel(sessionID)
    yield* Fiber.await(fibra)
    return turno
  })
  const avisa = (sessionID: SessionID, turno: MessageID | null, ids: string[], origen = sessionID) =>
    prompt.avisar({
      sessionID,
      parts: texto("AVISO " + ids.join()),
      aviso: { ids, sessionID: origen, turno, nota: { text: "NOTA " + ids.join(), metadata: { note: true } } },
    })
  const libre = (sessionID: SessionID) =>
    pollWithTimeout(
      Effect.gen(function* () {
        const status = yield* SessionStatus.Service
        return (yield* status.get(sessionID)).type === "idle" ? true : undefined
      }),
      "la sesión no quedó libre",
      "10 seconds",
    )
  const escritos = (sessionID: SessionID) =>
    usuarios(sessionID).pipe(
      Effect.map((ms) => ms.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" && /^(NOTA|AVISO)/.test(p.text) ? [p.text] : [])))),
    )
  const parada = (sessionID: SessionID) =>
    db.select().from(SessionParadaTable).where(eq(SessionParadaTable.session_id, sessionID)).get().pipe(Effect.orDie)
  return { llm, dir, prompt, sessions, revert, db, nueva, pide, usuarios, ultimo, hecho, enMarcha, detenido, avisa, libre, escritos, parada }
})

/** Un aviso vivo: abre un turno con una sola petición y repetirlo no hace nada. */
const despierta = Effect.fnUntraced(function* (
  x: Effect.Success<ReturnType<typeof montar>>,
  sessionID: SessionID,
  turno: MessageID,
  clave: string,
  origen = sessionID,
) {
  const n = yield* x.llm.calls
  yield* x.llm.text("visto")
  expect(yield* x.avisa(sessionID, turno, [clave], origen)).toMatchObject({ estado: "turno" })
  yield* x.llm.wait(n + 1)
  yield* x.libre(sessionID)
  expect(yield* x.avisa(sessionID, turno, [clave], origen)).toEqual({ estado: "repetido" })
  expect(yield* x.llm.calls).toBe(n + 1)
})

describe("la constancia de Detener", () => {
  it.instance("sobrevive a editar el mensaje detenido y reintentarlo", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const otra = yield* x.nueva()
      const O = yield* x.hecho(otra.id, "otra")
      const A = yield* x.hecho(id, "A")
      const B = yield* x.detenido(id, "B")
      yield* x.revert.revert({ sessionID: id, messageID: B })
      const { fibra, turno: C } = yield* x.enMarcha(id, "C")
      expect((yield* x.usuarios(id)).map((m) => m.info.id)).toEqual([A, C])

      // Con C en marcha no escribe ni lo corta.
      expect(yield* x.avisa(id, A, ["exit:1"])).toEqual({ estado: "espera", motivo: "ocupada" })
      expect(yield* x.escritos(id)).toEqual([])
      const status = yield* SessionStatus.Service
      expect((yield* status.get(id)).type).toBe("busy")
      yield* x.prompt.cancelarTurno(id, C, "automatico")
      yield* Fiber.await(fibra)

      const n = yield* x.llm.calls
      expect(yield* x.avisa(id, A, ["exit:1"])).toMatchObject({ estado: "nota", motivo: "detenido" })
      expect(yield* x.avisa(id, A, ["exit:1"])).toEqual({ estado: "repetido" })
      expect(yield* x.escritos(id)).toEqual(["NOTA exit:1"])
      expect(yield* x.llm.calls).toBe(n)
      yield* despierta(x, id, C, "exit:c")
      yield* despierta(x, otra.id, O, "exit:o")
    }),
  )

  it.instance("vale para el trabajo de un ayudante, y no para el que lance el pedido siguiente", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.hecho(id, "A")
      const viejo = yield* x.nueva(id)
      const nieto = yield* x.nueva(viejo.id)
      const T1 = yield* x.hecho(viejo.id, "tarea de A")
      const T0 = yield* x.hecho(nieto.id, "tarea del ayudante")
      const B = yield* x.detenido(id, "B")
      yield* x.revert.revert({ sessionID: id, messageID: B })
      yield* x.hecho(id, "C")
      const n = yield* x.llm.calls
      expect(yield* x.avisa(id, T1, ["exit:h1"], viejo.id)).toMatchObject({ estado: "nota", motivo: "detenido" })
      expect(yield* x.avisa(id, T0, ["exit:n1"], nieto.id)).toMatchObject({ estado: "nota", motivo: "detenido" })
      expect(yield* x.llm.calls).toBe(n)
      const nuevo = yield* x.nueva(id)
      const T2 = yield* x.hecho(nuevo.id, "tarea de C")
      yield* despierta(x, id, T2, "exit:h2", nuevo.id)
    }),
  )

  it.instance("detener solo a un ayudante alcanza a los que él lanzó, no al resto de la conversación", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const A = yield* x.hecho(id, "A")
      const ayudante = yield* x.nueva(id)
      const nieto = yield* x.nueva(ayudante.id)
      const T = yield* x.hecho(nieto.id, "tarea del ayudante")
      yield* x.detenido(ayudante.id, "tarea de A")
      expect(yield* x.avisa(id, T, ["exit:n1"], nieto.id)).toMatchObject({ estado: "nota", motivo: "detenido" })
      yield* despierta(x, id, A, "exit:1")
    }),
  )

  it.instance("sigue tras deshacer y recuperar, y no alcanza a lo que se escribe después", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const A = yield* x.hecho(id, "A")
      const B = yield* x.detenido(id, "B")
      yield* x.revert.revert({ sessionID: id, messageID: B })
      yield* x.revert.unrevert({ sessionID: id })
      expect(yield* x.avisa(id, A, ["exit:1"])).toMatchObject({ estado: "nota", motivo: "detenido" })
      expect(yield* x.avisa(id, B, ["exit:2"])).toMatchObject({ estado: "nota", motivo: "detenido" })
      yield* despierta(x, id, yield* x.hecho(id, "D"), "exit:3")
    }),
  )

  it.instance("sobrevive a borrar por la API el mensaje detenido; un origen borrado queda en nota", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const A = yield* x.hecho(id, "A")
      const B = yield* x.detenido(id, "B")
      yield* x.sessions.removeMessage({ sessionID: id, messageID: B })
      expect(yield* x.avisa(id, A, ["exit:1"])).toMatchObject({ estado: "nota", motivo: "detenido" })
      expect(yield* x.avisa(id, B, ["exit:2"])).toMatchObject({ estado: "nota", motivo: "turno_borrado" })
      expect(yield* x.avisa(id, null, ["exit:3"])).toMatchObject({ estado: "nota", motivo: "turno_borrado" })
    }),
  )

  it.instance("sobrevive a deshacer solo una parte y a compactar", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const A = yield* x.hecho(id, "A")
      const B = yield* x.detenido(id, "B")
      const parte = (yield* x.usuarios(id)).find((m) => m.info.id === B)!.parts[0].id
      yield* x.revert.revert({ sessionID: id, messageID: B, partID: parte })
      yield* x.hecho(id, "C")
      expect(yield* x.avisa(id, A, ["exit:1"])).toMatchObject({ estado: "nota", motivo: "detenido" })
      const compaction = yield* SessionCompaction.Service
      yield* compaction.create({ sessionID: id, agent: "build", model: modelo, auto: false })
      yield* x.llm.text("## Goal\nresumen")
      yield* x.prompt.loop({ sessionID: id })
      const n = yield* x.llm.calls
      expect(yield* x.avisa(id, A, ["exit:2"])).toMatchObject({ estado: "nota", motivo: "detenido" })
      expect(yield* x.llm.calls).toBe(n)
      yield* despierta(x, id, yield* x.hecho(id, "D"), "exit:3")
    }),
  )

  it.instance("no pasa a una bifurcación, que tiene su propio historial", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.hecho(id, "A")
      yield* x.detenido(id, "B")
      const rama = yield* x.sessions.fork({ sessionID: id })
      expect(yield* x.parada(rama.id)).toBeUndefined()
      yield* despierta(x, rama.id, yield* x.hecho(rama.id, "E"), "exit:1")
    }),
  )
})

describe("qué cuenta como detenido", () => {
  it.instance("un pedido detenido mientras se guardaba, sin mensaje del asistente", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const dentro = yield* Deferred.make<void>()
      const seguir = yield* Deferred.make<void>()
      // La transacción retenida obliga al guardado del pedido a esperar su turno en la base.
      const cerrojo = yield* x.db
        .transaction(() => Deferred.succeed(dentro, undefined).pipe(Effect.andThen(Deferred.await(seguir))), {
          behavior: "immediate",
        })
        .pipe(Effect.forkChild)
      yield* Deferred.await(dentro)
      const fibra = yield* x.pide(id, "A").pipe(Effect.forkChild)
      yield* Effect.yieldNow
      const stop = yield* x.prompt.cancel(id).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Deferred.succeed(seguir, undefined)
      yield* Fiber.await(cerrojo)
      yield* Fiber.join(stop)
      yield* Fiber.await(fibra)
      expect((yield* x.sessions.messages({ sessionID: id })).map((m) => m.info.role)).toEqual(["user"])
      expect(yield* x.avisa(id, yield* x.ultimo(id), ["exit:1"])).toMatchObject({ estado: "nota", motivo: "detenido" })
      expect(yield* x.llm.calls).toBe(0)
    }),
  )

  it.instance("entre dos herramientas", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.llm.tool("glob", { pattern: "*.json" })
      yield* x.llm.hang
      const fibra = yield* x.pide(id, "A").pipe(Effect.forkChild)
      yield* x.llm.wait(2)
      yield* x.prompt.cancel(id)
      yield* Fiber.await(fibra)
      expect(yield* x.avisa(id, yield* x.ultimo(id), ["exit:1"])).toMatchObject({ estado: "nota", motivo: "detenido" })
      expect(yield* x.llm.calls).toBe(2)
    }),
  )

  it.instance("en la espera de un reintento", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.llm.error(503, { error: { message: "saturado", type: "server_error" } })
      const fibra = yield* x.pide(id, "A").pipe(Effect.forkChild)
      const status = yield* SessionStatus.Service
      yield* pollWithTimeout(
        status.get(id).pipe(Effect.map((s) => (s.type === "retry" ? true : undefined))),
        "no llegó a esperar",
        "10 seconds",
      )
      yield* x.prompt.cancel(id)
      yield* Fiber.await(fibra)
      const n = yield* x.llm.calls
      expect(yield* x.avisa(id, yield* x.ultimo(id), ["exit:1"])).toMatchObject({ estado: "nota", motivo: "detenido" })
      expect(yield* x.llm.calls).toBe(n)
    }),
  )

  it.instance("durante una compactación", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const A = yield* x.hecho(id, "A")
      const compaction = yield* SessionCompaction.Service
      yield* compaction.create({ sessionID: id, agent: "build", model: modelo, auto: true })
      const n = yield* x.llm.calls
      yield* x.llm.hang
      const fibra = yield* x.prompt.loop({ sessionID: id }).pipe(Effect.forkChild)
      yield* x.llm.wait(n + 1)
      yield* x.prompt.cancel(id)
      yield* Fiber.await(fibra)
      expect(yield* x.avisa(id, A, ["exit:1"])).toMatchObject({ estado: "nota", motivo: "detenido" })
      expect(yield* x.llm.calls).toBe(n + 1)
    }),
  )

  it.instance("no un cierre normal, un error, un corte automático ni la muerte de quien esperaba", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const normal = yield* x.nueva()
      yield* x.hecho(normal.id, "A")
      const error = yield* x.nueva()
      yield* x.llm.error(400, { error: { message: "petición mala", type: "invalid_request_error" } })
      yield* x.pide(error.id, "A")
      const cortada = yield* x.nueva()
      const a = yield* x.enMarcha(cortada.id, "A")
      yield* x.prompt.cancel(cortada.id, "automatico")
      yield* Fiber.await(a.fibra)
      const caida = yield* x.nueva()
      const b = yield* x.enMarcha(caida.id, "A")
      yield* Fiber.interrupt(b.fibra)
      for (const s of [normal, error, cortada, caida]) expect(yield* x.parada(s.id)).toBeUndefined()
      yield* x.prompt.cancel(caida.id, "automatico")
      for (const s of [normal, error, cortada]) yield* despierta(x, s.id, yield* x.ultimo(s.id), "exit:1")
    }),
  )
})

describe("un aviso tardío", () => {
  it.instance("con la conversación deshecha espera, sin escribir ni consolidar lo deshecho", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const A = yield* x.hecho(id, "A")
      const B = yield* x.hecho(id, "B")
      yield* x.revert.revert({ sessionID: id, messageID: B })
      const antes = yield* x.sessions.messages({ sessionID: id })
      const n = yield* x.llm.calls
      expect(yield* x.avisa(id, A, ["exit:1"])).toEqual({ estado: "espera", motivo: "revertida" })
      expect(yield* x.sessions.messages({ sessionID: id })).toEqual(antes)
      expect((yield* x.sessions.get(id)).revert?.messageID).toBe(B)
      expect(yield* x.llm.calls).toBe(n)
      yield* x.revert.unrevert({ sessionID: id })
      yield* despierta(x, id, A, "exit:1")
    }),
  )

  it.instance("repetido a la vez se escribe una sola vez", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const A = yield* x.detenido(id, "A")
      const r = yield* Effect.all(
        Array.from({ length: 8 }, () => x.avisa(id, A, ["exit:1"])),
        { concurrency: "unbounded" },
      )
      expect(r.filter((v) => v.estado === "nota")).toHaveLength(1)
      expect(r.filter((v) => v.estado === "repetido")).toHaveLength(7)
      expect(yield* x.escritos(id)).toEqual(["NOTA exit:1"])
      expect(yield* x.avisa(id, A, ["exit:1", "exit:2"])).toEqual({ estado: "espera", motivo: "parcial", repetidos: ["exit:1"] })
    }),
  )

  it.instance("de varios turnos: solo despiertan los que siguen en pie", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const A = yield* x.detenido(id, "A")
      const C = yield* x.hecho(id, "C")
      const n = yield* x.llm.calls
      yield* x.llm.text("visto")
      const r = yield* Effect.all([x.avisa(id, A, ["exit:a"]), x.avisa(id, C, ["exit:c"])], { concurrency: "unbounded" })
      expect(["nota", "espera"]).toContain(r[0].estado)
      expect(r[1].estado).toBe("turno")
      yield* x.llm.wait(n + 1)
      yield* x.libre(id)
      yield* x.avisa(id, A, ["exit:a"])
      expect((yield* x.escritos(id)).toSorted()).toEqual(["AVISO exit:c", "NOTA exit:a"])
      expect(yield* x.llm.calls).toBe(n + 1)
    }),
  )

  it.instance("y un pedido de la persona a la vez: se contesta a la persona con una sola petición", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      for (const avisoAntes of [true, false]) {
        const { id } = yield* x.nueva()
        const A = yield* x.detenido(id, "A")
        const n = yield* x.llm.calls
        const dentro = yield* Deferred.make<void>()
        const seguir = yield* Deferred.make<void>()
        // Los dos quedan esperando la misma base y entran en el orden pedido.
        const cerrojo = yield* x.db
          .transaction(() => Deferred.succeed(dentro, undefined).pipe(Effect.andThen(Deferred.await(seguir))), {
            behavior: "immediate",
          })
          .pipe(Effect.forkChild)
        yield* Deferred.await(dentro)
        yield* x.llm.text("para la persona")
        const aviso = x.avisa(id, A, ["exit:1"])
        const persona = x.pide(id, "PERSONA")
        const primero = yield* (avisoAntes ? Effect.asVoid(aviso) : Effect.asVoid(persona)).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        const segundo = yield* (avisoAntes ? Effect.asVoid(persona) : Effect.asVoid(aviso)).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        yield* Deferred.succeed(seguir, undefined)
        yield* Fiber.await(cerrojo)
        yield* Fiber.join(primero)
        yield* Fiber.join(segundo)
        const pedido = (yield* x.usuarios(id)).find((m) => m.parts.some((p) => p.type === "text" && p.text === "PERSONA"))!
        const respuesta = (yield* x.sessions.messages({ sessionID: id })).find(
          (m) => m.info.role === "assistant" && m.info.parentID === pedido.info.id,
        )
        expect(respuesta?.parts.some((p) => p.type === "text" && p.text === "para la persona")).toBe(true)
        expect(yield* x.llm.calls).toBe(n + 1)
      }
    }),
  )

  it.instance("de otra conversación se rechaza", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const una = yield* x.nueva()
      const otra = yield* x.nueva()
      const A = yield* x.hecho(otra.id, "A")
      expect(Exit.isFailure(yield* x.avisa(una.id, A, ["exit:1"], otra.id).pipe(Effect.exit))).toBe(true)
      expect(yield* x.escritos(una.id)).toEqual([])
    }),
  )

  it.instance("conserva el agente, el modelo y las instrucciones del último pedido", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.llm.text("listo")
      yield* x.prompt.prompt({ sessionID: id, agent: "plan", model: modelo, system: "SISTEMA PROPIO", parts: texto("A") })
      const A = yield* x.ultimo(id)
      yield* despierta(x, id, A, "exit:1")
      const aviso = (yield* x.usuarios(id)).at(-1)!.info as SessionV1.User
      expect(aviso).toMatchObject({ agent: "plan", model: modelo, system: "SISTEMA PROPIO" })
      expect(JSON.stringify((yield* x.llm.inputs).at(-1))).toContain("SISTEMA PROPIO")
    }),
  )
})

describe("cancelar un turno concreto", () => {
  it.instance("no toca nada si ya no es el actual", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const A = yield* x.hecho(id, "A")
      expect(yield* x.prompt.cancelarTurno(id, A, "persona")).toBe(false)
      const b = yield* x.enMarcha(id, "B")
      expect(yield* x.prompt.cancelarTurno(id, A, "persona")).toBe(false)
      const status = yield* SessionStatus.Service
      expect((yield* status.get(id)).type).toBe("busy")
      expect(yield* x.parada(id)).toBeUndefined()
      expect(yield* x.prompt.cancelarTurno(id, b.turno, "persona")).toBe(true)
      yield* Fiber.await(b.fibra)
      expect((yield* status.get(id)).type).toBe("idle")
      expect(yield* x.avisa(id, b.turno, ["exit:1"])).toMatchObject({ estado: "nota", motivo: "detenido" })
    }),
  )
})

const orden = process.platform === "win32" ? it.instance.skip : it.instance
const vive = (pid: number) => {
  // Un proceso ajeno o ausente lanza; aquí solo interesa si sigue.
  const r = Bun.spawnSync(["/bin/kill", "-0", String(pid)], { stderr: "ignore" })
  return r.exitCode === 0
}

describe("una orden manual detenida", () => {
  const lanzar = Effect.fnUntraced(function* (x: Effect.Success<ReturnType<typeof montar>>, id: SessionID, command: string) {
    const fs = yield* FSUtil.Service
    const { directory } = yield* TestInstance
    const lista = path.join(directory, "lista")
    const fibra = yield* x.prompt.shell({ sessionID: id, agent: "build", model: modelo, command }).pipe(Effect.forkChild)
    yield* pollWithTimeout(
      fs.existsSafe(lista).pipe(Effect.map((v) => (v ? true : undefined))),
      "la orden no arrancó",
      "10 seconds",
    )
    return { fibra, directory }
  })
  const salida = (m: SessionV1.WithParts) => m.parts.flatMap((p) => (p.type === "tool" && p.state.status === "completed" ? [p.state.output] : [])).join()

  orden(
    "cierra también a los descendientes que ignoran SIGTERM, conserva la salida y deja constancia para el modelo",
    () =>
      Effect.gen(function* () {
        const x = yield* montar()
        const { id } = yield* x.nueva()
        const { fibra, directory } = yield* lanzar(
          x,
          id,
          `echo parcial; sh -c 'trap "" TERM; echo $$ > hijo; touch lista; while :; do sleep 1; done' > /dev/null 2>&1 & sleep 60`,
        )
        const pid = Number(yield* Effect.promise(() => Bun.file(path.join(directory, "hijo")).text()))
        expect(vive(pid)).toBe(true)
        yield* x.prompt.cancel(id)
        const r = yield* Fiber.join(fibra)
        expect(vive(pid)).toBe(false)
        expect(salida(r)).toContain("parcial")
        expect(salida(r)).toContain("User aborted the command")
        expect(yield* x.avisa(id, yield* x.ultimo(id), ["exit:1"])).toMatchObject({ estado: "nota", motivo: "detenido" })
        expect(yield* x.llm.calls).toBe(0)
        yield* x.hecho(id, "sigue")
        const visto = JSON.stringify((yield* x.llm.inputs).at(-1))
        expect(visto).toContain("parcial")
        expect(visto).toContain("User aborted the command")
      }),
    30_000,
  )

  orden(
    "mientras escribe sin parar",
    () =>
      Effect.gen(function* () {
        const x = yield* montar()
        const { id } = yield* x.nueva()
        const { fibra } = yield* lanzar(x, id, `echo primera; touch lista; yes relleno`)
        yield* x.prompt.cancel(id)
        const r = yield* Fiber.join(fibra)
        expect(salida(r)).toContain("User aborted the command")
        yield* x.hecho(id, "sigue")
      }),
    30_000,
  )

  orden("antes de arrancar no ejecuta nada y queda anotada", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const dentro = yield* Deferred.make<void>()
      const seguir = yield* Deferred.make<void>()
      const cerrojo = yield* x.db
        .transaction(() => Deferred.succeed(dentro, undefined).pipe(Effect.andThen(Deferred.await(seguir))), {
          behavior: "immediate",
        })
        .pipe(Effect.forkChild)
      yield* Deferred.await(dentro)
      const fibra = yield* x.prompt
        .shell({ sessionID: id, agent: "build", model: modelo, command: "touch ejecutada" })
        .pipe(Effect.forkChild)
      yield* Effect.yieldNow
      const stop = yield* x.prompt.cancel(id).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Deferred.succeed(seguir, undefined)
      yield* Fiber.await(cerrojo)
      yield* Fiber.join(stop)
      const r = yield* Fiber.join(fibra)
      expect(salida(r)).toContain("User aborted the command before it started")
      expect(yield* Effect.promise(() => Bun.file(path.join(x.dir, "ejecutada")).exists())).toBe(false)
      expect(yield* x.avisa(id, yield* x.ultimo(id), ["exit:1"])).toMatchObject({ estado: "nota", motivo: "detenido" })
    }),
  )
})
