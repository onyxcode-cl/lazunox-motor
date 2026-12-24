// Proveedor local que sigue un guion de esperas y cortes. Lo usan cancelar-reintento.test.ts y cortes-y-esperas.test.ts.
import { Effect } from "effect"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import path from "path"
import { TestInstance } from "../fixture/fixture"
import { proveedor, sesionConPeticion, todasLasPartes } from "./bucle-util"

export const trozo = (delta: unknown, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
export const texto = (content: string) => trozo({ role: "assistant", content })
export const orden = (id: string, command: string) =>
  llamada(id, JSON.stringify({ command, description: "Añade una línea" }))
export const llamada = (id: string, args: string) =>
  trozo({
    role: "assistant",
    tool_calls: [{ index: 0, id, type: "function", function: { name: "bash", arguments: args } }],
  })
/** Argumentos que se quedan a medias: nunca llegan a ser JSON. */
export const aMedias = (id: string) => llamada(id, '{"command":"echo hecho >> ef')

/** `corta`: milisegundos hasta matar la conexión. `mudo`: no vuelve a decir nada. Sin ninguno, cierra la conexión con normalidad. */
export type Paso = { envia?: string; tipo?: string; estado?: number; corta?: number; mudo?: boolean }
export const listo: Paso = { envia: texto("listo") + trozo({}, "stop") + "data: [DONE]\n\n" }

const abrir = async (guion: Paso[]) => {
  const recibidas: string[] = []
  const server = createServer(async (req, res) => {
    const partes: Buffer[] = []
    for await (const parte of req) partes.push(parte)
    recibidas.push(Buffer.concat(partes).toString())
    const paso = guion[Math.min(recibidas.length, guion.length) - 1]!
    res.writeHead(paso.estado ?? 200, { "content-type": paso.tipo ?? "text/event-stream" })
    res.flushHeaders()
    if (paso.envia) res.write(paso.envia)
    if (paso.corta !== undefined) return void setTimeout(() => res.socket?.destroy(), paso.corta)
    if (!paso.mudo) res.end()
  })
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    recibidas,
    cerrar: () => (server.closeAllConnections(), server.close()),
  }
}

/** Sesión real contra el guion; el último paso se repite. `opciones` va tal cual al proveedor (plazos). */
export const conGuion = Effect.fn("test.conGuion")(function* (
  guion: Paso[],
  opciones: Record<string, number | false> = {},
) {
  const servidor = yield* Effect.acquireRelease(
    Effect.promise(() => abrir(guion)),
    (s) => Effect.sync(() => void s.cerrar()),
  )
  const { directory: dir } = yield* TestInstance
  const base = proveedor(servidor.url)
  Object.assign(base.provider.test.options, opciones)
  yield* Effect.promise(() => Bun.write(path.join(dir, "opencode.json"), JSON.stringify(base)))
  const { prompt, session } = yield* sesionConPeticion("añade una línea")
  const estado = Effect.fnUntraced(function* () {
    const { msgs, partes } = yield* todasLasPartes(session.id)
    const final = msgs.flatMap((m) => (m.info.role === "assistant" ? [m.info] : [])).at(-1)
    return {
      partes,
      error: final?.error,
      cerrado: final?.time.completed !== undefined,
      textos: partes.flatMap((p) => (p.type === "text" && p.messageID === final?.id && p.text ? [p.text] : [])),
      herramientas: partes.flatMap((p) => (p.type === "tool" ? [p.state.status] : [])),
      parches: partes.flatMap((p) => (p.type === "patch" ? p.files.map((f) => path.basename(f)) : [])),
      peticiones: servidor.recibidas.length,
    }
  })
  return { dir, prompt, session, servidor, estado }
})
