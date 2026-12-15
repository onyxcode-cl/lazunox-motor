/** Solo frases breves. Evita usar como título código, enlaces o identificadores largos. */
export function tituloBreve(text: string) {
  return (
    text.length <= 80 &&
    /^[\p{L}\p{M} ][\p{L}\p{M} ,.!?¿¡-]*$/u.test(text) &&
    /\p{L}/u.test(text) &&
    !/[\p{L}\p{M}]{22}|\b(?:password|clave|secreto|token|contraseña|secret|key)\b/iu.test(text)
  )
}

/** Algunos modelos emiten el razonamiento como texto antes del título final. Nunca se usa la primera línea. */
export function finalTitle(text: string, fallback: string) {
  const cleaned = text.replace(
    /<(?:think|thinking|reasoning)\b[^>]*>[\s\S]*?(?:<\/(?:think|thinking|reasoning)>|$)/gi,
    "",
  )
  const tagged = [...cleaned.matchAll(/<title>\s*([^<]+?)\s*<\/title>/gi)].at(-1)?.[1]
  const last = (
    tagged ??
    cleaned
      .split("\n")
      .filter((line) => line.trim())
      .at(-1) ??
    ""
  )
    .trim()
    .replace(/^(?:#+\s*|(?:title|título):\s*)/i, "")
    .replace(/^["'«“*`]+|["'»”*`]+$/g, "")
    .trim()
  // Si no hubo respuesta final, se conserva el idioma tomando el propio pedido, sin publicar deliberación.
  const title =
    !last ||
    /<\/?(?:think|reasoning|title)|\b(?:input|title|reply|respond|message)\b.*\b(?:should|must|spanish|english)\b|\b(?:need to|let me|so title|so the title)\b/i.test(
      last,
    )
      ? fallback.replace(/\s+/g, " ").trim()
      : last
  return title.length > 100 ? title.slice(0, 97) + "..." : title
}
