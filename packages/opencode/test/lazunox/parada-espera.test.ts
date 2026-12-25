// Detener cuando algo retiene el cierre o la base: lo que espera no empieza, la interrupción no aguarda a la escritura y la constancia no se
// pierde. Cada carrera se fuerza reteniendo una operación o haciéndola fallar, sin pausas al azar.
import { describe, expect, spyOn } from "bun:test"
import { SessionParadaTable, SessionTable } from "@opencode-ai/core/session/sql"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { existsSync, readdirSync } from "fs"
import path from "path"
import { MessageID, PartID, type SessionID } from "../../src/session/schema"
import { Parada } from "../../src/session/parada"
import { PedidoGuardado } from "../../src/session/pedido-guardado"
import { ParadaDiario } from "../../src/session/parada-diario"
import { SessionRunState } from "../../src/session/run-state"
import { pollWithTimeout } from "../lib/effect"
import { it } from "./bucle-util"
import { modelo, montar, texto } from "./paradas-util"

type X = Effect.Success<ReturnType<typeof montar>>
const ceder = (veces: number) => Effect.forEach(Array.from({ length: veces }), () => Effect.yieldNow, { discard: true })
const existe = (x: X, nombre: string) => existsSync(path.join(x.dir, nombre))
const enDisco = (id: SessionID) =>
  existsSync(ParadaDiario.carpeta()) ? readdirSync(ParadaDiario.carpeta()).filter((n) => n.startsWith(id)) : []
const orden = process.platform === "win32" ? it.instance.skip : it.instance

/** A en marcha y detenida, con su cierre retenido hasta `soltar`. */
const cerrando = Effect.fnUntraced(function* (x: X, id: SessionID) {
  const a = yield* x.enMarcha(id, "A")
  const llegada = yield* Deferred.make<void>()
  const paso = yield* Deferred.make<void>()
  const original = x.sessions.updateMessage
  const espia = spyOn(x.sessions, "updateMessage").mockImplementation(((msg: Parameters<typeof original>[0]) =>
    msg.role === "assistant" && msg.parentID === a.turno && msg.time.completed
      ? Deferred.succeed(llegada, undefined).pipe(Effect.andThen(Deferred.await(paso)), Effect.andThen(original(msg)))
      : original(msg)) as typeof original)
  const parar = yield* x.prompt.cancel(id).pipe(Effect.forkChild)
  yield* Deferred.await(llegada)
  return {
    ...a,
    parar,
    soltar: Deferred.succeed(paso, undefined).pipe(Effect.andThen(Effect.sync(() => espia.mockRestore()))),
  }
})

const manda = (x: X, id: SessionID, command: string) =>
  x.prompt
    .shell({ sessionID: id, agent: "build", model: modelo, command })
    .pipe(Effect.forkChild({ startImmediately: true }))

/** Todo lo que hay en la conversación, para comprobar que lo descartado no dejó rastro. */
const rastro = (x: X, id: SessionID) =>
  x.sessions.messages({ sessionID: id }).pipe(Effect.map((ms) => JSON.stringify(ms)))

describe("detener lo que espera a que cierre lo anterior", () => {
  orden(
    "una orden manual no empieza: ni mensajes ni proceso, y el pedido siguiente corre una vez",
    () =>
      Effect.gen(function* () {
        const x = yield* montar()
        const estado = yield* SessionRunState.Service
        for (let i = 0; i < 20; i++) {
          const { id } = yield* x.nueva()
          const a = yield* cerrando(x, id)
          const b = yield* manda(x, id, `echo ORDEN_B; touch marca-${i}`)
          yield* pollWithTimeout(
            estado.current(id).pipe(Effect.map((c) => (c?.shell ? true : undefined))),
            "B no llegó a esperar",
            "10 seconds",
          )
          // Cada vuelta deja a B avanzar un poco más antes de detenerla.
          yield* ceder(i * 3)
          const parar = yield* x.prompt.cancel(id).pipe(Effect.forkChild({ startImmediately: true }))
          yield* ceder(i % 7)
          const n = yield* x.llm.calls
          yield* x.llm.text("respuesta C")
          const c = yield* x.pide(id, "C").pipe(Effect.forkChild)
          yield* ceder(20 - i)
          yield* a.soltar
          yield* Effect.forEach([a.parar, parar, a.fibra, b], (f) => Fiber.await(f as Fiber.Fiber<unknown, unknown>))
          expect((yield* Fiber.join(c)).parts.some((p) => p.type === "text" && p.text === "respuesta C")).toBe(true)
          expect(existe(x, `marca-${i}`)).toBe(false)
          expect(yield* rastro(x, id)).not.toContain("ORDEN_B")
          expect(yield* x.usuarios(id)).toHaveLength(2)
          expect(yield* x.llm.calls).toBe(n + 1)
        }
      }),
    60_000,
  )

  orden(
    "sin el segundo Detener la orden corre, después de lo anterior",
    () =>
      Effect.gen(function* () {
        const x = yield* montar()
        const { id } = yield* x.nueva()
        const a = yield* cerrando(x, id)
        const b = yield* manda(x, id, "touch marca")
        yield* ceder(50)
        expect(existe(x, "marca")).toBe(false)
        yield* a.soltar
        yield* Fiber.join(b)
        expect(existe(x, "marca")).toBe(true)
      }),
    30_000,
  )

  orden(
    "detenida justo al soltarse lo anterior: o no empieza, o queda cortada y anotada",
    () =>
      Effect.gen(function* () {
        const x = yield* montar()
        for (let i = 0; i < 20; i++) {
          const { id } = yield* x.nueva()
          const a = yield* cerrando(x, id)
          const b = yield* manda(x, id, `sleep 30; touch marca-${i}`)
          yield* ceder(10)
          yield* a.soltar
          yield* ceder(i * 2)
          yield* x.prompt.cancel(id)
          yield* Effect.forEach([a.parar, a.fibra, b], (f) => Fiber.await(f as Fiber.Fiber<unknown, unknown>))
          expect(existe(x, `marca-${i}`)).toBe(false)
          const usuarios = yield* x.usuarios(id)
          if (usuarios.length === 2) {
            expect(yield* rastro(x, id)).toContain("User aborted the command")
            expect((yield* x.parada(id))!.corte).toBeGreaterThanOrEqual(usuarios[1]!.info.time.created)
          }
          yield* x.hecho(id, "C")
        }
      }),
    60_000,
  )

  orden(
    "varias órdenes, una detrás de otra, y un pedido: solo corre lo último",
    () =>
      Effect.gen(function* () {
        const x = yield* montar()
        const { id } = yield* x.nueva()
        const estado = yield* SessionRunState.Service
        const a = yield* cerrando(x, id)
        const fibras: Fiber.Fiber<unknown, unknown>[] = [a.fibra, a.parar]
        const parar = Effect.gen(function* () {
          fibras.push(yield* x.prompt.cancel(id).pipe(Effect.forkChild({ startImmediately: true })))
          yield* pollWithTimeout(
            estado.current(id).pipe(Effect.map((c) => (c ? undefined : true))),
            "no se detuvo",
            "10 seconds",
          )
        })
        for (const n of [1, 2, 3]) {
          fibras.push(yield* manda(x, id, `touch orden-${n}`))
          yield* ceder(5)
          // Mientras una espera, la sesión está ocupada: no se encola otra a escondidas.
          expect(Exit.isFailure(yield* Fiber.await(yield* manda(x, id, `touch doble-${n}`)))).toBe(true)
          yield* parar
        }
        const n = yield* x.llm.calls
        fibras.push(yield* x.pide(id, "B como turno").pipe(Effect.forkChild))
        yield* pollWithTimeout(estado.current(id), "B no llegó a esperar", "10 seconds")
        yield* parar
        yield* x.llm.text("listo")
        const ultima = yield* x.pide(id, "C").pipe(Effect.forkChild)
        yield* pollWithTimeout(estado.current(id), "C no llegó a esperar", "10 seconds")
        yield* a.soltar
        yield* Effect.forEach(fibras, Fiber.await)
        yield* Fiber.join(ultima)
        for (const k of [1, 2, 3]) expect([existe(x, `orden-${k}`), existe(x, `doble-${k}`)]).toEqual([false, false])
        expect(yield* x.llm.calls).toBe(n + 1)
      }),
    30_000,
  )
})

describe("detener con la base ocupada", () => {
  it.instance(
    "interrumpe sin esperarla, con constancia en disco, y la anota al soltarse sin alcanzar al pedido nuevo",
    () =>
      Effect.gen(function* () {
        const x = yield* montar()
        const { id } = yield* x.nueva()
        const estado = yield* SessionRunState.Service
        const a = yield* x.enMarcha(id, "A")
        const dentro = yield* Deferred.make<void>()
        const seguir = yield* Deferred.make<void>()
        yield* x.db
          .transaction(() => Deferred.succeed(dentro, undefined).pipe(Effect.andThen(Deferred.await(seguir))), {
            behavior: "immediate",
          })
          .pipe(Effect.forkChild)
        yield* Deferred.await(dentro)
        const parar = yield* x.prompt.cancel(id).pipe(Effect.forkChild({ startImmediately: true }))
        yield* ceder(20)
        expect(yield* estado.current(id)).toBeUndefined()
        expect(enDisco(id)).toHaveLength(1)
        // Un aviso y un pedido nuevo que entran antes de que conste la parada.
        const aviso = yield* x.avisa(id, a.turno, ["exit:1"]).pipe(Effect.forkChild)
        yield* x.llm.text("listo")
        const c = yield* x.pide(id, "C").pipe(Effect.forkChild)
        yield* ceder(20)
        yield* Deferred.succeed(seguir, undefined)
        yield* Fiber.join(parar)
        yield* Fiber.await(a.fibra)
        yield* Fiber.join(c)
        expect((yield* Fiber.join(aviso)).estado).not.toBe("turno")
        expect(enDisco(id)).toEqual([])
        const nuevo = (yield* x.usuarios(id)).find((m) => m.parts.some((p) => p.type === "text" && p.text === "C"))
        expect((yield* x.parada(id))!.corte).toBeLessThan(nuevo!.info.time.created)
        yield* x.libre(id)
        expect((yield* x.avisa(id, a.turno, ["exit:1"])).estado).toMatch(/nota|repetido/)
        expect(yield* x.llm.calls).toBe(2)
      }),
  )

  it.instance("lo que dejó en disco un motor cerrado se anota al abrir, sin alcanzar a lo posterior", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const A = yield* x.hecho(id, "A")
      ParadaDiario.escribir({ sessionID: id, hora: Date.now() })
      const abierto = Parada.registro()
      const marcas = abierto.recuperar().filter((m) => m.sessionID === id)
      expect(marcas).toHaveLength(1)
      expect(abierto.porAnotar(id)).toBe(marcas[0]!.hora)
      // Un pedido nuevo se guarda antes de que se anote: queda detrás de la hora de la parada.
      const nuevo = MessageID.ascending()
      const created = yield* Parada.siguiente(x.db, id, abierto.porAnotar(id))
      yield* x.sessions.updateMessage({
        id: nuevo,
        sessionID: id,
        role: "user",
        time: { created },
        agent: "build",
        model: modelo,
      })
      yield* Parada.anotar(x.db, marcas[0]!)
      abierto.anotada(marcas[0]!)
      expect(enDisco(id)).toEqual([])
      expect(yield* Parada.situacion(x.db, id, { sessionID: id, turno: A })).toBe("detenido")
      expect(yield* Parada.situacion(x.db, id, { sessionID: id, turno: nuevo })).toBe("vivo")
    }),
  )
})

/** Hace fallar la escritura de la parada las primeras `veces`. */
const falla = Effect.fnUntraced(function* (x: X, veces: number, codigo: "SQLITE_BUSY" | "SQLITE_IOERR") {
  const original = x.db.insert.bind(x.db)
  const cuenta = { fallos: 0 }
  const espia = spyOn(x.db, "insert").mockImplementation(((tabla: unknown) => {
    if (tabla !== SessionParadaTable || cuenta.fallos >= veces) return original(tabla as typeof SessionParadaTable)
    cuenta.fallos++
    const run = () => Effect.fail(new Error(codigo))
    return { values: () => ({ onConflictDoUpdate: () => ({ run }) }) }
  }) as unknown as typeof x.db.insert)
  yield* Effect.addFinalizer(() => Effect.sync(() => espia.mockRestore()))
  return { cuenta, arreglar: Effect.sync(() => espia.mockRestore()) }
})

/** Retiene al pedido justo antes de su transacción. */
const antesDeGuardar = Effect.fnUntraced(function* (x: X) {
  const llegada = yield* Deferred.make<void>()
  const paso = yield* Deferred.make<void>()
  const original = x.revert.consumirNota
  const espia = spyOn(x.revert, "consumirNota").mockImplementationOnce((id) =>
    Deferred.succeed(llegada, undefined).pipe(Effect.andThen(Deferred.await(paso)), Effect.andThen(original(id))),
  )
  yield* Effect.addFinalizer(() => Effect.sync(() => espia.mockRestore()))
  return { llegada: Deferred.await(llegada), soltar: Deferred.succeed(paso, undefined) }
})

describe("qué alcanza la parada", () => {
  orden("una orden detenida mientras se prepara, cuando la parada ya constaba sin ella", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      yield* x.hecho(id, "A")
      const llegada = yield* Deferred.make<void>()
      const paso = yield* Deferred.make<void>()
      const leer = x.sessions.get
      const espia = spyOn(x.sessions, "get").mockImplementationOnce((sesion) =>
        Deferred.succeed(llegada, undefined).pipe(Effect.andThen(Deferred.await(paso)), Effect.andThen(leer(sesion))),
      )
      yield* Effect.addFinalizer(() => Effect.sync(() => espia.mockRestore()))
      const b = yield* manda(x, id, "touch marca")
      yield* Deferred.await(llegada)
      const parar = yield* x.prompt.cancel(id).pipe(Effect.forkChild({ startImmediately: true }))
      yield* pollWithTimeout(x.parada(id), "la parada no llegó a guardarse", "10 seconds")
      yield* Deferred.succeed(paso, undefined)
      yield* Fiber.join(parar)
      yield* Fiber.await(b)
      expect(existe(x, "marca")).toBe(false)
      expect(yield* x.avisa(id, yield* x.ultimo(id), ["exit:1"])).toMatchObject({ estado: "nota", motivo: "detenido" })
    }),
  )

  it.instance("lo que lanzó un ayudante durante el turno que se detiene", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const hija = yield* x.nueva(id)
      const nieta = yield* x.nueva(hija.id)
      const a = yield* x.enMarcha(id, "A")
      const T = yield* x.hecho(nieta.id, "tarea")
      yield* x.prompt.cancel(id)
      yield* Fiber.await(a.fibra)
      expect(yield* x.avisa(id, T, ["exit:1"], nieta.id)).toMatchObject({ estado: "nota", motivo: "detenido" })
    }),
  )
})

describe("detener cuando no se puede guardar", () => {
  const casos = (["sesión", "turno"] as const).flatMap((modo) =>
    (
      [
        [1, "SQLITE_BUSY"],
        [3, "SQLITE_IOERR"],
      ] as const
    ).map(([veces, codigo]) => ({ modo, veces, codigo })),
  )
  for (const { modo, veces, codigo } of casos)
    it.instance(`(${modo}) con ${veces} fallo(s) ${codigo}: insiste, y no toca el pedido nuevo ni a otra sesión`, () =>
      Effect.gen(function* () {
        const x = yield* montar()
        const { id } = yield* x.nueva()
        const otra = yield* x.nueva()
        const a = yield* x.enMarcha(id, "A")
        const o = yield* x.enMarcha(otra.id, "otra")
        const f = yield* falla(x, veces, codigo)
        const parar = yield* (
          modo === "sesión" ? x.prompt.cancel(id) : x.prompt.cancelarTurno(id, a.turno, "persona").pipe(Effect.asVoid)
        ).pipe(Effect.forkChild)
        yield* Fiber.await(a.fibra)
        const c = yield* x.enMarcha(id, "C")
        yield* Fiber.join(parar)
        yield* pollWithTimeout(x.parada(id), "la parada no llegó a guardarse", "10 seconds")
        expect(f.cuenta.fallos).toBe(veces)
        expect((yield* x.parada(id))!.corte).toBe((yield* x.usuarios(id))[0]!.info.time.created)
        // El pedido nuevo y la otra sesión siguen en marcha.
        const estado = yield* SessionRunState.Service
        expect(yield* estado.pending(id)).toEqual([c.turno])
        expect(yield* estado.current(id)).toBeDefined()
        expect(yield* estado.pending(otra.id)).toEqual([o.turno])
        expect(yield* x.parada(otra.id)).toBeUndefined()
        yield* x.prompt.cancel(id)
        yield* x.prompt.cancel(otra.id)
        yield* Effect.forEach([c.fibra, o.fibra], Fiber.await)
        expect(yield* x.avisa(id, a.turno, ["exit:1"])).toMatchObject({ estado: "nota", motivo: "detenido" })
      }),
    )

  it.instance(
    "si no se logra: se dice, los avisos esperan, otra sesión sigue y al recuperarse queda anotada",
    () =>
      Effect.gen(function* () {
        const x = yield* montar()
        const { id } = yield* x.nueva()
        const otra = yield* x.nueva()
        const O = yield* x.hecho(otra.id, "otra")
        const a = yield* x.enMarcha(id, "A")
        const f = yield* falla(x, Infinity, "SQLITE_IOERR")
        yield* x.prompt.cancel(id)
        yield* Fiber.await(a.fibra)
        expect(x.errores.filter((e) => e.includes("no se pudo guardar que la detuviste"))).toHaveLength(1)
        expect(enDisco(id)).toHaveLength(1)
        expect(yield* x.avisa(id, a.turno, ["exit:1"])).toEqual({ estado: "espera", motivo: "ocupada" })
        yield* x.llm.text("visto")
        expect(yield* x.avisa(otra.id, O, ["exit:9"])).toMatchObject({ estado: "turno" })
        yield* x.llm.wait(3)
        yield* x.libre(otra.id)
        // La sesión no queda bloqueada para la persona.
        const C = yield* x.hecho(id, "C")
        yield* f.arreglar
        yield* pollWithTimeout(x.parada(id), "la parada no llegó a guardarse", "15 seconds")
        const nuevo = (yield* x.usuarios(id)).find((m) => m.info.id === C)!
        expect((yield* x.parada(id))!.corte).toBeLessThan(nuevo.info.time.created)
        yield* pollWithTimeout(
          Effect.sync(() => (enDisco(id).length === 0 ? true : undefined)),
          "sobra la copia en disco",
          "5 seconds",
        )
        expect(yield* x.avisa(id, a.turno, ["exit:1"])).toMatchObject({ estado: "nota", motivo: "detenido" })
        expect(yield* x.llm.calls).toBe(4)
      }),
    30_000,
  )

  it.instance("un pedido detenido mientras se guarda: si su parada falla no se guarda ninguno de los dos", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const puerta = yield* antesDeGuardar(x)
      const envio = yield* x.pide(id, "A").pipe(Effect.forkChild)
      yield* puerta.llegada
      yield* x.prompt.cancel(id)
      const f = yield* falla(x, 1, "SQLITE_BUSY")
      yield* puerta.soltar
      expect(Exit.isFailure(yield* Fiber.await(envio))).toBe(true)
      expect(f.cuenta.fallos).toBe(1)
      expect(yield* x.usuarios(id)).toEqual([])
      yield* x.hecho(id, "B")
      expect(yield* x.llm.calls).toBe(1)
    }),
  )
})

describe("un aviso cuando la base falla", () => {
  it.instance("al leer la situación o al escribir: no deja nada a medias y reintentarlo funciona", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const A = yield* x.hecho(id, "A")
      const antes = yield* rastro(x, id)
      const lectura = x.db.select.bind(x.db) as (campos?: unknown) => unknown
      const leer = spyOn(x.db, "select").mockImplementation(((campos?: { parent?: unknown }) =>
        campos?.parent === SessionTable.parent_id
          ? { from: () => ({ where: () => ({ get: () => Effect.fail(new Error("SQLITE_IOERR")) }) }) }
          : lectura(campos)) as unknown as typeof x.db.select)
      for (const _ of [1, 2, 3]) expect(Exit.isFailure(yield* x.avisa(id, A, ["exit:1"]).pipe(Effect.exit))).toBe(true)
      leer.mockRestore()
      const escribir = spyOn(x.sessions, "updatePart").mockImplementationOnce((() =>
        Effect.die(new Error("SQLITE_BUSY"))) as never)
      expect(Exit.isFailure(yield* x.avisa(id, A, ["exit:1"]).pipe(Effect.exit))).toBe(true)
      expect(escribir).toHaveBeenCalledTimes(1)
      escribir.mockRestore()
      expect(yield* rastro(x, id)).toBe(antes)
      expect(yield* (yield* SessionRunState.Service).pending(id)).toEqual([])
      yield* x.llm.text("visto")
      expect(yield* x.avisa(id, A, ["exit:1"])).toMatchObject({ estado: "turno" })
      yield* x.llm.wait(2)
      yield* x.libre(id)
      expect(yield* x.escritos(id)).toEqual(["AVISO exit:1"])
    }),
  )
})

describe("la unión con los pedidos guardados", () => {
  it.instance(
    "un aviso no escribe mientras un pedido de la misma sesión consolida lo deshecho, y una nota no queda por contestar",
    () =>
      Effect.gen(function* () {
        const x = yield* montar()
        const { id } = yield* x.nueva()
        const A = yield* x.detenido(id, "A")
        const llegada = yield* Deferred.make<void>()
        const paso = yield* Deferred.make<void>()
        const original = x.revert.cleanup
        const espia = spyOn(x.revert, "cleanup").mockImplementationOnce((session) =>
          Deferred.succeed(llegada, undefined).pipe(
            Effect.andThen(Deferred.await(paso)),
            Effect.andThen(original(session)),
          ),
        )
        yield* Effect.addFinalizer(() => Effect.sync(() => espia.mockRestore()))
        yield* x.llm.text("listo")
        const b = yield* x.pide(id, "B").pipe(Effect.forkChild)
        yield* Deferred.await(llegada)
        const aviso = yield* x.avisa(id, A, ["exit:1"]).pipe(Effect.forkChild({ startImmediately: true }))
        yield* ceder(200)
        expect(yield* x.escritos(id)).toEqual([])
        yield* Deferred.succeed(paso, undefined)
        yield* Fiber.join(b)
        yield* Fiber.join(aviso)
        yield* x.libre(id)
        expect((yield* x.avisa(id, A, ["exit:1"])).estado).toMatch(/nota|repetido/)
        const todos = yield* x.sessions.messages({ sessionID: id })
        expect(todos.find((m) => JSON.stringify(m.parts).includes("NOTA"))!.info).toMatchObject({ noReply: true })
        expect(PedidoGuardado.pendientes(todos).map((m) => m.info.id)).toEqual([])
        expect(yield* x.llm.calls).toBe(2)
      }),
  )

  it.instance("reenviar tras un reinicio lo que se detuvo sin empezar no arranca nada", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      // Lo que deja en la base un motor que se cerró: el pedido guardado y su parada, sin nada en memoria.
      const messageID = MessageID.ascending()
      const created = Date.now()
      yield* x.sessions.updateMessage({
        id: messageID,
        sessionID: id,
        role: "user",
        time: { created },
        agent: "build",
        model: modelo,
      })
      yield* x.sessions.updatePart({ id: PartID.ascending(), messageID, sessionID: id, type: "text", text: "A" })
      yield* x.db
        .insert(SessionParadaTable)
        .values({ session_id: id, corte: created, hora: created })
        .run()
        .pipe(Effect.orDie)
      const reenvio = { sessionID: id, messageID, agent: "build", model: modelo, parts: texto("A") }
      yield* x.prompt.prompt(reenvio)
      yield* x.prompt.prompt(reenvio)
      expect(yield* x.llm.calls).toBe(0)
      expect(yield* x.usuarios(id)).toHaveLength(1)
      yield* x.hecho(id, "B")
      expect(yield* x.llm.calls).toBe(1)
    }),
  )

  it.instance("cancelar un turno que comparte respuesta con otro pedido no corta al otro", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const a = yield* x.enMarcha(id, "A")
      const b = yield* x.pide(id, "B").pipe(Effect.forkChild)
      const estado = yield* SessionRunState.Service
      yield* pollWithTimeout(
        estado.pending(id).pipe(Effect.map((ids) => (ids.length === 2 ? true : undefined))),
        "B no llegó",
        "10 seconds",
      )
      expect(yield* x.prompt.cancelarTurno(id, yield* x.ultimo(id), "persona")).toBe(false)
      // Tampoco cuando el turno en marcha ya leyó los dos.
      yield* estado.seen(id, [yield* x.ultimo(id)])
      expect(yield* x.prompt.cancelarTurno(id, yield* x.ultimo(id), "persona")).toBe(false)
      expect(yield* estado.pending(id)).toHaveLength(2)
      expect(yield* x.parada(id)).toBeUndefined()
      yield* x.prompt.cancel(id)
      yield* Effect.forEach([a.fibra, b], Fiber.await)
      expect(yield* x.llm.calls).toBe(1)
    }),
  )

  it.instance("cancelar un turno no lo vuelve a pedir", () =>
    Effect.gen(function* () {
      const x = yield* montar()
      const { id } = yield* x.nueva()
      const a = yield* x.enMarcha(id, "A")
      expect(yield* x.prompt.cancelarTurno(id, a.turno, "automatico")).toBe(true)
      yield* Fiber.await(a.fibra)
      yield* ceder(200)
      const estado = yield* SessionRunState.Service
      expect(yield* estado.pending(id)).toEqual([])
      expect(yield* estado.current(id)).toBeUndefined()
      expect(yield* x.llm.calls).toBe(1)
    }),
  )
})
