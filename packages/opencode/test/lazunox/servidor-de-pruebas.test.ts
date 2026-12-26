// Un servidor de prueba tiene que ser el único que conteste en su dirección. Si no, otro proceso puede quedarse con las peticiones del motor y
// la prueba falla como si el turno se hubiera perdido.
import { expect, test } from "bun:test"
import { Context, Effect, Layer } from "effect"
import { HttpClient, HttpServer, HttpServerResponse } from "effect/unstable/http"
import { createServer } from "node:net"
import path from "node:path"
import { ServidorHttp } from "../lib/http-server"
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

it.live("ni en el del servidor de las pruebas HTTP", () =>
  Effect.gen(function* () {
    const { address } = yield* HttpServer.HttpServer
    if (address._tag !== "TcpAddress") throw new Error("se esperaba un puerto")
    expect(yield* abrirOtro(address.port)).toBe("EADDRINUSE")
  }).pipe(Effect.provide(ServidorHttp.layerTest)),
)

// Effect comparte una capa que se provee dos veces. La API y el proveedor simulado no pueden acabar en el mismo servidor.
const separados = Effect.gen(function* () {
  const api = yield* HttpServer.HttpServer
  if (api.address._tag !== "TcpAddress") throw new Error("se esperaba un puerto")
  yield* api.serve(Effect.succeed(HttpServerResponse.text("contesta la API")))
  const llm = yield* TestLLMServer
  yield* llm.text("contesta el proveedor")
  expect(Number(new URL(llm.url).port)).not.toBe(api.address.port)
  const pide = (origen: string) =>
    Effect.promise(() =>
      fetch(`${origen}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hola" }] }),
      }).then((r) => r.text()),
    )
  expect(yield* pide(`http://127.0.0.1:${api.address.port}/v1`)).toBe("contesta la API")
  expect(yield* llm.calls).toBe(0)
  expect(yield* pide(llm.url)).toContain("contesta el proveedor")
  expect(yield* llm.calls).toBe(1)
})

it.live("la API y el proveedor simulado no comparten servidor al unir sus capas", () =>
  separados.pipe(Effect.provide(Layer.mergeAll(ServidorHttp.layerTest, TestLLMServer.layer))),
)

it.live("ni al proveerlas por separado", () =>
  separados.pipe(Effect.provide(TestLLMServer.layer), Effect.provide(ServidorHttp.layerTest)),
)

type Cliente = { puerto: number; pide: Effect.Effect<string, unknown> }
class Primera extends Context.Service<Primera, Cliente>()("@test/Primera") {}
class Segunda extends Context.Service<Segunda, Cliente>()("@test/Segunda") {}

/** Una API con su servidor y el cliente que le corresponde. */
const cliente = (nombre: string) =>
  Effect.gen(function* () {
    const servidor = yield* HttpServer.HttpServer
    const http = yield* HttpClient.HttpClient
    if (servidor.address._tag !== "TcpAddress") throw new Error("se esperaba un puerto")
    yield* servidor.serve(Effect.succeed(HttpServerResponse.text(nombre)))
    return { puerto: servidor.address.port, pide: http.get("/").pipe(Effect.flatMap((r) => r.text)) }
  })

it.live("cada cliente de una API habla con su propio servidor", () =>
  Effect.gen(function* () {
    const primera = yield* Primera
    const segunda = yield* Segunda
    expect(primera.puerto).not.toBe(segunda.puerto)
    expect(yield* primera.pide).toBe("primera")
    expect(yield* segunda.pide).toBe("segunda")
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.effect(Primera, cliente("primera")).pipe(Layer.provide(ServidorHttp.layerTest)),
        Layer.effect(Segunda, cliente("segunda")).pipe(Layer.provide(ServidorHttp.layerTest)),
      ),
    ),
  ),
)

test("ningún servidor de prueba pide un puerto cualquiera en todas las interfaces", async () => {
  const raiz = path.join(import.meta.dir, "../../..")
  const abiertos: string[] = []
  for await (const archivo of new Bun.Glob("{opencode,core,http-recorder}/test/**/*.{ts,tsx}").scan(raiz)) {
    if (archivo.endsWith("servidor-de-pruebas.test.ts")) continue
    const fuente = await Bun.file(path.join(raiz, archivo)).text()
    const sinDireccion = [
      ...fuente.matchAll(/\{[^{}]*?\bport: 0\b[^{}]*/g),
      ...fuente.matchAll(/\.listen\(0(?!, ?["'`\w])[^)]*\)/g),
      ...fuente.matchAll(/NodeHttpServer\.layerTest\b/g),
    ].filter(([trozo]) => !/\bhost(name)?\b/.test(trozo))
    for (const hallado of sinDireccion) abiertos.push(`${archivo}:${fuente.slice(0, hallado.index).split("\n").length}`)
  }
  expect(abiertos).toEqual([])
})
