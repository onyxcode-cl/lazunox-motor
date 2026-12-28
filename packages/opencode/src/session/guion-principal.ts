/** Solo el primer archivo ejecutable del intérprete. Una opción desconocida no acredita otro guion. */
export function guionPrincipal(palabras: string[], directo: boolean) {
  if (directo) return palabras[0]
  const binario = palabras[0]!
  let i = /^(?:bun|deno|go|dart|dotnet)$/.test(binario) && palabras[1] === "run" ? 2 : 1
  for (; i < palabras.length; i++) {
    const arg = palabras[i]!
    if (arg === "--") return palabras[i + 1]
    if (!arg.startsWith("-")) return arg
    if (/^(?:py|python[\d.]*)$/.test(binario)) {
      if (/^-(?:[bBdEIOPqRsSuvx]+|[23][\d.]*)$/.test(arg)) continue
      if (/^-(?:W|X|-check-hash-based-pycs)$/.test(arg)) {
        i++
        continue
      }
    }
    if (/^(?:node|nodejs|bun|tsx|ts-node)$/.test(binario)) {
      if (/^--(?:no-warnings|enable-source-maps|experimental-strip-types|trace-warnings)$/.test(arg)) continue
      if (/^(?:-r|--require|--import|--loader)$/.test(arg)) {
        i++
        continue
      }
    }
    return
  }
}
