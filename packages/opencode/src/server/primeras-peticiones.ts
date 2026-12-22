import type { IncomingMessage, Server, ServerResponse } from "node:http"

/**
 * Lazunox: el puerto se abre antes de que Effect registre quién atiende. Una petición que llega en ese hueco no tiene destinatario y
 * quedaría abierta para siempre (la espera de `/global/health` cae ahí a menudo). Se retiene y se entrega al primero que atienda.
 */
export function retenerPrimerasPeticiones(server: Server) {
  const pendientes: [IncomingMessage, ServerResponse][] = []
  const retener = (req: IncomingMessage, res: ServerResponse) => void pendientes.push([req, res])
  const alRegistrar = (evento: string | symbol, atender: (req: IncomingMessage, res: ServerResponse) => void) => {
    if (evento !== "request" || atender === retener) return
    server.off("newListener", alRegistrar)
    server.off("request", retener)
    // `newListener` avisa justo antes de registrarlo: se entrega cuando ya está puesto.
    queueMicrotask(() => {
      for (const [req, res] of pendientes.splice(0)) if (!res.destroyed) atender.call(server, req, res)
    })
  }
  server.on("request", retener)
  server.on("newListener", alRegistrar)
}
