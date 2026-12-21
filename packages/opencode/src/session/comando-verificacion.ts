import type { SessionV1 } from "@opencode-ai/core/v1/session"

const pruebas = [
  // Una sonda de existencia como test -d también puede buscar una ausencia deliberada.
  /^(?:bun|npm|pnpm|yarn) (?:run )?(?:test|typecheck|lint|build)(?= |$)/,
  /^(?:go|cargo|dotnet) (?:test|build)(?= |$)/,
  /^(?:deno test|node --test)(?= |$)/,
  /^(?:pytest|python3? -m (?:pytest|unittest))(?= |$)/,
  /^(?:(?:npx|bunx) )?(?:jest|vitest|eslint|tsc)(?= |$)/,
]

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
      if (match && pruebas.some((p) => p.exec(match[1])?.[0] === match[1])) ordenes.add(match[1])
    }
  }
  return ordenes
}

/** Clave local para comparar comprobaciones. No se envía al modelo ni se interpreta su salida. */
export function identificador(part: SessionV1.ToolPart): string | undefined {
  return datos(part)?.id
}

function datos(part: SessionV1.ToolPart) {
  if (part.tool !== "bash" && part.tool !== "shell") return undefined
  if (part.metadata?.providerExecuted || part.state.status !== "completed") return undefined
  const meta = part.state.metadata
  if (meta?.running || meta?.interrupted || !Number.isSafeInteger(meta?.exit) || meta.exit < 0) return undefined
  return clave(part.state.input)
}

function clave(input: SessionV1.ToolStateCompleted["input"]) {
  const command = input?.command
  const workdir = input?.workdir ?? "."
  if (typeof command !== "string" || typeof workdir !== "string" || command.length > 1024 || workdir.length > 4096)
    return undefined

  // Solo órdenes directas con argumentos simples. En una tubería o cadena el código puede ser de otra orden.
  if (!/^[\p{L}\p{N}._:@+,=/ \t-]+$/u.test(command)) return undefined
  const orden = command.trim().replace(/[ \t]+/g, " ")
  if (!pruebas.some((p) => p.test(orden))) return undefined
  if (/ (?:-h|--(?:help|version|collect-only|dry-run|list|listTests|showConfig))(?= |$)/.test(orden)) return undefined
  return { id: JSON.stringify([workdir, orden]), orden, workdir }
}

/** Un seguimiento por petición. shell_wait no incluye el comando: solo se vincula al lanzamiento local observado. */
export function seguimiento() {
  type Inicio = {
    id: string
    orden: string
    workdir: string
    sessionID: string
    messageID: string
    inicio: number
    version: number
  }
  const trabajos = new Map<string, Inicio | null>()
  // Manda el último lote que lanzó la orden. Dentro de un lote paralelo prevalece cualquier fallo.
  const recientes = new Map<string, { messageID: string; fallo: boolean }>()
  return {
    reiniciar() {
      trabajos.clear()
      recientes.clear()
    },
    resultado(part: SessionV1.ToolPart, sessionID: string, version = 0): Inicio | undefined {
      if (part.sessionID !== sessionID || part.metadata?.providerExecuted || part.state.status !== "completed") return
      const { input, metadata, time } = part.state
      const shell = metadata?.shellId
      if (part.tool === "shell_wait") {
        if (typeof shell !== "string" || input?.shell_id !== shell) return
        const trabajo = trabajos.get(shell)
        if (!trabajo || trabajo.sessionID !== sessionID) return
        const lote = recientes.get(trabajo.id)
        if (!lote || lote.messageID !== trabajo.messageID) return
        if (input.terminate || metadata.interrupted) {
          trabajos.set(shell, null)
          return
        }
        if (metadata.running !== false) return
        // Un resultado se consume una vez. Esperar otra vez no revalida una prueba antigua.
        trabajos.set(shell, null)
        if (!Number.isSafeInteger(metadata.exit) || metadata.exit < 0) return
        if (metadata.exit === 0 && lote.fallo) return
        if (metadata.exit !== 0) lote.fallo = true
        return trabajo
      }
      if (part.tool !== "bash" && part.tool !== "shell") return
      if (metadata?.running === true) {
        if (input?.background !== true || metadata.interrupted || metadata.exit !== null) return
        if (typeof shell !== "string" || !/^sh_[a-z0-9]{1,64}$/.test(shell)) return
        const dato = clave(input)
        if (!dato || trabajos.has(shell)) {
          trabajos.set(shell, null)
          return
        }
        const id = dato.id
        trabajos.set(shell, { ...dato, sessionID, messageID: part.messageID, inicio: time.start, version })
        if (recientes.get(id)?.messageID !== part.messageID)
          recientes.set(id, { messageID: part.messageID, fallo: false })
        return
      }
      const dato = datos(part)
      if (!dato) return
      const id = dato.id
      const anterior = recientes.get(id)
      const fallo = metadata.exit !== 0 || (anterior?.messageID === part.messageID && anterior.fallo)
      recientes.set(id, { messageID: part.messageID, fallo })
      return { ...dato, sessionID, messageID: part.messageID, inicio: time.start, version }
    },
  }
}

export * as ComandoVerificacion from "./comando-verificacion"
