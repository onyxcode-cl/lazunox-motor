// Lazunox: carreras al azar pero repetibles entre envíos y cierres. Se cuentan los pedidos enviados, los vistos por el modelo y los
// contestados: tienen que coincidir.
import { expect } from "bun:test"
import { Effect, Fiber } from "effect"
import { appendFileSync } from "node:fs"
import { PedidosJuntos } from "../../src/session/pedidos-juntos"
import { SessionPrompt } from "../../src/session/prompt"
import { Session } from "@/session/session"
import { useServerConfig } from "./bucle-util"
import { asentar, ceder, cliente, contenido, gancho, it, mensajes } from "./pedidos-util"

/** Generador con semilla: un fallo se repite igual. */
const azar = (semilla: number) => {
  let n = semilla
  return (max: number) => {
    n = (n * 1103515245 + 12345) & 0x7fffffff
    return n % max
  }
}

const SESIONES = 6
const RONDAS = 4

it.instance(
  "todo lo enviado llega al modelo y se contesta, sin peticiones repetidas",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig()
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      // El cierre dura unas vueltas del planificador para que haya algo con lo que cruzarse.
      gancho.cierre = ceder(40)
      yield* Effect.addFinalizer(() => Effect.sync(() => void (gancho.cierre = Effect.void)))
      const una = Effect.fnUntraced(function* (sesion: number) {
        const siguiente = azar(sesion * 7919 + 1)
        const session = yield* sessions.create({
          title: `Carga ${sesion}`,
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })
        const envios: { texto: string; fiber: Fiber.Fiber<string, unknown> }[] = []
        for (let ronda = 0; ronda < RONDAS; ronda++) {
          for (let i = 0, n = 1 + siguiente(3); i < n; i++) {
            const texto = `s${sesion}-p${envios.length}.`
            const envio = yield* prompt
              .prompt({ sessionID: session.id, agent: "build", parts: [{ type: "text", text: texto }] })
              .pipe(Effect.forkChild)
            envios.push({ texto, fiber: yield* cliente(envio).pipe(Effect.forkChild) })
            yield* ceder(siguiente(60))
          }
          // Unas veces la ronda siguiente se cruza con la respuesta y otras con lo que viene justo después de entregarla.
          if (siguiente(3) === 0) yield* Effect.sleep(siguiente(120))
          else yield* Fiber.join(envios.at(-1)!.fiber).pipe(Effect.andThen(ceder(siguiente(80))))
        }
        yield* Effect.forEach(envios, (e) => Fiber.join(e.fiber))
        yield* asentar(session.id)
        return { id: session.id, envios: envios.map((e) => e.texto) }
      })
      const inicio = Date.now()
      const hechas = yield* Effect.forEach(Array.from({ length: SESIONES }, (_, i) => i), una, { concurrency: "unbounded" })
      const cuerpos = (yield* llm.inputs).map((c) => JSON.stringify(c))
      const total = { enviados: 0, vistos: 0, contestados: 0, respuestas: 0, peticiones: cuerpos.length, ms: Date.now() - inicio }
      for (const { id, envios } of hechas) {
        const msgs = yield* mensajes(id)
        total.enviados += envios.length
        total.vistos += envios.filter((t) => cuerpos.some((c) => c.includes(t))).length
        total.contestados += msgs.filter(
          (m) => m.info.role === "user" && envios.includes(contenido(m)) && PedidosJuntos.respuesta(msgs, m.info.id),
        ).length
        total.respuestas += msgs.filter((m) => m.info.role === "assistant").length
      }
      if (process.env.LZX_RECUENTO) appendFileSync(process.env.LZX_RECUENTO, JSON.stringify(total) + "\n")
      expect(total.vistos).toBe(total.enviados)
      expect(total.contestados).toBe(total.enviados)
      expect(total.peticiones).toBe(total.respuestas)
      expect(total.peticiones).toBeLessThanOrEqual(total.enviados)
    }),
  { git: true },
  60_000,
)
