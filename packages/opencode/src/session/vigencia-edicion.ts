import path from "node:path"
import { huellaEdicion, type HuellaEdicion } from "./huella-edicion"
import { esCodigo } from "./cambio-logica"

// La marca solo referencia una edición de este mensaje. No se adjuntan rutas, contenido ni huellas.
export const VIGENCIA = "lazunox_vigencia_edicion"
type Origen = { id: string; indice: number }
/** `tocado`: el contenido coincide, pero alguien volvió a escribir el archivo mientras corría la orden. */
type Marca = Origen & { hora: number; estado: "antes" | "despues" | "igual" | "perdida"; tocado?: true }
type Entrada = Origen & { legible: (patron: string) => boolean; huella: HuellaEdicion }
const MAX = 8

export function vigenciaEdicion(cwd: string) {
  const archivos = new Map<string, Entrada>()
  const pendientes = new Map<string, Marca[]>()
  let cerrado = false

  const iniciar = async (id: string, legible: (patron: string) => boolean, signal?: AbortSignal) => {
    if (!id || cerrado || signal?.aborted || process.env.LAZUNOX_COMPROBACION === "0") return
    const permitida = (ruta: string) =>
      !cerrado && !signal?.aborted && legible(ruta) && legible(path.relative(cwd, ruta))
    const anteriores = new Map<string, HuellaEdicion>()
    await Promise.all(
      [...archivos].map(async ([ruta, entrada]) => {
        if (!permitida(ruta)) return
        const previa = await huellaEdicion(cwd, ruta, entrada.huella)
        if (previa) anteriores.set(ruta, previa)
      }),
    )
    const inicio = Date.now()
    return async (escritos: string[]) => {
      const fin = Date.now()
      if (cerrado || signal?.aborted) return
      const marcas: Marca[] = []
      const nuevas = new Map<string, number>()
      for (const [indice, archivo] of escritos.entries()) {
        if (!esCodigo(archivo)) continue
        const ruta = path.resolve(cwd, archivo)
        archivos.delete(ruta)
        if (nuevas.size < MAX && permitida(ruta)) nuevas.set(ruta, indice)
      }
      await Promise.all(
        [...archivos].map(async ([ruta, entrada]) => {
          const previa = anteriores.get(ruta)
          const actual = previa && permitida(ruta) ? await huellaEdicion(cwd, ruta, previa) : undefined
          const estado = !actual
            ? "perdida"
            : actual.contenido !== previa?.contenido
              ? "despues"
              : previa.contenido !== entrada.huella.contenido
                ? "antes"
                : "igual"
          const tocado = estado === "igual" && actual?.identidad !== previa?.identidad
          marcas.push({
            id: entrada.id,
            indice: entrada.indice,
            estado,
            hora: estado === "antes" ? inicio : fin,
            ...(tocado ? { tocado } : {}),
          })
          if (!actual) archivos.delete(ruta)
          else entrada.huella = actual
        }),
      )
      if (marcas.length && !cerrado) pendientes.set(id, marcas)
      await Promise.all(
        [...nuevas].slice(0, MAX - archivos.size).map(async ([ruta, indice]) => {
          if (!permitida(ruta)) return
          const huella = await huellaEdicion(cwd, ruta)
          if (huella && !cerrado) archivos.set(ruta, { id, indice, huella, legible })
        }),
      )
    }
  }

  return {
    iniciar,
    tiene(id: string) {
      for (const entrada of archivos.values()) if (entrada.id === id) return true
      return false
    },
    // Un auxiliar o un proceso en segundo plano puede escribir tras la última exclusiva.
    // Solo se actualizan las partes de origen cuyos archivos ya no coinciden.
    async alCierre() {
      const cambios = new Map<string, Marca[]>()
      if (cerrado || !archivos.size) return cambios
      await Promise.all(
        [...archivos].map(async ([ruta, entrada]) => {
          const { id, indice, huella, legible } = entrada
          const actual =
            legible(ruta) && legible(path.relative(cwd, ruta)) ? await huellaEdicion(cwd, ruta, huella) : undefined
          if (cerrado || actual?.contenido === huella.contenido) return
          const lista = cambios.get(id) ?? []
          lista.push({ id, indice, hora: Date.now(), estado: actual ? "despues" : "perdida" })
          cambios.set(id, lista)
        }),
      )
      return cambios
    },
    metadatos(id: string, datos: Record<string, unknown>, repetido: boolean) {
      // Una herramienta remota no puede aportar ni sustituir las observaciones del motor.
      const marcas = pendientes.get(id)
      pendientes.delete(id)
      if (!repetido && !marcas && !(VIGENCIA in datos) && !("lazunox_id_repetido" in datos)) return datos
      const limpio = { ...datos }
      delete limpio[VIGENCIA]
      delete limpio.lazunox_id_repetido
      if (repetido) limpio.lazunox_id_repetido = true
      else if (marcas) limpio[VIGENCIA] = marcas
      return limpio
    },
    cerrar() {
      cerrado = true
      archivos.clear()
      pendientes.clear()
    },
  }
}
