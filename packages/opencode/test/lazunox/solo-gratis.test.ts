// «Solo gratis» de principio a fin: la restricción llega con el primer comando y sobrevive a los mensajes que escribe el propio motor.
// Bucle real, base real y proveedor HTTP falso.
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import path from "path"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { ModelV2 } from "@opencode-ai/core/model"
import { Provider } from "@/provider/provider"
import type { SessionID } from "../../src/session/schema"
import { SessionCompaction } from "../../src/session/compaction"
import { SoloGratis } from "../../src/session/solo-gratis"
import { cambiarDeAgente } from "../../src/tool/plan"
import { it, todasLasPartes } from "./bucle-util"
import { modelo, montar, texto } from "./paradas-util"

const montado = Effect.fnUntraced(function* () {
  const x = yield* montar()
  const fs = yield* FSUtil.Service
  const archivo = path.join(x.dir, "opencode.json")
  const config = (yield* fs.readJson(archivo)) as any
  const base = config.provider.test.models["test-model"]
  const { cost: _, ...sinTarifa } = base
  Object.assign(config.provider.test.models, {
    pago: { ...base, id: "pago", name: "pago", cost: { input: 1, output: 2 } },
    desconocida: { ...sinTarifa, id: "desconocida", name: "desconocida" },
  })
  config.command = { revisa: { template: "Revisa" }, ayuda: { template: "Ayuda", agent: "general", subtask: true } }
  yield* fs.writeWithDirs(archivo, JSON.stringify(config))
  const comando = (sessionID: SessionID, model: string, freeOnly?: boolean, command = "revisa") =>
    x.prompt.command({ sessionID, command, arguments: "", model: "test/" + model, freeOnly })
  const activo = (id: SessionID) => x.sessions.messages({ sessionID: id }).pipe(Effect.map((ms) => SoloGratis.activo(ms)))
  return { ...x, comando, activo }
})

describe("un comando como primer mensaje", () => {
  for (const tarifa of ["pago", "desconocida"])
    it.instance(`solo gratis no envía nada a un modelo con tarifa ${tarifa}`, () =>
      Effect.gen(function* () {
        const x = yield* montado()
        const { id } = yield* x.nueva()
        const r = yield* x.comando(id, tarifa, true)
        expect(JSON.stringify(r.info)).toContain("siga siendo gratuito")
        expect(yield* x.llm.calls).toBe(0)
        // La elección contraria sigue siendo de la persona.
        yield* x.llm.text("listo")
        yield* x.comando((yield* x.nueva()).id, tarifa)
        expect(yield* x.llm.calls).toBe(1)
      }),
    )

  it.instance("con un modelo gratuito funciona, también con ayudante, y lo que sigue conserva el límite", () =>
    Effect.gen(function* () {
      const x = yield* montado()
      for (const command of ["revisa", "ayuda"]) {
        const { id } = yield* x.nueva()
        yield* x.llm.text("listo")
        yield* x.llm.text("listo")
        const r = yield* x.comando(id, "test-model", true, command)
        expect(r.info.role === "assistant" && r.info.error).toBeFalsy()
        expect(yield* x.activo(id)).toBe(true)
        for (const hija of yield* x.sessions.children(id)) expect(yield* x.activo(hija.id)).toBe(true)
        yield* x.libre(id)
        yield* x.llm.reset
      }
    }),
  )
})

describe("los mensajes que escribe el motor", () => {
  const casos = {
    "compactar a mano": (id: SessionID) =>
      SessionCompaction.use.create({ sessionID: id, agent: "build", model: modelo, auto: false }),
    "aprobar un plan": (id: SessionID) =>
      Effect.gen(function* () {
        const { sessions } = yield* montado()
        yield* cambiarDeAgente(sessions, yield* Provider.Service, id, "build", "Plan aprobado")
      }),
  }
  for (const [caso, escribir] of Object.entries(casos))
    for (const gratis of [true, false])
      it.instance(`${caso} ${gratis ? "conserva" : "no inventa"} el límite`, () =>
        Effect.gen(function* () {
          const x = yield* montado()
          const { id } = yield* x.nueva()
          yield* x.llm.text("listo")
          yield* x.prompt.prompt({
            sessionID: id,
            agent: "build",
            model: modelo,
            parts: [...texto("A"), ...(gratis ? [SoloGratis.marcador()] : [])],
          })
          yield* escribir(id)
          const ultimo = (yield* x.usuarios(id)).at(-1)!
          expect(SoloGratis.marcado(ultimo.parts)).toBe(gratis)
        }),
      )

  it.instance("después de compactar, una segunda compactación y un aviso siguen sin poder cobrar", () =>
    Effect.gen(function* () {
      const x = yield* montado()
      const { id } = yield* x.nueva()
      yield* x.llm.text("listo")
      yield* x.prompt.prompt({ sessionID: id, agent: "build", model: modelo, parts: [...texto("A"), SoloGratis.marcador()] })
      yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: modelo, auto: false })
      yield* x.llm.text("## Goal\n- resumen")
      yield* x.prompt.loop({ sessionID: id })
      // El pedido original ya no está en lo que lee el siguiente paso.
      const { msgs } = yield* todasLasPartes(id)
      expect(msgs.some((m) => m.parts.some((p) => p.type === "text" && p.text === "A" && !p.synthetic))).toBe(false)
      expect(SoloGratis.activo(msgs)).toBe(true)
      const n = yield* x.llm.calls
      const pago = { ...modelo, modelID: ModelV2.ID.make("pago") }
      yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: pago, auto: false })
      yield* x.prompt.loop({ sessionID: id }).pipe(Effect.exit)
      yield* x.prompt.prompt({ sessionID: id, agent: "build", model: pago, parts: [{ type: "text", text: "terminó", synthetic: true }] })
      expect(yield* x.llm.calls).toBe(n)
    }),
  )

  it.instance("elegir solo gratis al compactar basta, aunque el último pedido no lo llevara", () =>
    Effect.gen(function* () {
      const x = yield* montado()
      const { id } = yield* x.nueva()
      yield* x.hecho(id, "A")
      const n = yield* x.llm.calls
      yield* SessionCompaction.use.create({
        sessionID: id,
        agent: "build",
        model: { ...modelo, modelID: ModelV2.ID.make("pago") },
        auto: false,
        freeOnly: true,
      })
      yield* x.prompt.loop({ sessionID: id }).pipe(Effect.exit)
      expect(yield* x.llm.calls).toBe(n)
    }),
  )
})
