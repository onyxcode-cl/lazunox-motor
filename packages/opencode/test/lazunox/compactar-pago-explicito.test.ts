// El último pedido iba con «solo gratis» y la persona elige después un modelo de pago y compacta a mano. `freeOnly: false` es esa elección:
// vale para ese resumen y con ese modelo. Bucle real, base real y proveedor HTTP falso.
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import path from "path"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { ModelV2 } from "@opencode-ai/core/model"
import type { SessionID } from "../../src/session/schema"
import { SessionCompaction } from "../../src/session/compaction"
import { SoloGratis } from "../../src/session/solo-gratis"
import { it, todasLasPartes } from "./bucle-util"
import { modelo, montar, texto } from "./paradas-util"

const de = (id: string) => ({ ...modelo, modelID: ModelV2.ID.make(id) })

const montado = Effect.fnUntraced(function* (agente?: string, gratis = true) {
  const x = yield* montar()
  const fs = yield* FSUtil.Service
  const archivo = path.join(x.dir, "opencode.json")
  const config = (yield* fs.readJson(archivo)) as any
  const base = config.provider.test.models["test-model"]
  for (const id of ["pago", "otro-pago"])
    config.provider.test.models[id] = { ...base, id, name: id, cost: { input: 1, output: 2 } }
  if (agente) config.agent = { ...config.agent, compaction: { model: "test/" + agente } }
  yield* fs.writeWithDirs(archivo, JSON.stringify(config))
  const { id } = yield* x.nueva()
  yield* x.llm.text("listo")
  yield* x.prompt.prompt({ sessionID: id, agent: "build", model: modelo, parts: [...texto("A"), ...(gratis ? [SoloGratis.marcador()] : [])] })
  yield* x.llm.reset
  const compactar = Effect.fnUntraced(function* (model: string, freeOnly?: boolean, auto = false) {
    yield* SessionCompaction.use.create({ sessionID: id, agent: "build", model: de(model), auto, freeOnly })
    yield* x.prompt.loop({ sessionID: id }).pipe(Effect.exit)
  })
  const envia = (model: string, gratis: boolean, extra = {}) =>
    x.prompt
      .prompt({
        sessionID: id,
        agent: "build",
        model: de(model),
        parts: [{ type: "text", text: "sigue", ...extra }, ...(gratis ? [SoloGratis.marcador()] : [])],
      })
      .pipe(Effect.exit)
  const modelos = x.llm.inputs.pipe(Effect.map((cuerpos) => cuerpos.map((c) => String(c.model))))
  return { ...x, id, compactar, envia, modelos }
})

const resumenes = (id: SessionID) =>
  todasLasPartes(id).pipe(
    Effect.map(({ msgs }) => msgs.filter((m) => m.info.role === "assistant" && m.info.summary && !m.info.error && m.info.finish).length),
  )

describe("compactar a mano con un modelo de pago tras un pedido con «solo gratis»", () => {
  for (const [caso, freeOnly, salen] of [
    ["ausente hereda el límite", undefined, []],
    ["true limita", true, []],
    ["false es la elección de la persona", false, ["pago"]],
  ] as const)
    it.instance(caso, () =>
      Effect.gen(function* () {
        const x = yield* montado()
        yield* x.llm.text("## Goal\n- resumen")
        yield* x.compactar("pago", freeOnly)
        expect(yield* x.modelos).toEqual([...salen])
        expect(yield* resumenes(x.id)).toBe(salen.length)
      }),
    )

  it.instance("el pago elegido no sale hacia el modelo de pago del agente de compactación", () =>
    Effect.gen(function* () {
      const x = yield* montado("otro-pago")
      yield* x.llm.text("## Goal\n- resumen")
      yield* x.compactar("pago", false)
      expect(yield* x.modelos).toEqual(["pago"])
    }),
  )
})

describe("después de un resumen pagado", () => {
  it.instance("sin límite anterior respeta el modelo elegido solo para el resumen y no impone «solo gratis»", () =>
    Effect.gen(function* () {
      const x = yield* montado("otro-pago", false)
      yield* x.llm.text("## Goal\n- resumen")
      yield* x.compactar("pago", false)
      expect(yield* x.modelos).toEqual(["pago"])
      expect(yield* resumenes(x.id)).toBe(1)
      expect(SoloGratis.activo((yield* todasLasPartes(x.id)).msgs)).toBe(false)
      yield* x.llm.text("listo")
      yield* x.envia("otro-pago", false)
      expect(yield* x.modelos).toEqual(["pago", "otro-pago"])
    }),
  )

  it.instance("el límite sigue: ni otro resumen, ni un aviso, ni un envío con la marca pueden cobrar", () =>
    Effect.gen(function* () {
      const x = yield* montado()
      yield* x.llm.text("## Goal\n- resumen")
      yield* x.compactar("pago", false)
      expect(yield* x.modelos).toEqual(["pago"])
      yield* x.envia("pago", false, { synthetic: true })
      yield* x.compactar("pago")
      yield* x.envia("pago", true)
      expect(yield* x.modelos).toEqual(["pago"])
    }),
  )

  it.instance("la continuación automática conserva el límite del pedido", () =>
    Effect.gen(function* () {
      const x = yield* montado()
      yield* x.llm.text("## Goal\n- resumen")
      yield* x.compactar("pago", false, true)
      expect(yield* x.modelos).toEqual(["pago"])
      const { msgs } = yield* todasLasPartes(x.id)
      const seguir = msgs.findLast((m) => m.parts.some((p) => p.type === "text" && p.metadata?.compaction_continue))
      expect(seguir && SoloGratis.marcado(seguir.parts)).toBe(true)
    }),
  )

  it.instance("sin la marca, un pedido de pago elegido por la persona sí sale", () =>
    Effect.gen(function* () {
      const x = yield* montado()
      yield* x.llm.text("## Goal\n- resumen")
      yield* x.compactar("pago", false)
      yield* x.llm.text("listo")
      yield* x.envia("pago", false)
      expect(yield* x.modelos).toEqual(["pago", "pago"])
    }),
  )
})

describe("un resumen de pago que quedó pendiente", () => {
  for (const freeOnly of [false, undefined])
    it.instance(`no cobra a quien vuelve a «solo gratis» (${freeOnly === false ? "pago elegido" : "sin límite previo"})`, () =>
      Effect.gen(function* () {
        const x = yield* montado(undefined, freeOnly === false)
        // Se crea y el motor se cierra antes de resumir.
        yield* SessionCompaction.use.create({ sessionID: x.id, agent: "build", model: de("pago"), auto: false, freeOnly })
        yield* x.llm.text("listo")
        yield* x.llm.text("listo")
        yield* x.envia("test-model", true)
        expect((yield* x.modelos).filter((m) => m === "pago")).toEqual([])
      }),
    )
})

describe("un resumen a mano que falló y un pedido posterior", () => {
  it.instance("dos rechazos 400 del resumen manual dejan pasar el pedido gratuito con su contexto original", () =>
    Effect.gen(function* () {
      const x = yield* montado()
      yield* x.hecho(x.id, "Conserva la referencia LOTE-ORIGINAL.")
      yield* x.llm.reset
      yield* x.llm.error(400, { error: { message: "No se admite el resumen manual" } })
      yield* x.compactar("pago", false)
      expect(yield* x.modelos).toEqual(["pago"])

      expect(x.errores).toHaveLength(1)
      // Un reintento con el nuevo modelo. El proveedor sí acepta el diálogo normal.
      yield* x.llm.error(400, { error: { message: "Tampoco se admite el resumen en este modelo" } })
      yield* x.llm.text("Respuesta al pedido gratuito.")
      yield* x.envia("test-model", true, { text: "Usa esa referencia para PEDIDO-NUEVO." })
      expect(yield* x.modelos).toEqual(["pago", "test-model", "test-model"])
      const peticiones = yield* x.llm.inputs
      expect(peticiones[1]!.tools ?? []).toHaveLength(0)
      const dialogo = peticiones.at(-1)!
      expect(Array.isArray(dialogo.tools) && dialogo.tools.length > 0).toBe(true)
      expect(JSON.stringify(dialogo.messages)).toContain("LOTE-ORIGINAL")
      expect(JSON.stringify(dialogo.messages)).toContain("PEDIDO-NUEVO")
      // Un error de sesión aquí dejaría el aviso de fallo encima de una respuesta correcta.
      expect(x.errores).toHaveLength(1)
      expect(yield* resumenes(x.id)).toBe(0)
      const { msgs } = yield* todasLasPartes(x.id)
      expect(SoloGratis.activo(msgs)).toBe(true)
      expect(msgs.at(-1)!.parts.some((p) => p.type === "text" && p.text === "Respuesta al pedido gratuito.")).toBe(true)
    }),
  )

  it.instance("un error de credenciales en el reintento no permite otra petición", () =>
    Effect.gen(function* () {
      const x = yield* montado()
      yield* x.llm.error(400, { error: { message: "Solicitud de resumen rechazada" } })
      yield* x.compactar("pago", false)
      yield* x.llm.error(401, { error: { message: "Unauthorized" } })
      yield* x.llm.text("No debe salir")
      yield* x.envia("test-model", true)
      expect(yield* x.modelos).toEqual(["pago", "test-model"])
      expect(x.errores).toHaveLength(2)
      expect(yield* resumenes(x.id)).toBe(0)
    }),
  )

  for (const [caso, resumen, freeOnly, luego, gratis] of [
    ["bloqueado por la tarifa, sigue con uno gratuito", "pago", true, "test-model", true],
    ["bloqueado por la tarifa, sigue con uno de pago elegido", "pago", true, "otro-pago", false],
    ["rechazado por el proveedor, vuelve a «solo gratis»", "pago", false, "test-model", true],
  ] as const)
    it.instance(`${caso}: el resumen y el pedido salen con el modelo nuevo`, () =>
      Effect.gen(function* () {
        const x = yield* montado()
        if (!freeOnly) yield* x.llm.error(400, { error: { message: "fallo simulado" } })
        yield* x.compactar(resumen, freeOnly)
        const antes = (yield* x.modelos).length
        yield* x.llm.text("## Goal\n- resumen")
        yield* x.llm.text("listo")
        yield* x.envia(luego, gratis)
        expect((yield* x.modelos).slice(antes)).toEqual([luego, luego])
      }),
    )

  it.instance("si el modelo nuevo tampoco es gratuito y el límite sigue, no sale nada", () =>
    Effect.gen(function* () {
      const x = yield* montado()
      yield* x.compactar("pago", true)
      yield* x.envia("otro-pago", true)
      expect(yield* x.modelos).toEqual([])
    }),
  )
})
