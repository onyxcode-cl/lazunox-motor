import { CambioLogica } from "./cambio-logica"

/** Piezas de un programa con su sitio en el código, y qué se puede saber de una condición o de un recorrido sin ejecutarlo. */

export interface Pieza {
  t: string
  de: number
  a: number
  /** Primera pieza de su línea, con su sangría. */
  sangria?: number
}
/** De `de` a `a`, sin incluir `a`. Son posiciones en la lista de piezas. */
export type Rango = readonly [de: number, a: number]
/** `externo`: solo ocurre si el entorno o los argumentos traen algo que la orden no muestra. */
export type Valor = "si" | "no" | "externo" | "?"
/** Lo que la orden sí muestra que recibió el programa. */
export interface Recibido {
  argumentos: boolean
  /** Un corredor carga el archivo: `__name__` no vale `__main__`. */
  importado?: boolean
  /** Sin definir si la orden carga un archivo con variables. */
  entorno?: ReadonlySet<string>
}

const PIEZA =
  /"[^"]*"|[\p{L}_$][\p{L}\p{N}_$]*|\d[\w.]*|=>|\?\?=|\|\|=|&&=|\*\*=|\/\/=|<<=|>>=|:=|\?\?|\?\.|\*\*|&&|\|\||\+\+|--|[=!<>]=+|[-+*/%&|^]=|\S/gu
const ABRE = /^[([{]$/
const CIERRA: Record<string, string> = { ")": "(", "]": "[", "}": "{" }
const NOMBRE = /^[\p{L}_$]/u
const PENDE = /^(?:[-+*/%=<>!&|?:,.^~]+|else|do|of|in|await|new|typeof)$/
const CONTINUA = /^(?:[-+*/%=<>&|?:,.^)\]]+|else|catch|finally|of|in|instanceof)$/
const ESCRIBE = /^(?:=|:=|\+\+|--|[-+*/%&|^]=|(?:\?\?|\|\||&&|\*\*|\/\/|<<|>>)=)$/
const MUTA =
  /^(?:push|unshift|splice|pop|shift|fill|add|set|append|extend|insert|update|setdefault|remove|discard|clear|assign|load|fromkeys)$/
/** Reciben una colección sin cambiarla. */
const MIRA =
  /^(?:entries|keys|values|from|isArray|enumerate|len|zip|list|tuple|dict|sorted|reversed|set|Set|Map|iter|range|print|log|info|error|Number|parseInt|int|float|str|String|all|any|sum|min|max|map|filter|join|stringify|equal|strictEqual|ok|assert)$/
const PASA_JS = /^(?:entries|keys|values|filter|map|slice|sort|reverse|flat|flatMap)$/
const PASA_PYTHON = /^(?:enumerate|list|tuple|sorted|reversed|iter|set)$/
const CONSUME = /^(?:list|tuple|set|sorted|dict|sum|min|max|any|all|join)$/
const NUMERICA = /^(?:Number|parseInt|parseFloat|BigInt|int|float|str|String|JSON)$/
/** Están siempre. */
const HABITUAL =
  /^(?:HOME|PATH|PWD|USER|SHELL|LANG|TMPDIR|TEMP|TMP|NODE_ENV|NODE_TEST_CONTEXT|JEST_WORKER_ID|VITEST\w*|PYTEST_\w*)$/
const ALREVES: Record<Valor, Valor> = { si: "no", no: "si", externo: "?", "?": "?" }

export function flujo(codigo: string, python: boolean, recibido: Recibido) {
  // Un texto de varias líneas es una sola pieza: sus saltos no empiezan otra instrucción.
  const visible = CambioLogica.enmascarar(codigo, python ? "x.py" : "x.js").replace(/"[^"]*"/g, (m) =>
    m.replaceAll("\n", " "),
  )
  const piezas: Pieza[] = []
  const donde = new Map<string, number[]>()
  let linea = 0
  let salto = -1
  for (const m of visible.matchAll(PIEZA)) {
    const primera = !piezas.length || (salto >= 0 && salto < m.index)
    while (salto < m.index && (salto >= 0 || !piezas.length)) {
      if (salto >= 0) linea = salto + 1
      const sigue = visible.indexOf("\n", salto + 1)
      salto = sigue < 0 ? Infinity : sigue
    }
    const t = m[0] === "\uFEFF" ? ";" : m[0]
    piezas.push({ t, de: m.index, a: m.index + m[0].length, sangria: primera ? m.index - linea : undefined })
    if (!NOMBRE.test(t)) continue
    const sitios = donde.get(t)
    if (sitios) sitios.push(piezas.length - 1)
    else donde.set(t, [piezas.length - 1])
  }
  /** De cada paréntesis, el que le corresponde. */
  const pareja = new Map<number, number>()
  const pila: number[] = []
  for (const [i, { t }] of piezas.entries()) {
    if (ABRE.test(t)) pila.push(i)
    if (!CIERRA[t]) continue
    const abre = pila.pop()
    if (abre === undefined || piezas[abre]!.t !== CIERRA[t]) return
    pareja.set(abre, i).set(i, abre)
  }
  if (pila.length) return

  /** Nombres que algo entre llaves dentro de un texto puede cambiar: `${++fallos}`, `${lista.push(x)}`. */
  const enTextos = new Set(
    piezas.flatMap((p) =>
      p.t[0] !== '"'
        ? []
        : (codigo.slice(p.de, p.a).match(/\{[^{}]{1,300}\}/g) ?? []).flatMap((m) =>
            /\+\+|--|=|\(/.test(m) ? (m.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu) ?? []) : [],
          ),
    ),
  )
  const t = (i: number) => piezas[i]?.t ?? ""
  const es = (i: number, ...textos: string[]) => textos.every((x, k) => t(i + k) === x)
  /** Las piezas de fuera de los paréntesis que se abren dentro del rango. */
  const fuera = function* ([de, a]: Rango) {
    for (let i = de; i < a; i++) {
      yield i
      if (ABRE.test(t(i))) i = pareja.get(i)!
    }
  }
  const partir = (r: Rango, separa: RegExp): Rango[] => {
    const cortes = [...fuera(r)].filter((i) => separa.test(t(i)))
    return [r[0], ...cortes.map((i) => i + 1)].map((de, k) => [de, cortes[k] ?? r[1]] as const)
  }
  const dentro = (abre: number): Rango => [abre + 1, pareja.get(abre)!]
  /** A la pieza le falta algo detrás. `i++` y `valor!` ya están completos. */
  const pende = (i: number) =>
    PENDE.test(t(i)) && !/^(?:\+\+|--)$/.test(t(i)) && !(t(i) === "!" && /^[\p{L}\p{N}_$)\]]/u.test(t(i - 1)))
  /** Última pieza de la instrucción que empieza en `de`. Solo JavaScript. */
  const final = (de: number) => {
    for (let i = de; i < piezas.length; i++) {
      const abre = i
      if (ABRE.test(t(i))) i = pareja.get(i)!
      const sigue = piezas[i + 1]
      if (!sigue || sigue.t === ";" || CIERRA[sigue.t]) return i
      // El bloque de un `if` o un bucle acaba la instrucción aunque siga otra en la misma línea.
      if (t(abre) === "{" && /^(?:if|for|while|function|class)$/.test(t(de)) && !CONTINUA.test(sigue.t)) return i
      if (sigue.sangria === undefined || pende(i) || CONTINUA.test(sigue.t)) continue
      if (t(abre) === "(" && /^(?:if|for|while)$/.test(t(abre - 1))) continue
      return i
    }
    return piezas.length - 1
  }
  const texto = (i: number) => (t(i)[0] === '"' ? codigo.slice(piezas[i]!.de + 1, piezas[i]!.a - 1) : undefined)

  const pendientes = new Set<string>()
  const vistos = new Map<string, Valor>()
  /** Lo que se le dio al declararlo, si no consta que nadie lo cambie después. */
  const inicial = (nombre: string): Rango | undefined => {
    const sitios = donde.get(nombre) ?? []
    const [declara] = sitios
    if (declara === undefined || sitios.length > 200 || enTextos.has(nombre)) return
    if (python ? piezas[declara]!.sangria === undefined : !/^(?:const|let|var)$/.test(t(declara - 1))) return
    if (t(declara + 1) !== "=") return
    const cambia = sitios.slice(1).some((i) => {
      if (/^(?:const|let|var|\+\+|--|for|as|global|nonlocal|def|function|class|lambda|\.\.\.|\*)$/.test(t(i - 1)))
        return true
      if (t(i - 1) === "." || t(i - 1) === "?.") return false
      if (/^(?:=>|as|satisfies)$/.test(t(i + 1)) || t(i - 1) === "=>" || t(i - 1) === "delete" || t(i - 1) === "del")
        return true
      // `a.b[c] = d`, `a.b.push(c)`.
      let k = i + 1
      while (/^(?:\?\.|[.[!])$/.test(t(k))) {
        if (MUTA.test(t(k + 1)) && t(k) !== "[") return true
        k = t(k) === "[" ? pareja.get(k)! + 1 : t(k) === "!" || t(k + 1) === "[" ? k + 1 : k + 2
      }
      if (ESCRIBE.test(t(k)) || reparte(i)) return true
      // Leer una parte suya no la cambia. Lo demás, si no consta que solo la mira, puede guardarla con otro nombre.
      return k === i + 1 && !soloMira(i)
    })
    if (cambia) return
    const de = declara + 2
    return [de, (python ? finLinea(de) : final(de)) + 1]
  }
  /** El programa define su propia función con ese nombre. */
  const propias = new Map<string, boolean>()
  const propia = (nombre: string) => {
    const sabido = propias.get(nombre)
    if (sabido !== undefined) return sabido
    const es = !!donde
      .get(nombre)
      ?.some((i) => /^(?:def|function|const|let|var|import)$/.test(t(i - 1)) || (python && t(i + 1) === "="))
    propias.set(nombre, es)
    return es
  }
  /** El nombre está en una condición, en una comparación, en lo que recorre un bucle o entre los datos de algo que no lo modifica. */
  const soloMira = (i: number): boolean => {
    const compara = /^(?:[=!]={1,2}|[<>]=?|[-+*/%])$/
    if (compara.test(t(i - 1)) || compara.test(t(i + 1))) return true
    if (/^(?:in|of)$/.test(t(i - 1))) return true
    if (python) {
      let de = i
      while (de > 0 && i - de < 60 && piezas[de]!.sangria === undefined) de--
      if (/^(?:if|elif|while)$/.test(t(de)) && contenedor(i) === undefined) return true
    }
    let abre = contenedor(i)
    // Un paréntesis que solo agrupa pertenece a lo que lo rodea.
    while (abre !== undefined && t(abre) === "(" && !NOMBRE.test(t(abre - 1))) {
      if (t(pareja.get(abre)! + 1) === "=>") return false
      abre = contenedor(abre)
    }
    if (abre === undefined || t(abre) !== "(" || t(pareja.get(abre)! + 1) === "=>") return false
    const quien = t(abre - 1)
    if (/^(?:if|elif|while|for|switch|not|and|or)$/.test(quien)) return true
    return MIRA.test(quien) && (t(abre - 2) === "." || !propia(quien))
  }
  /** Forma parte de una asignación o de un recorrido con varios destinos: `a, b = f()`, `[a, b] = c`. */
  const reparte = (i: number) => {
    if (t(i + 1) !== "," && t(i - 1) !== ",") return false
    for (let k = i + 1; k < i + 60 && piezas[k] && piezas[k]!.sangria === undefined; k++) {
      if (ABRE.test(t(k))) k = pareja.get(k)!
      else if (/^(?:=|in|of)$/.test(t(k))) return true
      else if (!NOMBRE.test(t(k)) && !/^[,)\]}*.]$/.test(t(k))) return false
    }
    return false
  }
  const contenedor = (i: number) => {
    for (let k = i - 1; k >= 0 && i - k < 400; k--) {
      if (CIERRA[t(k)]) k = pareja.get(k)!
      else if (ABRE.test(t(k))) return k
    }
  }
  const finLinea = (de: number) => {
    for (let i = de; i < piezas.length; i++) {
      if (ABRE.test(t(i))) i = pareja.get(i)!
      if (!piezas[i + 1] || (piezas[i + 1]!.sangria !== undefined && t(i) !== "\\")) return i
    }
    return piezas.length - 1
  }
  const deNombre = (nombre: string, recorre: boolean): Valor => {
    const clave = `${recorre} ${nombre}`
    const ya = vistos.get(clave)
    if (ya) return ya
    if (pendientes.has(clave) || pendientes.size > 8) return "?"
    pendientes.add(clave)
    const r = inicial(nombre)
    const v = r ? valor(r, recorre) : "?"
    pendientes.delete(clave)
    vistos.set(clave, v)
    return v
  }
  const numero = (r: Rango): number | undefined => {
    if (r[1] - r[0] === 2 && t(r[0]) === "-") {
      const n = numero([r[0] + 1, r[1]])
      return n === undefined ? undefined : -n
    }
    if (r[1] - r[0] === 3 && es(r[0] + 1, ".", "length")) return valor([r[0], r[0] + 1], true) === "no" ? 0 : undefined
    if (r[1] - r[0] !== 1) return
    if (/^\d+$/.test(t(r[0]))) return Number(t(r[0]))
    if (!NOMBRE.test(t(r[0]))) return
    const dado = inicial(t(r[0]))
    const [de, a] = dado ?? [0, 0]
    const signo = t(de) === "-" ? 1 : 0
    return a - de === 1 + signo && /^\d+$/.test(t(a - 1)) ? Number(t(a - 1)) * (signo ? -1 : 1) : undefined
  }
  /** El propio programa puede darse las variables. */
  const escribeEntorno =
    /\bdotenv\b|\bloadEnvFile\b|\benv(?:iron)?\s*(?:\.\s*[A-Za-z_]\w*|\[[^\]\n]*\])\s*(?:\?\?|\|\|)?=(?![=>])|\benviron\s*\.\s*(?:setdefault|update)\b|\bputenv\b|\bassign\s*\(\s*process\b/.test(
      codigo,
    )
  const entorno = (nombre: string | undefined): Valor =>
    nombre === undefined || escribeEntorno || HABITUAL.test(nombre) || (recibido.entorno?.has(nombre) ?? true)
      ? "?"
      : "externo"
  const argumentos = (): Valor => (recibido.argumentos ? "?" : "externo")

  /** Lee del entorno o de los argumentos algo que puede no estar. */
  const ajeno = ([de, a]: Rango): Valor | undefined => {
    if (python) {
      const i = es(de, "os", ".") ? de + 2 : de
      const get = es(i, "environ", ".", "get", "(") ? i + 3 : es(i, "getenv", "(") ? i + 1 : undefined
      if (get !== undefined && pareja.get(get) === a - 1)
        return partir(dentro(get), /^,$/).length === 1 ? entorno(texto(get + 1)) : "?"
      const v = es(de, "sys", ".", "argv") ? de + 3 : es(de, "argv") ? de + 1 : undefined
      if (v !== undefined && es(v, "[") && pareja.get(v) === a - 1 && es(v + 1, "1", ":")) return argumentos()
      return
    }
    if (!es(de, "process", ".")) return
    if (es(de + 2, "env", ".") && de + 5 === a) return entorno(t(de + 4))
    if (es(de + 2, "env", "[") && pareja.get(de + 3) === a - 1) return entorno(texto(de + 4))
    if (!es(de + 2, "argv")) return
    if (es(de + 3, "[") && pareja.get(de + 3) === a - 1) return Number(t(de + 4)) >= 2 ? argumentos() : "?"
    if (es(de + 3, ".", "slice", "(", "2", ")") && de + 8 === a) return argumentos()
    if (es(de + 3, ".", "includes", "(") && pareja.get(de + 5) === a - 1) return argumentos()
  }
  const cuantosArgumentos = ([de, a]: Rango) =>
    python
      ? es(de, "len", "(", "sys", ".", "argv", ")") && de + 6 === a
      : es(de, "process", ".", "argv", ".", "length") && de + 5 === a

  const compara = (izquierda: Rango, op: string, derecha: Rango): Valor => {
    if (python && es(izquierda[0], "__name__") && op === "==") {
      const principal = texto(derecha[0]) === "__main__"
      return recibido.importado ? (principal ? "no" : "?") : principal ? "si" : "no"
    }
    if (
      python &&
      op === "in" &&
      es(derecha[0], "sys", ".", "argv") &&
      (derecha[1] === derecha[0] + 3 || ajeno(derecha))
    )
      return t(izquierda[0])[0] === '"' ? argumentos() : "?"
    if (python && op === "in" && es(derecha[0], "os", ".", "environ") && derecha[0] + 3 === derecha[1])
      return entorno(texto(izquierda[0]))
    if (cuantosArgumentos(izquierda)) {
      // El intérprete y el guion ya cuentan: solo falta algo si se piden más.
      const faltan = (numero(derecha) ?? 0) - (python ? 1 : 2) + (op === ">" ? 1 : 0)
      return /^>=?$|^={2,3}$/.test(op) && faltan > 0 ? argumentos() : "?"
    }
    const [a, b] = [numero(izquierda), numero(derecha)]
    if (a !== undefined && b !== undefined) {
      const cumple = { "<": a < b, ">": a > b, "<=": a <= b, ">=": a >= b }[op]
      return cumple === undefined ? "?" : cumple ? "si" : "no"
    }
    if (!/^(?:={2,3}|[<>]=?)$/.test(op)) return "?"
    // Lo que falta cuenta como cero o como nada: nunca es el mayor ni es igual a algo que sí está.
    const falta = (lado: Rango, otro: Rango) =>
      valor(lado, false) === "externo" && valor(otro, false) !== "no" ? "externo" : "?"
    if (op === "<" || op === "<=") return falta(derecha, izquierda)
    if (op === ">" || op === ">=") return falta(izquierda, derecha)
    return falta(izquierda, derecha) === "?" ? falta(derecha, izquierda) : "externo"
  }

  const recorrido = (r: Rango): Valor => {
    const [de, a] = r
    const ultimo = a - 1
    if (ABRE.test(t(de)) && pareja.get(de) === ultimo) {
      if (ultimo === de + 1) return "no"
      if (es(de + 1, "...") || es(de + 1, ".", ".", ".")) return valor([de + (es(de + 1, "...") ? 2 : 4), ultimo], true)
      const desde = [...fuera([de + 1, ultimo])].find((i) => t(i) === "for")
      if (!python || desde === undefined) return "si"
      const sobre = recorridoDe([desde, ultimo])
      return sobre && sobre.valor !== "si" ? sobre.valor : "?"
    }
    if (t(ultimo) !== ")") return "?"
    const abre = pareja.get(ultimo)!
    const funcion = t(abre - 1)
    const dados = ultimo === abre + 1 ? [] : partir([abre + 1, ultimo], /^,$/)
    const pasa = (dado: Rango | undefined): Valor => {
      const v = dado ? valor(dado, true) : "?"
      return v === "si" ? "?" : v
    }
    if (python && abre === de + 1) {
      if (/^(?:list|tuple|set|dict)$/.test(funcion) && !dados.length) return "no"
      if (PASA_PYTHON.test(funcion)) return pasa(dados[0])
      if (funcion === "zip") return dados.map(pasa).find((v) => v !== "?") ?? "?"
      if (/^(?:map|filter)$/.test(funcion)) return pasa(dados[1])
      if (funcion !== "range") return "?"
      const [x, y] = dados.length > 1 ? dados : [undefined, dados[0]]
      const [desde, hasta] = [x ? numero(x) : 0, y && numero(y)]
      if (dados.length < 3 && desde !== undefined && hasta !== undefined) return hasta > desde ? "si" : "no"
      return y && valor(y, false) === "externo" ? "externo" : "?"
    }
    if (python) return /^(?:items|keys|values)$/.test(funcion) && es(abre - 2, ".") ? pasa([de, abre - 2]) : "?"
    if (es(de, "new") && /^(?:Set|Map)$/.test(funcion)) return dados.length ? pasa(dados[0]) : "no"
    if (abre === de + 3 && es(de, "Object", ".")) return pasa(dados[0])
    if (abre === de + 3 && es(de, "Array", ".", "from")) {
      const largo = dados[0]
      if (largo && es(largo[0], "{", "length", ":"))
        return valor([largo[0] + 3, partir(dentro(largo[0]), /^,$/)[0]![1]], false)
      return pasa(largo)
    }
    if (abre === de + 1 && funcion === "Array" && dados.length === 1) return valor(dados[0]!, false)
    return es(abre - 2, ".") && (PASA_JS.test(funcion) || funcion === "fill") ? pasa([de, abre - 2]) : "?"
  }

  /** Si se cumple, o si tiene algún elemento cuando `recorre`. */
  const valor = (r: Rango, recorre: boolean): Valor => {
    const [de, a] = r
    if (a <= de || a - de > 2000) return "?"
    const propio = ajeno(r)
    if (propio) return propio
    if (
      t(de) === "(" &&
      pareja.get(de) === a - 1 &&
      !(python && (a - de === 2 || partir(dentro(de), /^,$|^for$/).length > 1))
    )
      return valor(dentro(de), recorre)
    if (t(de) === "await") return valor([de + 1, a], recorre)
    const niveles = [...fuera(r)]
    if (niveles.some((i) => (python ? /^(?:if|lambda)$/ : /^(?:\?|=>|,)$/).test(t(i)))) return "?"
    const alguna = partir(r, python ? /^or$/ : /^(?:\|\||\?\?)$/)
    if (alguna.length > 1) {
      const vistas = alguna.map((x) => valor(x, recorre))
      if (vistas.includes("si")) return "si"
      if (vistas.includes("?")) return "?"
      return vistas.includes("externo") ? "externo" : "no"
    }
    const todas = partir(r, python ? /^and$/ : /^&&$/)
    if (todas.length > 1) {
      const vistas = todas.map((x) => valor(x, recorre))
      return (["no", "externo", "?"] as const).find((v) => vistas.includes(v)) ?? "si"
    }
    if (t(de) === (python ? "not" : "!")) return ALREVES[valor([de + 1, a], false)]
    const op = niveles.find((i) => /^(?:[=!]={1,2}|[<>]=?)$/.test(t(i)) || (python && /^(?:in|is)$/.test(t(i))))
    if (op !== undefined && t(op - 1) !== "not") return compara([de, op], t(op), [op + 1, a])
    if (op !== undefined) return "?"
    if (a - de === 1) {
      const x = t(de)
      if (/^(?:false|null|undefined|NaN|None|False|0)$/.test(x)) return "no"
      if (/^(?:true|True|[1-9]\d*)$/.test(x)) return "si"
      if (/^\d/.test(x)) return "?"
      if (x[0] === '"') return x.length === 2 ? "no" : "si"
      if (!NOMBRE.test(x)) return "?"
      if (python && recorre && gastado(x, de)) return "no"
      return deNombre(x, recorre)
    }
    if (recorre) return recorrido(r)
    if (t(a - 1) === ")" && pareja.get(a - 1) === de + 1 && NUMERICA.test(t(de))) {
      const v = valor(partir([de + 2, a - 1], /^,$/)[0]!, false)
      return v === "si" ? "?" : v
    }
    if (NOMBRE.test(t(de)) && t(de + 1) === "[" && pareja.get(de + 1) === a - 1)
      return deNombre(t(de), true) === "externo" ? "externo" : "?"
    if (a - de === 3 && es(de + 1, ".", "length")) return valor([de, de + 1], true)
    return python && ABRE.test(t(de)) && a === de + 2 ? "no" : "?"
  }
  /** Un generador que ya se recorrió no da nada la segunda vez. */
  const gastado = (nombre: string, aqui: number) => {
    const r = inicial(nombre)
    if (!r || r[1] > aqui) return false
    const generador =
      (t(r[0]) === "(" && pareja.get(r[0]) === r[1] - 1 && [...fuera(dentro(r[0]))].some((i) => t(i) === "for")) ||
      /^(?:iter|map|filter|zip)$/.test(t(r[0]))
    return (
      generador &&
      donde.get(nombre)!.some((i) => {
        if (i < r[1] || i >= aqui || piezas[i]!.sangria !== undefined) return false
        return (
          (t(i - 1) === "(" && t(i + 1) === ")" && CONSUME.test(t(i - 2))) || (t(i - 1) === "in" && t(i + 1) === ":")
        )
      })
    )
  }
  /** Lo que recorre un `for`: `de` es la propia palabra. En una lista por comprensión acaba en el siguiente `for` o `if`. */
  const recorridoDe = (r: Rango) => {
    const niveles = [...fuera([r[0] + 1, r[1]])]
    const en = niveles.find((i) => t(i) === (python ? "in" : "of"))
    if (en === undefined) return
    const fin = niveles.find((i) => i > en && (python ? /^(?:for|if|async|:)$/ : /^$/).test(t(i))) ?? r[1]
    return { valor: valor([en + 1, fin], true), fin }
  }

  /** Se cumple seguro, o se cumple porque falta lo que la orden no dio. */
  const cumple = ([de, a]: Rango): boolean => {
    if (t(de) === "(" && pareja.get(de) === a - 1) return cumple(dentro(de))
    const v = valor([de, a], false)
    if (v !== "?") return v === "si"
    return t(de) === (python ? "not" : "!") && valor([de + 1, a], false) === "externo"
  }

  /** `i < tope` con `i` empezando ya en el tope. `inicio` es la primera parte del `for`. */
  const sinVueltas = (inicio: Rango, [de, a]: Rango) => {
    if (a - de < 3 || t(de + 1) !== "<" || !es(inicio[0] + 1, t(de), "=")) return false
    const desde = numero([inicio[0] + 3, partir([inicio[0] + 3, inicio[1]], /^,$/)[0]![1]])
    const tope = numero([de + 2, a])
    return desde !== undefined && tope !== undefined && desde >= tope
  }

  return {
    sinVueltas,
    propia,
    piezas,
    donde,
    pareja,
    t,
    es,
    fuera,
    partir,
    dentro,
    contenedor,
    final,
    finLinea,
    valor,
    cumple,
    recorridoDe,
    visible,
  }
}
export type Flujo = NonNullable<ReturnType<typeof flujo>>

export * as FlujoPrograma from "./flujo-programa"
