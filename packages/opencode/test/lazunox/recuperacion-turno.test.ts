// Lo que queda tras una caída o tras Detener. Los casos vienen de OpenCode v2.6.7, packages/core/test/session-execution.test.ts (MIT):
// «a user interrupt releases the claim so the turn never resurrects» y «settles a shell call a killed server left running…». Aquí nadie
// reanuda solo: se comprueba que la llamada a medias no se repite y que un turno detenido no vuelve, tampoco al recargar la instancia.
import { describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Effect, Fiber } from "effect"
import { existsSync } from "node:fs"
import path from "path"
import { InstanceStore } from "@/project/instance-store"
import { PedidoPendiente } from "../../src/session/pedido-pendiente"
import { MessageID, PartID } from "../../src/session/schema"
import { Session } from "../../src/session/session"
import { SessionStatus } from "../../src/session/status"
import { testEffect } from "../lib/effect"
import { raizSinServidor, reemplazos, todasLasPartes } from "./bucle-util"
import { conGuion, listo, orden, texto, trozo } from "./guion-util"

const it = testEffect(LayerNode.compile(raizSinServidor, reemplazos))
const finHerramienta = trozo({}, "tool_calls") + "data: [DONE]\n\n"

describe("Detener no se revierte", () => {
  for (const [momento, paso] of [
    ["durante el texto", { envia: texto("Parte uno"), mudo: true }],
    ["con una herramienta en marcha", { envia: orden("call_1", "echo x >> efectos.txt; sleep 30") + finHerramienta }],
  ] as const)
    it.instance(
      `${momento}: ni esperar ni recargar la instancia reanudan el turno`,
      () =>
        Effect.gen(function* () {
          const g = yield* conGuion([paso, listo])
          const estados = yield* SessionStatus.Service
          const turno = yield* g.prompt.loop({ sessionID: g.session.id }).pipe(Effect.forkChild)
          const llego = () =>
            todasLasPartes(g.session.id).pipe(
              Effect.map(({ msgs }) =>
                momento === "durante el texto"
                  ? msgs.some((m) => m.info.role === "assistant" && m.parts.some((p) => p.type === "text"))
                  : existsSync(path.join(g.dir, "efectos.txt")),
              ),
            )
          while (!(yield* llego())) yield* Effect.sleep(20)
          yield* g.prompt.cancel(g.session.id)
          yield* Fiber.await(turno)
          expect((yield* g.estado()).error?.name).toBe("MessageAbortedError")

          yield* (yield* InstanceStore.Service).reload({ directory: g.dir })
          yield* todasLasPartes(g.session.id)
          yield* Effect.sleep(1500)
          expect(g.servidor.recibidas).toHaveLength(1)
          expect((yield* estados.get(g.session.id)).type).toBe("idle")

          // Un pedido nuevo sí corre, y lo detenido no se ejecuta otra vez.
          yield* g.prompt.prompt({
            sessionID: g.session.id,
            agent: "build",
            parts: [{ type: "text", text: "ahora otra cosa" }],
          })
          expect(g.servidor.recibidas).toHaveLength(2)
          if (momento !== "durante el texto")
            expect(yield* Effect.promise(() => Bun.file(path.join(g.dir, "efectos.txt")).text())).toBe("x\n")
        }),
      { git: true },
      30_000,
    )
})

it.instance(
  "una llamada que dejó en marcha un motor muerto no se ejecuta otra vez y el modelo sabe que pudo tener efecto",
  () =>
    Effect.gen(function* () {
      const g = yield* conGuion([listo])
      const sessions = yield* Session.Service
      const { msgs } = yield* todasLasPartes(g.session.id)
      const assistant = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        role: "assistant",
        parentID: msgs[0]!.info.id,
        sessionID: g.session.id,
        mode: "build",
        agent: "build",
        cost: 0,
        path: { cwd: g.dir, root: g.dir },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ModelV2.ID.make("test-model"),
        providerID: ProviderV2.ID.make("test"),
        time: { created: Date.now() },
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistant.id,
        sessionID: g.session.id,
        type: "tool",
        callID: "call_muerta",
        tool: "bash",
        state: {
          status: "running",
          input: { command: "echo x >> efectos.txt", description: "Añade una línea" },
          metadata: { output: "primera línea impresa" },
          time: { start: Date.now() },
        },
      })
      yield* g.prompt.prompt({ sessionID: g.session.id, agent: "build", parts: [{ type: "text", text: "sigue" }] })
      expect(g.servidor.recibidas).toHaveLength(1)
      expect(g.servidor.recibidas[0]).toContain("Check the current state before running it again")
      expect(g.servidor.recibidas[0]).toContain("primera línea impresa")
      expect(existsSync(path.join(g.dir, "efectos.txt"))).toBe(false)
    }),
  { git: true },
  30_000,
)

it.instance(
  "si el pedido no cupo entero, la persona lo lee una vez y delante de la respuesta",
  () =>
    Effect.gen(function* () {
      const g = yield* conGuion([{ envia: orden("call_1", "true") + finHerramienta }, listo])
      const sessions = yield* Session.Service
      const { partes } = yield* todasLasPartes(g.session.id)
      const pedido = partes.find((p) => p.type === "text")!
      if (pedido.type !== "text") throw new Error("sin pedido")
      yield* sessions.updatePart({
        ...pedido,
        text: "a".repeat(5000),
        metadata: { [PedidoPendiente.MARCA]: { max: 1000 } },
      })
      // El motor murió antes de contestar y la persona insiste: el recortado ya no es el último mensaje.
      for (const text of ["sigue", "gracias"])
        yield* g.prompt.prompt({ sessionID: g.session.id, agent: "build", parts: [{ type: "text", text }] })
      const asistente = (yield* todasLasPartes(g.session.id)).msgs.filter((m) => m.info.role === "assistant")
      const avisos = asistente.flatMap((m, i) =>
        m.parts.flatMap((p) => (p.type === "text" && p.metadata?.[PedidoPendiente.AVISO] ? [{ i, p }] : [])),
      )
      expect(avisos).toHaveLength(1)
      expect(avisos[0]!.i).toBe(0)
      expect(avisos[0]!.p.text).toContain("no cabe entero")
      const orden0 = asistente[0]!.parts.filter((p) => p.type === "text" || p.type === "tool").map((p) => p.type)
      expect(orden0).toEqual(["text", "tool"])
    }),
  { git: true },
  30_000,
)
