/** Qué cambió de verdad en el código, a partir del parche. Solo sintaxis: ni nombres del proyecto ni el idioma de la persona. */

import { FormulaRepartida } from "./formula-repartida"

/** `calculo`: multiplica, divide, reduce o redondea; falla solo con algunos valores. `decision`: condiciones, recorridos y transformaciones. */
export type Nivel = "calculo" | "decision"

const CODIGO =
  /\.(?:[cm]?[jt]s|[jt]sx|vue|svelte|py|rb|php|go|rs|java|kts?|swift|scala|cs|c|cc|cpp|h|hpp|dart|lua|r|jl|exs?)$/i
/** Aquí el código dibuja: solo cuenta si calcula, nunca por una condición de pantalla. */
const PANTALLA = /\.(?:[jt]sx|vue|svelte)$/i
const APARTE = /\.d\.[cm]?ts$|\.min\.|\.config\.|(?:^|\/)(?:node_modules|dist|build|vendor|generated|migrations)\//i
const PRUEBA =
  /(?:^|\/)(?:tests?|__tests__|specs?|e2e)\/|[._-](?:test|spec|e2e)\.[^./]+$|(?:^|\/)test_[^/]*$|_(?:test|spec)\.\w+$|Tests?\.(?:java|kt|cs|swift|scala)$/

const barras = (archivo: string) => archivo.replaceAll("\\", "/")
export const extensionDeCodigo = (archivo: string) => CODIGO.test(archivo)
export const esCodigo = (archivo: string) => extensionDeCodigo(archivo) && !APARTE.test(barras(archivo))
export const esPrueba = (archivo: string) => PRUEBA.test(barras(archivo))

const ALMOHADILLA = /\.(?:py|rb|php|r|jl|exs?)$/i
const TEXTOS = String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'`
const JS = new RegExp(
  String.raw`\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|\`(?:\\.|[^\`\\])*\`|${TEXTOS}|(?=\/)(?<=(?:^|[(,=:[!&|?{};\n])\s*)\/(?![*/\s])(?:\\.|\[(?:\\.|[^\]\n])*\]|[^/\\\n[])+\/[dgimsuvy]*`,
  "g",
)
const PY = new RegExp(String.raw`"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|#[^\n]*|${TEXTOS}`, "g")

/** Medida de pantalla: lo único de un texto que importa aquí. */
const UNIDAD = /(?:^["'`]|[\d}])(?:px|r?em|v[hw]|deg)\b/

/** Sin comentarios y con los textos vacíos. De una plantilla se conserva lo que calcula dentro. */
export function limpiar(codigo: string, archivo = "") {
  return codigo
    .replace(ALMOHADILLA.test(archivo) ? PY : JS, (m) => {
      if (m.startsWith("//") || m.startsWith("/*") || m.startsWith("#") || m.startsWith('"""') || m.startsWith("'''"))
        return " "
      const texto = UNIDAD.test(m) ? '"px"' : '""'
      if (m.startsWith("`")) return texto + [...m.matchAll(/\$\{([^{}]*)\}/g)].map((x) => `;${x[1]};`).join("")
      return m.startsWith("/") ? `RegExp(r${Buffer.from(m).toString("hex")})` : texto
    })
    .split("\n")
    .filter((l) => !/^\s*\*(?:\s|\/|$)/.test(l))
    .join("\n")
}

/** Tapa comentarios, textos y expresiones regulares sin mover nada de sitio: cada posición sigue siendo la del código original. */
export const enmascarar = (codigo: string, archivo = "") =>
  codigo.replace(ALMOHADILLA.test(archivo) ? PY : JS, (m) =>
    /^(?:#|\/[/*])/.test(m) || m.length < 2 ? m.replace(/[^\n]/g, " ") : `"${m.slice(1, -1).replace(/[^\n]/g, " ")}"`,
  )

/** Los paréntesis quedan: cambian la precedencia. En Python la sangría también es lógica. */
const compacta = (s: string, archivo: string) =>
  s
    .replace(/,(?=\s*[)\]}])/g, "")
    .replace(/\.py$/i.test(archivo) ? /(?<=\S)[^\S\n]+|;/g : /[\s;]/g, "")
    .replace(/\n\s*(?=\n|$)/g, "")

/** Líneas de código que cambiaron, sin formato, comentarios ni textos. Mover o reformatear no deja ninguna. */
export function lineas(parche: string, archivo: string): string[] {
  const lado = (signo: string) =>
    limpiar(
      parche
        .split("\n")
        .filter((l) => l.startsWith(signo) && !l.startsWith(signo.repeat(3)))
        .map((l) => l.slice(1))
        .join("\n"),
      archivo,
    )
  const [nuevo, viejo] = [lado("+"), lado("-")]
  if (compacta(nuevo, archivo) === compacta(viejo, archivo)) return []
  const quitar = (de: string, otro: string) => {
    const quedan = new Map<string, number>()
    for (const l of otro.split("\n")) quedan.set(compacta(l, archivo), (quedan.get(compacta(l, archivo)) ?? 0) + 1)
    return de.split("\n").filter((l) => {
      const clave = compacta(l, archivo)
      if (!clave || !/\w/.test(clave)) return false
      const n = quedan.get(clave) ?? 0
      quedan.set(clave, n - 1)
      return n <= 0
    })
  }
  return [...quitar(nuevo, viejo), ...quitar(viejo, nuevo)]
}

const DECLARA =
  /^\s*(?:import\b|from\s+\S+\s+import\b|export\s+(?:\*|\{[^}]*\})\s*from\b|package\b|use\s|using\s|#include|require\b|(?:export\s+)?(?:declare\s+)?(?:type|interface)\s+\w|console\.\w+\(|print(?:ln|f)?!?\(|echo\b)/
/** Marcas propias de un estilo o una animación. Un nombre como `width` o `duration` por sí solo puede ser un dato del negocio. */
const VISUAL = /\bstyles?\b\s*[.=:[]|\bclass(?:Name|List)\b|\bStyleSheet\b|\.(?:css|animate)\s*\(|\bgsap\b|"px"/
const PROPIEDAD_VISUAL =
  /^\s*(?:"")?(?:margin|padding|(?:min|max)?(?:width|height)|top|left|right|bottom|gap|opacity|transform|translate|rotate|scale|colou?r|background|font|border|duration|delay|zIndex|flex|grid|x|y)\w*\s*:/i
const OPERADOR = String.raw`(?:\*\*?|\/\/?|%)`
/** En estos lenguajes `*` también es un puntero: se exige el mismo espacio a ambos lados. */
const PUNTEROS = /\.(?:c|cc|cpp|h|hpp|go|rs)$/i
const REDUCE =
  /\b(?:round|floor|ceil|trunc|toFixed|float|parseFloat|Decimal|BigDecimal|BigInt|divmod|div|mod|sqrt|pow|f64|f32)\s*\(|\b(?:intdiv|quotient|remainder)\b/
const OPERA = new RegExp(String.raw`[\w)\]](?<!\b(?:function|yield))\s*${OPERADOR}\s*[\w($\-]|${OPERADOR}=`)
const OPERA_PUNTEROS = new RegExp(String.raw`[\w)\]](?:\s+${OPERADOR}\s+|${OPERADOR})[\w($\-]|${OPERADOR}=`)
const DECISION =
  /\b(?:if|elif|else|switch|case|match|when|unless|while|for|foreach|guard|until)\b|[=!]==?|<=|>=|&&|\|\||\?\?|\s[<>]\s|\?[^:.]+:|[+-]=|[\w)\]]\s*[+-]\s*[\w(]|\breturn\b.*[(\w]|=>|RegExp\(|\.\w+\(/

const calcula = (l: string, archivo: string) =>
  REDUCE.test(l) || (PUNTEROS.test(archivo) ? OPERA_PUNTEROS : OPERA).test(l)

export function nivel(cambiadas: readonly string[], archivo: string): Nivel | undefined {
  if (!esCodigo(archivo)) return
  const pantalla = PANTALLA.test(archivo)
  // En utilidades de consola, el valor que se imprime también puede ser el resultado del cálculo.
  if (cambiadas.some((l) => /^\s*print\(/.test(l) && calcula(l, archivo))) return "calculo"
  const utiles = cambiadas.filter((l) => !DECLARA.test(l) && !VISUAL.test(l) && !(pantalla && PROPIEDAD_VISUAL.test(l)))
  if (utiles.some((l) => calcula(l, archivo))) return "calculo"
  return !pantalla && utiles.some((l) => DECISION.test(l)) ? "decision" : undefined
}

/** Forma de una expresión sin los nombres: `Math.round(a.b * 2 / c)` y `round(x * 2 / y)` quedan iguales. */
const forma = (s: string) =>
  s
    .replace(/[A-Za-z_$][\w$]*(?:\s*\??\.\s*[A-Za-z_$][\w$]*|\s*\[[^\]]*\])*(\s*\()?/g, (m, llama) =>
      llama ? (/([\w$]+)\s*\($/.exec(m)?.[1] ?? "v").toLowerCase() + "(" : "v",
    )
    .replace(/[\s;]/g, "")
    // Un producto entre paréntesis al principio de la cuenta vale lo mismo sin ellos.
    .replace(/(?<![\w/%*-])\(([v\d.]+(?:\*[v\d.]+)+)\)/g, "$1")

/** En la comprobación, una variable del código puede ir con su valor escrito. */
const conNumeros = (expresion: string) =>
  expresion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/(?<![a-z])v(?![a-z(])/g, "(?:v|\\d[\\d.]*n?)")

/** Solo cifras y longitudes, como `100 * 10 ** decimales.length`: fija la escala y no lleva ninguna entrada. */
const escala = (expresion: string) =>
  !/[\p{L}_$]/u.test(
    expresion
      .replace(/\blen\(\s*[\w$.]+\s*\)|\b[\w$]+(?:\.[\w$]+)*\.length\b/g, "1")
      .replace(/\b(?:BigInt|Number|Math\.pow|int)\b/g, "")
      .replace(/(?<=\d)n\b/g, ""),
  )
const resultado = (l: string) => /(?:\breturn\b|=>|(?<![=!<>])=(?!=))\s*(.+)$/.exec(l)?.[1] ?? l

/**
 * Una fórmula corta, como `a * b // 3`, solo cuenta como repetida si es un valor completo de la comprobación, no el dato de otra
 * función. Sin ninguna cifra, su forma es demasiado común y además deben coincidir los nombres.
 */
function repiteCorta(formula: string, expresion: string, comprobacion: string) {
  if ((expresion.replace(/\/\/|\*\*/g, "/").match(/[*/%+-]/g)?.length ?? 0) < 2) return false
  const junta = (s: string) => s.replace(/[\s;]/g, "")
  const [lee, buscada] = /\d/.test(expresion)
    ? [forma, conNumeros(expresion)]
    : [junta, junta(formula).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")]
  const valor = new RegExp(`(?:^|[=,:>[{?]|(?<!\\w)\\(|(?:assert\\w*|equal)\\()${buscada}(?:$|[=!<),:\\]}?])`)
  return comprobacion
    .split(/[;\n]/)
    .some((l) => valor.test(lee(l.replace(/\b(?:return|assert|if|else|and|or)\b/g, ","))))
}

/** Cálculo cambiado cuya misma forma aparece en `comprobacion`: repetir la fórmula no es otra vía. */
export function copiada(cambiadas: readonly string[], comprobacion: string, archivo: string) {
  const limpia = limpiar(comprobacion, archivo)
  const otra = forma(limpia)
  const cuentas = cambiadas.filter((l) => calcula(l, archivo) && !DECLARA.test(l))
  const formulas = cuentas.filter((l) => !escala(resultado(l)))
  const buscadas = formulas.length ? formulas : cuentas
  const entera = buscadas.find((l) => {
    const formula = resultado(l)
    const expresion = forma(formula)
    // Sin una cifra ni dos operaciones, casi cualquier cálculo tiene la misma forma.
    const operaciones = expresion.match(/[*/%+-]|[a-z]\w*\(/g)?.length ?? 0
    if (operaciones < 2) return false
    return expresion.length >= 7
      ? new RegExp(conNumeros(expresion)).test(otra)
      : repiteCorta(formula, expresion, limpia)
  })
  if (entera !== undefined || !archivo.endsWith(".py")) return entera
  const repartida = FormulaRepartida.buscar(buscadas.map(resultado), comprobacion)
  return repartida === undefined ? undefined : buscadas.find((l) => resultado(l) === repartida)
}

export const copia = (cambiadas: readonly string[], comprobacion: string, archivo: string) =>
  copiada(cambiadas, comprobacion, archivo) !== undefined

/** Nombres propios que define o toca el parche, para reconocer una comprobación que los usa. */
export function simbolos(parche: string) {
  return new Set(
    [
      ...parche.matchAll(
        /\b(?:function\*?|def|fn|func|class|const|let|var|sub|defp?|static\s+\w+|public\s+\w+)\s+([A-Za-z_]\w{2,})/g,
      ),
    ].map((m) => m[1]!),
  )
}

export * as CambioLogica from "./cambio-logica"
