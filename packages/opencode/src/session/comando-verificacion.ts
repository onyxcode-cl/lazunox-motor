import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { createHash } from "node:crypto"
import path from "node:path"
import { OrdenShell } from "./orden-shell"

const pruebas = [
  // Una sonda de existencia como test -d también puede buscar una ausencia deliberada.
  /^(?:bun|npm|pnpm|yarn) (?:run )?(?:test|typecheck|lint|build)(?= |$)/,
  /^(?:go|cargo|dotnet) (?:test|build)(?= |$)/,
  /^(?:deno test|node --test)(?= |$)/,
  /^(?:pytest|python3? -m (?:pytest|unittest))(?= |$)/,
  /^(?:(?:npx|bunx) )?(?:jest|vitest|eslint|tsc)(?= |$)/,
]

/** Identifica también el ejecutor de la prueba (p. ej. npx vitest), sin incluir argumentos. */
export function programa(orden: string) {
  for (const patron of pruebas) {
    const nombre = patron.exec(orden)?.[0]
    if (nombre) return nombre
  }
}

/** Solo declaraciones afirmativas simples en la condición. Nunca se ejecuta texto extraído de ella. */
export function exigidas(condicion: string) {
  const ordenes = new Set<string>()
  for (const texto of condicion.split(/[.;\n]+/)) {
    const frase = texto
      .replace(/\b(pasa|pasar) sin errores\b/gi, "$1")
      .replace(/\b(pass|passes) without errors\b/gi, "$1")
    if (/[?¿]|\b(?:no|sin|si|unless|if|without|not|o|or)\b/i.test(frase)) continue
    for (const parte of frase.split(/\s+(?:y|and)\s+/i)) {
      const match = /^`?([a-z0-9 -]+?)`? (?:pasa|debe pasar|passes|must pass)(?:$| (?:después de|tras|after) .+)/i.exec(
        parte.trim().replace(/[ \t]+/g, " "),
      )
      if (match && pruebas.some((p) => p.exec(match[1])?.[0] === match[1])) ordenes.add(igualar(match[1]))
    }
  }
  return ordenes
}

/** Clave local para comparar comprobaciones. No se envía al modelo ni se interpreta su salida. */
export function identificador(part: SessionV1.ToolPart): string | undefined {
  return termino(part) && part.state.status === "completed" ? clave(part.state.input)?.id : undefined
}

function termino(part: SessionV1.ToolPart) {
  if (part.tool !== "bash" && part.tool !== "shell") return false
  if (part.metadata?.providerExecuted || part.state.status !== "completed") return false
  const meta = part.state.metadata
  if (meta?.exit === 0 && meta.guionSinConfirmar) return false
  return !meta?.running && !meta?.interrupted && Number.isSafeInteger(meta?.exit) && meta.exit >= 0
}

/** `npm run test` y `npm test` son la misma prueba. */
const igualar = (orden: string) => orden.replace(/^(npm|pnpm|yarn) run test(?= |$)/, "$1 test")

function clave(input: SessionV1.ToolStateCompleted["input"]) {
  const command = input?.command
  const workdir = input?.workdir ?? "."
  if (typeof command !== "string" || typeof workdir !== "string" || command.length > 1024 || workdir.length > 4096)
    return undefined

  // Solo órdenes directas con argumentos simples. En una tubería o cadena el código puede ser de otra orden.
  if (!/^[\p{L}\p{N}._:@+,=/ \t-]+$/u.test(command)) return undefined
  const orden = igualar(command.trim().replace(/[ \t]+/g, " "))
  if (!programa(orden)) return undefined
  if (/ (?:-h|--(?:help|version|collect-only|dry-run|list|listTests|showConfig))(?= |$)/.test(orden)) return undefined
  return { id: JSON.stringify([workdir, orden]), orden, workdir }
}

interface Dato {
  /** Sin definir: se ve que es una prueba, pero no cuál. */
  id?: string
  orden: string
  workdir: string
  /** Un fallo suyo se habría visto en el código de salida. */
  acredita: boolean
  /** Lo demás de la orden no puede fallar por su cuenta: un código de error es de esta prueba. */
  sola: boolean
  /** Es la orden entera, sin nada alrededor. */
  directa: boolean
  /** Una orden opaca del plan pudo cambiar lo comprobado hasta este instante. */
  opacaHasta?: number
}

const MAX_ORDEN = 30_000
const NOMBRA =
  /(?:^|[\s;&|("'`{])(?:(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?test|(?:go|cargo|dotnet|deno)\s+test|node\s+--test|(?:python[\d.]*\s+-m\s+)?(?:pytest|unittest)|jest|vitest)(?![\w-])/
/** Nombran una prueba sin ejecutarla. */
const SOLO_NOMBRA = /^(?:echo|printf|cat|grep|rg|sed|git|ls|head|tail|find|#)(?=\s|$)/
const INERTE = /^(?:cd|set|export|unset|source|\.)(?=\s|$)/
/** Cambia archivos después de la prueba: lo que se probó puede no ser lo que quedó. */
const ESCRIBE =
  /^(?:sed\s+(?:-\S+\s+)*-i|perl\s+(?:-\S+\s+)*-\w*i|mv|cp|rm|patch|tee|truncate|git\s+(?:apply|checkout|restore|stash|reset|revert|merge|pull|switch|cherry-pick))\b|\s--(?:write|fix)\b/
const REDIRIGE = /\s*\d?>&\d|\s*(?:\d|&)?>>?\s*(?:"[^"$`]*"|[^\s"'$`&|<>()]+)/g

/** Las pruebas que hay dentro de una orden, por partes. No la ejecuta ni mira su salida. */
function pruebasDe(input: SessionV1.ToolStateCompleted["input"]): Dato[] {
  const entera = clave(input)
  if (entera) return [{ ...entera, acredita: true, sola: true, directa: true }]
  const { command, workdir = "." } = input ?? {}
  if (typeof command !== "string" || typeof workdir !== "string" || workdir.length > 4096) return []
  const ilegible = { orden: "", workdir, acredita: false, sola: false, directa: false }
  if (command.length > MAX_ORDEN) return NOMBRA.test(command) ? [ilegible] : []
  const partes = OrdenShell.segmentos(command)
  let carpeta: string | undefined = workdir
  return partes.flatMap(({ texto, acredita }, i) => {
    if (/^(?:cd|pushd|popd)(?=\s|$)/.test(texto)) {
      const destino = /^cd\s+(?:--\s+)?(?:"([^"$`]+)"|'([^']+)'|([^\s"'$`~*?-][^\s"'$`*?]*))$/.exec(texto)
      const hacia = destino?.[1] ?? destino?.[2] ?? destino?.[3]
      // Si el cambio de carpeta pudo fallar sin cortar la orden, no se sabe dónde corrió lo que sigue.
      carpeta =
        hacia && acredita && carpeta !== undefined ? path.join(path.isAbsolute(hacia) ? "" : carpeta, hacia) : undefined
      return []
    }
    if (SOLO_NOMBRA.test(texto)) return []
    const orden = texto.replace(REDIRIGE, "").replace(/(["'])([\p{L}\p{N}._:@+,=/-]+)\1/gu, "$2")
    const dato = carpeta === undefined ? undefined : clave({ command: orden, workdir: carpeta })
    if (!dato) return NOMBRA.test(texto) ? [ilegible] : []
    const otras = partes.filter((_, j) => j !== i)
    return [
      {
        ...dato,
        acredita: acredita && !partes.slice(i + 1).some((p) => ESCRIBE.test(p.texto)),
        sola: acredita && otras.every((p) => INERTE.test(p.texto)),
        directa: false,
      },
    ]
  })
}

export interface Comprobacion extends Omit<Dato, "acredita" | "sola"> {
  /** `dudosa`: se ejecutó, y su código de salida no permite saber si pasó. */
  resultado: "correcta" | "fallida" | "dudosa"
  sessionID: string
  messageID: string
  inicio: number
  version: number
}

export type RegistroPlan = {
  sessionID: string
  messageID: string
  callID: string
  turno: string
  ejecuciones: { indice: number; inicio: number; fin: number; exit: number | null; huella: string }[]
}

/** La lista por sí sola no acredita nada. Solo se registra el shell que realmente terminó, sin duplicar texto ni salida. */
export const huellaPlan = (comando: string) => createHash("sha256").update(comando).digest("hex")

function delPlan(part: SessionV1.ToolPart, info?: SessionV1.Assistant) {
  if (
    !info ||
    info.error ||
    info.summary ||
    !info.parentID ||
    !info.id ||
    !info.sessionID ||
    part.state.status !== "completed" ||
    info.id !== part.messageID ||
    info.sessionID !== part.sessionID
  )
    return []
  const { metadata, input, time } = part.state
  const registro: RegistroPlan | undefined = metadata?.registroPlan
  if (
    !registro ||
    metadata.running ||
    metadata.interrupted ||
    !part.callID ||
    registro.sessionID !== part.sessionID ||
    registro.messageID !== part.messageID ||
    registro.turno !== info.parentID ||
    registro.callID !== part.callID ||
    !Array.isArray(registro.ejecuciones) ||
    !Array.isArray(metadata.todos) ||
    !Array.isArray(input?.todos)
  )
    return []
  const datos: { dato: Dato; inicio: number; exit: number }[] = []
  const vistos = new Set<number>()
  // El SDK puede iniciar la herramienta antes de publicar el evento de inicio de la parte.
  let desde = info.time?.created
  for (const r of registro.ejecuciones) {
    if (
      !r ||
      !Number.isSafeInteger(r.indice) ||
      r.indice < 0 ||
      vistos.has(r.indice) ||
      (r.exit !== null && (!Number.isSafeInteger(r.exit) || r.exit < 0)) ||
      !Number.isSafeInteger(r.inicio) ||
      !Number.isSafeInteger(r.fin) ||
      !(desde <= r.inicio && r.inicio <= r.fin && r.fin <= time?.end)
    )
      return []
    vistos.add(r.indice)
    desde = r.fin
    const entrada = input.todos[r.indice]
    const tarea = metadata.todos[r.indice]
    if (
      entrada?.status !== "completed" ||
      !tarea ||
      typeof tarea.content !== "string" ||
      tarea.id !== entrada.id ||
      tarea.content !== entrada.content ||
      (r.exit === 0 &&
        Array.isArray(metadata.verificacionesFallidas) &&
        metadata.verificacionesFallidas.includes(r.indice)) ||
      (r.exit !== null && (tarea.status === "completed") !== (r.exit === 0)) ||
      typeof tarea.verificar !== "string" ||
      !tarea.verificar.startsWith("$ ") ||
      (entrada.verificar !== undefined && entrada.verificar !== tarea.verificar)
    )
      return []
    const command = tarea.verificar.slice(2).trim()
    if (huellaPlan(command) !== r.huella) return []
    // No atribuir el código de una cadena o tubería a una prueba individual.
    const dato = clave({ command })
    // Una escritura o interrupción invalida éxitos anteriores incluso de otra llamada. Nunca oculta un fallo.
    if (!dato || ESCRIBE.test(command) || r.exit === null) {
      datos.push({
        dato: { orden: "", workdir: ".", acredita: false, sola: false, directa: false, opacaHasta: r.fin },
        inicio: r.inicio,
        exit: r.exit ?? -1,
      })
    } else datos.push({ dato: { ...dato, acredita: true, sola: true, directa: true }, inicio: r.inicio, exit: r.exit })
  }
  return datos
}

/** Un seguimiento por petición. shell_wait no incluye el comando: solo se vincula al lanzamiento local observado. */
export function seguimiento() {
  type Inicio = {
    datos: Dato[]
    sessionID: string
    messageID: string
    inicio: number
    version: number
    guionSinConfirmar?: boolean
  }
  const trabajos = new Map<string, Inicio | null>()
  // Manda el último lote que lanzó la orden. Dentro de un lote paralelo prevalece cualquier fallo.
  const recientes = new Map<string, { messageID: string; fallo: boolean }>()
  const comprobacion = (
    dato: Dato,
    exit: number,
    { datos: _, guionSinConfirmar: _duda, ...inicio }: Inicio,
  ): Comprobacion => {
    const { acredita, sola, ...resto } = dato
    return {
      ...resto,
      ...inicio,
      resultado: exit !== 0 ? (sola ? "fallida" : "dudosa") : acredita ? "correcta" : "dudosa",
    }
  }
  const resultados = (
    part: SessionV1.ToolPart,
    sessionID: string,
    version = 0,
    info?: SessionV1.Assistant,
  ): Comprobacion[] => {
    if (part.sessionID !== sessionID || part.metadata?.providerExecuted || part.state.status !== "completed") return []
    const { input, metadata, time } = part.state
    const shell = metadata?.shellId
    if (part.tool === "shell_wait") {
      if (typeof shell !== "string" || input?.shell_id !== shell) return []
      const trabajo = trabajos.get(shell)
      if (!trabajo || trabajo.sessionID !== sessionID) return []
      const vigentes = trabajo.datos.filter((d) => !d.id || recientes.get(d.id)?.messageID === trabajo.messageID)
      if (!vigentes.length) return []
      if (input.terminate || metadata.interrupted) {
        trabajos.set(shell, null)
        return []
      }
      if (metadata.running !== false) return []
      // Un resultado se consume una vez. Esperar otra vez no revalida una prueba antigua.
      trabajos.set(shell, null)
      if (!Number.isSafeInteger(metadata.exit) || metadata.exit < 0) return []
      if (metadata.exit === 0 && (trabajo.guionSinConfirmar || metadata.guionSinConfirmar)) return []
      return vigentes.flatMap((d) => {
        const lote = d.id ? recientes.get(d.id) : undefined
        if (metadata.exit === 0 && lote?.fallo) return []
        const vista = comprobacion(d, metadata.exit, trabajo)
        if (lote && vista.resultado === "fallida") lote.fallo = true
        return [vista]
      })
    }
    if (part.tool !== "bash" && part.tool !== "shell" && part.tool !== "todowrite") return []
    if (metadata?.running === true && part.tool !== "todowrite") {
      if (input?.background !== true || metadata.interrupted || metadata.exit !== null) return []
      if (typeof shell !== "string" || !/^sh_[a-z0-9]{1,64}$/.test(shell)) return []
      const datos = pruebasDe(input)
      if (!datos.length || trabajos.has(shell)) {
        trabajos.set(shell, null)
        return []
      }
      trabajos.set(shell, {
        datos,
        sessionID,
        messageID: part.messageID,
        inicio: time.start,
        version,
        guionSinConfirmar: Boolean(metadata.guionSinConfirmar),
      })
      for (const { id } of datos)
        if (id && recientes.get(id)?.messageID !== part.messageID)
          recientes.set(id, { messageID: part.messageID, fallo: false })
      return []
    }
    const pruebas =
      part.tool === "todowrite"
        ? delPlan(part, info)
        : termino(part)
          ? pruebasDe(input).map((dato) => ({ dato, inicio: time.start, exit: metadata.exit }))
          : []
    return pruebas.map(({ dato: d, inicio, exit }) => {
      const vista = comprobacion(d, exit, {
        datos: [],
        sessionID,
        messageID: part.messageID,
        inicio,
        version,
      })
      if (!d.id || vista.resultado === "dudosa") return vista
      const anterior = recientes.get(d.id)
      const fallo = vista.resultado === "fallida" || (anterior?.messageID === part.messageID && anterior.fallo)
      recientes.set(d.id, { messageID: part.messageID, fallo })
      return vista
    })
  }
  return {
    reiniciar() {
      trabajos.clear()
      recientes.clear()
    },
    resultados,
    /** Solo órdenes directas: una prueba y nada más. */
    resultado(part: SessionV1.ToolPart, sessionID: string, version = 0) {
      return resultados(part, sessionID, version).find((r) => r.directa)
    },
  }
}

export * as ComandoVerificacion from "./comando-verificacion"
