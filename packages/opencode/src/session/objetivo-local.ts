import { Effect, Schema } from "effect"
import { Storage } from "@/storage/storage"
import { Objetivo } from "./objetivo"
import type { Session } from "./session"

// Fuera del repositorio, de los metadatos exportables y de las sesiones derivadas.
type Sesion = Pick<Session.Info, "id" | "time" | "projectID">
const clave = (s: Sesion) => ["session_goal", encodeURIComponent(s.id)]
const entero = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Registro = Schema.Struct({
  version: Schema.Literal(1),
  proyecto: Schema.String,
  sesionCreada: entero,
  condicion: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(Objetivo.MAX_CONDICION)),
  verificar: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(Objetivo.MAX_VERIFICAR))),
  tope: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Objetivo.TOPE_DURO })),
  estado: Schema.Literals(["activo", "pausado", "cumplido", "imposible", "bloqueado", "presupuesto_agotado", "tope"]),
  iteraciones: entero,
  creado: entero,
  actualizado: entero,
  codigo: Schema.optional(Schema.NullOr(Schema.Int)),
})

/** Solo guarda el código de salida. No conserva argumentos de herramientas, permisos ni salidas del terminal. */
export const guardar = Effect.fn("ObjetivoLocal.guardar")(function* (s: Sesion, info: Objetivo.Info) {
  if (Objetivo.obtener(s.id) !== info) return
  const storage = yield* Storage.Service
  const registro: typeof Registro.Type = {
    version: 1,
    proyecto: s.projectID,
    sesionCreada: s.time.created,
    condicion: info.condicion,
    verificar: info.verificar,
    tope: info.tope,
    estado: info.estado,
    iteraciones: info.iteraciones,
    creado: info.creado,
    actualizado: info.actualizado,
    codigo: info.ultimaVerificacion?.codigo,
  }
  yield* storage.write(clave(s), registro, 0o600)
})

/** Una lectura nunca inscribe el objetivo en el bucle. Se requiere una reanudación explícita. */
export const leer = Effect.fn("ObjetivoLocal.leer")(function* (s: Sesion) {
  const actual = Objetivo.obtener(s.id)
  if (actual) return actual
  const storage = yield* Storage.Service
  const r = yield* storage.read<unknown>(clave(s)).pipe(Effect.orElseSucceed(() => undefined))
  if (!Schema.is(Registro)(r) || r.proyecto !== s.projectID || r.sesionCreada !== s.time.created) return
  if (!r.condicion.trim() || r.iteraciones > r.tope || r.verificar?.includes("\0") || r.verificar?.trim() === "") return
  const pausa = r.estado === "activo" || r.estado === "pausado"
  const info: Objetivo.Info = {
    condicion: r.condicion,
    verificar: r.verificar,
    tope: r.tope,
    estado: pausa ? "pausado" : r.estado,
    motivo: pausa ? "Objetivo recuperado. Revisa la condición y pulsa Reanudar para continuar." : undefined,
    desde: "",
    iteraciones: r.iteraciones,
    creado: r.creado,
    actualizado: r.actualizado,
    ultimaVerificacion: r.codigo === undefined ? undefined : { codigo: r.codigo, salida: "" },
  }
  return info
})

export const quitar = Effect.fn("ObjetivoLocal.quitar")(function* (s: Sesion) {
  const storage = yield* Storage.Service
  Objetivo.quitar(s.id)
  yield* storage.remove(clave(s))
})

export * as ObjetivoLocal from "./objetivo-local"
