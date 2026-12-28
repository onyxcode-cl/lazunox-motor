import { describe, expect } from "bun:test"
import { Effect } from "effect"
import path from "path"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { MessageID, PartID } from "../../src/session/schema"
import { Afirmaciones } from "../../src/session/afirmaciones"
import { ComprobacionCambio } from "../../src/session/comprobacion-cambio"
import { Snapshot } from "../../src/snapshot"
import { conEntorno, it, sesionConPeticion, todasLasPartes, useServerConfig } from "./bucle-util"

const EJECUTA = JSON.stringify(process.execPath)
const codigo = (cuenta: string) => `export function reparto(total, cupo) {\n  return ${cuenta}\n}\n`
const MAL = "Math.round(total / cupo)"
const BIEN = "Math.ceil(total / cupo)"
const correr = (bucles: string, detras = "") => ({
  command: `${EJECUTA} -e ${JSON.stringify(
    `import { reparto } from './reparto.mjs'; import assert from 'node:assert'; const cuenta = (t, c) => { let e = 0; for (let i = 0; i < t; i += c) e++; return e }; ${bucles}`,
  )}${detras}`,
  description: "Comprueba",
})
const CRUZADO = correr(
  "for (let t = 0; t <= 60; t++) for (let c = 1; c <= 20; c++) assert.equal(reparto(t, c), cuenta(t, c))",
)
const SUELTO = correr(
  "for (let t = 0; t <= 60; t++) assert.equal(reparto(t, 1), t); for (let c = 1; c <= 20; c++) assert.equal(reparto(0, c), 0)",
)
const CORTO = correr(
  "for (let t = 0; t <= 60; t++) for (const c of [1, 2, 5]) assert.equal(reparto(t, c), cuenta(t, c))",
)

const PEDIDO = "Un grupo incompleto ocupa un cupo más. Corrige el cálculo."
const preparar = (pedido = PEDIDO, ajustes = {}, agente = "build") =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig()
    const archivo = path.join(dir, "reparto.mjs")
    yield* Effect.promise(async () => {
      const config = path.join(dir, "opencode.json")
      await Bun.write(config, JSON.stringify({ ...(await Bun.file(config).json()), ...ajustes }))
      await Bun.write(archivo, codigo("Math.floor(total / cupo)"))
    })
    const s = yield* sesionConPeticion(pedido)
    if (agente !== "build")
      yield* s.prompt.prompt({
        sessionID: s.session.id,
        agent: agente,
        noReply: true,
        parts: [{ type: "text", text: pedido }],
      })
    return {
      ...s,
      dir,
      llm,
      archivo,
      editar: (de: string, a: string) => llm.tool("edit", { filePath: archivo, oldString: de, newString: a }),
      bash: (input: Record<string, unknown>) => llm.tool("bash", input),
      notas: Effect.gen(function* () {
        const { partes } = yield* todasLasPartes(s.session.id)
        return {
          notas: partes.flatMap((p) =>
            p.type === "tool" && p.state.status === "completed" && p.state.metadata?.[ComprobacionCambio.NOTA]
              ? [[p.tool, p.state.metadata[ComprobacionCambio.NOTA].tipo]]
              : [],
          ),
          avisos: partes.flatMap((p) =>
            p.type === "text" && p.metadata?.[ComprobacionCambio.MARCA] ? [p.metadata[ComprobacionCambio.MARCA]] : [],
          ),
          salidas: partes.flatMap((p) => (p.type === "tool" && p.state.status === "completed" ? [p.state.output] : [])),
        }
      }),
    }
  })
const FLOOR = "Math.floor(total / cupo)"
const mensajes = (peticion: Record<string, unknown>) => peticion.messages as { role: string; content: unknown }[]
const veces = (peticion: Record<string, unknown>) =>
  JSON.stringify(mensajes(peticion)).split("antes de escribir la respuesta final, haz una comprobación").length - 1

describe("bucle: pedir la comprobación antes de la primera respuesta final", () => {
  it.instance(
    "llega con la edición, una sola vez, sin turnos de más ni cambiar lo ya enviado",
    () =>
      Effect.gen(function* () {
        const s = yield* preparar()
        yield* s.editar(FLOOR, BIEN)
        yield* s.bash(CRUZADO)
        yield* s.llm.text("Listo.")
        yield* s.prompt.loop({ sessionID: s.session.id })
        const r = yield* s.notas
        expect(r.notas).toEqual([["edit", "antes"]])
        expect(r.avisos).toEqual([])
        // Aparte del resultado: quien analiza la salida no lo toma por texto del programa.
        expect(r.salidas.some((x) => x.includes("comprobación"))).toBe(false)
        const peticiones = yield* s.llm.inputs
        expect(peticiones.map(veces)).toEqual([0, 1, 1])
        expect(JSON.stringify(peticiones[1])).toContain("crúzalas en el mismo recorrido")
        expect(JSON.stringify(peticiones[1])).toContain("sin copiar la fórmula")
        expect(JSON.stringify(peticiones[1])).toContain("incluido el caso fallido")
        expect(JSON.stringify(peticiones[1])).toContain("Si ambas pasan en la versión final, cierra sin repetirlas")
        for (const [i, p] of peticiones.slice(0, -1).entries())
          expect(mensajes(peticiones[i + 1]!).slice(0, mensajes(p).length)).toEqual(mensajes(p))
      }),
    { git: true },
  )

  it.instance(
    "quien no hace caso recibe el mismo control de cierre de antes",
    () =>
      Effect.gen(function* () {
        const s = yield* preparar()
        yield* s.editar(FLOOR, MAL)
        yield* s.llm.text("Listo.")
        yield* s.llm.text("Todo correcto.")
        yield* s.prompt.loop({ sessionID: s.session.id })
        const r = yield* s.notas
        expect(r.notas).toEqual([["edit", "antes"]])
        expect(r.avisos).toEqual(["pedir", "limite"])
        expect(yield* s.llm.calls).toBe(3)
      }),
    { git: true },
  )

  it.instance(
    "tras corregir se pide repetir en el momento, con las pruebas del proyecto",
    () =>
      Effect.gen(function* () {
        const s = yield* preparar()
        yield* s.editar(FLOOR, MAL)
        yield* s.bash(CRUZADO)
        yield* s.editar(MAL, BIEN)
        yield* s.bash(CRUZADO)
        yield* s.llm.text("Corregido y comprobado.")
        yield* s.prompt.loop({ sessionID: s.session.id })
        const r = yield* s.notas
        expect(r.notas).toEqual([
          ["edit", "antes"],
          ["edit", "repetir"],
        ])
        expect(r.avisos).toEqual([])
        expect(yield* s.llm.calls).toBe(5)
        expect(JSON.stringify((yield* s.llm.inputs)[3])).toContain("Volviste a editar")
        expect(JSON.stringify((yield* s.llm.inputs)[3])).toContain("las pruebas del proyecto relacionadas")
      }),
    { git: true },
  )

  it.instance(
    "recorridos sueltos no acreditan: se dice al verlos y, si siguen así, al cerrar",
    () =>
      Effect.gen(function* () {
        const s = yield* preparar()
        yield* s.editar(FLOOR, MAL)
        yield* s.bash(SUELTO)
        yield* s.llm.text("Listo.")
        yield* s.bash(CRUZADO)
        yield* s.editar(MAL, BIEN)
        yield* s.bash(CRUZADO)
        yield* s.llm.text("Corregido.")
        yield* s.prompt.loop({ sessionID: s.session.id })
        const r = yield* s.notas
        expect(r.notas).toEqual([
          ["edit", "antes"],
          ["bash", "ampliar"],
        ])
        expect(r.avisos).toEqual(["pedir"])
        expect(yield* Effect.promise(() => Bun.file(s.archivo).text())).toBe(codigo(BIEN))
      }),
    { git: true },
  )

  it.instance(
    "con una lista breve no se sabe si basta: se indica una vez y no se retiene el cierre",
    () =>
      Effect.gen(function* () {
        const s = yield* preparar()
        yield* s.editar(FLOOR, BIEN)
        yield* s.bash(CORTO)
        yield* s.bash(CORTO)
        yield* s.llm.text("Listo.")
        yield* s.prompt.loop({ sessionID: s.session.id })
        const r = yield* s.notas
        expect(r.notas).toEqual([
          ["edit", "antes"],
          ["bash", "ampliar"],
        ])
        expect(r.avisos).toEqual([])
        expect(yield* s.llm.calls).toBe(4)
      }),
    { git: true },
  )

  it.instance(
    "también ve lo que escribió una orden de shell",
    () =>
      Effect.gen(function* () {
        const s = yield* preparar()
        yield* s.bash({ command: `cat > reparto.mjs <<'FIN'\n${codigo(BIEN)}FIN`, description: "Corrige" })
        yield* s.bash(CRUZADO)
        yield* s.llm.text("Listo.")
        yield* s.prompt.loop({ sessionID: s.session.id })
        expect((yield* s.notas).notas).toEqual([["bash", "antes"]])
      }),
    { git: true },
  )
})

describe("bucle: el fallo superado y lo que falta se dicen por separado", () => {
  const recorre = (mas: string, cupos: string, debe: string) =>
    `for (const t of [0, 1, 7, 10, 11, 25, 60${mas}]) for (const c of [1, 2, 3, 5, 7, 9, 10, 20${cupos}]) { const debe = ${debe}; assert.equal(reparto(t, c), debe) }`
  const FALLA = correr(recorre("", "", "cuenta(t, c)"))
  const AMPLIA = correr(recorre(", 90, 400", ", 2.5", "Number.isInteger(c) ? cuenta(t, c) : Math.ceil(t / c)"))
  const SUELTA = correr("assert.equal(reparto(10, 5), 2)")

  for (const agente of ["build", "tasks"])
    it.instance(
      `una repetición más amplia supera el fallo y solo falta contrastar lo copiado: ${agente}`,
      () =>
        Effect.gen(function* () {
          const s = yield* preparar(PEDIDO, { agent: { tasks: { mode: "primary" } } }, agente)
          yield* s.editar(FLOOR, MAL)
          yield* s.bash(FALLA)
          yield* s.editar(MAL, BIEN)
          yield* s.bash({ ...AMPLIA, command: `git status --short && ${AMPLIA.command}` })
          yield* s.bash(CRUZADO)
          yield* s.llm.text("Corregido y comprobado.")
          yield* s.prompt.loop({ sessionID: s.session.id })
          const r = yield* s.notas
          expect(r.notas.map((n) => n[1])).toEqual(["antes", "repetir", "ampliar"])
          expect(r.avisos).toEqual([])
          expect(yield* s.llm.calls).toBe(6)
          const ultima = JSON.stringify((yield* s.llm.inputs).at(-1))
          expect(ultima).toContain("repite la misma fórmula del código, `return Math.ceil(total / cupo)`")
          expect(ultima).not.toContain("no ha pasado esa misma comprobación")
        }),
      { git: true },
    )

  it.instance(
    "un fallo que no se repitió se señala por su función antes de cerrar",
    () =>
      Effect.gen(function* () {
        const s = yield* preparar()
        yield* s.editar(FLOOR, MAL)
        yield* s.bash(CRUZADO)
        yield* s.editar(MAL, BIEN)
        yield* s.bash(SUELTA)
        yield* s.bash(CRUZADO)
        yield* s.llm.text("Corregido y comprobado.")
        yield* s.prompt.loop({ sessionID: s.session.id })
        const r = yield* s.notas
        expect(r.notas.map((n) => n[1])).toEqual(["antes", "repetir", "precisar"])
        expect(r.avisos).toEqual([])
        expect(yield* s.llm.calls).toBe(6)
        expect(JSON.stringify((yield* s.llm.inputs).at(-1))).toContain("Una comprobación de `reparto` encontró una")
      }),
    { git: true },
  )

  it.instance(
    "sin repetir la que falló el cierre sigue retenido, y acaba con el límite dicho",
    () =>
      Effect.gen(function* () {
        const s = yield* preparar()
        yield* s.editar(FLOOR, MAL)
        yield* s.bash(FALLA)
        yield* s.editar(MAL, BIEN)
        yield* s.bash(SUELTA)
        yield* s.llm.text("Listo.")
        yield* s.llm.text("Listo de verdad.")
        const fin = yield* s.prompt.loop({ sessionID: s.session.id })
        expect((yield* s.notas).avisos).toEqual(["contraejemplo", "limite"])
        // Hubo una comprobación posterior: no se dice que la versión final quedara sin comprobar.
        const dicho = JSON.stringify(fin.parts)
        expect(dicho).toContain("no se pudo confirmar que repita los casos que antes fallaron")
        expect(dicho).not.toContain("quedó sin comprobar")
        expect(yield* s.llm.calls).toBe(6)
      }),
    { git: true },
  )
})

describe("bucle: git no pudo leer lo que cambió", () => {
  it.instance(
    "un fallo al comparar no cuenta como «quedó igual»: el cierre sigue retenido",
    () =>
      Effect.gen(function* () {
        const snapshot = yield* Snapshot.Service
        const original = snapshot.fileDiff
        const lecturas: boolean[] = []
        // La primera lectura pide a git un árbol que no existe: el error es el real, una sola vez.
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            Object.assign(snapshot, {
              fileDiff: (...[desde, hasta, archivo, tope]: Parameters<typeof original>) =>
                original(lecturas.length ? desde : "0".repeat(40), hasta, archivo, tope).pipe(
                  Effect.tap((d) => Effect.sync(() => lecturas.push(d.fallo === true))),
                ),
            }),
          ),
          () => Effect.sync(() => Object.assign(snapshot, { fileDiff: original })),
        )
        const s = yield* preparar()
        yield* s.editar(FLOOR, BIEN)
        yield* s.llm.text("Listo.")
        yield* s.llm.text("Listo de verdad.")
        yield* s.prompt.loop({ sessionID: s.session.id })
        expect((yield* s.notas).avisos).toEqual(["pedir", "limite"])
        // El fallo no se recuerda: en el cierre siguiente se vuelve a leer.
        expect(lecturas).toEqual([true, false])
      }),
    { git: true },
  )
})

describe("bucle: cuándo no se pide", () => {
  it.instance(
    "documento, formato, reescritura sin cambios de lógica y lectura",
    () =>
      Effect.gen(function* () {
        const s = yield* preparar()
        yield* s.llm.tool("read", { filePath: s.archivo })
        yield* s.llm.tool("write", { filePath: path.join(s.dir, "GUIA.md"), content: "Divide total / cupo.\n" })
        yield* s.editar("  return", "    return")
        yield* s.llm.tool("write", {
          filePath: s.archivo,
          content: "// Reparto por grupos\n" + codigo(FLOOR),
        })
        yield* s.llm.text("Listo.")
        yield* s.prompt.loop({ sessionID: s.session.id })
        const r = yield* s.notas
        expect(r).toMatchObject({ notas: [], avisos: [] })
        expect(yield* s.llm.calls).toBe(5)
      }),
    { git: true },
  )

  const callado = (nombre: string, pedido: string | undefined, ajustes: Record<string, unknown>) =>
    it.instance(
      nombre,
      () =>
        Effect.gen(function* () {
          const s = yield* preparar(pedido, ajustes)
          yield* s.editar(FLOOR, BIEN)
          yield* s.llm.text("Listo.")
          yield* s.prompt.loop({ sessionID: s.session.id })
          expect((yield* s.notas).notas).toEqual([])
          expect((yield* s.llm.inputs).map(veces)).toEqual([0, 0])
        }),
      { git: true },
    )
  callado("la persona no quiere pruebas", "Corrige el redondeo, no ejecutes pruebas.", {})
  callado("no quedan pasos para comprobar y responder", undefined, { agent: { build: { steps: 2 } } })

  it.instance(
    "sin permiso de shell o con el control apagado",
    () =>
      Effect.gen(function* () {
        const s = yield* preparar()
        yield* s.sessions.setPermission({
          sessionID: s.session.id,
          permission: [
            { permission: "*", pattern: "*", action: "allow" },
            { permission: "bash", pattern: "*", action: "deny" },
          ],
        })
        yield* s.editar(FLOOR, BIEN)
        yield* s.llm.text("Listo.")
        yield* s.prompt.loop({ sessionID: s.session.id })
        expect((yield* s.notas).notas).toEqual([])
        const otra = yield* sesionConPeticion("Cámbialo otra vez.")
        yield* conEntorno("LAZUNOX_COMPROBACION", "0", () =>
          Effect.gen(function* () {
            yield* s.editar(BIEN, MAL)
            yield* s.llm.text("Listo.")
            yield* otra.prompt.loop({ sessionID: otra.session.id })
          }),
        )
        expect((yield* s.llm.inputs).map(veces)).toEqual([0, 0, 0, 0])
      }),
    { git: true },
  )
})

const PRUEBAS = `${EJECUTA} test reparto.test.mjs`
const contraste = (nombre: string, bucles: string) =>
  `import { test } from "bun:test"\nimport assert from "node:assert"\nimport { ${nombre} as f } from "./${nombre}.mjs"\nconst cuenta = (t, c) => { let e = 0; for (let i = 0; i < t; i += c) e++; return e }\ntest("${nombre}", () => { ${bucles} })\n`
const CRUCE = "for (let t = 0; t <= 60; t++) for (let c = 1; c <= 20; c++) assert.equal(f(t, c), cuenta(t, c))"
const DIAGONAL = "for (let t = 1; t <= 200; t++) assert.equal(f(t, t), 1)"

type Listo = Effect.Success<ReturnType<typeof preparar>>

for (const [modo, agente] of [
  ["Code", "build"],
  ["Overdrive", "tasks"],
] as const) {
  const caso = (
    nombre: string,
    prueba: (
      s: Listo,
    ) => Effect.Effect<void, unknown, Effect.Services<ReturnType<typeof preparar | typeof todasLasPartes>>>,
    pedido = PEDIDO,
  ) =>
    it.instance(
      `${modo}: ${nombre}`,
      () => Effect.flatMap(preparar(pedido, { agent: { tasks: { mode: "primary" } } }, agente), prueba),
      { git: true },
    )

  describe(`bucle en ${modo}: qué acredita y qué se repite`, () => {
    caso("un segundo cálculo recibe los criterios antes de su primera prueba y sigue exigiendo un contraste", (s) =>
      Effect.gen(function* () {
        yield* s.editar(FLOOR, BIEN)
        yield* s.bash(CRUZADO)
        yield* s.llm.tool("write", {
          filePath: path.join(s.dir, "grupos.mjs"),
          content: "export function grupos(t, c) {\n  return Math.ceil(t / c)\n}\n",
        })
        const probar = (prueba: typeof CRUZADO) =>
          s.bash({ ...prueba, command: prueba.command.replaceAll("reparto", "grupos") })
        yield* probar(SUELTO)
        yield* probar(CRUZADO)
        yield* s.llm.text("Listo.")
        yield* s.prompt.loop({ sessionID: s.session.id })
        const r = yield* s.notas
        expect(r.notas.map((n) => n[1])).toEqual(["antes", "repetir", "ampliar"])
        expect(r.avisos).toEqual([])
        const ultima = JSON.stringify(mensajes((yield* s.llm.inputs)[3]!).at(-1))
        expect(ultima).toContain("grupos.mjs")
        expect(ultima).not.toContain("Volviste a editar")
        expect(ultima).toContain("crúzalas en el mismo recorrido")
      }),
    )

    caso("las pruebas encadenadas con el contraste no se piden otra vez", (s) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(path.join(s.dir, "reparto.test.mjs"), contraste("reparto", "assert.equal(f(5, 2), 3)")),
        )
        yield* s.bash({ command: PRUEBAS, description: "Pruebas" })
        yield* s.editar(FLOOR, BIEN)
        yield* s.bash({ ...CRUZADO, command: `${PRUEBAS} && ${CRUZADO.command}` })
        yield* s.llm.text("Corregido. Las pruebas pasan correctamente.")
        yield* s.prompt.loop({ sessionID: s.session.id })
        expect((yield* s.notas).avisos).toEqual([])
        expect(yield* s.llm.calls).toBe(4)
      }),
    )

    caso("una buena prueba de otro archivo no acredita el cálculo mal comprobado", (s) =>
      Effect.gen(function* () {
        yield* s.llm.tool("write", {
          filePath: path.join(s.dir, "grupos.mjs"),
          content: "export function grupos(t, c) {\n  return Math.ceil(t / c)\n}\n",
        })
        yield* s.editar(FLOOR, MAL)
        yield* s.llm.tool("write", {
          filePath: path.join(s.dir, "reparto.test.mjs"),
          content: contraste("reparto", DIAGONAL),
        })
        yield* s.llm.tool("write", {
          filePath: path.join(s.dir, "grupos.test.mjs"),
          content: contraste("grupos", CRUCE),
        })
        yield* s.bash({ command: `${PRUEBAS} grupos.test.mjs`, description: "Pruebas" })
        yield* s.llm.text("Listo.")
        yield* s.bash(CRUZADO)
        yield* s.editar(MAL, BIEN)
        yield* s.bash(CRUZADO)
        yield* s.llm.text("Corregido.")
        yield* s.prompt.loop({ sessionID: s.session.id })
        const r = yield* s.notas
        expect(r.avisos).toEqual(["pedir"])
        const aviso = JSON.stringify((yield* s.llm.inputs)[6])
        expect(aviso).toContain("Cambiaste la lógica de `reparto.mjs` y falta")
        expect(yield* Effect.promise(() => Bun.file(s.archivo).text())).toBe(codigo(BIEN))
      }),
    )

    caso("una prueba puntual después del cruce no deshace lo comprobado", (s) =>
      Effect.gen(function* () {
        yield* s.editar(FLOOR, BIEN)
        yield* s.bash(CRUZADO)
        yield* s.bash(correr("assert.equal(reparto(0, 7), 0)"))
        yield* s.bash(SUELTO)
        yield* s.llm.text("Listo.")
        yield* s.prompt.loop({ sessionID: s.session.id })
        expect(yield* s.notas).toMatchObject({ notas: [["edit", "antes"]], avisos: [] })
        expect(yield* s.llm.calls).toBe(5)
      }),
    )

    caso("si faltan las dos cosas se piden juntas y una sola vez", (s) =>
      Effect.gen(function* () {
        yield* s.bash({ command: "npm test || exit 1", description: "Pruebas" })
        yield* s.bash({ command: "node --test falta.test.mjs", description: "Pruebas" })
        yield* s.editar(FLOOR, BIEN)
        yield* s.llm.text("Corregido. Las pruebas pasan correctamente.")
        yield* s.bash({ ...CRUZADO, command: `${CRUZADO.command}` })
        yield* s.llm.text("Corregido y comprobado.")
        yield* s.prompt.loop({ sessionID: s.session.id })
        expect((yield* s.notas).avisos).toEqual(["pedir"])
        const aviso = JSON.stringify((yield* s.llm.inputs)[4])
        expect(aviso).toContain(Afirmaciones.JUNTO)
        expect(aviso).toContain("falta una comprobación independiente")
        // Un solo cierre: no se le dice dos veces cómo responder.
        expect(aviso).not.toContain("Haz ahora esa comprobación de verdad")
        expect(yield* s.llm.calls).toBe(6)
      }),
    )

    for (const [pedido, notas] of [
      [PEDIDO, [["edit", "antes"]]],
      ["Corrige el cálculo, no hagas pruebas.", []],
    ] as const)
      caso(
        `tras compactar manda el pedido vigente: ${pedido}`,
        (s) =>
          Effect.gen(function* () {
            const { id: sessionID } = s.session
            const actual = (yield* s.sessions.messages({ sessionID })).at(-1)!.info
            if (actual.role !== "user") throw new Error("falta el pedido")
            const { model } = actual
            const mensaje = <I extends SessionV1.Info>(info: I, parte: Record<string, unknown>) =>
              Effect.gen(function* () {
                yield* s.sessions.updateMessage(info)
                yield* s.sessions.updatePart({
                  id: PartID.ascending(),
                  messageID: info.id,
                  sessionID,
                  ...parte,
                } as SessionV1.Part)
                return info
              })
            const marca = yield* mensaje(
              {
                id: MessageID.ascending(),
                role: "user",
                sessionID,
                agent: agente,
                model,
                time: { created: Date.now() },
              },
              { type: "compaction", auto: true },
            )
            yield* mensaje(
              {
                id: MessageID.ascending(),
                role: "assistant",
                sessionID,
                parentID: marca.id,
                mode: "compaction",
                agent: "compaction",
                summary: true,
                finish: "stop",
                path: { cwd: s.dir, root: s.dir },
                cost: 0,
                tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                ...model,
                time: { created: Date.now(), completed: Date.now() },
              },
              { type: "text", text: "Se estaba corrigiendo un cálculo." },
            )
            yield* mensaje(
              {
                id: MessageID.ascending(),
                role: "user",
                sessionID,
                agent: agente,
                model,
                time: { created: Date.now() },
              },
              { type: "text", text: "Continúa.", synthetic: true, metadata: { compaction_continue: true } },
            )
            yield* s.editar(FLOOR, BIEN)
            yield* s.bash(CRUZADO)
            yield* s.llm.text("Listo.")
            yield* s.prompt.loop({ sessionID })
            const r = yield* s.notas
            expect(r.notas).toEqual(notas.map((n) => [...n]))
            expect(r.avisos).toEqual([])
            expect((yield* s.llm.inputs).map(veces)).toEqual(notas.length ? [0, 1, 1] : [0, 0, 0])
          }),
        pedido,
      )
  })
}
