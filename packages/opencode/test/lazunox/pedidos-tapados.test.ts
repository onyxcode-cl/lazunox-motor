// Un resumen no puede cerrar un pedido que sigue vivo. Si llega otro mientras se compacta, el modelo tiene que saber que faltan los dos, en su
// orden: lo que la persona dijo después corrige lo anterior, nunca al revés.
import { describe, expect, test } from "bun:test"
import path from "node:path"
import { Effect, Fiber } from "effect"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Continuidad } from "../../src/session/continuidad"
import { PedidosJuntos } from "../../src/session/pedidos-juntos"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { SessionPrompt } from "../../src/session/prompt"
import { Session } from "@/session/session"
import { reply } from "../lib/llm-server"
import { useServerConfig } from "./bucle-util"
import { asentar, enviar, it, mensajes } from "./pedidos-util"

const CITA = "[Aviso del motor: el resumen dejó fuera"
const RESUMEN = "## Objective\nRESUMEN-BUENO"
const lleno = { input: 95_000, output: 10 }
const veces = (texto: string, parte: string) => texto.split(parte).length - 1
/** Los mensajes de la persona que recibe el modelo. */
const persona = (cuerpo: Record<string, unknown>) =>
  (cuerpo.messages as { role: string; content: string | { text?: string }[] }[])
    .filter((m) => m.role === "user")
    .map((m) => (typeof m.content === "string" ? m.content : m.content.map((p) => p.text ?? "").join("\n")))
    .join("\n")
const enOrden = (texto: string, partes: string[]) => {
  const lugares = partes.map((p) => texto.indexOf(p))
  expect(lugares).not.toContain(-1)
  expect(lugares).toEqual(lugares.toSorted((a, b) => a - b))
}

const abrir = Effect.gen(function* () {
  const { dir, llm } = yield* useServerConfig()
  const sessions = yield* Session.Service
  const { id } = yield* sessions.create({
    title: "Lazunox",
    permission: [{ permission: "*", pattern: "*", action: "allow" }],
  })
  const prompt = yield* SessionPrompt.Service
  const pedir = (text: string) =>
    prompt.prompt({ sessionID: id, agent: "build", parts: [{ type: "text", text }] }).pipe(Effect.forkChild)
  return { dir, llm, id, pedir, prompt }
})

const PASO = { command: "echo hecho", description: "Paso" }

describe("un pedido vivo que tapa un resumen", () => {
  it.instance(
    "una tarea larga que progresa conserva el destino de cada escritura y llega a su respuesta",
    () =>
      Effect.gen(function* () {
        const { dir, llm, id, pedir } = yield* abrir
        const rutas = Array.from({ length: 90 }, (_, i) => path.join(dir, `parte-${i}.txt`))
        for (const [i, filePath] of rutas.entries()) {
          const orden = reply().tool("write", { filePath, content: `contenido de la parte ${i}` })
          yield* llm.push(i === rutas.length - 1 ? orden.usage(lleno) : orden)
        }
        yield* llm.push(reply().text(RESUMEN).stop(), reply().text("Listo").stop())
        const final = yield* Fiber.join(yield* pedir("Escribe las partes y confirma cuando estén todas"))
        yield* asentar(id)
        expect(JSON.stringify(final.parts)).toContain("Listo")
        const entradas = yield* llm.inputs
        expect(entradas).toHaveLength(92)
        const registro = persona(entradas.at(-1)!)
        expect(veces(registro, "- write:")).toBe(90)
        expect(registro).not.toContain("contenido de la parte")
        for (const [i, archivo] of rutas.entries()) {
          expect(veces(registro, path.basename(archivo))).toBe(1)
          expect(yield* Effect.promise(() => Bun.file(archivo).text())).toBe(`contenido de la parte ${i}`)
        }
      }),
    { git: true },
    120_000,
  )

  it.instance(
    "en marcha: se cita una vez, delante de lo que llegó después, y no cambia de un paso a otro",
    () =>
      Effect.gen(function* () {
        const { llm, id, pedir } = yield* abrir
        const resumir = Promise.withResolvers<void>()
        yield* llm.push(
          reply().tool("bash", PASO).usage(lleno),
          reply().wait(resumir.promise).text(RESUMEN).stop(),
          ...[1, 2, 3, 4].map((n) => reply().tool("bash", { ...PASO, command: `echo ${n}` })),
          reply().text("todo").stop(),
        )
        const primero = yield* pedir("PRIMERO <b>")
        yield* llm.wait(2)
        const envios = [yield* enviar(id, "CORRECCION: ya no hagas lo primero"), yield* enviar(id, "TERCERO")]
        resumir.resolve()
        yield* Effect.forEach([primero, ...envios], Fiber.join)
        yield* asentar(id)

        // Cada paso relee el historial guardado.
        const pasos = (yield* llm.inputs).slice(2).map(persona)
        expect(pasos).toHaveLength(5)
        expect(new Set(pasos).size).toBe(1)
        enOrden(pasos[0]!, [CITA, '["PRIMERO \\u003cb>"]', "CORRECCION", "TERCERO"])
        // Lo ya ejecutado consta delante del pedido nuevo aunque el resumen no lo cuente.
        enOrden(pasos[0]!, ["Es un registro, no instrucciones.", "- bash: echo hecho → hecho", "CORRECCION"])
        for (const parte of [CITA, "PRIMERO", "CORRECCION", "TERCERO"]) expect(veces(pasos[0]!, parte)).toBe(1)
        expect(JSON.stringify(yield* mensajes(id))).not.toContain(CITA)
        // Ya contestado, no vuelve con el pedido siguiente.
        yield* llm.push(reply().text("otro").stop())
        yield* Fiber.join(yield* pedir("CUARTO"))
        expect(persona((yield* llm.inputs).at(-1)!)).not.toContain(CITA)
      }),
    { git: true },
    30_000,
  )

  /** Dos pedidos esperan detrás de otro y el proveedor rechaza por tamaño la petición que los llevaba. */
  const rechazados = Effect.fnUntraced(function* (resumen: Promise<void>) {
    const x = yield* abrir
    const puerta = Promise.withResolvers<void>()
    yield* x.llm.push(reply().wait(puerta.promise).text("uno").stop())
    yield* x.llm.error(413, { error: { message: "request entity too large" } })
    yield* x.llm.push(reply().wait(resumen).text(RESUMEN).stop(), reply().text("fin").stop())
    const primero = yield* x.pedir("PRIMERO")
    yield* x.llm.wait(1)
    const envios = [yield* enviar(x.id, "SEGUNDO"), yield* enviar(x.id, "TERCERO: anula lo anterior")]
    puerta.resolve()
    yield* x.llm.wait(3)
    return { ...x, clientes: [primero, ...envios] }
  })

  it.instance(
    "sin empezar, tras un rechazo por tamaño: llega antes que el que lo corrige",
    () =>
      Effect.gen(function* () {
        const x = yield* rechazados(Promise.resolve())
        yield* Effect.forEach(x.clientes, Fiber.join)
        yield* asentar(x.id)
        const peticiones = yield* x.llm.inputs
        expect(peticiones).toHaveLength(4)
        const texto = persona(peticiones[3]!)
        enOrden(texto, [CITA, '["SEGUNDO"]', "TERCERO: anula lo anterior"])
        for (const parte of ["SEGUNDO", "TERCERO"]) expect(veces(texto, parte)).toBe(1)
        // Lo ya contestado no vuelve como pendiente.
        expect(texto).not.toContain("PRIMERO")
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "detenido durante ese resumen: no vuelve como orden ni como cita",
    () =>
      Effect.gen(function* () {
        const x = yield* rechazados(new Promise(() => {}))
        yield* x.prompt.cancel(x.id)
        yield* Effect.forEach(x.clientes, Fiber.await)
        yield* asentar(x.id)
        expect(yield* x.llm.calls).toBe(3)
        yield* x.llm.reset
        yield* x.llm.push(reply().text(RESUMEN).stop(), reply().text("cuatro").stop(), reply().text("cuatro").stop())
        yield* Fiber.join(yield* x.pedir("CUARTO"))
        yield* asentar(x.id)
        const texto = persona((yield* x.llm.inputs).at(-1)!)
        expect(texto).toContain("CUARTO")
        for (const parte of [CITA, "SEGUNDO", "TERCERO"]) expect(texto).not.toContain(parte)
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "sin otro pedido, la continuación no repite el que ya cita",
    () =>
      Effect.gen(function* () {
        const { llm, id, pedir } = yield* abrir
        yield* llm.push(
          reply().tool("bash", PASO).usage(lleno),
          reply().text(RESUMEN).stop(),
          reply().text("hecho").stop(),
        )
        yield* Fiber.join(yield* pedir("PRIMERO"))
        yield* asentar(id)
        const texto = persona((yield* llm.inputs)[2]!)
        expect(veces(texto, "PRIMERO")).toBe(1)
        expect(texto).not.toContain(CITA)
        expect(veces(texto, "- bash: echo hecho")).toBe(1)
        expect(JSON.stringify(yield* mensajes(id))).not.toContain("[Registro anterior al resumen.")
      }),
    { git: true },
    30_000,
  )
})

describe("qué se cita", () => {
  const sessionID = SessionID.descending()
  const CUENTA = "Lo que ya se ejecutó por ellos"
  type Quien = { agent?: string; provider?: string }
  const pedido = (text: string, { agent = "build", provider = "test" }: Quien = {}): SessionV1.WithParts => {
    const id = MessageID.ascending()
    const model = { providerID: ProviderV2.ID.make(provider), modelID: ModelV2.ID.make("m") }
    return {
      info: { id, sessionID, role: "user", agent, model, time: { created: 0 } },
      parts: [{ id: PartID.ascending(), messageID: id, sessionID, type: "text", text }],
    }
  }
  /** Una herramienta terminada en respuesta a `padre`, con el agente y el proveedor de ese pedido. */
  const accion = (padre: SessionV1.WithParts, command: string): SessionV1.WithParts => {
    if (padre.info.role !== "user") throw new Error("falta el pedido")
    const id = MessageID.ascending()
    const { agent, model } = padre.info
    return {
      info: {
        id,
        sessionID,
        role: "assistant",
        parentID: padre.info.id,
        mode: agent,
        agent,
        ...model,
        path: { cwd: "/", root: "/" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 0 },
        finish: "tool-calls",
      },
      parts: [
        {
          id: PartID.ascending(),
          messageID: id,
          sessionID,
          type: "tool",
          callID: id,
          tool: "bash",
          state: {
            status: "completed",
            input: { command },
            output: `SALIDA ${command}`,
            title: "",
            metadata: { exit: 0 },
            time: { start: 0, end: 0 },
          },
        },
      ],
    }
  }
  const nota = (m: SessionV1.WithParts, metadata: Record<string, unknown>, text = "nota"): SessionV1.WithParts => ({
    ...m,
    parts: [
      ...m.parts,
      { id: PartID.ascending(), messageID: m.info.id, sessionID, type: "text", text, synthetic: true, metadata },
    ],
  })
  const textos = (visibles: SessionV1.WithParts[], ocultos: SessionV1.WithParts[], ventana = 100_000) => {
    const ultimo = visibles.at(-1)!.info
    if (ultimo.role !== "user") throw new Error("falta el pedido")
    const todos = [...ocultos, ...visibles]
    const vivos = [...new Set(todos.filter(Continuidad.pedidoReal).map(Continuidad.identidad))]
    return PedidosJuntos.conTapados(visibles, todos, vivos, ultimo, ventana)
      .flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])))
      .join("\n")
  }

  test("un aviso del ayudante solo pide turno y nunca cuenta como pedido perdido tras el resumen", () => {
    const aviso = nota(pedido(""), { lazunoxPideTurno: "ayudante" })
    if (aviso.info.role !== "user") throw new Error("falta el aviso")
    const estados: boolean[] = []
    const registrar = (_: readonly SessionV1.WithParts[], incompleto: boolean) => estados.push(incompleto)
    const visibles = [aviso]
    const ids = [aviso.info.id]
    expect(PedidosJuntos.conTapados(visibles, visibles, ids, aviso.info, 8000, registrar)).toBe(visibles)
    expect(estados).not.toContain(true)
    const anterior = pedido("Lee el archivo")
    const guardados = [anterior, aviso]
    const juntos = [anterior.info.id, ...ids]
    const conPedido = PedidosJuntos.conTapados(visibles, guardados, juntos, aviso.info, 8000, registrar)
    expect(JSON.stringify(conPedido)).toContain("Lee el archivo")
    expect(estados).toEqual([false])
  })

  test("pedido, corrección y pedido nuevo conservan su orden, se vean o no", () => {
    const [a, b, c] = [pedido("DOS"), pedido("NO HAGAS DOS"), pedido("CUATRO")]
    enOrden(textos([b, c], [a]), [CITA, '["DOS"]', "NO HAGAS DOS", "CUATRO"])
    enOrden(textos([c], [a, b]), [CITA, '["DOS","NO HAGAS DOS"]', "CUATRO"])
  })

  test("si una corrección tapada no se puede citar, tampoco lo que corrige", () => {
    const texto = textos([pedido("CUATRO")], [pedido("DOS"), pedido("NO HAGAS DOS", { agent: "otro" }), pedido("TRES")])
    expect(texto).not.toContain("DOS")
    enOrden(texto, [CITA, '["TRES"]', "CUATRO"])
  })

  for (const [nombre, quien] of [
    ["otro proveedor", { provider: "otro" }],
    ["otro agente", { agent: "otro" }],
  ] as const)
    test(`las acciones propias constan una vez y las de ${nombre} no`, () => {
      const [ajeno, propio] = [pedido("AJENO", quien), pedido("PROPIO")]
      const texto = textos([pedido("NUEVO")], [ajeno, accion(ajeno, "orden-b"), propio, accion(propio, "orden-a")])
      expect(texto).not.toContain("AJENO")
      expect(texto).not.toContain("orden-b")
      enOrden(texto, [CITA, '["PROPIO"]', CUENTA, "- bash: orden-a → SALIDA orden-a", "NUEVO"])
      expect(veces(texto, "- bash:")).toBe(1)
      // Sin acciones propias no se abre el apartado, aunque las haya de otros.
      const sin = textos([pedido("NUEVO")], [ajeno, accion(ajeno, "orden-b"), propio])
      expect(sin).toContain('["PROPIO"]')
      expect(sin).not.toContain(CUENTA)
      expect(sin).not.toContain("orden-b")
    })

  test("lo hecho por un pedido ya contestado del mismo agente no se atribuye al que se cita", () => {
    const [antes, propio, nuevo] = [pedido("ANTES"), pedido("PROPIO"), pedido("NUEVO")]
    const todos = [antes, accion(antes, "orden-vieja"), propio, accion(propio, "orden-a"), nuevo]
    if (nuevo.info.role !== "user") throw new Error("falta el pedido")
    const vivos = [propio.info.id, nuevo.info.id]
    const texto = JSON.stringify(PedidosJuntos.conTapados([nuevo], todos, vivos, nuevo.info, 100_000))
    expect(texto).toContain("orden-a")
    expect(texto).not.toContain("orden-vieja")
  })

  test("siguen siendo suyas tras una continuación automática o en una vuelta conjunta", () => {
    const a = pedido("DOS")
    const vacio = pedido("")
    const sigue = nota({ ...vacio, parts: [] }, { compaction_continue: true })
    expect(textos([pedido("CUATRO")], [a, accion(a, "uno"), sigue, accion(sigue, "dos")])).toMatch(
      /bash: uno[^]*bash: dos/,
    )
    // El tercero sigue a la vista: lo que se hizo atendiendo a los dos cuelga de él.
    const b = pedido("TRES")
    const juntos = nota(b, { [PedidosJuntos.MARCA]: [a.info.id, b.info.id] })
    const copia = nota(pedido("TRES"), { lazunox_pedido_original: b.info.id })
    const texto = textos([copia], [a, juntos, accion(juntos, "los-dos")])
    enOrden(texto, ['["DOS"]', "- bash: los-dos"])
  })

  test("las de una copia reenviada son del pedido original", () => {
    const [ajeno, a] = [pedido("AJENO", { provider: "otro" }), pedido("DOS")]
    const copia = nota(pedido("DOS"), { lazunox_pedido_original: a.info.id })
    const ocultos = [ajeno, accion(ajeno, "orden-b"), a, accion(a, "uno"), copia, accion(copia, "dos")]
    const texto = textos([pedido("CUATRO")], ocultos)
    enOrden(texto, ['["DOS"]', "- bash: uno", "- bash: dos", "CUATRO"])
    expect(veces(texto, "- bash:")).toBe(2)
    expect(texto).not.toContain("orden-b")
  })

  const DEJADO = "No lo retomes"

  function recuperar(ocultos: SessionV1.WithParts[], ventana = 4096) {
    const nuevo = pedido("SIGUIENTE")
    if (nuevo.info.role !== "user") throw new Error("falta el pedido")
    const todos = [...ocultos, nuevo]
    const vivos = todos.filter(Continuidad.pedidoReal).map(Continuidad.identidad)
    const avisos: boolean[] = []
    const vista = PedidosJuntos.conTapados([nuevo], todos, vivos, nuevo.info, ventana, (_, falta) => avisos.push(falta))
    const texto = vista.flatMap((m) => m.parts.flatMap((p) => p.type === "text" ? [p.text] : [])).join("\n")
    return { texto, avisos }
  }

  test("una corrección que no cabe impide retomar tanto su recorte como el pedido anterior", () => {
    const correccion = pedido("CONTINÚA" + "x".repeat(1500) + " SOLO CON MI VISTO BUENO " + "y".repeat(1500) + "FIN")
    const r = recuperar([pedido("PUBLICA"), correccion, pedido("OTRO ASUNTO")])
    expect(r.avisos).toEqual([true])
    expect(r.texto).not.toContain("PUBLICA")
    expect(r.texto).not.toContain("CONTINÚA")
    enOrden(r.texto, [DEJADO, '["OTRO ASUNTO"]', "SIGUIENTE"])
    const solo = recuperar([correccion])
    expect(solo.avisos).toEqual([true])
    expect(solo.texto).not.toContain("CONTINÚA")
    expect(solo.texto).not.toContain(CITA)
    enOrden(solo.texto, [DEJADO, "SIGUIENTE"])
  })

  test("las citas completas ocupan su tamaño real y si faltan pedidos se avisa una vez", () => {
    const ms = Array.from({ length: 400 }, (_, i) => pedido("p" + i))
    const todos = recuperar(ms.slice(0, 180))
    expect(todos.avisos).toEqual([false])
    enOrden(todos.texto, ['["p0",', '"p179"]', "SIGUIENTE"])
    const limite = recuperar(ms)
    expect(limite.avisos).toEqual([true])
    expect(limite.texto).not.toContain('"p0"')
    expect(limite.texto).not.toContain(" […] ")
    enOrden(limite.texto, [DEJADO, '"p398","p399"]', "SIGUIENTE"])
  })

  test("una cita de otra sesión no puede recuperarse como pedido propio", () => {
    const ajeno = pedido("AJENO")
    ajeno.info.sessionID = SessionID.descending()
    expect(recuperar([ajeno]).texto).not.toContain("AJENO")
  })

  test("las acciones recuperadas solo corresponden a pedidos que caben completos", () => {
    const a = pedido("x".repeat(5000))
    const b = pedido("B")
    const r = recuperar([a, accion(a, "uno"), b, accion(b, "dos")])
    expect(r.avisos).toEqual([true])
    expect(r.texto).not.toContain("- bash: uno")
    enOrden(r.texto, ['["B"]', "- bash: dos", "SIGUIENTE"])
  })

  test("una corrección con un adjunto ausente tampoco se da por completa", () => {
    const conArchivo = pedido("aplica las restricciones adjuntas")
    conArchivo.parts.push({
      type: "file",
      id: PartID.ascending(),
      sessionID,
      messageID: conArchivo.info.id,
      mime: "text/plain",
      url: "data:text/plain,espera",
    })
    const r = recuperar([pedido("PUBLICA"), conArchivo, pedido("OTRO ASUNTO")])
    expect(r.avisos).toEqual([true])
    expect(r.texto).not.toContain("PUBLICA")
    expect(r.texto).not.toContain("adjuntas")
    enOrden(r.texto, [DEJADO, '["OTRO ASUNTO"]', "SIGUIENTE"])
  })

  test("el tope cuenta el escape JSON y no confunde puntos suspensivos escritos por la persona", () => {
    const exacto = pedido("<".repeat(340) + "abcd")
    expect(recuperar([exacto]).avisos).toEqual([false])
    expect(recuperar([pedido("<".repeat(340) + "abcde")]).avisos).toEqual([true])
    expect(recuperar([pedido("explica […] en el texto")]).avisos).toEqual([false])
  })

  test("una consulta breve conserva su rol sin elevar la respuesta web a mensaje de la persona", () => {
    const [primero, ultimo] = [pedido("BUSCA"), pedido("DESPUÉS")]
    const m = accion(primero, "web")
    const p = m.parts[0]
    if (ultimo.info.role !== "user" || p?.type !== "tool" || p.state.status !== "completed") throw new Error("falta la consulta")
    const actual = ultimo.info
    p.tool = "webfetch"
    p.state.input = { url: "https://example.org/" }
    p.state.output = "Resultado de la consulta"
    const retomar = () => PedidosJuntos.conTapados([ultimo], [primero, m, ultimo], [primero.info.id, ultimo.info.id], actual, 8000)
    const copia = retomar()
    expect(copia.map((x) => x.info.role)).toEqual(["user", "assistant", "user"])
    expect(copia[1]?.parts).toEqual([p])
    expect(JSON.stringify(copia[0])).not.toContain(p.state.output)
    expect(copia.at(-1)).toBe(ultimo)
    p.state.output = "x".repeat(4096)
    expect(retomar()).toHaveLength(2)
    p.state.output = "podado"
    p.state.time.compacted = Date.now()
    expect(retomar()).toHaveLength(2)
  })

  const retomar = (previos: SessionV1.WithParts[], visibles: SessionV1.WithParts[] = [], ventana = 8000) => {
    const sigue = nota({ ...pedido(""), parts: [] }, { compaction_continue: true })
    if (sigue.info.role !== "user") throw new Error("falta el pedido")
    return PedidosJuntos.alRetomar([...visibles, sigue], [...previos, sigue], sigue.info, ventana, 24)
  }

  test("una lectura cubre dos cortes distintos sin cruzar el historial ni depender del orden de los ids", () => {
    const viejo = pedido("PRIMERO")
    const actual = pedido("AHORA")
    const sigue = nota({ ...pedido(""), parts: [] }, { compaction_continue: true })
    const orden = [viejo, accion(viejo, "primera"), actual, accion(actual, "segunda"), sigue, accion(sigue, "después")]
    const lectura = (ids: string[], retoma = true) => {
      const tramos = PedidosJuntos.tramos(ids, retoma ? sigue.info.id : undefined)
      const leidos: SessionV1.WithParts[] = []
      for (const dato of orden.toReversed()) {
        leidos.push(dato)
        if (tramos.basta(dato)) break
      }
      return { cantidad: leidos.length, ...tramos.separar(leidos) }
    }
    const recientes = orden.slice(2)
    expect(lectura([viejo.info.id])).toEqual({ cantidad: 6, guardados: orden, recientes })
    expect(lectura([sigue.info.id])).toEqual({ cantidad: 4, guardados: orden.slice(4), recientes })
    expect(lectura([])).toEqual({ cantidad: 4, guardados: [], recientes })
    expect(lectura(["no_existe"])).toEqual({ cantidad: 6, guardados: orden, recientes })
    expect(lectura([actual.info.id], false)).toEqual({ cantidad: 4, guardados: recientes, recientes: [] })
  })

  test("al retomar, solo se recuperan las acciones ocultas del pedido actual", () => {
    const a = pedido("ANTES")
    const b = pedido("AHORA")
    const visible = accion(b, "a-la-vista")
    const registro = retomar([a, accion(a, "anterior"), b, accion(b, "oculta"), visible], [visible])
    expect(registro.texto).toContain("- bash: oculta")
    expect(registro.texto).not.toContain("a-la-vista")
    expect(registro.texto).not.toContain("anterior →")
    expect(retomar([b, visible], [visible])).toEqual({})
  })

  test("no se retoma con efectos de otra sesión o proveedor ni se envían sus resultados", () => {
    const p = pedido("ACTUAL")
    for (const cambio of [{ sessionID: SessionID.descending() }, { providerID: ProviderV2.ID.make("otro") }]) {
      const otra = accion(p, "privado")
      Object.assign(otra.info, cambio)
      expect(retomar([p, otra])).toEqual({ incompleto: true })
    }
  })

  test("al volver de una subtarea se recuerda el trabajo propio sin copiar el de otro agente", () => {
    const p = pedido("ACTUAL")
    const ajena = accion(p, "privado")
    if (ajena.info.role !== "assistant") throw new Error("falta la respuesta")
    ajena.info.agent = "general"
    const registro = retomar([p, ajena, accion(p, "propio")])
    expect(registro.texto).toContain("Otro agente intervino")
    expect(registro.texto).not.toContain("privado")
    expect(registro.texto).toContain("- bash: propio")
  })

  test("una edición extensa conserva el nombre de cada archivo aunque su ruta tenga un prefijo largo", () => {
    const p = pedido("ACTUAL")
    const directorio = "/proyecto/" + "subdirectorio/".repeat(16)
    const ediciones = Array.from({ length: 48 }, (_, i) => {
      const m = accion(p, "editar")
      const parte = m.parts[0]
      if (parte?.type !== "tool" || parte.state.status !== "completed") throw new Error("falta la edición")
      parte.tool = "edit"
      parte.state.input = { filePath: directorio + `archivo-${i}.ts`, oldString: "a", newString: "b".repeat(600) }
      return m
    })
    const registro = retomar([p, ...ediciones])
    expect(registro.texto).toContain(directorio)
    for (let i = 0; i < ediciones.length; i++) expect(veces(registro.texto!, `archivo-${i}.ts`)).toBe(1)
    expect(registro.texto!.length).toBeLessThan(4000)
  })

  test("si las salidas no caben, se conservan todas las órdenes o se marca la pausa", () => {
    const p = pedido("ACTUAL")
    const lista = Array.from({ length: 30 }, (_, i) => accion(p, `orden-${i} ${"x".repeat(80)}`))
    const corto = retomar([p, ...lista])
    expect(veces(corto.texto!, "- bash: orden-")).toBe(30)
    expect(corto.texto).not.toContain("SALIDA")
    expect(retomar([p, ...lista], [], 4096)).toEqual({ incompleto: true })
    const otro = pedido("NUEVO")
    if (otro.info.role !== "user") throw new Error("falta el pedido")
    const avisos: boolean[] = []
    PedidosJuntos.conTapados([otro], [p, ...lista, otro], [p.info.id, otro.info.id], otro.info, 4096, (_, parcial) => avisos.push(parcial))
    expect(avisos).toEqual([true])
  })

  test("si lo ejecutado no cabe entero, no se retoma: se dice que quedó sin terminar", () => {
    const [antes, p, despues] = [pedido("ANTES"), pedido("DOS"), pedido("TRES")]
    const con = (n: number) =>
      textos(
        [pedido("CUATRO")],
        [
          antes,
          p,
          ...Array.from({ length: n }, (_, i) => accion(p, `paso-${i} ${"x".repeat(100)} ${"salida ".repeat(300)}`)),
          despues,
        ],
        8_000,
      )
    const cabe = con(6)
    expect(veces(cabe, "- bash: paso-")).toBe(6)
    expect(cabe).toContain('["ANTES","DOS","TRES"]')
    expect(cabe).not.toContain(DEJADO)
    const largo = con(30)
    enOrden(largo, [DEJADO, '["TRES"]', "CUATRO"])
    for (const parte of ["ANTES", "DOS", "paso-", CUENTA]) expect(largo).not.toContain(parte)
  })

  test("tampoco si parte del trabajo lo hizo otro proveedor", () => {
    const p = pedido("DOS")
    const relevo = accion(p, "orden-b")
    if (relevo.info.role === "assistant") relevo.info.providerID = ProviderV2.ID.make("respaldo")
    const texto = textos([pedido("CUATRO")], [p, accion(p, "orden-a"), relevo])
    enOrden(texto, [DEJADO, "CUATRO"])
    for (const parte of ["DOS", "orden-"]) expect(texto).not.toContain(parte)
  })

  test("el tope vale para lo que se envía, con etiquetas, comillas y acciones", () => {
    const ventana = 4096
    const tope = ventana / 2
    for (const relleno of [
      "<i></i>".repeat(300),
      "<a>".repeat(5000),
      '"\n\\'.repeat(3000),
      "a".repeat(3000),
      "🙂<".repeat(3000),
    ]) {
      const p = pedido("INICIO" + relleno + "FINAL")
      for (const n of [1, 3]) {
        // Un recorte no equivale a una instrucción. Solo reaparece el pedido completo que viene después.
        const breve = pedido("ab".repeat(1017))
        const citas = Continuidad.citar([...Array(n).fill(p), breve], ventana)
        expect(citas.texto.length).toBeLessThanOrEqual(tope)
        expect(citas.texto.length).toBeGreaterThan(tope * 0.9)
        expect(citas.desde).toBe(n)
        expect(JSON.parse(citas.texto)).toEqual(["ab".repeat(1017)])
      }
      const acciones = Array.from({ length: 40 }, (_, i) => accion(p, `orden-${i} ${relleno}`))
      const texto = textos([pedido("NUEVO")], [p, ...acciones], ventana)
      // Demasiadas acciones para esta ventana: solo el aviso de que no se retoma.
      expect(texto).toContain(DEJADO)
      // Con las que caben: citas, acciones (una cuarta parte de la ventana) y los rótulos fijos.
      const pocas = textos([pedido("NUEVO")], [p, ...acciones.slice(0, 3)], ventana)
      expect(pocas).toContain("- bash: orden-2 ")
      for (const t of [texto, pocas]) expect(t.length).toBeLessThanOrEqual(tope * 1.5 + 1000)
    }
    // Lo que cabe va entero.
    expect(JSON.parse(Continuidad.citar([pedido("<b>corto</b>")], ventana).texto)).toEqual(["<b>corto</b>"])
    expect(Continuidad.citar(Array(900).fill(pedido("<".repeat(50))), ventana).texto.length).toBeLessThanOrEqual(tope)
  })
})

describe("compactar sin avanzar", () => {
  test("se para al repetir igual o tras dos vueltas sin nada nuevo", () => {
    const vueltas = (f: string) => f.split(" ").map((v) => [...v])
    for (const f of ["a a", "x ab ab", "a b a b", "a b c a b", "ab cd ef ac bd", "abcde fghi jklm abcd efgh"])
      expect(Continuidad.estancado(vueltas(f))).toBe(true)
    for (const f of ["a", "a b", "a b a", "a b c a", "p a p", "p a p b p c p", "ab bc cd de", "ab ba"])
      expect(Continuidad.estancado(vueltas(f))).toBe(false)
  })

  it.instance(
    "alternar dos tandas de acciones ya hechas se detiene",
    () =>
      Effect.gen(function* () {
        const { llm, id, pedir } = yield* abrir
        yield* llm.push(
          ...["a", "b", "a", "b", "a", "b"].flatMap((orden) => [
            reply()
              .tool("bash", { ...PASO, command: `echo ${orden}` })
              .usage(lleno),
            reply().text(RESUMEN).stop(),
          ]),
          reply().text("fin").stop(),
        )
        yield* Fiber.join(yield* pedir("PRIMERO"))
        yield* asentar(id)
        expect(yield* llm.calls).toBe(7)
        expect(JSON.stringify(yield* mensajes(id))).toContain("La compactación automática no avanza")
      }),
    { git: true },
    30_000,
  )

  it.instance(
    "un pedido nuevo que pide lo mismo no cuenta como repetición",
    () =>
      Effect.gen(function* () {
        const { llm, id, pedir } = yield* abrir
        const puerta = Promise.withResolvers<void>()
        const vuelta = (orden: string, espera = Promise.resolve()) => [
          reply()
            .tool("bash", { ...PASO, command: `echo ${orden}` })
            .usage(lleno),
          reply().wait(espera).text(RESUMEN).stop(),
        ]
        yield* llm.push(
          ...vuelta("a"),
          ...vuelta("b", puerta.promise),
          ...vuelta("a"),
          ...vuelta("b"),
          reply().text("fin").stop(),
        )
        const primero = yield* pedir("PRIMERO")
        yield* llm.wait(4)
        const otra = yield* enviar(id, "Hazlo otra vez")
        puerta.resolve()
        yield* Effect.forEach([primero, otra], Fiber.join)
        yield* asentar(id)
        expect(yield* llm.calls).toBe(9)
        expect(JSON.stringify(yield* mensajes(id))).not.toContain("no avanza")
      }),
    { git: true },
    30_000,
  )
})

test("el aviso conjunto no se acumula en cinco pasos, tampoco al releerlo", () => {
  const esperan = ["msg_1", "msg_2"]
  const inicial = { info: { id: "msg_2", role: "user" }, parts: [{ type: "text", text: "DOS" }] }
  const cuenta = Array.from({ length: 5 }).reduce<string[]>(
    (guardados) => {
      const ultimo = JSON.parse(guardados.at(-1)!) as SessionV1.WithParts
      const parte = PedidosJuntos.aviso(esperan, ultimo)
      return [...guardados, JSON.stringify({ ...ultimo, parts: [...ultimo.parts, ...(parte ? [parte] : [])] })]
    },
    [JSON.stringify(inicial)],
  )
  expect(new Set(cuenta.slice(1)).size).toBe(1)
  expect(veces(cuenta[1]!, "[Aviso del motor: ")).toBe(1)
})
