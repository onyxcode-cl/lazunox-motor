import { afterEach, expect, test } from "bun:test"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { retenerPrimerasPeticiones } from "../../src/server/primeras-peticiones"

let server: Server | undefined
afterEach(() => {
  server?.closeAllConnections()
  server?.close()
})

const abrir = async (retener: boolean) => {
  server = createServer()
  if (retener) retenerPrimerasPeticiones(server)
  await new Promise<void>((ok) => server!.listen(0, "127.0.0.1", ok))
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}
const pedir = (url: string, body?: string) =>
  fetch(url, { method: body ? "POST" : "GET", body, signal: AbortSignal.timeout(1500) }).then(
    (r) => r.text(),
    () => "sin respuesta",
  )

test("las peticiones que llegan antes de que alguien atienda se contestan, con su cuerpo", async () => {
  const { server, url } = await abrir(true)
  const antes = [pedir(`${url}/a`), pedir(`${url}/b`, "cuerpo")]
  await Bun.sleep(150)
  let atendidas = 0
  server.on("request", (req, res) => {
    atendidas++
    const partes: Buffer[] = []
    req.on("data", (d) => partes.push(d))
    req.on("end", () => res.end(`${req.url} ${Buffer.concat(partes)}`))
  })
  expect(await Promise.all(antes)).toEqual(["/a ", "/b cuerpo"])
  expect(await pedir(`${url}/c`)).toBe("/c ")
  // Cada una se atiende una sola vez y no queda nada retenido.
  expect(atendidas).toBe(3)
  expect(server.listenerCount("request")).toBe(1)
  expect(server.listenerCount("newListener")).toBe(0)
})

test("control: sin retenerlas, la petición temprana nunca se contesta", async () => {
  const { server, url } = await abrir(false)
  const antes = pedir(url)
  await Bun.sleep(150)
  server.on("request", (_, res) => res.end("ok"))
  expect(await antes).toBe("sin respuesta")
})
