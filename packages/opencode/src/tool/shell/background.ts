import { Effect } from "effect"
import fs from "node:fs"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import { principioUtf8, splitCharacter } from "@/util/recorte-utf8"
import { TrabajosDisco } from "./trabajos-disco"
import type { EstadoGuion } from "./estado-guion"
import type { Compiled } from "./regex-seguro"

// Lazunox: registro de shells en segundo plano (pausa y espera al estilo Codex, lectura incremental al estilo Claude Code).
// Vive en el proceso del motor: no es durable. Cada trabajo escribe su salida a un archivo con tope y se lee por desplazamiento.

const fromEnv = (name: string, fallback: number) => {
  const n = Number(process.env[name])
  return Number.isInteger(n) && n > 0 ? n : fallback
}

export const BG_MAX_PER_SESSION = 3
export const BG_MAX_PER_ENGINE = 6
export const bgMaxLifeMs = () => fromEnv("LAZUNOX_SHELL_BG_MAX_MS", 30 * 60 * 1000)
export const bgMaxOutput = () => fromEnv("LAZUNOX_SHELL_BG_MAX_OUTPUT", 10 * 1024 * 1024)
export const DEFAULT_YIELD_MS = 10_000
export const MIN_YIELD_MS = 1_000

export const clampYield = (value: number | undefined) => {
  const requested = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : DEFAULT_YIELD_MS
  return Math.min(Math.max(requested, MIN_YIELD_MS), 10 * 60 * 1000)
}

/** Lazunox (3E, P24): `avisar_si`. Máximo de avisos (líneas que coinciden) por trabajo y presupuesto de CPU para el patrón. */
export const MONITOR_MAX_AVISOS = 20
export const MONITOR_MAX_CPU_MS = 3000
const MONITOR_MAX_PARTIAL = 8192

export type Monitor = {
  re: Compiled
  /** Línea a medias (sin salto de línea todavía). */
  partial: string
  avisos: number
  /** Líneas que coinciden y aún no se mandaron. */
  pending: string[]
  /** Hay un envío programado. */
  scheduled: boolean
  /** Por qué dejó de mirar: `tope` (20 avisos) o `cpu` (el patrón gastó demasiado). */
  stopped?: "tope" | "cpu"
  /** El aviso de «ya no miro más» está pendiente de mandarse. */
  stopNotice?: boolean
  spentMs: number
}

export const newMonitor = (re: Compiled): Monitor => ({
  re,
  partial: "",
  avisos: 0,
  pending: [],
  scheduled: false,
  spentMs: 0,
})

const monitorLine = (m: Monitor, line: string) => {
  if (m.stopped || line.length === 0) return
  const t0 = performance.now()
  let hit = false
  try {
    hit = m.re.test(line)
  } catch {
    hit = false
  }
  m.spentMs += performance.now() - t0
  if (hit) {
    m.avisos++
    m.pending.push(line)
    if (m.avisos >= MONITOR_MAX_AVISOS) {
      m.stopped = "tope"
      m.stopNotice = true
    }
  }
  if (!m.stopped && m.spentMs > MONITOR_MAX_CPU_MS) {
    m.stopped = "cpu"
    m.stopNotice = true
  }
}

/** Mira un trozo de salida (independiente del tope del archivo). Devuelve true si hay líneas nuevas pendientes de avisar. */
export const monitorFeed = (job: Job, chunk: string) => {
  const m = job.monitor
  if (!m || m.stopped) return false
  const before = m.pending.length + (m.stopNotice ? 1 : 0)
  const pieces = (m.partial + chunk).split(/\r\n|\n|\r/)
  m.partial = (pieces.pop() ?? "").slice(0, MONITOR_MAX_PARTIAL)
  for (const line of pieces) monitorLine(m, line)
  return m.pending.length + (m.stopNotice ? 1 : 0) > before
}

/** Fin de la salida: la última línea sin salto de línea también cuenta. */
export const monitorEnd = (job: Job) => {
  const m = job.monitor
  if (!m || m.stopped) return false
  const last = m.partial
  m.partial = ""
  monitorLine(m, last)
  return m.pending.length > 0 || m.stopNotice === true
}

/** Saca lo pendiente para mandarlo (y marca el aviso de parada como dado). */
export const monitorTake = (job: Job) => {
  const m = job.monitor
  if (!m) return undefined
  const lines = m.pending.splice(0)
  const stop = m.stopNotice ? m.stopped : undefined
  m.stopNotice = false
  m.scheduled = false
  return lines.length > 0 || stop ? { lines, stop, total: m.avisos } : undefined
}

export type EndReason = "exit" | "terminated" | "lifetime"

export type Job = {
  id: string
  sessionID: string
  directory: string
  command: string
  guionSinConfirmar?: EstadoGuion.Duda
  startedAt: number
  file: string
  written: number
  capped: boolean
  readOffset: number
  running: boolean
  code: number | null
  reason?: EndReason
  finishedAt?: number
  /** El modelo ya leyó el resultado final (shell_wait) o lo terminó él: no se avisa. */
  consumed?: boolean
  /** Ya se mandó el aviso de fin (uno por trabajo). */
  notified?: boolean
  /** Lazunox (3E): vigilancia de líneas con `avisar_si`. */
  monitor?: Monitor
  finished: Promise<void>
  /** Mata el grupo de procesos y libera el scope. Idempotente. */
  kill: Effect.Effect<void>
}

const jobs = new Map<string, Job>()

export const get = (id: string) => jobs.get(id)
export const all = () => [...jobs.values()]
export const running = () => all().filter((job) => job.running)

export const newId = () => `sh_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

export const fileFor = (id: string) => path.join(Global.Path.tmp, `shell-bg-${id}.log`)

/** Devuelve el mensaje de error si no se puede lanzar otro trabajo, o undefined si hay cupo. */
export const quota = (sessionID: string) => {
  const live = running()
  const mine = live.filter((job) => job.sessionID === sessionID)
  if (mine.length >= BG_MAX_PER_SESSION)
    return `Ya hay ${mine.length} shells en segundo plano en esta sesión (${mine.map((j) => j.id).join(", ")}). Espera a que terminen con shell_wait o termina alguno con terminate: true.`
  if (live.length >= BG_MAX_PER_ENGINE)
    return `Ya hay ${live.length} shells en segundo plano en el motor (tope ${BG_MAX_PER_ENGINE}). Espera a que termine alguno o termínalo con shell_wait y terminate: true.`
}

export const append = (job: Job, chunk: string) => {
  if (job.capped) return
  const max = bgMaxOutput()
  // El archivo siempre acaba en un carácter entero: así `readOffset`, que avanza hasta `written`, nunca parte ninguno.
  const cabe = principioUtf8(chunk, max - job.written)
  if (cabe.length < chunk.length) job.capped = true
  const buf = Buffer.from(cabe, "utf-8")
  if (buf.length === 0) return
  try {
    fs.appendFileSync(job.file, buf)
    job.written += buf.length
  } catch {
    job.capped = true
  }
}

/**
 * Lee lo escrito desde la última lectura. Si es más que `maxBytes` entrega la cola e indica cuánto se omitió; un carácter
 * que cruza el corte se omite entero y también cuenta.
 */
export const readNew = (job: Job, maxBytes: number) => {
  const total = job.written - job.readOffset
  if (total <= 0) return { text: "", skipped: 0 }
  const bytes = leerFinal(job, job.readOffset, maxBytes)
  if (!bytes) return { text: "", skipped: total }
  job.readOffset = job.written
  return { text: bytes.toString("utf-8"), skipped: total - bytes.length }
}

/** Cola de la salida sin mover el desplazamiento de lectura (para el aviso de fin). */
export const peekTail = (job: Job, maxBytes: number) => leerFinal(job, 0, maxBytes)?.toString("utf-8") ?? ""

/**
 * El final de lo escrito a partir de `desde`: como mucho `maxBytes` bytes y sin empezar a mitad de un carácter.
 * Lectura de la ventana adaptada de OpenCode v2.6.7, packages/core/src/shell.ts (MIT).
 */
const leerFinal = (job: Job, desde: number, maxBytes: number) => {
  const corte = Math.max(desde, job.written - maxBytes)
  // El carácter que cruza el corte puede empezar hasta tres bytes antes.
  const inicio = Math.max(desde, corte - 3)
  const buf = Buffer.alloc(job.written - inicio)
  let fd: number | undefined
  try {
    fd = fs.openSync(job.file, "r")
    fs.readSync(fd, buf, 0, buf.length, inicio)
  } catch {
    return
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
  return buf.subarray(splitCharacter(buf, corte - inicio, false)?.end ?? corte - inicio)
}

export const removeFile = (job: Job) => {
  try {
    fs.rmSync(job.file, { force: true })
  } catch {}
}

/** Borra los trabajos terminados hace más de una hora (y su archivo). */
export const prune = (now = Date.now()) => {
  for (const job of all()) {
    if (job.running || !job.finishedAt || now - job.finishedAt < 60 * 60 * 1000) continue
    removeFile(job)
    jobs.delete(job.id)
  }
}

export const register = (job: Job) => void jobs.set(job.id, job)

/** Al terminar la instancia: mata sus trabajos vivos y borra sus archivos. */
export const disposeDirectory = (directory: string) =>
  Effect.gen(function* () {
    TrabajosDisco.forgetSwept(directory)
    for (const job of all()) {
      if (job.directory !== directory) continue
      if (job.running) {
        // Lazunox: el motor mata el trabajo al cerrar la instancia; se deja lápida para que la sesión sepa qué pasó.
        TrabajosDisco.writeTombstone({
          id: job.id,
          tipo: "shell",
          sessionID: job.sessionID,
          directory: job.directory,
          titulo: job.command.slice(0, 200),
          inicio: job.startedAt,
        })
        yield* job.kill
      }
      TrabajosDisco.removeMarker(job.id)
      removeFile(job)
      jobs.delete(job.id)
    }
  })

/** Barrido de huérfanos del directorio (una vez por proceso y directorio). */
export const sweepDirectory = (directory: string) =>
  TrabajosDisco.ensureSwept(directory, new Set(running().map((job) => job.id)))

/** Vista de un shell para la ruta HTTP de trabajos (contrato motor-app). */
export type TrabajoVista = {
  id: string
  tipo: "shell" | "celda" | "ayudante"
  titulo: string
  estado: "en_curso" | "terminado" | "terminado_por_ti" | "tope_de_vida" | "perdido"
  codigo: number | null
  inicio: number
  fin: number | null
}

export const viewsForSession = (sessionID: string): TrabajoVista[] =>
  all()
    .filter((job) => job.sessionID === sessionID)
    .map((job) => ({
      id: job.id,
      tipo: "shell" as const,
      titulo: job.command.slice(0, 200),
      estado: job.running
        ? ("en_curso" as const)
        : job.reason === "terminated"
          ? ("terminado_por_ti" as const)
          : job.reason === "lifetime"
            ? ("tope_de_vida" as const)
            : ("terminado" as const),
      codigo: job.running ? null : job.code,
      inicio: job.startedAt,
      fin: job.finishedAt ?? null,
    }))

/** Termina un shell vivo de ESA sesión. false si no existe, ya terminó o es de otra sesión. */
export const terminateForSession = (sessionID: string, id: string) =>
  Effect.gen(function* () {
    const job = get(id)
    if (!job || job.sessionID !== sessionID || !job.running) return false
    yield* job.kill
    return true
  })

export const statusLine = (job: Job) => {
  if (job.running)
    return `Comando en curso (shell_id=${job.id}). No lo vuelvas a lanzar: usa shell_wait con este shell_id para seguir esperando y leer la salida nueva, o terminate: true para pararlo.`
  if (job.reason === "terminated")
    return `Comando terminado por ti con terminate (shell_id=${job.id}). Lo que ya había hecho no se deshizo.`
  if (job.reason === "lifetime")
    return `Comando terminado por exceder el tope de vida de ${Math.round(bgMaxLifeMs() / 1000)} s (shell_id=${job.id}). Lo que ya había hecho no se deshizo.`
  return `Comando terminó con código ${job.code} (shell_id=${job.id}).`
}

export * as ShellBackground from "./background"
