import os from "node:os"
import path from "node:path"
import { CambioLogica } from "./cambio-logica"
import { junto, leer, MAX_CODIGO, PIEZAS } from "./lectura-programa"
import { VariedadCasos } from "./variedad-casos"

/** Archivo cuya lógica cambió, con los nombres propios que toca el cambio. */
export interface Cambiado {
  ruta: string
  nombres: string[]
}

export interface Programa {
  /** Código que se ejecutó, sin la línea de shell que lo lanzó. */
  codigo: string
  /** Carpeta desde la que resuelve sus importaciones relativas. */
  base: string
  python: boolean
  /** Carpeta que `python -m` pone en la ruta de importación: desde ella se resuelven los nombres completos. */
  desde?: string
}

const escapar = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const sinExtension = (archivo: string) => archivo.replace(/\.[^./\\]+$/, "")

/** `index`, `main` y similares no distinguen un archivo: vale su carpeta. */
export function modulo(archivo: string) {
  const base = sinExtension(path.basename(archivo))
  return /^(?:index|main|mod|lib|__init__|app)$/i.test(base) ? path.basename(path.dirname(archivo)) || base : base
}

export const dentro = (carpeta: string, archivo: string) => {
  const relativo = path.relative(carpeta, archivo)
  return !relativo.startsWith("..") && !path.isAbsolute(relativo)
}

/** Carpeta tras los `cd` que van delante en la misma orden. Sin definir si depende de una variable. */
export function carpetaEfectiva(inicial: string, previos: readonly string[]) {
  return previos.reduce<string | undefined>((actual, texto) => {
    const destino = /^\(?\s*(?:cd|pushd)\s+(?:--\s+)?(?:"([^"]*)"|'([^']*)'|(\S+))\s*$/.exec(texto)
    if (!destino) return actual
    const ruta = destino[1] ?? destino[2] ?? destino[3]!
    if (/[$`]|^-$/.test(ruta)) return undefined
    if (/^~(?=\/|$)/.test(ruta)) return path.join(os.homedir(), ruta.slice(1))
    return actual === undefined && !path.isAbsolute(ruta) ? undefined : path.resolve(actual ?? "/", ruta)
  }, inicial)
}

/** Programa escrito en la propia orden, con `-e`, `-c` o un documento en línea. */
export function enLinea(texto: string) {
  const documento = /<<-?\s*(["']?)(\w+)\1[^\n]*\n([\s\S]*)$/.exec(texto)
  if (documento) return documento[3]!.replace(new RegExp(`\\n[ \\t]*${documento[2]}\\s*$`), "")
  const argumento = /\s(?:-(?:pe|e|c|p|r)|--eval|--print|eval)[\s=]+(["'])([\s\S]*)\1/.exec(texto)
  if (!argumento) return
  return argumento[1] === '"' ? argumento[2]!.replace(/\\(["$`\\])/g, "$1") : argumento[2]!.replaceAll(`'\\''`, "'")
}

/** Sin textos ni comentarios: las palabras de un mensaje no son operaciones. */
export const limpio = (p: Programa) =>
  CambioLogica.limpiar(
    p.python
      ? // Lo que va entre llaves en una cadena con formato sí se calcula.
        p.codigo.replace(
          /\b[fF][rR]?(["'])((?:\\.|(?!\1)[^\\\n])*)\1/g,
          (_, __, dentro: string) =>
            '""' +
            [...dentro.matchAll(/\{([^{}]*)\}/g)].map((x) => `, ${x[1]!.replace(/[!:][^()[\]]*$/, "")}`).join(""),
        )
      : p.codigo,
    p.python ? "x.py" : "x.js",
  )

/** Comparar algo consigo mismo: `equal(X, X)`, `expect(X).toBe(X)`, `assert X == X`. No puede fallar, así que no compara nada. */
const CONSIGO = [
  /\b(?:assert|(?:\w+\.)?\w*(?:[eE]qual|Same)\w*)\(\s*(\S[^\n;]{0,200}?)\s*(?:,|===?)\s*\1(?=\s*[,)])/g,
  /\bexpect\(\s*(\S[^\n;]{0,200}?)\s*\)\s*\.(?:toBe|toEqual|toStrictEqual)\(\s*\1(?=\s*\))/g,
  /\bassert\s+(\S[^\n;]{0,200}?)\s*(?:==|\bis\b)\s*\1(?=\s*(?:$|[,;#]))/gm,
]
const IMPORTA =
  /\bimport\b(?:[^\n;(){}]|\{[^{}]*\})*?\bfrom\s*""|\b(?:const|let|var)\s+[^\n;=]+=\s*(?:await\s+)?(?:require|import)\s*\([^()\n]*\)|^\s*(?:import|from)\s[^\n;]*/gm
const cuadra = (texto: string) =>
  [...texto].reduce((n, c) => (n < 0 ? n : n + ("([{".includes(c) ? 1 : ")]}".includes(c) ? -1 : 0)), 0) === 0

const COMPARA = /\b(?:assert\w*|expect|throw|raise)\b/g
const borra = (texto: string) => texto.replace(COMPARA, (m) => " ".repeat(m.length))
const DADO = String.raw`\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)`
/** Un `catch` que solo imprime, sigue o no hace nada. Contar, guardar o salir con error deja decidir después. */
const CALLA = new RegExp(
  String.raw`\}\s*catch\s*(?:\([^()]*\)\s*)?\{(?:[\s;]|\bcontinue\b|\bbreak\b|\bconsole\.\w+${DADO})*\}`,
  "g",
)
const CALLA_PYTHON = new RegExp(String.raw`^(?:[\s;]|\bpass\b|\bcontinue\b|\bbreak\b|\bprint${DADO})*$`)
const ATRAPA = /^except\b\s*(?:$|.*\b(?:AssertionError|Exception|BaseException)\b)/
/** El cuerpo de una prueba corre después: el `try` que la declara no atrapa lo que falle dentro. */
const APLAZA = /\b(?:test|it|describe|suite)(?:\.\w+)*\s*\(/

const abertura = (texto: string, cierra: number) => {
  let hondo = 0
  for (let i = cierra; i >= 0; i--) {
    if (texto[i] === "}") hondo++
    if (texto[i] === "{" && --hondo === 0) return i
  }
  return -1
}

/** Sin las comparaciones cuyo fallo se atrapa y se calla: el programa termina bien también cuando no coinciden. */
function sinCalladas(codigo: string, python: boolean) {
  if (!python)
    return [...codigo.matchAll(CALLA)].reduce((texto, m) => {
      const abre = abertura(texto, m.index)
      const cuerpo = texto.slice(abre, m.index)
      if (abre < 0 || !/\btry\s*$/.test(texto.slice(0, abre)) || APLAZA.test(cuerpo)) return texto
      return texto.slice(0, abre) + borra(cuerpo) + texto.slice(m.index)
    }, codigo)
  const lineas = codigo.split("\n")
  const sangria = (i: number) => (lineas[i]!.trim() ? lineas[i]!.search(/\S/) : Infinity)
  const fin = (i: number) => {
    const sigue = lineas.findIndex((_, j) => j > i && sangria(j) <= sangria(i))
    return sigue < 0 ? lineas.length : sigue
  }
  const calladas = lineas.flatMap((linea, i) => {
    if (!/^\s*try\s*:/.test(linea)) return []
    const cierra = fin(i)
    // Manda el primer `except` que atrapa una comparación fallida.
    const ramas = [cierra]
    while (/^\s*except\b/.test(lineas[ramas.at(-1)!] ?? "")) ramas.push(fin(ramas.at(-1)!))
    const rama = ramas.slice(0, -1).findIndex((r) => ATRAPA.test(lineas[r]!.trim().replace(/:.*$/, "")))
    if (rama < 0) return []
    const hace = [lineas[ramas[rama]!]!.replace(/^[^:]*:/, ""), ...lineas.slice(ramas[rama]! + 1, ramas[rama + 1])]
    return CALLA_PYTHON.test(hace.join("\n")) ? [[i, cierra] as const] : []
  })
  return lineas.map((l, i) => (calladas.some(([de, a]) => i >= de && i < a) ? borra(l) : l)).join("\n")
}

/** Tras una salida directa del programa no llegaron a ejecutarse las comprobaciones siguientes. */
export function alcanzado(codigo: string, python: boolean): string {
  if (codigo.length > MAX_CODIGO || !/\b(?:exit|_exit|quit|SystemExit)\b/.test(codigo)) return codigo
  // El final de instrucción importa: en Python puede seguir una condición después de la llamada.
  const salida = python
    ? /(?:(?:sys\s*\.\s*exit|os\s*\.\s*_exit|exit|quit)\s*\(\s*(?:0|False|None)?\s*\)|raise\s+SystemExit(?:\s*\(\s*(?:0|False|None)?\s*\))?)(?=[ \t]*(?:;|#|\r?$))/my
    : /process\s*\.\s*exit\s*\(\s*0?\s*\)(?=[ \t]*(?:;|\/\/|\r?$))/my
  let restantes = 16
  let nivel = 0
  let enLinea = false
  // Recorrer el texto entero deja las cadenas multilínea, plantillas y comentarios en una sola pieza.
  for (const pieza of codigo.matchAll(PIEZAS(python))) {
    const p = pieza[0]
    if (p === "(" || p === "[" || p === "{") nivel++
    if (p === ")" || p === "]" || p === "}") nivel--
    if (nivel > 128 || nivel < 0) return codigo
    if (nivel) continue
    // En «if condición: acción(); sys.exit()» las dos instrucciones dependen del if.
    if (python && p[0] === "\n") enLinea = false
    if (python && p === ":") enLinea = true
    if (enLinea || !(python ? /^(?:sys|os|exit|quit|raise)$/.test(p) : p === "process")) continue
    salida.lastIndex = pieza.index
    const m = salida.exec(codigo)
    if (!m) continue
    if (restantes-- === 0) return codigo
    const ultima = leer({ codigo: codigo.slice(0, salida.lastIndex), python })?.hechas.at(-1)
    const sola = leer({ codigo: m[0], python })?.hechas[0]
    if (ultima && sola && !ultima.cuerpo.length && junto(ultima.nodos) === junto(sola.nodos))
      return codigo.slice(0, pieza.index)
  }
  return codigo
}

/** Solo llamadas directas a comparadores importados de Node. Una importación no acredita otras llamadas. */
function comparadores(p: Programa, codigo: string) {
  if (p.python || p.codigo.length > 32768 || !p.codigo.includes("assert") || !codigo.includes("import")) return p.codigo
  const importa =
    /(?:^|[;\n])\s*(import\s+(?:[\w$]+\s*,\s*)?\{([^{};"'`]+)\}\s+from\s*)["'](?:node:)?assert(?:\/strict)?["']/g
  const usados = codigo.replace(IMPORTA, "")
  let texto = p.codigo
  let restantes = 16
  for (const m of p.codigo.matchAll(importa)) {
    if (restantes <= 0) break
    restantes--
    if (!codigo.includes(m[1]! + '""')) continue
    const nombres = parejas(m[2]!)
    if (nombres.length > 16) continue
    for (const { propio, local } of nombres) {
      if (local.length > 128 || !/^(?:equal|strictEqual|deepEqual|deepStrictEqual)$/.test(propio)) continue
      const id = `(?<![\\p{L}\\p{N}_$.])${escapar(local)}(?![\\p{L}\\p{N}_$])`
      // Si el nombre se redefine, se pasa como valor o es un parámetro, no se sabe qué se invocó.
      if (new RegExp(`(?:\\bfunction|\\.)\\s+${id}|${id}(?!\\s*\\()`, "u").test(usados)) continue
      const llamada = new RegExp(`${id}\\s*\\(`, "gu")
      if (usados.search(llamada) >= 0) texto = texto.replace(llamada, `assert.${propio}(`)
    }
  }
  return texto
}

/** El programa sin las comparaciones que no pueden hacerlo fallar. `codigo` es el mismo programa ya limpio. */
export function exigible(p: Programa, codigo = limpio(p)) {
  // Se mira con los textos puestos: dos llamadas con textos distintos no son la misma.
  const crudo = CONSIGO.reduce(
    (texto, forma) =>
      texto.replace(forma, (todo, x: string) => (cuadra(x) && !/^\w*(?:\.\w*)?not/i.test(todo) ? "(0" : todo)),
    comparadores(p, codigo),
  )
  const exige = sinCalladas(crudo === p.codigo ? codigo : limpio({ ...p, codigo: crudo }), p.python)
  // Lo que queda en la importación es el nombre de la herramienta, no una comparación.
  return exige.replace(IMPORTA, "")
}

/** Nombres de `a, { b, c as d }`, `{ a: b }`, `* as x` o `a as b`: el local y el que tiene en su archivo. */
const parejas = (enlace: string) =>
  enlace
    .replace(/[{}()]/g, ",")
    .split(",")
    .flatMap((x) => {
      const local = /([\p{L}_$][\p{L}\p{N}_$]*)\s*(?:=.*)?$/u.exec(x.trim())?.[1]
      if (!local) return []
      return [{ local, propio: /^([\p{L}_$][\p{L}\p{N}_$]*)\s*(?::|\s+as\s)/u.exec(x.trim())?.[1] ?? local }]
    })

interface Enlace {
  origen: string
  nombres: string[]
  parejas: { local: string; propio: string }[]
  python: boolean
}

function enlaces(p: Programa): Enlace[] {
  const enlace = (origen: string, texto: string, python: boolean): Enlace => {
    const vistas = parejas(texto)
    return { origen, nombres: vistas.map((x) => x.local), parejas: vistas, python }
  }
  if (p.python)
    return [
      ...[...p.codigo.matchAll(/(?:^|[\n;])\s*from\s+([\w.]+)\s+import\s+(\([^)]*\)|[^\n;]+)/g)].map((m) =>
        enlace(m[1]!, m[2]!, true),
      ),
      ...[...p.codigo.matchAll(/(?:^|[\n;])\s*import\s+([^\n;]+)/g)].flatMap((m) =>
        m[1]!.split(",").map((x) => {
          const [origen, alias] = x.trim().split(/\s+as\s+/)
          return { origen: origen!, nombres: [alias ?? origen!], parejas: [], python: true }
        }),
      ),
    ]
  return [
    ...[...p.codigo.matchAll(/\bimport\s+([^;"'()]+?)\s+from\s*["'`]([^"'`]+)["'`]/g)].map((m) => [m[2]!, m[1]!]),
    ...[
      ...p.codigo.matchAll(
        /\b(?:const|let|var)\s+([\w$]+|\{[^}]*\})\s*=\s*\(?\s*(?:await\s+)?(?:require|import)\s*\(\s*["'`]([^"'`]+)["'`]/g,
      ),
    ].map((m) => [m[2]!, m[1]!]),
    ...[
      ...p.codigo.matchAll(
        /\bimport\s*\(\s*["'`]([^"'`]+)["'`]\s*\)\s*\.then\s*\(\s*(?:async\s*)?(?:\(\s*)?([\w$]+|\{[^}]*\})/g,
      ),
    ].map((m) => [m[1]!, m[2]!]),
  ].map(([origen, texto]) => enlace(origen!, texto!, false))
}

/** `copia`: se llama igual que un archivo cambiado, pero está en otra carpeta. */
function destino(e: Enlace, p: Programa, cambiados: readonly Cambiado[]): Cambiado | "copia" | undefined {
  if (e.python) {
    const partes = e.origen.replace(/^\.+/, "").split(".").join("/")
    const mismo = cambiados.filter((c) =>
      [sinExtension(c.ruta), path.dirname(c.ruta)].some((r) => r.replaceAll("\\", "/").endsWith("/" + partes)),
    )
    if (!partes || !mismo.length) return
    return (
      mismo.find(
        (c) =>
          dentro(p.base, c.ruta) ||
          // El nombre completo, desde esa carpeta, es justo el archivo cambiado: ni otro que acabe igual ni su paquete.
          (p.desde !== undefined && !e.origen.startsWith(".") && sinExtension(c.ruta) === path.join(p.desde, partes)) ||
          (/\bsys\.path\b/.test(p.codigo) && p.codigo.includes(path.dirname(c.ruta))),
      ) ?? "copia"
    )
  }
  const origen = e.origen.replace(/^file:\/\//, "").replace(/[?#].*$/, "")
  if (/^\.{0,2}[\\/]|^\.{1,2}$|^[A-Za-z]:[\\/]/.test(origen)) {
    const ruta = path.resolve(p.base, origen)
    const exacto = cambiados.find(
      (c) =>
        c.ruta === ruta ||
        sinExtension(c.ruta) === ruta ||
        sinExtension(c.ruta) === sinExtension(ruta) ||
        sinExtension(c.ruta) === path.join(ruta, "index"),
    )
    return exacto ?? (cambiados.some((c) => modulo(c.ruta) === modulo(ruta)) ? "copia" : undefined)
  }
  // Un alias o un paquete del propio proyecto se reconoce por el final de la ruta.
  return cambiados.find((c) => modulo(c.ruta) === sinExtension(path.posix.basename(origen)))
}

const redefine = (codigo: string, nombre: string) =>
  new RegExp(
    `\\b(?:function\\*?|def|fn|func|class)\\s+${escapar(nombre)}\\b|\\b(?:const|let|var)\\s+${escapar(nombre)}\\s*=\\s*(?:async\\s*)?(?:function\\b|[\\w$]+\\s*=>|\\([^()]*\\)\\s*=>)|(?:^|[\\n;])\\s*${escapar(nombre)}\\s*=\\s*lambda\\b`,
  ).test(codigo)

/** Archivos cambiados cuya lógica llama el programa. Cargar el módulo, nombrarlo o redefinir la función no es llamarla. */
export function ejerce(p: Programa, cambiados: readonly Cambiado[], proyecto: boolean, codigo = limpio(p)): string[] {
  const usados = codigo
    .replace(/^\s*(?:import\b[^\n;]*?\bfrom\b|from\s+\S+\s+import\b)[^\n;]*/gm, "")
    .replace(/\b(?:async\s+)?(?:function\*?|def|fn|func)\s+[\p{L}_$][\p{L}\p{N}_$]*\s*\(/gu, "(")
  const llama = (nombre: string) =>
    new RegExp(
      `(?<![\\p{L}\\p{N}_$])${escapar(nombre)}(?:\\s*\\??\\.\\s*[\\p{L}_$][\\p{L}\\p{N}_$]*|::\\w+)*\\s*!?\\(`,
      "u",
    ).test(usados)
  const define = (nombre: string) => redefine(codigo, nombre)
  const vistos = enlaces(p).map((e) => ({ ...e, destino: destino(e, p, cambiados) }))
  const ajenos = new Set(vistos.flatMap((e) => (e.destino === "copia" ? e.nombres : [])))
  return cambiados.flatMap((c) => {
    const directos = vistos.flatMap((e) => (e.destino === c ? e.nombres : []))
    const inmediata = [
      ...p.codigo.matchAll(/\b(?:require|import)\s*\(\s*["'`]([^"'`]+)["'`]\s*\)\s*\)?((?:\.[\w$]+)*)\s*\(/g),
    ].some(
      (m) =>
        !/^\.(?:then|catch|finally)$/.test(m[2]!) &&
        destino({ origen: m[1]!, nombres: [], parejas: [], python: false }, p, cambiados) === c,
    )
    // Sin una importación a la vista (una prueba ampliada, otro lenguaje) vale el nombre de lo que cambió, dentro del proyecto.
    const sueltos = proyecto ? c.nombres.filter((n) => !ajenos.has(n) && !define(n)) : []
    return inmediata || [...directos, ...sueltos].some(llama) ? [c.ruta] : []
  })
}

/** Funciones de `objetivo` que llama el programa: con qué nombre y cuál es el propio. */
export function llamadas(p: Programa, objetivo: Cambiado, cambiados: readonly Cambiado[], proyecto: boolean) {
  const vistos = enlaces(p).map((e) => ({ ...e, destino: destino(e, p, cambiados) }))
  const importados = vistos.flatMap((e) => (e.destino === objetivo ? e.parejas : []))
  const ajenos = new Set(vistos.flatMap((e) => (e.destino === objetivo ? [] : e.nombres)))
  const codigo = limpio(p)
  const llamados = [
    ...importados,
    ...(proyecto ? objetivo.nombres : [])
      .filter((n) => !importados.some((i) => i.local === n) && !ajenos.has(n) && !redefine(codigo, n))
      .map((n) => ({ local: n, propio: n })),
  ].filter(({ local }) => new RegExp(`(?<![\\p{L}\\p{N}_$])${escapar(local)}\\s*\\(`, "u").test(codigo))
  // Si se sabe qué función cambió, las demás del mismo archivo no cuentan.
  const tocados = llamados.filter((n) => objetivo.nombres.includes(n.propio))
  return tocados.length ? tocados : llamados
}

/** Con qué valores llama el programa a lo que cambió en `objetivo`. Sin definir cuando no se ve ninguna llamada directa. */
export function observar(p: Programa, objetivo: Cambiado, cambiados: readonly Cambiado[], proyecto: boolean) {
  return VariedadCasos.observar(
    p.codigo,
    llamadas(p, objetivo, cambiados, proyecto),
    (texto) => limpio({ ...p, codigo: texto }),
    p.python,
  )
}

/** Qué demuestra por sí solo un programa sobre lo que cambió. */
export function combina(p: Programa, cambiados: readonly Cambiado[], proyecto: boolean, casos = 8) {
  const vistas = cambiados.flatMap((c) => observar(p, c, cambiados, proyecto) ?? [])
  return vistas.length
    ? VariedadCasos.veredicto(
        vistas.flatMap((v) => v.llamadas),
        casos,
      )
    : undefined
}

export * as ProgramaComprobacion from "./programa-comprobacion"
