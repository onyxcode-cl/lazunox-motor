import { describe, expect, test } from "bun:test"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { CierreTurno } from "@/session/cierre-turno"
import { MARCA_MODO_PLAN } from "@/session/plan-modo"
import { MessageID, PartID, SessionID } from "@/session/schema"

const sessionID = SessionID.make("ses_cierre")
const user: SessionV1.User = {
  role: "user",
  id: MessageID.make("msg_z"),
  sessionID,
  time: { created: 1 },
  agent: "build",
  model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") },
}
const assistant: SessionV1.Assistant = {
  role: "assistant",
  id: MessageID.make("msg_a"),
  sessionID,
  parentID: user.id,
  time: { created: 3 },
  agent: "build",
  mode: "build",
  path: { cwd: "/", root: "/" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  ...user.model,
  finish: "stop",
}
const mensaje = (info: SessionV1.Info, ...parts: SessionV1.Part[]): SessionV1.WithParts => ({ info, parts })
const fallo = (error: string, metadata?: Record<string, unknown>): SessionV1.ToolPart => ({
  id: PartID.make("prt_fallo"),
  messageID: assistant.id,
  sessionID,
  type: "tool",
  tool: "edit",
  callID: "llamada",
  state: { status: "error", input: {}, error, metadata, time: { start: 1, end: 2 } },
})

describe("cierre del paso", () => {
  test("sin petición falla y sin respuesta conserva las tareas que debe atender el bucle", () => {
    expect(() => CierreTurno.antesDelPaso([], false)).toThrow("No user message found in stream")
    const tarea: SessionV1.CompactionPart = {
      type: "compaction",
      id: PartID.make("prt_compactar"),
      messageID: user.id,
      sessionID,
      auto: true,
    }
    const paso = CierreTurno.antesDelPaso([mensaje(user, tarea)], false)
    expect(paso).toMatchObject({ accion: "continuar", user, tasks: [tarea] })
  })

  test("tres respuestas seguidas sin cierre se detienen; una herramienta, un error o un pedido nuevo reinician la cuenta", () => {
    const cortada = mensaje({ ...assistant, finish: "unknown" })
    const accion = (...msgs: SessionV1.WithParts[]) => CierreTurno.antesDelPaso([mensaje(user), ...msgs], false).accion
    expect(accion(cortada, cortada)).toBe("continuar")
    expect(accion(cortada, cortada, cortada)).toBe("error-racha")
    expect(accion(cortada, mensaje({ ...assistant, finish: undefined }), cortada)).toBe("error-racha")

    const ejecutada = mensaje({ ...assistant, finish: "unknown" }, fallo("no existe"))
    const abandonada = mensaje(
      { ...assistant, finish: "unknown" },
      fallo("Tool execution aborted", { interrupted: true }),
    )
    expect(accion(cortada, ejecutada, cortada, cortada)).toBe("continuar")
    expect(accion(cortada, abandonada, cortada)).toBe("error-racha")

    const mostrado = mensaje({
      ...assistant,
      finish: "unknown",
      error: { name: "UnknownError", data: { message: "corte" } },
    })
    expect(accion(cortada, cortada, mostrado, cortada)).toBe("continuar")
    const nuevo = { ...user, id: MessageID.make("msg_zz"), time: { created: 9 } }
    expect(accion(cortada, cortada, cortada, mensaje(nuevo))).toBe("continuar")
  })

  test("solo un final explícito de la petición actual termina el paso normal", () => {
    for (const finish of [undefined, "", "unknown", "tool-calls"]) {
      const msgs = [mensaje(user), mensaje({ ...assistant, finish })]
      expect(CierreTurno.antesDelPaso(msgs, false).accion).toBe("continuar")
    }
    const msgs = [mensaje(user), mensaje(assistant)]
    expect(CierreTurno.antesDelPaso(msgs, false).accion).toBe("cerrar")
    expect(CierreTurno.antesDelPaso(msgs, true).accion).toBe("continuar")
    const nueva = mensaje({ ...user, id: MessageID.make("msg_pedido"), time: { created: 4 } })
    expect(CierreTurno.antesDelPaso([...msgs, nueva], false).accion).toBe("continuar")
    expect(CierreTurno.paraContinuar([...msgs, nueva])).toBeUndefined()
  })

  test("stop con herramienta local continúa, las huérfanas y las del proveedor solo impiden cerrar el plan", () => {
    const local = fallo("Error de ejecución")
    const orphan = fallo("Cancelada", { interrupted: true })
    const remota = { ...local, metadata: { providerExecuted: true } }
    const msgs = [mensaje(user), mensaje(assistant, orphan, remota)]
    expect(CierreTurno.antesDelPaso(msgs, false)).toEqual({ accion: "cerrar", assistant, orphan })
    expect(CierreTurno.paraPlan(msgs, {}, 1)).toBeUndefined()
    expect(CierreTurno.antesDelPaso([mensaje(user), mensaje(assistant, orphan, local)], false).accion).toBe("continuar")
  })

  test("el tercer corte prevalece incluso con herramientas y respeta el interruptor y los errores previos", () => {
    const cortes = [1, 2, 3].map((n) => ({
      ...assistant,
      id: MessageID.make(`msg_corte_${n}`),
      time: { created: n + 1 },
      finish: "length",
    }))
    const msgs = [mensaje(user), mensaje(cortes[0]), mensaje(cortes[1])]
    expect(CierreTurno.paraContinuar(msgs, {})?.cortada).toBe(true)
    expect(CierreTurno.paraContinuar(msgs, { LAZUNOX_SALIDA_CORTADA: "0" })?.cortada).toBe(false)
    const tres = [...msgs, mensaje(cortes[2], fallo("Argumentos incompletos"))]
    expect(CierreTurno.antesDelPaso(tres, true, {}).accion).toBe("error-racha")
    expect(CierreTurno.antesDelPaso(tres, true, { LAZUNOX_SALIDA_CORTADA: "0" }).accion).toBe("continuar")
    expect(CierreTurno.paraContinuar(tres, {})?.cortada).toBe(false)
    const error = new SessionV1.AbortedError({ message: "Cancelado" }).toObject()
    const abortado = [...msgs, mensaje({ ...cortes[2], error })]
    expect(CierreTurno.antesDelPaso(abortado, false, {}).accion).toBe("cerrar")
    expect(CierreTurno.paraContinuar(abortado)).toBeUndefined()
  })

  test("al reordenar el historial, el paso y el plan usan la fecha y la continuación usa el orden del modelo", () => {
    const anterior = { ...assistant, id: MessageID.make("msg_y"), time: { created: 2 }, finish: "tool-calls" }
    const msgs = [mensaje(user), mensaje(assistant), mensaje(anterior)]
    expect(CierreTurno.antesDelPaso(msgs, false).accion).toBe("cerrar")
    expect(CierreTurno.paraPlan(msgs, {}, 1)).toBe(assistant)
    expect(CierreTurno.paraContinuar(msgs)?.assistant).toBe(anterior)
  })
})

describe("cierre del plan", () => {
  test("requiere un paso real, sesión principal fuera del modo plan, salida de texto y todowrite disponible", () => {
    const msgs = [mensaje(user), mensaje(assistant)]
    expect(CierreTurno.paraPlan(msgs, {}, 1)).toBe(assistant)
    expect(CierreTurno.paraPlan(msgs, {}, 0)).toBeUndefined()
    expect(CierreTurno.paraPlan(msgs, { parentID: SessionID.make("ses_padre") }, 1)).toBeUndefined()
    const permission = [{ permission: MARCA_MODO_PLAN, pattern: "*", action: "allow" as const }]
    expect(CierreTurno.paraPlan(msgs, { permission }, 1)).toBeUndefined()
    for (const cambio of [{ agent: "plan" }, { tools: { todowrite: false } }]) {
      expect(CierreTurno.paraPlan([mensaje({ ...user, ...cambio }), mensaje(assistant)], {}, 1)).toBeUndefined()
    }
    const format = new SessionV1.OutputFormatJsonSchema({ type: "json_schema", schema: {}, retryCount: 2 })
    const estructurado = [mensaje({ ...user, format }), mensaje(assistant)]
    expect(CierreTurno.paraPlan(estructurado, {}, 1)).toBeUndefined()
    expect(CierreTurno.paraContinuar(estructurado)).toBeUndefined()
  })

  test("solo cuentan rechazos del mismo turno, incluso si hay una respuesta limpia posterior", () => {
    const paso = { ...assistant, id: MessageID.make("msg_paso"), time: { created: 2 } }
    for (const parte of [
      fallo("Se rechazó la edición", { lazunoxPermisoRechazado: true }),
      fallo("The user rejected permission to use this specific tool call. More details"),
      fallo("The user dismissed this question."),
    ]) {
      const msgs = [mensaje(user), mensaje(paso, parte), mensaje(assistant)]
      expect(CierreTurno.huboRechazo(msgs, user.id)).toBe(true)
      expect(CierreTurno.paraPlan(msgs, {}, 1)).toBeUndefined()
      const anterior = mensaje({ ...paso, parentID: MessageID.make("msg_anterior") }, parte)
      expect(CierreTurno.paraPlan([anterior, mensaje(user), mensaje(assistant)], {}, 1)).toBe(assistant)
    }
  })
})
