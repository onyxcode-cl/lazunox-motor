// Un proveedor que se queda mudo o corta: no se espera sin fin, no se repite sin fin y no se pierde lo recibido.
import { describe, expect, test } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Effect } from "effect"
import fs from "fs/promises"
import path from "path"
import { CierreTurno } from "../../src/session/cierre-turno"
import { testEffect } from "../lib/effect"
import { raizSinServidor, reemplazos } from "./bucle-util"
import { aMedias, conGuion, listo, orden, texto, trozo, type Paso } from "./guion-util"

const it = testEffect(LayerNode.compile(raizSinServidor, reemplazos))
const ANOTAR = "echo hecho >> efecto.txt"
const RECHAZO: Paso = { estado: 400, tipo: "application/json", envia: '{"error":{"message":"no"}}' }

const correr = Effect.fnUntraced(function* (guion: Paso[], opciones?: Record<string, number | false>) {
  const g = yield* conGuion(guion, opciones)
  const terminado = yield* g.prompt.loop({ sessionID: g.session.id }).pipe(Effect.timeoutOption("12 seconds"))
  return {
    ...(yield* g.estado()),
    terminado: terminado._tag === "Some",
    efecto: yield* Effect.promise(() => fs.readFile(path.join(g.dir, "efecto.txt"), "utf8").catch(() => "")),
  }
})

describe("el proveedor envía cabeceras y se queda mudo", () => {
  const PLAZOS = { chunkTimeout: 1000, headerTimeout: 1000 }
  const mudos: [string, Paso][] = [
    ["un flujo SSE", { mudo: true }],
    ["un cuerpo que no es SSE", { mudo: true, tipo: "application/json" }],
    ["un error 500 sin cuerpo", { mudo: true, tipo: "application/json", estado: 500 }],
  ]
  for (const [nombre, paso] of mudos)
    it.instance(
      `${nombre}: vence el plazo, se reintenta y el turno termina`,
      () =>
        Effect.gen(function* () {
          const r = yield* correr([paso, listo], PLAZOS)
          expect(r.terminado).toBe(true)
          expect(r.textos).toEqual(["listo"])
          expect(r.peticiones).toBe(2)
          expect(r.error).toBeUndefined()
        }),
      { git: true },
      30_000,
    )

  it.instance(
    "un cuerpo que no es SSE dispone del mayor de los dos plazos",
    () =>
      Effect.gen(function* () {
        const r = yield* correr([{ mudo: true, tipo: "application/json", envia: "{" }, listo], {
          chunkTimeout: 100,
          headerTimeout: 60_000,
        })
        expect(r.terminado).toBe(false)
        expect(r.peticiones).toBe(1)
      }),
    { git: true },
    30_000,
  )
})

describe("el proveedor cierra la conexión sin terminar la respuesta", () => {
  const siempre: [string, string][] = [
    ["vacía", ""],
    ["con texto", texto("Parte")],
    ["con una llamada a medias", aMedias("call_1")],
  ]
  for (const [nombre, envia] of siempre)
    it.instance(
      `respuesta ${nombre}, siempre igual: se detiene a la tercera y lo dice`,
      () =>
        Effect.gen(function* () {
          const r = yield* correr([{ envia }])
          expect(r.terminado).toBe(true)
          expect(r.peticiones).toBe(CierreTurno.MAX_SIN_CIERRE)
          expect(r.error?.data).toMatchObject({ message: CierreTurno.ERROR_SIN_CIERRE })
          expect(r.efecto).toBe("")
        }),
      { git: true },
      30_000,
    )

  it.instance(
    "dos cortes y una respuesta completa: el turno termina bien",
    () =>
      Effect.gen(function* () {
        const r = yield* correr([{ envia: texto("Parte") }, { envia: texto("Parte") }, listo])
        expect(r.error).toBeUndefined()
        expect(r.textos).toEqual(["listo"])
        expect(r.peticiones).toBe(3)
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "si cada paso ejecuta una herramienta, hay avance y no se detiene aunque nunca llegue el cierre",
    () =>
      Effect.gen(function* () {
        const pasos = [1, 2, 3, 4, 5].map((n) => ({ envia: orden(`call_${n}`, `echo ${n} >> efecto.txt`) }))
        const r = yield* correr([...pasos, listo])
        expect(r.error).toBeUndefined()
        expect(r.efecto).toBe("1\n2\n3\n4\n5\n")
        expect(r.textos).toEqual(["listo"])
      }),
    { git: true },
    30_000,
  )
})

describe("el modelo anuncia una herramienta y no la pide", () => {
  const anuncio = (previo = "") => ({ envia: previo + trozo({}, "tool_calls") + "data: [DONE]\n\n" })
  for (const [nombre, paso] of [
    ["sin nada", anuncio()],
    ["con texto", anuncio(texto("Voy a leerlo"))],
  ] as const) {
    it.instance(
      `${nombre}, siempre igual: se detiene a la tercera y lo dice`,
      () =>
        Effect.gen(function* () {
          const r = yield* correr([paso])
          expect(r.terminado).toBe(true)
          expect(r.peticiones).toBe(CierreTurno.MAX_SIN_CIERRE)
          expect(r.error?.data).toMatchObject({ message: CierreTurno.ERROR_SIN_LLAMADA })
        }),
      { git: true },
      30_000,
    )
    it.instance(
      `${nombre}, una vez: se le avisa y el trabajo sigue`,
      () =>
        Effect.gen(function* () {
          const r = yield* correr([paso, { envia: orden("call_1", ANOTAR) }, listo])
          expect(r.error).toBeUndefined()
          expect(r.efecto).toBe("hecho\n")
          expect(r.textos.at(-1)).toBe("listo")
          expect(r.peticiones).toBe(3)
        }),
      { git: true },
      30_000,
    )
  }
})

describe("la conexión se cae a mitad de la respuesta", () => {
  it.instance(
    "si los reintentos fracasan, se conserva el texto más largo que llegó",
    () =>
      Effect.gen(function* () {
        const r = yield* correr([
          { envia: texto("Parte uno del texto"), corta: 200 },
          { envia: texto("Parte"), corta: 200 },
          RECHAZO,
        ])
        expect(r.error?.name).toBe("APIError")
        expect(r.textos).toEqual(["Parte uno del texto"])
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "si el reintento responde, no se guarda el texto cortado junto a la respuesta",
    () =>
      Effect.gen(function* () {
        const r = yield* correr([{ envia: texto("Parte uno"), corta: 200 }, listo])
        expect(r.error).toBeUndefined()
        expect(r.textos).toEqual(["listo"])
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "una llamada a medias de un intento anterior no impide seguir tras una herramienta terminada",
    () =>
      Effect.gen(function* () {
        const r = yield* correr([
          { envia: aMedias("call_1"), corta: 200 },
          { envia: orden("call_2", ANOTAR), corta: 1500 },
          listo,
        ])
        expect(r.error).toBeUndefined()
        expect(r.textos).toEqual(["listo"])
        expect(r.efecto).toBe("hecho\n")
        expect(r.herramientas).toEqual(["error", "completed"])
        expect(r.peticiones).toBe(3)
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "una llamada a medias en el mismo intento que la terminada sigue siendo un error",
    () =>
      Effect.gen(function* () {
        const otra = trozo({
          tool_calls: [
            { index: 1, id: "call_2", type: "function", function: { name: "bash", arguments: '{"command":"echo' } },
          ],
        })
        const r = yield* correr([{ envia: orden("call_1", ANOTAR) + otra, corta: 1500 }, listo])
        expect(r.error).toBeDefined()
        expect(r.efecto).toBe("hecho\n")
        expect(r.peticiones).toBe(1)
      }),
    { git: true },
    30_000,
  )
})

test("el aviso de cortes seguidos dice el mismo número que se aplica", () => {
  expect(CierreTurno.ERROR_SIN_CIERRE).toContain(`${CierreTurno.MAX_SIN_CIERRE} veces seguidas`)
})
