// Lazunox (2D, P35): progreso por turno. Módulo PURO (sin Effect, sin disco): a partir de los turnos que arma `agrupar` en
// `session/turnos.ts` dice si cada turno AVANZÓ o no, para que el modo objetivo (3A) marque `bloqueado` tras N turnos sin avance.
//
// Un turno avanza si cumple AL MENOS UNA de estas señales (todas salen de lo que ya quedó en los mensajes, no de lo que el
// modelo dice que hizo):
//   - archivos: algún parche del turno tocó archivos (la herramienta de edición dejó una parte `patch` con `files`).
//   - tareas: el número de tareas `completed` de la última lista guardada con éxito por `todowrite` en ese turno SUBIÓ respecto
//     a la última lista conocida de turnos anteriores. Se lee de `metadata.todos` de la herramienta (la lista FINAL: una tarea
//     cuya verificación falló ya viene como `in_progress`, así que no cuenta).
//   - verificacion: una comprobación local que falló termina pasando. Leer archivos o repetir una orden no basta.
//   - campo: escrituras confirmadas por el control del equipo, una vez por campo y pedido de la persona.
import { marcaCampoConfirmado } from "@/mcp/control"
import { isRecord } from "@/util/record"
import { seguimiento } from "./comando-verificacion"
import { edita } from "./evidencia-turno"
import { Continuidad } from "./continuidad"
import type { TurnoDatos } from "./turnos"

export const TURNOS_SIN_AVANCE = 3
const MAX_CAMPOS = 64
const MAX_REFS_LEGADAS = 4

export interface ProgresoTurno {
  messageID: string
  archivos: number
  completadas: number
  nuevasCompletadas: number
  huboProgreso: boolean
  motivos: Array<"archivos" | "tareas" | "verificacion" | "campo">
}

interface TodoMin {
  status?: unknown
}

/** Las tareas de la última llamada a `todowrite` COMPLETADA con éxito en el turno (o `undefined` si no hubo). */
export function ultimaListaDelTurno(turno: Pick<TurnoDatos, "mensajes">): TodoMin[] | undefined {
  let lista: TodoMin[] | undefined
  for (const mensaje of turno.mensajes) {
    if (mensaje.info.role !== "assistant") continue
    for (const part of mensaje.parts) {
      if (part.type !== "tool" || part.tool !== "todowrite" || part.state.status !== "completed") continue
      const todos: unknown = part.state.metadata?.todos
      if (Array.isArray(todos)) lista = todos
    }
  }
  return lista
}

const contarCompletadas = (lista: TodoMin[]) => lista.filter((t) => t?.status === "completed").length

/** Un registro por turno, en el mismo orden que `turnos`. */
export function progresoPorTurno(turnos: ReadonlyArray<TurnoDatos>): ProgresoTurno[] {
  let anterior = 0
  let registrarCampo: ReturnType<typeof seguimientoCampos> | undefined
  const pruebas = new Map<string, "fallida" | "recuperada">()
  const comandos = seguimiento()
  return turnos.map((turno) => {
    const archivos = turno.parches.reduce((n, p) => n + p.files.length, 0)
    const lista = ultimaListaDelTurno(turno)
    const completadas = lista ? contarCompletadas(lista) : anterior
    const nuevasCompletadas = Math.max(0, completadas - anterior)
    if (lista) anterior = completadas
    const motivos: ProgresoTurno["motivos"] = []
    if (archivos > 0) motivos.push("archivos")
    if (nuevasCompletadas > 0) motivos.push("tareas")
    if (recuperoPrueba(turno, pruebas, comandos)) motivos.push("verificacion")
    if (turno.mensajes.some(Continuidad.pedidoReal)) registrarCampo = seguimientoCampos()
    if (registrarCampo && registrarCampo(turno)) motivos.push("campo")
    return {
      messageID: turno.user.id,
      archivos,
      completadas,
      nuevasCompletadas,
      huboProgreso: motivos.length > 0,
      motivos,
    }
  })
}

/** Solo cambia la cuenta de estancamiento. La escritura no certifica que el objetivo se haya cumplido. */
function seguimientoCampos() {
  const ids = new Set<string>()
  const refs = new Set<string>()
  let ambitoLegado: string | null | undefined
  return (turno: TurnoDatos) => {
    let nuevo = false
    // Un mismo turno puede completar varios campos. Registra todos aunque uno ya cuente como avance.
    for (const mensaje of turno.mensajes) {
      if (mensaje.info.role !== "assistant" || mensaje.info.error || mensaje.info.summary) continue
      for (const p of mensaje.parts) {
        if (p.type !== "tool" || p.metadata?.providerExecuted || p.state.status !== "completed") continue
        const { metadata, input } = p.state
        const origen = metadata?.lazunoxMcp
        if (!isRecord(origen) || origen.server !== "computer" || metadata.interrupted || metadata.running) continue
        const diferida = p.tool === "mcp_call"
        const key = diferida ? input.tool : p.tool
        if (typeof key !== "string" || origen.tool !== key) continue
        const args = diferida ? input.arguments : input
        const marca = marcaCampoConfirmado(key, args, metadata.lazunoxControl)
        if (!marca) continue
        if (marca.version === 2) {
          if (ids.has(marca.id) || ids.size >= MAX_CAMPOS) continue
          ids.add(marca.id)
          const mismo = destinoCampoLegado(key, args)
          if (!mismo || mismo.ambito !== ambitoLegado || !refs.has(mismo.ref)) nuevo = true
          continue
        }
        if (ids.size || ambitoLegado === null || refs.size >= MAX_REFS_LEGADAS) continue
        const candidato = destinoCampoLegado(key, args)
        if (ambitoLegado === undefined) {
          ambitoLegado = candidato?.ambito ?? null
          if (candidato) refs.add(candidato.ref)
          nuevo = true
          continue
        }
        if (!candidato || candidato.ambito !== ambitoLegado || refs.has(candidato.ref)) continue
        refs.add(candidato.ref)
        nuevo = true
      }
    }
    return nuevo
  }
}

/** La .39 solo aporta una ruta del árbol. Limita su uso a la primera app y ventana, sin variantes del índice. */
function destinoCampoLegado(key: string, args: unknown) {
  if (key !== "computer_app_set_value" && key !== "computer_app_insert_text") return
  if (!isRecord(args) || typeof args.app !== "string" || typeof args.ref !== "string") return
  const app = args.app.trim().normalize("NFC").toLowerCase()
  if (!app || app.length > 256 || args.ref.length > 256) return
  const ruta = args.ref.match(/^(w(?:0|[1-9]\d*))(?:\.(?:0|[1-9]\d*)){1,40}$/)
  if (!ruta || ruta[0] !== args.ref) return
  return { ambito: JSON.stringify([app, ruta[1]]), ref: args.ref }
}

/** Una prueba intermitente solo puede reiniciar la cuenta una vez por petición de la persona. */
function recuperoPrueba(
  turno: TurnoDatos,
  pruebas: Map<string, "fallida" | "recuperada">,
  comandos: ReturnType<typeof seguimiento>,
) {
  const recuperadas = new Set<string>()
  let ultimaEdicion: number | undefined
  let opacaHasta = -1
  for (const mensaje of turno.mensajes) {
    if (mensaje.info.role === "user") {
      if (Continuidad.pedidoReal(mensaje)) {
        pruebas.clear()
        comandos.reiniciar()
      }
      continue
    }
    // Las herramientas de un mismo mensaje pueden correr en paralelo. Si discrepan, prevalece el fallo.
    const fallidas = new Set<string>()
    for (const part of mensaje.parts) {
      if (part.type !== "tool" || part.state.status !== "completed") continue
      if (
        part.tool === "todowrite" &&
        (turno.user.sessionID !== mensaje.info.sessionID || turno.user.id !== mensaje.info.parentID)
      )
        continue
      for (const { id, directa, resultado, inicio, opacaHasta: fin } of comandos.resultados(
        part,
        mensaje.info.sessionID,
        0,
        mensaje.info,
      )) {
        if (fin !== undefined) {
          opacaHasta = Math.max(opacaHasta, fin)
          recuperadas.clear()
          continue
        }
        if (!directa || !id || pruebas.get(id) === "recuperada") continue
        if (resultado === "fallida") {
          pruebas.set(id, "fallida")
          fallidas.add(id)
          recuperadas.delete(id)
        } else if (resultado === "correcta" && pruebas.has(id) && !fallidas.has(id) && inicio > opacaHasta) {
          if (part.tool === "todowrite") {
            if (ultimaEdicion === undefined) {
              ultimaEdicion = 0
              for (const m of turno.mensajes) {
                for (const p of m.parts) {
                  if (
                    p.type !== "tool" ||
                    !edita(p.tool) ||
                    p.metadata?.providerExecuted ||
                    p.state.status !== "completed"
                  )
                    continue
                  if (!p.state.metadata?.running && !p.state.metadata?.interrupted)
                    ultimaEdicion = Math.max(ultimaEdicion, p.state.time.end)
                }
              }
            }
            if (inicio <= ultimaEdicion) continue
          }
          recuperadas.add(id)
        }
      }
    }
  }
  for (const id of recuperadas) pruebas.set(id, "recuperada")
  return recuperadas.size > 0
}

/** Cuántos turnos seguidos, contando desde el último, no tuvieron progreso. */
export function turnosSinProgreso(progreso: ReadonlyArray<Pick<ProgresoTurno, "huboProgreso">>): number {
  let n = 0
  for (let i = progreso.length - 1; i >= 0 && !progreso[i].huboProgreso; i--) n++
  return n
}

/** `true` si los últimos `umbral` turnos (3 por defecto) no avanzaron. Con menos turnos que el umbral nunca está bloqueado. */
export function estaBloqueado(
  progreso: ReadonlyArray<Pick<ProgresoTurno, "huboProgreso">>,
  umbral: number = TURNOS_SIN_AVANCE,
): boolean {
  return umbral > 0 && progreso.length >= umbral && turnosSinProgreso(progreso) >= umbral
}

export * as SessionProgreso from "./progreso"
