import type { SessionV1 } from "@opencode-ai/core/v1/session"
import path from "node:path"
import { CambioLogica } from "./cambio-logica"
import { Continuidad } from "./continuidad"
import { OrdenShell } from "./orden-shell"
import { ProgramaComprobacion } from "./programa-comprobacion"

/** Marca del aviso. Queda en el historial guardado: reiniciar o compactar no da otra oportunidad. */
export const MARCA = "lazunox_comprobacion"
export const activo = (env: NodeJS.ProcessEnv = process.env) => env.LAZUNOX_COMPROBACION !== "0"

/** `pedir`: falta comprobar. `contraejemplo`: se vio un fallo y la versión final no lo ha superado. Una vez cada uno por pedido. */
export type Aviso = "pedir" | "contraejemplo"

export type Estado =
  | "no_aplica"
  | "suficiente"
  /** Nada posterior al último cambio, o solo las pruebas que ya existían. */
  | "ninguna"
  /** Hubo una comprobación, pero no permite confirmar el resultado. */
  | "insuficiente"
  /** La comprobación es de una versión anterior del código. */
  | "anterior"
  | "fallida"

export interface Resultado {
  estado: Estado
  nivel?: CambioLogica.Nivel
  archivos: string[]
  rutas: string[]
  /** La última comprobación que se ejecutó encontró una diferencia, aunque después se editara. */
  fallo: boolean
  /** Por qué no basta la comprobación hecha. */
  motivo?: "copia" | "casos" | "contraste" | "salida" | "arranque" | "sueltas"
  /** La comprobación vale, pero no se puede asegurar que combine bien las entradas. No retiene el cierre. */
  corta?: boolean
}

/**
 * Parches ya leídos: entre dos instantáneas el resultado no cambia. Vive lo que dura una ejecución del bucle, así que cancelar, fallar o
 * agotar el presupuesto la libera, y un pedido nuevo empieza de cero.
 */
export function leidos() {
  const parches = new Map<string, { patch: string; binary: boolean }>()
  let actual: string | undefined
  return {
    de(pedido: string | undefined) {
      if (pedido !== actual) parches.clear()
      actual = pedido
      return parches
    },
  }
}
export type Leidos = ReturnType<typeof leidos>

/** Contenido que las herramientas no guardan: lo aporta quien tiene las instantáneas de cada paso. */
export type Parches = ReadonlyMap<string, string>
export const clave = (messageID: string, archivo: string) => `${messageID}\n${path.normalize(archivo)}`

/** El programa sin comillas, carpeta ni extensión: vale igual `node`, `"C:\\…\\node.exe"` o una ruta absoluta. */
const normal = (texto: string) =>
  texto
    .replace(
      /^(?:"(?:[^"]*[\\/])?([^"\\/]+)"|'(?:[^']*[\\/])?([^'\\/]+)'|(?:[^\s"'\\/]*[\\/])+([^\s"'\\/]+))(?=\s|$)/,
      (_, a, b, c) => a ?? b ?? c,
    )
    .replace(/^(\S+)\.exe(?=\s|$)/i, "$1")
const INTERPRETE =
  /^(?:\$\{?\w*(?:PYTHON|NODE|BUN|RUBY)\w*\}?|node|nodejs|bun|deno|tsx|ts-node|python[\d.]*|py|ruby|php|perl|Rscript|lua|julia|elixir|swift|go|cargo|dotnet|java|kotlin|scala|dart|make|npm|pnpm|yarn|pytest|jest|vitest|mocha|phpunit|rspec|gradlew?|mvn)(?=\s|$)/
const CORREDOR =
  /^(?:(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?test\S*|(?:go|cargo|dotnet|deno|swift|dart|mix|gradlew?|mvn|make)\s+(?:\S+\s+)*test\S*|node\s+(?:\S+\s+)*--test\S*|(?:\S*python[\d.]*|py)\s+-m\s+(?:pytest|unittest)|pytest|jest|vitest|mocha|phpunit|rspec)(?=\s|$)/i
/** Revisa la sintaxis, compila o lista, pero no llega a llamar a la lógica. */
const NO_EJERCE =
  /^(?:node|nodejs)\s+(?:\S+\s+)*(?:--check|-c)\b|^(?:php\s+-l|(?:ruby|perl)\s+(?:-\w*c))\b|^(?:python[\d.]*|py)\s+-m\s+(?:py_compile|compileall|json\.tool|pip|venv)\b|^(?:bun|deno)\s+(?:build|check|lint|fmt|install|add|x)\b|^(?:go|cargo|dotnet|swift)\s+(?:build|check|vet|fmt|clippy|mod|get|add|restore|install)\b|^(?:npm|pnpm|yarn|make|gradlew?|mvn)\b(?!.*\btest)|\s(?:-h|--(?:help|version|collect-only|dry-run|list|listTests|showConfig|no-run))(?=\s|$)/i
/** El programa no llegó a comparar: no cargó, no encontró algo o se escribió mal. */
const NO_CARGA =
  /\b(?:SyntaxError|IndentationError|ModuleNotFoundError|ERR_MODULE_NOT_FOUND)\b|Cannot find (?:module|package)|command not found|missing script|no tests? (?:found|ran|files)|No such file or directory|^(?:\S*[\\/])?node(?:\.exe)?: .*(?:bad option|requires an argument|not allowed)/im
/** Es la propia shell la que dice que no pudo lanzar la orden. */
const NO_LANZA =
  /^(?:\S*[\\/])?-?(?:zsh|bash|sh|dash|ksh|ash|env)(?:\.exe)?:.*(?:here.?document|permission denied|operation not permitted|not found|no such file|no matches found|no space left|read-only file system|too many open files|argument list too long|resource temporarily unavailable|cannot (?:fork|execute|create)|can't create|bad interpreter|exec format error|unmatched|(?:parse|syntax) error|unexpected (?:EOF|end of file))|\b(?:CommandNotFoundException|PSSecurityException)\b|is not recognized as an internal or external command/im
/** Una comparación que falló de verdad manda, aunque el texto comparado se parezca a un error de arranque. */
const COMPARO =
  /\bERR_ASSERTION\b|^\W*(?:[\w.]+\.)?Assertion(?:Failed)?Error(?=:|\s*$)|\bassertion\b.{0,200}\bfailed\b|^\s*--- FAIL\b|\bpanicked at\b|^\W*Expected\b[\s\S]{0,2000}?^\W*(?:Received|Actual)\b/im
/** Lo que una shell avisa sin dejar de ejecutar, como un idioma que no está instalado. */
const AVISA = /^.*\bwarning: .*$/gim
/** Por convención de las shells: 126, no se pudo ejecutar; 127, no se encontró. */
const noArranca = (exit: number, salida: string) => {
  if (COMPARO.test(salida)) return false
  const dicho = salida.replace(AVISA, "")
  return exit === 126 || exit === 127 || NO_CARGA.test(dicho) || NO_LANZA.test(dicho)
}
/** Termina con error si algo no coincide. Imprimir valores deja la comparación sin hacer. */
const CONTRASTA =
  /\bassert\w*\b|\bexpect\s*\(|\bthrow\b|\braise\b|\bpanic!?\s*\(|\bt\.(?:Fatal|Error)\w*\(|\b(?:process\.exit|sys\.exit|os\.Exit|System\.exit|exit)\s*\(\s*(?!0?\s*\))|\bexitCode\s*=\s*(?!0\b)|\bdie\b/
const RECORRE =
  /\bfor\b|\bwhile\b|\.(?:forEach|map|every|some|flatMap|each|times|upto|step)\b|\brange\s*\(|\bArray\.from\b|\b(?:it|test|describe)\.each\b|parametrize|\bfc\.(?:assert|property)\b|@given\b|\bquick\w*check\b/i
/** Los casos escritos uno a uno bastan cuando son bastantes. */
const CASOS = 8
const LEE = /^(?:git\s+(?:diff|status|log|show)|ls|cat|head|tail|echo|printf|pwd|wc|grep|rg|find|stat|sed\s+-n)\b/
const ESCRIBE =
  />|\btee\b|\bsed\s+(?:-\S+\s+)*-i|\b(?:mv|cp|rm|patch|install)\b|--(?:write|fix)\b|\bgit\s+(?:apply|checkout|restore|stash|reset|revert)\b|write|open\(/i

const soloLee = (orden: string) =>
  OrdenShell.segmentos(orden).every(
    (s) => LEE.test(s.texto) && !/>/.test(s.texto.replace(/\d?>&\d|\d?>>?\s*\/dev\/null/g, "")),
  )
const escapar = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const nombra = (texto: string, nombre: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}_])${escapar(nombre)}(?![\\p{L}\\p{N}_])`, "u").test(texto)
interface Edicion {
  archivo: string
  parche: string
  fin: number
  /** `write` deja el archivo entero: lo que hubiera antes ya no está. */
  completo?: string
  /** Orden de shell que lo escribió: puede llevar la comprobación detrás. */
  parte?: string
}

function deHerramienta(part: SessionV1.ToolPart, cwd: string, messageID: string, parches: Parches): Edicion[] {
  if (part.state.status !== "completed") return []
  const { input, metadata, time } = part.state
  const edicion = (archivo: unknown, parche: unknown, completo?: string) =>
    typeof archivo === "string" && typeof parche === "string"
      ? [{ archivo: path.resolve(cwd, archivo), parche, fin: time.end, completo }]
      : []
  if (part.tool === "apply_patch" && Array.isArray(metadata?.files))
    return metadata.files.flatMap((f: Record<string, unknown>) => edicion(f?.movePath ?? f?.filePath, f?.patch))
  if (part.tool === "write" && typeof input?.filePath === "string" && typeof input.content === "string") {
    const parche = parches.get(clave(messageID, path.resolve(cwd, input.filePath)))
    return edicion(
      input.filePath,
      parche ?? input.content.replace(/^/gm, "+"),
      parche === undefined ? input.content : undefined,
    )
  }
  if (part.tool === "edit" || part.tool === "multiedit")
    return edicion(input?.filePath, metadata?.filediff?.patch ?? metadata?.diff)
  return []
}

/** Turnos del asistente desde el último pedido de la persona. */
function turno(messages: readonly SessionV1.WithParts[]) {
  const inicio = messages.findLastIndex(Continuidad.pedidoReal)
  if (inicio === -1) return []
  const pedidos = new Set<string>()
  return messages.slice(inicio).flatMap((m) => {
    if (m.info.role === "user") pedidos.add(m.info.id)
    return m.info.role === "assistant" && pedidos.has(m.info.parentID) ? [{ info: m.info, parts: m.parts }] : []
  })
}

/** Archivos de código cuyo cambio solo está en las instantáneas: los escribió una orden, un ayudante o `write` sobre uno que ya existía. */
export function porResolver(messages: readonly SessionV1.WithParts[]) {
  return turno(messages).flatMap(({ info, parts }) => {
    const desde = parts.find((p) => p.type === "step-start")?.snapshot
    const hasta = parts.findLast((p) => p.type === "step-finish")?.snapshot
    const conParche = new Set(
      parts.flatMap((p) =>
        p.type === "tool" && p.tool !== "write"
          ? deHerramienta(p, info.path.cwd, info.id, new Map()).map((e) => path.normalize(e.archivo))
          : [],
      ),
    )
    if (!desde || !hasta) return []
    return [...new Set(parts.flatMap((p) => (p.type === "patch" ? p.files : [])))]
      .filter((f) => CambioLogica.esCodigo(f) && !conParche.has(path.normalize(f)))
      .map((archivo) => ({
        messageID: info.id,
        archivo,
        desde,
        hasta,
        /** `write` guardó el contenido entero: sin leer el disco ya se sabe lo máximo que pudo cambiar. */
        conocido: parts.some(
          (p) =>
            p.type === "tool" &&
            p.tool === "write" &&
            deHerramienta(p, info.path.cwd, info.id, new Map()).some(
              (e) => path.normalize(e.archivo) === path.normalize(archivo),
            ),
        ),
      }))
  })
}

/** Instantáneas del primer y el último paso del pedido, y los archivos que se vieron cambiar entre medio. */
export function extremos(messages: readonly SessionV1.WithParts[]) {
  const partes = turno(messages).flatMap((m) => m.parts)
  return {
    desde: partes.flatMap((p) => (p.type === "step-start" && p.snapshot ? [p.snapshot] : []))[0],
    hasta: partes.flatMap((p) => (p.type === "step-finish" && p.snapshot ? [p.snapshot] : [])).at(-1),
    vistos: new Set(partes.flatMap((p) => (p.type === "patch" ? p.files.map((f) => path.normalize(f)) : []))),
  }
}

/**
 * Compara lo que cambió en el pedido con lo que se ejecutó DESPUÉS del último cambio. Solo hechos: lo que diga la respuesta no cuenta.
 * `revertidos` son archivos que quedaron como estaban antes del pedido.
 */
export function resumir(
  messages: readonly SessionV1.WithParts[],
  parches: Parches = new Map(),
  revertidos: ReadonlySet<string> = new Set(),
): Resultado {
  const pasos = turno(messages)
  const ediciones = pasos.flatMap(({ info, parts }) => {
    const directas = parts.flatMap((p) => (p.type === "tool" ? deHerramienta(p, info.path.cwd, info.id, parches) : []))
    const vistas = new Set(directas.map((e) => path.normalize(e.archivo)))
    const ajenas = parts
      .flatMap((p) => (p.type === "patch" ? p.files : []))
      .filter((f) => !vistas.has(path.normalize(f)))
    const terminadas = parts.flatMap((p) =>
      p.type === "tool" && p.state.status === "completed"
        ? [{ part: p, ...p.state.time, orden: p.state.input?.command }]
        : [],
    )
    return [
      ...directas,
      ...ajenas.flatMap((archivo): Edicion[] => {
        const parche = parches.get(clave(info.id, archivo))
        if (parche === undefined) return []
        const posibles = terminadas.filter((t) => typeof t.orden !== "string" || !soloLee(t.orden))
        const autora =
          posibles.findLast(
            (t) => typeof t.orden === "string" && t.orden.includes(path.basename(archivo)) && ESCRIBE.test(t.orden),
          ) ?? posibles.at(-1)
        return [
          { archivo, parche, fin: autora?.end ?? info.time.completed ?? info.time.created, parte: autora?.part.id },
        ]
      }),
    ]
  })
  const nombres = new Set(ediciones.map((e) => ProgramaComprobacion.modulo(e.archivo)))
  // Un archivo nuevo que contrasta otro módulo del pedido es la comprobación, no el cambio.
  const deComprobar = (e: Edicion) =>
    CambioLogica.esPrueba(e.archivo) ||
    (/\bassert\w*\b|\bexpect\s*\(|\bexit(?:Code)?\b/.test(e.parche) &&
      !/^[- ]/m.test(e.parche.replace(/^(?:---|\+\+\+|@@|diff |index |new file|===|Index:|\\).*$/gm, "")) &&
      [...nombres].some((n) => n !== ProgramaComprobacion.modulo(e.archivo) && nombra(e.parche, n)))
  const logica = new Map<string, { nivel?: CambioLogica.Nivel; lineas: string[]; parches: string[]; fin: number }>()
  let primera = Infinity
  let ultima = 0
  let autora: string | undefined
  for (const e of ediciones) {
    const archivo = path.normalize(e.archivo)
    if (!CambioLogica.esCodigo(archivo) || revertidos.has(archivo) || deComprobar(e)) continue
    const lineas = CambioLogica.lineas(e.parche, archivo)
    if (!lineas.length) continue
    const previo = logica.get(archivo)
    const nivel = CambioLogica.nivel(lineas, archivo)
    logica.set(archivo, {
      nivel: previo?.nivel === "calculo" ? previo.nivel : (nivel ?? previo?.nivel),
      lineas: [...(previo?.lineas ?? []), ...lineas],
      parches: [...(previo?.parches ?? []), e.parche],
      fin: Math.max(previo?.fin ?? 0, e.fin),
    })
    // Tras tocar la lógica, cualquier otro cambio en ese archivo deja vieja la comprobación.
    if (!logica.get(archivo)!.nivel || e.fin < ultima) continue
    primera = Math.min(primera, e.fin)
    ultima = e.fin
    autora = e.parte
  }
  const cambiados = [...logica].filter(([, c]) => c.nivel)
  const archivos = cambiados.map(([archivo]) => path.basename(archivo))
  const rutas = cambiados.map(([archivo]) => archivo)
  if (!cambiados.length) return { estado: "no_aplica", archivos, rutas, fallo: false }
  const nivel: CambioLogica.Nivel = cambiados.some(([, c]) => c.nivel === "calculo") ? "calculo" : "decision"
  const auxiliares = ediciones.filter((e) => !logica.get(path.normalize(e.archivo))?.nivel)
  const objetivos = cambiados.map(([ruta, c]) => ({
    ruta,
    nombres: [...new Set([ProgramaComprobacion.modulo(ruta), ...CambioLogica.simbolos(c.parches.join("\n"))])].filter(
      (n) => n.length > 1,
    ),
  }))
  /** Lo añadido en el pedido a un archivo de prueba, tal como estaba al arrancar la orden. */
  const escrito = (archivo: string, hasta: number) =>
    auxiliares
      .filter((e) => path.normalize(e.archivo) === archivo && e.fin <= hasta)
      .reduce<string[]>((lineas, e) => {
        if (e.completo !== undefined) return e.completo.split("\n")
        const lado = (signo: string) =>
          e.parche
            .split("\n")
            .flatMap((l) => (l.startsWith(signo) && !l.startsWith(signo.repeat(3)) ? [l.slice(1)] : []))
        const [mas, menos] = [lado("+"), new Set(lado("-"))]
        return [...lineas.filter((l) => !menos.has(l) && !mas.includes(l)), ...mas]
      }, [])
      .join("\n")

  const evaluar = (segmento: OrdenShell.Segmento, previos: string[], c: Corrida) => {
    const texto = normal(segmento.texto)
    const cwd = ProgramaComprobacion.carpetaEfectiva(c.carpeta, previos)
    if (cwd === undefined) return
    const palabras = [...texto.replace(/<<[\s\S]*$/, "").matchAll(/"([^"]*)"|'([^']*)'|([^\s"']+)/g)].map(
      (m) => m[1] ?? m[2] ?? m[3]!,
    )
    // Un guion propio también se puede llamar directamente.
    const directo = ediciones.some((e) => path.basename(e.archivo) === palabras[0])
    if (!(INTERPRETE.test(texto) || directo) || NO_EJERCE.test(texto)) return
    const proyecto =
      ProgramaComprobacion.dentro(c.raiz, cwd) || cambiados.some(([ruta]) => ProgramaComprobacion.dentro(cwd, ruta))
    const corredor = CORREDOR.exec(texto)
    if (corredor && !proyecto) return
    const filtros = corredor ? filtrosDe(texto.slice(corredor[0].length)) : []
    const escritos = [...new Set(auxiliares.filter((e) => e.fin <= c.inicio).map((e) => path.normalize(e.archivo)))]
    const citados = escritos.filter((a) => palabras.some((w) => path.resolve(cwd, w) === a))
    const usados = citados.length
      ? citados
      : corredor
        ? escritos.filter(
            (a) =>
              CambioLogica.esPrueba(a) &&
              ProgramaComprobacion.dentro(cwd, a) &&
              (!filtros.length || filtros.some((f) => elige(f, cwd, a))),
          )
        : []
    const python =
      /^(?:py|python[\d.]*|pytest|\$\{?\w*PYTHON\w*\}?)(?=\s|$)/.test(texto) || usados.some((a) => a.endsWith(".py"))
    const programa = (codigo: string, base: string): ProgramaComprobacion.Programa => ({ codigo, base, python })
    const enOrden = usados.length || corredor ? undefined : ProgramaComprobacion.enLinea(texto)
    // El guion puede haberse escrito en la misma orden, con un documento en línea.
    const guion = palabras.slice(directo ? 0 : 1).find((w) => /\.\w+$/.test(w) && !w.startsWith("-"))
    const programas = [
      ...usados.map((a) => programa(escrito(a, c.inicio), path.dirname(a))),
      ...(enOrden === undefined ? [] : [programa(enOrden, cwd)]),
      ...(usados.length || corredor || enOrden !== undefined || !guion
        ? []
        : previos
            .filter((t) => t.split("\n", 1)[0]!.includes(guion))
            .flatMap((t) => ProgramaComprobacion.enLinea(t) ?? [])
            .map((codigo) => programa(codigo, path.dirname(path.resolve(cwd, guion))))),
    ]
    const callado = !c.salida.trim() || c.salida.trim() === "(no output)"
    // El propio archivo cambiado, lanzado como programa, se ejercita si deja ver algo.
    const lanzado = objetivos.filter(
      ({ ruta }) =>
        !callado &&
        ((guion !== undefined && path.resolve(cwd, guion) === ruta) ||
          (/\s-m\s+([\w.]+)/.exec(texto)?.[1] ?? "").split(".").join("/") ===
            path
              .relative(cwd, ruta)
              .replace(/\.\w+$/, "")
              .replaceAll("\\", "/")),
    )
    const temas = [
      ...new Set([
        ...programas.flatMap((p) => ProgramaComprobacion.ejerce(p, objetivos, proyecto)),
        ...lanzado.map((o) => o.ruta),
      ]),
    ]
    const codigo = programas.map(ProgramaComprobacion.limpio).join("\n")
    const contrasta = CONTRASTA.test(codigo)
    // Un tiempo agotado o una señal no demuestran ninguna diferencia.
    const parado = Number.isSafeInteger(c.exit) && c.exit !== 0 && noArranca(c.exit!, c.salida)
    const termino = Number.isSafeInteger(c.exit) && c.exit! >= 0 && c.exit! < 124
    const fallo = termino && c.exit !== 0 && !parado
    const datos = { id: JSON.stringify([cwd, texto]), temas, corredor: corredor !== null, alcance: filtros }
    if (corredor && !temas.length) {
      // Las pruebas que ya existían no dicen nada nuevo del cambio cuando pasan. Si fallan, sí.
      if (fallo) return { ...datos, resultado: "fallo" as const, existente: true }
      return termino && c.exit === 0 && segmento.acredita ? { ...datos, resultado: "existente" as const } : undefined
    }
    if (!temas.length) return
    if (fallo) return contrasta ? { ...datos, resultado: "fallo" as const } : undefined
    const debil = (motivo: NonNullable<Resultado["motivo"]>) => ({ ...datos, resultado: "debil" as const, motivo })
    if (parado) return debil("arranque")
    if (!termino || c.exit !== 0 || c.truncada) return debil("salida")
    if (!temas.some((t) => logica.get(t)?.nivel === "calculo")) {
      // Ver correr lo que cambió basta, si se ve algo y el fallo no quedó tapado.
      if (!contrasta && callado) return debil("contraste")
      return !segmento.acredita && (contrasta || /\b(?:\w*Error|Traceback|Exception|panic(?:ked)?)\b/.test(c.salida))
        ? debil("salida")
        : { ...datos, resultado: "bien" as const }
    }
    if (!contrasta) return debil("contraste")
    const crudo = programas.map((p) => p.codigo).join("\n")
    if (cambiados.some(([archivo, l]) => temas.includes(archivo) && CambioLogica.copia(l.lineas, crudo, archivo)))
      return debil("copia")
    if (!RECORRE.test(codigo) && (codigo.match(/\bassert\w*(?:\.\w+)?!?\s*\(?|\bexpect\s*\(/g)?.length ?? 0) < CASOS)
      return debil("casos")
    if (!segmento.acredita) return debil("salida")
    // Recorrer cada entrada por su lado no ejercita la operación que las combina.
    const vistas = programas.flatMap((p) => ProgramaComprobacion.combina(p, objetivos, proyecto) ?? [])
    if (vistas.includes("cruzada")) return { ...datos, resultado: "bien" as const }
    return vistas.includes("sueltas")
      ? debil("sueltas")
      : { ...datos, resultado: "bien" as const, corta: vistas.includes("corta") }
  }

  /** Fallos sin resolver. Que pase otra comprobación no los borra. */
  const pendientes = new Map<
    string,
    { paso: string; inicio: number; temas: string[]; existente: boolean; alcance: string[] }
  >()
  /** Pruebas del proyecto que ya fallaban antes de tocar la lógica. */
  const deAntes = new Set<string>()
  /** Cálculos comprobados sobre su última versión. */
  const cubiertos = new Set<string>()
  let bien = false
  let corta = false
  let anterior = false
  let motivo: Resultado["motivo"]
  for (const c of corridas(pasos)) {
    const partes = OrdenShell.segmentos(c.orden)
    for (const [i, segmento] of partes.entries()) {
      const r = evaluar(
        segmento,
        partes.slice(0, i).map((s) => s.texto),
        c,
      )
      if (!r) continue
      const existente = r.resultado === "existente" || ("existente" in r && r.existente === true)
      if (r.resultado === "fallo") {
        if (existente && (c.inicio < primera || deAntes.has(r.id))) {
          deAntes.add(r.id)
          continue
        }
        pendientes.set(r.id, { paso: c.paso, inicio: c.inicio, temas: r.temas, existente, alcance: r.alcance })
        continue
      }
      // La misma orden puede escribir el código y comprobarlo después, no antes.
      const propia =
        c.id === autora &&
        partes.slice(0, i).some((s) => ESCRIBE.test(s.texto)) &&
        !partes.slice(i + 1).some((s) => ESCRIBE.test(s.texto))
      const vigente = c.inicio >= ultima || propia
      if (r.resultado === "debil") {
        if (vigente) motivo = r.motivo
        else anterior = true
        continue
      }
      for (const [id, p] of pendientes) {
        // Dos llamadas de una misma respuesta pueden correr a la vez: un éxito simultáneo no corrige el fallo.
        if (p.paso === c.paso) continue
        const misma = id === r.id
        // Otra comprobación solo lo resuelve si contrasta lo mismo y entre medio se corrigió el código o se avisó de revisar cuál se equivoca.
        const cubre = p.existente
          ? r.corredor && (!r.alcance.length || (p.alcance.length > 0 && p.alcance.every((a) => r.alcance.includes(a))))
          : r.resultado === "bien" && p.temas.every((t) => r.temas.includes(t))
        const revisada =
          cubre &&
          (ediciones.some((e) => logica.has(path.normalize(e.archivo)) && e.fin >= p.inicio && e.fin <= c.inicio) ||
            propia ||
            contraejemplo(messages, p.inicio, c.inicio))
        if (misma || revisada) pendientes.delete(id)
      }
      if (r.resultado === "existente") continue
      for (const t of r.temas) if (propia || c.inicio >= logica.get(t)!.fin) cubiertos.add(t)
      if (vigente) {
        bien = true
        corta = "corta" in r && r.corta === true
      } else anterior = true
    }
  }
  const base = { nivel, archivos, rutas, fallo: pendientes.size > 0 }
  if (pendientes.size)
    return { ...base, estado: [...pendientes.values()].some((p) => p.inicio >= ultima) ? "fallida" : "anterior" }
  // Comprobar una cuenta no dice nada de otra que también cambió.
  const faltan = cambiados.flatMap(([ruta, l]) => (l.nivel === "calculo" && !cubiertos.has(ruta) ? [ruta] : []))
  if (bien && !faltan.length) return { ...base, estado: "suficiente", ...(corta ? { corta } : {}) }
  if (bien)
    return {
      ...base,
      rutas: faltan,
      archivos: faltan.map((f) => path.basename(f)),
      estado: motivo ? "insuficiente" : "ninguna",
      motivo,
    }
  if (motivo) return { ...base, estado: "insuficiente", motivo }
  return { ...base, estado: anterior ? "anterior" : "ninguna" }
}

/** Opciones cuyo valor va detrás, para no tomarlo por un archivo. */
const CON_VALOR =
  /^-(?:t|k|g|n|c|p|run|-(?:grep|testNamePattern|test-name-pattern|filter|config|timeout|reporter|project|workspace))$/
/** Archivos o nombres que eligen qué pruebas corren. Vacío: todas. */
const filtrosDe = (argumentos: string) =>
  [...argumentos.replace(/\d?>&?\s*\S+|<<[\s\S]*$/g, "").matchAll(/"([^"]*)"|'([^']*)'|([^\s"']+)/g)]
    .map((m) => m[1] ?? m[2] ?? m[3]!)
    .filter(
      (w, i, todas) => !w.startsWith("-") && !/^(?:run|watch|\d+)$/.test(w) && !CON_VALOR.test(todas[i - 1] ?? ""),
    )
    .map((w) => w.replace(/::.*$/, "").replace(/\/?\.{3}$/, "") || ".")
function elige(filtro: string, cwd: string, archivo: string) {
  if (ProgramaComprobacion.dentro(path.resolve(cwd, filtro), archivo)) return true
  const relativo = path.relative(cwd, archivo).replaceAll("\\", "/")
  if (/[*?{]/.test(filtro)) return path.matchesGlob(relativo, filtro) || path.matchesGlob(relativo, "**/" + filtro)
  const nombre = /\.[A-Za-z]+$/.test(filtro) && !relativo.endsWith(filtro) ? filtro.split(".").join("/") : filtro
  return relativo.includes(nombre.replace(/^\.\//, ""))
}

interface Corrida {
  id: string
  paso: string
  orden: string
  carpeta: string
  /** Carpeta del proyecto. Lo que corre fuera puede ser otra copia. */
  raiz: string
  inicio: number
  exit: number | null | undefined
  truncada: boolean
  salida: string
}

/** Órdenes terminadas, en orden. Una en segundo plano cuenta con el resultado de `shell_wait` y la hora en que arrancó. */
function corridas(pasos: ReturnType<typeof turno>): Corrida[] {
  const enMarcha = new Map<string, Omit<Corrida, "exit" | "truncada" | "salida"> | null>()
  return pasos.flatMap(({ info, parts }) =>
    parts.flatMap((part): Corrida[] => {
      if (part.type !== "tool" || part.metadata?.providerExecuted || part.state.status !== "completed") return []
      const { input, metadata, time, output } = part.state
      const fin = { exit: metadata?.exit, truncada: metadata?.truncated === true, salida: output }
      const shell = metadata?.shellId
      if (part.tool === "shell_wait") {
        const corrida = typeof shell === "string" && input?.shell_id === shell ? enMarcha.get(shell) : undefined
        if (!corrida) return []
        if (metadata?.running && !input.terminate && !metadata.interrupted) return []
        // El resultado se cuenta una vez. Cortada a mano no dice nada.
        enMarcha.set(shell, null)
        return input.terminate || metadata?.interrupted ? [] : [{ ...corrida, ...fin }]
      }
      if ((part.tool !== "bash" && part.tool !== "shell") || typeof input?.command !== "string") return []
      const carpeta = path.resolve(info.path.cwd, typeof input.workdir === "string" ? input.workdir : ".")
      // Sin repositorio la raíz guardada es la del disco: vale la carpeta de la sesión.
      const raiz = path.dirname(info.path.root) === info.path.root ? info.path.cwd : info.path.root
      const corrida = { id: part.id, paso: info.id, orden: input.command, carpeta, raiz, inicio: time.start }
      if (metadata?.running) {
        if (typeof shell === "string") enMarcha.set(shell, enMarcha.has(shell) ? null : corrida)
        return []
      }
      return metadata?.interrupted ? [] : [{ ...corrida, ...fin }]
    }),
  )
}

const contraejemplo = (messages: readonly SessionV1.WithParts[], desde: number, hasta: number) =>
  messages.some(
    (m) =>
      m.info.time.created >= desde &&
      m.info.time.created <= hasta &&
      m.parts.some((p) => p.type === "text" && p.metadata?.[MARCA] === "contraejemplo"),
  )

/** Respuestas del asistente en el pedido actual, sin contar las de pedidos anteriores que sigan visibles. */
export const pasosDados = (messages: readonly SessionV1.WithParts[]) => turno(messages).length

const SIN_EJECUTAR =
  /\b(?:no|sin|don't|do not|without)\s+(?:ejecutes|ejecutar|corras|correr|pruebes|probar|verifiques|verificar|compruebes|comprobar|run|running|test|testing|verify|verifying)\b/i
export const prohibe = (pedido: string) => SIN_EJECUTAR.test(pedido)

export function avisados(messages: readonly SessionV1.WithParts[]) {
  const inicio = messages.findLastIndex(Continuidad.pedidoReal)
  return new Set(
    (inicio === -1 ? [] : messages.slice(inicio)).flatMap((m) =>
      m.parts.flatMap((p) =>
        p.type === "text" && typeof p.metadata?.[MARCA] === "string" ? [p.metadata[MARCA] as string] : [],
      ),
    ),
  )
}

export const falta = (r: Resultado) => r.estado !== "no_aplica" && r.estado !== "suficiente"

/** Qué aviso toca, si toca alguno. `undefined` con un estado sin acreditar significa que ya se usaron las oportunidades. */
export function siguiente(r: Resultado, dados: ReadonlySet<string>): Aviso | undefined {
  if (!falta(r)) return
  if (r.fallo && !dados.has("contraejemplo")) return "contraejemplo"
  return dados.size ? undefined : "pedir"
}

const lista = (archivos: readonly string[]) => {
  const nombres = [...new Set(archivos)].filter((a) => /^[\p{L}\p{N}_.@ -]{1,80}$/u.test(a)).slice(0, 3)
  return nombres.length ? nombres.map((n) => `\`${n}\``).join(", ") : "el código"
}

/**
 * Indicación guardada junto al resultado de una herramienta. El modelo la lee antes de redactar la respuesta final, así que no cuesta otro
 * turno. `antes`: hay un cambio de lógica por comprobar. `repetir`: se editó después de comprobarlo. `ampliar`: la comprobación hecha se queda
 * corta. Una vez cada una por pedido.
 */
export const NOTA = "lazunox_comprobacion_nota"
export type Nota = (typeof NOTAS)[number]
const NOTAS = ["antes", "repetir", "ampliar"] as const

const notaDe = (part: SessionV1.Part) => {
  if (part.type !== "tool" || part.state.status !== "completed") return
  const nota = part.state.metadata?.[NOTA] as { tipo?: unknown; texto?: unknown } | undefined
  const tipo = NOTAS.find((n) => n === nota?.tipo)
  if (tipo && typeof nota?.texto === "string") return { tipo, texto: nota.texto }
}

/** Lo que se añade al resultado al enviarlo. Aparte del propio resultado: quien lo analiza no debe leer esto como salida del programa. */
export const textoNota = (part: SessionV1.Part) => {
  const nota = notaDe(part)
  return nota ? `\n\n<system-reminder>\n${nota.texto}\n</system-reminder>` : ""
}

export function notas(messages: readonly SessionV1.WithParts[]) {
  return new Set(turno(messages).flatMap((m) => m.parts.flatMap((p) => notaDe(p)?.tipo ?? [])))
}

/** Resultado recién obtenido donde cabe una indicación. */
export function anotable(messages: readonly SessionV1.WithParts[]) {
  const ultimo = turno(messages).at(-1)
  if (!ultimo || ultimo.info.error) return
  const part = ultimo.parts.findLast(
    (p) => p.type === "tool" && p.state.status === "completed" && !p.metadata?.providerExecuted,
  )
  return part?.type === "tool" && part.state.status === "completed" && !part.state.time.compacted
    ? { part, state: part.state }
    : undefined
}

/** Qué indicación toca tras este paso, si toca alguna. */
export function nota(r: Resultado, dadas: ReadonlySet<Nota>): { tipo: Nota; texto: string } | undefined {
  if (falta(r) && !dadas.has("antes"))
    return {
      tipo: "antes",
      texto: [
        `Cambiaste la lógica de ${lista(r.archivos)}. Cuando termines de editar y antes de escribir la respuesta final, haz una comprobación independiente. ${
          r.motivo ? POR_QUE[r.motivo] : "Repetir las pruebas que ya existían no la sustituye."
        }`,
        como(r),
        UNA_ORDEN,
        REPETIR,
        PRUDENCIA,
        "Escribe la respuesta final una sola vez, cuando ya esté comprobado: qué cambiaste, qué comprobaste y qué quedó sin comprobar.",
      ].join(" "),
    }
  if (r.estado === "anterior" && !dadas.has("repetir"))
    return {
      tipo: "repetir",
      texto: `Volviste a editar ${lista(r.archivos)} después de comprobarlo. Antes de responder, repite sobre esta versión la comprobación completa y las pruebas del proyecto relacionadas.`,
    }
  if (dadas.has("ampliar")) return
  if (r.estado === "insuficiente" && r.motivo)
    return {
      tipo: "ampliar",
      texto: [POR_QUE[r.motivo], "Complétala antes de escribir la respuesta final.", como(r), UNA_ORDEN].join(" "),
    }
  if (r.corta)
    return {
      tipo: "ampliar",
      texto:
        "La comprobación pasó, pero una de las entradas quedó fija o solo tomó unos pocos valores. Si admite más, repítela antes de responder cruzando muchos valores de esa entrada con magnitudes pequeñas, medianas y grandes de las demás. Si no admite más, no hace falta: sigue y responde.",
    }
}

const POR_QUE: Record<NonNullable<Resultado["motivo"]>, string> = {
  copia: "La comprobación que hiciste repite la misma fórmula del código, así que comparte sus errores.",
  casos: "La comprobación que hiciste cubre muy pocos valores para un cálculo que puede fallar solo con algunos.",
  sueltas:
    "La comprobación que hiciste varía cada entrada por separado, con las demás fijas, y así no se ven los fallos que solo aparecen al combinarlas.",
  contraste: "Imprimiste resultados, pero nada los comparó con un valor esperado.",
  salida: "La comprobación que hiciste no permite ver si falló: su salida o su código quedaron tapados o recortados.",
  arranque:
    "La comprobación que intentaste no llegó a arrancar, así que no dice nada del código. Lánzala de otra forma.",
}

const como = (r: Resultado) =>
  r.nivel === "calculo"
    ? "Llama al código modificado y recorre un rango barato, de cientos de casos, con los extremos y también los valores intermedios. Si el resultado depende de varias entradas, crúzalas en el mismo recorrido: magnitudes pequeñas, medianas y grandes de cada una con muchos valores de las demás. Variar una con las otras fijas no basta. Calcula cada valor esperado por otra vía: enteros, fracciones o decimales exactos, la operación inversa o contar paso a paso. No copies la fórmula del código ni la llames en los dos lados."
    : "Llama al código modificado con casos que pasen por lo que cambió y con otros que no, y compara cada uno con el resultado que se deduce del pedido."
const UNA_ORDEN =
  "Ejecútala como una sola orden que termine con error (assert) en la primera diferencia y muestre ese caso, sin tuberías ni nada detrás que tape su resultado."
const REPETIR =
  "Si aparece una diferencia, corrige la causa y repite la comprobación completa, junto con las pruebas del proyecto, sobre la última versión."
const PRUDENCIA =
  "Donde el pedido no fije una regla, acepta cualquier resultado razonable y no cambies lo que ya está bien. No amplíes el pedido ni dejes archivos nuevos. Si no puedes comprobarlo o no tienes permiso, dilo con claridad."

export function texto(aviso: Aviso, r: Resultado) {
  return [
    aviso === "contraejemplo"
      ? `Una comprobación de ${lista(r.archivos)} encontró una diferencia y la versión final no la ha superado. Usa ese caso como contraejemplo: averigua qué lado se equivoca y, si es el código, corrige la causa. Después repite la comprobación completa, junto con las pruebas del proyecto, sobre la última versión.`
      : `Cambiaste la lógica de ${lista(r.archivos)} y falta una comprobación independiente posterior al último cambio. ${
          r.motivo ? POR_QUE[r.motivo] : "Repetir las pruebas que ya existían no la sustituye."
        } Hazla ahora, antes de cerrar.`,
    como(r),
    UNA_ORDEN,
    aviso === "pedir" ? REPETIR : "",
    PRUDENCIA,
    "Al terminar responde de nuevo completo: qué cambiaste, qué comprobaste y qué quedó sin comprobar.",
  ]
    .filter(Boolean)
    .join(" ")
}

/** Lo que ve la persona cuando el pedido se cierra sin poder confirmar el cambio. */
export function limite(r: Resultado) {
  const de = lista(r.archivos)
  if (r.fallo && r.estado === "fallida")
    return `Aviso de Lazunox: una comprobación de ${de} falló y sigue sin resolverse, así que el cambio no está confirmado.`
  if (r.estado === "anterior")
    return `Aviso de Lazunox: ${de} se volvió a editar después de comprobarlo. La versión final quedó sin comprobar.`
  if (r.motivo === "arranque")
    return `Aviso de Lazunox: la comprobación de ${de} no llegó a arrancar, así que el cambio quedó sin comprobar.`
  if (r.estado === "insuficiente")
    return `Aviso de Lazunox: la comprobación de ${de} no basta para confirmar que el cambio sea correcto en todos los casos.`
  return `Aviso de Lazunox: el cambio en ${de} quedó sin una comprobación independiente.`
}

export * as ComprobacionCambio from "./comprobacion-cambio"
