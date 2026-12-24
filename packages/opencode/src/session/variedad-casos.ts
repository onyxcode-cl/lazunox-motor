/**
 * Si un programa combina las entradas de la función que comprueba. Solo sintaxis, sin ejecutar nada: cuando una entrada viene de algo que no
 * se puede seguir (una función auxiliar, el azar, un archivo) no opina.
 *
 * `cruzada`: alguna llamada varía varias entradas a la vez.
 * `corta`: las varía, pero una de ellas solo toma los valores de una lista breve, o quedó fija en un número.
 * `sueltas`: se ve variar cada entrada por su lado, siempre con las demás fijas.
 */
export type Variedad = "cruzada" | "corta" | "sueltas"

/** Una lista escrita a mano con menos valores que estos no recorre una magnitud. */
const BREVE = 16
/** Un programa de comprobación cabe de sobra. Más allá no compensa analizarlo. */
const MAX_CODIGO = 30_000
const MAX_PASOS = 12

const NOMBRE = String.raw`[\p{L}_$][\p{L}\p{N}_$]*`
/** Sin las claves de un objeto ni las propiedades de otro valor. */
const IDENTIFICADOR = new RegExp(String.raw`(?<![\p{L}\p{N}_$.])(${NOMBRE})(?![\p{L}\p{N}_$]|\s*:(?!:))(\s*\()?`, "gu")
/** Convierten un valor sin aportar otro. */
const CONVIERTE =
  /^(?:String|Number|BigInt|Boolean|Math|Fraction|Decimal|int|float|str|bool|round|abs|len|new|true|false|null|undefined|None|True|False)$/
const NUMERO = /^-?[\d.][\d._]*n?$/

const escapar = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const CIERRA: Record<string, string> = { "(": ")", "[": "]", "{": "}" }

/** Texto desde `inicio`, justo tras abrir, hasta su cierre. */
function dentro(codigo: string, inicio: number) {
  let nivel = 1
  for (let i = inicio; i < codigo.length; i++) {
    if (codigo[i]! in CIERRA) nivel++
    else if (")]}".includes(codigo[i]!) && --nivel === 0) return codigo.slice(inicio, i)
  }
}

/** Separa por comas que no estén dentro de otro grupo. */
function trozos(texto: string) {
  const partes = [""]
  let nivel = 0
  for (const c of texto) {
    if (c in CIERRA) nivel++
    if (")]}".includes(c)) nivel--
    if (c === "," && nivel === 0) partes.push("")
    else partes[partes.length - 1] += c
  }
  return partes.map((p) => p.trim()).filter(Boolean)
}

/** Valores sueltos de un argumento, con las claves que llevan a cada uno. Los elementos de una lista comparten camino. */
function hojas(argumento: string, camino: string): { camino: string; valor: string }[] {
  const clave = new RegExp(String.raw`^(${NOMBRE}|"")\s*[:=](?![=:>])\s*`, "u").exec(argumento)
  const valor = argumento.slice(clave?.[0].length ?? 0).trim()
  const propio = clave ? `${camino}.${clave[1]}` : camino
  if (/^[[{]/.test(valor) && dentro(valor, 1)?.length === valor.length - 2)
    return trozos(valor.slice(1, -1)).flatMap((t) => hojas(t, propio))
  return [{ camino: propio, valor }]
}

/** Lo que calcula una plantilla de texto, como una suma: así no se confunde con el final de la instrucción. */
const plantillas = (codigo: string) =>
  codigo.replace(
    /`(?:\\.|[^`\\])*`/g,
    (t) => `(""${[...t.matchAll(/\$\{([^{}]*)\}/g)].map((m) => ` + (${m[1]})`).join("")})`,
  )

/** Expresión que empieza en `inicio`, hasta el final de la instrucción. */
function expresion(codigo: string, inicio: number) {
  let nivel = 0
  for (let i = inicio; i < codigo.length; i++) {
    const c = codigo[i]!
    if (c in CIERRA) nivel++
    if (")]}".includes(c) && --nivel < 0) return codigo.slice(inicio, i)
    if ((c === "\n" || c === ";") && nivel === 0) return codigo.slice(inicio, i)
  }
  return codigo.slice(inicio)
}

/** Cambia después de asignarse: un acumulador, un contador o una lista que crece. */
const muta = (codigo: string, nombre: string) =>
  new RegExp(
    String.raw`(?<![\p{L}\p{N}_$.])${escapar(nombre)}(?:\s*(?:\*\*|\/\/|[-+*/%])=|\+\+|--|\s*\[[^\]]*\]\s*=(?!=)|\s*\.\s*(?:push|append|extend|add|unshift|insert)\b)`,
    "u",
  ).test(codigo)

/** Cuántos valores toma una variable. `Infinity`: un recorrido, o algo que no se puede contar. */
function tamano(codigo: string, origen: string): number {
  const texto = origen.trim()
  const lista = /^[[(]/.test(texto) ? dentro(texto, 1) : undefined
  if (lista !== undefined && lista.length === texto.length - 2)
    return /\.\.\.|\*\w|\bfor\b/.test(lista) ? Infinity : trozos(lista).length
  if (!new RegExp(`^${NOMBRE}$`, "u").test(texto) || muta(codigo, texto)) return Infinity
  const definida = new RegExp(String.raw`(?<![\p{L}\p{N}_$.])${escapar(texto)}\s*=\s*(?=[[(])`, "u").exec(codigo)
  if (!definida) return Infinity
  const inicio = definida.index + definida[0].length
  const contenido = dentro(codigo, inicio + 1)
  // `[…].map(…)` o `[…] + otra` ya no es la lista escrita.
  if (contenido === undefined || /^\s*[.+*]/.test(codigo.slice(inicio + contenido.length + 2))) return Infinity
  return tamano(codigo, codigo[inicio] + contenido + CIERRA[codigo[inicio]!])
}

interface Recorrido {
  nombres: string[]
  /** Valores que toma. */
  cuantos: number
}

function recorridos(codigo: string): Recorrido[] {
  const de = (enlace: string, origen: string): Recorrido => ({
    nombres: [...enlace.matchAll(new RegExp(NOMBRE, "gu"))].map((m) => m[0]),
    cuantos: tamano(codigo, origen),
  })
  return [
    ...[
      ...codigo.matchAll(
        new RegExp(String.raw`\bfor\s*\(\s*(?:(?:let|var|int|const|auto|long)\s+)?(${NOMBRE})\s*=(?!=)`, "gu"),
      ),
    ].map((m) => ({ nombres: [m[1]!], cuantos: Infinity })),
    ...[
      ...codigo.matchAll(/\bfor\s*(?:await\s*)?\(\s*(?:const|let|var)\s+(\[[^\]]*\]|\{[^}]*\}|[^\s()]+)\s+of\s+/gu),
    ].map((m) => de(m[1]!, dentro(codigo, m.index + m[0].length) ?? "")),
    ...[
      ...codigo.matchAll(
        new RegExp(String.raw`\bfor[ \t]+(\(?${NOMBRE}(?:[ \t]*,[ \t]*${NOMBRE})*\)?)[ \t]+in[ \t]+(?=([^\n]*))`, "gu"),
      ),
    ].map((m) => {
      const grupo = /^[[(]/.test(m[2]!) ? dentro(m[2]!, 1) : undefined
      return de(m[1]!, grupo === undefined ? (/^[^\s:)\]]+/.exec(m[2]!)?.[0] ?? "") : m[2]!.slice(0, grupo.length + 2))
    }),
    // Solo cuenta la lista con nombre: la escrita delante del punto no se puede medir hacia atrás.
    ...[
      ...codigo.matchAll(
        new RegExp(
          String.raw`(?:(${NOMBRE})|[\])])\s*\.\s*(?:forEach|map|every|some|flatMap)\s*\(\s*(?:async\s*)?(?:\(\s*(\[[^\]]*\]|\{[^}]*\}|${NOMBRE})[^)]*\)|(${NOMBRE}))\s*=>`,
          "gu",
        ),
      ),
    ].map((m) => de(m[2] ?? m[3]!, m[1] ?? "")),
  ]
}

/** `funciones`: los nombres con que se llama a lo que cambió. `limpiar` quita textos y comentarios. */
export function variedad(
  crudo: string,
  funciones: readonly string[],
  limpiar: (codigo: string) => string,
): Variedad | undefined {
  if (crudo.length > MAX_CODIGO) return
  const codigo = limpiar(plantillas(crudo))
  const deBucle = new Map(recorridos(codigo).flatMap((r) => r.nombres.map((n) => [n, r] as const)))
  const asignadas = [
    ...codigo.matchAll(new RegExp(String.raw`(?:^|[\n;{(]|\b(?:const|let|var)\s)\s*(${NOMBRE})\s*=(?![=>])\s*`, "gu")),
  ].map((m) => [m[1]!, m.index + m[0].length] as const)
  const auxiliares = new Set(
    [
      ...codigo.matchAll(new RegExp(String.raw`\b(?:function\*?|def|func|fn)\s+(${NOMBRE})`, "gu")),
      ...codigo.matchAll(
        new RegExp(
          String.raw`(${NOMBRE})\s*=\s*(?:async\s*)?(?:function\b|lambda\b|${NOMBRE}\s*=>|\([^()]*\)\s*=>)`,
          "gu",
        ),
      ),
    ].map((m) => m[1]!),
  )
  const sabidos = new Map<string, Recorrido[] | undefined>()
  /** De qué recorridos depende una expresión. Sin definir si no se puede saber. */
  const origen = (texto: string, vistos: readonly string[]): Recorrido[] | undefined => {
    const usados = [...texto.matchAll(IDENTIFICADOR)]
      .map((m) => ({ nombre: m[1]!, llama: m[2] !== undefined }))
      .filter((u) => !CONVIERTE.test(u.nombre))
    const propias = usados.filter((u) => u.llama && auxiliares.has(u.nombre))
    const partes = usados
      .filter((u) => !propias.includes(u))
      .map(({ nombre, llama }): Recorrido[] | undefined => {
        const bucle = deBucle.get(nombre)
        if (bucle) return [bucle]
        if (llama || vistos.includes(nombre) || vistos.length > MAX_PASOS) return
        if (sabidos.has(nombre)) return sabidos.get(nombre)
        const valores = asignadas.filter(([n]) => n === nombre)
        const suyos =
          valores.length && !muta(codigo, nombre)
            ? valores.map(([, inicio]) => origen(expresion(codigo, inicio), [...vistos, nombre]))
            : [undefined]
        const suyo = suyos.every((s) => s !== undefined) ? [...new Set(suyos.flat())] : undefined
        sabidos.set(nombre, suyo)
        return suyo
      })
    if (!partes.every((p) => p !== undefined)) return
    const todos = partes.flat()
    // Una función propia sin nada que varíe puede devolver algo distinto en cada llamada.
    return propias.length && !todos.length ? undefined : todos
  }
  const vistas = funciones.flatMap((funcion): Variedad[] => {
    const casos = [
      ...codigo.matchAll(
        new RegExp(String.raw`(?<![\p{L}\p{N}_$])(?<!\b(?:def|function|func|fn)\s)${escapar(funcion)}\s*\(`, "gu"),
      ),
    ].flatMap((m) => {
      const argumentos = dentro(codigo, m.index + m[0].length)
      if (argumentos === undefined) return []
      return [
        trozos(argumentos)
          .flatMap((t, i) => hojas(t, String(i)))
          .map((h) => ({ ...h, de: origen(h.valor, []) })),
      ]
    })
    if (!casos.some((c) => c.length > 1) || casos.some((c) => c.some((h) => !h.de))) return []
    const varian = casos.map((c) => c.filter((h) => h.de!.length))
    const combinan = varian.filter((c) => c.length > 1)
    if (combinan.length)
      return [
        combinan.some((c) => c.filter((h) => h.de!.some((r) => r.cuantos >= BREVE)).length > 1) ? "cruzada" : "corta",
      ]
    if (new Set(varian.flatMap((c) => c.map((h) => h.camino))).size > 1) return ["sueltas"]
    // Se recorre una sola entrada: si otra es siempre un número fijo, quizá también debería variar.
    const recorren = casos.filter((_, i) => varian[i]!.length)
    return recorren.length && recorren.every((c) => c.some((h) => NUMERO.test(h.valor))) ? ["corta"] : []
  })
  if (vistas.includes("sueltas")) return "sueltas"
  return vistas.includes("corta") ? "corta" : vistas[0]
}

export * as VariedadCasos from "./variedad-casos"
