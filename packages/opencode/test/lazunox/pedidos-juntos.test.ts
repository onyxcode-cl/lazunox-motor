// Lazunox: varios pedidos enviados mientras el turno anterior trabaja o se cierra. Todos llegan al modelo después de enviarse, todos quedan
// cubiertos por una respuesta final posterior y cada quien recibe la suya.
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { PedidosJuntos } from "../../src/session/pedidos-juntos"
import { SessionRunState } from "../../src/session/run-state"
import { httpError, reply } from "../lib/llm-server"
import { sesionConPeticion, useServerConfig } from "./bucle-util"
import {
  asentar,
  ceder,
  cliente,
  contenido,
  detenida,
  ensayo,
  enviar,
  it,
  mensajes,
  MOMENTOS,
  type Momento,
} from "./pedidos-util"

const AVISO = "[Aviso del motor: "
const avisos = (cuerpo: unknown) => JSON.stringify(cuerpo).split(AVISO).length - 1

/** Con el primero aún sin terminar, los tardíos se suman a él. */
const SIN_TERMINAR: readonly Momento[] = ["herramienta", "reintento"]
const CASOS: readonly (readonly [Momento, number])[] = [
  ...MOMENTOS.map((momento) => [momento, 2] as const),
  ["respondiendo", 3],
  ["resultado", 3],
  ["manual", 3],
]

describe("cada pedido se contesta", () => {
  for (const [momento, cuantos] of CASOS)
    it.instance(
      `${momento}: ${cuantos} envíos`,
      () =>
        Effect.gen(function* () {
          const r = yield* ensayo(momento, cuantos)
          const enviados = r.msgs.filter((m) => m.info.role === "user" && /^(SEGUNDO|TERCERO|CUARTO)$/.test(contenido(m)))
          expect(enviados).toHaveLength(cuantos)
          const finales = enviados.map((pedido) => PedidosJuntos.respuesta(r.msgs, pedido.info.id))
          for (const [i, pedido] of enviados.entries()) {
            const final = finales[i]
            if (final?.info.role !== "assistant") throw new Error(`${contenido(pedido)} se quedó sin respuesta`)
            expect(final.info.finish).toBe("stop")
            // La respuesta se empezó con el pedido ya guardado y en la petición.
            const peticion = r.cuerpos.find((c) => JSON.stringify(c).includes(`"${contenido(pedido)}`))
            expect(peticion).toBeDefined()
            expect(r.msgs.indexOf(final)).toBeGreaterThan(r.msgs.indexOf(pedido))
            expect(r.clientes[i + 1]).toBe(contenido(final))
          }
          // Lo ya contestado no se vuelve a contestar.
          if (!SIN_TERMINAR.includes(momento) && momento !== "compactacion" && momento !== "manual")
            expect(r.clientes[0]).toBe("uno")
          if (SIN_TERMINAR.includes(momento)) expect(r.clientes[0]).toBe(r.clientes[1])
          expect(new Set(r.peticiones).size).toBe(r.peticiones.length)
          // Ninguna petición acaba en la respuesta a otro pedido.
          for (const p of r.peticiones) expect(p).not.toMatch(/(^| )a\S*$/)
          // Cada vuelta que atiende a varios lo dice, y solo esas.
          const juntos = r.msgs.flatMap((m) =>
            m.parts.flatMap((p) => (p.type === "text" && p.metadata?.[PedidosJuntos.MARCA] ? [p.metadata[PedidosJuntos.MARCA]] : [])),
          )
          const grupos = Map.groupBy(enviados, (_, i) => finales[i]!.info.id)
          expect(juntos).toHaveLength(
            [...grupos.values()].filter((g) => g.length > 1).length +
              (SIN_TERMINAR.includes(momento) && grupos.values().next().value?.length === 1 ? 1 : 0),
          )
        }),
      { git: true },
      30_000,
    )
})

const abrir = (cuantas: number) =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig()
    const sesiones = yield* Effect.forEach(Array.from({ length: cuantas }), () => sesionConPeticion("PRIMERO"))
    return { llm, sesiones }
  })

describe("Detener, fallos y límites", () => {
  for (const momento of ["respondiendo", "gancho", "resultado", "herramienta", "manual"] as const)
    it.instance(
      `Detener entre dos envíos (${momento}): el anterior no arranca y el posterior sí, sin darlo por pendiente`,
      () =>
        Effect.gen(function* () {
          const s = yield* detenida(momento)
          const antes = yield* enviar(s.id, "SEGUNDO")
          const parada = yield* s.prompt.cancel(s.id).pipe(Effect.forkChild)
          yield* ceder(20)
          const despues = yield* enviar(s.id, "TERCERO")
          yield* s.soltar
          yield* Fiber.join(parada)
          const final = yield* cliente(despues)
          yield* cliente(antes)
          yield* asentar(s.id)
          const msgs = yield* mensajes(s.id)
          const ids = (t: string) => msgs.find((m) => m.info.role === "user" && contenido(m) === t)!.info.id
          const de = (t: string) => msgs.filter((m) => m.info.role === "assistant" && m.info.parentID === ids(t))
          expect(de("SEGUNDO")).toHaveLength(0)
          expect(de("TERCERO")).toHaveLength(1)
          expect(final).toBe(contenido(de("TERCERO")[0]!))
          const cuerpos = yield* s.llm.inputs
          expect(cuerpos.filter((c) => JSON.stringify(c).includes('"TERCERO'))).toHaveLength(1)
          // El modelo ve lo que se escribió, pero nadie le dice que lo detenido siga pendiente.
          expect(avisos(cuerpos.at(-1))).toBe(0)
        }),
      { git: true },
      30_000,
    )

  it.instance(
    "con los pasos gastados en el primero, los siguientes traen los suyos",
    () =>
      Effect.gen(function* () {
        const s = yield* detenida("respondiendo", 1)
        const envios = [yield* enviar(s.id, "SEGUNDO"), yield* enviar(s.id, "TERCERO")]
        yield* s.soltar
        expect(yield* cliente(s.turno)).toBe("uno")
        for (const envio of envios) expect(yield* cliente(envio)).toBe("dos")
        yield* asentar(s.id)
        expect(yield* s.llm.calls).toBe(2)
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "un rechazo del proveedor al primero no se lleva a los que llegaron después",
    () =>
      Effect.gen(function* () {
        const { llm, sesiones } = yield* abrir(1)
        const { session, prompt } = sesiones[0]!
        const turnos = yield* SessionRunState.Service
        // Se retiene: si el rechazo se cierra antes de que llegue el tercero, cada uno lleva su propia respuesta y no se prueba nada.
        const rechazo = Promise.withResolvers<void>()
        yield* llm.push(
          httpError(400, { error: { message: "petición no válida" } }, undefined, rechazo.promise),
          reply().text("dos").stop(),
        )
        const primero = yield* prompt.loop({ sessionID: session.id }).pipe(Effect.forkChild)
        yield* llm.wait(1)
        const envios = [yield* enviar(session.id, "SEGUNDO"), yield* enviar(session.id, "TERCERO")]
        rechazo.resolve()
        expect(yield* cliente(primero)).toContain("!")
        for (const envio of envios) expect(yield* cliente(envio)).toBe("dos")
        yield* asentar(session.id)
        expect(yield* llm.calls).toBe(2)
        expect(yield* turnos.pending(session.id)).toEqual([])
      }),
    { git: true },
    30_000,
  )

  // Sin retener el rechazo, los siguientes llegan antes o después de que se cierre: valen una respuesta conjunta o una para cada uno.
  for (const espera of [0, 5, 50, 300])
    it.instance(
      `un rechazo inmediato no deja a nadie sin respuesta ni lo contesta dos veces (${espera} ms)`,
      () =>
        Effect.gen(function* () {
          const { llm, sesiones } = yield* abrir(1)
          const { session, prompt } = sesiones[0]!
          const turnos = yield* SessionRunState.Service
          yield* llm.push(
            httpError(400, { error: { message: "petición no válida" } }),
            reply().text("dos").stop(),
            reply().text("tres").stop(),
          )
          const primero = yield* prompt.loop({ sessionID: session.id }).pipe(Effect.forkChild)
          yield* llm.wait(1)
          const segundo = yield* enviar(session.id, "SEGUNDO")
          yield* Effect.sleep(espera)
          const tercero = yield* enviar(session.id, "TERCERO")
          expect(yield* cliente(primero)).toContain("!")
          const recibido = [yield* cliente(segundo), yield* cliente(tercero)]
          yield* asentar(session.id)
          const llamadas = yield* llm.calls
          expect(recibido).toEqual(llamadas === 2 ? ["dos", "dos"] : ["dos", "tres"])
          expect(llamadas === 2 || llamadas === 3).toBe(true)
          // La última petición ya llevaba los dos pedidos y cada uno consta una sola vez en el historial.
          const ultima = JSON.stringify((yield* llm.inputs).at(-1))
          for (const texto of ["SEGUNDO", "TERCERO"]) expect(ultima.split(`"${texto}`)).toHaveLength(2)
          const guardados = yield* mensajes(session.id)
          expect(guardados.filter((m) => m.info.role === "user")).toHaveLength(3)
          expect(guardados.filter((m) => m.info.role === "assistant" && !m.info.error)).toHaveLength(llamadas - 1)
          expect(yield* turnos.pending(session.id)).toEqual([])
        }),
      { git: true },
      30_000,
    )

  it.instance(
    "cada sesión contesta los suyos",
    () =>
      Effect.gen(function* () {
        const { llm, sesiones } = yield* abrir(3)
        const puerta = Promise.withResolvers<void>()
        for (const i of sesiones.keys()) {
          const propia = (hit: { body: unknown }) => JSON.stringify(hit.body).includes(`"propio ${i}`)
          yield* llm.pushMatch(propia, reply().text(`respuesta ${i}`).stop())
        }
        yield* llm.push(...sesiones.map(() => reply().wait(puerta.promise).text("uno").stop()))
        const turnos = yield* Effect.forEach(sesiones, (s) =>
          s.prompt.loop({ sessionID: s.session.id }).pipe(Effect.forkChild),
        )
        yield* llm.wait(3)
        const envios = yield* Effect.forEach(sesiones, (s, i) =>
          Effect.all([enviar(s.session.id, `propio ${i} a`), enviar(s.session.id, `propio ${i} b`)]),
        )
        puerta.resolve()
        yield* Effect.forEach(turnos, cliente)
        for (const [i, par] of envios.entries())
          for (const envio of par) expect(yield* cliente(envio)).toBe(`respuesta ${i}`)
        expect(yield* llm.calls).toBe(6)
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "un aviso automático que se cuela detrás no tapa el pedido",
    () =>
      Effect.gen(function* () {
        const s = yield* detenida("resultado")
        const pedido = yield* enviar(s.id, "SEGUNDO")
        const aviso = yield* enviar(s.id, "terminó un trabajo de fondo", true)
        yield* s.soltar
        expect(yield* cliente(pedido)).toBe("dos")
        yield* cliente(aviso)
        yield* asentar(s.id)
        const cuerpos = yield* s.llm.inputs
        expect(cuerpos).toHaveLength(2)
        expect(avisos(cuerpos[1])).toBe(1)
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "un pedido solo no añade avisos ni peticiones, tampoco con herramientas",
    () =>
      Effect.gen(function* () {
        const { llm } = yield* useServerConfig()
        const { prompt, session } = yield* sesionConPeticion("nota previa")
        yield* llm.push(reply().tool("bash", { command: "echo a", description: "a" }), reply().text("fin").stop())
        const r = yield* prompt.prompt({ sessionID: session.id, agent: "build", parts: [{ type: "text", text: "SOLO" }] })
        expect(contenido(r)).toBe("fin")
        yield* asentar(session.id)
        expect(yield* llm.calls).toBe(2)
        for (const c of yield* llm.inputs) expect(avisos(c)).toBe(0)
      }),
    { git: true },
    30_000,
  )
})

// --- Reglas puras

let reloj = 0
const usuario = (id: string, texto = id, synthetic?: boolean) =>
  ({
    info: { id, role: "user", time: { created: ++reloj } },
    parts: [{ type: "text", text: texto, synthetic }],
  }) as unknown as SessionV1.WithParts
const asistente = (id: string, parentID: string, extra: object = { finish: "stop" }) =>
  ({
    info: { id, role: "assistant", parentID, time: { created: ++reloj }, ...extra },
    parts: [{ type: "text", text: id }],
  }) as unknown as SessionV1.WithParts
const ids = (msgs: SessionV1.WithParts[]) => msgs.map((m) => String(m.info.id)).join(" ")

describe("orden y cobertura", () => {
  test("lo guardado antes de crear una respuesta que no lo leyó va detrás de ella", () => {
    const fuera = [usuario("a"), usuario("b"), usuario("c"), asistente("r1", "a", { finish: "tool-calls" }), asistente("r2", "a")]
    expect(ids(PedidosJuntos.ordenar(fuera))).toBe("a r1 r2 b c")
    const bien = [usuario("a"), asistente("r1", "a"), usuario("b"), usuario("c"), asistente("r2", "c")]
    expect(PedidosJuntos.ordenar(bien)).toBe(bien)
    // Un aviso del motor no es un pedido, y un padre que no está a la vista no dice nada.
    const otros = [usuario("a"), usuario("n", "n", true), asistente("r1", "a"), usuario("b"), asistente("r2", "?")]
    expect(PedidosJuntos.ordenar(otros)).toBe(otros)
  })

  test("la respuesta de cada pedido es la primera final que lo cubre", () => {
    const msgs = [
      usuario("a"),
      asistente("r1", "a", { finish: "tool-calls" }),
      asistente("r2", "a"),
      usuario("n", "sigue", true),
      asistente("r3", "n"),
      usuario("b"),
      usuario("c"),
      asistente("r4", "c"),
      usuario("d"),
      asistente("r5", "d", { error: { name: "MessageAbortedError", data: { message: "" } } }),
      usuario("e"),
      asistente("r6", "e", { finish: "tool-calls" }),
    ]
    const de = (id: string) => PedidosJuntos.respuesta(msgs, id)?.info.id as string | undefined
    expect([de("a"), de("b"), de("c"), de("d"), de("e"), de("x")]).toEqual(["r3", "r4", "r4", undefined, undefined, undefined])
  })

  test("solo se avisa de lo que el modelo podría pasar por alto", () => {
    const b = usuario("b")
    const c = usuario("c")
    const msgs = [usuario("a"), asistente("r1", "a"), b, c]
    const sin = (lista: SessionV1.WithParts[], vivos: string[]) =>
      PedidosJuntos.sinContestar(lista, vivos, lista.at(-1)!.info.id as SessionV1.User["id"])
    expect(sin(msgs, ["a", "b", "c"])).toEqual(["b", "c"])
    // Lo detenido o guardado sin pedir respuesta no está entre los vivos.
    expect(sin(msgs, ["c"])).toEqual([])
    expect(sin([b, usuario("n", "aviso", true)], ["b"])).toEqual(["b"])
    expect(sin([b, asistente("r2", "b", { finish: "tool-calls" }), usuario("n", "aviso", true)], ["b"])).toEqual([])
    const aviso = PedidosJuntos.aviso(["b", "c"], c)!
    expect(aviso.text).toContain("Los últimos 2 mensajes")
    expect(PedidosJuntos.aviso(["b", "c"], { ...c, parts: [...c.parts, aviso as never] })).toBeUndefined()
  })
})
