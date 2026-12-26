import path from "node:path"

/** Opciones que eligen pruebas por su nombre, con el valor pegado, tras `=` o en la palabra siguiente. */
const OPCION = /^(?:-(t|g|run)|--(?:grep|testNamePattern|test-name-pattern|tests))(?:=([\s\S]*))?$/
const OPCION_PYTHON = /^-k(?:=?([\s\S]+))?$/
/** En otros corredores `--filter` elige paquetes, no pruebas. */
const OPCION_FILTRO = /^--filter(?:=([\s\S]*))?$/
const CON_FILTRO = /^(?:\S*[\\/])?(?:phpunit|dotnet|swift)$/

/** Lo que la orden pide por nombre. Vacío: corren todas las pruebas de los archivos elegidos. */
export function filtros(palabras: readonly string[], python: boolean) {
  return palabras.flatMap((w, i) => {
    if (python && w.includes("::")) return [w]
    const m = python
      ? OPCION_PYTHON.exec(w)
      : (OPCION.exec(w) ?? (CON_FILTRO.test(palabras[0] ?? "") ? OPCION_FILTRO.exec(w) : null))
    if (!m) return []
    const valor = m.at(-1) || (palabras[i + 1] ?? "")
    // En algunos corredores `-t` es un tiempo.
    return /^\d+$/.test(valor) ? [] : [valor]
  })
}

/** Pruebas escritas en el código, cada una con los grupos que la contienen por delante. `undefined` si alguna no deja ver su nombre. */
function escritas(codigo: string, python: boolean) {
  const grupos: { sangria: number; nombre: string }[] = []
  const vistas = codigo.split("\n").flatMap((linea) => {
    if (!linea.trim()) return []
    const sangria = linea.search(/\S/)
    while (grupos.length && grupos.at(-1)!.sangria >= sangria) grupos.pop()
    const halladas = python
      ? [...linea.matchAll(/^\s*(?:(class)|(?:async\s+)?def)\s+(\w+)/g)].flatMap((m) =>
          m[1] || m[2]!.startsWith("test") ? [{ grupo: !!m[1], nombre: m[2]! }] : [],
        )
      : [
          ...linea.matchAll(
            /(?<![.\w$])(?:(describe|suite|context)|test|it)(?:\.\w+)*\s*(?:\([^()]*\)\s*)?\(\s*(["'`])((?:\\.|(?!\2).)*)\2|\bfunc(?:tion)?\s+([Tt]est\w*)/g,
          ),
        ].map((m) => ({ grupo: !!m[1], nombre: m[3] ?? m[4]! }))
    return halladas.flatMap(({ grupo, nombre }) => {
      const camino = [...grupos.map((g) => g.nombre), nombre]
      if (!grupo) return [camino]
      grupos.push({ sangria, nombre })
      return []
    })
  })
  const llamadas = python ? 0 : (codigo.match(/(?<![.\w$])(?:test|it)(?:\.\w+)*\s*\(/g)?.length ?? 0)
  return vistas.length && vistas.length >= llamadas ? vistas : undefined
}

/** Solo palabras unidas con `and`, `or` y `not`; el resto de la sintaxis no se sigue. */
const porPalabras = (expresion: string, nombres: readonly string[]) =>
  /^[\w\s.-]+$/.test(expresion) &&
  expresion.split(/\s+or\s+/).some((y) =>
    y.split(/\s+and\s+/).every((t) => {
      const palabra = t.trim().replace(/^not\s+/, "")
      const esta = nombres.some((n) => n.toLowerCase().includes(palabra.toLowerCase()))
      return !/\s/.test(palabra) && esta !== /^\s*not\s/.test(t)
    }),
  )

/** Una expresión regular que no sea un texto literal no se interpreta. Anclada, solo se sabe si la prueba no está dentro de un grupo. */
const porPatron = (patron: string, camino: readonly string[]) =>
  patron
    .replace(/^\/([\s\S]*)\/\w*$/, "$1")
    .split("|")
    .some((alternativa) => {
      const texto = alternativa.replace(/^\^|\$$/g, "")
      if (!texto || /[\\^$()[\]{}*+?]/.test(texto)) return false
      if (texto === alternativa) return camino.some((n) => n.includes(texto))
      const [nombre] = camino
      return (
        camino.length === 1 &&
        (alternativa.startsWith("^") ? nombre!.startsWith(texto) : nombre!.includes(texto)) &&
        (alternativa.endsWith("$") ? nombre!.endsWith(texto) : true)
      )
    })

/** Si los filtros por nombre dejan correr todas las pruebas escritas en `archivo`. Ante la duda, no. */
export function todas(
  filtros: readonly string[],
  codigo: string,
  archivo: string,
  cwd: string,
  python: boolean,
): boolean {
  if (!filtros.length) return true
  const pruebas = escritas(codigo, python)
  if (!pruebas) return false
  const nodos = filtros.filter((f) => python && f.includes("::")).map((f) => f.split("::"))
  const nombres = filtros.filter((f) => !python || !f.includes("::"))
  return pruebas.every(
    (camino) =>
      nombres.every((f) => (python ? porPalabras(f, [path.basename(archivo), ...camino]) : porPatron(f, camino))) &&
      (!nodos.length ||
        nodos.some(([ruta, ...nodo]) => path.resolve(cwd, ruta!) === archivo && nodo.every((n, i) => n === camino[i]))),
  )
}

export * as PruebasElegidas from "./pruebas-elegidas"
