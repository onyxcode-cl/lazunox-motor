import { afterEach, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { PausaCompactacion } from "@/session/pausa-compactacion"
import { SessionRunState } from "@/session/run-state"
import { Session } from "@/session/session"
import { MessageID, SessionID } from "@/session/schema"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { httpApiLayer, requestInDirectory } from "../server/httpapi-layer"
import { userMsg } from "./compactacion-util"

const it = testEffect(LayerNode.compile(PausaCompactacion.node))
const http = testEffect(
  Layer.mergeAll(
    LayerNode.compile(LayerNode.group([PausaCompactacion.node, Session.node, SessionRunState.node, Database.node])),
    httpApiLayer,
  ),
)

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

it.instance("reanudar mantiene el mismo intento y no afecta a otra sesión", () =>
  Effect.gen(function* () {
    const pausa = yield* PausaCompactacion.Service
    const id = SessionID.make("ses_pausa")
    const otro = SessionID.make("ses_otra")
    const messageID = MessageID.ascending()
    const control = (accion: "estado" | "pausar" | "reanudar") => pausa.control(id, { accion, messageID })
    const inicio = yield* Deferred.make<void>()
    const continuar = yield* Deferred.make<void>()
    const tarea = yield* pausa
      .procesar(id, messageID, (turno) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(inicio, undefined)
          yield* Deferred.await(continuar)
          yield* turno.esperar
          expect(yield* turno.confirmar).toBe(false)
          expect((yield* control("pausar")).estado).toBe("error")
          return "continue" as const
        }),
      )
      .pipe(Effect.forkChild)
    yield* Deferred.await(inicio)
    expect(yield* control("pausar")).toEqual({ estado: "pausada", messageID })
    yield* Deferred.succeed(continuar, undefined)
    yield* Effect.yieldNow
    expect(tarea.pollUnsafe()).toBeUndefined()
    expect((yield* pausa.control(otro, { accion: "estado" })).estado).toBe("inactiva")
    expect((yield* pausa.control(id, { accion: "enviar", messageID: MessageID.ascending() })).estado).toBe("error")
    expect((yield* control("estado")).estado).toBe("pausada")
    expect((yield* control("reanudar")).estado).toBe("activa")
    expect(yield* Fiber.join(tarea)).toBe("continue")
    expect((yield* control("estado")).estado).toBe("inactiva")
  }),
)

for (const fin of ["fallo", "interrupción"] as const) {
  it.instance(`enviar queda sin autorización si el resumen termina con ${fin}`, () =>
    Effect.gen(function* () {
      const pausa = yield* PausaCompactacion.Service
      const id = SessionID.make("ses_pausa")
      const messageID = MessageID.ascending()
      const confirmado = yield* Deferred.make<void>()
      const tarea = yield* pausa
        .procesar(id, messageID, (turno) =>
          Effect.gen(function* () {
            yield* pausa.control(id, { accion: "pausar", messageID })
            expect(yield* turno.confirmar).toBe(true)
            yield* Deferred.succeed(confirmado, undefined)
            if (fin === "interrupción") yield* Effect.never
            return "stop" as const
          }),
        )
        .pipe(Effect.forkChild({ startImmediately: true }))
      const envio = yield* pausa.control(id, { accion: "enviar", messageID }).pipe(Effect.forkChild)
      yield* Deferred.await(confirmado)
      if (fin === "interrupción") yield* Fiber.interrupt(tarea)
      expect(yield* Fiber.join(envio)).toEqual({ estado: "error", messageID })
      expect((yield* pausa.control(id, { accion: "estado" })).estado).toBe("inactiva")
    }),
  )
}

it.instance("desconectar el cliente durante el envío no desbloquea antes del resumen ni atasca la sesión", () =>
  Effect.gen(function* () {
    const pausa = yield* PausaCompactacion.Service
    const id = SessionID.make("ses_desconexion")
    const messageID = MessageID.ascending()
    const confirmado = yield* Deferred.make<void>()
    const terminar = yield* Deferred.make<void>()
    const tarea = yield* pausa
      .procesar(id, messageID, (turno) =>
        Effect.gen(function* () {
          yield* pausa.control(id, { accion: "pausar", messageID })
          expect(yield* turno.confirmar).toBe(true)
          yield* Deferred.succeed(confirmado, undefined)
          yield* Deferred.await(terminar)
          return "enviar" as const
        }),
      )
      .pipe(Effect.forkChild({ startImmediately: true }))
    const envio = yield* pausa.control(id, { accion: "enviar", messageID }).pipe(Effect.forkChild)
    yield* Deferred.await(confirmado)
    yield* Fiber.interrupt(envio)
    expect((yield* pausa.control(id, { accion: "estado" })).estado).toBe("activa")
    yield* Deferred.succeed(terminar, undefined)
    yield* Fiber.join(tarea)
    expect((yield* pausa.control(id, { accion: "estado" })).estado).toBe("inactiva")
  }),
)

http.instance("HTTP bloquea mensajes hasta el resumen y la liberación del turno, sin aceptar dos envíos", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const sesiones = yield* Session.Service
    const runState = yield* SessionRunState.Service
    const pausa = yield* PausaCompactacion.Service
    const { id } = yield* sesiones.create({})
    const info = yield* userMsg(id, "Pedido inicial")
    const messageID = MessageID.ascending()
    const post = (ruta: string, body: unknown) =>
      requestInDirectory(ruta, directory, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    const url = `/experimental/session/${id}/compactacion`
    const control = (accion: string) => post(url, { accion, messageID }).pipe(Effect.flatMap((r) => r.json))
    expect((yield* post(url, { accion: "pausar" })).status).toBe(400)
    expect(yield* control("estado")).toEqual({ estado: "inactiva" })
    const iniciado = yield* Deferred.make<void>()
    const procesar = yield* Deferred.make<void>()
    const confirmado = yield* Deferred.make<void>()
    const finalizar = yield* Deferred.make<void>()
    const salir = yield* Deferred.make<void>()
    const listo = yield* Deferred.make<void>()
    const tarea = yield* runState
      .ensureRunning(
        id,
        Effect.die("no debe cancelarse"),
        Effect.gen(function* () {
          const resultado = yield* pausa.procesar(id, messageID, (turno) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(iniciado, undefined)
              yield* Deferred.await(procesar)
              expect(yield* turno.confirmar).toBe(true)
              yield* Deferred.succeed(confirmado, undefined)
              yield* Deferred.await(finalizar)
              return "enviar" as const
            }),
          )
          expect(resultado).toBe("enviar")
          yield* Deferred.succeed(listo, undefined)
          yield* Deferred.await(salir)
          return { info, parts: [] }
        }),
      )
      .pipe(Effect.forkChild)
    yield* Deferred.await(iniciado)
    expect(yield* control("estado")).toEqual({ estado: "activa", messageID })
    expect(yield* control("pausar")).toEqual({ estado: "pausada", messageID })
    yield* Deferred.succeed(procesar, undefined)
    for (const path of ["message", "prompt_async"]) {
      const res = yield* post(`/session/${id}/${path}`, { parts: [{ type: "text", text: "No guardar aún" }] })
      expect(res.status).toBe(409)
      expect(yield* res.json).toMatchObject({ motivo: "ocupada" })
    }
    const envio = yield* control("enviar").pipe(Effect.forkChild)
    yield* Deferred.await(confirmado)
    expect(yield* control("enviar")).toEqual({ estado: "error", messageID })
    expect(envio.pollUnsafe()).toBeUndefined()
    yield* Deferred.succeed(finalizar, undefined)
    yield* Deferred.await(listo)
    expect(yield* control("estado")).toEqual({ estado: "activa", messageID })
    const prematuro = yield* post(`/session/${id}/prompt_async`, { parts: [{ type: "text", text: "Todavía no" }] })
    expect(prematuro.status).toBe(409)
    expect(envio.pollUnsafe()).toBeUndefined()
    yield* Deferred.succeed(salir, undefined)
    expect(yield* Fiber.join(envio)).toEqual({ estado: "finalizada", messageID })
    yield* Fiber.join(tarea)
    expect(yield* control("estado")).toEqual({ estado: "inactiva" })
    expect(yield* sesiones.messages({ sessionID: id })).toHaveLength(1)
  }),
)
