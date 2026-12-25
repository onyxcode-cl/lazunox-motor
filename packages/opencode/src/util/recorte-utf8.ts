import { isUtf8 } from "node:buffer"

/**
 * Lazunox: recortes de texto a un tope de BYTES UTF-8 sin partir puntos de código.
 *
 * Devuelven el trozo más largo que cabe, siempre bien formado: un sustituto que ya venía suelto sale como U+FFFD (3 bytes,
 * lo mismo que ocupa al codificarse). Un emoji compuesto (familia, bandera, tono de piel) sí puede quedar en menos piezas:
 * se respetan puntos de código, no grafemas.
 *
 * Una unidad UTF-16 ocupa al menos un byte: fuera de las `maxBytes` unidades del extremo nada cabe y no se codifica.
 */

/** El principio más largo de `texto` que ocupa como mucho `maxBytes` bytes en UTF-8. */
export function principioUtf8(texto: string, maxBytes: number) {
  if (!(maxBytes > 0)) return ""
  const tope = Math.floor(maxBytes)
  const ventana = texto.slice(0, tope)
  const bytes = Buffer.from(ventana, "utf-8")
  if (bytes.length <= tope) return ventana.toWellFormed()
  return bytes.toString("utf-8", 0, splitCharacter(bytes, tope, false)?.start ?? tope)
}

/** El final más largo de `texto` que ocupa como mucho `maxBytes` bytes en UTF-8. */
export function finalUtf8(texto: string, maxBytes: number) {
  if (!(maxBytes > 0)) return ""
  const tope = Math.floor(maxBytes)
  const ventana = texto.slice(Math.max(0, texto.length - tope))
  const bytes = Buffer.from(ventana, "utf-8")
  if (bytes.length <= tope) return ventana.toWellFormed()
  const corte = bytes.length - tope
  return bytes.toString("utf-8", splitCharacter(bytes, corte, false)?.end ?? corte)
}

/**
 * Encuentra el carácter UTF-8 que cruza un corte en bytes. Con `running`, un prefijo válido al final aún no tiene fin.
 * Adaptado de OpenCode v2.6.7, packages/core/src/tool-output.ts (MIT).
 */
export function splitCharacter(bytes: Buffer, cut: number, running: boolean) {
  for (let start = cut - 1; start >= Math.max(0, cut - 3); start--) {
    const lead = bytes[start]
    if ((lead & 0xc0) === 0x80) continue
    if (lead < 0xc2 || lead > 0xf4) return
    const end = start + (lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4)
    if (end <= cut) return
    const char = bytes.subarray(start, end)
    if (end <= bytes.length) return isUtf8(char) ? { start, end } : undefined
    if (running && new TextDecoder().decode(char, { stream: true }) === "") return { start, end: undefined }
    return
  }
}
