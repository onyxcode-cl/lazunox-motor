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
    // Un filtro vacío elige todas. En algunos corredores `-t` es un tiempo.
    const tiempo = palabras.some((p) => /^(?:\S*[\\/])?_?mocha$/.test(p)) ? /^\d+(?:\.\d+)?(?:ms|s|m|h)?$/ : /^\d+$/
    return !valor || tiempo.test(valor) ? [] : [valor]
  })
}

/** Si los filtros de `ahora` eligen, al menos, todo lo que elegían los de `antes`: los mismos, o con más alternativas. */
export function abarcan(ahora: readonly string[], antes: readonly string[]) {
  const partes = (filtros: readonly string[]) => ({
    nodos: filtros.filter((f) => f.includes("::")),
    nombres: filtros.filter((f) => !f.includes("::")),
  })
  const [n, v] = [partes(ahora), partes(antes)]
  // Solo textos sueltos unidos con `or` o `|`: de otra expresión no se sabe si contiene a la primera.
  const alternativas = (filtro: string) => {
    const vistas = filtro.split(/\s+or\s+|\|/)
    return vistas.every((a) => /^[\p{L}\p{N}_ -]+$/u.test(a) && !/^\s*not\s|\sand\s/.test(a)) ? vistas : [filtro]
  }
  const nombres =
    n.nombres.join("\n") === v.nombres.join("\n") ||
    (n.nombres.length === 1 &&
      v.nombres.length === 1 &&
      alternativas(v.nombres[0]!).every((a) => alternativas(n.nombres[0]!).includes(a)))
  const nodos = !n.nodos.length || (v.nodos.length > 0 && v.nodos.every((x) => n.nodos.includes(x)))
  return (!n.nombres.length || nombres) && nodos
}

const ABRE = String.raw`(?<![.\w$])(?:describe|suite|context|test|it)(?:\.\w+)*\s*(?:\(\)\s*)?\(`
/** Los casos de `each([…])` fuera, y el título en la línea que abre la prueba. */
const enUnaLinea = (codigo: string) =>
  codigo
    .replace(/(\.each\s*\()\s*\[[^()`]*\]\s*,?\s*(?=\)\s*\()/g, "$1")
    .replace(new RegExp(String.raw`(${ABRE})\s+(?=["'\`])`, "g"), "$1")

/** Pruebas escritas en el código, cada una con los grupos que la contienen por delante. `undefined` si alguna no deja ver su nombre. */
function escritas(crudo: string, python: boolean) {
  const codigo = python ? crudo : enUnaLinea(crudo)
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

/**
 * Si consta que una palabra negada no está en el archivo. No basta con mirar los nombres: en pytest también cuentan las marcas y los
 * parámetros, y si el archivo no se escribió entero en el pedido pueden estar en lo que no se ve.
 */
function ausente(palabra: string, { filtros, codigo, archivo, entero }: Filtrada) {
  // Cada palabra negada recorre el archivo: una expresión enorme no se comprueba.
  if (!entero || filtros.join(" ").length > 500) return false
  // El nombre de un caso puede llevar un número que no está escrito.
  if (/[\d-]/.test(palabra) && /\bdef\s+test\w*\(\s*(?!self\s*(?:,\s*)?\))[^)\s]|parametri[sz]e/.test(codigo))
    return false
  return !`${archivo}\n${codigo}`.toLowerCase().includes(palabra.toLowerCase())
}

/** Solo palabras unidas con `and`, `or` y `not`; el resto de la sintaxis no se sigue. */
const porPalabras = (expresion: string, nombres: readonly string[], falta: (palabra: string) => boolean) =>
  /^[\w\s.-]+$/.test(expresion) &&
  expresion.split(/\s+or\s+/).some((y) =>
    y.split(/\s+and\s+/).every((t) => {
      const palabra = t.trim().replace(/^not\s+/, "")
      const esta = nombres.some((n) => n.toLowerCase().includes(palabra.toLowerCase()))
      if (/\s/.test(palabra)) return false
      return /^\s*not\s/.test(t) ? !esta && falta(palabra) : esta
    }),
  )

/** `-k` de unittest es un texto literal dentro de `módulo.Clase.prueba`, con sus mayúsculas: no une palabras ni las niega. */
const porTexto = (texto: string, archivo: string, camino: readonly string[]) =>
  [path.basename(archivo, ".py"), ...camino].join(".").includes(texto)

/** Una expresión regular que no sea un texto literal no se interpreta. Anclada, solo se sabe si la prueba no está dentro de un grupo. */
const porPatron = (patron: string, camino: readonly string[], arriba: boolean) =>
  patron
    .replace(/^\/([\s\S]*)\/\w*$/, "$1")
    .split("|")
    .some((alternativa) => {
      const texto = alternativa.replace(/^\^|\$$/g, "")
      if (!texto || /[\\^$()[\]{}*+?]/.test(texto)) return false
      // El nombre completo de una prueba lleva delante los de sus grupos.
      if (texto === alternativa) return camino.join(" ").includes(texto)
      const [nombre] = camino
      return (
        camino.length === 1 &&
        (arriba || !alternativa.startsWith("^")) &&
        (alternativa.startsWith("^") ? nombre!.startsWith(texto) : nombre!.includes(texto)) &&
        (alternativa.endsWith("$") ? nombre!.endsWith(texto) : true)
      )
    })

/** Una orden que corre pruebas elegidas por nombre, y el archivo del pedido que se mira. */
export interface Filtrada {
  filtros: readonly string[]
  /** Lo escrito en el pedido dentro de `archivo`. */
  codigo: string
  /** El archivo se creó o se reescribió en el pedido: en `codigo` está todo lo que tiene. */
  entero: boolean
  archivo: string
  cwd: string
  python: boolean
  unittest: boolean
}

/** Si los filtros por nombre dejan correr todas las pruebas escritas en `archivo`. Ante la duda, no. */
export function todas(f: Filtrada): boolean {
  const { filtros, codigo, archivo, cwd, python, unittest } = f
  if (!filtros.length) return true
  const pruebas = escritas(codigo, python)
  if (!pruebas) return false
  const nodos = filtros.filter((f) => python && f.includes("::")).map((f) => f.split("::"))
  const nombres = filtros.filter((f) => !python || !f.includes("::"))
  const vistas = new Map<string, boolean>()
  const falta = (palabra: string) => {
    if (!vistas.has(palabra)) vistas.set(palabra, ausente(palabra, f))
    return vistas.get(palabra)!
  }
  // Una prueba con sangría añadida a un archivo que ya existía puede estar dentro de un grupo que no se ve.
  const arriba = f.entero || !/^[ \t]+(?:test|it|describe|suite|context)\b/m.test(codigo)
  const elige = (nombre: string, camino: readonly string[]) =>
    python
      ? porPalabras(nombre, [path.basename(archivo), ...camino], falta) &&
        (!unittest || porTexto(nombre, archivo, camino))
      : porPatron(nombre, camino, arriba)
  return pruebas.every(
    (camino) =>
      nombres.every((n) => elige(n, camino)) &&
      (!nodos.length ||
        nodos.some(([ruta, ...nodo]) => path.resolve(cwd, ruta!) === archivo && nodo.every((n, i) => n === camino[i]))),
  )
}

export * as PruebasElegidas from "./pruebas-elegidas"
