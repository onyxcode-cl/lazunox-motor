import path from "node:path"
import { GuionPendiente } from "./guion-pendiente"
import {
  type Grupo,
  type Instruccion,
  type Nodo,
  cuerpoDe,
  esGrupo,
  junto,
  lados,
  leer,
  literal,
  llano,
  MAX_CODIGO,
  NOMBRE,
  plano,
  TEXTO,
} from "./lectura-programa"
import { ProgramaComprobacion } from "./programa-comprobacion"

/** Bibliotecas de cálculo que puede usar una referencia. Cualquier otra importación se trata como producto. */
const CALCULA = /^(?:math|decimal|fractions|itertools|functools)$/
/** Terminan bien sin comparar, aplazan el cuerpo o cambian lo que significa un nombre. */
const IMPIDE =
  /^(?:yield|await|async|class|def|global|nonlocal|exit|quit|SystemExit|eval|exec|globals|locals|vars|setattr|__\w+__)$/
const RANGO = /^for (\w+) in range \( (?:(- )?(\d+) , )?(\d+)(?: , [1-9]\d*)? \) :$/
const PRINCIPAL = /^if __name__ == ["']__main__["'] :$/

/** Formas de lanzar el archivo que ejecutan todas sus comparaciones. */
export interface Modos {
  pytest: boolean
  directo: boolean
}

/**
 * Un guion nuevo de Python cuya función auxiliar solo da el valor esperado. Se lee entero con una gramática cerrada: importaciones,
 * constantes literales, funciones y las llamadas que las lanzan. Todo lo que no encaja conserva el archivo como producto sin comprobar.
 */
export function modos(p: {
  archivo: string
  codigo: string
  objetivos: readonly ProgramaComprobacion.Cambiado[]
  /** Texto de los demás archivos del pedido. Si alguno usa este, su cálculo no es solo una referencia. */
  otros: readonly string[]
  nombra: (texto: string, nombre: string) => boolean
}): Modos | undefined {
  // El lector asigna a otro bloque lo que sigue a «;» o a una línea partida.
  if (!p.archivo.endsWith(".py") || p.codigo.length > MAX_CODIGO || /;|\\\r?\n/.test(p.codigo)) return
  const propio = path.basename(p.archivo, ".py")
  if (p.otros.some((texto) => GuionPendiente.BUSCA.test(texto) || p.nombra(texto, propio))) return
  const programa = { codigo: p.codigo, base: path.dirname(p.archivo), python: true }
  const lectura = leer(programa)
  if (!lectura) return

  // Sin nombres propios, el lector devuelve todas las funciones importadas que se llaman.
  const objetivos = p.objetivos.map((o) => ({ ...o, nombres: [] }))
  const contrastables = new Set(
    objetivos.flatMap((o) => ProgramaComprobacion.llamadas(programa, o, objetivos, false).map((f) => f.local)),
  )
  const importados = [...lectura.carga].map((x) => {
    const partes = x.split(" ")
    return { partes, modulo: partes.at(-1) || partes[0]!, local: partes.at(-2)! }
  })
  const ajenos = new Set(
    importados.flatMap((x) => (CALCULA.test(x.modulo) && !contrastables.has(x.local) ? [] : x.partes)),
  )
  const funciones = new Map<string, Instruccion>()
  const constantes = new Map<string, readonly Nodo[]>()
  const definidos = ["range", ...importados.map((x) => x.local)]
  const alCargar = new Set<string>()
  const alLanzar = new Set<string>()
  const llamada = (i: Instruccion) =>
    i.nodos.length === 2 && !i.cuerpo.length && esGrupo(i.nodos[1], "(") && !i.nodos[1].nodos.length
      ? String(i.nodos[0])
      : undefined
  for (const i of lectura.hechas) {
    const [primero, segundo] = i.nodos
    if (primero === "def" && typeof segundo === "string") {
      funciones.set(segundo, i)
      definidos.push(segundo)
      continue
    }
    if (documenta(i)) continue
    if (typeof primero === "string" && /^[A-Z][A-Z\d_]*$/.test(primero) && segundo === "=") {
      if (i.cuerpo.length || !literal(i.nodos.slice(2))) return
      constantes.set(primero, i.nodos.slice(2))
      definidos.push(primero)
      continue
    }
    const directa = llamada(i)
    if (directa) {
      alCargar.add(directa)
      continue
    }
    if (!PRINCIPAL.test(junto(i.nodos))) return
    for (const j of i.cuerpo) {
      const lanzada = llamada(j)
      if (!lanzada) return
      alLanzar.add(lanzada)
    }
  }
  // Un nombre repetido puede sustituir al producto o a la referencia.
  if (!contrastables.size || new Set(definidos).size !== definidos.length) return

  const usadas = new Set<string>()
  const conParametros = (i: Instruccion) => esGrupo(i.nodos[2], "(") && i.nodos[2].nodos.length > 0
  const auxiliares = new Set([...funciones].flatMap(([nombre, i]) => (conParametros(i) ? [nombre] : [])))
  const comparadoras = [...funciones.keys()].filter((nombre) => !auxiliares.has(nombre))
  const reservados = new Set(definidos)
  if (
    !comparadoras.length ||
    !comparadoras.every((nombre) =>
      compara(cuerpoDe(funciones.get(nombre)!, true), {
        ajenos,
        contrastables,
        auxiliares,
        constantes,
        reservados,
        usadas,
      }),
    )
  )
    return
  // Cada auxiliar da el valor esperado de alguna comparación, sin apoyarse en el producto ni en otras funciones.
  for (const nombre of auxiliares) {
    const texto = llano(funciones.get(nombre)!).slice(2)
    if (!usadas.has(nombre) || texto.some((x) => IMPIDE.test(x) || ajenos.has(x) || (x !== nombre && funciones.has(x))))
      return
  }
  if ([...alCargar, ...alLanzar].some((nombre) => !comparadoras.includes(nombre))) return
  return {
    pytest: comparadoras.every((nombre) => nombre.startsWith("test") || alCargar.has(nombre)),
    directo: comparadoras.every((nombre) => alCargar.has(nombre) || alLanzar.has(nombre)),
  }
}

const documenta = (i: Instruccion) =>
  i.nodos.length === 1 && !i.cuerpo.length && typeof i.nodos[0] === "string" && TEXTO.test(i.nodos[0])

interface Contexto {
  ajenos: ReadonlySet<string>
  contrastables: ReadonlySet<string>
  auxiliares: ReadonlySet<string>
  constantes: ReadonlyMap<string, readonly Nodo[]>
  reservados: ReadonlySet<string>
  /** Auxiliares que dieron el valor esperado. Se rellena al leer. */
  usadas: Set<string>
}

/**
 * El cuerpo solo tiene recorridos con algún elemento, asignaciones únicas y aserciones que siempre se alcanzan. Cada una iguala una llamada
 * a lo importado con un valor que no sale del producto y que depende de los mismos datos.
 */
function compara(cuerpo: readonly Instruccion[], c: Contexto) {
  const indices = new Set<string>()
  const valores = new Map<string, readonly Nodo[]>()
  const impuros = new Set<string>()
  let comparadas = 0
  const libre = (nombre: unknown): nombre is string =>
    typeof nombre === "string" && NOMBRE.test(nombre) && !c.reservados.has(nombre) && !valores.has(nombre)
  const recorre = (i: Instruccion) => {
    const rango = RANGO.exec(junto(i.nodos.slice(0, i.nodos.indexOf(":") + 1)))
    if (rango) {
      const inicio = Number(rango[3] ?? 0) * (rango[2] ? -1 : 1)
      if (!libre(rango[1]) || Number(rango[4]) <= inicio) return false
      indices.add(rango[1])
      return true
    }
    const en = i.nodos.indexOf("in")
    const nombres = i.nodos.slice(1, en).filter((x) => x !== ",")
    if (en < 2 || i.nodos[en + 2] !== ":" || !nombres.every(libre)) return false
    const lista = i.nodos[en + 1]
    const datos = typeof lista === "string" ? c.constantes.get(lista) : lista && [lista]
    if (datos?.length !== 1 || !esGrupo(datos[0]) || !datos[0].nodos.length || !literal(datos)) return false
    for (const nombre of nombres) indices.add(nombre)
    return true
  }
  const asigna = (i: Instruccion) => {
    const [nombre, signo, ...valor] = i.nodos
    // Un contador de casos no interviene en lo que se compara.
    if (signo === "+=") return valores.has(String(nombre)) && valor.length === 1 && /^\d+$/.test(String(valor[0]))
    if (signo !== "=" || i.cuerpo.length || !valor.length || !libre(nombre) || indices.has(nombre)) return false
    const texto = plano(valor)
    if (texto.some((x) => IMPIDE.test(x))) return false
    if (texto.some((x) => c.ajenos.has(x) || impuros.has(x))) impuros.add(nombre)
    valores.set(nombre, valor)
    return true
  }
  const contrasta = (i: Instruccion) => {
    const pares = lados(i.nodos, true)?.map((l) => (l.length === 1 && valores.get(String(l[0]))) || l)
    if (!pares || i.cuerpo.length) return false
    const deProducto = (l: readonly Nodo[]): l is [string, Grupo] =>
      l.length === 2 && c.contrastables.has(String(l[0])) && esGrupo(l[1], "(")
    const llamada = pares.find(deProducto)
    const referencia = pares.find((l) => l !== llamada)
    if (!llamada || !referencia) return false
    const esperado = plano(referencia)
    const datos = plano(llamada[1].nodos).filter((x) => NOMBRE.test(x))
    if ([...datos, ...esperado].some((x) => c.ajenos.has(x) || impuros.has(x) || IMPIDE.test(x))) return false
    // Una referencia que no usa los mismos datos no dice si el producto los calcula bien.
    if (datos.some((x) => c.auxiliares.has(x) || !esperado.includes(x))) return false
    for (const x of esperado) if (c.auxiliares.has(x)) c.usadas.add(x)
    comparadas++
    return true
  }
  const bloque = (is: readonly Instruccion[]): boolean =>
    is.every((i) => {
      if (documenta(i)) return true
      if (i.nodos[0] === "for") return recorre(i) && bloque(cuerpoDe(i, true))
      return i.nodos[0] === "assert" ? contrasta(i) : asigna(i)
    })
  return bloque(cuerpo) && comparadas > 0
}

export * as VerificadorNuevo from "./verificador-nuevo"
