// Lazunox: detenciones que aún no están en la base. SQLite puede estar ocupada varios segundos y el motor no controla su cierre: sin esto, un
// corte en ese hueco perdería la constancia y un trabajo de fondo despertaría lo que la persona detuvo. Un archivo pequeño no espera a la base.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs"
import path from "path"
import { Option, Schema } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { Global } from "@opencode-ai/core/global"
import { SessionID } from "./schema"

const Entrada = Schema.Struct({
  /** Varias bases pueden compartir carpeta. */
  base: Schema.String,
  sessionID: SessionID,
  hora: Schema.Number,
  corte: Schema.optional(Schema.Number),
})
export type Entrada = Omit<typeof Entrada.Type, "base">
const leer = Schema.decodeUnknownOption(Schema.fromJsonString(Entrada))

export const carpeta = () => {
  const base = Database.path()
  return path.join(base === ":memory:" ? Global.Path.data : path.dirname(base), "paradas-pendientes")
}

/** Escribe sin ceder el paso: al volver, la detención sobrevive a un cierre brusco. */
export const escribir = (entrada: Entrada) => {
  const destino = carpeta()
  const archivo = path.join(
    destino,
    `${entrada.sessionID}-${entrada.hora}-${process.pid}-${crypto.randomUUID().slice(0, 8)}.json`,
  )
  mkdirSync(destino, { recursive: true })
  writeFileSync(archivo, JSON.stringify({ base: Database.path(), ...entrada }), { mode: 0o600 })
  return archivo
}

export const borrar = (archivo: string) => rmSync(archivo, { force: true })

/** Lo que dejó sin anotar un motor que se cerró. Lo de otra base se deja donde está. */
export const pendientes = () => {
  const destino = carpeta()
  return readdirSync(destino, { withFileTypes: true }).flatMap((e) => {
    if (!e.isFile() || !e.name.endsWith(".json")) return []
    const archivo = path.join(destino, e.name)
    const entrada = Option.getOrUndefined(leer(readFileSync(archivo, "utf8")))
    return entrada?.base === Database.path() ? [{ archivo, entrada }] : []
  })
}

export * as ParadaDiario from "./parada-diario"
