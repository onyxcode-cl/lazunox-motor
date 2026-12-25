/**
 * Lazunox: recortes de texto a un tope de BYTES UTF-8 sin partir puntos de código.
 *
 * El resultado es siempre un trozo literal de `texto` (el más largo que cabe), así que no añade U+FFFD ni sustitutos
 * sueltos. Un sustituto que ya venía suelto se conserva y cuenta 3 bytes, los que ocupa al codificarse. Un emoji
 * compuesto (familia, bandera, tono de piel) sí puede quedar en menos piezas: se respetan puntos de código, no grafemas.
 *
 * Una unidad UTF-16 ocupa al menos un byte: fuera de las `maxBytes` unidades del extremo nada puede caber y no se mira.
 */

/** El principio más largo de `texto` que ocupa como mucho `maxBytes` bytes en UTF-8. */
export function principioUtf8(texto: string, maxBytes: number) {
  if (!(maxBytes > 0)) return ""
  const tope = Math.min(texto.length, Math.floor(maxBytes))
  const candidato = texto.slice(0, parteParEn(texto, tope) ? tope - 1 : tope)
  if (cabe(candidato, maxBytes)) return candidato
  let fin = 0
  let bytes = 0
  while (fin < candidato.length) {
    const unidades = parteParEn(candidato, fin + 1) ? 2 : 1
    bytes += unidades === 2 ? 4 : bytesDeUnidad(candidato.charCodeAt(fin))
    if (bytes > maxBytes) break
    fin += unidades
  }
  return candidato.slice(0, fin)
}

/** El final más largo de `texto` que ocupa como mucho `maxBytes` bytes en UTF-8. */
export function finalUtf8(texto: string, maxBytes: number) {
  if (!(maxBytes > 0)) return ""
  const desde = Math.max(0, texto.length - Math.floor(maxBytes))
  const candidato = texto.slice(parteParEn(texto, desde) ? desde + 1 : desde)
  if (cabe(candidato, maxBytes)) return candidato
  let inicio = candidato.length
  let bytes = 0
  while (inicio > 0) {
    const unidades = parteParEn(candidato, inicio - 1) ? 2 : 1
    bytes += unidades === 2 ? 4 : bytesDeUnidad(candidato.charCodeAt(inicio - 1))
    if (bytes > maxBytes) break
    inicio -= unidades
  }
  return candidato.slice(inicio)
}

/** `Buffer.byteLength` de Bun 1.3.14 cuenta 2 bytes por sustituto suelto (al codificarlo son 3): con texto roto se recorre. */
function cabe(texto: string, maxBytes: number) {
  return Buffer.byteLength(texto, "utf-8") <= maxBytes && texto.isWellFormed()
}

/** ¿Cortar justo antes de `indice` separaría una pareja sustituta? */
function parteParEn(texto: string, indice: number) {
  if (indice <= 0 || indice >= texto.length) return false
  return (texto.charCodeAt(indice) & 0xfc00) === 0xdc00 && (texto.charCodeAt(indice - 1) & 0xfc00) === 0xd800
}

function bytesDeUnidad(unidad: number) {
  if (unidad < 0x80) return 1
  return unidad < 0x800 ? 2 : 3
}
