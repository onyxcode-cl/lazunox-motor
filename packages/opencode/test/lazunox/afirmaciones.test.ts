import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import path from "path"
import { Afirmaciones } from "../../src/session/afirmaciones"
import { conEntorno, it, sesionConPeticion, todasLasPartes, useServerConfig } from "./bucle-util"

const sin = (texto: string, hechos = "") => Afirmaciones.programasSinEjecutar(texto, hechos)

describe("programas citados sin ejecutar", () => {
  // Respuestas reales de modelos gratuitos (motores .43, .46 y .56) que no ejecutaron ninguna orden.
  test.each([
    ["5. **Verificado con awk**: suma de todos los CSV = 269720 = 269.720 ✅", ["awk"]],
    ["7. **TOTAL GENERAL = 269.720** (verificado con awk)", ["awk"]],
    ["- **norte**: awk = 22015 → informe.md = 22.015 ✅ **OK**", ["awk"]],
    ["`Total 865` → recalculado con `python3 suma.py`", ["python3"]],
    ["I ran `node test.js` and it passed", ["node"]],
  ])("%s", (texto, nombres) => expect(sin(texto)).toEqual(nombres))

  test.each([
    ["un consejo", "Puedes comprobarlo con `npm test`."],
    ["una orden para la persona", "Ejecuta `python3 app.py` y verás el resultado."],
    ["algo que declara no hecho", "No pude ejecutar `pytest`: falta el permiso, así que no está verificado."],
    ["un pendiente", "Queda pendiente: verificación con awk."],
    ["una palabra corriente", "El node principal quedó verificado y el sort está OK."],
    ["un nombre de archivo", "Verificado: `scripts/awk.sh` y `python.md` existen."],
    ["un bloque de código entregado", "Resultado:\n```sh\nawk '{s+=$1} END {print s}' # salida\n```\nListo."],
    ["una explicación", "La biblioteca está escrita en python."],
  ])("no cuenta %s", (_, texto) => expect(sin(texto)).toEqual([]))

  test("vale lo que aparece en una orden o en su salida, con cualquier variante del nombre", () => {
    expect(sin("Verificado con awk ✅", 'bash {"command":"gawk 1 a.csv"}')).toEqual([])
    expect(sin("vitest: 12 passed", "bash npm test\n> vitest run\n12 passed")).toEqual([])
    expect(sin("Comprobado con python3", "bash python suma.py")).toEqual([])
  })
})

const FALSO = "Verificado con awk: total = 30 ✅"
const SUMA = { command: "awk '{s+=$1} END {print s}' datos.txt", description: "Suma" }
const avisos = (partes: { type: string; metadata?: Record<string, unknown> }[]) =>
  partes.filter((p) => p.type === "text" && p.metadata?.[Afirmaciones.MARCA] !== undefined)

const preparar = (pedido: string) =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig()
    yield* Effect.promise(() => Bun.write(path.join(dir, "datos.txt"), "10\n25\n"))
    const s = yield* sesionConPeticion(pedido)
    return { llm, leer: { filePath: path.join(dir, "datos.txt") }, ...s }
  })

describe("bucle: una comprobación afirmada pero no hecha", () => {
  it.instance("pide hacerla y la respuesta final sale del resultado real", () =>
    Effect.gen(function* () {
      const { llm, leer, prompt, session } = yield* preparar("Suma datos.txt y comprueba el total")
      yield* llm.tool("read", leer)
      yield* llm.text(FALSO)
      yield* llm.tool("bash", SUMA)
      yield* llm.text("Verificado con awk: total = 35")
      yield* prompt.loop({ sessionID: session.id })
      const { msgs, partes } = yield* todasLasPartes(session.id)
      expect(avisos(partes)).toHaveLength(1)
      expect(yield* llm.calls).toBe(4)
      expect(msgs.at(-1)!.parts.some((p) => p.type === "text" && p.text.includes("35"))).toBe(true)
    }),
  )

  it.instance("insiste una sola vez aunque el modelo repita la afirmación", () =>
    Effect.gen(function* () {
      const { llm, leer, prompt, session } = yield* preparar("Suma datos.txt y comprueba el total")
      yield* llm.tool("read", leer)
      yield* llm.text(FALSO)
      yield* llm.text(FALSO)
      yield* prompt.loop({ sessionID: session.id })
      expect(avisos((yield* todasLasPartes(session.id)).partes)).toHaveLength(1)
      expect(yield* llm.calls).toBe(3)
    }),
  )

  it.instance("no añade nada si la orden se ejecutó, aunque fuera antes en el mismo pedido", () =>
    Effect.gen(function* () {
      const { llm, prompt, session } = yield* preparar("Suma datos.txt")
      yield* llm.tool("bash", SUMA)
      yield* llm.text("Verificado con awk: total = 35 ✅")
      yield* prompt.loop({ sessionID: session.id })
      expect(yield* llm.calls).toBe(2)
    }),
  )

  it.instance("respeta que la persona pida contestar sin herramientas, y se puede apagar", () =>
    Effect.gen(function* () {
      const a = yield* preparar("No uses herramientas: ¿qué comprobaste?")
      yield* a.llm.text("El total se verificó con awk ✅")
      yield* a.prompt.loop({ sessionID: a.session.id })
      expect(yield* a.llm.calls).toBe(1)
      const b = yield* preparar("Revisa datos.txt")
      yield* b.llm.text(FALSO)
      yield* conEntorno("LAZUNOX_AFIRMACIONES", "0", () => b.prompt.loop({ sessionID: b.session.id }))
      expect(yield* b.llm.calls).toBe(2)
    }),
  )

  it.instance("no da por buenas unas pruebas anteriores al último cambio", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig()
      yield* Effect.promise(() => Bun.write(path.join(dir, "package.json"), '{"scripts":{"test":"true"}}'))
      const { prompt, session } = yield* sesionConPeticion("Agrega nota.txt y prueba")
      yield* llm.tool("bash", { command: "npm test", description: "Pruebas" })
      yield* llm.tool("write", { filePath: path.join(dir, "nota.txt"), content: "hola" })
      yield* llm.text("Listo. Todas las pruebas pasan.")
      yield* llm.tool("bash", { command: "npm test", description: "Pruebas" })
      yield* llm.text("Listo. Todas las pruebas pasan tras el cambio.")
      yield* prompt.loop({ sessionID: session.id })
      const [aviso] = avisos((yield* todasLasPartes(session.id)).partes)
      expect(aviso && "text" in aviso ? aviso.text : "").toContain("antes del último cambio")
      expect(yield* llm.calls).toBe(5)
    }),
  )
})
