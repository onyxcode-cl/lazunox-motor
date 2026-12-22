import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { InstanceState } from "@/effect/instance-state"
import { Clock, Context, Deferred, Effect, Exit, Latch, Layer } from "effect"
import type { MessageID, SessionID } from "./schema"

type Accion = { accion: "estado" | "pausar" | "reanudar" | "enviar"; messageID?: MessageID }
type Respuesta = { estado: "activa" | "pausada" | "finalizada" | "inactiva" | "error"; messageID?: MessageID }
type Resultado = "continue" | "stop" | "enviar"

const MARGEN_REANUDAR_MS = 2_000

export interface Turno {
  readonly esperar: Effect.Effect<void>
  /** Termina tras `ms` de compactación activa. El tiempo en pausa no cuenta: mientras dura, no se lee al proveedor. */
  readonly plazo: (ms: number) => Effect.Effect<void>
  /** Cierra la ventana de pausa y devuelve si hay que ceder el turno a un mensaje nuevo. */
  readonly confirmar: Effect.Effect<boolean>
}

interface Entrada {
  messageID: MessageID
  fase: "activa" | "pausada" | "enviando" | "cerrando"
  paso: Latch.Latch
  /** Inverso de `paso`: abierto mientras dura la pausa. */
  parada: Latch.Latch
  fin: Deferred.Deferred<boolean>
  esperando: boolean
}

interface Interface {
  readonly control: (sessionID: SessionID, input: Accion, libre?: Effect.Effect<boolean>) => Effect.Effect<Respuesta>
  readonly procesar: (
    sessionID: SessionID,
    messageID: MessageID,
    trabajo: (turno: Turno) => Effect.Effect<Resultado>,
  ) => Effect.Effect<Resultado>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PausaCompactacion") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    // El borrador sigue en el cliente. Aquí sólo se coordinan el marcador y la petición que espera su resultado.
    const estado = yield* InstanceState.make(() => Effect.succeed(new Map<SessionID, Entrada>()))

    const control = Effect.fn("PausaCompactacion.control")(function* (
      sessionID: SessionID,
      input: Accion,
      libre: Effect.Effect<boolean> = Effect.succeed(true),
    ) {
      const sesiones = yield* InstanceState.get(estado)
      const actual = sesiones.get(sessionID)
      if (input.accion === "estado") {
        if (!actual) return { estado: "inactiva" } as const
        return { estado: actual.fase === "pausada" ? "pausada" : "activa", messageID: actual.messageID } as const
      }
      if (!actual || actual.messageID !== input.messageID)
        return { estado: "error", messageID: input.messageID } as const
      const messageID = actual.messageID
      // Validar y cambiar de fase sin ceder la ejecución evita que dos envíos acepten el mismo marcador.
      if (input.accion === "pausar" && actual.fase === "activa") {
        actual.fase = "pausada"
        actual.paso.closeUnsafe()
        actual.parada.openUnsafe()
        return { estado: "pausada", messageID } as const
      }
      if (actual.fase !== "pausada" || input.accion === "pausar") return { estado: "error", messageID } as const
      if (input.accion === "reanudar") {
        actual.fase = "activa"
        actual.parada.closeUnsafe()
        actual.paso.openUnsafe()
        return { estado: "activa", messageID } as const
      }
      // Mantener el bloqueo de escritura mientras el turno anterior se retira. Si se desconecta el cliente,
      // quien termine último (la petición o el resumen) queda a cargo de retirar la entrada.
      const ok = yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          if (actual.fase !== "pausada" || sesiones.get(sessionID) !== actual) return false
          actual.esperando = true
          actual.fase = "enviando"
          actual.parada.closeUnsafe()
          actual.paso.openUnsafe()
          return true
        }),
        (aceptado) =>
          aceptado
            ? Deferred.await(actual.fin).pipe(Effect.flatMap((exito) => (exito ? libre : Effect.succeed(false))))
            : Effect.succeed(false),
        (aceptado) =>
          Effect.sync(() => {
            if (!aceptado) return
            actual.esperando = false
            if (Deferred.isDoneUnsafe(actual.fin) && sesiones.get(sessionID) === actual) sesiones.delete(sessionID)
          }),
      )
      return { estado: ok ? "finalizada" : "error", messageID } as const
    })

    const procesar: Interface["procesar"] = (sessionID, messageID, trabajo) =>
      Effect.gen(function* () {
        const sesiones = yield* InstanceState.get(estado)
        const entrada: Entrada = {
          messageID,
          fase: "activa",
          paso: Latch.makeUnsafe(true),
          parada: Latch.makeUnsafe(false),
          fin: Deferred.makeUnsafe<boolean>(),
          esperando: false,
        }
        const esperar = Effect.gen(function* () {
          while (entrada.fase === "pausada") yield* entrada.paso.await
        })
        const plazo = Effect.fnUntraced(function* (ms: number) {
          let restante = ms
          while (true) {
            yield* esperar
            const desde = yield* Clock.currentTimeMillis
            const agotado = yield* Effect.raceFirst(
              Effect.sleep(restante).pipe(Effect.as(true)),
              entrada.parada.await.pipe(Effect.as(false)),
            )
            if (agotado) return
            // Lo que el proveedor haya enviado durante la pausa se lee al reanudar y necesita un momento para llegar.
            restante = Math.max(restante - ((yield* Clock.currentTimeMillis) - desde), Math.min(ms, MARGEN_REANUDAR_MS))
          }
        })
        const confirmar = Effect.gen(function* () {
          while (entrada.fase === "pausada") yield* entrada.paso.await
          const enviar = entrada.fase === "enviando"
          entrada.fase = "cerrando"
          return enviar
        })
        return yield* Effect.acquireUseRelease(
          Effect.sync(() => {
            if (sesiones.has(sessionID)) throw new Error("Ya hay una compactación en curso")
            sesiones.set(sessionID, entrada)
          }),
          () => trabajo({ esperar, plazo, confirmar }),
          (_, exit) =>
            Effect.sync(() => {
              if (!entrada.esperando) sesiones.delete(sessionID)
              Deferred.doneUnsafe(entrada.fin, Effect.succeed(Exit.isSuccess(exit) && exit.value === "enviar"))
            }),
        )
      })

    return Service.of({ control, procesar })
  }),
)

export const node = LayerNode.make({ service: Service, layer, deps: [] })
export * as PausaCompactacion from "./pausa-compactacion"
