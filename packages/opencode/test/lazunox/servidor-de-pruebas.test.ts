// Un servidor de prueba tiene que ser el único que conteste en su dirección. Si no, otro proceso puede quedarse con las peticiones del motor y
// la prueba falla como si el turno se hubiera perdido.
import { expect } from "bun:test"
import { Effect } from "effect"
import { createServer } from "node:net"
import { it } from "../lib/effect"
import { TestLLMServer } from "../lib/llm-server"

/** Lo que consigue otro programa que intente abrir ese puerto en 127.0.0.1. */
const abrirOtro = (port: number) =>
  Effect.promise(
    () =>
      new Promise<string>((ok) => {
        const otro = createServer()
        otro.once("error", (e: NodeJS.ErrnoException) => ok(e.code ?? e.message))
        otro.listen(port, "127.0.0.1", () => otro.close(() => ok("abierto")))
      }),
  )

it.live("nadie más puede contestar en el puerto del proveedor simulado", () =>
  Effect.gen(function* () {
    const llm = yield* TestLLMServer
    expect(yield* abrirOtro(Number(new URL(llm.url).port))).toBe("EADDRINUSE")
  }).pipe(Effect.provide(TestLLMServer.layer)),
)
