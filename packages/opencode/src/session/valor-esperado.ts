/**
 * Si la comprobación que pasó es la misma que falló, salvo por el valor que esperaba. Solo sintaxis, sin ejecutar nada.
 *
 * No dice cuál de las dos cuentas es la correcta: con el código mal y la cuenta amoldada los hechos son idénticos a los de un verificador mal
 * escrito y luego corregido. Solo sirve para no pedir que se repita algo que daría lo mismo, nunca para acreditar el cambio.
 *
 * Tiene que ser al menos tan estricta como la anterior: las mismas llamadas o más, comparadas igual, contra una cuenta que se calcula para
 * cada entrada. Un margen, un caso aparte, un tope, una tabla de valores o un número suelto dejan la respuesta en no.
 */

import {
  ASIGNA,
  AZAR,
  CIERRA,
  FIJO,
  MAX_CODIGO,
  NOMBRE,
  NUMERO,
  TEXTO,
  bloquesDe,
  cuerpoDe,
  esFuncion,
  esGrupo,
  junto,
  lados,
  leer,
  llano,
  locales,
  plano,
  soloMuestra,
  todas,
  trozos,
  valor,
} from "./lectura-programa"
import type { Instruccion, Nodo, Texto } from "./lectura-programa"
import { ProgramaAmpliado } from "./programa-ampliado"

const DECLARA = /^(?:export|async|const|let|var|function|def|class)$/
/** Aparta casos, pone topes o consulta valores escritos: así se puede copiar lo que ya daba el código. */
const APARTA = /^(?:\?\??|&&|\|\||if|else|and|or|not|[<>]=?|[=!]==?|!|~|&|\||min|max|sign|\[|\{)$/
/** Lo único a lo que puede llamar la cuenta: cualquier otra cosa podría ser el propio código. */
const CALCULA = /^(?:Math|Number|BigInt|int|float|round|abs|floor|ceil|trunc|Fraction|Decimal)$/

/** Los nombres que se leen, también dentro de un texto con formato. Sin propiedades ni claves de un objeto. */
const nombrados = (p: readonly string[]) =>
  p.flatMap((x, k) => {
    if (TEXTO.test(x)) return x.includes("{") ? (x.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu) ?? []) : []
    const clave = p[k + 1] === ":" && /^[{,]$/.test(p[k - 1] ?? "")
    return NOMBRE.test(x) && p[k - 1] !== "." && !clave ? [x] : []
  })

/** Qué nombres salen de la función que se comprueba, cuáles le entran y cuáles solo sirven para el valor esperado. */
function papeles(hechas: readonly Instruccion[], propias: ReadonlySet<string>, python: boolean) {
  const cabeceras: { nombres: string[]; sobre: readonly Nodo[] }[] = []
  /** Las instrucciones, fuera ya de los bucles y las pruebas con nombre que las envuelven. */
  const sueltas = (is: readonly Instruccion[]): Instruccion[] =>
    is.flatMap((i) => {
      const primero = String(i.nodos[0])
      if (/^(?:test|it|describe)$/.test(primero)) return i.nodos.flatMap(bloquesDe).flatMap(sueltas)
      if (primero !== "for") return [i]
      const h = i.nodos[1]
      const cabecera = python ? i.nodos.slice(1, i.nodos.indexOf(":")) : esGrupo(h, "(") ? h.nodos : []
      const corte = cabecera.findIndex((x) => /^(?:of|in|=)$/.test(String(x)))
      cabeceras.push({
        nombres: nombrados(plano(cabecera.slice(0, corte))).filter((x) => !DECLARA.test(x)),
        sobre: cabecera.slice(corte),
      })
      return sueltas(cuerpoDe(i, python))
    })
  const instrucciones = sueltas(hechas).map((i) => {
    const de = /^(?:const|let|var)$/.test(String(i.nodos[0])) ? 1 : 0
    const nombre = i.nodos[de]
    const define = !esFuncion(i) && i.nodos[de + 1] === "=" && typeof nombre === "string" && NOMBRE.test(nombre)
    return { i, p: llano(i), define: define ? { nombre, valor: plano(i.nodos.slice(de + 2)) } : undefined }
  })
  const mueven = new Set(cabeceras.flatMap((c) => c.nombres))
  const definidos = new Map<string, string[][]>()
  for (const { define } of instrucciones)
    if (define) definidos.set(define.nombre, [...(definidos.get(define.nombre) ?? []), define.valor])

  /** De cada nombre, los que se obtienen a partir de él. */
  const llevan = new Map<string, string[]>()
  const deriva = (de: readonly string[], a: readonly string[]) => {
    for (const x of new Set([...de, ...nombrados(de)])) {
      const previos = llevan.get(x)
      if (previos) previos.push(...a)
      else llevan.set(x, [...a])
    }
  }
  for (const c of cabeceras) deriva(plano(c.sobre), c.nombres)
  for (const { i, p, define } of instrucciones) {
    const nombre = define?.nombre ?? (esFuncion(i) ? p.find((x) => NOMBRE.test(x) && !DECLARA.test(x)) : undefined)
    if (nombre) deriva(define?.valor ?? p, [nombre])
  }
  const salen = new Set<string>()
  const cola = [...propias].flatMap((x) => llevan.get(x) ?? [])
  for (let x = cola.pop(); x !== undefined; x = cola.pop()) {
    if (salen.has(x) || propias.has(x)) continue
    salen.add(x)
    cola.push(...(llevan.get(x) ?? []))
  }

  /** Los nombres de los que depende una expresión, y las piezas con las que se calcula. */
  const fondo = (inicio: readonly string[]) => {
    const nombres = new Set<string>()
    const piezas = [inicio]
    const cola = nombrados(inicio)
    for (let x = cola.pop(); x !== undefined; x = cola.pop()) {
      if (nombres.has(x)) continue
      nombres.add(x)
      for (const p of definidos.get(x) ?? []) {
        piezas.push(p)
        cola.push(...nombrados(p))
      }
    }
    return { nombres, piezas }
  }
  /** El resultado de la función, llamada ahí mismo o guardado antes con un nombre. */
  const mira = (n: readonly Nodo[]) =>
    n.length === 1
      ? salen.has(String(n[0]))
      : (n.length === 2 || (n.length === 4 && n[1] === ".")) && propias.has(String(n.at(-2))) && esGrupo(n.at(-1), "(")
  const recibidos = (n: readonly Nodo[]): string[] =>
    n.flatMap((x, k) => {
      if (!esGrupo(x)) return []
      if (x.abre === "(" && propias.has(String(n[k - 1]))) return nombrados(plano(x.nodos))
      return x.bloque ? x.bloque.flatMap(deInstruccion) : recibidos(x.nodos)
    })
  const deInstruccion = (i: Instruccion): string[] => [...recibidos(i.nodos), ...i.cuerpo.flatMap(deInstruccion)]
  const entran = [
    ...cabeceras.flatMap((c) => recibidos(c.sobre)),
    ...instrucciones.flatMap(({ i }) => deInstruccion(i)),
  ]
  const recibe = fondo(entran).nombres
  /** Se calcula para cada entrada, con operaciones conocidas y sin preguntar al propio código. */
  const calcula = (n: readonly Nodo[]) => {
    const { nombres, piezas } = fondo(plano(n))
    return (
      !piezas.some((p) => p.some((x) => APARTA.test(x) || ASIGNA.test(x) || TEXTO.test(x) || AZAR.test(x))) &&
      [...nombres].some((x) => mueven.has(x) && recibe.has(x)) &&
      [...nombres].every(
        (x) => !salen.has(x) && !propias.has(x) && (mueven.has(x) || definidos.has(x) || CALCULA.test(x)),
      )
    )
  }

  /** Lo que se usa para algo más que dar un valor esperado. */
  const fuera = [...entran, ...salen, ...cabeceras.flatMap((c) => nombrados(plano(c.sobre)))]
  /** Con qué cuenta se iguala cada resultado guardado con un nombre. */
  const fijados = new Map<string, Set<string>>()
  for (const { i, p, define } of instrucciones) {
    if (define) continue
    const par = esFuncion(i) ? undefined : lados(i.nodos, python)
    const suyo = par?.length === 2 ? par.find(mira) : undefined
    fuera.push(...nombrados(suyo ? plano(suyo) : p))
    const otro = par?.find((x) => x !== suyo)
    if (suyo?.length !== 1 || !otro || !calcula(otro)) continue
    const nombre = String(suyo[0])
    fijados.set(nombre, (fijados.get(nombre) ?? new Set()).add(junto(otro)))
  }
  const ajenos = fondo(fuera).nombres
  return {
    salen,
    fijados,
    definidos,
    mira,
    calcula,
    soloEsperado: (x: string) => definidos.has(x) && !ajenos.has(x),
  }
}

/** Lo que exige un `assert` suelto, y lo que solo enseña si falla. */
const condicion = (n: readonly Nodo[], python: boolean) => {
  const ultimo = n.at(-1)
  if (python) return { delante: n.slice(0, 1), partes: trozos(n.slice(1)) }
  return { delante: n.slice(0, -1), partes: esGrupo(ultimo, "(") ? trozos(ultimo.nodos) : [] }
}

/** Solo una igualdad sustituida por una comparación vacía o con margen de una unidad.
 * No deducirlo de que falte una prueba de equivalencia. */
export function debilita(nuevo: Texto, viejo: Texto, funciones: readonly string[]): boolean {
  const python = nuevo.python
  if (!funciones.length || python !== viejo.python || nuevo.codigo === viejo.codigo) return false
  if (Math.max(nuevo.codigo.length, viejo.codigo.length) > MAX_CODIGO) return false
  const propias = new Set(funciones)
  // Solo una aserción, opcionalmente con una cuenta local, en el mismo recorrido sin ramas.
  const prueba = (texto: Texto) => {
    const leido = leer(texto)
    if (!leido) return
    let cuerpo: readonly Instruccion[] = leido.hechas
    const bucles: string[] = []
    while (cuerpo.length === 1 && cuerpo[0]!.nodos[0] === "for") {
      const i = cuerpo[0]!
      const fin = python ? i.nodos.indexOf(":") + 1 : 2
      if (!fin) return
      bucles.push(junto(i.nodos.slice(0, fin)))
      cuerpo = cuerpoDe(i, python)
    }
    const ultima = cuerpo.at(-1)
    if (!ultima || ultima.cuerpo.length || cuerpo.length > 2) return
    const asigna = cuerpo.length === 2 ? cuerpo[0] : undefined
    const n = asigna?.nodos ?? []
    const k = !python && /^(?:const|let|var)$/.test(String(n[0])) ? 1 : 0
    const nombre = n[k]
    if (asigna) {
      if (asigna.cuerpo.length || typeof nombre !== "string" || !NOMBRE.test(nombre)) return
      if (propias.has(nombre) || n[k + 1] !== "=" || !n[k + 2]) return
    }
    const expande = (lado: readonly Nodo[]) =>
      asigna && lado.length === 1 && lado[0] === nombre ? n.slice(k + 2) : lado
    return { carga: leido.carga, bucles, aserto: ultima.nodos, expande }
  }
  const a = prueba(nuevo)
  const b = prueba(viejo)
  if (!a || !b || JSON.stringify(a.bucles) !== JSON.stringify(b.bucles)) return false
  if (!b.carga.isSubsetOf(a.carga) || [...a.carga].some((x) => !b.carga.has(x) && !(python && x.trim() === "math")))
    return false
  const antes = lados(b.aserto, python)?.map(b.expande)
  if (antes?.length !== 2) return false
  // Dos llamadas con argumentos distintos o expresiones con efectos no son la misma observación.
  const indice = antes.findIndex((parte) => {
    const args = parte.at(-1)
    return (
      (parte.length === 2 || (parte.length === 4 && parte[1] === ".")) &&
      propias.has(String(parte.at(-2))) &&
      esGrupo(args, "(") &&
      trozos(args.nodos).every((p) => p.length === 1 && (NOMBRE.test(String(p[0])) || NUMERO.test(String(p[0]))))
    )
  })
  if (indice < 0 || plano(antes[1 - indice]!).some((x) => propias.has(x))) return false
  const llamada = junto(antes[indice]!)
  const referencia = junto(antes[1 - indice]!)
  const exacta = lados(a.aserto, python)
  if (exacta?.length === 2) return exacta.every((p) => junto(a.expande(p)) === llamada)
  const mismos = (x: readonly Nodo[], y: readonly Nodo[]) => {
    const izq = junto(a.expande(x))
    const der = junto(a.expande(y))
    return (izq === llamada && der === referencia) || (der === llamada && izq === referencia)
  }
  if (a.aserto[0] !== "assert") return false
  const c = condicion(a.aserto, python)
  if (!python && !["assert", "assert . ok"].includes(junto(c.delante))) return false
  const p = c.partes[0] ?? []
  // Una disyunción con verdadero deja pasar cualquier resultado. Solo si anula la misma igualdad.
  if (p.at(-2) === (python ? "or" : "||") && p.at(-1) === (python ? "True" : "true")) {
    const i = p.indexOf(python ? "==" : "===")
    return i > 0 && mismos(p.slice(0, i), p.slice(i + 1, -2))
  }
  // Los márgenes de redondeo de coma flotante quedan fuera.
  const margen = (n: Nodo | undefined, estricto = false) =>
    typeof n === "string" && NUMERO.test(n) && Number.isFinite(valor(n)) && (estricto ? valor(n) > 1 : valor(n) >= 1)
  if (python && p.length === 4 && junto(p.slice(0, 3)) === "math . isclose" && esGrupo(p[3], "(")) {
    const args = trozos(p[3].nodos)
    return (
      args.length >= 3 &&
      mismos(args[0]!, args[1]!) &&
      args.slice(2).some((t) => t.length === 3 && t[0] === "abs_tol" && t[1] === "=" && margen(t[2]))
    )
  }
  const abs = p.at(-3)
  const signo = p.at(-2)
  if (!esGrupo(abs, "(") || junto(p.slice(0, -3)) !== (python ? "abs" : "Math . abs")) return false
  if ((signo !== "<" && signo !== "<=") || !margen(p.at(-1), signo === "<")) return false
  const menos = abs.nodos.indexOf("-")
  return menos > 0 && mismos(abs.nodos.slice(0, menos), abs.nodos.slice(menos + 1))
}

/** `nuevo` pasa por todo lo que comprobaba `viejo`, y solo cambia lo que se esperaba. `funciones` son los nombres de lo que se comprueba. */
export function cambia(nuevo: Texto, viejo: Texto, funciones: readonly string[]) {
  const { python } = nuevo
  const [ahora, previo] = [leer(nuevo), leer(viejo)]
  if (!ahora || !previo || !funciones.length) return false
  const propias = new Set(funciones)
  const [n, v] = [papeles(ahora.hechas, propias, python), papeles(previo.hechas, propias, python)]
  const cambios = new Set<"cuenta" | "condicion">()

  const compara = (x: readonly Nodo[], y: readonly Nodo[]) => {
    const [a, b] = [lados(x, python), lados(y, python)]
    if (a?.length !== 2 || b?.length !== 2) return false
    const k = b.findIndex((lado) => v.mira(lado))
    if (k === -1 || junto(a[k]!) !== junto(b[k]!) || !n.calcula(a[1 - k]!) || !v.calcula(b[1 - k]!)) return false
    if (x[0] !== "assert") return junto(x.slice(2, 4)) === junto(y.slice(2, 4))
    const [c, d] = [condicion(x, python), condicion(y, python)]
    // En JavaScript `equal` recibe los dos lados aparte; en lo demás van juntos en la condición.
    return junto(c.delante) === junto(d.delante) && c.partes.slice(python || x.length === 2 ? 1 : 2).every(soloMuestra)
  }
  const define = (x: readonly Nodo[], y: readonly Nodo[]) => {
    const k = /^(?:const|let|var)$/.test(String(y[0])) ? 1 : 0
    const nombre = y[k]
    return (
      typeof nombre === "string" &&
      y[k + 1] === "=" &&
      junto(x.slice(0, k + 2)) === junto(y.slice(0, k + 2)) &&
      [n, v].every((p) => p.soloEsperado(nombre)) &&
      n.calcula(x.slice(k + 2)) &&
      v.calcula(y.slice(k + 2))
    )
  }
  /** Un resultado que en los dos programas se guarda una vez y se iguala a la misma cuenta. */
  const fijo = (x: string) =>
    [n, v].every((p) => p.definidos.get(x)?.length === 1) &&
    !(n.fijados.get(x) ?? new Set()).isDisjointFrom(v.fijados.get(x) ?? new Set())
  /** Los mismos factores en otro sitio, como dos unidades cruzadas. Sumar algo, cambiar el signo o quitar una entrada puede dejar margen. */
  const cruza = (x: readonly Nodo[], y: readonly Nodo[]) => {
    if ([x, y].some((z) => z[0] !== "assert" || lados(z, python))) return false
    const [c, d] = [condicion(x, python), condicion(y, python)]
    if (junto(c.delante) !== junto(d.delante) || !c.partes.slice(1).every(soloMuestra)) return false
    const [a, b] = [plano(c.partes[0] ?? []), plano(d.partes[0] ?? [])]
    const distintos = b.flatMap((t, k) => (t === a[k] ? [] : [k]))
    const resultados = b.filter((t) => v.salen.has(t))
    return (
      a.length === b.length &&
      distintos.length > 0 &&
      b.filter((t) => /^(?:[<>]=?)$/.test(t)).length === 1 &&
      !b.some((t) => propias.has(t) || /^(?:\?\??|&&|\|\||!|if|else|and|or|not)$/.test(t)) &&
      resultados.length > 0 &&
      resultados.every(fijo) &&
      distintos.every((k) =>
        [a, b].every(
          (p) =>
            (NUMERO.test(p[k]!) || NOMBRE.test(p[k]!)) &&
            !n.salen.has(p[k]!) &&
            [p[k - 1], p[k + 1]].includes("*") &&
            [p[k - 1], p[k + 1]].every((t) => t === undefined || /^(?:[*()]|[<>]=?)$/.test(t)),
        ),
      ) &&
      distintos
        .map((k) => a[k])
        .sort()
        .join(" ") ===
        distintos
          .map((k) => b[k])
          .sort()
          .join(" ")
    )
  }
  const pasa = ProgramaAmpliado.contiene(nuevo, viejo, (x, y) => {
    if (junto(x) === junto(y)) return false
    if (compara(x, y) || define(x, y)) return !!cambios.add("cuenta")
    return cruza(x, y) && !!cambios.add("condicion")
  })
  // Si también cambió la cuenta, la igualdad ya no es la de antes y no respalda otra condición.
  return pasa && cambios.size === 1
}

/** Sustituir cuentas que se usan entre sí crece deprisa. Pasado el tope no se sabe qué se exige. */
const MAX_PIEZAS = 20_000
type Entorno = Map<string, string[]>

/**
 * Lo que un programa exige a cada llamada, escrito igual aunque cambien los nombres, las constantes intermedias o la forma del bucle: las
 * variables se numeran por cómo entran en la función. Sin definir si no se puede seguir. Por qué entradas pasa lo mira `incluye`.
 */
function exigencias(programa: Texto, funciones: readonly ProgramaAmpliado.Funcion[]) {
  const { python } = programa
  const leido = leer(programa)
  if (!leido) return
  const propio = new Map(funciones.map((f) => [f.local, f.propio]))
  const nombres = new Set(propio.values())
  const vistas = new Set<string>()
  /** Todo lo que el programa define en algún sitio: usarlo donde aún no se conoce su valor deja la exigencia sin saber. */
  const define = (i: Instruccion) => {
    const p = llano(i)
    const nombre = p.find((x) => NOMBRE.test(x) && !DECLARA.test(x))
    return nombre && (esFuncion(i) || p[p.indexOf(nombre) + 1] === "=") ? [nombre] : []
  }
  const definidos = new Set(todas(leido.hechas).flatMap(define))
  let piezas = 0
  const vale = (x: string, entorno: Entorno) => {
    const puesto = entorno.get(x)
    if (!puesto && definidos.has(x) && !propio.has(x)) piezas = Infinity
    return puesto ?? [propio.get(x) ?? x]
  }
  const expande = (n: readonly Nodo[], entorno: Entorno, objeto = false): string[] =>
    n.flatMap((x, k) => {
      if (++piezas > MAX_PIEZAS) return []
      if (typeof x !== "string") {
        const dentro = x.bloque
          ? x.bloque.flatMap((i) => [...expande(i.nodos, entorno, true), ";"])
          : expande(x.nodos, entorno)
        return [x.abre, ...dentro, CIERRA[x.abre]]
      }
      const [antes, despues] = [n[k - 1], n[k + 1]]
      const clave = objeto && (antes === undefined || antes === ",")
      if (!NOMBRE.test(x) || antes === "." || (clave && despues === ":")) return [x]
      const puesto = vale(x, entorno)
      piezas += puesto.length
      const solo = [antes, despues].every((y) => y === undefined || y === "," || y === ":")
      return [
        ...(clave && (despues === undefined || despues === ",") ? [x, ":"] : []),
        ...(puesto.length === 1 || solo ? puesto : ["(", ...puesto, ")"]),
      ]
    })
  /** Numera las variables, empezando por las que recibe la función. */
  const numera = (p: readonly string[]) => {
    const desde = Math.max(
      p.findIndex((x) => nombres.has(x)),
      0,
    )
    const libre = (x: string, k: number) =>
      NOMBRE.test(x) && p[k - 1] !== "." && p[k + 1] !== "(" && p[k + 1] !== ":" && p[k + 1] !== "." && !FIJO.test(x)
    const libres = new Set(p.filter(libre))
    const orden = new Map<string, number>()
    for (const x of [...p.slice(desde), ...p.slice(0, desde)])
      if (libres.has(x) && !orden.has(x)) orden.set(x, orden.size)
    return p.map((x, k) => (libre(x, k) ? `#${orden.get(x)}` : x)).join(" ")
  }
  const recorre = (is: readonly Instruccion[], fuera: Entorno) => {
    const entorno = new Map(fuera)
    for (const i of is) {
      if (piezas > MAX_PIEZAS) return
      const primero = String(i.nodos[0])
      if (/^(?:test|it|describe)$/.test(primero)) {
        i.nodos.flatMap(bloquesDe).forEach((b) => recorre(b, entorno))
        continue
      }
      if (primero === "for") {
        const dentro = new Map(entorno)
        const h = i.nodos[1]
        const cabecera = python ? i.nodos.slice(1, i.nodos.indexOf("in")) : esGrupo(h, "(") ? h.nodos : []
        const corte = cabecera.findIndex((x) => /^(?:of|in|=)$/.test(String(x)))
        nombrados(plano(cabecera.slice(0, corte === -1 ? undefined : corte))).forEach((x) => dentro.delete(x))
        recorre(cuerpoDe(i, python), dentro)
        continue
      }
      if (esFuncion(i)) {
        const p = llano(i)
        const nombre = p.find((x) => NOMBRE.test(x) && !DECLARA.test(x))
        if (!nombre) continue
        if (python && /^test/.test(nombre)) recorre(i.cuerpo, entorno)
        const suyos = [...locales(i)]
        entorno.set(
          nombre,
          p.flatMap((x, k) => {
            if (p[k - 1] === "." || !NOMBRE.test(x)) return [x]
            if (x === nombre) return ["@"]
            return suyos.includes(x) ? [`'${suyos.indexOf(x)}`] : vale(x, entorno)
          }),
        )
        continue
      }
      const de = /^(?:const|let|var)$/.test(primero) ? 1 : 0
      const nombre = i.nodos[de]
      if (typeof nombre === "string" && NOMBRE.test(nombre) && i.nodos[de + 1] === "=") {
        entorno.set(nombre, expande(i.nodos.slice(de + 2), entorno))
        continue
      }
      if (!/^(?:assert|expect)$/.test(primero)) continue
      const par = lados(i.nodos, python)
      const { delante, partes } = condicion(i.nodos, python)
      const [a, b] = (par?.length === 2 ? par : [partes[0] ?? []]).map((x) => expande(x!, entorno))
      const mira = (p: readonly string[]) => p.some((x) => nombres.has(x))
      if (!mira([...a!, ...(b ?? [])])) continue
      if (b) vistas.add(numera(mira(a!) ? [...a!, "==", ...b] : [...b, "==", ...a!]))
      // `assert(…)` y `assert.ok(…)` exigen lo mismo.
      else
        vistas.add(
          numera(primero === "assert" ? [...delante.slice(3).map(String), "?", ...a!] : expande(i.nodos, entorno)),
        )
    }
  }
  recorre(leido.hechas, new Map())
  return piezas > MAX_PIEZAS || !vistas.size ? undefined : vistas
}

/** Comparar varios fallos con varias comprobaciones no vuelve a leer cada programa. */
const leidas = new WeakMap<Conocido, { exige: ReturnType<typeof exigencias> }>()
const exige = (c: Conocido) => {
  const ya = leidas.get(c) ?? { exige: exigencias(c.programa, c.funciones) }
  leidas.set(c, ya)
  return ya.exige
}
type Conocido = { programa: Texto; funciones: readonly ProgramaAmpliado.Funcion[] }
/** Los `nuevos` exigen a la función todo lo que le exigía `viejo`: el mismo valor y las mismas condiciones. Ante la duda, no. */
export function mantiene(nuevos: readonly Conocido[], viejo: Conocido) {
  const antes = exige(viejo)
  const ahora = new Set(nuevos.flatMap((n) => [...(exige(n) ?? [])]))
  return antes !== undefined && antes.isSubsetOf(ahora)
}

export * as ValorEsperado from "./valor-esperado"
