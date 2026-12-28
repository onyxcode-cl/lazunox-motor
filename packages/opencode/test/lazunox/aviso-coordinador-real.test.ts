// Lazunox: qué le pasa al coordinador cuando termina un ayudante de fondo, con el bucle de sesión real (SessionPrompt, herramienta task,
// BackgroundJob, SQLite) contra el servidor de modelo local. No hay dobles de `promptOps`. Cada caso afirma lo deseado: un aviso, un turno.
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { describe, expect } from "bun:test"
import { Effect, Fiber, Layer, Scope } from "effect"
import fs from "fs"
import path from "path"
import { BackgroundJob } from "@/background/job"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { InstanceStore } from "@/project/instance-store"
import { Session } from "@/session/session"
import { Parada } from "@/session/parada"
import { LazunoxWake } from "@/tool/lazunox-wake"
import { TrabajosDisco } from "@/tool/shell/trabajos-disco"
import { reanudarAyudante } from "@/tool/task-gestion"
import { Plugin } from "../../src/plugin"
import type { SessionID } from "../../src/session/schema"
import { MessageID } from "../../src/session/schema"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionRunState } from "../../src/session/run-state"
import { SessionStatus } from "../../src/session/status"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { reply, TestLLMServer } from "../lib/llm-server"
import { raizSinServidor, reemplazos, useServerConfig } from "./bucle-util"

const servidor = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })
const raiz = LayerNode.group([raizSinServidor, servidor])
const conFondo = [
  ...reemplazos.filter(([nodo]) => nodo !== RuntimeFlags.node),
  [RuntimeFlags.node, RuntimeFlags.layer({ experimentalEventSystem: true, experimentalBackgroundSubagents: true })],
] as unknown as typeof reemplazos

/** Todo real salvo MCP, LSP y resumen de cambios (los sustituye `bucle-util`). */
const it = testEffect(LayerNode.compile(raiz, conFondo))

/** Igual, con un complemento falso que solo sabe esperar en dos puntos: fija el instante en que llega el aviso. */
const gancho = {
  cierre: Effect.void as Effect.Effect<void>,
  trasEspera: Effect.void as Effect.Effect<void>,
  mensaje: (_: string) => Effect.void as Effect.Effect<void>,
}
const conGancho = Layer.mock(Plugin.Service)({
  trigger: <Name extends string, Input, Output>(name: Name, _: Input, output: Output) =>
    Effect.suspend(() => {
      if (name === "experimental.session.stop") return gancho.cierre
      if (name === "tool.execute.after" && typeof _ === "object" && _ && "tool" in _ && _.tool === "task_wait")
        return gancho.trasEspera
      if (name === "chat.message") return gancho.mensaje(JSON.stringify(output))
      return Effect.void
    }).pipe(Effect.as(output)),
  list: () => Effect.succeed([]),
  init: () => Effect.void,
})
const itPuerta = testEffect(LayerNode.compile(raiz, [...conFondo, [Plugin.node, conGancho]]))

const compuerta = () => {
  const llegada = Promise.withResolvers<void>()
  const paso = Promise.withResolvers<void>()
  return {
    llegada: Effect.promise(() => llegada.promise),
    promesa: paso.promise,
    abrir: Effect.sync(() => paso.resolve()),
    parada: Effect.suspend(() => {
      llegada.resolve()
      return Effect.promise(() => paso.promise)
    }),
  }
}

const ceder = (veces: number) => Effect.forEach(Array.from({ length: veces }), () => Effect.yieldNow, { discard: true })

const PADRE = "PEDIDO-PADRE"
type Peticion = { body: Record<string, unknown> }
const esTitulo = (h: Peticion) => JSON.stringify(h.body).includes("conversation title")
/** Un ayudante no tiene la herramienta task. No basta con buscar el texto del pedido: al detenerlo, el motor lo cambia por un aviso. */
const delPadre = (h: Peticion) => !esTitulo(h) && JSON.stringify(h.body.tools ?? "").includes('"name":"task"')
const deHijo = (h: Peticion) => !esTitulo(h) && !delPadre(h)
const delHijo = (n: string) => (h: Peticion) => deHijo(h) && JSON.stringify(h.body.messages).includes(`TRABAJO-${n}`)
const encargo = (n: string) => ({
  description: `Ayudante ${n}`,
  prompt: `TRABAJO-${n}`,
  subagent_type: "general",
  background: true,
})
const veces = (texto: string, busca: string) => texto.split(busca).length - 1

const preparar = Effect.gen(function* () {
  const { llm, dir } = yield* useServerConfig()
  const prompt = yield* SessionPrompt.Service
  const sessions = yield* Session.Service
  const estados = yield* SessionStatus.Service
  const jobs = yield* BackgroundJob.Service
  const { id } = yield* sessions.create({
    title: "Coordinador",
    permission: [{ permission: "*", pattern: "*", action: "allow" }],
  })
  const mensajes = sessions.messages({ sessionID: id })
  const avisos = mensajes.pipe(
    Effect.map((ms) =>
      ms.filter(
        (m) =>
          m.info.role === "user" && m.parts.some((p) => p.type === "text" && p.synthetic && p.text.startsWith("<task id=")),
      ),
    ),
  )
  const peticiones = llm.hits.pipe(Effect.map((hs) => hs.filter(delPadre).map((h) => JSON.stringify(h.body))))
  const pedir = (texto: string) =>
    prompt.prompt({ sessionID: id, agent: "build", parts: [{ type: "text", text: texto }] })
  const hijos = sessions.children(id).pipe(Effect.map((hs) => hs.map((h) => h.id)))
  const libre = (sesion: SessionID) =>
    pollWithTimeout(
      estados.get(sesion).pipe(Effect.map((s) => (s.type === "idle" ? true : undefined))),
      "la sesión no quedó libre",
      "15 seconds",
    )
  /** La sesión está libre y sigue libre: nada pendiente vuelve a abrir un turno. */
  const asentar = Effect.gen(function* () {
    yield* libre(id)
    yield* ceder(500)
    // No espera a que algo ocurra: comprueba que ya NO ocurre nada (ni avisos ni turnos de más).
    yield* Effect.sleep("400 millis")
    yield* libre(id)
  })
  const terminado = (hijo: string) =>
    pollWithTimeout(
      jobs.get(hijo).pipe(Effect.map((j) => (j && j.status !== "running" ? j : undefined))),
      "el ayudante no terminó",
      "15 seconds",
    )
  const guardados = (n: number) =>
    pollWithTimeout(avisos.pipe(Effect.map((a) => (a.length >= n ? a : undefined))), `no se guardaron ${n} avisos`, "15 seconds")
  const cifras = Effect.fnUntraced(function* (caso: string) {
    const ms = yield* mensajes
    const as = yield* avisos
    const ps = yield* peticiones
    const datos = {
      avisos: as.length,
      peticionesPadre: ps.length,
      respuestasAlAviso: ms.filter((m) => m.info.role === "assistant" && as.some((a) => a.info.id === respondeA(m))).length,
      mensajesPadre: ms.map((m) => m.info.role[0]).join(""),
      estado: (yield* estados.get(id)).type,
    }
    console.log(`[cifras] ${caso}: ${JSON.stringify(datos)}`)
    return { datos, ultima: ps.at(-1) ?? "", ms, as }
  })
  return { llm, dir, prompt, sessions, estados, jobs, id, mensajes, avisos, peticiones, pedir, hijos, libre, asentar, terminado, guardados, cifras }
})
const respondeA = (m: SessionV1.WithParts) => (m.info.role === "assistant" ? m.info.parentID : undefined)

/** El padre lanza ayudantes que esperan en su puerta y cierra su turno. */
const lanzados = Effect.fnUntraced(function* (nombres: string[]) {
  const s = yield* preparar
  const puertas = nombres.map(() => compuerta())
  yield* s.llm.pushMatch(
    delPadre,
    nombres.reduce((r, n, i) => r.toolAt(i, "task", encargo(n)), reply()),
    reply().text("lanzado").stop(),
  )
  for (const [i, n] of nombres.entries())
    yield* s.llm.pushMatch(delHijo(n), reply().wait(puertas[i]!.promesa).text(`INFORME-${n}`).stop())
  yield* s.pedir(PADRE)
  const hijos = yield* s.hijos
  expect(hijos).toHaveLength(nombres.length)
  return { ...s, puertas, hijos, puerta: puertas[0]!, hijo: hijos[0]! }
})

describe("1. aviso único", () => {
  it.instance(
    "un aviso y un turno del padre",
    () =>
      Effect.gen(function* () {
        const s = yield* lanzados(["A"])
        yield* s.puerta.abrir
        yield* s.guardados(1)
        yield* s.asentar
        const c = yield* s.cifras("1 aviso unico")
        expect(c.datos).toMatchObject({ avisos: 1, peticionesPadre: 3, respuestasAlAviso: 1, estado: "idle" })
        expect(veces(c.ultima, "INFORME-A")).toBe(1)
      }),
    { git: true },
  )
})

describe("2. padre ocupado", () => {
  it.instance(
    "con otra herramienta en marcha, el aviso se lee en el mismo turno",
    () =>
      Effect.gen(function* () {
        const s = yield* preparar
        const archivo = path.join(s.dir, "seguir")
        yield* s.llm.pushMatch(
          delPadre,
          reply().tool("task", encargo("A")),
          reply().tool("bash", {
            command: `while [ ! -f ${archivo} ]; do sleep 0.02; done; echo hecho`,
            description: "Espera",
          }),
          reply().text("fin").stop(),
        )
        yield* s.llm.pushMatch(delHijo("A"), reply().text("INFORME-A").stop())
        const turno = yield* s.pedir(PADRE).pipe(Effect.forkChild)
        yield* s.guardados(1)
        yield* Effect.promise(() => Bun.write(archivo, "ya"))
        yield* Fiber.join(turno)
        yield* s.asentar
        const c = yield* s.cifras("2a padre con herramienta")
        expect(c.datos).toMatchObject({ avisos: 1, peticionesPadre: 3, respuestasAlAviso: 1, estado: "idle" })
        expect(veces(c.ultima, "INFORME-A")).toBe(1)
      }),
    { git: true },
  )

  it.instance(
    "con la respuesta final llegando, el aviso abre un paso más",
    () =>
      Effect.gen(function* () {
        const s = yield* preparar
        const respuesta = compuerta()
        yield* s.llm.pushMatch(
          delPadre,
          reply().tool("task", encargo("A")),
          reply().wait(respuesta.promesa).text("lanzado").stop(),
        )
        yield* s.llm.pushMatch(delHijo("A"), reply().text("INFORME-A").stop())
        const turno = yield* s.pedir(PADRE).pipe(Effect.forkChild)
        // El aviso solo cae «a mitad de respuesta» si el padre ya la pidió.
        yield* pollWithTimeout(
          s.peticiones.pipe(Effect.map((p) => (p.length === 2 ? true : undefined))),
          "el padre no pidió su respuesta final",
        )
        yield* s.guardados(1)
        yield* respuesta.abrir
        yield* Fiber.join(turno)
        yield* s.asentar
        const c = yield* s.cifras("2b respuesta en curso")
        expect(c.datos).toMatchObject({ avisos: 1, respuestasAlAviso: 1, estado: "idle" })
        expect(veces(c.ultima, "INFORME-A")).toBe(1)
      }),
    { git: true },
  )

  itPuerta.instance(
    "con el turno cerrándose, el aviso también despierta al padre",
    () =>
      Effect.gen(function* () {
        const s = yield* preparar
        const cierre = compuerta()
        const hijo = compuerta()
        yield* Effect.addFinalizer(() => Effect.sync(() => void (gancho.cierre = Effect.void)))
        yield* s.llm.pushMatch(delPadre, reply().tool("task", encargo("A")), reply().text("lanzado").stop())
        yield* s.llm.pushMatch(delHijo("A"), reply().wait(hijo.promesa).text("INFORME-A").stop())
        gancho.cierre = cierre.parada
        const turno = yield* s.pedir(PADRE).pipe(Effect.forkChild)
        yield* cierre.llegada
        gancho.cierre = Effect.void
        yield* hijo.abrir
        yield* s.guardados(1)
        yield* ceder(50)
        yield* cierre.abrir
        yield* Fiber.join(turno)
        yield* s.asentar
        const c = yield* s.cifras("2c cierre del turno")
        expect(c.datos).toMatchObject({ avisos: 1, respuestasAlAviso: 1, peticionesPadre: 3, estado: "idle" })
      }),
    { git: true },
  )

  itPuerta.instance(
    "con el turno cerrándose y Detener después del aviso, no se abre otro turno",
    () =>
      Effect.gen(function* () {
        const s = yield* preparar
        const cierre = compuerta()
        const hijo = compuerta()
        yield* Effect.addFinalizer(() => Effect.sync(() => void (gancho.cierre = Effect.void)))
        yield* s.llm.pushMatch(delPadre, reply().tool("task", encargo("A")), reply().text("lanzado").stop())
        yield* s.llm.pushMatch(delHijo("A"), reply().wait(hijo.promesa).text("INFORME-A").stop())
        gancho.cierre = cierre.parada
        const turno = yield* s.pedir(PADRE).pipe(Effect.forkChild)
        yield* cierre.llegada
        gancho.cierre = Effect.void
        yield* hijo.abrir
        yield* s.guardados(1)
        yield* ceder(50)
        yield* s.prompt.cancel(s.id)
        yield* cierre.abrir
        yield* Fiber.await(turno)
        yield* s.asentar
        const c = yield* s.cifras("2c-bis cierre del turno y Detener")
        expect(c.datos).toMatchObject({ avisos: 1, respuestasAlAviso: 0, peticionesPadre: 2, estado: "idle" })
      }),
    { git: true },
  )

  // Sin ningún doble que retenga el cierre: el ayudante y la respuesta final del padre se sueltan con unos milisegundos de diferencia.
  it.instance(
    "sin retener el cierre, ningún aviso queda sin contestar al coincidir con él",
    () =>
      Effect.gen(function* () {
        const s = yield* preparar
        const resultados: string[] = []
        for (const adelanto of Array.from({ length: 48 }, (_, i) => (i % 24) * 4 - 40)) {
          const { id } = yield* s.sessions.create({
            title: "Coordinador",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          })
          const hijo = compuerta()
          const final = compuerta()
          const n = `N${resultados.length}Z`
          const suyo = (h: Peticion) => delPadre(h) && JSON.stringify(h.body).includes(`caso-${n}`)
          yield* s.llm.pushMatch(suyo, reply().tool("task", encargo(n)), reply().wait(final.promesa).text("lanzado").stop())
          yield* s.llm.pushMatch(delHijo(n), reply().wait(hijo.promesa).text(`INFORME-${n}`).stop())
          const turno = yield* s.prompt
            .prompt({ sessionID: id, agent: "build", parts: [{ type: "text", text: `${PADRE} caso-${n}` }] })
            .pipe(Effect.forkChild)
          yield* pollWithTimeout(
            s.llm.hits.pipe(
              Effect.map((hs) => (hs.filter(suyo).length === 2 && hs.some(delHijo(n)) ? true : undefined)),
            ),
            "no llegaron las dos peticiones",
            "15 seconds",
          )
          // La diferencia de tiempo ES lo que se ensaya: positivo, el ayudante termina antes.
          yield* adelanto >= 0 ? hijo.abrir : final.abrir
          yield* Effect.sleep(Math.abs(adelanto))
          yield* adelanto >= 0 ? final.abrir : hijo.abrir
          yield* Fiber.join(turno)
          const leer = s.sessions.messages({ sessionID: id })
          const aviso = yield* pollWithTimeout(
            leer.pipe(
              Effect.map((ms) =>
                ms.find((m) => m.parts.some((p) => p.type === "text" && p.synthetic && p.text.startsWith("<task id="))),
              ),
            ),
            "no se guardó el aviso",
            "15 seconds",
          )
          yield* s.libre(id)
          yield* Effect.sleep("300 millis")
          yield* s.libre(id)
          resultados.push(`${adelanto}ms:${(yield* leer).filter((m) => respondeA(m) === aviso.info.id).length}`)
        }
        const malos = resultados.filter((r) => !r.endsWith(":1"))
        console.log(`[cifras] 2d barrido natural: ${resultados.length} avisos, ${malos.length} no contestados una vez: ${JSON.stringify(malos)}`)
        expect(malos).toEqual([])
      }),
    { git: true },
    180_000,
  )

  it.instance(
    "si el padre ya recogió el informe con task_wait, no se le entrega otra vez",
    () =>
      Effect.gen(function* () {
        const s = yield* preparar
        const hijo = compuerta()
        yield* s.llm.pushMatch(delHijo("A"), reply().wait(hijo.promesa).text("INFORME-A").stop())
        yield* s.llm.pushMatch(delPadre, reply().tool("task", encargo("A")))
        // El id del ayudante solo se conoce después de lanzarlo: el guion se completa con la segunda petición retenida.
        const segunda = compuerta()
        yield* s.llm.pushMatch(delPadre, reply().wait(segunda.promesa).tool("bash", { command: "echo sigue", description: "Sigue" }))
        const turno = yield* s.pedir(PADRE).pipe(Effect.forkChild)
        const id = yield* pollWithTimeout(s.hijos.pipe(Effect.map((h) => h[0])), "no se creó el ayudante")
        yield* s.llm.pushMatch(delPadre, reply().tool("task_wait", { ids: [id], timeout: 20 }), reply().text("fin").stop())
        yield* segunda.abrir
        yield* pollWithTimeout(
          s.mensajes.pipe(
            Effect.map((ms) =>
              ms.some((m) => m.parts.some((p) => p.type === "tool" && p.tool === "task_wait" && p.state.status === "running"))
                ? true
                : undefined,
            ),
          ),
          "task_wait no empezó",
          "10 seconds",
        )
        yield* hijo.abrir
        yield* Fiber.join(turno)
        yield* s.asentar
        const c = yield* s.cifras("2e task_wait + aviso")
        console.log(`[cifras] 2e veces que el modelo del padre ve INFORME-A en su última petición: ${veces(c.ultima, "INFORME-A")}`)
        expect(veces(c.ultima, "INFORME-A")).toBe(1)
      }),
    { git: true },
  )
})

describe("3. dos ayudantes a la vez", () => {
  it.instance(
    "un aviso por ayudante y ninguno sin leer",
    () =>
      Effect.gen(function* () {
        const s = yield* lanzados(["A", "B"])
        yield* Effect.all(s.puertas.map((p) => p.abrir))
        yield* s.guardados(2)
        yield* s.asentar
        const c = yield* s.cifras("3 dos ayudantes")
        expect(c.datos.avisos).toBe(2)
        expect(c.datos.estado).toBe("idle")
        for (const hijo of s.hijos)
          expect(c.as.filter((a) => JSON.stringify(a.parts).includes(`task id=\\"${hijo}\\"`))).toHaveLength(1)
        // Uno o dos turnos según cuál llegue antes; lo que importa es que el último los haya leído a los dos.
        expect([3, 4]).toContain(c.datos.peticionesPadre)
        expect(veces(c.ultima, "INFORME-A")).toBe(1)
        expect(veces(c.ultima, "INFORME-B")).toBe(1)
        expect(respondeA(c.ms.at(-1)!)).toBe(c.as.at(-1)!.info.id)
      }),
    { git: true },
  )
})

describe("4. parada", () => {
  for (const cierre of ["aborto sin salida", "salida guardada", "salida guardada durante la parada"]) {
    itPuerta.instance(
      `REC-1 cierre con task_wait en el gancho posterior, ${cierre}`,
      () =>
        Effect.gen(function* () {
          const s = yield* preparar
          const hijo = compuerta()
          const segunda = compuerta()
          const ganchoEspera = compuerta()
          gancho.trasEspera = ganchoEspera.parada
          yield* Effect.addFinalizer(() => Effect.all([
            Effect.sync(() => void (gancho.trasEspera = Effect.void)),
            ganchoEspera.abrir, segunda.abrir, hijo.abrir,
          ], { discard: true }))
          yield* s.llm.pushMatch(delHijo("A"), reply().wait(hijo.promesa).text("INFORME-A").stop())
          yield* s.llm.pushMatch(
            delPadre,
            reply().tool("task", encargo("A")),
            reply().wait(segunda.promesa).tool("bash", { command: "echo sigue", description: "Sigue" }),
          )
          const turno = yield* s.pedir(PADRE).pipe(Effect.forkChild)
          const id = yield* pollWithTimeout(s.hijos.pipe(Effect.map((hs) => hs[0])), "sin ayudante")
          yield* s.llm.pushMatch(delPadre, reply().tool("task_wait", { ids: [id], timeout: 20 }), reply().text("fin").stop())
          yield* segunda.abrir
          const parte = s.mensajes.pipe(Effect.map((ms) =>
            ms.flatMap((m) => m.parts).find((p) => p.type === "tool" && p.tool === "task_wait")))
          yield* pollWithTimeout(parte.pipe(Effect.map((p) =>
            p?.type === "tool" && p.state.status === "running" ? true : undefined)), "task_wait no empezó")
          yield* hijo.abrir
          yield* ganchoEspera.llegada
          const perdida = cierre === "aborto sin salida"
          if (cierre !== "salida guardada") {
            const pedido = (yield* s.mensajes).find((m) => m.info.role === "user")!
            const estado = yield* SessionRunState.Service
            expect(yield* estado.pending(s.id)).toContain(pedido.info.id)
            const corte = yield* s.prompt.cancelarTurno(s.id, MessageID.make(pedido.info.id), "persona").pipe(Effect.forkChild)
            if (!perdida) {
              // El pedido ya se retiró y sigue abierto el plazo para guardar una herramienta que termina.
              yield* pollWithTimeout(estado.pending(s.id).pipe(Effect.map((ids) =>
                ids.includes(pedido.info.id) ? undefined : true)), "no se inició la parada")
              yield* ganchoEspera.abrir
            }
            expect(yield* Fiber.join(corte)).toBe(true)
            yield* Fiber.await(turno)
          }
          yield* ganchoEspera.abrir
          if (cierre === "salida guardada") yield* Fiber.join(turno)
          yield* s.asentar
          const p = yield* parte
          const c = yield* s.cifras(`REC-1 gancho posterior, ${cierre}`)
          yield* s.llm.pushMatch(delPadre, reply().text("leído").stop())
          yield* s.pedir("Consulta nueva")
          const copias = veces((yield* s.peticiones).at(-1)!, "INFORME-A")
          expect({
            estado: p?.type === "tool" && p.state.status,
            avisos: c.datos.avisos,
            respuestas: c.datos.respuestasAlAviso,
            copias,
            marcador: !!TrabajosDisco.readMarker(id),
          }).toEqual({ estado: perdida ? "error" : "completed", avisos: perdida ? 1 : 0, respuestas: 0, copias: 1, marcador: false })
        }),
      { git: true },
    )
  }

  it.instance(
    "REC-4 la admisión revalida un aviso que se preparó antes del corte y se guarda después",
    () =>
      Effect.gen(function* () {
        const s = yield* preparar
        const { db } = yield* Database.Service
        yield* s.llm.pushMatch(delPadre, reply().text("Listo").stop())
        yield* s.pedir(PADRE)
        const pedido = (yield* s.mensajes).find((m) => m.info.role === "user")!
        const aviso = {
          type: "text" as const,
          synthetic: true,
          metadata: { [LazunoxWake.PIDE_TURNO]: pedido.info.id },
          text: '<task id="prueba" state="completed"><task_result>INFORME-A</task_result></task>',
        }
        const origen = { sessionID: s.id, turno: MessageID.make(pedido.info.id) }
        const marca: Parada.Marca = { sessionID: s.id, hora: Date.now(), corte: pedido.info.time.created, posteriores: new Set() }
        expect(yield* Parada.situacion(db, s.id, origen)).toBe("vivo")
        expect(yield* Parada.situacion(db, s.id, origen, [marca])).toBe("detenido")
        marca.posteriores.add(origen.turno)
        expect(yield* Parada.situacion(db, s.id, origen, [marca])).toBe("vivo")
        yield* Parada.cortar(db, s.id, pedido.info.time.created)
        yield* s.prompt.prompt({ sessionID: s.id, agent: "build", parts: [aviso] })
        yield* s.asentar
        const c = yield* s.cifras("REC-4 parada entre preparación y admisión")
        expect(c.datos).toMatchObject({ avisos: 1, respuestasAlAviso: 0, peticionesPadre: 1 })
        yield* s.llm.pushMatch(delPadre, reply().text("Leído").stop())
        yield* s.pedir("Consulta nueva")
        expect(veces((yield* s.peticiones).at(-1)!, "INFORME-A")).toBe(1)
      }),
    { git: true },
  )

  it.instance(
    "REC-1 detener solo el turno durante task_wait conserva el informe para el pedido siguiente",
    () =>
      Effect.gen(function* () {
        const s = yield* preparar
        const hijo = compuerta()
        const segunda = compuerta()
        yield* Effect.addFinalizer(() => Effect.all([segunda.abrir, hijo.abrir], { discard: true }))
        yield* s.llm.pushMatch(delHijo("A"), reply().wait(hijo.promesa).text("INFORME-A").stop())
        yield* s.llm.pushMatch(
          delPadre,
          reply().tool("task", encargo("A")),
          reply().wait(segunda.promesa).tool("bash", { command: "echo sigue", description: "Sigue" }),
        )
        const turno = yield* s.pedir(PADRE).pipe(Effect.forkChild)
        const id = yield* pollWithTimeout(s.hijos.pipe(Effect.map((hs) => hs[0])), "falta el ayudante")
        yield* s.llm.pushMatch(delPadre, reply().tool("task_wait", { ids: [id], timeout: 20 }))
        yield* segunda.abrir
        yield* pollWithTimeout(
          s.mensajes.pipe(Effect.map((ms) => ms.some((m) => m.parts.some((p) =>
            p.type === "tool" && p.tool === "task_wait" && p.state.status === "running")) ? true : undefined)),
          "task_wait no empezó",
        )
        const pedido = (yield* s.mensajes).find((m) => m.info.role === "user")!
        expect(yield* s.prompt.cancelarTurno(s.id, pedido.info.id as never, "persona")).toBe(true)
        yield* Fiber.await(turno)
        expect((yield* s.jobs.get(id))?.status).toBe("running")
        // Si se recarga el contexto tras la parada cambia el texto del pedido. Identificar al ayudante por sus herramientas.
        yield* s.llm.pushMatch(deHijo, reply().text("INFORME-A").stop())
        yield* hijo.abrir
        expect((yield* s.terminado(id)).output).toBe("INFORME-A")
        yield* s.asentar
        const c = yield* s.cifras("REC-1 al terminar la hija")
        yield* s.llm.pushMatch(delPadre, reply().text("recibido").stop())
        yield* s.pedir("Consulta nueva")
        const d = yield* s.cifras("REC-1 al pedir después")
        const apariciones = veces(d.ultima, "INFORME-A")
        console.log(`[cifras] REC-1 informe en aviso ${veces(JSON.stringify(c.as), "INFORME-A")}, pedido en siguiente ${veces(d.ultima, "Consulta nueva")}, informe en siguiente ${apariciones}`)
        expect({ avisos: c.datos.avisos, respuestas: c.datos.respuestasAlAviso, apariciones, marcador: !!TrabajosDisco.readMarker(id) })
          .toEqual({ avisos: 1, respuestas: 0, apariciones: 1, marcador: false })
      }),
    { git: true },
  )

  it.instance(
    "REC-3 un aviso anterior ya leído no impide detener el pedido nuevo leído por el mismo turno",
    () =>
      Effect.gen(function* () {
        const s = yield* lanzados(["A"])
        const primera = compuerta()
        const ultima = compuerta()
        yield* Effect.addFinalizer(() => Effect.all([primera.abrir, ultima.abrir], { discard: true }))
        yield* s.llm.pushMatch(
          delPadre,
          reply().wait(primera.promesa).tool("bash", { command: "echo sigue", description: "Sigue" }),
          reply().wait(ultima.promesa).text("fin").stop(),
        )
        yield* s.puerta.abrir
        yield* s.guardados(1)
        yield* pollWithTimeout(s.peticiones.pipe(Effect.map((ps) => ps.length === 3 ? true : undefined)), "falta el turno del aviso")
        const turno = yield* s.pedir("PEDIDO-T2").pipe(Effect.forkChild)
        const pedido = yield* pollWithTimeout(
          s.mensajes.pipe(Effect.map((ms) => ms.find((m) => m.info.role === "user" &&
            m.parts.some((p) => p.type === "text" && p.text === "PEDIDO-T2")))),
          "T2 no quedó guardado",
        )
        yield* primera.abrir
        yield* pollWithTimeout(
          s.peticiones.pipe(Effect.map((ps) => ps.at(-1)?.includes("PEDIDO-T2") ? true : undefined)),
          "no se leyó T2",
        )
        const estado = yield* SessionRunState.Service
        const pendientes = (yield* estado.pending(s.id)).length
        const detenido = yield* s.prompt.cancelarTurno(s.id, pedido.info.id as never, "persona")
        yield* ultima.abrir
        yield* Fiber.await(turno)
        yield* s.asentar
        const c = yield* s.cifras(`REC-3 pendientes ${pendientes}, detenido ${detenido}`)
        expect({ detenido, avisos: c.datos.avisos, peticiones: c.datos.peticionesPadre })
          .toEqual({ detenido: true, avisos: 1, peticiones: 4 })
      }),
    { git: true },
  )

  it.instance(
    "detener al padre cancela al ayudante vivo: ni aviso ni turno",
    () =>
      Effect.gen(function* () {
        const s = yield* lanzados(["A"])
        yield* s.prompt.cancel(s.id)
        yield* s.puerta.abrir
        const job = yield* s.terminado(s.hijo)
        yield* s.asentar
        const c = yield* s.cifras(`4a padre detenido (trabajo ${job.status})`)
        expect(job.status).toBe("cancelled")
        expect(c.datos).toMatchObject({ avisos: 0, peticionesPadre: 2, estado: "idle" })
        expect(TrabajosDisco.readMarker(s.hijo)).toBeUndefined()
      }),
    { git: true },
  )

  itPuerta.instance(
    "detener al padre con el aviso a medio guardar: queda guardado y no despierta",
    () =>
      Effect.gen(function* () {
        const s = yield* lanzados(["A"])
        const guardado = compuerta()
        yield* Effect.addFinalizer(() => Effect.sync(() => void (gancho.mensaje = () => Effect.void)))
        gancho.mensaje = (m) => (m.includes("<task id=") ? guardado.parada : Effect.void)
        yield* s.puerta.abrir
        yield* guardado.llegada
        yield* s.prompt.cancel(s.id)
        yield* guardado.abrir
        yield* s.guardados(1)
        yield* s.asentar
        const c = yield* s.cifras("4b detenido con aviso a medio guardar")
        expect(c.datos).toMatchObject({ avisos: 1, peticionesPadre: 2, respuestasAlAviso: 0, estado: "idle" })
      }),
    { git: true },
  )

  // `POST /session/:id/abort?turno=…` detiene un turno concreto y no toca los trabajos de fondo.
  it.instance(
    "detener solo el turno del padre: el ayudante sigue y su aviso no reanuda lo detenido",
    () =>
      Effect.gen(function* () {
        const s = yield* preparar
        const hijo = compuerta()
        yield* s.llm.pushMatch(
          delPadre,
          reply().tool("task", encargo("A")),
          reply().tool("bash", { command: "sleep 30", description: "Espera" }),
        )
        yield* s.llm.pushMatch(delHijo("A"), reply().wait(hijo.promesa).text("INFORME-A").stop())
        const turno = yield* s.pedir(PADRE).pipe(Effect.forkChild)
        yield* pollWithTimeout(
          s.mensajes.pipe(
            Effect.map((ms) =>
              ms.some((m) => m.parts.some((p) => p.type === "tool" && p.tool === "bash" && p.state.status === "running"))
                ? true
                : undefined,
            ),
          ),
          "bash no empezó",
          "10 seconds",
        )
        const pedido = (yield* s.mensajes).find((m) => m.info.role === "user")!
        expect(yield* s.prompt.cancelarTurno(s.id, pedido.info.id as never, "persona")).toBe(true)
        yield* Fiber.await(turno)
        const id = (yield* s.hijos)[0]!
        const vivo = (yield* s.jobs.get(id))?.status
        yield* hijo.abrir
        const job = yield* s.terminado(id)
        yield* s.asentar
        const c = yield* s.cifras(`4c turno detenido (ayudante ${vivo} -> ${job.status})`)
        console.log(`[cifras] 4c peticiones del ayudante: ${(yield* s.llm.hits).filter(deHijo).length}, el padre recibe INFORME-A: ${c.ultima.includes("INFORME-A")}`)
        expect(c.datos).toMatchObject({ avisos: 1, peticionesPadre: 2, respuestasAlAviso: 0, estado: "idle" })
      }),
    { git: true },
  )

  // El aviso ya está guardado y cuenta como pendiente cuando la persona detiene el turno: no debe abrir otro por su cuenta.
  it.instance(
    "detener solo el turno con el aviso ya guardado y otra herramienta en marcha: no se reabre",
    () =>
      Effect.gen(function* () {
        const s = yield* preparar
        yield* s.llm.pushMatch(
          delPadre,
          reply().tool("task", encargo("A")),
          reply().tool("bash", { command: "sleep 30", description: "Espera" }),
        )
        yield* s.llm.pushMatch(delHijo("A"), reply().text("INFORME-A").stop())
        const turno = yield* s.pedir(PADRE).pipe(Effect.forkChild)
        yield* pollWithTimeout(
          s.mensajes.pipe(
            Effect.map((ms) =>
              ms.some((m) => m.parts.some((p) => p.type === "tool" && p.tool === "bash" && p.state.status === "running"))
                ? true
                : undefined,
            ),
          ),
          "bash no empezó",
          "10 seconds",
        )
        yield* s.guardados(1)
        const pedido = (yield* s.mensajes).find((m) => m.info.role === "user")!
        expect(yield* s.prompt.cancelarTurno(s.id, pedido.info.id as never, "persona")).toBe(true)
        yield* Fiber.await(turno)
        yield* s.asentar
        const c = yield* s.cifras("4f turno detenido con el aviso ya guardado")
        expect(c.datos).toMatchObject({ avisos: 1, peticionesPadre: 2, respuestasAlAviso: 0, estado: "idle" })
      }),
    { git: true },
  )

  // El aviso aún no consta guardado cuando llega la parada: no puede colarse después como pedido nuevo.
  for (const conOtro of [false, true]) {
    itPuerta.instance(
      conOtro
        ? "detener el turno mientras se guarda su aviso, con otro pedido esperando: el otro conserva su respuesta y nada se repite"
        : "detener el turno mientras se guarda su aviso: queda guardado y lo detenido no vuelve",
      () =>
        Effect.gen(function* () {
          const s = yield* preparar
          const archivo = path.join(s.dir, "seguir")
          const guardado = compuerta()
          yield* Effect.addFinalizer(() => Effect.sync(() => void (gancho.mensaje = () => Effect.void)))
          gancho.mensaje = (m) => (m.includes("<task id=") ? guardado.parada : Effect.void)
          yield* s.llm.pushMatch(
            delPadre,
            reply().tool("task", encargo("A")),
            reply().tool("bash", {
              command: `while [ ! -f ${archivo} ]; do sleep 0.02; done; echo hecho`,
              description: "Espera",
            }),
          )
          yield* s.llm.pushMatch(delHijo("A"), reply().text("INFORME-A").stop())
          const turno = yield* s.pedir(PADRE).pipe(Effect.forkChild)
          yield* guardado.llegada
          yield* s.llm.pushMatch(delPadre, reply().text(conOtro ? "RESPUESTA-B" : "RESPUESTA-FINAL").stop())
          const otro = conOtro ? yield* s.pedir("PEDIDO-B").pipe(Effect.forkChild) : undefined
          // El otro pedido hace fila detrás del aviso que se está guardando: aún no consta en la conversación.
          if (conOtro) yield* ceder(200)
          const pedido = (yield* s.mensajes).find((m) => m.info.role === "user")!
          const detenido = yield* s.prompt.cancelarTurno(s.id, pedido.info.id as never, "persona")
          yield* guardado.abrir
          yield* Effect.promise(() => Bun.write(archivo, "ya"))
          yield* Fiber.await(turno)
          if (otro) yield* Fiber.await(otro)
          yield* s.guardados(1)
          yield* s.asentar
          const c = yield* s.cifras(`4g parada durante el guardado${conOtro ? " con otro pedido" : ""} (detenido: ${detenido})`)
          console.log(
            `[cifras] 4g INFORME-A en la última petición: ${veces(c.ultima, "INFORME-A")}, PEDIDO-B: ${veces(c.ultima, "PEDIDO-B")}`,
          )
          expect(detenido).toBe(true)
          // El pedido detenido no vuelve (su RESPUESTA-FINAL no se pide); el otro, que no se detuvo, recibe su turno y lee el aviso.
          expect(c.datos).toMatchObject({ avisos: 1, peticionesPadre: conOtro ? 3 : 2, estado: "idle" })
          expect(JSON.stringify(c.ms)).not.toContain("RESPUESTA-FINAL")
          if (!conOtro) expect(c.datos.respuestasAlAviso).toBe(0)
          // El resultado no se pierde: el marcador se retira porque el aviso quedó guardado.
          expect(TrabajosDisco.readMarker((yield* s.hijos)[0]!)).toBeUndefined()
          if (conOtro) expect(veces(c.ultima, "INFORME-A")).toBe(1)
          if (conOtro) expect(veces(c.ultima, "PEDIDO-B")).toBe(1)
        }),
      { git: true },
    )
  }

  // Por diseño, un ayudante cancelado no avisa (task.ts, `notify`: solo «completed» y «error»).
  it.instance(
    "detener la sesión del ayudante: no se relanza y no avisa",
    () =>
      Effect.gen(function* () {
        const s = yield* lanzados(["A"])
        const hijosAntes = (yield* s.llm.hits).filter(delHijo("A")).length
        yield* s.prompt.cancel(s.hijo)
        yield* s.puerta.abrir
        const job = yield* s.terminado(s.hijo)
        yield* s.asentar
        const c = yield* s.cifras(`4d ayudante detenido (${job.status})`)
        expect(job.status).toBe("cancelled")
        expect((yield* s.llm.hits).filter(delHijo("A"))).toHaveLength(hijosAntes)
        expect(c.datos).toMatchObject({ avisos: 0, peticionesPadre: 2, estado: "idle" })
      }),
    { git: true },
  )

  it.instance(
    "task_cancel desde el padre: no se relanza y no avisa",
    () =>
      Effect.gen(function* () {
        const s = yield* lanzados(["A"])
        yield* s.llm.pushMatch(delPadre, reply().tool("task_cancel", { ids: [s.hijo] }), reply().text("cancelado").stop())
        yield* s.pedir("cancélalo")
        yield* s.puerta.abrir
        const job = yield* s.terminado(s.hijo)
        yield* s.asentar
        const c = yield* s.cifras(`4e task_cancel (${job.status})`)
        expect(job.status).toBe("cancelled")
        expect((yield* s.llm.hits).filter(delHijo("A"))).toHaveLength(1)
        expect(c.datos).toMatchObject({ avisos: 0, peticionesPadre: 4, estado: "idle" })
      }),
    { git: true },
  )
})

const PID_MUERTO = 2_147_483_000

describe("5. cierre de la instancia a mitad de la entrega", () => {
  const reabrir = Effect.fnUntraced(function* <A, E, R>(dir: string, fx: Effect.Effect<A, E, R>) {
    const store = yield* InstanceStore.Service
    return yield* store.provide({ directory: dir }, fx)
  })

  it.instance(
    "aviso guardado y sin contestar: sigue en la base y el siguiente pedido lo lee una vez",
    () =>
      Effect.gen(function* () {
        const s = yield* lanzados(["A"])
        const store = yield* InstanceStore.Service
        const nunca = compuerta()
        yield* s.llm.pushMatch(delPadre, reply().wait(nunca.promesa).text("no llega").stop())
        yield* s.puerta.abrir
        yield* pollWithTimeout(
          s.peticiones.pipe(Effect.map((p) => (p.length === 3 ? true : undefined))),
          "el aviso no abrió turno",
          "10 seconds",
        )
        yield* store.disposeAll()
        yield* reabrir(
          s.dir,
          Effect.gen(function* () {
            yield* s.asentar
            const antes = yield* s.cifras("5a tras reabrir, sin pedido nuevo")
            expect(antes.datos.avisos).toBe(1)
            yield* s.llm.pushMatch(delPadre, reply().text("retomado").stop())
            yield* s.pedir("¿cómo va?")
            yield* s.asentar
            const c = yield* s.cifras("5a tras un pedido de la persona")
            console.log(
              `[cifras] 5a respuesta cortada: ${JSON.stringify(antes.ms.map((m) => (m.info.role === "assistant" ? (m.info.error?.name ?? "ok") : "-")))}`,
            )
            console.log(`[cifras] 5a peticiones extra al reabrir sin pedir nada: ${antes.datos.peticionesPadre - 3}`)
            expect(c.datos.avisos).toBe(1)
            expect(c.datos.peticionesPadre - antes.datos.peticionesPadre).toBe(1)
            expect(veces(c.ultima, "INFORME-A")).toBe(1)
          }),
        )
        yield* nunca.abrir
      }),
    { git: true },
  )

  itPuerta.instance(
    "trabajo terminado y aviso sin guardar: queda rastro y, tras arrancar otro motor, «Reanudar» entrega el resultado sin relanzar",
    () =>
      Effect.gen(function* () {
        const s = yield* lanzados(["A"])
        const store = yield* InstanceStore.Service
        const guardado = compuerta()
        yield* Effect.addFinalizer(() => Effect.sync(() => void (gancho.mensaje = () => Effect.void)))
        // La entrega se corta en ese punto, como si el proceso muriera: la base nunca recibe el aviso.
        gancho.mensaje = (m) =>
          m.includes("<task id=") ? guardado.parada.pipe(Effect.andThen(Effect.interrupt)) : Effect.void
        const antes = TrabajosDisco.readMarker(s.hijo) !== undefined
        yield* s.puerta.abrir
        yield* guardado.llegada
        const job = yield* s.jobs.get(s.hijo)
        yield* store.disposeAll()
        yield* guardado.abrir
        yield* reabrir(
          s.dir,
          Effect.gen(function* () {
            yield* s.asentar
            const c = yield* s.cifras("5b muerte antes de guardar el aviso")
            const rastro = {
              marcadorMientrasCorria: antes,
              estadoTrabajo: job?.status,
              marcador: TrabajosDisco.readMarker(s.hijo) !== undefined,
              lapida: TrabajosDisco.tombstoneFor(s.hijo, s.id) !== undefined,
              trabajoEnRegistro: (yield* s.jobs.get(s.hijo)) !== undefined,
              informeEnSesionHija: JSON.stringify(yield* s.sessions.messages({ sessionID: s.hijo })).includes("INFORME-A"),
            }
            console.log(`[cifras] 5b rastro: ${JSON.stringify(rastro)}`)
            expect(antes).toBe(true)
            expect(job?.status).toBe("completed")
            expect(c.datos.avisos > 0 || rastro.marcador || rastro.lapida).toBe(true)
            // Arranca otro motor: el marcador queda a nombre de un proceso que ya no existe y «Reanudar» entrega lo que el ayudante
            // dejó escrito, sin pedirle nada más.
            gancho.mensaje = () => Effect.void
            const archivo = path.join(TrabajosDisco.dir(), `${s.hijo}.json`)
            fs.writeFileSync(
              archivo,
              JSON.stringify({ ...JSON.parse(fs.readFileSync(archivo, "utf-8")), pid: PID_MUERTO, enginePid: PID_MUERTO }),
            )
            TrabajosDisco.forgetSwept()
            yield* s.llm.pushMatch(delPadre, reply().text("recibido").stop())
            expect(
              yield* reanudarAyudante({ sessionID: s.id, id: s.hijo, prompt: s.prompt, scope: yield* Scope.Scope }),
            ).toEqual({ ok: true })
            yield* s.guardados(1)
            yield* s.asentar
            const d = yield* s.cifras("5b tras «Reanudar» en el motor nuevo")
            console.log(
              `[cifras] 5b el padre ve INFORME-A ${veces(d.ultima, "INFORME-A")} vez, peticiones del ayudante: ${(yield* s.llm.hits).filter(delHijo("A")).length}`,
            )
            expect(d.datos).toMatchObject({ avisos: 1, respuestasAlAviso: 1, estado: "idle" })
            expect(veces(d.ultima, "INFORME-A")).toBe(1)
            expect((yield* s.llm.hits).filter(delHijo("A"))).toHaveLength(1)
            expect(yield* reanudarAyudante({ sessionID: s.id, id: s.hijo, prompt: s.prompt, scope: yield* Scope.Scope })).toEqual({
              ok: false,
              motivo: "no_existe",
            })
            expect(TrabajosDisco.readMarker(s.hijo)).toBeUndefined()
          }),
        )
      }),
    { git: true },
  )

  it.instance(
    "ayudante aún trabajando al cerrar: queda su marcador, ni aviso ni relanzamiento",
    () =>
      Effect.gen(function* () {
        const s = yield* lanzados(["A"])
        const store = yield* InstanceStore.Service
        yield* store.disposeAll()
        yield* s.puerta.abrir
        yield* reabrir(
          s.dir,
          Effect.gen(function* () {
            yield* s.asentar
            const c = yield* s.cifras("5c cierre con el ayudante trabajando")
            const marcador = TrabajosDisco.readMarker(s.hijo) !== undefined
            console.log(
              `[cifras] 5c marcador: ${marcador}, peticiones del ayudante: ${(yield* s.llm.hits).filter(delHijo("A")).length}`,
            )
            expect(marcador).toBe(true)
            expect((yield* s.llm.hits).filter(delHijo("A"))).toHaveLength(1)
            expect(c.datos).toMatchObject({ avisos: 0, peticionesPadre: 2 })
          }),
        )
        TrabajosDisco.removeMarker(s.hijo)
      }),
    { git: true },
  )
})

describe("6. ampliar un ayudante en marcha", () => {
  const reabrir = Effect.fnUntraced(function* <A, E, R>(dir: string, fx: Effect.Effect<A, E, R>) {
    const store = yield* InstanceStore.Service
    return yield* store.provide({ directory: dir }, fx)
  })
  const AMPLIACION = "AMPLIACION-X"
  /** El coordinador añade un encargo al ayudante que sigue trabajando. Vuelve con la llamada ya confirmada. */
  const ampliado = Effect.gen(function* () {
    const s = yield* lanzados(["A"])
    yield* s.llm.pushMatch(
      delPadre,
      reply().tool("task", { ...encargo("A"), prompt: AMPLIACION, task_id: s.hijo }),
      reply().text("ampliado").stop(),
    )
    yield* s.pedir("amplía")
    // Antes de confirmarlo ya consta, una vez, en la conversación del ayudante.
    expect(veces(JSON.stringify(yield* s.sessions.messages({ sessionID: s.hijo as SessionID })), AMPLIACION)).toBe(1)
    return s
  })

  it.instance(
    "REC-2 detener al padre con la ampliación ya en el proveedor también detiene a la hija",
    () =>
      Effect.gen(function* () {
        const s = yield* ampliado
        const segunda = compuerta()
        yield* Effect.addFinalizer(() => segunda.abrir)
        yield* s.llm.pushMatch(
          delHijo("A"),
          reply().wait(segunda.promesa).tool("bash", { command: "echo sigue", description: "Sigue" }),
          reply().text("fin no esperado").stop(),
        )
        yield* s.puerta.abrir
        yield* pollWithTimeout(
          s.llm.hits.pipe(Effect.map((hs) => hs.filter(delHijo("A")).length === 2 ? true : undefined)),
          "la ampliación no empezó",
        )
        yield* s.prompt.cancel(s.id)
        const estado = (yield* s.estados.get(s.hijo)).type
        yield* segunda.abrir
        yield* s.libre(s.hijo)
        yield* s.asentar
        const c = yield* s.cifras(`REC-2 estado de la hija tras Detener ${estado}`)
        expect({ estado, trabajo: (yield* s.terminado(s.hijo)).status, peticiones: (yield* s.llm.hits).filter(deHijo).length,
          avisos: c.datos.avisos, marcador: !!TrabajosDisco.readMarker(s.hijo) })
          .toEqual({ estado: "idle", trabajo: "cancelled", peticiones: 2, avisos: 0, marcador: false })
      }),
    { git: true },
  )

  it.instance(
    "sin reinicio: el texto añadido le llega una vez y el coordinador recibe un solo aviso",
    () =>
      Effect.gen(function* () {
        const s = yield* ampliado
        yield* s.llm.pushMatch(delHijo("A"), reply().text("INFORME-AMPLIADO").stop())
        yield* s.llm.pushMatch(delPadre, reply().text("recibido").stop())
        yield* s.puerta.abrir
        yield* s.guardados(1)
        yield* s.asentar
        const c = yield* s.cifras("6a ampliado sin reinicio")
        const alHijo = (yield* s.llm.hits).filter(delHijo("A"))
        console.log(`[cifras] 6a peticiones del ayudante: ${alHijo.length}`)
        expect(alHijo).toHaveLength(2)
        expect(veces(JSON.stringify(alHijo[1]!.body.messages), AMPLIACION)).toBe(1)
        expect(c.datos).toMatchObject({ avisos: 1, respuestasAlAviso: 1, estado: "idle" })
        expect(veces(c.ultima, "INFORME-AMPLIADO")).toBe(1)
        expect(TrabajosDisco.readMarker(s.hijo)).toBeUndefined()
      }),
    { git: true },
  )

  it.instance(
    "reinicio antes de que le toque: tras dos «Reanudar» el texto añadido llega una sola vez y hay un solo aviso",
    () =>
      Effect.gen(function* () {
        const s = yield* ampliado
        const store = yield* InstanceStore.Service
        const archivo = path.join(TrabajosDisco.dir(), `${s.hijo}.json`)
        const marcador = JSON.parse(fs.readFileSync(archivo, "utf-8"))
        yield* store.disposeAll()
        yield* reabrir(
          s.dir,
          Effect.gen(function* () {
            // Otro motor: el marcador queda a nombre de un proceso que ya no existe, y nada de lo que había en memoria sigue.
            TrabajosDisco.removeTombstone(s.hijo)
            fs.writeFileSync(archivo, JSON.stringify({ ...marcador, pid: PID_MUERTO, enginePid: PID_MUERTO }))
            TrabajosDisco.forgetSwept()
            yield* s.llm.pushMatch(delHijo("A"), reply().text("INFORME-RETOMADO").stop())
            yield* s.llm.pushMatch(delPadre, reply().text("recibido").stop())
            const scope = yield* Scope.Scope
            const reanudar = reanudarAyudante({ sessionID: s.id, id: s.hijo, prompt: s.prompt, scope })
            const resultados = yield* Effect.all([reanudar, reanudar], { concurrency: "unbounded" })
            expect(resultados.filter((r) => r.ok)).toHaveLength(1)
            yield* s.guardados(1)
            yield* s.asentar
            const c = yield* s.cifras("6b ampliado, reinicio y dos «Reanudar»")
            const alHijo = (yield* s.llm.hits).filter(delHijo("A"))
            console.log(
              `[cifras] 6b peticiones del ayudante: ${alHijo.length}, ${AMPLIACION} en la última: ${veces(JSON.stringify(alHijo.at(-1)?.body.messages), AMPLIACION)}`,
            )
            // La que quedó colgada antes del corte y una sola al retomar.
            expect(alHijo).toHaveLength(2)
            expect(veces(JSON.stringify(alHijo[1]!.body.messages), AMPLIACION)).toBe(1)
            expect(veces(JSON.stringify(yield* s.sessions.messages({ sessionID: s.hijo as SessionID })), AMPLIACION)).toBe(1)
            expect(c.datos).toMatchObject({ avisos: 1, respuestasAlAviso: 1, estado: "idle" })
            expect(veces(c.ultima, "INFORME-RETOMADO")).toBe(1)
          }),
        )
        yield* s.puerta.abrir
      }),
    { git: true },
  )

  it.instance(
    "Detener tras ampliar: no queda nada que reanudar y el texto añadido no se ejecuta",
    () =>
      Effect.gen(function* () {
        const s = yield* ampliado
        const store = yield* InstanceStore.Service
        yield* s.prompt.cancel(s.id)
        expect((yield* s.terminado(s.hijo)).status).toBe("cancelled")
        expect(TrabajosDisco.readMarker(s.hijo)).toBeUndefined()
        yield* store.disposeAll()
        yield* reabrir(
          s.dir,
          Effect.gen(function* () {
            TrabajosDisco.forgetSwept()
            expect(
              yield* reanudarAyudante({ sessionID: s.id, id: s.hijo, prompt: s.prompt, scope: yield* Scope.Scope }),
            ).toEqual({ ok: false, motivo: "no_existe" })
            yield* s.asentar
            const c = yield* s.cifras("6c ampliado y detenido")
            expect((yield* s.llm.hits).filter(delHijo("A"))).toHaveLength(1)
            expect(c.datos).toMatchObject({ avisos: 0, estado: "idle" })
          }),
        )
        yield* s.puerta.abrir
      }),
    { git: true },
  )
})
