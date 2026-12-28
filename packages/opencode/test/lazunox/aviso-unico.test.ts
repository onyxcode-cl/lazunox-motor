import { afterEach, describe, expect } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Deferred, Effect, Exit, Fiber, Scope } from "effect"
import { Agent } from "../../src/agent/agent"
import { BackgroundJob } from "@/background/job"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Config } from "@/config/config"
import { Session } from "@/session/session"
import type { SessionPrompt } from "../../src/session/prompt"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { SessionRunState } from "@/session/run-state"
import { SessionStatus } from "@/session/status"
import { Parada } from "@/session/parada"
import { TaskTool, type TaskPromptOps } from "../../src/tool/task"
import { MENSAJE_REANUDAR, TaskWaitTool, reanudarAyudante } from "../../src/tool/task-gestion"
import { TrabajosDisco } from "../../src/tool/shell/trabajos-disco"
import { Trabajos } from "../../src/tool/trabajos"
import { Truncate } from "@/tool/truncate"
import { Provider } from "@/provider/provider"
import { ToolRegistry } from "@/tool/registry"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { InstanceState } from "@/effect/instance-state"
import { disposeAllInstances } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"

// Lazunox: al terminar un ayudante de fondo, la sesión padre se despierta UNA sola vez (un solo mensaje sintético).

const ref = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") }

const bg = testEffect(
  LayerNode.compile(
    LayerNode.group([
      Agent.node,
      BackgroundJob.node,
      EventV2Bridge.node,
      Config.node,
      CrossSpawnSpawner.node,
      Session.node,
      SessionProjector.node,
      SessionRunState.node,
      SessionStatus.node,
      Truncate.node,
      Provider.node,
      ToolRegistry.node,
      Database.node,
      RuntimeFlags.node,
      Ripgrep.node,
    ]),
    [[RuntimeFlags.node, RuntimeFlags.layer({ experimentalBackgroundSubagents: true })]],
  ),
)

const creados: string[] = []
afterEach(async () => {
  for (const id of creados.splice(0)) {
    TrabajosDisco.removeMarker(id)
    TrabajosDisco.removeTombstone(id)
  }
  TrabajosDisco.forgetSwept()
  await disposeAllInstances()
})

const seed = Effect.fn("AvisoUnicoTest.seed")(function* () {
  const session = yield* Session.Service
  const chat = yield* session.create({ title: "Padre" })
  const user = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID: chat.id,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  const assistant: SessionV1.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    parentID: user.id,
    sessionID: chat.id,
    mode: "build",
    agent: "build",
    cost: 0,
    path: { cwd: "/tmp", root: "/tmp" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    time: { created: Date.now() },
  }
  yield* session.updateMessage(assistant)
  return { chat, assistant }
})

function reply(input: SessionPrompt.PromptInput, text: string): SessionV1.WithParts {
  const id = MessageID.ascending()
  return {
    info: {
      id,
      role: "assistant",
      parentID: input.messageID ?? MessageID.ascending(),
      sessionID: input.sessionID,
      mode: input.agent ?? "general",
      agent: input.agent ?? "general",
      cost: 0,
      path: { cwd: "/tmp", root: "/tmp" },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: ref.modelID,
      providerID: ref.providerID,
      time: { created: Date.now() },
      finish: "stop",
    },
    parts: [{ id: PartID.ascending(), messageID: id, sessionID: input.sessionID, type: "text", text }],
  }
}

/**
 * Modelo falso que cuenta llamadas. El padre contesta al instante; cada hija espera a que se abra `puerta` (así las
 * carreras no dependen de tiempos). El prompt «falla» termina con defecto.
 */
const modelo = (chatID: string) =>
  Effect.gen(function* () {
    const puerta = yield* Deferred.make<void>()
    const llamadas: { sessionID: string; text: string }[] = []
    const ops: TaskPromptOps = {
      cancel: () => Effect.void,
      resolvePromptParts: (template) => Effect.succeed([{ type: "text" as const, text: template }]),
      prompt: (input) =>
        Effect.suspend(() => {
          const first = input.parts[0]
          const text = first && first.type === "text" ? first.text : ""
          llamadas.push({ sessionID: input.sessionID, text })
          if (input.sessionID === chatID) return Effect.succeed(reply(input, "ok"))
          return Deferred.await(puerta).pipe(
            Effect.andThen(
              text === "falla" ? Effect.die(new Error("fallo del modelo")) : Effect.succeed(reply(input, `informe ${text}`)),
            ),
          )
        }),
    }
    return {
      ops,
      abrir: Deferred.succeed(puerta, undefined),
      alPadre: () => llamadas.filter((l) => l.sessionID === chatID).map((l) => l.text),
      aHijas: () => llamadas.filter((l) => l.sessionID !== chatID).map((l) => l.text),
    }
  })

/** Espera a que lleguen `n` avisos y deja un margen para que aparezca uno de más (no hay señal de «no habrá otro»). */
const avisos = (alPadre: () => string[], n: number) =>
  pollWithTimeout(
    Effect.sync(() => (alPadre().length >= n ? true : undefined)),
    `no llegaron ${n} avisos`,
  ).pipe(Effect.andThen(Effect.sleep("200 millis")), Effect.andThen(Effect.sync(() => alPadre().length)))

const tarea = (
  chat: { id: SessionID },
  assistant: { id: MessageID },
  ops: TaskPromptOps,
  params: { prompt: string; background: boolean; task_id?: string },
) =>
  Effect.gen(function* () {
    const def = yield* (yield* TaskTool).init()
    const r = yield* def.execute(
      { description: `ayudante ${params.prompt}`, subagent_type: "general", ...params },
      {
        sessionID: chat.id,
        messageID: assistant.id,
        agent: "build",
        abort: new AbortController().signal,
        extra: { promptOps: ops },
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      },
    )
    creados.push(r.metadata.sessionId as string)
    return r.metadata.sessionId as string
  })

/** Hija con lápida, como la que deja el arranque tras un reinicio. */
const perdido = (parentID: SessionID) =>
  Effect.gen(function* () {
    const hija = yield* (yield* Session.Service).create({ parentID, title: "hija perdida", agent: "general" })
    creados.push(hija.id)
    TrabajosDisco.writeTombstone({
      id: hija.id,
      tipo: "ayudante",
      sessionID: parentID,
      directory: yield* InstanceState.directory,
      titulo: "hija perdida",
      inicio: Date.now() - 5000,
    })
    return hija.id
  })

const enPerdidos = (parentID: SessionID, id: string) => TrabajosDisco.tombstonesOf(parentID).some((l) => l.id === id)

describe("H-A1: dos «Reanudar» a la vez", () => {
  for (const veces of [2, 5]) {
    bg.instance(`${veces} reanudaciones concurrentes: un turno en la hija y UN aviso al padre`, () =>
      Effect.gen(function* () {
        const { chat } = yield* seed()
        const m = yield* modelo(chat.id)
        const id = yield* perdido(chat.id)
        const scope = yield* Scope.Scope
        const resultados = yield* Effect.all(
          Array.from({ length: veces }, () => reanudarAyudante({ sessionID: chat.id, id, prompt: m.ops, scope })),
          { concurrency: "unbounded" },
        )
        yield* m.abrir
        const total = yield* avisos(m.alPadre, 1)
        console.log("[H-A1]", { resultados, turnosHija: m.aHijas().length, avisosPadre: total })
        expect(m.aHijas()).toEqual([MENSAJE_REANUDAR])
        expect(total).toBe(1)
        expect(resultados.filter((r) => r.ok).length).toBe(1)
        expect(resultados.filter((r) => !r.ok && r.motivo === "ya_en_curso").length).toBe(veces - 1)
      }),
    )
  }

  bg.instance("control: repetir «Reanudar» después de terminar no relanza ni avisa otra vez", () =>
    Effect.gen(function* () {
      const { chat } = yield* seed()
      const m = yield* modelo(chat.id)
      const id = yield* perdido(chat.id)
      const scope = yield* Scope.Scope
      yield* m.abrir
      expect(yield* reanudarAyudante({ sessionID: chat.id, id, prompt: m.ops, scope })).toEqual({ ok: true })
      yield* avisos(m.alPadre, 1)
      expect(yield* reanudarAyudante({ sessionID: chat.id, id, prompt: m.ops, scope })).toEqual({
        ok: false,
        motivo: "no_existe",
      })
      expect(m.aHijas().length).toBe(1)
      expect(m.alPadre().length).toBe(1)
    }),
  )
})

describe("H-A1b: el reclamo es atómico por id y se puede retomar", () => {
  bg.instance("la hija termina al instante: el segundo «Reanudar» paralelo recibe ya_en_curso", () =>
    Effect.gen(function* () {
      const { chat } = yield* seed()
      const m = yield* modelo(chat.id)
      const id = yield* perdido(chat.id)
      const scope = yield* Scope.Scope
      yield* m.abrir
      const resultados = yield* Effect.all(
        [0, 1].map(() => reanudarAyudante({ sessionID: chat.id, id, prompt: m.ops, scope })),
        { concurrency: "unbounded" },
      )
      const total = yield* avisos(m.alPadre, 1)
      console.log("[H-A1b instantánea]", { resultados, turnosHija: m.aHijas().length, avisosPadre: total })
      expect(resultados).toContainEqual({ ok: true })
      expect(resultados).toContainEqual({ ok: false, motivo: "ya_en_curso" })
      expect(m.aHijas().length).toBe(1)
      expect(total).toBe(1)
    }),
  )

  bg.instance("el arranque falla en el primer intento: queda la lápida y el segundo sí reanuda", () =>
    Effect.gen(function* () {
      const { chat } = yield* seed()
      const m = yield* modelo(chat.id)
      const id = yield* perdido(chat.id)
      const scope = yield* Scope.Scope
      const jobs = yield* BackgroundJob.Service
      const roto = BackgroundJob.Service.of({ ...jobs, start: () => Effect.die(new Error("no arranca")) })
      const primero = yield* reanudarAyudante({ sessionID: chat.id, id, prompt: m.ops, scope }).pipe(
        Effect.provideService(BackgroundJob.Service, roto),
        Effect.exit,
      )
      expect(Exit.isFailure(primero)).toBe(true)
      expect(enPerdidos(chat.id, id)).toBe(true)
      expect(yield* reanudarAyudante({ sessionID: chat.id, id, prompt: m.ops, scope })).toEqual({ ok: true })
      yield* m.abrir
      expect(yield* avisos(m.alPadre, 1)).toBe(1)
      expect(m.aHijas()).toEqual([MENSAJE_REANUDAR])
      expect(enPerdidos(chat.id, id)).toBe(false)
    }),
  )
})

describe("el aviso queda ligado al trabajo que arrancó", () => {
  // Mismo registro real. Solo se detiene al solicitante justo después de arrancar, que es donde antes se iba sin dejar el aviso suscrito.
  const pausado = (jobs: BackgroundJob.Interface, arrancado: Deferred.Deferred<void>, seguir: Deferred.Deferred<void>) =>
    BackgroundJob.Service.of({
      ...jobs,
      start: (input) =>
        jobs.start(input).pipe(
          Effect.tap(() => Deferred.succeed(arrancado, undefined)),
          Effect.tap(() => Deferred.await(seguir)),
        ),
    })

  for (const via of ["Reanudar", "task"] as const) {
    bg.instance(`${via}: si el solicitante se va justo después de arrancar, el aviso llega igual y una sola vez`, () =>
      Effect.gen(function* () {
        const { chat, assistant } = yield* seed()
        const m = yield* modelo(chat.id)
        const id = yield* perdido(chat.id)
        const scope = yield* Scope.Scope
        const jobs = yield* BackgroundJob.Service
        const arrancado = yield* Deferred.make<void>()
        const seguir = yield* Deferred.make<void>()
        const pedido =
          via === "Reanudar"
            ? reanudarAyudante({ sessionID: chat.id, id, prompt: m.ops, scope }).pipe(Effect.asVoid)
            : tarea(chat, assistant, m.ops, { prompt: "sigue", background: true, task_id: id }).pipe(Effect.asVoid)
        const solicitante = yield* pedido.pipe(
          Effect.provideService(BackgroundJob.Service, pausado(jobs, arrancado, seguir)),
          Effect.forkChild({ startImmediately: true }),
        )
        yield* Deferred.await(arrancado)
        const corte = yield* Fiber.interrupt(solicitante).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.succeed(seguir, undefined)
        yield* Fiber.join(corte)
        expect((yield* jobs.get(id))?.status).toBe("running")
        yield* m.abrir
        expect(yield* avisos(m.alPadre, 1)).toBe(1)
        expect(m.aHijas()).toEqual([via === "Reanudar" ? MENSAJE_REANUDAR : "sigue"])
      }),
    )
  }

  // La espera lee el registro por id. Aquí la primera lectura se retiene hasta después de que otro arranque use el mismo id.
  bg.instance("la hija termina enseguida y otro arranque usa el mismo id antes de la lectura: cada resultado se avisa una vez", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const m = yield* modelo(chat.id)
      const id = yield* perdido(chat.id)
      const scope = yield* Scope.Scope
      const jobs = yield* BackgroundJob.Service
      const leer = yield* Deferred.make<void>()
      const esperas = { n: 0 }
      const lento = BackgroundJob.Service.of({
        ...jobs,
        wait: (input) =>
          Effect.suspend(() => (esperas.n++ === 0 ? Deferred.await(leer).pipe(Effect.andThen(jobs.wait(input))) : jobs.wait(input))),
      })
      yield* m.abrir
      expect(
        yield* reanudarAyudante({ sessionID: chat.id, id, prompt: m.ops, scope }).pipe(
          Effect.provideService(BackgroundJob.Service, lento),
        ),
      ).toEqual({ ok: true })
      yield* pollWithTimeout(
        jobs.get(id).pipe(Effect.map((job) => (job?.status === "completed" ? true : undefined))),
        "la hija reanudada no terminó",
      )
      // El otro arranque ya sustituyó el trabajo terminado, o aguarda a que la primera espera recoja el suyo: en ambos casos toca leer.
      const sustituido = yield* Deferred.make<void>()
      const observado = BackgroundJob.Service.of({
        ...jobs,
        get: (jobID) => Deferred.succeed(sustituido, undefined).pipe(Effect.andThen(jobs.get(jobID))),
        start: (input) => jobs.start(input).pipe(Effect.tap(() => Deferred.succeed(sustituido, undefined))),
      })
      const otro = yield* tarea(chat, assistant, m.ops, { prompt: "sigue", background: true, task_id: id }).pipe(
        Effect.provideService(BackgroundJob.Service, observado),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* Deferred.await(sustituido)
      yield* Deferred.succeed(leer, undefined)
      yield* Fiber.join(otro)
      yield* avisos(m.alPadre, 2)
      const textos = m.alPadre()
      console.log("[espera ligada]", { turnosHija: m.aHijas(), avisos: textos.map((t) => /informe [^\n]{0,24}/.exec(t)?.[0]) })
      expect(m.aHijas()).toEqual([MENSAJE_REANUDAR, "sigue"])
      expect(textos.filter((t) => t.includes(`informe ${MENSAJE_REANUDAR}`)).length).toBe(1)
      expect(textos.filter((t) => t.includes("informe sigue")).length).toBe(1)
      expect(textos.length).toBe(2)
    }),
  )
})

describe("H-A2: «Reanudar» frente a task con task_id de la hija perdida", () => {
  for (const orden of ["reanudar primero", "task primero"] as const) {
    bg.instance(`concurrentes (${orden}): la orden del modelo llega y el padre recibe UN aviso`, () =>
      Effect.gen(function* () {
        const { chat, assistant } = yield* seed()
        const m = yield* modelo(chat.id)
        const id = yield* perdido(chat.id)
        const scope = yield* Scope.Scope
        const reanudar = reanudarAyudante({ sessionID: chat.id, id, prompt: m.ops, scope }).pipe(Effect.asVoid)
        const lanzar = tarea(chat, assistant, m.ops, { prompt: "sigue", background: true, task_id: id }).pipe(
          Effect.asVoid,
        )
        yield* Effect.all(orden === "reanudar primero" ? [reanudar, lanzar] : [lanzar, reanudar], {
          concurrency: "unbounded",
        })
        yield* m.abrir
        yield* (yield* BackgroundJob.Service).wait({ id })
        const total = yield* avisos(m.alPadre, 1)
        console.log("[H-A2 concurrente]", orden, { turnosHija: m.aHijas(), avisosPadre: total })
        expect(m.aHijas().filter((t) => t === "sigue").length).toBe(1)
        expect(total).toBe(1)
      }),
    )
  }

  // La carrera estrecha: «Reanudar» entra justo cuando `task` ya pasó `extend` (no había trabajo) y aún no hizo `start`.
  bg.instance("«Reanudar» entra mientras task está arrancando: la orden del modelo no se pierde y hay UN aviso", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const m = yield* modelo(chat.id)
      const id = yield* perdido(chat.id)
      const scope = yield* Scope.Scope
      const jobs = yield* BackgroundJob.Service
      const fibra = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>()
      const contexto = yield* Effect.context<Effect.Services<ReturnType<typeof reanudarAyudante>>>()
      // Mismo registro real; solo se intercala «Reanudar» entre el `extend` y el `start` de `task`.
      const intercalado = BackgroundJob.Service.of({
        ...jobs,
        extend: (input) =>
          jobs.extend(input).pipe(
            Effect.tap(() =>
              reanudarAyudante({ sessionID: chat.id, id, prompt: m.ops, scope }).pipe(
                Effect.provide(contexto),
                Effect.forkIn(scope, { startImmediately: true }),
                Effect.flatMap((f) => Deferred.succeed(fibra, f)),
                Effect.andThen(Effect.sleep("300 millis")),
              ),
            ),
          ),
      })
      yield* tarea(chat, assistant, m.ops, { prompt: "sigue", background: true, task_id: id }).pipe(
        Effect.provideService(BackgroundJob.Service, intercalado),
      )
      const resultado = yield* Fiber.join(yield* Deferred.await(fibra))
      yield* m.abrir
      yield* jobs.wait({ id })
      const total = yield* avisos(m.alPadre, 1)
      console.log("[H-A2 intercalado]", { resultado, turnosHija: m.aHijas(), avisosPadre: total })
      expect(m.aHijas().filter((t) => t === "sigue").length).toBe(1)
      expect(total).toBe(1)
    }),
  )

  bg.instance("dos task con el mismo task_id a la vez: llegan las dos órdenes y hay UN aviso", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const m = yield* modelo(chat.id)
      const id = yield* perdido(chat.id)
      yield* Effect.all(
        ["una", "otra"].map((prompt) => tarea(chat, assistant, m.ops, { prompt, background: true, task_id: id })),
        { concurrency: "unbounded" },
      )
      yield* m.abrir
      yield* (yield* BackgroundJob.Service).wait({ id })
      const total = yield* avisos(m.alPadre, 1)
      console.log("[task x2]", { turnosHija: m.aHijas(), avisosPadre: total })
      expect(m.aHijas().toSorted()).toEqual(["otra", "una"])
      expect(total).toBe(1)
    }),
  )

  // Un fallo ya contado al coordinador es un final conocido: deja de figurar como perdido y se continúa con task_id, no con «Reanudar».
  bg.instance("task(task_id) en primer plano que falla: el coordinador recibe el error y ya no figura como perdido", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const m = yield* modelo(chat.id)
      const id = yield* perdido(chat.id)
      yield* m.abrir
      const salida = yield* tarea(chat, assistant, m.ops, { prompt: "falla", background: false, task_id: id }).pipe(
        Effect.exit,
      )
      creados.push(id)
      expect(Exit.isFailure(salida)).toBe(true)
      expect(enPerdidos(chat.id, id)).toBe(false)
      expect(
        yield* reanudarAyudante({ sessionID: chat.id, id, prompt: m.ops, scope: yield* Scope.Scope }),
      ).toEqual({ ok: false, motivo: "no_existe" })
      expect(yield* tarea(chat, assistant, m.ops, { prompt: "otra vez", background: false, task_id: id })).toBe(id)
      expect(m.aHijas()).toEqual(["falla", "otra vez"])
      expect(m.alPadre().length).toBe(0)
    }),
  )

  for (const background of [true, false]) {
    bg.instance(`task(task_id, ${background ? "fondo" : "primer plano"}) termina y después «Reanudar»: no repite`, () =>
      Effect.gen(function* () {
        const { chat, assistant } = yield* seed()
        const m = yield* modelo(chat.id)
        const id = yield* perdido(chat.id)
        const scope = yield* Scope.Scope
        const jobs = yield* BackgroundJob.Service
        yield* m.abrir
        yield* tarea(chat, assistant, m.ops, { prompt: "sigue", background, task_id: id })
        yield* jobs.wait({ id })
        if (background) yield* avisos(m.alPadre, 1)
        const perdidoTrasTerminar = enPerdidos(chat.id, id)
        const r = yield* reanudarAyudante({ sessionID: chat.id, id, prompt: m.ops, scope })
        yield* jobs.wait({ id })
        yield* Effect.sleep("200 millis")
        console.log("[H-A2 secuencial]", {
          background,
          perdidoTrasTerminar,
          resultado: r,
          turnosHija: m.aHijas(),
          avisosPadre: m.alPadre().length,
        })
        expect(r).toEqual({ ok: false, motivo: "no_existe" })
        expect(m.aHijas()).toEqual(["sigue"])
        expect(m.alPadre().length).toBe(background ? 1 : 0)
        expect(perdidoTrasTerminar).toBe(false)
      }),
    )
  }
})

describe("C-A3: controles del aviso", () => {
  bg.instance("ayudante de fondo lanzado con task: un aviso", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const m = yield* modelo(chat.id)
      yield* tarea(chat, assistant, m.ops, { prompt: "uno", background: true })
      yield* m.abrir
      expect(yield* avisos(m.alPadre, 1)).toBe(1)
      expect(m.aHijas()).toEqual(["uno"])
    }),
  )

  bg.instance("extend mientras corre (task_id): dos turnos en la hija y un aviso", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const m = yield* modelo(chat.id)
      const id = yield* tarea(chat, assistant, m.ops, { prompt: "uno", background: true })
      yield* tarea(chat, assistant, m.ops, { prompt: "dos", background: true, task_id: id })
      yield* m.abrir
      expect(yield* avisos(m.alPadre, 1)).toBe(1)
      expect(m.aHijas()).toEqual(["uno", "dos"])
      expect(m.alPadre()[0]).toContain("informe dos")
    }),
  )

  bg.instance("promoción de primer plano a fondo (dos veces): un aviso", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const m = yield* modelo(chat.id)
      const jobs = yield* BackgroundJob.Service
      const fibra = yield* tarea(chat, assistant, m.ops, { prompt: "uno", background: false }).pipe(
        Effect.forkChild({ startImmediately: true }),
      )
      const job = yield* pollWithTimeout(
        jobs.list().pipe(Effect.map((all) => (m.aHijas().length ? all[0] : undefined))),
        "la hija no arrancó",
      )
      yield* Effect.all([jobs.promote(job.id), jobs.promote(job.id)], { concurrency: "unbounded" })
      yield* Fiber.join(fibra)
      yield* m.abrir
      expect(yield* avisos(m.alPadre, 1)).toBe(1)
      expect(m.aHijas()).toEqual(["uno"])
    }),
  )

  // Al pasar a segundo plano, el resultado ya no vuelve por la primera llamada.
  bg.instance("ampliar en segundo plano un trabajo que corre en primer plano: pasa a segundo plano y avisa una sola vez", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const m = yield* modelo(chat.id)
      const id = yield* perdido(chat.id)
      const def = yield* (yield* TaskTool).init()
      const ctx = {
        sessionID: chat.id,
        messageID: assistant.id,
        agent: "build",
        abort: new AbortController().signal,
        extra: { promptOps: m.ops },
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }
      const primerPlano = yield* def
        .execute({ description: "primer plano", subagent_type: "general", prompt: "uno", task_id: id }, ctx)
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* pollWithTimeout(
        Effect.sync(() => (m.aHijas().length === 1 ? true : undefined)),
        "la hija no arrancó",
      )
      const ampliada = yield* def.execute(
        { description: "ampliación", subagent_type: "general", prompt: "dos", task_id: id, background: true },
        ctx,
      )
      expect(ampliada.output).toContain("Background task updated")
      // El trabajo pasa a segundo plano: la llamada de primer plano deja de esperar y el resultado llega en un solo aviso.
      expect((yield* Fiber.join(primerPlano)).output).toContain("Background task started")
      yield* m.abrir
      yield* pollWithTimeout(
        Effect.sync(() => (m.alPadre().length > 0 ? true : undefined)),
        "el padre no recibió el aviso",
      )
      yield* Effect.sleep("200 millis")
      expect(m.aHijas()).toEqual(["uno", "dos"])
      expect(m.alPadre().length).toBe(1)
      expect(m.alPadre()[0]).toContain("informe dos")
    }),
  )

  for (const caso of ["lo recoge", "vence antes"] as const) {
    bg.instance(`task_wait ${caso}: el coordinador recibe el informe una sola vez`, () =>
      Effect.gen(function* () {
        const { chat, assistant } = yield* seed()
        const m = yield* modelo(chat.id)
        const jobs = yield* BackgroundJob.Service
        const wait = yield* (yield* TaskWaitTool).init()
        const id = yield* tarea(chat, assistant, m.ops, { prompt: "uno", background: true })
        const lectura = yield* wait
          .execute(
            { ids: [id], timeout: caso === "lo recoge" ? 20 : 1 },
            {
              sessionID: chat.id,
              messageID: assistant.id,
              agent: "build",
              abort: new AbortController().signal,
              extra: { promptOps: m.ops },
              messages: [],
              metadata: () => Effect.void,
              ask: () => Effect.void,
            },
          )
          .pipe(Effect.forkChild({ startImmediately: true }))
        if (caso === "vence antes") expect((yield* Fiber.join(lectura)).output).toContain(`state="running"`)
        yield* m.abrir
        yield* jobs.wait({ id })
        if (caso === "lo recoge") expect((yield* Fiber.join(lectura)).output).toContain("informe uno")
        if (caso === "vence antes") yield* avisos(m.alPadre, 1)
        yield* Effect.sleep("200 millis")
        expect(m.alPadre().length).toBe(caso === "lo recoge" ? 0 : 1)
        expect(TrabajosDisco.readMarker(id)).toBeUndefined()
      }),
    )
  }

  bg.instance("task_wait recoge el informe antes de que la suscripción lea el final y no lo duplica", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const modeloHija = yield* modelo(chat.id)
      const jobs = yield* BackgroundJob.Service
      const leer = yield* Deferred.make<void>()
      const suscripcionLenta = BackgroundJob.Service.of({
        ...jobs,
        wait: (input) => Deferred.await(leer).pipe(Effect.andThen(jobs.wait(input))),
      })
      const id = yield* tarea(chat, assistant, modeloHija.ops, { prompt: "uno", background: true }).pipe(
        Effect.provideService(BackgroundJob.Service, suscripcionLenta),
      )
      const wait = yield* (yield* TaskWaitTool).init()
      const lectura = yield* wait.execute(
        { ids: [id], timeout: 20 },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: { promptOps: modeloHija.ops },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      ).pipe(Effect.forkChild({ startImmediately: true }))
      yield* modeloHija.abrir
      expect((yield* Fiber.join(lectura)).output).toContain("informe uno")
      yield* Deferred.succeed(leer, undefined)
      yield* pollWithTimeout(
        Effect.sync(() => (TrabajosDisco.readMarker(id) ? undefined : true)),
        "no se retiró el marcador tras recoger el resultado",
      )
      expect(modeloHija.alPadre()).toEqual([])
    }),
  )

  for (const ajena of [false, true]) {
    bg.instance(`task_wait de varios ayudantes no retiene el aviso de ${ajena ? "otra sesión" : "la siguiente ejecución del mismo id"}`, () =>
      Effect.gen(function* () {
        const padre = yield* seed()
        const lector = ajena ? yield* seed() : padre
        const uno = yield* modelo(padre.chat.id)
        const lento = yield* modelo(lector.chat.id)
        const jobs = yield* BackgroundJob.Service
        const wait = yield* (yield* TaskWaitTool).init()
        const id = yield* tarea(padre.chat, padre.assistant, uno.ops, { prompt: "uno", background: true })
        const otro = yield* tarea(lector.chat, lector.assistant, lento.ops, { prompt: "lento", background: true })
        const lectura = yield* wait.execute(
          { ids: [id, otro], timeout: 20 },
          {
            sessionID: lector.chat.id,
            messageID: lector.assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: { promptOps: lento.ops },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        ).pipe(Effect.forkChild({ startImmediately: true }))
        yield* uno.abrir
        yield* jobs.wait({ id })
        if (!ajena) {
          yield* tarea(padre.chat, padre.assistant, uno.ops, { prompt: "dos", background: true, task_id: id })
          yield* jobs.wait({ id })
        }
        // La sesión ajena no puede aplazar la entrega hasta que termine su propio ayudante.
        if (ajena)
          yield* pollWithTimeout(
            Effect.sync(() => uno.alPadre()[0]),
            "el aviso quedó retenido mientras task_wait esperaba a otro ayudante",
            "2 seconds",
          )
        yield* lento.abrir
        const resultado = (yield* Fiber.join(lectura)).output
        expect(resultado).toContain(ajena ? 'state="desconocido"' : "informe uno")
        expect(resultado).toContain("informe lento")
        expect(resultado).not.toContain(ajena ? "informe uno" : "informe dos")
        yield* pollWithTimeout(
          Effect.sync(() => (TrabajosDisco.readMarker(id) ? undefined : true)),
          "no se retiró el marcador del resultado",
        )
        expect(uno.alPadre()).toHaveLength(1)
        expect(uno.alPadre()[0]).toContain(ajena ? "informe uno" : "informe dos")
        expect(lento.alPadre()).toEqual([])
      }),
    )
  }

  for (const detenido of [true, false]) {
    bg.instance(`el turno que lanzó el trabajo ${detenido ? "se detuvo: el aviso se guarda sin abrir otro" : "sigue vivo: el aviso abre turno"}`, () =>
      Effect.gen(function* () {
        const { chat, assistant } = yield* seed()
        const m = yield* modelo(chat.id)
        const database = yield* Database.Service
        const sinTurno: (boolean | undefined)[] = []
        const ops: TaskPromptOps = {
          ...m.ops,
          prompt: (input) => {
            if (input.sessionID === chat.id) sinTurno.push(input.noReply)
            return m.ops.prompt(input)
          },
        }
        yield* tarea(chat, assistant, ops, { prompt: "uno", background: true })
        // Lo que deja «Detener» sobre el pedido en marcha: una parada que lo cubre.
        if (detenido) yield* Parada.cortar(database.db, chat.id, Date.now())
        yield* m.abrir
        expect(yield* avisos(m.alPadre, 1)).toBe(1)
        expect(sinTurno).toEqual([detenido ? true : undefined])
        expect(m.aHijas()).toEqual(["uno"])
      }),
    )
  }

  bg.instance("ampliado en segundo plano y detenido antes de terminar: ni aviso ni relanzamiento", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const m = yield* modelo(chat.id)
      const jobs = yield* BackgroundJob.Service
      const primerPlano = yield* tarea(chat, assistant, m.ops, { prompt: "uno", background: false }).pipe(
        Effect.exit,
        Effect.forkChild({ startImmediately: true }),
      )
      const job = yield* pollWithTimeout(
        jobs.list().pipe(Effect.map((all) => (m.aHijas().length ? all[0] : undefined))),
        "la hija no arrancó",
      )
      yield* tarea(chat, assistant, m.ops, { prompt: "dos", background: true, task_id: job.id })
      yield* jobs.cancel(job.id)
      yield* Fiber.await(primerPlano)
      yield* m.abrir
      yield* Effect.sleep("200 millis")
      expect((yield* jobs.get(job.id))?.status).toBe("cancelled")
      expect(
        yield* reanudarAyudante({ sessionID: chat.id, id: job.id, prompt: m.ops, scope: yield* Scope.Scope }),
      ).toEqual({ ok: false, motivo: "no_existe" })
      expect({ avisos: m.alPadre().length, turnosHija: m.aHijas(), marcador: TrabajosDisco.readMarker(job.id) }).toEqual({
        avisos: 0,
        turnosHija: ["uno"],
        marcador: undefined,
      })
    }),
  )

  bg.instance("cancelado no avisa ni se relanza; otro ayudante de la misma sesión sí entrega su aviso", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const m = yield* modelo(chat.id)
      const jobs = yield* BackgroundJob.Service
      const cancelado = yield* tarea(chat, assistant, m.ops, { prompt: "cancelado", background: true })
      const otro = yield* tarea(chat, assistant, m.ops, { prompt: "otro", background: true })
      expect(yield* Trabajos.terminar(jobs, chat.id, cancelado)).toBe(true)
      yield* m.abrir
      expect(yield* avisos(m.alPadre, 1)).toBe(1)
      expect(m.alPadre()[0]).toContain(`<task id="${otro}"`)
      expect(
        yield* reanudarAyudante({ sessionID: chat.id, id: cancelado, prompt: m.ops, scope: yield* Scope.Scope }),
      ).toEqual({ ok: false, motivo: "no_existe" })
      expect(m.aHijas()).toEqual(["cancelado", "otro"])
    }),
  )

  bg.instance("dos hijas perdidas reanudadas a la vez: un aviso por cada una", () =>
    Effect.gen(function* () {
      const { chat } = yield* seed()
      const m = yield* modelo(chat.id)
      const ids = [yield* perdido(chat.id), yield* perdido(chat.id)]
      const scope = yield* Scope.Scope
      expect(
        yield* Effect.all(
          ids.map((id) => reanudarAyudante({ sessionID: chat.id, id, prompt: m.ops, scope })),
          { concurrency: "unbounded" },
        ),
      ).toEqual([{ ok: true }, { ok: true }])
      yield* m.abrir
      expect(yield* avisos(m.alPadre, 2)).toBe(2)
      expect(ids.map((id) => m.alPadre().filter((t) => t.includes(`<task id="${id}"`)).length)).toEqual([1, 1])
    }),
  )

  bg.instance("reanudación que falla: un aviso de error y el reintento con task_id sigue disponible", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const m = yield* modelo(chat.id)
      const id = yield* perdido(chat.id)
      const jobs = yield* BackgroundJob.Service
      const roto: TaskPromptOps = {
        ...m.ops,
        prompt: (input) =>
          input.sessionID === chat.id ? m.ops.prompt(input) : Effect.die(new Error("fallo del modelo")),
      }
      expect(
        yield* reanudarAyudante({ sessionID: chat.id, id, prompt: roto, scope: yield* Scope.Scope }),
      ).toEqual({ ok: true })
      expect(yield* avisos(m.alPadre, 1)).toBe(1)
      expect(m.alPadre()[0]).toContain(`state="error"`)
      yield* m.abrir
      yield* tarea(chat, assistant, m.ops, { prompt: "reintento", background: true, task_id: id })
      yield* jobs.wait({ id })
      expect(yield* avisos(m.alPadre, 2)).toBe(2)
      expect(m.aHijas()).toEqual(["reintento"])
    }),
  )
})
