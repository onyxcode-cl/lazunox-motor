// Lazunox: ensayo de varios pedidos en momentos controlados del turno anterior. Lo usan pedidos-juntos.test.ts y pedidos-carga.test.ts.
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { spyOn } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Layer } from "effect"
import path from "path"
import { Plugin } from "../../src/plugin"
import { Session } from "@/session/session"
import type { SessionID } from "../../src/session/schema"
import { SessionCompaction } from "../../src/session/compaction"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionRunState } from "../../src/session/run-state"
import { SessionStatus } from "../../src/session/status"
import { Snapshot } from "../../src/snapshot"
import { testEffect } from "../lib/effect"
import { httpError, reply, TestLLMServer } from "../lib/llm-server"
import { raizSinServidor, reemplazos, useServerConfig } from "./bucle-util"

/** Lo que hace el gancho de cierre en cada prueba. */
export const gancho = { cierre: Effect.void as Effect.Effect<void> }
const conGancho = Layer.mock(Plugin.Service)({
  trigger: <Name extends string, Input, Output>(name: Name, _: Input, output: Output) =>
    (name === "experimental.session.stop" ? Effect.suspend(() => gancho.cierre) : Effect.void).pipe(Effect.as(output)),
  list: () => Effect.succeed([]),
  init: () => Effect.void,
})
const servidor = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })
export const it = testEffect(
  LayerNode.compile(LayerNode.group([raizSinServidor, servidor]), [...reemplazos, [Plugin.node, conGancho]]),
)

export const ceder = (veces: number) =>
  Effect.forEach(Array.from({ length: veces }), () => Effect.yieldNow, { discard: true })

/** Un punto de espera que solo detiene la primera vez. */
export const compuerta = () => {
  const llegada = Deferred.makeUnsafe<void>()
  const paso = Deferred.makeUnsafe<void>()
  return {
    llegada: Deferred.await(llegada),
    abrir: Deferred.succeed(paso, undefined).pipe(Effect.asVoid),
    parada: Deferred.succeed(llegada, undefined).pipe(Effect.andThen(Deferred.await(paso))),
    promesa: () => Effect.runPromise(Deferred.await(paso)),
  }
}

export const mensajes = (sessionID: SessionID) =>
  Effect.gen(function* () {
    return yield* (yield* Session.Service).messages({ sessionID })
  })

export const contenido = (msg: SessionV1.WithParts) =>
  msg.parts.flatMap((p) => (p.type === "text" && !p.synthetic ? [p.text] : [])).join("")

/** Envía y espera a que el pedido esté guardado y haya pedido su turno. */
export const enviar = (sessionID: SessionID, text: string, synthetic?: boolean) =>
  Effect.gen(function* () {
    const prompt = yield* SessionPrompt.Service
    const turnos = yield* SessionRunState.Service
    const original = turnos.ensureRunning
    const pedido = yield* Deferred.make<void>()
    const espia = spyOn(turnos, "ensureRunning").mockImplementation((...args) =>
      Deferred.succeed(pedido, undefined).pipe(Effect.andThen(original(...args))),
    )
    const envio = yield* prompt
      .prompt({ sessionID, agent: "build", parts: [{ type: "text", text, synthetic }] })
      .pipe(Effect.forkChild)
    yield* Deferred.await(pedido)
    yield* ceder(20)
    espia.mockRestore()
    return envio
  })

/** Detiene la primera llamada a un método que cumpla `cuando`, antes o después de hacerla. */
const detenerEn = Effect.fnUntraced(function* <S extends object>(
  servicio: S,
  metodo: keyof S & string,
  orden: "antes" | "despues",
  cuando: (...args: unknown[]) => boolean = () => true,
) {
  const puerta = compuerta()
  const original = servicio[metodo] as (...args: unknown[]) => Effect.Effect<unknown, unknown>
  const espia = spyOn(servicio, metodo as never).mockImplementation(((...args: unknown[]) => {
    if (!cuando(...args)) return original(...args)
    return orden === "antes"
      ? puerta.parada.pipe(Effect.andThen(original(...args)))
      : original(...args).pipe(Effect.tap(() => puerta.parada))
  }) as never)
  yield* Effect.addFinalizer(() => Effect.sync(() => espia.mockRestore()))
  return puerta
})

export const MOMENTOS = [
  "respondiendo",
  "herramienta",
  "instantanea",
  "lectura",
  "gancho",
  "resultado",
  "libre",
  "titulo",
  "reintento",
  "compactacion",
  "manual",
] as const
export type Momento = (typeof MOMENTOS)[number]

const consulta = (cuerpo: Record<string, unknown>) =>
  Array.isArray(cuerpo.messages) ? (cuerpo.messages as { role: string; content: unknown }[]) : []
const NOMBRES = ["PRIMERO", "SEGUNDO", "TERCERO", "CUARTO", "INTRUSO"]
/** Historial de una petición: cada mensaje como rol y, si nombra un pedido, su nombre. */
const resumir = (cuerpo: Record<string, unknown>) =>
  consulta(cuerpo).flatMap((m) => {
    if (m.role === "system") return []
    const texto = JSON.stringify(m.content ?? "")
    const nombres = NOMBRES.filter((n) => texto.includes(`"${n}`))
    return [m.role[0] + (nombres.length ? `:${nombres.join("+")}` : "")]
  })
const esAuxiliar = (cuerpo: Record<string, unknown>) => JSON.stringify(cuerpo).includes("Generate only the final conversation title")

/** Sesión con el primer pedido en marcha y detenida justo en `momento`. `soltar` lo deja seguir. */
export const detenida = Effect.fnUntraced(function* (momento: Momento, pasos?: number) {
  const { llm, dir } = yield* useServerConfig()
  if (pasos) {
    const archivo = path.join(dir, "opencode.json")
    const config = yield* Effect.promise(() => Bun.file(archivo).json())
    yield* Effect.promise(() => Bun.write(archivo, JSON.stringify({ ...config, agent: { build: { steps: pasos } } })))
  }
  const prompt = yield* SessionPrompt.Service
  const sessions = yield* Session.Service
  const estados = yield* SessionStatus.Service
  const session = yield* sessions.create({
    ...(momento === "titulo" ? {} : { title: "Lazunox" }),
    permission: [{ permission: "*", pattern: "*", action: "allow" }],
  })
  const id = session.id
  const base = { llm, prompt, id, sessions, estados }
  const respuestas = ["dos", "tres", "cuatro"].map((t) => reply().text(t).stop())
  // Un pedido corto ya sirve de título y no hace falta pedirlo.
  const texto = momento === "titulo" ? "PRIMERO " + "detalle ".repeat(40) : "PRIMERO"
  const primero = () => prompt.prompt({ sessionID: id, agent: "build", parts: [{ type: "text", text: texto }] })
  const conPuerta = Effect.fnUntraced(function* (puerta: ReturnType<typeof compuerta>) {
    yield* llm.push(reply().text("uno").stop(), ...respuestas)
    const turno = yield* primero().pipe(Effect.forkChild)
    yield* puerta.llegada
    return { ...base, turno, soltar: puerta.abrir }
  })
  const archivo = path.join(dir, "seguir")
  const orden = `while [ ! -f ${archivo} ]; do sleep 0.02; done; echo hecho`
  const crear = Effect.promise(() => Bun.write(archivo, "ya")).pipe(Effect.asVoid)

  switch (momento) {
    case "respondiendo": {
      const puerta = compuerta()
      yield* llm.push(reply().wait(puerta.promesa()).text("uno").stop(), ...respuestas)
      const turno = yield* primero().pipe(Effect.forkChild)
      yield* llm.wait(1)
      while ((yield* mensajes(id)).length < 2) yield* Effect.yieldNow
      return { ...base, turno, soltar: puerta.abrir }
    }
    case "herramienta": {
      yield* llm.push(reply().tool("bash", { command: orden, description: "Espera" }), ...respuestas)
      const turno = yield* primero().pipe(Effect.forkChild)
      const corriendo = mensajes(id).pipe(
        Effect.map((ms) => ms.some((m) => m.parts.some((p) => p.type === "tool" && p.state.status === "running"))),
      )
      while (!(yield* corriendo)) yield* Effect.sleep(5)
      return { ...base, turno, soltar: crear }
    }
    case "instantanea":
      return yield* conPuerta(yield* detenerEn(yield* Snapshot.Service, "patchHasta", "despues"))
    case "lectura":
      // El bucle ya leyó el historial y va a crear la respuesta.
      return yield* conPuerta(yield* detenerEn(yield* SessionRunState.Service, "seen", "despues"))
    case "gancho": {
      const puerta = compuerta()
      gancho.cierre = puerta.parada
      yield* Effect.addFinalizer(() => Effect.sync(() => void (gancho.cierre = Effect.void)))
      return yield* conPuerta(puerta)
    }
    case "resultado": {
      // Tras el gancho solo queda leer la respuesta que se devuelve.
      let cerrado = false
      gancho.cierre = Effect.sync(() => void (cerrado = true))
      yield* Effect.addFinalizer(() => Effect.sync(() => void (gancho.cierre = Effect.void)))
      return yield* conPuerta(yield* detenerEn(sessions, "findMessage", "despues", () => cerrado))
    }
    case "libre":
      return yield* conPuerta(
        yield* detenerEn(estados, "set", "antes", (_, s) => (s as SessionStatus.Info).type === "idle"),
      )
    case "titulo": {
      const puerta = compuerta()
      yield* llm.pushMatch(
        (hit) => JSON.stringify(hit.body).includes("Generate only the final conversation title"),
        reply().wait(puerta.promesa()).text("Un título").stop(),
      )
      yield* llm.push(reply().text("uno").stop(), ...respuestas)
      const turno = yield* primero().pipe(Effect.forkChild)
      yield* llm.wait(2)
      while ((yield* estados.get(id)).type !== "idle") yield* Effect.sleep(5)
      return { ...base, turno, soltar: puerta.abrir }
    }
    case "reintento": {
      yield* llm.push(
        httpError(429, { error: { message: "Too many requests" } }, { "retry-after": "30" }),
        ...respuestas,
      )
      const turno = yield* primero().pipe(Effect.forkChild)
      while ((yield* estados.get(id)).type !== "retry") yield* Effect.sleep(5)
      return { ...base, turno, soltar: Effect.void }
    }
    case "compactacion": {
      const puerta = compuerta()
      yield* llm.push(
        reply().text("uno").stop(),
        reply().wait(puerta.promesa()).text("## Goal\n- resumen de prueba").stop(),
        ...respuestas,
      )
      yield* primero()
      const compactacion = yield* SessionCompaction.Service
      const user = (yield* mensajes(id)).find((m) => m.info.role === "user")!.info as SessionV1.User
      yield* compactacion.create({ sessionID: id, agent: "build", model: user.model, auto: false })
      const turno = yield* prompt.loop({ sessionID: id }).pipe(Effect.forkChild)
      yield* llm.wait(2)
      return { ...base, turno, soltar: puerta.abrir }
    }
    case "manual": {
      yield* llm.push(...respuestas)
      const turno = yield* prompt.shell({ sessionID: id, agent: "build", command: orden }).pipe(Effect.orDie, Effect.forkChild)
      while ((yield* mensajes(id)).length < 2) yield* Effect.sleep(5)
      return { ...base, turno, soltar: crear }
    }
  }
})

/** Espera a que la sesión quede libre y no pida nada más. */
export const asentar = Effect.fnUntraced(function* (id: SessionID) {
  const estados = yield* SessionStatus.Service
  while ((yield* estados.get(id)).type !== "idle") yield* Effect.sleep(5)
  yield* ceder(300)
  while ((yield* estados.get(id)).type !== "idle") yield* Effect.sleep(5)
})

export const cliente = (fiber: Fiber.Fiber<SessionV1.WithParts, unknown>) =>
  Fiber.await(fiber).pipe(
    Effect.timeoutOption("8 seconds"),
    Effect.map((o) => {
      if (o._tag === "None") return "SIN RESPUESTA"
      if (Exit.isFailure(o.value)) return "FALLO"
      const m = o.value.value
      const error = m.info.role === "assistant" && m.info.error ? `!${m.info.error.name}` : ""
      return m.info.role === "assistant" ? contenido(m) + error : `(${m.info.role})`
    }),
  )

export const ensayo = Effect.fnUntraced(function* (momento: Momento, cuantos: number) {
  const s = yield* detenida(momento)
  const textos = NOMBRES.slice(1, 1 + cuantos)
  const envios = yield* Effect.forEach(textos, (t) => enviar(s.id, t))
  yield* s.soltar
  const clientes = yield* Effect.forEach([s.turno, ...envios], cliente)
  yield* asentar(s.id)
  const msgs = yield* mensajes(s.id)
  const nombre = (id: string) => {
    const m = msgs.find((x) => x.info.id === id)
    return m ? contenido(m).split(" ")[0] || "(otro)" : "?"
  }
  return {
    ...s,
    msgs,
    peticiones: (yield* s.llm.inputs).filter((i) => !esAuxiliar(i)).map((i) => resumir(i).join(" ")),
    cuerpos: (yield* s.llm.inputs).filter((i) => !esAuxiliar(i)),
    respuestas: msgs.flatMap((m) => (m.info.role === "assistant" ? [`${contenido(m) || "-"}→${nombre(m.info.parentID)}`] : [])),
    clientes,
  }
})
