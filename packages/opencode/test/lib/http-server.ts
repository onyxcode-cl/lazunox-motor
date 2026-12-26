// Lazunox: la capa de Effect para probar rutas HTTP, abierta solo en 127.0.0.1. La original abre en todas las interfaces, y macOS puede darle
// un puerto que otro proceso ya tiene en 127.0.0.1: las peticiones de la prueba las contesta entonces el otro proceso.
import { NodeHttpServer } from "@effect/platform-node"
import { Layer } from "effect"
import { FetchHttpClient, HttpServer } from "effect/unstable/http"
import * as Http from "node:http"

export const layerTest = HttpServer.layerTestClient.pipe(
  Layer.provide(
    Layer.fresh(FetchHttpClient.layer).pipe(
      Layer.provide(Layer.succeed(FetchHttpClient.RequestInit)({ keepalive: false })),
    ),
  ),
  Layer.provideMerge(NodeHttpServer.layer(() => Http.createServer(), { host: "127.0.0.1", port: 0 })),
  // Effect comparte una capa que se usa dos veces: dos clientes acabarían hablando con el mismo servidor.
  Layer.fresh,
)

export * as ServidorHttp from "./http-server"
