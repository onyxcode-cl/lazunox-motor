// Lazunox 2D (P09 + P35): plan ejecutable. Funciones puras + la herramienta `todowrite` con shell real y base de datos real.
// Incluye la amenaza S2: `verificar` NO es una vía para ejecutar sin permiso.
import { afterEach, describe, expect, test } from "bun:test"
import { GlobalBus } from "@/bus/global"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Permission } from "../../src/permission"
import type { Tool } from "../../src/tool/tool"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Schema } from "effect"
import { ChildProcessSpawner } from "effect/unstable/process"
import fs from "fs"
import path from "path"
import { Agent } from "../../src/agent/agent"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Plugin } from "../../src/plugin"
import { SessionProgreso } from "../../src/session/progreso"
import { Session } from "../../src/session/session"
import { MessageID } from "../../src/session/schema"
import { Todo } from "../../src/session/todo"
import type { TurnoDatos } from "../../src/session/turnos"
import {
  aplicarFallos,
  comandoDeVerificar,
  informe,
  porVerificar,
  provisional,
  TodoWriteTool,
  validarDependencias,
  normalizarEnCurso,
  resumenLista,
} from "../../src/tool/todo"
import { Truncate } from "@/tool/truncate"
import { disposeAllInstances, TestInstance, testInstanceStoreLayer, tmpdirScoped } from "../fixture/fixture"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"

const t = (content: string, status = "pending", extra: Partial<Todo.Info> = {}): Todo.Info => ({
  content,
  status,
  priority: "medium",
  ...extra,
})

describe("plan ejecutable: funciones puras", () => {
  test("comandoDeVerificar solo reconoce el prefijo «$ » y un comando no vacío", () => {
    expect(comandoDeVerificar("$ bun test")).toBe("bun test")
    expect(comandoDeVerificar("$   ls  ")).toBe("ls")
    expect(comandoDeVerificar("$ ")).toBeUndefined()
    expect(comandoDeVerificar("$")).toBeUndefined()
    expect(comandoDeVerificar("$bun test")).toBeUndefined()
    expect(comandoDeVerificar(" $ bun test")).toBeUndefined()
    expect(comandoDeVerificar("revisar a mano")).toBeUndefined()
    expect(comandoDeVerificar(undefined)).toBeUndefined()
  })

  test("como mucho una tarea in_progress", () => {
    expect(normalizarEnCurso([t("a", "in_progress"), t("b")]).aviso).toBeUndefined()
    expect(normalizarEnCurso([]).todos).toEqual([])
    const n = normalizarEnCurso([t("a", "in_progress"), t("b", "in_progress"), t("c", "in_progress")])
    expect(n.todos.map((x) => x.status)).toEqual(["in_progress", "pending", "pending"])
    expect(n.aviso).toContain("3 tareas in_progress")
    expect(resumenLista(n.todos)).toBe(
      "Lista guardada: 3 tareas (0 completed, 1 in_progress, 2 pending).\nEn curso: «a». Al terminarla, márcala completed junto con la llamada que empiece «b».",
    )
  })

  test("conserva verificar por id o contenido sin id; permite sustituirlo y retirarlo", () => {
    const previas = [
      t("antes", "pending", { id: "a", verificar: "$ echo a" }),
      t("sin id", "pending", { verificar: "revisar" }),
    ]
    expect(Todo.conservarVerificar(previas, [t("renombrada", "completed", { id: "a" }), t("sin id")])).toEqual([
      t("renombrada", "completed", { id: "a", verificar: "$ echo a" }),
      t("sin id", "pending", { verificar: "revisar" }),
    ])
    expect(Todo.conservarVerificar(previas, [t("antes", "pending", { id: "a", verificar: "" })])[0]!.verificar).toBe("")
    expect(
      Todo.conservarVerificar(previas, [t("antes", "pending", { id: "a", verificar: "$ echo nuevo" })])[0]!.verificar,
    ).toBe("$ echo nuevo")
    expect(previas[0]!.verificar).toBe("$ echo a")
  })

  test("no transfiere comandos entre ids, tareas nuevas o textos ambiguos", () => {
    const previas = [t("igual", "pending", { id: "a", verificar: "$ echo a" })]
    expect(
      Todo.conservarVerificar(previas, [t("igual", "completed", { id: "b" }), t("igual")]).every(
        (todo) => todo.verificar === undefined,
      ),
    ).toBe(true)
    const sinId = [t("igual", "pending", { verificar: "$ echo a" })]
    expect(Todo.conservarVerificar(sinId, [t("otra")])[0]!.verificar).toBeUndefined()
    expect(Todo.conservarVerificar(sinId, [t("igual"), t("igual")]).every((todo) => todo.verificar === undefined)).toBe(
      true,
    )
    expect(Todo.conservarVerificar([...sinId, t("igual")], [t("igual")])[0]!.verificar).toBeUndefined()
  })

  test("porVerificar: solo lo que pasa a completed con comando; lo ya hecho no se repite", () => {
    const previas = [t("a", "completed", { verificar: "$ echo a" }), t("b", "in_progress", { verificar: "$ echo b" })]
    const nuevas = [
      t("a", "completed", { verificar: "$ echo a" }),
      t("b", "completed", { verificar: "$ echo b" }),
      t("c", "completed", { verificar: "texto libre" }),
      t("d", "completed"),
      t("e", "pending", { verificar: "$ echo e" }),
    ]
    expect(porVerificar(previas, nuevas)).toEqual([{ indice: 1, comando: "echo b" }])
    // Si cambia el comando de una tarea ya hecha, se vuelve a verificar.
    expect(porVerificar(previas, [t("a", "completed", { verificar: "$ echo otro" })])).toEqual([
      { indice: 0, comando: "echo otro" },
    ])
    expect(
      porVerificar(
        [t("igual", "completed", { id: "a", verificar: "$ echo a" })],
        [t("igual", "completed", { id: "b", verificar: "$ echo a" })],
      ),
    ).toEqual([{ indice: 0, comando: "echo a" }])
  })

  test("aplicarFallos: la tarea que falló vuelve a in_progress y no quedan dos en curso", () => {
    const lista = [t("a", "completed"), t("b", "completed"), t("c", "in_progress"), t("d")]
    const r = aplicarFallos(lista, new Set([1]))
    expect(r.map((x) => x.status)).toEqual(["completed", "in_progress", "pending", "pending"])
    expect(r.filter((x) => x.status === "in_progress").length).toBe(1)
    // Dos fallos: queda solo el primero en curso.
    const dos = aplicarFallos([t("a", "completed"), t("b", "completed")], new Set([0, 1]))
    expect(dos.map((x) => x.status)).toEqual(["in_progress", "pending"])
    // Sin fallos no cambia nada (y no muta la entrada).
    expect(aplicarFallos(lista, new Set()).map((x) => x.status)).toEqual(lista.map((x) => x.status))
    expect(lista[2]!.status).toBe("in_progress")
  })

  test("provisional deja en curso lo que aún no se comprobó; informe resume OK y fallos", () => {
    const lista = [t("a", "completed", { verificar: "$ true" })]
    expect(provisional(lista, [{ indice: 0, comando: "true" }])[0]!.status).toBe("in_progress")
    const texto = informe(lista, [{ indice: 0, comando: "false", ok: false, salida: "boom", exit: 1 }])
    expect(texto).toContain("FALLÓ")
    expect(texto).toContain("in_progress")
    expect(texto).toContain("boom")
    expect(informe(lista, [])).toBe("")
  })

  test("el estado provisional no adelanta dependencias invertidas, ni siquiera sin comando intermedio", () => {
    const lista = [
      t("final", "completed", { depende_de: ["b"], verificar: "$ true" }),
      t("intermedia", "completed", { id: "b", depende_de: ["a"] }),
      t("base", "completed", { id: "a", verificar: "$ false" }),
      t("libre", "completed"),
      t("cancelada", "cancelled", { depende_de: ["a"] }),
    ]
    const antes = provisional(lista, porVerificar([], lista))
    expect(antes.map((item) => item.status)).toEqual(["pending", "pending", "in_progress", "completed", "cancelled"])
    expect(validarDependencias(antes)).toBeUndefined()
    expect(aplicarFallos(lista, new Set([2]))).toEqual(antes)
    expect(lista[0]!.status).toBe("completed")
  })
})

// --- progreso por turno ---------------------------------------------------------------------------------------------

const turno = (id: string, opts: { archivos?: number; todos?: string[]; fallida?: boolean } = {}): TurnoDatos => {
  const parts: unknown[] = []
  if (opts.todos) {
    parts.push({
      type: "tool",
      tool: "todowrite",
      state: {
        status: opts.fallida ? "error" : "completed",
        metadata: { todos: opts.todos.map((status) => ({ content: "x", status, priority: "low" })) },
      },
    })
  }
  return {
    user: { id } as never,
    mensajes: [{ info: { role: "user" } as never, parts: [] }, { info: { role: "assistant" } as never, parts: parts as never }],
    parches: opts.archivos ? [{ hash: "h", files: Array.from({ length: opts.archivos }, (_, i) => `f${i}`) }] : [],
    herramientas: [],
  }
}

describe("progreso por turno (P35)", () => {
  test("archivos tocados o tareas completadas nuevas cuentan; leer o hablar no", () => {
    const p = SessionProgreso.progresoPorTurno([
      turno("m1", { archivos: 2 }),
      turno("m2"),
      turno("m3", { todos: ["completed", "in_progress"] }),
      turno("m4", { todos: ["completed", "in_progress"] }),
      turno("m5", { todos: ["completed", "completed"] }),
    ])
    expect(p.map((x) => x.huboProgreso)).toEqual([true, false, true, false, true])
    expect(p[0]!.motivos).toEqual(["archivos"])
    expect(p[2]!.motivos).toEqual(["tareas"])
    expect(p[4]!.nuevasCompletadas).toBe(1)
  })

  test("una llamada a todowrite con error no cuenta, y una verificación fallida (queda in_progress) tampoco", () => {
    const p = SessionProgreso.progresoPorTurno([
      turno("m1", { todos: ["completed"], fallida: true }),
      turno("m2", { todos: ["in_progress"] }),
    ])
    expect(p.map((x) => x.huboProgreso)).toEqual([false, false])
  })

  test("3 turnos seguidos sin progreso => bloqueado; menos de 3 turnos nunca", () => {
    const sin = (n: number) => Array.from({ length: n }, (_, i) => turno(`s${i}`))
    expect(SessionProgreso.estaBloqueado(SessionProgreso.progresoPorTurno(sin(2)))).toBe(false)
    expect(SessionProgreso.estaBloqueado(SessionProgreso.progresoPorTurno(sin(3)))).toBe(true)
    const conAvance = [turno("a", { archivos: 1 }), ...sin(2)]
    expect(SessionProgreso.turnosSinProgreso(SessionProgreso.progresoPorTurno(conAvance))).toBe(2)
    expect(SessionProgreso.estaBloqueado(SessionProgreso.progresoPorTurno(conAvance))).toBe(false)
    expect(SessionProgreso.estaBloqueado(SessionProgreso.progresoPorTurno([...conAvance, turno("z")]))).toBe(true)
    expect(SessionProgreso.estaBloqueado([], 0)).toBe(false)
  })
})

// --- herramienta con shell real -------------------------------------------------------------------------------------

const it = testEffect(
  Layer.mergeAll(
    LayerNode.compile(
      LayerNode.group([
        Todo.node,
        Permission.node,
        EventV2Bridge.node,
        Session.node,
        SessionProjector.node,
        CrossSpawnSpawner.node,
        FSUtil.node,
        Plugin.node,
        Truncate.node,
        Config.node,
        Agent.node,
        RuntimeFlags.node,
      ]),
    ),
    testInstanceStoreLayer,
  ),
)
const posix = process.platform !== "win32"

afterEach(async () => {
  await disposeAllInstances()
})

const contexto = (
  sessionID: Session.Info["id"],
  opts: {
    ask?: (permission: string, req: Parameters<Tool.Context["ask"]>[0]) => Effect.Effect<void>
    extra?: Record<string, unknown>
  } = {},
) => ({
  sessionID,
  messageID: MessageID.make("msg_plan_ejecutable"),
  callID: "",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  extra: opts.extra,
  metadata: () => Effect.void,
  ask: (req: Parameters<Tool.Context["ask"]>[0]) => (opts.ask ? opts.ask(req.permission, req) : Effect.void),
})

const herramienta = Effect.gen(function* () {
  return yield* (yield* TodoWriteTool).init()
})

const fallo = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  self.pipe(
    Effect.exit,
    Effect.map((exit) => {
      if (Exit.isSuccess(exit)) throw new Error("se esperaba un fallo")
      const err = Cause.squash(exit.cause)
      return err instanceof Error ? err : new Error(String(err))
    }),
  )

const estados = (sessionID: Session.Info["id"]) =>
  Effect.gen(function* () {
    return (yield* (yield* Todo.Service).get(sessionID)).map((x) => x.status)
  })

it.instance(
  "todowrite con aviso devuelve el avance de la lista normalizada junto al JSON",
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const sessionID = (yield* sessions.create({})).id
    const tool = yield* herramienta
    const r = yield* tool.execute(
      { todos: [t("primera", "in_progress"), t("siguiente", "in_progress")] },
      contexto(sessionID),
    )
    expect(JSON.parse(r.output.split("\n")[0]!)).toEqual(r.metadata.todos)
    expect(r.output).toContain("Aviso: había 2 tareas in_progress")
    expect(r.output).toContain(
      "En curso: «primera». Al terminarla, márcala completed junto con la llamada que empiece «siguiente».",
    )
  }),
)

it.instance(
  "todo.updated conserva el turno de origen al entrar otro pedido antes de guardar, incluso al vaciar el plan",
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const sessionID = (yield* sessions.create({})).id
    const tool = yield* herramienta
    const model = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") }
    const pedido = (id: MessageID) =>
      sessions.updateMessage({ id, sessionID, model, agent: "build", role: "user", time: { created: Date.now() } })
    const origen = MessageID.ascending()
    const siguiente = MessageID.ascending()
    yield* pedido(origen)
    const flujo: unknown[] = []
    const listener = ({ payload }: { payload: { type: string; properties?: Record<string, unknown> } }) => {
      const props = payload.properties
      if (props?.sessionID !== sessionID) return
      if (payload.type === "message.updated") flujo.push("pedido")
      if (payload.type === "todo.updated") flujo.push({ turno: props.turno, todos: props.todos })
    }
    GlobalBus.on("event", listener)
    yield* Effect.addFinalizer(() => Effect.sync(() => GlobalBus.off("event", listener)))
    const encode = Schema.encodeSync(Todo.Event.Updated.data)
    expect(encode({ sessionID, todos: [], turno: undefined })).not.toHaveProperty("turno")
    expect(encode({ sessionID, todos: [], turno: siguiente })).toHaveProperty("turno", siguiente)
    const ctx = contexto(sessionID, { extra: { turno: origen }, ask: () => pedido(siguiente).pipe(Effect.asVoid) })
    const todos = [t("primera tarea", "completed")]
    yield* tool.execute({ todos }, ctx)
    yield* tool.execute({ todos: [] }, contexto(sessionID, { extra: { turno: siguiente } }))
    yield* tool.execute({ todos }, contexto(sessionID))
    expect(flujo).toEqual(["pedido", { turno: origen, todos }, { turno: siguiente, todos: [] }, { turno: undefined, todos }])
  }),
)

it.instance(
  "Todo.update conserva verificar al omitirlo y respeta una retirada expresa",
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const todos = yield* Todo.Service
    const events = yield* EventV2Bridge.Service
    const sessionID = (yield* sessions.create({})).id
    yield* todos.update({ sessionID, todos: [t("antes", "pending", { id: "a", verificar: "$ echo a" })] })
    const received = yield* Deferred.make<ReadonlyArray<Todo.Info>>()
    const unsubscribe = yield* events.listen((event) => {
      if (event.type !== Todo.Event.Updated.type) return Effect.void
      const data = event.data as typeof Todo.Event.Updated.data.Type
      if (data.sessionID !== sessionID) return Effect.void
      return Deferred.succeed(received, data.todos)
    })
    yield* Effect.addFinalizer(() => unsubscribe)
    yield* todos.update({ sessionID, todos: [t("después", "in_progress", { id: "a" })] })
    expect((yield* todos.get(sessionID))[0]!.verificar).toBe("$ echo a")
    expect((yield* awaitWithTimeout(Deferred.await(received), "faltó todo.updated"))[0]!.verificar).toBe("$ echo a")
    yield* todos.update({ sessionID, todos: [t("después", "pending", { id: "a", verificar: "" })] })
    yield* todos.update({ sessionID, todos: [t("después", "completed", { id: "a" })] })
    expect((yield* todos.get(sessionID))[0]!.verificar).toBeUndefined()
  }),
)

describe("aprobación previa de verificaciones del plan", () => {
  // El lanzador nunca crea procesos, incluso si se pierde una comprobación de permiso.
  const preparar = (decision: "denegar" | "cambiar" | "permitir") =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const sessionID = (yield* sessions.create({})).id
      const consultas: unknown[] = []
      const permisos: string[] = []
      const ctx = {
        ...contexto(sessionID, {
          ask: (permiso) => {
            permisos.push(permiso)
            return permiso === "todowrite" ? Effect.void : Effect.die(new Error("permiso del shell denegado"))
          },
        }),
        callID: "llamada-del-plan",
      }
      const plugin = Plugin.Service.of({
        init: () => Effect.void,
        list: () => Effect.succeed([]),
        trigger: (name, input, output) =>
          Effect.sync(() => {
            if (name !== "tool.execute.before") return output
            consultas.push({ input, output })
            if (decision === "denegar") throw new Error("plan sin aprobar")
            if (decision === "cambiar") Object.assign(output as object, { args: { command: "otra" } })
            return output
          }),
      })
      const tool = yield* herramienta.pipe(
        Effect.provideService(Plugin.Service, plugin),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die(new Error("no se deben lanzar procesos"))),
        ),
      )
      return { sessionID, consultas, permisos, guardar: (todos: Todo.Info[]) => tool.execute({ todos }, ctx) }
    })

  it.instance(
    "permite planificar sin ejecutar y exige aprobación al cerrar una tarea con criterio heredado",
    Effect.gen(function* () {
      const x = yield* preparar("denegar")
      yield* x.guardar([
        t("revisar", "completed", { verificar: "comprobación manual" }),
        t("prueba", "pending", { id: "a", verificar: "$ node --test" }),
      ])
      expect(x.consultas).toEqual([])
      const error = yield* fallo(
        x.guardar([t("renombrada", "completed", { id: "a" }), t("siguiente", "completed", { depende_de: ["a"] })]),
      )
      expect(error.message).toContain("plan sin aprobar")
      expect(x.consultas).toEqual([
        {
          input: { tool: "bash", sessionID: x.sessionID, callID: "llamada-del-plan" },
          output: { args: { command: "node --test" } },
        },
      ])
      expect(x.permisos).toEqual(["todowrite", "todowrite"])
      expect(yield* estados(x.sessionID)).toEqual(["in_progress", "pending"])
    }),
  )

  for (const [decision, mensaje] of [
    ["denegar", "plan sin aprobar"],
    ["cambiar", "modificó"],
    ["permitir", "permiso del shell denegado"],
  ] as const) {
    it.instance(
      "criterio explícito y decisión del gancho: " + decision,
      Effect.gen(function* () {
        const x = yield* preparar(decision)
        const error = yield* fallo(x.guardar([t("prueba", "completed", { verificar: "$ node --test" })]))
        expect(error.message).toContain(mensaje)
        expect(x.consultas).toHaveLength(1)
        expect(x.permisos).toEqual(decision === "permitir" ? ["todowrite", "bash"] : ["todowrite"])
        expect(yield* estados(x.sessionID)).toEqual(["in_progress"])
      }),
    )
  }
})

describe.skipIf(!posix)("todowrite con verificar (shell real)", () => {
  it.instance(
    "verifica primero los requisitos, omite las dependientes y sigue con las independientes",
    Effect.gen(function* () {
      const tmp = yield* TestInstance
      const sessionID = (yield* (yield* Session.Service).create({})).id
      const tool = yield* herramienta
      const lista = [
        t("publicar", "completed", { depende_de: ["b", "d"], verificar: "$ echo final >> orden.txt" }),
        t("empaquetar", "completed", { id: "b", depende_de: ["a"] }),
        t("probar", "completed", { id: "a", verificar: "$ echo base >> orden.txt; exit 3" }),
        t("documentar", "completed", { id: "d", verificar: "$ echo doc >> orden.txt" }),
        t("otra", "completed", { verificar: "$ echo otra >> orden.txt; exit 4" }),
      ]
      const r = yield* tool.execute({ todos: lista }, contexto(sessionID))
      const orden = () => fs.readFileSync(path.join(tmp.directory, "orden.txt"), "utf8").trim().split("\n")
      expect(orden()).toEqual(["base", "doc", "otra"])
      expect(yield* estados(sessionID)).toEqual(["pending", "pending", "in_progress", "completed", "pending"])
      expect(r.metadata.verificacionesFallidas).toEqual([2, 4]) // sin contar la comprobación omitida
      expect(validarDependencias(r.metadata.todos)).toBeUndefined()
      expect(r.output).toContain("«publicar»: verificación omitida")
      expect(r.output).toContain("«empaquetar»: queda pending")
      expect(r.output).toContain("código 3). Queda in_progress")
      expect(r.output).toContain("código 4). Queda pending")
      expect(r.output).not.toContain("si ya está, márcala completed")
      // Al corregir, la tarea independiente ya verificada no vuelve a ejecutarse.
      const corregida = lista.map((item, i) =>
        i === 2 || i === 4 ? { ...item, verificar: "$ echo corregida >> orden.txt" } : item,
      )
      const segunda = yield* tool.execute({ todos: corregida }, contexto(sessionID))
      expect(orden()).toEqual(["base", "doc", "otra", "corregida", "final", "corregida"])
      expect(segunda.metadata.todos.every((item) => item.status === "completed")).toBe(true)
      expect(segunda.metadata).not.toHaveProperty("verificacionesFallidas")
    }),
  )

  it.instance(
    "un permiso rechazado conserva una lista provisional válida y no confirma las dependientes",
    Effect.gen(function* () {
      const sessionID = (yield* (yield* Session.Service).create({})).id
      const tool = yield* herramienta
      const ctx = contexto(sessionID, {
        ask: (permission) => (permission === "bash" ? Effect.die(new Error("RejectedError")) : Effect.void),
      })
      const todos = [
        t("final", "completed", { depende_de: ["a"] }),
        t("base", "completed", { id: "a", verificar: "$ true" }),
      ]
      expect((yield* fallo(tool.execute({ todos }, ctx))).message).toContain("RejectedError")
      expect(yield* estados(sessionID)).toEqual(["pending", "in_progress"])
    }),
  )

  it.instance(
    "cerrar sin verificar ejecuta el comando guardado una vez aunque se renombre la tarea con id",
    Effect.gen(function* () {
      const tmp = yield* TestInstance
      const sessions = yield* Session.Service
      const todos = yield* Todo.Service
      const sessionID = (yield* sessions.create({})).id
      const tool = yield* herramienta
      yield* tool.execute(
        { todos: [t("antes", "pending", { id: "a", verificar: "$ echo x >> heredada.txt" })] },
        contexto(sessionID),
      )
      const r = yield* tool.execute({ todos: [t("después", "completed", { id: "a" })] }, contexto(sessionID))
      yield* tool.execute({ todos: [t("otro nombre", "completed", { id: "a" })] }, contexto(sessionID))
      expect(fs.readFileSync(path.join(tmp.directory, "heredada.txt"), "utf8")).toBe("x\n")
      expect(r.output).toContain("verificación OK")
      expect(r.metadata.todos[0]!.verificar).toBe("$ echo x >> heredada.txt")
      expect(r.output).toContain(JSON.stringify(r.metadata.todos))
      expect((yield* todos.get(sessionID))[0]!.status).toBe("completed")
    }),
  )

  it.instance(
    "cerrar sin verificar conserva el permiso shell y no marca completed si se niega",
    Effect.gen(function* () {
      const tmp = yield* TestInstance
      const sessions = yield* Session.Service
      const sessionID = (yield* sessions.create({})).id
      const tool = yield* herramienta
      yield* tool.execute(
        { todos: [t("marca", "pending", { verificar: "$ touch heredada.txt" })] },
        contexto(sessionID),
      )
      const error = yield* fallo(
        tool.execute(
          { todos: [t("marca", "completed")] },
          contexto(sessionID, {
            ask: (permission) => (permission === "bash" ? Effect.die(new Error("RejectedError")) : Effect.void),
          }),
        ),
      )
      expect(error.message).toContain("RejectedError")
      expect(fs.existsSync(path.join(tmp.directory, "heredada.txt"))).toBe(false)
      expect(yield* estados(sessionID)).toEqual(["in_progress"])
    }),
  )

  it.instance(
    "verificar vacío retira el comando guardado sin ejecutarlo al cerrar",
    Effect.gen(function* () {
      const tmp = yield* TestInstance
      const sessions = yield* Session.Service
      const todos = yield* Todo.Service
      const sessionID = (yield* sessions.create({})).id
      const tool = yield* herramienta
      yield* tool.execute(
        { todos: [t("marca", "pending", { verificar: "$ touch retirada.txt" })] },
        contexto(sessionID),
      )
      const r = yield* tool.execute({ todos: [t("marca", "completed", { verificar: "" })] }, contexto(sessionID))
      yield* tool.execute({ todos: [t("marca", "completed")] }, contexto(sessionID))
      expect(fs.existsSync(path.join(tmp.directory, "retirada.txt"))).toBe(false)
      expect(r.output).not.toContain("Verificación")
      expect((yield* todos.get(sessionID))[0]!.verificar).toBeUndefined()
      expect(yield* estados(sessionID)).toEqual(["completed"])
    }),
  )

  it.instance(
    "un hito comprueba y cierra varias tareas y abre solo la siguiente en una actualización",
    Effect.gen(function* () {
      const tmp = yield* TestInstance
      const sessions = yield* Session.Service
      const sessionID = (yield* sessions.create({})).id
      const tool = yield* herramienta
      const todos = [
        t("primera", "in_progress", { verificar: "$ echo primera >> verificadas.txt" }),
        t("segunda", "pending", { verificar: "$ echo segunda >> verificadas.txt" }),
        t("siguiente", "pending"),
      ]
      yield* tool.execute({ todos }, contexto(sessionID))
      const r = yield* tool.execute(
        { todos: todos.map((todo, index) => ({ ...todo, status: index < 2 ? "completed" : "in_progress" })) },
        contexto(sessionID),
      )
      expect(fs.readFileSync(path.join(tmp.directory, "verificadas.txt"), "utf8")).toBe("primera\nsegunda\n")
      expect(r.metadata.todos.map((todo) => todo.status)).toEqual(["completed", "completed", "in_progress"])
      expect(r.output).toContain("En curso: «siguiente». Es la última: ciérrala al terminar.")
      expect(yield* estados(sessionID)).toEqual(["completed", "completed", "in_progress"])
    }),
  )

  it.instance(
    "un comando que sale 0 deja la tarea completed y corrió de verdad",
    Effect.gen(function* () {
      const tmp = yield* TestInstance
      const sessionID = (yield* (yield* Session.Service).create({})).id
      const tool = yield* herramienta
      const r = yield* tool.execute(
        { todos: [t("crear marca", "completed", { verificar: "$ touch marca.txt && echo listo" })] },
        contexto(sessionID),
      )
      expect(fs.existsSync(path.join(tmp.directory, "marca.txt"))).toBe(true)
      expect(r.output).toContain("verificación OK")
      expect(r.metadata.todos[0]!.status).toBe("completed")
      expect(yield* estados(sessionID)).toEqual(["completed"])
    }),
  )

  it.instance(
    "un plan largo aprobado muestra cada comprobación sin devolver la lista idéntica y respeta el ahorro desactivado",
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const tool = yield* herramienta
      const todos = [
        t("revisar entradas", "completed", { verificar: "$ echo entradas" }),
        t("validar salida", "completed", { verificar: "$ echo salida" }),
        ...Array.from({ length: 20 }, (_, i) => t("Revisar documento " + i)),
      ]
      const antes = process.env.LAZUNOX_AHORRO_TOKENS
      try {
        for (const ahorro of ["on", "0"]) {
          process.env.LAZUNOX_AHORRO_TOKENS = ahorro
          const sessionID = (yield* sessions.create({})).id
          const r = yield* tool.execute({ todos }, contexto(sessionID))
          expect(r.metadata.todos).toEqual(todos)
          expect(r.output.match(/verificación OK/g)).toHaveLength(2)
          expect(r.output.match(/código 0/g)).toHaveLength(2)
          expect(r.output.indexOf("echo entradas")).toBeLessThan(r.output.indexOf("echo salida"))
          if (ahorro === "0") expect(r.output).toContain(JSON.stringify(todos))
          else {
            expect(r.output).toStartWith("Lista guardada: 22 tareas")
            expect(r.output).not.toContain("Revisar documento 19")
            expect(r.output.length).toBeLessThan(JSON.stringify(todos).length / 2)
          }
        }
      } finally {
        if (antes === undefined) delete process.env.LAZUNOX_AHORRO_TOKENS
        else process.env.LAZUNOX_AHORRO_TOKENS = antes
      }
    }),
  )

  it.instance(
    "muestra el plan que cambió un gancho aunque la comprobación se apruebe",
    Effect.gen(function* () {
      const sessionID = (yield* (yield* Session.Service).create({})).id
      const tool = yield* herramienta
      const ctx = contexto(sessionID, { extra: { planModificado: true } })
      const todos = [t("base", "completed", { verificar: "$ echo correcto" }), t("pendiente del gancho")]
      const r = yield* tool.execute({ todos }, ctx)
      expect(r.output).toContain(JSON.stringify(todos))
      expect(r.output).toContain("verificación OK")
      expect(r.metadata.todos).toEqual(todos)
    }),
  )

  it.instance(
    "si el comando falla la tarea queda in_progress, se informa y la salida vuelve al modelo",
    Effect.gen(function* () {
      const sessionID = (yield* (yield* Session.Service).create({})).id
      const tool = yield* herramienta
      const r = yield* tool.execute(
        {
          todos: [
            t("pasar pruebas", "completed", { verificar: "$ echo rotas >&2; exit 3" }),
            t("siguiente", "pending"),
          ],
        },
        contexto(sessionID),
      )
      expect(r.output).toContain("FALLÓ")
      expect(r.output).toContain("código 3")
      expect(r.output).toContain("rotas")
      expect(r.output).toContain("En curso: «pasar pruebas». Corrige la verificación fallida antes de marcarla completed.")
      expect(r.output).not.toContain("empiece «siguiente»")
      expect(r.metadata.todos.map((x) => x.status)).toEqual(["in_progress", "pending"])
      expect(yield* estados(sessionID)).toEqual(["in_progress", "pending"])
    }),
  )

  it.instance(
    "S2: si el permiso de shell se NIEGA el comando no corre y la tarea queda in_progress",
    Effect.gen(function* () {
      const tmp = yield* TestInstance
      const sessionID = (yield* (yield* Session.Service).create({})).id
      const tool = yield* herramienta
      const preguntas: string[] = []
      const ctx = contexto(sessionID, {
        ask: (permission) => {
          preguntas.push(permission)
          return permission === "bash" ? Effect.die(new Error("RejectedError")) : Effect.void
        },
      })
      const error = yield* fallo(
        tool.execute({ todos: [t("peligro", "completed", { verificar: "$ touch intruso.txt" })] }, ctx),
      )
      expect(error.message).toContain("RejectedError")
      expect(preguntas).toContain("bash") // el comando SÍ pasó por el permiso de shell
      expect(fs.existsSync(path.join(tmp.directory, "intruso.txt"))).toBe(false)
      expect(yield* estados(sessionID)).toEqual(["in_progress"]) // nunca «hecha» sin comprobar
    }),
  )

  it.instance(
    "S2: en modo solo lectura (plan) un verificar que escribe no corre",
    Effect.gen(function* () {
      const tmp = yield* TestInstance
      const sessionID = (yield* (yield* Session.Service).create({})).id
      const tool = yield* herramienta
      const error = yield* fallo(
        tool.execute(
          { todos: [t("escribir", "completed", { verificar: "$ echo hola > x.txt" })] },
          contexto(sessionID, { extra: { soloLectura: true } }),
        ),
      )
      expect(error.message).toContain("Modo plan")
      expect(fs.existsSync(path.join(tmp.directory, "x.txt"))).toBe(false)
      expect(yield* estados(sessionID)).toEqual(["in_progress"])
    }),
  )

  for (const decision of ["deny", "reject", "once", "allow"] as const) {
    it.instance(
      `S2: verificar exterior con tarjeta bash única y decisión ${decision}`,
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const permission = yield* Permission.Service
        const sessionID = (yield* sessions.create({})).id
        const tool = yield* herramienta
        const fuera = path.join(yield* tmpdirScoped(), "marca.txt")
        const preguntas: Parameters<Tool.Context["ask"]>[0][] = []
        const ctx = contexto(sessionID, {
          ask: (_, req) => {
            preguntas.push(req)
            return permission
              .ask({
                ...req,
                sessionID,
                ruleset: [
                  { permission: "*", pattern: "*", action: "allow" },
                  {
                    permission: "external_directory",
                    pattern: "*",
                    action: decision === "deny" || decision === "allow" ? decision : "ask",
                  },
                ],
              })
              .pipe(Effect.orDie)
          },
        })
        const fiber = yield* tool
          .execute({ todos: [t("fuera", "completed", { verificar: `$ touch ${fuera}` })] }, ctx)
          .pipe(Effect.exit, Effect.forkChild)
        if (decision === "reject" || decision === "once") {
          const pending = yield* pollWithTimeout(
            permission.list().pipe(Effect.map((requests) => (requests.length ? requests : undefined))),
            "no llegó la tarjeta de verificar",
          )
          expect(pending).toHaveLength(1)
          expect(pending[0]!.permission).toBe("bash")
          expect(pending[0]!.metadata.externalDirectories).toContain(path.dirname(fuera))
          expect(fs.existsSync(fuera)).toBe(false)
          expect(yield* estados(sessionID)).toEqual(["in_progress"])
          yield* permission.reply({ requestID: pending[0]!.id, reply: decision })
        }
        const exit = yield* Fiber.join(fiber)
        expect(preguntas.map((req) => req.permission)).toEqual(["todowrite", "bash"])
        expect(preguntas[1]!.metadata.externalDirectories).toContain(path.dirname(fuera))
        expect(preguntas[1]!.metadata.patterns).toContain(path.dirname(fuera) + "/*")
        expect(yield* permission.list()).toEqual([])
        if (decision === "deny" || decision === "reject") {
          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit))
            expect(Cause.squash(exit.cause)).toBeInstanceOf(
              decision === "deny" ? PermissionV1.DeniedError : PermissionV1.CorrectedError,
            )
          expect(fs.existsSync(fuera)).toBe(false)
          expect(yield* estados(sessionID)).toEqual(["in_progress"])
          return
        }
        expect(Exit.isSuccess(exit)).toBe(true)
        expect(fs.existsSync(fuera)).toBe(true)
        expect(yield* estados(sessionID)).toEqual(["completed"])
      }),
    )
  }

  it.instance(
    "un verificar sin «$ » es texto: no ejecuta nada y la tarea queda completed",
    Effect.gen(function* () {
      const sessionID = (yield* (yield* Session.Service).create({})).id
      const tool = yield* herramienta
      const preguntas: string[] = []
      const r = yield* tool.execute(
        { todos: [t("revisar", "completed", { verificar: "touch no-debe-existir.txt" })] },
        contexto(sessionID, { ask: (p) => (preguntas.push(p), Effect.void) }),
      )
      expect(preguntas).toEqual(["todowrite"])
      expect(r.output).not.toContain("Verificación")
      expect(yield* estados(sessionID)).toEqual(["completed"])
    }),
  )

  it.instance(
    "más de una tarea in_progress se normaliza (queda la primera) y se avisa en una línea, sin fallar",
    Effect.gen(function* () {
      const sessionID = (yield* (yield* Session.Service).create({})).id
      const tool = yield* herramienta
      const r = yield* tool.execute({ todos: [t("a", "in_progress"), t("b", "in_progress")] }, contexto(sessionID))
      expect(r.output).toContain("Aviso: había 2 tareas in_progress")
      expect(yield* estados(sessionID)).toEqual(["in_progress", "pending"])
    }),
  )

  it.instance(
    "una lista sin cambios devuelve solo un resumen corto (no repite la lista)",
    Effect.gen(function* () {
      const sessionID = (yield* (yield* Session.Service).create({})).id
      const tool = yield* herramienta
      const r = yield* tool.execute({ todos: [t("a", "completed"), t("b", "in_progress")] }, contexto(sessionID))
      expect(r.output).toBe(
        "Lista guardada: 2 tareas (1 completed, 1 in_progress, 0 pending).\nEn curso: «b». Es la última: ciérrala al terminar.",
      )
    }),
  )

  it.instance(
    "reescribir la lista no repite la verificación de lo que ya estaba completed",
    Effect.gen(function* () {
      const tmp = yield* TestInstance
      const sessionID = (yield* (yield* Session.Service).create({})).id
      const tool = yield* herramienta
      const todos = [t("contar", "completed", { verificar: "$ echo x >> cuenta.txt" })]
      yield* tool.execute({ todos }, contexto(sessionID))
      yield* tool.execute({ todos: [...todos, t("otra")] }, contexto(sessionID))
      const lineas = fs.readFileSync(path.join(tmp.directory, "cuenta.txt"), "utf8").trim().split("\n")
      expect(lineas.length).toBe(1)
    }),
  )

  it.instance(
    "verificar y bloqueado se guardan y vuelven a leerse",
    Effect.gen(function* () {
      const sessionID = (yield* (yield* Session.Service).create({})).id
      const tool = yield* herramienta
      yield* tool.execute(
        { todos: [t("a", "pending", { verificar: "texto", bloqueado: true }), t("b", "pending")] },
        contexto(sessionID),
      )
      const guardadas = yield* (yield* Todo.Service).get(sessionID)
      expect(guardadas[0]).toEqual({ content: "a", status: "pending", priority: "medium", verificar: "texto", bloqueado: true })
      expect(guardadas[1]).toEqual({ content: "b", status: "pending", priority: "medium" })
    }),
  )
})
