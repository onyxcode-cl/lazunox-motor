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
import fs from "node:fs"
import path from "node:path"
import { Agent } from "../../src/agent/agent"
import { BackgroundJob } from "@/background/job"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Config } from "@/config/config"
import { InstanceState } from "@/effect/instance-state"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { InstanceStore } from "@/project/instance-store"
import { Provider } from "@/provider/provider"
import { Session } from "@/session/session"
import type { SessionPrompt } from "../../src/session/prompt"
import { MessageID, PartID } from "../../src/session/schema"
import { SessionRunState } from "@/session/run-state"
import { SessionStatus } from "@/session/status"
import { TaskTool, avisoEnEntrega, type TaskPromptOps } from "../../src/tool/task"
import { MENSAJE_REANUDAR, TaskCancelTool, TaskListTool, TaskWaitTool, reanudarAyudante } from "../../src/tool/task-gestion"
import { TrabajosDisco } from "../../src/tool/shell/trabajos-disco"
import { Trabajos } from "../../src/tool/trabajos"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { disposeAllInstances } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"

// Lazunox: ¿un reinicio pierde el resultado de un ayudante de fondo o repite su trabajo?
// Sesiones, base de datos, registro de trabajos y marcadores en disco son los reales; solo el modelo (`prompt`) es un doble.

const ref = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") }
const it = testEffect(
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

afterEach(async () => {
  await disposeAllInstances()
  TrabajosDisco.forgetSwept()
  fs.rmSync(TrabajosDisco.dir(), { recursive: true, force: true })
})

const PID_MUERTO = 2_147_483_000
const rutaMarcador = (id: string) => path.join(TrabajosDisco.dir(), `${id}.json`)
const marcador = (id: string) => fs.existsSync(rutaMarcador(id))
const lapida = (id: string) => fs.existsSync(path.join(TrabajosDisco.dir(), `${id}.perdido.json`))

/** Cierra la instancia y la vuelve a cargar: vacía el registro en memoria. Sin la recarga, un segundo cierre no tendría nada que cerrar. */
const cerrarYAbrir = Effect.gen(function* () {
  const jobs = yield* BackgroundJob.Service
  const store = yield* InstanceStore.Service
  const directory = yield* InstanceState.directory
  yield* store.disposeAll()
  yield* store.load({ directory })
  TrabajosDisco.forgetSwept()
  expect(yield* jobs.list()).toEqual([])
})

/**
 * Muerte del motor sin aviso y arranque de otro: el disco queda como estaba en ese instante, con los marcadores a nombre de un proceso que
 * ya no existe, y el registro en memoria se vacía. El barrido lo hace después la propia herramienta, como en un arranque real.
 */
const morirYArrancar = Effect.gen(function* () {
  const dir = TrabajosDisco.dir()
  const antes = fs.existsSync(dir) ? fs.readdirSync(dir).map((n) => [n, fs.readFileSync(path.join(dir, n), "utf-8")]) : []
  yield* cerrarYAbrir
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  for (const [nombre, texto] of antes)
    fs.writeFileSync(
      path.join(dir, nombre),
      nombre.endsWith(".perdido.json") ? texto : JSON.stringify({ ...JSON.parse(texto), pid: PID_MUERTO, enginePid: PID_MUERTO }),
    )
  // Lo que hubiera barrido la recarga se hizo sobre el disco descartado.
  TrabajosDisco.forgetSwept()
})

function reply(input: SessionPrompt.PromptInput, text: string) {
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
  } satisfies SessionV1.WithParts
}

const textoDe = (input: SessionPrompt.PromptInput) => {
  const first = input.parts[0]
  return first?.type === "text" ? first.text : ""
}

/** Padre real y un modelo doble: «cuelga…» no termina nunca, «falla…» muere, lo demás contesta. Lo que llega al padre se guarda en la base. */
const escenario = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const jobs = yield* BackgroundJob.Service
  const scope = yield* Scope.Scope
  const directory = yield* InstanceState.directory
  const chat = yield* sessions.create({ title: "Padre" })
  const guardarUsuario = Effect.fnUntraced(function* (text?: string) {
    const user = yield* sessions.updateMessage({
      id: MessageID.ascending(),
      role: "user",
      sessionID: chat.id,
      agent: "build",
      model: ref,
      time: { created: Date.now() },
    })
    if (text !== undefined)
      yield* sessions.updatePart({ id: PartID.ascending(), sessionID: chat.id, messageID: user.id, type: "text", synthetic: true, text })
    return user
  })
  const user = yield* guardarUsuario()
  const assistant = reply({ sessionID: chat.id, messageID: user.id, agent: "build", parts: [] }, "").info
  yield* sessions.updateMessage(assistant)

  const alHijo: string[] = []
  const ops: TaskPromptOps = {
    cancel: () => Effect.void,
    resolvePromptParts: (template) => Effect.succeed([{ type: "text" as const, text: template }]),
    prompt: (input) => {
      const texto = textoDe(input)
      if (input.sessionID === chat.id) return guardarUsuario(texto).pipe(Effect.orDie, Effect.as(reply(input, "ok")))
      alHijo.push(texto)
      if (texto.startsWith("cuelga")) return Effect.never
      if (texto.startsWith("falla")) return Effect.die(new Error("boom"))
      return Effect.succeed(reply(input, `informe de ${texto}`))
    },
  }
  const ctx = (promptOps: TaskPromptOps, alPasar = Effect.void) => ({
    sessionID: chat.id,
    messageID: assistant.id,
    agent: "build",
    abort: new AbortController().signal,
    extra: { promptOps },
    messages: [],
    metadata: (input: { metadata?: Record<string, unknown> }) => input.metadata?.background ? alPasar : Effect.void,
    ask: () => Effect.void,
  })
  const wait = yield* (yield* TaskWaitTool).init()
  const list = yield* (yield* TaskListTool).init()
  const cancel = yield* (yield* TaskCancelTool).init()
  const task = yield* (yield* TaskTool).init()
  /** Avisos guardados en la conversación del padre: lo único que el coordinador conserva tras un reinicio. */
  const avisos = sessions.messages({ sessionID: chat.id }).pipe(
    Effect.map((ms) => ms.flatMap((m) => m.parts).flatMap((p) => (p.type === "text" && p.synthetic ? [p.text] : []))),
  )
  return {
    chat,
    jobs,
    ops,
    alHijo,
    avisos,
    hayAvisos: (n: number) =>
      pollWithTimeout(avisos.pipe(Effect.map((a) => (a.length >= n ? a : undefined))), `el padre no recibió ${n} aviso(s)`),
    lanzar: (prompt: string, extra: { task_id?: string; background?: boolean } = {}, promptOps = ops, alPasar = Effect.void) =>
      task
        .execute({ description: "tarea", prompt, subagent_type: "general", background: true, ...extra }, ctx(promptOps, alPasar))
        .pipe(Effect.map((r) => ({ id: String(r.metadata.sessionId), output: r.output }))),
    esperar: (id: string) => wait.execute({ ids: [id], timeout: 1 }, ctx(ops)).pipe(Effect.map((r) => r.output)),
    lista: list.execute({}, ctx(ops)).pipe(Effect.map((r) => r.output)),
    cancelar: (id: string) => cancel.execute({ ids: [id] }, ctx(ops)),
    vista: (id: string) =>
      Trabajos.listar(jobs, chat.id, directory).pipe(Effect.map((ts) => ts.find((t) => t.id === id)?.estado)),
    reanudar: (id: string, prompt = ops) => reanudarAyudante({ sessionID: chat.id, id, prompt, scope }),
  }
})

describe("un ayudante ya entregado no vuelve a salir como perdido ni se repite", () => {
  it.instance("continuado con task_id tras un reinicio: «Reanudar» en el mismo motor no lo relanza", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const { id } = yield* e.lanzar("cuelga")
      yield* morirYArrancar
      expect(yield* e.esperar(id)).toContain(`state="perdido"`)

      yield* e.lanzar("continua", { task_id: id })
      yield* e.jobs.wait({ id })
      yield* e.hayAvisos(1)
      const r = yield* e.reanudar(id)
      if (r.ok) yield* e.hayAvisos(2)
      expect({ r, alHijo: e.alHijo, avisos: (yield* e.avisos).length, lapida: lapida(id) }).toEqual({
        r: { ok: false, motivo: "no_existe" },
        alHijo: ["cuelga", "continua"],
        avisos: 1,
        lapida: false,
      })
    }),
  )

  it.instance("reinicio tras éxito, continuado con task_id: ni perdido ni reanudable", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const { id } = yield* e.lanzar("cuelga")
      yield* morirYArrancar
      expect(yield* e.vista(id)).toBe("perdido")
      yield* e.lanzar("continua", { task_id: id })
      yield* e.jobs.wait({ id })
      yield* e.hayAvisos(1)

      yield* morirYArrancar
      const vista = yield* e.vista(id)
      const lista = yield* e.lista
      const r = yield* e.reanudar(id)
      if (r.ok) yield* e.hayAvisos(2)
      expect({ vista, enLista: lista.includes(`${id} | lost`), r, alHijo: e.alHijo, avisos: (yield* e.avisos).length }).toEqual({
        vista: undefined,
        enLista: false,
        r: { ok: false, motivo: "no_existe" },
        alHijo: ["cuelga", "continua"],
        avisos: 1,
      })
    }),
  )

  it.instance("reinicio tras éxito, continuado con «Reanudar»: ni perdido ni reanudable", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const { id } = yield* e.lanzar("cuelga")
      yield* morirYArrancar
      expect(yield* e.vista(id)).toBe("perdido")
      expect(yield* e.reanudar(id)).toEqual({ ok: true })
      yield* e.jobs.wait({ id })
      yield* e.hayAvisos(1)
      expect(yield* e.reanudar(id)).toEqual({ ok: false, motivo: "no_existe" })

      yield* morirYArrancar
      expect(yield* e.vista(id)).toBeUndefined()
      expect(yield* e.lista).not.toContain(id)
      expect(yield* e.reanudar(id)).toEqual({ ok: false, motivo: "no_existe" })
      expect(e.alHijo).toEqual(["cuelga", MENSAJE_REANUDAR])
      expect(yield* e.avisos).toHaveLength(1)
    }),
  )

  it.instance("reinicio tras éxito, continuado en primer plano: ni perdido ni reanudable", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const { id } = yield* e.lanzar("cuelga")
      yield* morirYArrancar
      expect(yield* e.vista(id)).toBe("perdido")
      expect((yield* e.lanzar("continua", { task_id: id, background: false })).output).toContain("informe de continua")
      yield* morirYArrancar
      expect({ vista: yield* e.vista(id), r: yield* e.reanudar(id), alHijo: e.alHijo }).toEqual({
        vista: undefined,
        r: { ok: false, motivo: "no_existe" },
        alHijo: ["cuelga", "continua"],
      })
    }),
  )
})

describe("si no se pudo escribir el marcador nuevo, la lápida se conserva", () => {
  // Una carpeta con el nombre del marcador hace fallar el `rename` de verdad.
  const vias = [
    ["task_id", "cuelga otra vez"],
    ["Reanudar", MENSAJE_REANUDAR],
  ] as const
  for (const [via, orden] of vias)
    it.instance(`${via}: sigue recuperable mientras corre y se retira al terminar`, () =>
      Effect.gen(function* () {
        const e = yield* escenario
        const { id } = yield* e.lanzar("cuelga")
        yield* morirYArrancar
        expect(yield* e.vista(id)).toBe("perdido")
        fs.mkdirSync(rutaMarcador(id))
        const seguir = yield* Deferred.make<void>()
        const ops: TaskPromptOps = {
          ...e.ops,
          prompt: (input) =>
            input.sessionID === e.chat.id
              ? e.ops.prompt(input)
              : Deferred.await(seguir).pipe(Effect.andThen(e.ops.prompt({ ...input, parts: [{ type: "text", text: "fin" }] }))),
        }
        if (via === "task_id") yield* e.lanzar(orden, { task_id: id }, ops)
        if (via === "Reanudar")
          expect(
            yield* reanudarAyudante({ sessionID: e.chat.id, id, prompt: ops, scope: yield* Scope.Scope }),
          ).toEqual({ ok: true })
        expect((yield* e.jobs.get(id))?.status).toBe("running")
        expect(lapida(id)).toBe(true)
        yield* Deferred.succeed(seguir, undefined)
        yield* e.jobs.wait({ id })
        yield* e.hayAvisos(1)
        expect(lapida(id)).toBe(false)
      }),
    )
})

describe("controles", () => {
  it.instance("si el motor vuelve a morir durante la continuación, sigue perdido y recuperable una sola vez", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const { id } = yield* e.lanzar("cuelga")
      yield* morirYArrancar
      expect(yield* e.vista(id)).toBe("perdido")
      yield* e.lanzar("cuelga otra vez", { task_id: id })
      expect(yield* e.reanudar(id)).toEqual({ ok: false, motivo: "ya_en_curso" })
      yield* morirYArrancar
      expect(yield* e.vista(id)).toBe("perdido")
      expect(yield* e.reanudar(id)).toEqual({ ok: true })
      yield* e.hayAvisos(1)
      expect(yield* e.reanudar(id)).toEqual({ ok: false, motivo: "no_existe" })
    }),
  )

  it.instance("si la continuación en primer plano se interrumpe, no se pierde la posibilidad de reanudar", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const { id } = yield* e.lanzar("cuelga")
      yield* morirYArrancar
      expect(yield* e.vista(id)).toBe("perdido")
      yield* e.jobs.start({ id, type: "task", metadata: { parentSessionId: e.chat.id, sessionId: id }, run: Effect.never })
      yield* morirYArrancar
      expect(yield* e.vista(id)).toBe("perdido")
    }),
  )

  it.instance("cancelado no se reanuda tras reiniciar; otro ayudante de la misma sesión sí se entrega", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const { id } = yield* e.lanzar("cuelga")
      yield* e.cancelar(id)
      yield* morirYArrancar
      expect(yield* e.vista(id)).toBeUndefined()
      expect(yield* e.reanudar(id)).toEqual({ ok: false, motivo: "no_existe" })
      const otro = yield* e.lanzar("otro")
      const avisos = yield* e.hayAvisos(1)
      expect(avisos).toHaveLength(1)
      expect(avisos[0]).toContain(`<task id="${otro.id}" state="completed">`)
      expect(e.alHijo).toEqual(["cuelga", "otro"])
    }),
  )
})

// Comportamiento actual, no el deseado: arreglarlo exige guardar el aviso de forma durable. Si cambia, estas pruebas deben cambiar con él.
describe("terminado y sin entregar: el resultado no se pierde ni se repite", () => {
  /** Como el bucle real: lo que contesta el ayudante queda escrito en su sesión. */
  const escribiendo = Effect.fnUntraced(function* (ops: TaskPromptOps, padre: string) {
    const sessions = yield* Session.Service
    return {
      ...ops,
      prompt: (input) =>
        input.sessionID === padre
          ? ops.prompt(input)
          : ops.prompt(input).pipe(
              Effect.tap((r) =>
                sessions.updateMessage(r.info).pipe(Effect.andThen(sessions.updatePart(r.parts[0]!)), Effect.orDie),
              ),
            ),
    } satisfies TaskPromptOps
  })

  /** La entrega llega hasta `aqui` y se corta cuando el motor muere: ese proceso no llega a hacer nada más con ella. */
  const corte = Effect.gen(function* () {
    const llegada = yield* Deferred.make<void>()
    const muerte = yield* Deferred.make<void>()
    return {
      llegada: Deferred.await(llegada),
      morir: Deferred.succeed(muerte, undefined).pipe(Effect.andThen(morirYArrancar)),
      aqui: Deferred.succeed(llegada, undefined).pipe(Effect.andThen(Deferred.await(muerte)), Effect.andThen(Effect.interrupt)),
    }
  })

  const conAviso = (ops: TaskPromptOps, padre: string): TaskPromptOps => ({
    ...ops,
    prompt: (input) => ops.prompt(input).pipe(
      Effect.map((r) => input.sessionID === padre ? r : {
        ...r,
        parts: [...r.parts, {
          type: "text" as const,
          sessionID: input.sessionID,
          messageID: r.info.id,
          id: PartID.ascending(),
          text: "\n\nAVISO-CONTINUIDAD",
          metadata: { lazunox_continuidad: "incompleto" },
        }],
      }),
    ),
  })

  it.instance("REC-5 al recuperar un final, el aviso de continuidad acompaña al informe guardado", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const c = yield* corte
      const sessions = yield* Session.Service
      const ops = conAviso(yield* escribiendo(e.ops, e.chat.id), e.chat.id)
      const { id } = yield* e.lanzar("entrega", {}, {
        ...ops,
        prompt: (input) => input.sessionID === e.chat.id
          ? c.aqui
          : ops.prompt(input).pipe(Effect.tap((r) => sessions.updatePart(r.parts.at(-1)!).pipe(Effect.orDie))),
      })
      yield* c.llegada
      expect((yield* e.jobs.get(id))?.output).toBe("informe de entrega\n\nAVISO-CONTINUIDAD")
      yield* c.morir
      expect(yield* e.reanudar(id)).toEqual({ ok: true })
      const aviso = (yield* e.hayAvisos(1))[0]!
      expect(aviso).toContain("informe de entrega\n\nAVISO-CONTINUIDAD")
      expect(e.alHijo).toEqual(["entrega"])
    }),
  )

  it.instance("REC-5 si el trabajo se reanuda, el aviso de continuidad acompaña al informe nuevo", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const { id } = yield* e.lanzar("cuelga")
      yield* morirYArrancar
      expect(yield* e.reanudar(id, conAviso(e.ops, e.chat.id))).toEqual({ ok: true })
      const aviso = (yield* e.hayAvisos(1))[0]!
      expect(aviso).toContain(`informe de ${MENSAJE_REANUDAR}\n\nAVISO-CONTINUIDAD`)
      expect(e.alHijo).toEqual(["cuelga", MENSAJE_REANUDAR])
    }),
  )

  it.instance("REC-7 sondeo parcial con un único paso", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const c = yield* corte
      const ops = yield* escribiendo(e.ops, e.chat.id)
      const { id } = yield* e.lanzar("incompleto", {}, {
        ...ops,
        prompt: (input) => input.sessionID === e.chat.id ? c.aqui : ops.prompt(input),
      })
      yield* c.llegada
      expect((yield* e.jobs.get(id))?.output).toContain("[PARCIAL:")
      yield* c.morir
      expect(yield* e.reanudar(id)).toEqual({ ok: true })
      expect((yield* e.hayAvisos(1))[0]).toContain("[PARCIAL:")
    }),
    { config: { agent: { general: { steps: 1 } } } },
  )

  it.instance("REC-7 task_wait recupera la advertencia y el mismo límite del informe, sin repetir el trabajo", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const c = yield* corte
      const ops = yield* escribiendo(e.ops, e.chat.id)
      const { id } = yield* e.lanzar("incompleto", {}, {
        ...ops,
        prompt: (input) => input.sessionID === e.chat.id ? c.aqui : ops.prompt(input),
      })
      yield* c.llegada
      const original = (yield* e.jobs.get(id))?.output
      expect(original).toContain("[PARCIAL:")
      const fin = TrabajosDisco.readMarker(id)?.fin
      expect(fin).toEqual({ estado: "completed", hora: expect.any(Number), topeParcial: 1 })
      yield* c.morir
      const resultado = yield* e.esperar(id)
      expect(resultado).toContain(original!)
      expect(resultado.split("[PARCIAL:")).toHaveLength(2)
      expect(e.alHijo).toEqual(["incompleto"])
      expect(yield* e.reanudar(id)).toEqual({ ok: false, motivo: "no_existe" })
    }),
    { config: { agent: { general: { steps: 1 } } } },
  )

  it.instance("REC-7 la ampliación guarda el límite del último informe", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const c = yield* corte
      const abrir = yield* Deferred.make<void>()
      const ops = yield* escribiendo(e.ops, e.chat.id)
      const { id } = yield* e.lanzar("primero", {}, {
        ...ops,
        prompt: (input) => input.sessionID === e.chat.id
          ? c.aqui
          : Deferred.await(abrir).pipe(Effect.andThen(() => ops.prompt(input))),
      })
      yield* e.lanzar("segundo", { task_id: id }, ops)
      yield* Deferred.succeed(abrir, undefined)
      yield* c.llegada
      expect(TrabajosDisco.readMarker(id)?.fin?.topeParcial).toBe(2)
      yield* c.morir
      const resultado = yield* e.esperar(id)
      expect(resultado).toContain("límite de 2 turnos")
      expect(resultado).toContain("informe de segundo")
      expect(resultado).not.toContain("informe de primero")
      expect(e.alHijo).toEqual(["primero", "segundo"])
    }),
    { config: { agent: { general: { steps: 2 } } } },
  )

  for (const via of ["Reanudar", "task_wait"]) {
    it.instance(`REC-7 ${via} conserva el informe de un marcador anterior sin adivinar si alcanzó el límite`, () =>
      Effect.gen(function* () {
        const e = yield* escenario
        const c = yield* corte
        const ops = yield* escribiendo(e.ops, e.chat.id)
        const { id } = yield* e.lanzar("antiguo", {}, {
          ...ops,
          prompt: (input) => input.sessionID === e.chat.id ? c.aqui : ops.prompt(input),
        })
        yield* c.llegada
        const m = TrabajosDisco.readMarker(id)!
        // Formato de los motores anteriores. El límite de la configuración actual no acredita el del turno original.
        TrabajosDisco.writeMarker({ ...m, fin: { estado: "completed", hora: m.fin!.hora } })
        yield* c.morir
        if (via === "Reanudar") expect(yield* e.reanudar(id)).toEqual({ ok: true })
        const aviso = via === "Reanudar" ? (yield* e.hayAvisos(1))[0]! : yield* e.esperar(id)
        expect(aviso).toContain('state="completed"')
        expect(aviso).toContain("informe de antiguo")
        expect(aviso).toContain("no consta si el ayudante alcanzó su límite")
        expect(aviso).not.toContain("[PARCIAL:")
        expect(aviso).not.toContain("task_id")
        expect(e.alHijo).toEqual(["antiguo"])
      }),
      { config: { agent: { general: { steps: 1 } } } },
    )
  }

  it.instance("REC-7 un límite no válido en disco no convierte un final en un trabajo perdido", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const c = yield* corte
      const ops = yield* escribiendo(e.ops, e.chat.id)
      const { id } = yield* e.lanzar("guardado", {}, {
        ...ops,
        prompt: (input) => input.sessionID === e.chat.id ? c.aqui : ops.prompt(input),
      })
      yield* c.llegada
      const m = TrabajosDisco.readMarker(id)!
      fs.writeFileSync(rutaMarcador(id), JSON.stringify({ ...m, fin: { ...m.fin, topeParcial: "dato-no-fiable" } }))
      yield* c.morir
      const resultado = yield* e.esperar(id)
      expect(resultado).toContain('state="completed"')
      expect(resultado).toContain("informe de guardado")
      expect(resultado).toContain("no consta si el ayudante alcanzó su límite")
      expect(resultado).not.toContain("dato-no-fiable")
      expect(resultado).not.toContain("task_id")
      expect(e.alHijo).toEqual(["guardado"])
    }),
  )

  it.instance("REC-5 task_wait devuelve el informe ya terminado tras el reinicio y no sugiere repetirlo", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const c = yield* corte
      const ops = yield* escribiendo(e.ops, e.chat.id)
      const { id } = yield* e.lanzar("trabajo", {}, {
        ...ops,
        prompt: (input) => (input.sessionID === e.chat.id ? c.aqui : ops.prompt(input)),
      })
      yield* c.llegada
      expect(TrabajosDisco.readMarker(id)?.fin?.topeParcial).toBeNull()
      yield* c.morir
      const lista = yield* e.lista
      const resultado = yield* e.esperar(id)
      expect(resultado).not.toContain("no consta si el ayudante alcanzó su límite")
      expect(resultado).not.toContain("[PARCIAL:")
      expect({ completado: lista.includes(`${id} | completed`), resultado: resultado.includes("informe de trabajo"),
        relanzar: resultado.includes("task_id="), estado: resultado.includes('state="completed"') })
        .toEqual({ completado: true, resultado: true, relanzar: false, estado: true })
      expect(yield* e.reanudar(id)).toEqual({ ok: false, motivo: "no_existe" })
      expect(e.alHijo).toEqual(["trabajo"])
    }),
  )

  it.instance("REC-5 una lápida con fin y padre falsificado no permite leer el informe de otra sesión", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const c = yield* corte
      const ops = yield* escribiendo(e.ops, e.chat.id)
      const { id } = yield* e.lanzar("privado", {}, {
        ...ops,
        prompt: (input) => (input.sessionID === e.chat.id ? c.aqui : ops.prompt(input)),
      })
      yield* c.llegada
      yield* c.morir
      expect(yield* e.lista).toContain(`${id} | completed`)
      const otra = yield* escenario
      const original = TrabajosDisco.tombstoneFor(id, e.chat.id)!
      TrabajosDisco.writeTombstone({ ...original, sessionID: otra.chat.id })
      expect(yield* otra.lista).not.toContain(id)
      const respuesta = yield* otra.esperar(id)
      expect(respuesta).toContain('state="desconocido"')
      expect(respuesta).not.toContain("privado")
      expect(yield* otra.reanudar(id)).toEqual({ ok: false, motivo: "no_existe" })
    }),
  )

  it.instance("el motor muere antes de guardar el aviso: «Reanudar» entrega lo ya escrito, una vez y sin otro turno del ayudante", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const c = yield* corte
      const ops = yield* escribiendo(e.ops, e.chat.id)
      const { id } = yield* e.lanzar("trabajo", {}, {
        ...ops,
        prompt: (input) => (input.sessionID === e.chat.id ? c.aqui : ops.prompt(input)),
      })
      yield* c.llegada
      expect(TrabajosDisco.readMarker(id)?.fin?.estado).toBe("completed")
      // Con la entrega en marcha en este motor no se ofrece como perdido.
      expect(yield* e.vista(id)).not.toBe("perdido")
      yield* c.morir
      expect(yield* e.vista(id)).toBe("perdido")
      expect(yield* e.reanudar(id)).toEqual({ ok: true })
      const avisos = yield* e.hayAvisos(1)
      expect(avisos[0]).toContain(`<task id="${id}" state="completed">`)
      expect(avisos[0]).toContain("informe de trabajo")
      yield* pollWithTimeout(Effect.sync(() => (lapida(id) ? undefined : true)), "el rastro no se retiró tras entregar")
      expect(yield* e.reanudar(id)).toEqual({ ok: false, motivo: "no_existe" })
      expect({ alHijo: e.alHijo, avisos: (yield* e.avisos).length, marcador: marcador(id) }).toEqual({
        alHijo: ["trabajo"],
        avisos: 1,
        marcador: false,
      })
    }),
  )

  it.instance("si guardar el aviso falla, el rastro queda y tras reiniciar «Reanudar» lo entrega", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const intentos: string[] = []
      const ops = yield* escribiendo(e.ops, e.chat.id)
      const { id } = yield* e.lanzar("trabajo", {}, {
        ...ops,
        prompt: (input) =>
          input.sessionID === e.chat.id
            ? Effect.sync(() => intentos.push(textoDe(input))).pipe(Effect.andThen(Effect.die(new Error("no se pudo guardar"))))
            : ops.prompt(input),
      })
      yield* e.jobs.wait({ id })
      yield* pollWithTimeout(Effect.sync(() => (intentos.length ? true : undefined)), "no se intentó avisar")
      expect(TrabajosDisco.readMarker(id)?.fin?.estado).toBe("completed")
      yield* morirYArrancar
      expect(yield* e.reanudar(id)).toEqual({ ok: true })
      expect((yield* e.hayAvisos(1))[0]).toContain("informe de trabajo")
      expect({ intentos: intentos.length, alHijo: e.alHijo }).toEqual({ intentos: 1, alHijo: ["trabajo"] })
    }),
  )

  it.instance("el motor muere con el aviso ya guardado y el turno a medias: «Reanudar» no lo entrega otra vez", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const c = yield* corte
      const { id } = yield* e.lanzar("trabajo", {}, {
        ...e.ops,
        prompt: (input) =>
          input.sessionID === e.chat.id ? e.ops.prompt(input).pipe(Effect.andThen(c.aqui)) : e.ops.prompt(input),
      })
      yield* c.llegada
      expect((yield* e.avisos).length).toBe(1)
      yield* c.morir
      expect(yield* e.vista(id)).toBe("perdido")
      expect(yield* e.reanudar(id)).toEqual({ ok: false, motivo: "no_existe" })
      expect({ avisos: (yield* e.avisos).length, alHijo: e.alHijo, lapida: lapida(id) }).toEqual({
        avisos: 1,
        alHijo: ["trabajo"],
        lapida: false,
      })
    }),
  )

  for (const via of ["Reanudar", "task_wait"]) {
    it.instance(`REC-7 ${via} conserva el motivo de error guardado en la respuesta del ayudante`, () =>
      Effect.gen(function* () {
        const e = yield* escenario
        const c = yield* corte
        const ops = yield* escribiendo({
          ...e.ops,
          prompt: (input) => e.ops.prompt(input).pipe(Effect.map((r) => ({
            ...r,
            info: {
              ...r.info,
              finish: "error",
              error: new SessionV1.APIError({ message: "Fallo de prueba", isRetryable: false }).toObject(),
            },
          }))),
        }, e.chat.id)
        const { id } = yield* e.lanzar("parcial", {}, {
          ...ops,
          prompt: (input) => input.sessionID === e.chat.id ? c.aqui : ops.prompt(input),
        })
        yield* c.llegada
        expect((yield* e.jobs.get(id))?.error).toContain("Fallo de prueba")
        yield* c.morir
        if (via === "Reanudar") expect(yield* e.reanudar(id)).toEqual({ ok: true })
        const aviso = via === "Reanudar" ? (yield* e.hayAvisos(1))[0]! : yield* e.esperar(id)
        expect(aviso).toContain('state="error"')
        expect(aviso).toContain("Fallo de prueba")
        expect(aviso).toContain("informe de parcial")
        expect(e.alHijo).toEqual(["parcial"])
      }),
    )
  }

  it.instance("falló antes del corte: «Reanudar» entrega el error sin relanzarlo", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const c = yield* corte
      const { id } = yield* e.lanzar("falla", {}, {
        ...e.ops,
        prompt: (input) => (input.sessionID === e.chat.id ? c.aqui : e.ops.prompt(input)),
      })
      yield* c.llegada
      yield* c.morir
      expect(yield* e.reanudar(id)).toEqual({ ok: true })
      expect((yield* e.hayAvisos(1))[0]).toContain(`<task id="${id}" state="error">`)
      expect(e.alHijo).toEqual(["falla"])
    }),
  )

  it.instance("REC-6 si el informe ya se entregó mientras pasaba a segundo plano no reaparece tras reiniciar", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const completar = yield* Deferred.make<void>()
      const entrada = yield* Deferred.make<void>()
      const guardar = yield* Deferred.make<void>()
      const ops = yield* escribiendo({
        ...e.ops,
        prompt: (input) => input.sessionID === e.chat.id
          ? e.ops.prompt(input)
          : Deferred.await(completar).pipe(Effect.andThen(() => e.ops.prompt(input))),
      }, e.chat.id)
      const alPasar = Deferred.succeed(entrada, undefined).pipe(Effect.andThen(Deferred.await(guardar)))
      const primero = yield* e.lanzar("trabajo", { background: false }, ops, alPasar).pipe(Effect.forkChild)
      const id = yield* pollWithTimeout(e.jobs.list().pipe(Effect.map((js) => js[0]?.id)), "sin ayudante")
      const promocion = yield* e.jobs.promote(id).pipe(Effect.forkChild)
      yield* Deferred.await(entrada)
      yield* Deferred.succeed(completar, undefined)
      expect((yield* e.hayAvisos(1))[0]).toContain("informe de trabajo")
      yield* pollWithTimeout(Effect.sync(() => avisoEnEntrega(id) ? undefined : true), "aviso en curso")
      yield* Deferred.succeed(guardar, undefined)
      yield* Fiber.join(promocion)
      yield* Fiber.join(primero)
      const pendiente = marcador(id)
      yield* morirYArrancar
      const vista = yield* e.vista(id)
      const reanudar = yield* e.reanudar(id)
      if (reanudar.ok) yield* e.hayAvisos(2)
      expect({ pendiente, vista, reanudar, avisos: (yield* e.avisos).length })
        .toEqual({ pendiente: false, vista: undefined, reanudar: { ok: false, motivo: "no_existe" }, avisos: 1 })
    }),
  )
})

describe("primer plano y reinicio antes de terminar", () => {
  it.instance("REC-2 Detener al padre cuando la ampliación tomó el relevo cancela la sesión hija", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const estado = yield* SessionRunState.Service
      const inicial = yield* Deferred.make<void>()
      const ampliada = yield* Deferred.make<void>()
      const cancelados: string[] = []
      const ops: TaskPromptOps = {
        ...e.ops,
        cancel: (id) => Effect.sync(() => void cancelados.push(id)),
        prompt: (input) => Deferred.await(inicial).pipe(Effect.andThen(() => e.ops.prompt(input))),
        admitir: () => Effect.succeed({
          turno: Deferred.succeed(ampliada, undefined).pipe(Effect.andThen(Effect.never)),
          soltar: Effect.void,
        }),
      }
      const { id } = yield* e.lanzar("primero", {}, ops)
      yield* e.lanzar("segundo", { task_id: id }, ops)
      yield* Deferred.succeed(inicial, undefined)
      yield* Deferred.await(ampliada)
      yield* estado.cancel(e.chat.id)
      expect((yield* e.jobs.get(id))?.status).toBe("cancelled")
      expect(cancelados).toEqual([id])
      expect(yield* e.avisos).toEqual([])
      expect(marcador(id)).toBe(false)
    }),
  )

  it.instance("ampliada con background explícito y el mismo id: pasa a segundo plano, queda perdida y dos «Reanudar» avisan una vez", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const primerPlano = yield* e.lanzar("cuelga", { background: false }).pipe(Effect.forkChild({ startImmediately: true }))
      const id = yield* pollWithTimeout(
        e.jobs.list().pipe(Effect.map((all) => (e.alHijo.length ? all[0]?.id : undefined))),
        "la hija no arrancó",
      )
      // Como el motor real: el encargo añadido se guarda en la conversación de la hija antes de confirmarlo.
      const guardadas: string[] = []
      const ops: TaskPromptOps = {
        ...e.ops,
        admitir: (input) =>
          Effect.sync(() => {
            guardadas.push(textoDe(input))
            return { turno: Effect.suspend(() => e.ops.prompt(input)), soltar: Effect.void }
          }),
      }
      const ampliada = (yield* e.lanzar("cuelga más", { task_id: id, background: true }, ops)).output
      expect(ampliada).toContain("Background task updated")
      expect(guardadas).toEqual(["cuelga más"])
      expect(ampliada).not.toContain("could not be registered")
      // La llamada de primer plano deja de esperar: el coordinador sigue su turno y el aviso llegará aparte.
      expect((yield* Fiber.join(primerPlano)).output).toContain("Background task started")
      expect({ marcador: marcador(id), fondo: (yield* e.jobs.get(id))?.metadata?.["background"] }).toEqual({ marcador: true, fondo: true })
      yield* morirYArrancar
      expect({ vista: yield* e.vista(id), avisos: yield* e.avisos }).toEqual({ vista: "perdido", avisos: [] })
      const resultados = yield* Effect.all([e.reanudar(id), e.reanudar(id)], { concurrency: "unbounded" })
      expect(resultados.filter((r) => r.ok).length).toBe(1)
      yield* e.hayAvisos(1)
      yield* Effect.sleep("200 millis")
      expect({ avisos: (yield* e.avisos).length, alHijo: e.alHijo, lapida: lapida(id) }).toEqual({
        avisos: 1,
        // «Reanudar» no reenvía lo ya guardado: la hija retoma desde su conversación, donde el encargo añadido consta una vez
        // (con el motor real, `aviso-coordinador-real`, caso 6b).
        alHijo: ["cuelga", MENSAJE_REANUDAR],
        lapida: false,
      })
      expect(guardadas).toEqual(["cuelga más"])
    }),
  )

  it.instance("task_cancel mientras se guarda la ampliación no vuelve a lanzar al ayudante", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const { id } = yield* e.lanzar("cuelga")
      const guardando = yield* Deferred.make<void>()
      const seguir = yield* Deferred.make<void>()
      const soltado = yield* Deferred.make<void>()
      const ops: TaskPromptOps = {
        ...e.ops,
        admitir: (input) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(guardando, undefined)
            yield* Deferred.await(seguir)
            return {
              turno: Effect.suspend(() => e.ops.prompt(input)),
              soltar: Deferred.succeed(soltado, undefined).pipe(Effect.asVoid),
            }
          }),
      }
      const ampliacion = yield* e.lanzar("añadido", { task_id: id }, ops).pipe(
        Effect.exit,
        Effect.forkChild({ startImmediately: true }),
      )
      yield* Deferred.await(guardando)
      yield* e.cancelar(id)
      expect((yield* e.jobs.get(id))?.status).toBe("cancelled")
      yield* Deferred.succeed(seguir, undefined)
      const salida = yield* Fiber.join(ampliacion)
      yield* Deferred.await(soltado)
      expect({
        fallo: Exit.isFailure(salida),
        estado: (yield* e.jobs.wait({ id })).info?.status,
        alHijo: e.alHijo,
        marcador: marcador(id),
        avisos: yield* e.avisos,
      }).toEqual({ fallo: true, estado: "cancelled", alHijo: ["cuelga"], marcador: false, avisos: [] })
      yield* morirYArrancar
      expect(yield* e.reanudar(id)).toEqual({ ok: false, motivo: "no_existe" })
    }),
  )

  it.instance("si el encargo añadido no se puede guardar, la llamada falla a la vista y nada queda en cola", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const { id } = yield* e.lanzar("cuelga")
      const ops: TaskPromptOps = { ...e.ops, admitir: () => Effect.die(new Error("sin disco")) }
      const salida = yield* e.lanzar("cuelga más", { task_id: id }, ops).pipe(Effect.exit)
      expect(Exit.isFailure(salida)).toBe(true)
      expect((yield* e.jobs.get(id))?.status).toBe("running")
      // El ayudante sigue con lo suyo y termina sin haber recibido el encargo que no se guardó.
      yield* e.jobs.cancel(id)
      yield* Effect.sleep("100 millis")
      expect(e.alHijo).toEqual(["cuelga"])
    }),
  )

  it.instance("ampliada con background explícito sin poder escribir el marcador: la respuesta no promete recuperación", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const primerPlano = yield* e.lanzar("cuelga", { background: false }).pipe(Effect.forkChild({ startImmediately: true }))
      const id = yield* pollWithTimeout(
        e.jobs.list().pipe(Effect.map((all) => (e.alHijo.length ? all[0]?.id : undefined))),
        "la hija no arrancó",
      )
      // Una carpeta con el nombre del marcador hace fallar el `rename` de verdad.
      fs.mkdirSync(rutaMarcador(id), { recursive: true })
      expect((yield* e.lanzar("cuelga más", { task_id: id, background: true })).output).toContain("could not be registered for recovery")
      yield* Fiber.join(primerPlano)
      yield* e.jobs.cancel(id)
    }),
  )

  it.instance("ampliada sin pedir segundo plano: sigue en primer plano y no deja rastro", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const primerPlano = yield* e.lanzar("cuelga", { background: false }).pipe(Effect.forkChild({ startImmediately: true }))
      const id = yield* pollWithTimeout(
        e.jobs.list().pipe(Effect.map((all) => (e.alHijo.length ? all[0]?.id : undefined))),
        "la hija no arrancó",
      )
      yield* e.lanzar("cuelga más", { task_id: id, background: false })
      expect({ marcador: marcador(id), fondo: (yield* e.jobs.get(id))?.metadata?.["background"] === true }).toEqual({
        marcador: false,
        fondo: false,
      })
      yield* morirYArrancar
      yield* Fiber.interrupt(primerPlano)
      expect({ vista: yield* e.vista(id), lapida: lapida(id), avisos: yield* e.avisos }).toEqual({ vista: undefined, lapida: false, avisos: [] })
      expect(yield* e.reanudar(id)).toEqual({ ok: false, motivo: "no_existe" })
    }),
  )

  it.instance("pasada a segundo plano y ampliada con el mismo id: queda como perdida y «Reanudar» avisa una vez", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const primerPlano = yield* e.lanzar("cuelga", { background: false }).pipe(Effect.forkChild({ startImmediately: true }))
      const id = yield* pollWithTimeout(
        e.jobs.list().pipe(Effect.map((all) => (e.alHijo.length ? all[0]?.id : undefined))),
        "la hija no arrancó",
      )
      yield* e.jobs.promote(id)
      yield* Fiber.join(primerPlano)
      yield* e.lanzar("cuelga más", { task_id: id })
      yield* morirYArrancar
      expect({ vista: yield* e.vista(id), avisos: yield* e.avisos }).toEqual({ vista: "perdido", avisos: [] })
      const resultados = yield* Effect.all([e.reanudar(id), e.reanudar(id)], { concurrency: "unbounded" })
      expect(resultados.filter((r) => r.ok).length).toBe(1)
      yield* e.hayAvisos(1)
      yield* Effect.sleep("200 millis")
      expect({ avisos: (yield* e.avisos).length, alHijo: e.alHijo, lapida: lapida(id) }).toEqual({
        avisos: 1,
        // La ampliación seguía en cola detrás de la primera orden: se perdió con el motor y la hija retoma desde su conversación.
        alHijo: ["cuelga", MENSAJE_REANUDAR],
        lapida: false,
      })
    }),
  )
})

describe("límites conocidos", () => {
  it.instance("reinicio con el ayudante en curso: el padre no recibe aviso; solo lo ve si pregunta o se pulsa «Reanudar»", () =>
    Effect.gen(function* () {
      const e = yield* escenario
      const { id } = yield* e.lanzar("cuelga")
      yield* morirYArrancar
      expect(yield* e.vista(id)).toBe("perdido")
      expect(yield* e.avisos).toEqual([])
      expect(e.alHijo).toEqual(["cuelga"])
      expect(yield* e.lista).toContain(`${id} | lost`)
    }),
  )
})
