import { finalUtf8, principioUtf8 } from "@/util/recorte-utf8"

export const avisoSalida = (file: string) => `...output truncated...\n\nFull output saved to: ${file}\n\n`
export const avisoLinea = "The first line below is cut: only its end is shown.\n\n"

/**
 * Solo sobre una salida ya archivada por el shell. El principio suele contener las columnas o el esquema y el final,
 * el resultado. Recortar DESPUÉS de sanear el archivo entero evita partir una credencial justo en el borde.
 * No reconstruir una salida sustituida por un complemento. Respetar las notas de cambios o del plan añadidas después.
 */
export function vistaModelo(texto: string, archivo: string, original: string, limpio: string, longitud: number) {
  const cabecera = avisoSalida(archivo)
  if (!texto.startsWith(cabecera) || !Number.isSafeInteger(longitud) || longitud > texto.length) return
  const inicio = cabecera.length + (texto.startsWith(avisoLinea, cabecera.length) ? avisoLinea.length : 0)
  const cola = texto.slice(inicio, longitud)
  if (Buffer.byteLength(cola) < 16_384 || !original.endsWith(cola) || (limpio.length <= 8192 && Buffer.byteLength(limpio) <= 8192)) return
  return (
    cabecera +
    principioUtf8(limpio, 2048) +
    "\n\n[Middle omitted. The start is above and the end follows. Reuse complete visible records. Consult the saved file for missing data or required checks.]\n\n" +
    finalUtf8(limpio, 6144) +
    texto.slice(longitud)
  )
}
