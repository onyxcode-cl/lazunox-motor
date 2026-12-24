/**
 * Con qué valores llama un programa de comprobación a la función que cambió. Solo sintaxis, sin ejecutar nada.
 *
 * `observar` anota cada llamada cuyo resultado se usa. `veredicto` junta las de uno o varios programas, así que da lo mismo repartir la
 * comprobación en archivos u órdenes. Lo que no se puede seguir (una función auxiliar, un archivo) queda sin definir y nunca cuenta en contra.
 */

/**
 * `cruzada`: dos entradas varían de forma independiente. `bastan`: suficientes casos escritos uno a uno.
 * `corta`: se combinan, pero una solo toma unos pocos valores o es siempre el mismo número.
 * `sueltas`: varias entradas se mueven, y nunca una con independencia de otra. `pocos`: apenas hay casos.
 */
export type Veredicto = "cruzada" | "bastan" | "corta" | "sueltas" | "pocos"

/** Valores escritos a mano que ya recorren una entrada, y vueltas de un bucle que también. */
const LISTA_AMPLIA = 16
const RANGO_AMPLIO = 8
/** Un programa de comprobación cabe de sobra. Más allá no compensa analizarlo. */
const MAX_CODIGO = 30_000
const MAX_LLAMADAS = 300
const MAX_PASOS = 12
const MAX_VUELTAS = 64

interface Recorrido {
  cuantos: number
  amplio: boolean
  /** Los valores, si están escritos. */
  valores?: string[]
  /** Mueve varias variables a la vez sin que se sepa cómo se relacionan. */
  opaco?: boolean
}

interface Entrada {
  camino: string
  texto: string
  /** Lo que la hace variar. Sin definir: no se puede seguir. */
  de?: Recorrido[]
  /** Dispersa los valores: dos entradas con el mismo origen pueden no ir atadas. */
  mezcla: boolean
  /** Viene de un bucle que solo da una vuelta: es una entrada, y no varía. */
  quieta: boolean
}

export interface Llamada {
  funcion: string
  entradas: Entrada[]
}

export interface Observacion {
  llamadas: Llamada[]
  /** Hay llamadas, pero ninguna usa lo que devuelve la función. */
  ignorada: boolean
}

const NOMBRE = String.raw`[\p{L}_$][\p{L}\p{N}_$]*`
const SOLO_NOMBRE = new RegExp(`^${NOMBRE}$`, "u")
/** Sin las claves de un objeto ni las propiedades de otro valor. */
const IDENTIFICADOR = new RegExp(String.raw`(?<![\p{L}\p{N}_$.])(${NOMBRE})(?![\p{L}\p{N}_$]|\s*:(?!:))(\s*\()?`, "gu")
/** Convierten un valor sin aportar otro. */
const CONVIERTE =
  /^(?:String|Number|BigInt|Boolean|Math|Fraction|Decimal|int|float|str|bool|round|abs|len|new|true|false|null|undefined|None|True|False)$/
const NUMERO = /^-?(?:\d[\d_]*(?:\.\d+)?|\.\d+)n?$/
const AZAR = /\b(?:random|randint|randrange|randbelow|randomInt|uniform|choice|getRandomValues)\s*\(/
const DISPERSA = /[%&^?[]|>>/
const IMPRIME = /(?:\bconsole\s*\.\s*\w+|\bprint\w*|\bputs|\becho)\s*$/
const CONTROL = /\b(?:for|while|if|with|await)\s*$/

const escapar = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const compacto = (s: string) => s.replace(/\s+/g, "")

/** Lo que calcula una plantilla de texto, como una suma: así no se confunde con el final de la instrucción. */
const plantillas = (codigo: string) =>
  codigo.replace(
    /`(?:\\.|[^`\\])*`/g,
    (t) => `(""${[...t.matchAll(/\$\{([^{}]*)\}/g)].map((m) => ` + (${m[1]})`).join("")})`,
  )

/** Separa por comas que no estén dentro de otro grupo. */
function trozos(texto: string) {
  const partes = [""]
  let nivel = 0
  for (const c of texto) {
    if ("([{".includes(c)) nivel++
    if (")]}".includes(c)) nivel--
    if (c === "," && nivel === 0) partes.push("")
    else partes[partes.length - 1] += c
  }
  return partes.map((p) => p.trim()).filter(Boolean)
}

/** Contenido de un texto que es un solo grupo, como `[1, 2]`. */
function grupoEntero(texto: string, abre: string) {
  if (!abre.includes(texto[0] ?? " ")) return
  let nivel = 0
  for (let i = 0; i < texto.length; i++) {
    if ("([{".includes(texto[i]!)) nivel++
    if (")]}".includes(texto[i]!) && --nivel === 0) return i === texto.length - 1 ? texto.slice(1, -1) : undefined
  }
}

/** Valores sueltos de un argumento, con las claves que llevan a cada uno. Los elementos de una lista comparten camino. */
function hojas(argumento: string, camino: string): { camino: string; valor: string }[] {
  const clave = new RegExp(String.raw`^(${NOMBRE}|"")\s*[:=](?![=:>])\s*`, "u").exec(argumento)
  const valor = argumento.slice(clave?.[0].length ?? 0).trim()
  const propio = clave ? `${camino}.${clave[1]}` : camino
  const grupo = grupoEntero(valor, "[{")
  if (grupo === undefined) return [{ camino: propio, valor }]
  return trozos(grupo).flatMap((t) => hojas(t, propio))
}

/** Valores que recorre un bucle numérico escrito con números, hasta el tope. */
function vueltas(desde: number, sigue: (n: number) => boolean, paso: (n: number) => number) {
  const valores: string[] = []
  for (let n = desde; sigue(n) && valores.length < MAX_VUELTAS; n = paso(n)) valores.push(String(n))
  return valores
}

interface Enlace {
  nombre: string
  desde: number
  hasta: number
  /** `parametro`: su valor depende de quién llame. */
  valor: { recorrido: Recorrido } | { texto: string; en: number } | "parametro"
}

/** Función del propio programa, con sus parámetros en orden. */
interface Auxiliar {
  nombre: string
  desde: number
  hasta: number
  parametros: (Enlace | undefined)[]
}

const infinito = (): Recorrido => ({ cuantos: Infinity, amplio: true })
const rango = (valores: string[]): Recorrido => ({
  cuantos: valores.length,
  amplio: valores.length >= RANGO_AMPLIO,
  valores,
})
const escrita = (elementos: string[]): Recorrido => {
  const valores = [...new Set(elementos.map(compacto))]
  return { cuantos: valores.length, amplio: valores.length >= LISTA_AMPLIA, valores }
}

/** Variables del programa con el tramo donde valen. */
function lector(codigo: string, python: boolean) {
  // Grupo que rodea a cada posición y cierre de cada grupo.
  const rodea = new Int32Array(codigo.length + 1).fill(-1)
  const cierre = new Map<number, number>()
  const abiertos: number[] = []
  for (let i = 0; i < codigo.length; i++) {
    if (")]}".includes(codigo[i]!)) {
      const abre = abiertos.pop()
      if (abre !== undefined) cierre.set(abre, i)
    }
    rodea[i] = abiertos.at(-1) ?? -1
    if ("([{".includes(codigo[i]!)) abiertos.push(i)
  }
  rodea[codigo.length] = -1
  const cierra = (abre: number) => cierre.get(abre) ?? codigo.length

  /** Final de la instrucción que empieza en `inicio`. */
  const fin = (inicio: number) => {
    const grupo = rodea[inicio] ?? -1
    for (let i = inicio; i < codigo.length; i++) {
      if (grupo !== -1 && i === cierre.get(grupo)) return i
      if (rodea[i] === grupo && (codigo[i] === "\n" || codigo[i] === ";")) return i
    }
    return codigo.length
  }
  const expresion = (inicio: number) => codigo.slice(inicio, fin(inicio)).trim()
  const salta = (i: number) => i + /^\s*/.exec(codigo.slice(i, i + 400))![0].length
  /** Final del cuerpo de un bucle, con llaves o sin ellas. */
  const cuerpo = (inicio: number): number => {
    const i = salta(inicio)
    if (codigo[i] === "{") return cierra(i)
    const control = /^(?:for\s*(?:await\s*)?|while\s*|if\s*)\(/.exec(codigo.slice(i, i + 40))
    return control ? cuerpo(cierra(i + control[0].length - 1) + 1) : fin(i)
  }
  const sangria = (i: number) => /^[ \t]*/.exec(codigo.slice(codigo.lastIndexOf("\n", i - 1) + 1))![0].length
  /** Final del bloque de Python con más sangría que `minima`, desde la línea siguiente a `i`. */
  const bloque = (i: number, minima: number) => {
    const lineas = /\n([ \t]*)(?=[^\s])/g
    lineas.lastIndex = i
    for (let m = lineas.exec(codigo); m; m = lineas.exec(codigo))
      if (m[1]!.length < minima && rodea[m.index] === -1) return m.index
    return codigo.length
  }
  /** Cuerpo de una instrucción de Python que acaba en dos puntos. */
  const cuerpoPython = (inicio: number) => {
    const grupo = rodea[inicio] ?? -1
    // Dentro de una comprensión vale en todo el grupo.
    if (grupo !== -1) return { desde: grupo, hasta: cierra(grupo) }
    const linea = fin(inicio)
    let puntos = inicio
    while (puntos < linea && !(codigo[puntos] === ":" && rodea[puntos] === -1)) puntos++
    return {
      desde: inicio,
      hasta: codigo.slice(puntos + 1, linea).trim() ? linea : bloque(linea, sangria(inicio) + 1),
    }
  }
  const llaves = (i: number) => {
    let grupo = rodea[i] ?? -1
    while (grupo !== -1 && codigo[grupo] !== "{") grupo = rodea[grupo]!
    return grupo === -1 ? codigo.length : cierra(grupo)
  }

  const enlaces: Enlace[] = []
  const propias: Auxiliar[] = []
  const funcion = (nombre: string | undefined, desde: number, hasta: number, parametros: string[]) => {
    const suyos = parametros.map((t): Enlace | undefined => {
      const local = nombres(t)[0]
      return local ? { nombre: local, desde, hasta, valor: "parametro" } : undefined
    })
    enlaces.push(...suyos.flatMap((e) => e ?? []))
    // Con desestructuración, valores por omisión o el resto de argumentos no se sabe qué recibe cada uno.
    if (nombre && parametros.every((t) => new RegExp(`^${NOMBRE}(?:\\s*:\\s*\\w+)?$`, "u").test(t)))
      propias.push({ nombre, desde, hasta, parametros: suyos })
  }
  const busca = (patron: string) => [...codigo.matchAll(new RegExp(patron, "gu"))]
  const nombres = (texto: string) => [...texto.matchAll(new RegExp(NOMBRE, "gu"))].map((m) => m[0])

  const mutaciones = busca(
    String.raw`(?<![\p{L}\p{N}_$.])(?:(?:\+\+|--)(${NOMBRE})|(${NOMBRE})(?:\s*(?:\*\*|\/\/|[-+*/%])=|\+\+|--|\s*\[[^\]\n]*\]\s*=(?!=)|\s*\.\s*(?:push|append|extend|add|unshift|insert|splice|pop|shift)\b))`,
  ).map((m) => ({ nombre: m[1] ?? m[2]!, en: m.index }))

  const resuelve = (nombre: string, en: number) =>
    enlaces.reduce<Enlace | undefined>(
      (mejor, e) =>
        e.nombre === nombre && e.desde <= en && en < e.hasta && (!mejor || e.desde >= mejor.desde) ? e : mejor,
      undefined,
    )
  const bucles = () => enlaces.filter((e) => e.valor !== "parametro" && "recorrido" in e.valor)
  /** El valor escrito deja de valer: se modifica, o se vuelve a asignar en otra rama o en la vuelta siguiente. */
  const cambia = (e: Enlace, en: number) =>
    mutaciones.some((m) => m.nombre === e.nombre && resuelve(m.nombre, m.en) === e) ||
    enlaces.some(
      (otra) =>
        otra !== e &&
        otra.nombre === e.nombre &&
        otra.valor !== "parametro" &&
        "texto" in otra.valor &&
        ((otra.desde > e.desde && otra.hasta <= en && python) ||
          (otra.desde > en &&
            bucles().some((b) => b.desde > e.desde && b.desde <= en && otra.desde < b.hasta && en < b.hasta))),
    )
  const literal = (nombre: string, en: number) => {
    const e = resuelve(nombre, en)
    if (e && e.valor !== "parametro" && "texto" in e.valor && !cambia(e, en)) return e.valor
  }
  const numero = (texto: string, en: number): number | undefined => {
    const limpio = texto.trim()
    if (NUMERO.test(limpio)) return Number(limpio.replace(/[_n]/g, ""))
    const valor = SOLO_NOMBRE.test(limpio) ? literal(limpio, en) : undefined
    return valor && NUMERO.test(valor.texto) ? Number(valor.texto.replace(/[_n]/g, "")) : undefined
  }

  /** Lo que recorre una lista o un `range`. */
  const recorre = (texto: string, en: number, pasos = 0): Recorrido => {
    const lista = grupoEntero(texto, "[(")
    if (lista !== undefined)
      return /\.\.\.|\*\w|\bfor\b/.test(lista) || (texto[0] === "(" && !lista.includes(","))
        ? infinito()
        : escrita(trozos(lista))
    const limites = /^range\s*(\([\s\S]*\))$/.exec(texto)
    const partes = limites && trozos(grupoEntero(limites[1]!, "(") ?? "").map((t) => numero(t, en))
    if (partes?.length && partes.every((p) => p !== undefined)) {
      const [desde, hasta, paso] = partes.length === 1 ? [0, partes[0]!, 1] : [partes[0]!, partes[1]!, partes[2] ?? 1]
      return paso
        ? rango(
            vueltas(
              desde,
              (n) => (paso > 0 ? n < hasta : n > hasta),
              (n) => n + paso,
            ),
          )
        : infinito()
    }
    const largo = /^Array\.from\(\s*\{\s*length\s*:\s*([^,}]+)\}/.exec(texto)
    const n = largo ? numero(largo[1]!, en) : undefined
    if (n !== undefined && n < MAX_VUELTAS)
      return rango(
        vueltas(
          0,
          (i) => i < n,
          (i) => i + 1,
        ),
      )
    const valor = SOLO_NOMBRE.test(texto) && pasos < MAX_PASOS ? literal(texto, en) : undefined
    return valor ? recorre(valor.texto, valor.en, pasos + 1) : infinito()
  }
  /** Un nombre por valor, o varios que reparten cada fila. */
  const reparte = (enlace: string, texto: string, en: number): { nombre: string; recorrido: Recorrido }[] => {
    const partes = nombres(enlace)
    if (partes.length === 1 && !/^[[{]/.test(enlace)) return [{ nombre: partes[0]!, recorrido: recorre(texto, en) }]
    const combina = /\bproduct\s*(\([\s\S]*\))$/.exec(texto)
    const columnas = combina && trozos(grupoEntero(combina[1]!, "(") ?? "")
    if (columnas?.length === partes.length)
      return partes.map((nombre, i) => ({ nombre, recorrido: recorre(columnas[i]!, en) }))
    const escritas = SOLO_NOMBRE.test(texto) ? (literal(texto, en)?.texto ?? texto) : texto
    const filas = trozos(grupoEntero(escritas, "[(") ?? "").map((f) => {
      const valores = trozos(grupoEntero(f, "[({") ?? "")
      return f[0] === "{"
        ? partes.map((p) => valores.flatMap((v) => hojas(v, "")).find((h) => h.camino === `.${p}`)?.valor)
        : valores
    })
    if (filas.length && filas.every((f) => f.length >= partes.length && f.every((v) => v !== undefined))) {
      const vistas = new Map<string, Recorrido>()
      return partes.map((nombre, i) => {
        const columna = filas.map((f) => f[i]!)
        const clave = columna.map(compacto).join()
        // Dos columnas iguales son la misma entrada.
        const recorrido = vistas.get(clave) ?? escrita(columna)
        vistas.set(clave, recorrido)
        return { nombre, recorrido }
      })
    }
    // Dos rangos recorridos a la par avanzan juntos: es una sola entrada.
    const par = /^(?:zip|enumerate)\s*(\([\s\S]*\))$/.exec(texto)
    const juntas = par && trozos(grupoEntero(par[1]!, "(") ?? "").filter((t) => !/^\w+\s*=/.test(t))
    const comun = {
      ...infinito(),
      opaco: !juntas?.every((t) => /^range\s*\(/.test(SOLO_NOMBRE.test(t) ? (literal(t, en)?.texto ?? t) : t)),
    }
    return partes.map((nombre) => ({ nombre, recorrido: comun }))
  }

  if (python) {
    for (const m of busca(String.raw`(?:^|[\n;])([ \t]*)(${NOMBRE})[ \t]*=(?!=)[ \t]*`)) {
      const en = m.index + m[0].length
      if (rodea[en] !== -1) continue
      enlaces.push({
        nombre: m[2]!,
        desde: en,
        hasta: bloque(fin(en), sangria(en)),
        valor: { texto: expresion(en), en },
      })
    }
    for (const m of busca(String.raw`\bdef\s+(${NOMBRE})\s*\(`)) {
      const abre = m.index + m[0].length - 1
      const { hasta } = cuerpoPython(m.index)
      funcion(m[1], abre, hasta, trozos(codigo.slice(abre + 1, cierra(abre))))
    }
  }
  if (!python) {
    for (const m of busca(String.raw`\b(?:const|let|var)\s+(${NOMBRE})\s*=(?![=>])\s*`)) {
      const en = m.index + m[0].length
      // La cabecera de un bucle se lee aparte.
      const grupo = rodea[m.index]!
      if (grupo !== -1 && codigo[grupo] === "(" && CONTROL.test(codigo.slice(Math.max(0, grupo - 12), grupo))) continue
      enlaces.push({ nombre: m[1]!, desde: en, hasta: llaves(m.index), valor: { texto: expresion(en), en } })
    }
    // Una asignación sin declarar cambia la variable que ya existía.
    for (const m of busca(String.raw`(?<=^|[\n;{})])\s*(${NOMBRE})\s*=(?![=>])`))
      mutaciones.push({ nombre: m[1]!, en: m.index + m[0].length })
    for (const m of busca(
      String.raw`(?:\bfunction\*?\s*(${NOMBRE})?\s*\(|(?<![\p{L}\p{N}_$.])(${NOMBRE})\s*=>|\((?=(?:[^()]|\([^()]*\))*\)\s*=>))`,
    )) {
      const abre = m.index + m[0].length - 1
      const suelto = m[2]
      const declarada = m[0].startsWith("function")
      const tras = suelto === undefined ? cierra(abre) + 1 : m.index
      const entra = salta(declarada ? tras : codigo.indexOf("=>", tras) + 2)
      const hasta = codigo[entra] === "{" ? cierra(entra) : fin(entra)
      const nombre =
        m[1] ??
        new RegExp(String.raw`(${NOMBRE})\s*=\s*(?:async\s*)?$`, "u").exec(
          codigo.slice(Math.max(0, m.index - 90), m.index),
        )?.[1]
      funcion(nombre, m.index, hasta, suelto === undefined ? trozos(codigo.slice(abre + 1, cierra(abre))) : [suelto])
    }
  }
  // Después de lo asignado, porque una lista o un tope pueden tener nombre.
  for (const m of busca(String.raw`\bfor\s*(?:await\s*)?\(`)) {
    if (python) break
    const abre = m.index + m[0].length - 1
    const cabecera = codigo.slice(abre + 1, cierra(abre))
    const tramo = { desde: abre, hasta: cuerpo(cierra(abre) + 1) }
    const de = /^\s*(?:const|let|var)\s+(\[[^\]]*\]|\{[^}]*\}|[^\s()]+)\s+of\s+([\s\S]+)$/.exec(cabecera)
    if (de) {
      for (const r of reparte(de[1]!, de[2]!.trim(), abre))
        enlaces.push({ nombre: r.nombre, ...tramo, valor: { recorrido: r.recorrido } })
      continue
    }
    const [inicio, condicion = "", avance = ""] = cabecera.split(";")
    const variables = trozos(inicio!.replace(/^\s*(?:const|let|var)\s+/, "")).flatMap((t) => {
      const partes = new RegExp(String.raw`^(${NOMBRE})\s*=(?!=)\s*([\s\S]+)$`, "u").exec(t)
      return partes ? [{ nombre: partes[1]!, valor: partes[2]! }] : []
    })
    const compara = new RegExp(String.raw`^\s*(${NOMBRE})\s*(<=?|>=?|!==?)\s*([^&|]+)$`, "u").exec(condicion)
    const primera = variables.find((v) => v.nombre === compara?.[1]) ?? variables[0]
    const desde = primera && numero(primera.valor, abre)
    const tope = compara && numero(compara[3]!, abre)
    const paso =
      primera &&
      new RegExp(
        String.raw`(?:^|[\s,])(?:(\+\+|--)${escapar(primera.nombre)}|${escapar(primera.nombre)}\s*(?:(\+\+|--)|([-+*])=\s*([^,]+)))`,
        "u",
      ).exec(avance)
    const cuanto = paso?.[4] === undefined ? 1 : numero(paso[4], abre)
    const signo = (paso?.[1] ?? paso?.[2] ?? paso?.[3])?.[0]
    const medido =
      desde !== undefined && typeof tope === "number" && cuanto && signo && compara?.[1] === primera?.nombre
        ? rango(
            vueltas(
              desde,
              (n) => ({ "<": n < tope, "<=": n <= tope, ">": n > tope, ">=": n >= tope })[compara![2]!] ?? n !== tope,
              (n) => (signo === "+" ? n + cuanto : signo === "-" ? n - cuanto : n * cuanto),
            ),
          )
        : infinito()
    for (const v of variables) enlaces.push({ nombre: v.nombre, ...tramo, valor: { recorrido: medido } })
  }
  for (const m of busca(String.raw`\bfor[ \t]+(\(?${NOMBRE}(?:[ \t]*,[ \t]*${NOMBRE})*\)?)[ \t]+in[ \t]+`)) {
    if (!python) break
    const en = m.index + m[0].length
    const tramo = cuerpoPython(m.index)
    // Termina en los dos puntos, en el siguiente `for` o `if` de una comprensión, o al cerrar el grupo.
    let hasta = en
    while (
      hasta < codigo.length &&
      !(rodea[hasta] === rodea[en] && /^(?::|\n|\s(?:for|if)\s)/.test(codigo.slice(hasta, hasta + 5))) &&
      hasta !== cierre.get(rodea[en]!)
    )
      hasta++
    const varios = m[1]!.includes(",") ? `[${m[1]}]` : m[1]!
    for (const r of reparte(varios, codigo.slice(en, hasta).trim(), m.index))
      enlaces.push({ nombre: r.nombre, ...tramo, valor: { recorrido: r.recorrido } })
  }
  for (const m of busca(
    String.raw`(?:(${NOMBRE})|\]|\))\s*\.\s*(?:forEach|map|every|some|flatMap)\s*\(\s*(?:async\s*)?(?:\(\s*(\[[^\]]*\]|\{[^}]*\}|${NOMBRE})\s*(?:,\s*(${NOMBRE})[^)]*)?\)|(${NOMBRE}))\s*=>`,
  )) {
    if (python) break
    const llama = codigo.indexOf("(", m.index + m[0].search(/\.\s*(?:forEach|map|every|some|flatMap)/))
    const lista =
      m[1] ??
      (m[0][0] === "]" ? codigo.slice([...cierre].find(([, c]) => c === m.index)?.[0] ?? m.index, m.index + 1) : "")
    const tramo = { desde: m.index + m[0].length, hasta: cierra(llama) }
    const partes = reparte(m[2] ?? m[4]!, lista.trim(), m.index)
    for (const r of partes) enlaces.push({ nombre: r.nombre, ...tramo, valor: { recorrido: r.recorrido } })
    if (m[3]) enlaces.push({ nombre: m[3], ...tramo, valor: { recorrido: { ...infinito(), opaco: true } } })
  }

  const auxiliares = new Set(
    [
      ...busca(String.raw`\b(?:function\*?|def|func|fn)\s+(${NOMBRE})`),
      ...busca(String.raw`(${NOMBRE})\s*=\s*(?:async\s*)?(?:function\b|lambda\b|${NOMBRE}\s*=>|\([^()]*\)\s*=>)`),
    ].map((m) => m[1]!),
  )
  const repite = (en: number) => bucles().some((b) => b.desde <= en && en < b.hasta)

  type Origen = Pick<Entrada, "mezcla" | "quieta" | "texto"> & { de: Recorrido[] }
  const sabidos = new Map<Enlace, Origen | undefined>()
  /** De qué recorridos depende una expresión. Sin definir si no se puede saber. */
  const origen = (
    texto: string,
    en: number,
    recibe?: Map<Enlace, Origen | undefined>,
    pasos = 0,
  ): Origen | undefined => {
    const usados = [...texto.matchAll(IDENTIFICADOR)]
      .map((m) => ({ nombre: m[1]!, llama: m[2] !== undefined }))
      .filter((u) => !CONVIERTE.test(u.nombre))
    const azar = AZAR.test(texto)
    const llamadas = usados.filter((u) => u.llama && auxiliares.has(u.nombre))
    const partes = usados
      .filter((u) => !llamadas.includes(u))
      .map(({ nombre, llama }): Origen | undefined => {
        const e = llama ? undefined : resuelve(nombre, en)
        if (!e || pasos > MAX_PASOS) return
        if (e.valor === "parametro") return recibe?.get(e)
        if ("recorrido" in e.valor) {
          const r = e.valor.recorrido
          return r.cuantos > 1
            ? { de: [r], mezcla: false, quieta: false, texto: nombre }
            : { de: [], mezcla: false, quieta: true, texto: r.valores?.[0] ?? nombre }
        }
        if (cambia(e, en)) return
        // Lo que depende de los argumentos cambia con cada llamada.
        if (recibe) return origen(e.valor.texto, e.valor.en, recibe, pasos + 1)
        if (!sabidos.has(e)) sabidos.set(e, origen(e.valor.texto, e.valor.en, undefined, pasos + 1))
        return sabidos.get(e)
      })
    if (azar && repite(en))
      return { de: [infinito(), ...partes.flatMap((p) => p?.de ?? [])], mezcla: true, quieta: false, texto }
    if (azar || !partes.every((p) => p !== undefined)) return
    const de = [...new Set(partes.flatMap((p) => p.de))]
    // Una función propia sin nada que varíe puede devolver algo distinto en cada llamada.
    if (llamadas.length && !de.length) return
    return {
      de,
      mezcla: llamadas.length > 0 || DISPERSA.test(texto) || partes.some((p) => p.mezcla),
      quieta: partes.some((p) => p.quieta),
      // Un nombre vale lo que se le asignó: `const c = t` es la misma entrada que `t`.
      texto: SOLO_NOMBRE.test(texto.trim()) && partes.length === 1 ? partes[0]!.texto : compacto(texto),
    }
  }

  /** Se ve que nadie mira lo que devuelve: va sola en su instrucción, solo se imprime o se guarda sin usarla después. */
  const ignorada = (inicio: number, abre: number) => {
    let grupo = rodea[inicio] ?? -1
    if (grupo !== -1 && codigo[grupo] === "(") {
      while (grupo !== -1 && codigo[grupo] === "(") {
        const antes = codigo.slice(Math.max(0, grupo - 40), grupo)
        if (IMPRIME.test(antes)) return true
        if (!/^\s*$/.test(antes.slice(-1))) return false
        grupo = rodea[grupo]!
      }
      return false
    }
    if (grupo !== -1 && codigo[grupo] === "[") return false
    const previo = codigo.slice(0, inicio).replace(/\b(?:void|await)\s*$/, "")
    const antes = previo.trimEnd()
    const guarda = new RegExp(String.raw`(?:^|[\s;{}])(${NOMBRE})\s*=$`, "u").exec(antes.slice(-80))
    if (guarda) {
      const usos = [
        ...codigo.matchAll(new RegExp(String.raw`(?<![\p{L}\p{N}_$.])${escapar(guarda[1]!)}(?![\p{L}\p{N}_$])`, "gu")),
      ]
      return !usos.some(
        (u) =>
          u.index > abre &&
          !(rodea[u.index]! > 0 && IMPRIME.test(codigo.slice(Math.max(0, rodea[u.index]! - 40), rodea[u.index]!))),
      )
    }
    const final = antes.at(-1)
    const cabecera = final === ")" ? [...cierre].find(([, c]) => c === antes.length - 1)?.[0] : undefined
    const empieza =
      final === undefined ||
      ";{}".includes(final) ||
      (python && final === ":") ||
      (cabecera !== undefined && CONTROL.test(codigo.slice(Math.max(0, cabecera - 12), cabecera))) ||
      (/\n\s*$/.test(previo) && /[\p{L}\p{N}_$)\]"]/u.test(final))
    return empieza && /^[^\S\n]*(?:[;\n}]|$)/.test(codigo.slice(cierra(abre) + 1))
  }

  /** Lo que recibe en cada llamada la función del programa que rodea a `en`. Sin nada que la rodee, una sola vez y vacío. */
  const recibidos = (en: number): (Map<Enlace, Origen | undefined> | undefined)[] => {
    const f = propias.findLast((p) => p.desde <= en && en < p.hasta && p.parametros.length > 0)
    if (!f) return [undefined]
    const sitios = busca(String.raw`(?<![\p{L}\p{N}_$.])(?<!\b(?:def|function)\s)${escapar(f.nombre)}\s*\(`).filter(
      (m) => m.index < f.desde || m.index >= f.hasta,
    )
    if (!sitios.length || sitios.length > MAX_LLAMADAS) return [undefined]
    return sitios.map((m) => {
      const abre = m.index + m[0].length - 1
      const dados = trozos(codigo.slice(abre + 1, cierra(abre)))
      return new Map(
        f.parametros.flatMap((e, i) => {
          const nombrado = dados.find((d) => python && e && new RegExp(`^${escapar(e.nombre)}\\s*=(?!=)`, "u").test(d))
          const dado = nombrado?.replace(/^[^=]*=\s*/, "") ?? dados[i]
          return e ? [[e, dado === undefined ? undefined : origen(dado, abre)] as const] : []
        }),
      )
    })
  }

  return { busca, origen, ignorada, cierra, recibidos }
}

/** `funciones`: con qué nombre se llama en el programa a cada función cambiada, y su nombre propio. */
export function observar(
  crudo: string,
  funciones: readonly { local: string; propio: string }[],
  limpiar: (codigo: string) => string,
  python: boolean,
): Observacion | undefined {
  if (crudo.length > MAX_CODIGO || !funciones.length) return
  const codigo = limpiar(python ? crudo : plantillas(crudo))
  const l = lector(codigo, python)
  const vistas = funciones.flatMap(({ local, propio }) =>
    l
      .busca(
        String.raw`(?<![\p{L}\p{N}_$])(?<!\b(?:def|function|func|fn)\s)(?:${NOMBRE}\s*\??\.\s*)*${escapar(local)}\s*\(`,
      )
      .map((m) => ({ funcion: propio, inicio: m.index, abre: m.index + m[0].length - 1 })),
  )
  if (!vistas.length || vistas.length > MAX_LLAMADAS) return
  const usadas = vistas
    .filter((v) => !l.ignorada(v.inicio, v.abre))
    .map(({ funcion, abre }) => ({ funcion, abre, dados: trozos(codigo.slice(abre + 1, l.cierra(abre))) }))
  const nombrado = new RegExp(String.raw`^(${NOMBRE})\s*=(?![=>])\s*`, "u")
  // Un argumento con nombre ocupa su sitio, salvo que siempre se den todos por su nombre.
  const porNombre = python && usadas.every((u) => u.dados.every((d) => nombrado.test(d)))
  const llamadas = usadas.flatMap(({ funcion, abre, dados }) => {
    const sueltos = dados.flatMap((d, i) => {
      const nombre = python ? nombrado.exec(d) : null
      return hojas(d.slice(nombre?.[0].length ?? 0), porNombre && nombre ? nombre[1]! : String(i))
    })
    return l.recibidos(abre).map((recibe) => {
      const comun: Recorrido = { cuantos: Infinity, amplio: true }
      return {
        funcion,
        entradas: sueltos.map(({ camino, valor }): Entrada => {
          const de = l.origen(valor, abre, recibe)
          if (de) return { camino, ...de }
          // Aunque no se sepa qué vale, el mismo nombre en dos entradas es la misma entrada.
          const repetido = SOLO_NOMBRE.test(valor) && sueltos.some((o) => o.camino !== camino && o.valor === valor)
          return { camino, texto: compacto(valor), mezcla: false, quieta: false, de: repetido ? [comun] : undefined }
        }),
      }
    })
  })
  return { ignorada: !usadas.length, llamadas }
}

const amplia = (e: Entrada) => e.de!.some((r) => r.amplio) || e.de!.reduce((n, r) => n * r.cuantos, 1) >= LISTA_AMPLIA

/** Las entradas de una llamada que comparten camino, como los elementos de una lista, cuentan juntas. */
const agrupadas = (llamada: Llamada) =>
  llamada.entradas.reduce((mapa, e) => {
    const previa = mapa.get(e.camino)
    return mapa.set(
      e.camino,
      previa
        ? {
            ...e,
            texto: `${previa.texto}|${e.texto}`,
            de: previa.de && e.de && [...new Set([...previa.de, ...e.de])],
            mezcla: previa.mezcla || e.mezcla,
            quieta: previa.quieta || e.quieta,
          }
        : e,
    )
  }, new Map<string, Entrada>())

/** Cómo se relacionan dos entradas a lo largo de todas las llamadas a una función. */
function pareja(filas: Map<string, Entrada>[], a: string, b: string) {
  const vistas = filas.flatMap((f) => (f.has(a) && f.has(b) ? [[f.get(a)!, f.get(b)!] as const] : []))
  const valores = [new Set<string>(), new Set<string>()]
  const mueven = [false, false]
  let atadas = false
  let duda = false
  for (const par of vistas) {
    const [x, y] = par
    const comunes = x.de!.some((r) => y.de!.includes(r))
    const libres = x.texto !== y.texto && x.de!.some((r) => y.de!.some((q) => q !== r))
    if (amplia(x)) mueven[0] = true
    if (amplia(y)) mueven[1] = true
    if (amplia(x) && amplia(y)) {
      if (libres) return "cruzada" as const
      if (x.mezcla || y.mezcla || x.de!.some((r) => r.opaco)) duda = true
      else atadas = true
      continue
    }
    if (comunes && !libres) {
      atadas = true
      continue
    }
    for (const [i, otra] of [y, x].entries()) {
      if (!amplia(par[i]!)) continue
      if (otra.quieta) mueven[1 - i] = true
      if (otra.de!.length)
        for (const r of otra.de!) for (const v of r.valores ?? [...Array(r.cuantos).keys()]) valores[i]!.add(String(v))
      else if (NUMERO.test(otra.texto) || otra.texto.includes("|")) valores[i]!.add(otra.texto)
    }
  }
  const mejor = Math.max(valores[0]!.size, valores[1]!.size)
  if (mejor >= LISTA_AMPLIA) return "cruzada" as const
  if (duda) return "duda" as const
  if (mejor > 1) return "corta" as const
  if (atadas || (mueven[0] && mueven[1])) return "sueltas" as const
  if (mejor === 1) return "fija" as const
  // Una rejilla pequeña en las dos direcciones.
  return vistas.some(([x, y]) => x.de!.length && y.de!.length) ? ("corta" as const) : undefined
}

/** Qué demuestran juntas las llamadas a lo que cambió en un archivo. Sin definir cuando no se puede saber. */
export function veredicto(llamadas: readonly Llamada[], casos: number): Veredicto | undefined {
  const porFuncion = Map.groupBy(llamadas, (l) => l.funcion)
  const vistos = [...porFuncion.values()].map((propias): Veredicto | undefined => {
    const seguidas = propias.filter((l) => l.entradas.every((e) => e.de))
    const filas = seguidas.map(agrupadas)
    const caminos = [...new Set(filas.flatMap((f) => [...f.keys()]))]
    const parejas = caminos.flatMap((a, i) => caminos.slice(i + 1).map((b) => pareja(filas, a, b)))
    if (parejas.includes("cruzada")) return parejas.includes("sueltas") ? "corta" : "cruzada"
    // Algo que no se puede seguir: quizá ahí se combinan.
    if (seguidas.length < propias.length || parejas.includes("duda")) return
    const total = seguidas.reduce(
      (n, l) => n + [...new Set(l.entradas.flatMap((e) => e.de!))].reduce((p, r) => p * r.cuantos, 1),
      0,
    )
    if (total < casos) return "pocos"
    if (parejas.includes("corta")) return "corta"
    if (parejas.includes("sueltas")) return "sueltas"
    if (parejas.includes("fija")) return "corta"
    // Casos elegidos a mano para un cálculo de varias entradas: ninguna se recorre, y los que fallan pueden no estar.
    const cambian = caminos.filter((c) => new Set(filas.flatMap((f) => f.get(c)?.texto ?? [])).size > 1)
    return cambian.length > 1 ? "corta" : "bastan"
  })
  // El parche no siempre dice cuál de las funciones del archivo cambió: que una tenga pocos casos no pesa si otra está bien recorrida.
  const orden: (Veredicto | undefined)[] = ["sueltas", undefined, "corta", "bastan", "cruzada", "pocos"]
  return orden.find((v) => vistos.includes(v))
}

export * as VariedadCasos from "./variedad-casos"
