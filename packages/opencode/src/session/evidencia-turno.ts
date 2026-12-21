import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { FSUtil } from "@opencode-ai/core/fs-util"
import path from "node:path"
import { ComandoVerificacion } from "./comando-verificacion"
import { Continuidad } from "./continuidad"

const ediciones = new Set(["edit", "write", "apply_patch", "multiedit", "cuaderno_editar"])

export function edita(tool: string) {
  return ediciones.has(tool)
}

export interface Resumen {
  ediciones: number
  correctas: number
  fallidas: number
  anteriores: number
  exigidas?: { total: number; faltan: number }
  recuperadas?: number
}

/** Solo hechos observables desde el último pedido real. Las claves de los comandos nunca salen de este cálculo. */
export function resumir(messages: readonly SessionV1.WithParts[], condicion = ""): Resumen {
  const inicio = messages.findLastIndex(Continuidad.pedidoReal)
  const resumen: Resumen = { ediciones: 0, correctas: 0, fallidas: 0, anteriores: 0 }
  const exigidas = ComandoVerificacion.exigidas(condicion)
  if (exigidas.size) resumen.exigidas = { total: exigidas.size, faltan: exigidas.size }
  if (inicio === -1) return resumen
  const pedidos = new Set<SessionV1.User["id"]>()
  const pruebas = new Map<
    string,
    { orden: string; ok: boolean; version: number; inicio: number; pertinente: boolean }
  >()
  const archivos = new Set<string>()
  const fallaron = new Set<string>()
  const seguimiento = ComandoVerificacion.seguimiento()
  let ultimaEdicion = 0
  for (let i = inicio; i < messages.length; i++) {
    const { info, parts } = messages[i]!
    if (info.role === "user") {
      pedidos.add(info.id)
      continue
    }
    if (!pedidos.has(info.parentID)) continue
    const fallidas = new Set<string>()
    for (const part of parts) {
      if (part.type !== "tool" || part.metadata?.providerExecuted || part.state.status !== "completed") continue
      const { metadata, time } = part.state
      if (edita(part.tool)) {
        if (metadata?.interrupted || metadata?.running) continue
        if (exigidas.size) {
          const archivo = part.state.input.filePath
          if (typeof archivo === "string") archivos.add(path.resolve(info.path.cwd, archivo))
          if (part.tool === "apply_patch" && Array.isArray(metadata?.files)) {
            for (const cambio of metadata.files) {
              const destino = cambio?.movePath ?? cambio?.filePath
              if (typeof destino === "string") archivos.add(path.resolve(info.path.cwd, destino))
            }
          }
        }
        resumen.ediciones++
        ultimaEdicion = Math.max(ultimaEdicion, time.end)
        continue
      }
      const prueba = seguimiento.resultado(part, info.sessionID, resumen.ediciones)
      if (!prueba) continue
      // Dos llamadas de una misma respuesta pueden correr en paralelo. Un éxito simultáneo no corrige el fallo.
      if (metadata.exit !== 0) {
        fallidas.add(prueba.id)
        fallaron.add(prueba.id)
      }
      pruebas.set(prueba.id, {
        orden: prueba.orden,
        ok: !fallidas.has(prueba.id),
        version: prueba.version,
        inicio: prueba.inicio,
        pertinente: !exigidas.has(prueba.orden) || corresponde(info.path.cwd, prueba.workdir, archivos),
      })
    }
  }
  for (const [id, prueba] of pruebas) {
    if (prueba.version !== resumen.ediciones || prueba.inicio < ultimaEdicion) resumen.anteriores++
    else if (!prueba.ok) resumen.fallidas++
    else {
      resumen.correctas++
      if (prueba.pertinente) exigidas.delete(prueba.orden)
      if (fallaron.has(id)) resumen.recuperadas = (resumen.recuperadas ?? 0) + 1
    }
  }
  if (resumen.exigidas) resumen.exigidas.faltan = exigidas.size
  return resumen
}

// Una prueba de otra carpeta no acredita el objetivo. Un paquete editado sí puede tener su propia suite.
function corresponde(raiz: string, workdir: string, archivos: Set<string>) {
  if (workdir === ".") return true
  const dir = path.resolve(raiz, workdir)
  if (path.relative(raiz, dir) === "") return true
  if (!FSUtil.contains(raiz, dir)) return false
  for (const archivo of archivos) if (FSUtil.contains(dir, archivo)) return true
  return false
}

export function pendientes(r: Resumen) {
  if (!r.fallidas && !r.anteriores && !r.exigidas?.faltan) return
  return [
    r.fallidas ? `Hay comprobaciones fallidas (${r.fallidas}). Revisa la causa antes de repetirlas.` : "",
    r.anteriores
      ? `Hay comprobaciones anteriores al último cambio (${r.anteriores}). Repite las que quedaron desactualizadas.`
      : "",
    r.exigidas?.faltan
      ? `Falta acreditar con una ejecución local exitosa lo exigido por el objetivo. Comprobaciones pendientes tras el último cambio: ${r.exigidas.faltan}. Si no tienes permiso, explica el bloqueo.`
      : "",
    "Respeta los permisos y el alcance del pedido. Una comprobación diferente no sustituye a la pendiente.",
  ]
    .filter(Boolean)
    .join(" ")
}

export * as EvidenciaTurno from "./evidencia-turno"
