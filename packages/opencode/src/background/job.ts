import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { BackgroundJob as CoreBackgroundJob } from "@opencode-ai/core/background-job"
import { InstanceState } from "@/effect/instance-state"
import { TrabajosDisco } from "@/tool/shell/trabajos-disco"
import { Effect, Exit, Layer } from "effect"

export {
  Service,
  type ExtendInput,
  type Info,
  type Interface,
  type StartInput,
  type Status,
  type WaitInput,
  type WaitResult,
} from "@opencode-ai/core/background-job"

// Lazunox (2B): marcador en disco de los ayudantes de fondo (`type: "task"` con `metadata.background === true`).
// Mismo mecanismo que shells y celdas: el marcador se escribe al lanzar y se borra al cancelar con `cancel`. Al terminar bien o mal
// queda anotado con `fin` hasta que el aviso al coordinador está guardado (lo retira quien entrega, `suscribirAviso` en tool/task.ts):
// entre el final y el aviso el resultado no tiene otro rastro. Si el motor muere o se cierra la instancia, el marcador queda y el
// siguiente arranque deja la lápida «perdido» (`TrabajosDisco.sweepOrphans`), desde la que la app ofrece «Reanudar»; con `fin`,
// «Reanudar» entrega lo ya escrito sin otro turno del ayudante. La lápida se retira cuando el ayudante vuelve a tener marcador o
// termina; si no, tras otro reinicio se ofrecería repetir algo ya entregado.

/** Tipo de trabajo de los ayudantes (el de la herramienta `task`). */
export const TASK_JOB_TYPE = "task"

/** ¿Es un ayudante de fondo con padre conocido? Es lo único que lleva marcador. */
export const esAyudanteDeFondo = (type: string, metadata?: Record<string, unknown>) =>
  type === TASK_JOB_TYPE && metadata?.["background"] === true && typeof metadata["parentSessionId"] === "string"

/** Ejecuciones pendientes por ayudante con marcador (start + extend). Se entrega el informe de la última. */
const pendientes = new Map<string, { cantidad: number; padre: string; topeParcial?: number | null }>()

/** La herramienta conoce la decisión original antes de cerrar la ejecución. No se deduce del texto del modelo. */
export function anotarTope(id: string, padre: string, tope: number | null | undefined) {
  const pendiente = pendientes.get(id)
  if (pendiente?.padre === padre) pendiente.topeParcial = tope
}

const marcar = (id: string, title: string | undefined, metadata: Record<string, unknown> | undefined, directory: string) =>
  TrabajosDisco.writeMarker({
    id,
    tipo: "ayudante",
    sessionID: String(metadata?.["parentSessionId"]),
    directory,
    pid: process.pid,
    enginePid: process.pid,
    cmdline: "",
    titulo: title ?? "Ayudante",
    inicio: Date.now(),
  })

const soltar = (id: string) => {
  pendientes.delete(id)
  TrabajosDisco.removeMarker(id)
  TrabajosDisco.removeTombstone(id)
}

/** Final conocido: el marcador pasa a decir que falta entregar el resultado. Sin marcador que anotar no hay rastro que conservar. */
const terminar = (id: string, estado: TrabajosDisco.Fin["estado"]) => {
  const topeParcial = estado === "completed" ? pendientes.get(id)?.topeParcial : undefined
  pendientes.delete(id)
  const marcador = TrabajosDisco.readMarker(id)
  const fin = { estado, hora: Date.now(), ...(topeParcial !== undefined ? { topeParcial } : {}) }
  if (!marcador || !TrabajosDisco.writeMarker({ ...marcador, fin })) TrabajosDisco.removeMarker(id)
  TrabajosDisco.removeTombstone(id)
}

/**
 * Envuelve una ejecución: al terminar sin interrupción descuenta una pendiente (o da el trabajo por terminado de golpe si falló).
 * Una interrupción NO borra el marcador: es el cierre de la instancia o del motor (un `cancel` explícito lo borra aparte).
 */
const vigilar = <E>(id: string, run: Effect.Effect<string, E>) =>
  run.pipe(
    Effect.onExit((exit) =>
      Effect.sync(() => {
        const pendiente = pendientes.get(id)
        if (!pendiente || Exit.hasInterrupts(exit)) return
        if (Exit.isFailure(exit)) return terminar(id, "error")
        pendiente.cantidad -= 1
        if (pendiente.cantidad <= 0) terminar(id, "completed")
      }),
    ),
  )

/** El núcleo solo llama a onPromote al pasar de primer plano a segundo. El marcador y la vigilancia
 * deben existir antes de suscribir el aviso, pues puede entregarse mientras se guardan los metadatos. */
const alPasar = Effect.fnUntraced(function* (
  jobs: CoreBackgroundJob.Interface,
  id: string,
  title: string | undefined,
  metadata: Record<string, unknown> | undefined,
) {
  if (typeof metadata?.["parentSessionId"] !== "string") return
  marcar(id, title, metadata, yield* InstanceState.directory)
  pendientes.set(id, { cantidad: 1, padre: metadata["parentSessionId"] })
  // La ejecución original no pasó por vigilar. Se espera el final del trabajo completo, incluidas las ampliaciones.
  yield* jobs.wait({ id }).pipe(
    Effect.flatMap((fin) =>
      Effect.sync(() => {
        if (!fin.info || fin.info.status === "running" || !pendientes.has(id)) return
        if (fin.info.status === "completed" || fin.info.status === "error") return terminar(id, fin.info.status)
        soltar(id)
      }),
    ),
    Effect.forkDetach({ startImmediately: true }),
  )
})

/** Keeps the legacy service instance-scoped while sharing the core registry engine. */
const layer = Layer.effect(
  CoreBackgroundJob.Service,
  Effect.gen(function* () {
    const state = yield* InstanceState.make(() => CoreBackgroundJob.make)
    return CoreBackgroundJob.Service.of({
      list: () => InstanceState.useEffect(state, (jobs) => jobs.list()),
      get: (id) => InstanceState.useEffect(state, (jobs) => jobs.get(id)),
      start: (input) =>
        InstanceState.useEffect(state, (jobs) =>
          Effect.gen(function* () {
            const id = input.id
            if (input.type !== TASK_JOB_TYPE || !id || !TrabajosDisco.idValido(id)) return yield* jobs.start(input)
            // Si ya hay uno vivo con ese id, `start` no lanza nada nuevo: no se toca su marcador.
            const previo = yield* jobs.get(id)
            if (previo?.status === "running") return yield* jobs.start(input)
            // En primer plano no hay marcador que releve a la lápida: se retira al terminar, no si se interrumpe.
            if (!esAyudanteDeFondo(input.type, input.metadata))
              return yield* jobs.start({
                ...input,
                onPromote: alPasar(jobs, id, input.title, input.metadata).pipe(Effect.andThen(input.onPromote ?? Effect.void)),
                run: input.run.pipe(
                  Effect.onExit((exit) =>
                    Effect.sync(() => {
                      if (!Exit.hasInterrupts(exit)) TrabajosDisco.removeTombstone(id)
                    }),
                  ),
                ),
              })
            const marcado = marcar(id, input.title, input.metadata, yield* InstanceState.directory)
            pendientes.set(id, { cantidad: 1, padre: String(input.metadata?.["parentSessionId"]) })
            const info = yield* jobs.start({ ...input, run: vigilar(id, input.run) }).pipe(
              // Si no llegó a arrancar, fuera el marcador nuevo y se conserva la lápida.
              Effect.onError(() =>
                jobs.get(id).pipe(
                  Effect.map((job) => {
                    if (job?.status === "running" || !pendientes.delete(id)) return
                    TrabajosDisco.removeMarker(id)
                  }),
                ),
              ),
            )
            // Ya en marcha: el marcador releva a la lápida. Si no se pudo escribir, la lápida sigue siendo el único rastro.
            if (marcado) TrabajosDisco.removeTombstone(id)
            return info
          }),
        ),
      extend: (input) =>
        InstanceState.useEffect(state, (jobs) =>
          Effect.gen(function* () {
            const pendiente = pendientes.get(input.id)
            if (!pendiente) return yield* jobs.extend(input)
            pendiente.cantidad += 1
            const extendido = yield* jobs.extend({ ...input, run: vigilar(input.id, input.run) })
            if (!extendido) pendiente.cantidad -= 1
            return extendido
          }),
        ),
      wait: (input) => InstanceState.useEffect(state, (jobs) => jobs.wait(input)),
      waitForPromotion: (id) => InstanceState.useEffect(state, (jobs) => jobs.waitForPromotion(id)),
      promote: (id) => InstanceState.useEffect(state, (jobs) => jobs.promote(id)),
      cancel: (id) =>
        InstanceState.useEffect(state, (jobs) =>
          Effect.gen(function* () {
            const info = yield* jobs.cancel(id)
            // Cancelado a propósito: no es un trabajo «perdido».
            if (info && pendientes.has(id)) soltar(id)
            return info
          }),
        ),
    })
  }),
)

export const node = LayerNode.make({ service: CoreBackgroundJob.Service, layer, deps: [] })

export * as BackgroundJob from "./job"
