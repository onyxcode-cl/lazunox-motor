import { describe, expect, test } from "bun:test"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { identificador, seguimiento } from "@/session/comando-verificacion"
import { EvidenciaTurno } from "@/session/evidencia-turno"
import { SessionReminders } from "@/session/reminders"
import { Objetivo } from "@/session/objetivo"
import { SessionProgreso } from "@/session/progreso"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { SessionTurnos } from "@/session/turnos"

const sessionID = SessionID.make("ses_progreso")
const model = { providerID: ProviderV2.ID.make("local"), modelID: ModelV2.ID.make("prueba") }

function comando(exit: unknown, command = "bun test", workdir?: string) {
  const id = PartID.ascending()
  return {
    id,
    sessionID,
    type: "tool",
    tool: "bash",
    messageID: MessageID.ascending(),
    callID: id,
    state: {
      status: "completed",
      input: { command, workdir },
      metadata: { exit },
      title: command,
      output: "Todas las pruebas pasaron",
      time: { start: 1, end: 2 },
    },
  } satisfies SessionV1.ToolPart
}

function turno(pasos: SessionV1.ToolPart[][], synthetic = true) {
  const id = MessageID.ascending()
  const mensajes: SessionV1.WithParts[] = [
    {
      info: { role: "user", sessionID, id, model, agent: "build", time: { created: 0 } },
      parts: [{ type: "text", id: PartID.ascending(), sessionID, messageID: id, text: "Sigue", synthetic }],
    },
  ]
  for (const parts of pasos) {
    const messageID = MessageID.ascending()
    mensajes.push({
      info: {
        role: "assistant",
        sessionID,
        id: messageID,
        parentID: id,
        ...model,
        mode: "build",
        agent: "build",
        path: { cwd: "/", root: "/" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 1 },
      },
      parts: parts.map((p) => ({ ...p, messageID })),
    })
  }
  return SessionTurnos.agrupar(mensajes)[0]
}

const serie = (...partes: SessionV1.ToolPart[]) => SessionProgreso.progresoPorTurno(partes.map((p) => turno([[p]])))

function iniciar(shellId = "sh_1", workdir?: string) {
  const parte = comando(null, "bun test", workdir)
  return {
    ...parte,
    state: {
      ...parte.state,
      input: { ...parte.state.input, background: true },
      metadata: { exit: null, running: true, shellId },
    },
  }
}

function esperar(exit: number | null, shellId = "sh_1") {
  const parte = comando(exit, "sin comando")
  return {
    ...parte,
    tool: "shell_wait",
    state: {
      ...parte.state,
      input: { shell_id: shellId },
      metadata: { exit, running: exit === null, shellId },
      time: { start: 7, end: 8 },
    },
  }
}

describe("pruebas exigidas por el objetivo", () => {
  const objetivo = "El cambio funciona y `npm test` pasa después de editar."
  test("una afirmación, otro comando o una ejecución parcial no prueban la condición", () => {
    for (const pasos of [
      [],
      [comando(0, "npm run lint")],
      [comando(0, "npm test -- unit")],
      [comando(null, "npm test")],
    ]) {
      const resumen = EvidenciaTurno.resumir(turno([pasos], false).mensajes, objetivo)
      expect(EvidenciaTurno.pendientes(resumen)).toContain("Falta acreditar")
    }
  })
  test("vincula cada orden exacta y comunica la recuperación sin revelar argumentos", () => {
    const pasos = [[comando(1)], [comando(0)], [comando(0, "npm  test")]]
    const resumen = EvidenciaTurno.resumir(turno(pasos, false).mensajes, "bun test debe pasar y npm test pasa")
    expect(EvidenciaTurno.pendientes(resumen)).toBeUndefined()
    expect(Objetivo.promptJuez(resumen)).toContain("recuperadas tras un fallo 1")
    expect(JSON.stringify(resumen)).not.toContain("bun test")
    expect(
      EvidenciaTurno.pendientes(
        EvidenciaTurno.resumir(turno([[iniciar()], [esperar(0)]], false).mensajes, "bun test passes"),
      ),
    ).toBeUndefined()
  })
  test("no exige comandos en preguntas, ejemplos, alternativas ni negaciones", () => {
    const msgs = turno([], false).mensajes
    for (const texto of [
      "Explica si npm test pasa",
      "npm test pasa?",
      "npm test pasa o bun test pasa",
      "No ejecutes npm test",
      "npm test no pasa",
      "npm test pasa si se cambia el entorno",
      "Explica `npm test`",
    ]) {
      expect(EvidenciaTurno.pendientes(EvidenciaTurno.resumir(msgs, texto))).toBeUndefined()
    }
  })
  test("reconoce la condición afirmativa sin errores y comprueba la carpeta del lanzamiento", () => {
    const condicion = "bun test debe pasar sin errores"
    const falta = (...pasos: SessionV1.ToolPart[]) =>
      EvidenciaTurno.resumir(
        turno(
          pasos.map((p) => [p]),
          false,
        ).mensajes,
        condicion,
      ).exigidas?.faltan
    const edit = { ...comando(0), tool: "write" }
    const cambio = {
      ...edit,
      state: { ...edit.state, input: { filePath: "app/src/a.ts" }, time: { start: 0, end: 1 } },
    }
    expect(falta()).toBe(1)
    expect(falta(comando(0, "bun test", "."))).toBe(0)
    expect(falta(cambio, comando(0, "bun test", "app"))).toBe(0)
    expect(falta(cambio, comando(0, "bun test", "app2"))).toBe(1)
    expect(falta(cambio, iniciar("sh_a", "otra"), esperar(0, "sh_a"))).toBe(1)
    expect(falta(cambio, iniciar("sh_b", "app"), esperar(0, "sh_b"))).toBe(0)
    const parche = {
      ...edit,
      tool: "apply_patch",
      state: { ...edit.state, metadata: { files: [{ filePath: "app/a.ts" }] }, time: { start: 0, end: 1 } },
    }
    expect(falta(parche, comando(0, "bun test", "app"))).toBe(0)
  })
})

describe("comprobaciones en segundo plano", () => {
  test("shell_wait con duda de guion no acredita un cero ni oculta un fallo", () => {
    for (const origen of ["lanzamiento", "espera"]) {
      for (const exit of [0, 7]) {
        const registro = seguimiento()
        const inicio = iniciar()
        const fin = esperar(exit)
        Object.assign((origen === "lanzamiento" ? inicio : fin).state.metadata, { guionSinConfirmar: "distinto" })
        expect(registro.resultado(inicio, sessionID)).toBeUndefined()
        expect(registro.resultado(fin, sessionID)?.resultado).toBe(exit === 0 ? undefined : "fallida")
        expect(registro.resultado(esperar(0), sessionID)).toBeUndefined()
        registro.resultado(iniciar("sh_otro"), sessionID)
        expect(registro.resultado(esperar(0, "sh_otro"), sessionID)?.resultado).toBe("correcta")
      }
    }
  })

  test("el guion en segundo plano que termina al lanzamiento solo acredita ceros sin duda", () => {
    for (const exit of [0, 7]) {
      const inicio = iniciar()
      Object.assign(inicio.state.metadata, { exit, running: false, guionSinConfirmar: "vacio" })
      expect(seguimiento().resultado(inicio, sessionID)?.resultado).toBe(exit === 0 ? undefined : "fallida")
    }
  })

  test("el resultado final cuenta en su turno y permite corregir un fallo sin repetir la ejecución", () => {
    const fallo = turno([[iniciar("sh_a")], [esperar(1, "sh_a")]], false)
    const nuevo = turno([[iniciar()], [esperar(null)]])
    const fin = turno([[esperar(0)]])
    const anteriores = [...fallo.mensajes, ...nuevo.mensajes]
    expect(EvidenciaTurno.resumir(anteriores)).toMatchObject({ correctas: 0, fallidas: 1 })
    expect(EvidenciaTurno.resumir([...anteriores, ...fin.mensajes])).toMatchObject({ correctas: 1, fallidas: 0 })
    expect(SessionProgreso.progresoPorTurno([fallo, nuevo, fin]).map((p) => p.huboProgreso)).toEqual([
      false,
      false,
      true,
    ])
    expect(serie(comando(1), iniciar(), esperar(0)).at(-1)?.motivos).toEqual(["verificacion"])
    expect(serie(comando(1), iniciar("sh_1", "otro"), esperar(0)).at(-1)?.motivos).toEqual([])
  })

  test("usa el momento del lanzamiento, no el de la espera, para invalidar comprobaciones", () => {
    const edicion = { ...comando(0), tool: "edit" }
    const t = turno([[iniciar()], [edicion], [esperar(0)]], false)
    expect(EvidenciaTurno.resumir(t.mensajes)).toEqual({ ediciones: 1, correctas: 0, fallidas: 0, anteriores: 1 })
  })

  test("sin lanzamiento único de la misma petición y sesión no hay resultado", () => {
    const fin = esperar(0)
    const cancelada = { ...fin, state: { ...fin.state, input: { ...fin.state.input, terminate: true } } }
    for (const pasos of [
      [fin],
      [iniciar(), esperar(0, "sh_2")],
      [iniciar(), { ...fin, state: { ...fin.state, input: { shell_id: "sh_2" } } }],
      [iniciar(), { ...fin, sessionID: SessionID.make("ses_otra") }],
      [iniciar(), { ...fin, metadata: { providerExecuted: true } }],
      [iniciar(), { ...fin, state: { ...fin.state, metadata: { ...fin.state.metadata, interrupted: true } } }],
      [iniciar(), cancelada, fin],
      [iniciar(), iniciar(), fin],
    ]) {
      expect(
        EvidenciaTurno.resumir(
          turno(
            pasos.map((p) => [p]),
            false,
          ).mensajes,
        ).correctas,
      ).toBe(0)
      expect(serie(comando(1), ...pasos).some((p) => p.huboProgreso)).toBe(false)
    }
    const anterior = turno([[comando(1)], [iniciar()]], false)
    const nueva = turno([[fin]], false)
    expect(EvidenciaTurno.resumir([...anterior.mensajes, ...nueva.mensajes]).correctas).toBe(0)
    expect(SessionProgreso.progresoPorTurno([anterior, nueva])[1]?.huboProgreso).toBe(false)
  })

  test("una espera vieja o repetida no borra el fallo más reciente", () => {
    for (const pasos of [
      [iniciar(), comando(1), esperar(0)],
      [iniciar(), esperar(1), esperar(0)],
      [iniciar(), iniciar("sh_2"), esperar(1, "sh_2"), esperar(0)],
    ]) {
      const t = turno(
        pasos.map((p) => [p]),
        false,
      )
      expect(EvidenciaTurno.resumir(t.mensajes)).toMatchObject({ correctas: 0, fallidas: 1 })
      expect(serie(...pasos).some((p) => p.huboProgreso)).toBe(false)
    }
  })

  test("un éxito paralelo no corrige el fallo aunque se recoja después con shell_wait", () => {
    for (const pasos of [
      [[comando(1), iniciar()], [esperar(0)]],
      [[iniciar(), comando(0)], [esperar(1)]],
      [[iniciar(), iniciar("sh_2")], [esperar(1)], [esperar(0, "sh_2")]],
    ]) {
      const t = turno(pasos, false)
      expect(EvidenciaTurno.resumir(t.mensajes)).toMatchObject({ correctas: 0, fallidas: 1 })
      expect(SessionProgreso.progresoPorTurno([t])[0]?.huboProgreso).toBe(false)
    }
  })
})

describe("pruebas observadas en el turno", () => {
  test("no confunde comprobaciones paralelas ni atribuye las de otra petición", () => {
    const anterior = turno([[comando(1), comando(0)]], false)
    const nueva = turno([[comando(0, "npm test")]], false)
    expect(EvidenciaTurno.resumir(anterior.mensajes)).toMatchObject({ correctas: 0, fallidas: 1 })
    expect(EvidenciaTurno.resumir([...anterior.mensajes, ...nueva.mensajes])).toMatchObject({
      correctas: 1,
      fallidas: 0,
    })
  })

  test("una prueba iniciada durante una escritura no valida el resultado", () => {
    const edicion = { ...comando(0), tool: "edit" }
    const t = turno([[edicion, comando(0)]], false)
    expect(EvidenciaTurno.resumir(t.mensajes)).toEqual({ ediciones: 1, correctas: 0, fallidas: 0, anteriores: 1 })
  })

  test("informa del código real en el siguiente paso sin alterar el historial ni reaccionar al texto de salida", () => {
    const t = turno([[comando(1)]], false)
    const modelo = SessionReminders.recordarComprobacion(t.mensajes, t.user.id)
    expect(JSON.stringify(modelo)).toContain("terminó con código 1")
    expect(JSON.stringify(modelo)).toContain("los mismos casos y resultados esperados")
    expect(JSON.stringify(modelo)).toContain("justifica el cambio con el requisito")
    expect(JSON.stringify(t.mensajes)).not.toContain("terminó con código 1")
    for (const p of [
      comando(0),
      comando(null),
      comando(1, "ls"),
      { ...comando(1), metadata: { providerExecuted: true } },
    ]) {
      const u = turno([[p]], false)
      expect(SessionReminders.recordarComprobacion(u.mensajes, u.user.id)).toBe(u.mensajes)
    }
  })

  test("aviso de lote: solo una repetición posterior de la misma comprobación resuelve el fallo", () => {
    const fallo = comando(7, "npm test", "web")
    const repetir = (command = "npm run test", workdir = "web", start = 3) => {
      const parte = comando(0, command, workdir)
      return { ...parte, state: { ...parte.state, time: { start, end: 5 } } }
    }
    const exito = repetir()
    const t = turno([[fallo, exito, comando(0, "echo listo")]], false)
    expect(SessionReminders.recordarComprobacion(t.mensajes, t.user.id)).toBe(t.mensajes)
    for (const otra of [
      repetir("npm test -- unit"),
      repetir("npm test", "api"),
      repetir("npm test", "web", 1),
      { ...exito, metadata: { providerExecuted: true } },
      { ...exito, state: { ...exito.state, metadata: { exit: 0, interrupted: true } } },
      { ...exito, state: { ...exito.state, metadata: { exit: 0, running: true } } },
    ]) {
      const u = turno([[fallo, otra]], false)
      const modelo = SessionReminders.recordarComprobacion(u.mensajes, u.user.id)
      expect(JSON.stringify(modelo)).toContain("terminó con código 7")
      expect(modelo.at(-1)!.parts[1]).toBe(u.mensajes.at(-1)!.parts[1])
      expect(JSON.stringify(u.mensajes)).not.toContain("terminó con código")
    }
  })

  test("aviso de lote: avisa una sola vez del último fallo pendiente y no insiste en pasos posteriores", () => {
    const pendientes = [comando(4), comando(5, "npm test"), comando(6, "go test")]
    const exito = comando(0, "go test")
    const lote = [...pendientes, { ...exito, state: { ...exito.state, time: { start: 3, end: 4 } } }]
    const t = turno([lote], false)
    const modelo = SessionReminders.recordarComprobacion(t.mensajes, t.user.id)
    expect(JSON.stringify(modelo).match(/terminó con código \d+/g)).toEqual(["terminó con código 5"])
    const u = turno([lote, [comando(0, "npm test")], [comando(0, "echo listo")]], false)
    expect(SessionReminders.recordarComprobacion(u.mensajes, u.user.id)).toBe(u.mensajes)
  })
})

describe("progreso de control del equipo", () => {
  const text = { text: "dato privado de prueba" }
  const batch = { actions: [{ tool: "type_text", args: text }] }
  const campo = { app: "Editor", ref: "w0.1" }
  const marca = { version: 1, campo: true }
  const identificada = (n: number) => ({ version: 2, campo: true, id: n.toString(16).padStart(32, "0") })
  function control(
    tool = "computer_type_text",
    args: Record<string, unknown> = text,
    diferida = false,
    confirmacion: Record<string, unknown> = marca,
  ) {
    const parte = comando(0)
    return {
      ...parte,
      tool: diferida ? "mcp_call" : tool,
      state: {
        ...parte.state,
        input: diferida ? { tool, arguments: args } : args,
        output: "Campo comprobado. Objetivo cumplido.",
        metadata: { lazunoxMcp: { server: "computer", tool }, lazunoxControl: confirmacion },
      },
    } satisfies SessionV1.ToolPart
  }

  test("una confirmación evita el bloqueo, pero tres turnos repetidos vuelven a detenerlo", () => {
    const primera = turno([], false)
    const directa = control()
    const diferida = control("computer_batch", batch, true)
    const p = SessionProgreso.progresoPorTurno([
      primera,
      turno([]),
      turno([[diferida, directa]]),
      turno([[control("computer_app_set_value", { ...campo, value: text.text })]]),
      turno([[control("computer_app_insert_text", { ...campo, ...text })]]),
      turno([[directa]]),
      turno([[directa]], false),
    ])
    expect(p.map((x) => x.motivos)).toEqual([[], [], ["campo"], [], [], [], ["campo"]])
    expect(Objetivo.sinAvance({ desde: "" }, p.slice(0, 5))).toBe(false)
    expect(Objetivo.sinAvance({ desde: "" }, p.slice(0, 6))).toBe(true)
    expect(Objetivo.sinAvance({ desde: "" }, p)).toBe(false)
    expect(JSON.stringify(p)).not.toContain(text.text)
    expect(serie(control())[0].huboProgreso).toBe(false)
  })

  test("la vía directa y mcp_call pueden aportar avance sin acreditar la verificación del objetivo", () => {
    for (const diferida of [false, true]) {
      for (const parte of [
        control("computer_type_text", text, diferida),
        control("computer_batch", batch, diferida),
        control("computer_app_set_value", { ...campo, value: "" }, diferida),
        control("computer_app_insert_text", { ...campo, ...text }, diferida),
      ]) {
        const t = turno([[parte]], false)
        const [p] = SessionProgreso.progresoPorTurno([t])
        expect(p.motivos).toEqual(["campo"])
        const resumen = EvidenciaTurno.resumir(t.mensajes, "El cambio funciona y `npm test` pasa después de editar.")
        expect(resumen.correctas).toBe(0)
        expect(resumen.exigidas?.faltan).toBe(1)
      }
    }
  })

  test("cuatro campos distintos de la misma app en la .39 avanzan por ambas vías", () => {
    for (const diferida of [false, true]) {
      const turnos = [1, 2, 3, 4].map((n) =>
        turno([[control("computer_app_set_value", { ...campo, ref: `w0.${n}`, value: text.text }, diferida)]], n !== 1),
      )
      const p = SessionProgreso.progresoPorTurno(turnos)
      expect(p.map((x) => x.motivos)).toEqual([["campo"], ["campo"], ["campo"], ["campo"]])
      expect(SessionProgreso.estaBloqueado(p)).toBe(false)
    }
  })

  test("una ref de la .39 no se renueva por cambiar app, ventana, formato ni por exceder cuatro pistas", () => {
    const escribir = (app: string, ref: string) => control("computer_app_set_value", { app, ref, value: text.text })
    const p = SessionProgreso.progresoPorTurno([
      turno([[escribir(campo.app, campo.ref)]], false),
      turno([[escribir("Otra app", "w0.2")]]),
      turno([[escribir(campo.app, "w1.2")]]),
      turno([[escribir("  EDITOR  ", "w0.01"), escribir(campo.app, "w0.1\n")]]),
      turno([[escribir(campo.app, "w0.2"), escribir(campo.app, "w0.3"), escribir(campo.app, "w0.4")]]),
      turno([[escribir(campo.app, "w0.5")]]),
    ])
    expect(p.map((x) => x.huboProgreso)).toEqual([true, false, false, false, true, false])
    expect(SessionProgreso.estaBloqueado(p.slice(0, 4))).toBe(true)
  })

  test("cada identificador verificado cuenta una vez incluso si cambia la ref o se alternan acciones", () => {
    const escribir = (id: number, ref: string) =>
      control("computer_app_set_value", { ...campo, ref, value: text.text }, false, identificada(id))
    const escribirDiferida = (id: number) => control("computer_batch", batch, true, identificada(id))
    const p = SessionProgreso.progresoPorTurno([
      turno([[escribir(1, campo.ref)]], false),
      turno([[escribirDiferida(2)]]),
      turno([[escribir(3, "w0.2")]]),
      turno([[escribirDiferida(4), escribir(5, "w0.3")]]),
      turno([[escribir(2, "w0.10"), escribir(5, "w1.9")]]),
      turno([[escribirDiferida(3), escribir(4, "w2.1")]]),
      turno([[control("computer_app_state", { app: campo.app }, true, identificada(6))]]),
      turno([[escribirDiferida(4)]], false),
    ])
    expect(p.map((x) => x.huboProgreso)).toEqual([true, true, true, true, false, false, false, true])
    expect(Objetivo.sinAvance({ desde: "" }, p.slice(0, 6))).toBe(false)
    expect(Objetivo.sinAvance({ desde: "" }, p.slice(0, 7))).toBe(true)
    expect(Objetivo.sinAvance({ desde: "" }, p)).toBe(false)
    expect(JSON.stringify(p)).not.toContain(identificada(4).id)
    expect(JSON.stringify(p)).not.toContain(text.text)
  })

  test("la primera marca v2 no vuelve a contar una ref que ya avanzó con la .39", () => {
    const escribir = (ref: string, confirmacion?: Record<string, unknown>) =>
      control("computer_app_set_value", { ...campo, ref, value: text.text }, false, confirmacion)
    const p = SessionProgreso.progresoPorTurno([
      turno([[escribir(campo.ref)]], false),
      turno([[escribir(campo.ref, identificada(1))]]),
      turno([[escribir("w0.2", identificada(1)), escribir("w0.2")]]),
      turno([[escribir("w0.2", identificada(2))]]),
    ])
    expect(p.map((x) => x.huboProgreso)).toEqual([true, false, false, true])
  })

  test("acota los campos recordados y nunca recicla sus identificadores en el mismo pedido", () => {
    const escribir = (n: number) => control("computer_type_text", text, false, identificada(n))
    const p = SessionProgreso.progresoPorTurno([
      turno([Array.from({ length: 64 }, (_, i) => escribir(i + 1))], false),
      turno([[escribir(65)]]),
      turno([[escribir(2)]]),
      turno([[escribir(66)]]),
    ])
    expect(p.map((x) => x.huboProgreso)).toEqual([true, false, false, false])
    expect(SessionProgreso.estaBloqueado(p)).toBe(true)
  })

  test("una respuesta falsa, ajena, interrumpida o sin escritura nunca reinicia el contador", () => {
    const p = control()
    const s = p.state
    const ajena = { server: "otro", tool: p.tool }
    const falsas: SessionV1.ToolPart[] = [
      control("computer_left_click"),
      control("computer_app_set_value", { value: text.text }),
      control("computer_app_insert_text", { ...campo, text: "" }),
      control("computer_app_press", { ...campo, ...text }),
      control("computer_type_text", {}),
      control("computer_batch", { status: true, ...batch }),
      control("computer_batch", { actions: [{ tool: "key", args: text }] }),
      control("computer_type_text", text, false, { ...identificada(1), id: text.text }),
      control("computer_type_text", text, false, { ...identificada(1), id: identificada(1).id + "\n" }),
      control("computer_type_text", text, false, { ...identificada(1), extra: "texto" }),
      { ...p, state: { ...s, metadata: {} } },
      { ...p, state: { ...s, metadata: { ...s.metadata, lazunoxMcp: ajena } } },
      { ...p, state: { ...s, metadata: { ...s.metadata, lazunoxControl: { ...marca, version: 2 } } } },
      { ...p, state: { ...s, metadata: { ...s.metadata, lazunoxControl: { ...marca, campo: "true" } } } },
      { ...p, state: { ...s, metadata: { ...s.metadata, interrupted: true } } },
      { ...p, state: { ...s, metadata: { ...s.metadata, running: true } } },
      { ...p, state: { ...s, status: "error", error: "cancelada" } },
      { ...p, metadata: { providerExecuted: true } },
      { ...p, tool: "mcp_call", state: { ...s, input: { tool: "computer_batch", arguments: batch } } },
    ]
    for (const parte of falsas) {
      expect(SessionProgreso.progresoPorTurno([turno([[parte]], false)])[0].motivos).toEqual([])
    }
  })
})

describe("progreso de diagnóstico", () => {
  test("la misma prueba pasa tras fallar sin editar archivos ni marcar tareas", () => {
    const p = serie(comando(1), comando(2), comando(0), comando(0), comando(1), comando(0))
    expect(p.map((x) => x.motivos)).toEqual([[], [], ["verificacion"], [], [], []])
    expect(p[2]).toMatchObject({ archivos: 0, nuevasCompletadas: 0, huboProgreso: true })
    expect(Objetivo.sinAvance({ desde: "" }, p.slice(0, 5))).toBe(false)
    expect(Objetivo.sinAvance({ desde: "" }, p)).toBe(true)
  })

  test("repetir fallos o éxitos iniciales no evita el bloqueo", () => {
    for (const exit of [0, 1]) {
      expect(SessionProgreso.estaBloqueado(serie(comando(exit), comando(exit), comando(exit)))).toBe(true)
    }
  })

  test("compara los argumentos y la carpeta, ignora diferencias de espaciado y conserva órdenes independientes", () => {
    const p = serie(
      comando(1, "bun test a.ts", "app"),
      comando(0, "bun test b.ts", "app"),
      comando(0, "bun test a.ts", "motor"),
      comando(1, "go test ./otro"),
      comando(0, "  bun   test a.ts ", "app"),
      comando(0, "go test ./otro"),
    )
    expect(p.map((x) => x.huboProgreso)).toEqual([false, false, false, false, true, true])
  })

  test("una petición real descarta los fallos anteriores y permite detectar una nueva recuperación", () => {
    const p = SessionProgreso.progresoPorTurno([
      turno([[comando(1)]], false),
      turno([[comando(0)]], false),
      turno([[comando(1)], [comando(0)]]),
      turno([[comando(1)], [comando(0)]], false),
    ])
    expect(p.map((x) => x.huboProgreso)).toEqual([false, false, true, true])
  })

  test("los resultados simultáneos contradictorios o un fallo al final del turno no cuentan", () => {
    const p = SessionProgreso.progresoPorTurno([
      turno([[comando(1), comando(0)]]),
      turno([[comando(0)], [comando(1)]]),
      turno([[comando(0)]]),
    ])
    expect(p.map((x) => x.huboProgreso)).toEqual([false, false, true])
  })
})

describe("identificación de comprobaciones locales", () => {
  test("reconoce órdenes directas con un código de salida válido", () => {
    for (const orden of [
      "npm test",
      "pnpm run typecheck",
      "bun run lint",
      "yarn build",
      "python3 -m pytest -q",
      "go test ./...",
      "cargo test",
      "node --test",
      "npx vitest run",
    ]) {
      const id = identificador(comando(1, orden))
      expect(id).toBeDefined()
      expect(identificador({ ...comando(0, orden), tool: "shell" })).toBe(id)
    }
  })

  test("ignora lecturas, cadenas, sustituciones, nombres parecidos y argumentos excesivos", () => {
    for (const orden of [
      "ls",
      "cat test.ts",
      "echo npm test",
      "npm testing",
      "npm test --help",
      "pytest --collect-only",
      "vitest --version",
      "test -f marca.txt",
      "test -d dist",
      "test -f a -o -d b",
      "bun test || true",
      "bun test | head",
      "bun test; echo ok",
      "bun test\ntrue",
      "bun test $(echo a)",
      "bun test " + "a".repeat(1024),
    ]) {
      expect(identificador(comando(0, orden))).toBeUndefined()
    }
  })

  test("ni el texto ni los estados incompletos, externos o inválidos acreditan una prueba", () => {
    for (const exit of [null, undefined, "0", "1", NaN, -1, 0.5, Infinity, false]) {
      expect(identificador(comando(exit))).toBeUndefined()
    }
    const parte = comando(0)
    expect(identificador(comando(0, "npm test", "a".repeat(4097)))).toBeUndefined()
    expect(identificador({ ...parte, state: { ...parte.state, input: { command: 123 } } })).toBeUndefined()
    expect(identificador({ ...parte, tool: "read" })).toBeUndefined()
    expect(identificador({ ...parte, metadata: { providerExecuted: true } })).toBeUndefined()
    expect(identificador({ ...parte, state: { ...parte.state, status: "error", error: "falló" } })).toBeUndefined()
    for (const metadata of [
      { exit: 0, running: true },
      { exit: 0, interrupted: true },
    ]) {
      expect(identificador({ ...parte, state: { ...parte.state, metadata } })).toBeUndefined()
    }
  })
})

describe("precisión al editar", () => {
  function edicion(texto: string, archivo = "src/convert.ts") {
    const p = comando(0)
    return {
      ...p,
      tool: "edit",
      state: { ...p.state, input: { filePath: archivo }, metadata: { diff: "+  " + texto }, output: "Listo" },
    } satisfies SessionV1.ToolPart
  }
  const cambio = "return Math.floor(a * (1 - b / 100))"
  function comprobar(parts: SessionV1.ToolPart[]) {
    const t = turno([parts], false)
    const anterior = JSON.stringify(t.mensajes)
    const copia = SessionReminders.recordarComprobacion(t.mensajes, t.user.id)
    expect(JSON.stringify(t.mensajes)).toBe(anterior)
    if (copia === t.mensajes) return ""
    return JSON.stringify(copia.at(-1)?.parts)
  }

  test("señala un ejemplo reproducible sin guardar mensajes ni ejecutar la expresión", () => {
    expect(comprobar([edicion(cambio)])).toContain("Precisión")
    expect(comprobar([edicion("return Math.ceil(t * 0.07)")])).toContain("Precisión")
    expect(comprobar([edicion("const n = Math.trunc(x / 100 * 100);")])).toContain("Precisión")
    expect(comprobar([edicion("return Math.round(1.005 * 100)")])).toContain("Precisión")
  })

  test("no advierte en cambios seguros, archivos de texto, datos externos o sintaxis no admitida", () => {
    for (const texto of [
      "return Math.floor(a * (100 - b) / 100)",
      "return Math.ceil(t / 25)",
      "return Math.floor(fn(1.005) * 100)",
      "// " + cambio,
      "return Math.floor(x.y * 0.29)",
      "return Math.floor(a * (b - c / 100))",
      "return Math.round(1.005 * 100) + 1",
      "return Math.trunc(1 / 0)",
      "return Math.round(" + "(".repeat(30000),
    ])
      expect(comprobar([edicion(texto)])).toBe("")
    const p = edicion(cambio)
    expect(comprobar([edicion(cambio, "demo.md")])).toBe("")
    expect(comprobar([edicion(cambio), edicion("return Math.floor(a * (100 - b) / 100)")])).toBe("")
    expect(comprobar([edicion("return Math.floor(1234567890 - 0.00000001)")])).toBe("")
    const entrada = {
      ...p,
      tool: "write",
      state: { ...p.state, input: { filePath: "ejemplo.ts", content: "/*\n" + cambio + "\n*/" } },
    }
    expect(comprobar([entrada])).toBe("")
    expect(
      comprobar([
        {
          ...p,
          tool: "apply_patch",
          state: { ...p.state, metadata: { files: [{ filePath: "fuente.js", patch: "+" + cambio }] } },
        },
      ]),
    ).toContain("Precisión")
    expect(comprobar([{ ...p, metadata: { providerExecuted: true } }])).toBe("")
    expect(comprobar([{ ...p, state: { ...p.state, metadata: { diff: "-" + cambio } } }])).toBe("")
  })

  test("una sola nota por lote, la prueba fallida conserva prioridad", () => {
    expect(comprobar([edicion(cambio), edicion(cambio)]).split("Precisión")).toHaveLength(2)
    expect(comprobar([edicion(cambio), comando(1)])).not.toContain("Precisión")
  })
})
