import { describe, expect, test } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { createXai } from "@ai-sdk/xai"
import { APICallError, generateText } from "ai"
import { Effect } from "effect"
import { Truncate } from "../../src/tool/truncate"
import { MessageV2 } from "../../src/session/message-v2"
import { Detenido } from "../../src/session/detenido"
import { preview } from "../../src/tool/shell"
import { ProviderTransform } from "@/provider/transform"
import type { Provider } from "@/provider/provider"

import { SessionID, MessageID, PartID } from "../../src/session/schema"
import { Question } from "../../src/question"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"

const sessionID = SessionID.make("session")
const providerID = ProviderV2.ID.make("test")
const model: Provider.Model = {
  id: ModelV2.ID.make("test-model"),
  providerID,
  api: {
    id: "test-model",
    url: "https://example.com",
    npm: "@ai-sdk/openai",
  },
  name: "Test Model",
  capabilities: {
    temperature: true,
    reasoning: false,
    attachment: false,
    toolcall: true,
    input: {
      text: true,
      audio: false,
      image: false,
      video: false,
      pdf: false,
    },
    output: {
      text: true,
      audio: false,
      image: false,
      video: false,
      pdf: false,
    },
    interleaved: false,
  },
  cost: {
    input: 0,
    output: 0,
    cache: {
      read: 0,
      write: 0,
    },
  },
  limit: {
    context: 0,
    input: 0,
    output: 0,
  },
  status: "active",
  options: {},
  headers: {},
  release_date: "2026-01-01",
}

function userInfo(id: string): SessionV1.User {
  return {
    id,
    sessionID,
    role: "user",
    time: { created: 0 },
    agent: "user",
    model: { providerID, modelID: ModelV2.ID.make("test") },
    tools: {},
    mode: "",
  } as unknown as SessionV1.User
}

function assistantInfo(
  id: string,
  parentID: string,
  error?: SessionV1.Assistant["error"],
  meta?: { providerID: string; modelID: string },
): SessionV1.Assistant {
  const infoModel = meta ?? { providerID: model.providerID, modelID: model.api.id }
  return {
    id,
    sessionID,
    role: "assistant",
    time: { created: 0 },
    error,
    parentID,
    modelID: infoModel.modelID,
    providerID: infoModel.providerID,
    mode: "",
    agent: "agent",
    path: { cwd: "/", root: "/" },
    cost: 0,
    tokens: {
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
  } as unknown as SessionV1.Assistant
}

function basePart(messageID: string, id: string) {
  return {
    id: PartID.make(id.startsWith("prt") ? id : `prt_${id}`),
    sessionID,
    messageID: MessageID.make(messageID.startsWith("msg") ? messageID : `msg_${messageID}`),
  }
}

describe("vista de glob para el modelo", () => {
  const aviso =
    "\n\n(Results are truncated: showing first 100 results. Consider using a more specific path or pattern.)"
  const base = "/proyectos/Ensayo de fotografías [REDACTED_SECRET]/"
  const lista = (count: number, dir = base): SessionV1.ToolStateCompleted => ({
    status: "completed",
    input: { pattern: "**/*.txt" },
    title: "carpeta",
    metadata: { count, truncated: count === 100 },
    time: { start: 0, end: 1 },
    output:
      Array.from({ length: count }, (_, i) => dir + "foto " + (count - i) + ".txt").join("\n") +
      (count === 100 ? aviso : ""),
  })

  async function enviar(state: SessionV1.ToolState, opciones: { tool?: string; ahorro?: string; tope?: number } = {}) {
    const previo = process.env.LAZUNOX_AHORRO_TOKENS
    process.env.LAZUNOX_AHORRO_TOKENS = opciones.ahorro ?? "herramientas"
    try {
      const part: SessionV1.ToolPart = {
        ...basePart("a1", "g1"),
        type: "tool",
        tool: opciones.tool ?? "glob",
        callID: "g1",
        state,
      }
      const mensajes = await MessageV2.toModelMessages([{ info: assistantInfo("a1", "u1"), parts: [part] }], model, {
        toolOutputMaxChars: opciones.tope,
      })
      const resultado = mensajes.find((msg) => msg.role === "tool")?.content[0]
      if (
        resultado?.type !== "tool-result" ||
        (resultado.output.type !== "text" && resultado.output.type !== "error-text")
      )
        throw new Error("Falta el resultado de texto")
      return resultado.output.value
    } finally {
      if (previo === undefined) delete process.env.LAZUNOX_AHORRO_TOKENS
      else process.env.LAZUNOX_AHORRO_TOKENS = previo
    }
  }

  for (const [count, dir, sep] of [
    [50, base, "/"],
    [100, "D:\\Fotos de verano\\東京\\", "\\"],
  ] as const) {
    test(`${count} rutas se reconstruyen en orden sin tocar el original ni el aviso`, async () => {
      const state = lista(count, dir)
      state.output = state.output.replaceAll("foto ", `Álbum${sep}🌊 foto `).replace("Álbum", "Álbum 2")
      const copia = structuredClone(state)
      const vista = await enviar(state)
      expect(vista.length).toBeLessThan(state.output.length * 0.8)
      expect(vista.endsWith(aviso)).toBe(count === 100)
      const [cabecera, ...nombres] = vista.replace(aviso, "").split("\n")
      expect(cabecera).toBe("Paths relative to " + dir)
      expect(nombres).toHaveLength(count)
      expect(nombres.map((nombre) => dir + nombre).join("\n") + (count === 100 ? aviso : "")).toBe(copia.output)
      expect(state).toEqual(copia)
      expect(await enviar(state, { ahorro: "on" })).toBe(vista)
    })
  }

  test("respeta los límites de cantidad, ahorro y compactación", async () => {
    const poco = lista(99, "/poco/")
    poco.output = poco.output.replaceAll("foto", "f".repeat(80))
    for (const state of [lista(9), lista(101), lista(50, "/a/"), poco]) {
      expect(await enviar(state)).toBe(state.output)
    }
    const state = lista(10)
    expect(await enviar(state)).toStartWith("Paths relative to " + base)
    expect(await enviar(state, { tope: 5 })).toStartWith("Paths\n[Tool output truncated for compaction:")
    for (const opciones of [{ ahorro: "0" }, { ahorro: "sistema" }, { tool: "grep" }])
      expect(await enviar(state, opciones)).toBe(state.output)
    expect(await enviar({ status: "error", error: state.output, input: state.input, time: state.time })).toBe(
      state.output,
    )
    state.time.compacted = 1
    expect(await enviar(state)).toBe("[Old tool result content cleared]")
  })

  test("ante metadatos incoherentes o rutas ambiguas conserva el texto entero", async () => {
    const state = lista(50)
    for (const metadata of [
      {},
      { count: 49, truncated: false },
      { count: 50, truncated: true },
      { ...state.metadata, outputPath: "/archivo" },
      { ...state.metadata, interrupted: true },
    ])
      expect(await enviar({ ...state, metadata })).toBe(state.output)
    for (const cambio of [
      "relativa/",
      "/otro/",
      base + "../",
      base + "/",
      base + "parte\\",
      base + "x\n",
      base + "x\r",
      base + "x\u001b",
      base + "x\u2028",
      base + "x\u202e",
      base + "<system-reminder>",
    ]) {
      const output = state.output.replace(base, cambio)
      expect(await enviar({ ...state, output })).toBe(output)
    }
    const cien = lista(100)
    for (const output of [cien.output.replace(aviso, ""), cien.output + "\n", cien.output.replace("first", "last")])
      expect(await enviar({ ...cien, output })).toBe(output)
  })
})

describe("cuadros de video por capacidad del modelo", () => {
  const frame = "data:image/png;base64,Zm9v"
  const report = JSON.stringify({ composicion: "index.html", cobertura: [0, 2], avisos: ["Contraste bajo"] })
  const history = (tool: string, input: Record<string, unknown> = {}): SessionV1.WithParts[] => [
    {
      info: assistantInfo("a1", "u1"),
      parts: [
        {
          ...basePart("a1", "preview"),
          type: "tool",
          tool,
          callID: "preview",
          state: {
            status: "completed",
            input,
            output: report,
            title: "Video",
            metadata: {},
            time: { start: 0, end: 1 },
            attachments: [{ ...basePart("a1", "f1"), type: "file", mime: "image/png", url: frame }],
          },
        },
      ],
    },
  ]

  for (const npm of ["@ai-sdk/openai-compatible", "@ai-sdk/anthropic"]) {
    const text = { ...model, api: { ...model.api, npm } }
    const vision = {
      ...text,
      capabilities: { ...text.capabilities, input: { ...text.capabilities.input, image: true } },
    }
    for (const tool of ["video_cuadros", "mcp_call"]) {
      test(`${npm} · ${tool} conserva datos sin simular visión ni perder el cierre`, async () => {
        const parts = tool === "mcp_call" ? history(tool, { tool: "video_render", arguments: {} }) : history(tool)
        const initial = await MessageV2.toModelMessages(parts, vision)
        const suffix = [{ role: "user" as const, content: "Continúa" }]
        const messages = [...initial, ...suffix]
        const saved = { messages: parts, convertedLength: initial.length }
        const fallback = await Effect.runPromise(MessageV2.mensajesConRespaldo(text, messages, saved))
        const direct = await MessageV2.toModelMessages(parts, text)
        expect(fallback).toEqual([...direct, ...suffix])
        const sent = JSON.stringify(ProviderTransform.message(fallback, text, {}))
        expect(sent).not.toContain("Cannot read")
        expect(sent).not.toContain("Zm9v")
        expect(sent).toContain("Contraste bajo")
        expect(sent).toContain("no recibe los cuadros")
        expect(await Effect.runPromise(MessageV2.mensajesConRespaldo(vision, messages, saved))).toBe(messages)
        expect(JSON.stringify(initial)).toContain("Zm9v")
        expect(JSON.stringify(initial)).not.toContain("no recibe los cuadros")
        expect(await MessageV2.toModelMessages(parts, vision)).toEqual(initial)
      })
    }
  }

  test("la foto del usuario y las imágenes de otra herramienta conservan su tratamiento", async () => {
    const parts = [
      ...history("video_render"),
      {
        info: userInfo("u2"),
        parts: [{ ...basePart("u2", "upload"), type: "file" as const, mime: "image/png", url: frame }],
      },
    ]
    const messages = await MessageV2.toModelMessages(parts, model)
    expect(messages.at(-1)?.role).toBe("user")
    expect(JSON.stringify(messages.at(-1))).toContain("Zm9v")
    expect(JSON.stringify(ProviderTransform.message(messages, model, {}))).toContain("Cannot read")
    const other = await MessageV2.toModelMessages(history("mcp_call", { tool: "otro_video_render" }), model)
    expect(JSON.stringify(other)).toContain("Zm9v")
    expect(JSON.stringify(other)).not.toContain("no recibe los cuadros")
  })

  test("un resultado compactado no recupera cuadros ni instrucciones", async () => {
    const parts = history("video_cuadros")
    const preview = parts[0]!.parts[0]!
    if (preview.type !== "tool" || preview.state.status !== "completed") throw new Error("Falta la vista previa")
    preview.state.time.compacted = 1
    const messages = await MessageV2.toModelMessages(parts, model)
    expect(JSON.stringify(messages)).not.toContain("no recibe los cuadros")
    expect(JSON.stringify(messages)).not.toContain("Zm9v")
    const saved = { messages: parts, convertedLength: messages.length }
    expect(await Effect.runPromise(MessageV2.mensajesConRespaldo(model, messages, saved))).toBe(messages)
  })
})

describe("presupuesto conjunto de imágenes", () => {
  const vision = {
    ...model,
    capabilities: { ...model.capabilities, input: { ...model.capabilities.input, image: true } },
  }
  const compatible = { ...vision, api: { ...vision.api, npm: "@ai-sdk/openai-compatible" } }
  const imagen = (id: string, datos: string, mime = "image/png") =>
    ({
      ...basePart(id, `archivo-${id}`),
      type: "file",
      mime,
      url: `data:${mime};base64,${datos}`,
    }) satisfies SessionV1.FilePart
  const usuario = (datos: string) => ({
    info: userInfo("u0"),
    parts: [imagen("u0", datos)],
  })
  const resultado = (id: string, tool: string, datos: string, mime?: string): SessionV1.WithParts => ({
    info: assistantInfo(id, "u0"),
    parts: [
      {
        ...basePart(id, `tool-${id}`),
        type: "tool",
        tool,
        callID: id,
        state: {
          status: "completed",
          input: tool === "mcp_call" ? { tool: "computer_screenshot", arguments: {} } : {},
          output: `Resultado ${id}`,
          title: id,
          metadata: {},
          time: { start: 1, end: 2 },
          attachments: [imagen(id, datos, mime)],
        },
      },
    ],
  })

  for (const base of [vision, compatible]) {
    test(`${base.api.npm} conserva adjunto de usuario, pantalla y resultado reciente aunque excedan juntos el tope`, async () => {
      const modelo = { ...base, limit: { ...base.limit, context: 8_192 } }
      const history = [
        usuario("dXN1YXJpbw=="),
        resultado("a1", "computer_screenshot", "YW50aWd1YQ=="),
        resultado("a2", "mcp_call", "cGFudGFsbGE="),
        resultado("a3", "generar_imagen", "cmVjaWVudGU="),
        resultado("a4", "un_pdf", "ZG9jdW1lbnRv", "application/pdf"),
      ]
      const original = structuredClone(history)
      const salida = await MessageV2.toModelMessages(history, modelo)
      const peticion = JSON.stringify(salida)
      for (const datos of ["dXN1YXJpbw==", "cGFudGFsbGE=", "cmVjaWVudGU=", "ZG9jdW1lbnRv"]) {
        expect(peticion).toContain(datos)
      }
      expect(peticion).not.toContain("YW50aWd1YQ==")
      expect(peticion).toContain("El límite de imágenes de esta petición dejó fuera 1 del resultado")
      expect(peticion).toContain("Resultado a1")
      expect(history).toEqual(original)
      if (base === compatible) {
        const sinteticos = salida.filter((msg) => msg.role === "user" && JSON.stringify(msg.content).includes(MessageV2.SYNTHETIC_ATTACHMENT_PROMPT))
        expect(sinteticos).toHaveLength(3)
      }
    })
  }

  test("recorta por bytes inline aunque quede sitio para más imágenes", async () => {
    const vieja = "aaaa".repeat(786_432)
    const nueva = "bbbb".repeat(786_432)
    const salida = await MessageV2.toModelMessages(
      [usuario("dXN1YXJpbw=="), resultado("a1", "imagen", vieja), resultado("a2", "imagen", nueva)],
      compatible,
    )
    const peticion = JSON.stringify(salida)
    expect(peticion.includes(vieja)).toBe(false)
    expect(peticion.includes(nueva)).toBe(true)
    expect(peticion).toContain("dXN1YXJpbw==")
    expect(peticion.length).toBeLessThan(4 * 1024 * 1024)
  })

  test("prioriza una pantalla admitida si la última excede el límite por imagen de Converse", async () => {
    const bedrock = { ...vision, api: { ...vision.api, npm: "@ai-sdk/amazon-bedrock", id: "amazon.nova-pro" } }
    const grande = "xxxx".repeat(1_250_001)
    const salida = await MessageV2.toModelMessages(
      [resultado("a1", "computer_screenshot", "cGFudGFsbGE="), resultado("a2", "computer_screenshot", grande)],
      bedrock,
    )
    const peticion = JSON.stringify(salida)
    expect(peticion).toContain("cGFudGFsbGE=")
    expect(peticion.includes(grande)).toBe(false)
    expect(peticion).toContain("El límite de imágenes de esta petición dejó fuera 1 del resultado")
  })

  test("el proveedor de respaldo recibe el historial sin confirmaciones privadas y con el cierre del paso", async () => {
    const info = userInfo("u1")
    const history = [{ info, parts: [{ ...basePart("u1", "p1"), type: "text" as const, text: "Pregunta original" }] }]
    const cierre = { role: "user" as const, content: "Continúa" }
    const mensajes = [{ role: "assistant" as const, content: "PAR-PRIVADO" }, cierre]
    const fuente = { messages: history, convertedLength: 1, model, conPares: true }
    const otro = { ...model, providerID: ProviderV2.ID.make("distinto") }
    expect(await Effect.runPromise(MessageV2.mensajesConRespaldo(model, mensajes, fuente))).toBe(mensajes)
    const salida = await Effect.runPromise(MessageV2.mensajesConRespaldo(otro, mensajes, fuente))
    expect(salida).toEqual([...(await MessageV2.toModelMessages(history, model)), cierre])
    expect(JSON.stringify(salida)).not.toContain("PAR-PRIVADO")
  })

  test("un respaldo más estricto recorta la cola antigua y conserva el cierre; uno más amplio no la repone", async () => {
    const history = [
      usuario("dXN1YXJpbw=="),
      ...Array.from({ length: 10 }, (_, i) => resultado(`a${i}`, "imagen", Buffer.from(`imagen ${i}`).toString("base64"))),
    ]
    const original = await MessageV2.toModelMessages(history, vision)
    const cierre = { role: "user" as const, content: "Continúa" }
    const mensajes = [...original, cierre]
    const respaldo = await Effect.runPromise(
      MessageV2.mensajesConRespaldo(compatible, mensajes, {
        messages: history,
        convertedLength: original.length,
        model: vision,
      }),
    )
    const destinoDirecto = await MessageV2.toModelMessages(history, compatible)
    expect(respaldo).toEqual([...destinoDirecto, cierre])
    expect(JSON.stringify(respaldo)).not.toContain(Buffer.from("imagen 2").toString("base64"))
    expect(JSON.stringify(respaldo)).toContain(Buffer.from("imagen 3").toString("base64"))
    const reverso = await Effect.runPromise(
      MessageV2.mensajesConRespaldo(vision, respaldo, {
        messages: history,
        convertedLength: destinoDirecto.length,
        model: compatible,
      }),
    )
    expect(reverso).toBe(respaldo)

    const corta = history.slice(-1)
    const cortaOriginal = await MessageV2.toModelMessages(corta, vision)
    expect(
      await Effect.runPromise(
        MessageV2.mensajesConRespaldo(compatible, cortaOriginal, {
          messages: corta,
          convertedLength: cortaOriginal.length,
          model: vision,
        }),
      ),
    ).toBe(cortaOriginal)
  })
})

describe("session.message-v2.toModelMessage", () => {
  test("an old unknown file recovers on the next turn without changing the stored history", async () => {
    const input: SessionV1.WithParts[] = [
      {
        info: userInfo("m-old"),
        parts: [
          {
            ...basePart("m-old", "p-old-file"),
            type: "file",
            mime: "application/octet-stream",
            filename: "datos.gld",
            url: `data:application/octet-stream;base64,${Buffer.from("contenido legible del gld").toString("base64")}`,
          },
        ],
      },
      {
        info: userInfo("m-next"),
        parts: [{ ...basePart("m-next", "p-next-text"), type: "text", text: "continúa" }],
      },
    ]
    const snapshot = structuredClone(input)
    const history = await MessageV2.toModelMessages(input, model)
    expect(history[0].content).toMatchObject([{ type: "file", mediaType: "application/octet-stream" }])
    const result = ProviderTransform.message(history, model, {})
    expect(result[0].content).toEqual([
      { type: "text", text: 'Archivo adjunto "datos.gld" (application/octet-stream):\ncontenido legible del gld' },
    ])
    expect(result[1].content).toEqual([{ type: "text", text: "continúa" }])
    expect(input).toEqual(snapshot)
  })

  test("filters out messages with no parts", async () => {
    const input: SessionV1.WithParts[] = [
      {
        info: userInfo("m-empty"),
        parts: [],
      },
      {
        info: userInfo("m-user"),
        parts: [
          {
            ...basePart("m-user", "p1"),
            type: "text",
            text: "hello",
          },
        ] as SessionV1.Part[],
      },
    ]

    expect(await MessageV2.toModelMessages(input, model)).toStrictEqual([
      {
        role: "user",
        content: [{ type: "text", text: "hello" }],
      },
    ])
  })

  test("filters out messages with only ignored parts", async () => {
    const messageID = "m-user"

    const input: SessionV1.WithParts[] = [
      {
        info: userInfo(messageID),
        parts: [
          {
            ...basePart(messageID, "p1"),
            type: "text",
            text: "ignored",
            ignored: true,
          },
        ] as SessionV1.Part[],
      },
    ]

    expect(await MessageV2.toModelMessages(input, model)).toStrictEqual([])
  })

  test("filters out user messages with only empty text parts", async () => {
    const messageID = "m-user"

    const input: SessionV1.WithParts[] = [
      {
        info: userInfo(messageID),
        parts: [
          {
            ...basePart(messageID, "p1"),
            type: "text",
            text: "",
          },
        ] as SessionV1.Part[],
      },
    ]

    expect(await MessageV2.toModelMessages(input, model)).toStrictEqual([])
  })

  test("filters empty user text parts while keeping non-empty parts", async () => {
    const messageID = "m-user"

    const input: SessionV1.WithParts[] = [
      {
        info: userInfo(messageID),
        parts: [
          {
            ...basePart(messageID, "p1"),
            type: "text",
            text: "",
          },
          {
            ...basePart(messageID, "p2"),
            type: "text",
            text: "hello",
          },
        ] as SessionV1.Part[],
      },
    ]

    expect(await MessageV2.toModelMessages(input, model)).toStrictEqual([
      {
        role: "user",
        content: [{ type: "text", text: "hello" }],
      },
    ])
  })

  test("includes synthetic text parts", async () => {
    const messageID = "m-user"

    const input: SessionV1.WithParts[] = [
      {
        info: userInfo(messageID),
        parts: [
          {
            ...basePart(messageID, "p1"),
            type: "text",
            text: "hello",
            synthetic: true,
          },
        ] as SessionV1.Part[],
      },
      {
        info: assistantInfo("m-assistant", messageID),
        parts: [
          {
            ...basePart("m-assistant", "a1"),
            type: "text",
            text: "assistant",
            synthetic: true,
          },
        ] as SessionV1.Part[],
      },
    ]

    expect(await MessageV2.toModelMessages(input, model)).toStrictEqual([
      {
        role: "user",
        content: [{ type: "text", text: "hello" }],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "assistant" }],
      },
    ])
  })

  test("converts user text/file parts and injects compaction/subtask prompts", async () => {
    const messageID = "m-user"

    const input: SessionV1.WithParts[] = [
      {
        info: userInfo(messageID),
        parts: [
          {
            ...basePart(messageID, "p1"),
            type: "text",
            text: "hello",
          },
          {
            ...basePart(messageID, "p2"),
            type: "text",
            text: "ignored",
            ignored: true,
          },
          {
            ...basePart(messageID, "p3"),
            type: "file",
            mime: "image/png",
            filename: "img.png",
            url: "https://example.com/img.png",
          },
          {
            ...basePart(messageID, "p4"),
            type: "file",
            mime: "text/plain",
            filename: "note.txt",
            url: "https://example.com/note.txt",
          },
          {
            ...basePart(messageID, "p5"),
            type: "file",
            mime: "application/x-directory",
            filename: "dir",
            url: "https://example.com/dir",
          },
          {
            ...basePart(messageID, "p6"),
            type: "compaction",
            auto: true,
          },
          {
            ...basePart(messageID, "p7"),
            type: "subtask",
            prompt: "prompt",
            description: "desc",
            agent: "agent",
          },
        ] as SessionV1.Part[],
      },
    ]

    expect(await MessageV2.toModelMessages(input, model)).toStrictEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "hello" },
          {
            type: "file",
            mediaType: "image/png",
            filename: "img.png",
            data: "https://example.com/img.png",
          },
          { type: "text", text: "What did we do so far?" },
          { type: "text", text: "The following tool was executed by the user" },
        ],
      },
    ])
  })

  test("converts assistant tool completion into tool-call + tool-result messages with attachments", async () => {
    const userID = "m-user"
    const assistantID = "m-assistant"

    const input: SessionV1.WithParts[] = [
      {
        info: userInfo(userID),
        parts: [
          {
            ...basePart(userID, "u1"),
            type: "text",
            text: "run tool",
          },
        ] as SessionV1.Part[],
      },
      {
        info: assistantInfo(assistantID, userID),
        parts: [
          {
            ...basePart(assistantID, "a1"),
            type: "text",
            text: "done",
            metadata: { openai: { assistant: "meta" } },
          },
          {
            ...basePart(assistantID, "a2"),
            type: "tool",
            callID: "call-1",
            tool: "bash",
            state: {
              status: "completed",
              input: { cmd: "ls" },
              output: "ok",
              title: "Bash",
              metadata: {},
              time: { start: 0, end: 1 },
              attachments: [
                {
                  ...basePart(assistantID, "file-1"),
                  type: "file",
                  mime: "image/png",
                  filename: "attachment.png",
                  url: "data:image/png;base64,Zm9v",
                },
              ],
            },
            metadata: { openai: { tool: "meta" } },
          },
        ] as SessionV1.Part[],
      },
    ]

    expect(await MessageV2.toModelMessages(input, model)).toStrictEqual([
      {
        role: "user",
        content: [{ type: "text", text: "run tool" }],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "done", providerOptions: { openai: { assistant: "meta" } } },
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "bash",
            input: { cmd: "ls" },
            providerExecuted: undefined,
            providerOptions: { openai: { tool: "meta" } },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "bash",
            output: {
              type: "content",
              value: [
                { type: "text", text: "ok" },
                { type: "media", mediaType: "image/png", data: "Zm9v" },
              ],
            },
            providerOptions: { openai: { tool: "meta" } },
          },
        ],
      },
    ])
  })

  test("preserves jpeg tool-result media for anthropic models", async () => {
    const anthropicModel: Provider.Model = {
      ...model,
      id: ModelV2.ID.make("anthropic/claude-opus-4-7"),
      providerID: ProviderV2.ID.make("anthropic"),
      api: {
        id: "claude-opus-4-7-20250805",
        url: "https://api.anthropic.com",
        npm: "@ai-sdk/anthropic",
      },
      capabilities: {
        ...model.capabilities,
        attachment: true,
        input: {
          ...model.capabilities.input,
          image: true,
          pdf: true,
        },
      },
    }
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]).toString(
      "base64",
    )
    const userID = "m-user-anthropic"
    const assistantID = "m-assistant-anthropic"
    const input: SessionV1.WithParts[] = [
      {
        info: userInfo(userID),
        parts: [
          {
            ...basePart(userID, "u1-anthropic"),
            type: "text",
            text: "run tool",
          },
        ] as SessionV1.Part[],
      },
      {
        info: assistantInfo(assistantID, userID),
        parts: [
          {
            ...basePart(assistantID, "a1-anthropic"),
            type: "tool",
            callID: "call-anthropic-1",
            tool: "read",
            state: {
              status: "completed",
              input: { filePath: "/tmp/rails-demo.png" },
              output: "Image read successfully",
              title: "Read",
              metadata: {},
              time: { start: 0, end: 1 },
              attachments: [
                {
                  ...basePart(assistantID, "file-anthropic-1"),
                  type: "file",
                  mime: "image/jpeg",
                  filename: "rails-demo.png",
                  url: `data:image/jpeg;base64,${jpeg}`,
                },
              ],
            },
          },
        ] as SessionV1.Part[],
      },
    ]

    const result = ProviderTransform.message(await MessageV2.toModelMessages(input, anthropicModel), anthropicModel, {})
    expect(result).toHaveLength(3)
    expect(result[2].role).toBe("tool")
    expect(result[2].content[0]).toMatchObject({
      type: "tool-result",
      toolCallId: "call-anthropic-1",
      toolName: "read",
      output: {
        type: "content",
        value: [
          { type: "text", text: "Image read successfully" },
          { type: "media", mediaType: "image/jpeg", data: jpeg },
        ],
      },
    })
  })

  test("sends tool-result images to xai responses as input_image", async () => {
    const xaiModel: Provider.Model = {
      ...model,
      id: ModelV2.ID.make("grok-4.7"),
      providerID: ProviderV2.ID.make("xai"),
      api: {
        id: "grok-4.7",
        url: "https://api.x.ai/v1",
        npm: "@ai-sdk/xai",
      },
      capabilities: {
        ...model.capabilities,
        attachment: true,
        input: {
          ...model.capabilities.input,
          image: true,
        },
      },
    }
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64")
    const userID = "m-user-xai"
    const assistantID = "m-assistant-xai"
    const input: SessionV1.WithParts[] = [
      {
        info: userInfo(userID),
        parts: [
          {
            ...basePart(userID, "u1-xai"),
            type: "text",
            text: "describe the diagram",
          },
        ] as SessionV1.Part[],
      },
      {
        info: assistantInfo(assistantID, userID),
        parts: [
          {
            ...basePart(assistantID, "a1-xai"),
            type: "tool",
            callID: "call-xai-1",
            tool: "read",
            state: {
              status: "completed",
              input: { filePath: "/tmp/diagram.png" },
              output: "Image read successfully",
              title: "Read",
              metadata: {},
              time: { start: 0, end: 1 },
              attachments: [
                {
                  ...basePart(assistantID, "file-xai-1"),
                  type: "file",
                  mime: "image/png",
                  filename: "diagram.png",
                  url: `data:image/png;base64,${png}`,
                },
              ],
            },
          },
        ] as SessionV1.Part[],
      },
    ]

    const bodies: Record<string, unknown>[] = []
    const xai = createXai({
      apiKey: "test",
      fetch: Object.assign(
        async (url: RequestInfo | URL, init?: RequestInit) => {
          bodies.push(await new Request(url, init).json())
          return new Response("{}", { status: 400 })
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    })
    await generateText({
      model: xai.responses(xaiModel.api.id),
      messages: ProviderTransform.message(await MessageV2.toModelMessages(input, xaiModel), xaiModel, {}),
      providerOptions: { xai: { promptCacheKey: "session", reasoningEffort: "xhigh" } },
      maxRetries: 0,
    }).catch(() => undefined)

    expect(bodies).toHaveLength(1)
    expect(bodies[0].prompt_cache_key).toBe("session")
    expect(bodies[0].reasoning).toEqual({ effort: "xhigh" })
    expect(bodies[0].input).toContainEqual({
      type: "function_call_output",
      call_id: "call-xai-1",
      output: [
        { type: "input_text", text: "Image read successfully" },
        { type: "input_image", image_url: `data:image/png;base64,${png}` },
      ],
    })
  })

  test("drops tool-result images xai rejects but keeps png and webp", async () => {
    const xaiModel: Provider.Model = {
      ...model,
      id: ModelV2.ID.make("grok-4.7"),
      providerID: ProviderV2.ID.make("xai"),
      api: {
        id: "grok-4.7",
        url: "https://api.x.ai/v1",
        npm: "@ai-sdk/xai",
      },
      capabilities: {
        ...model.capabilities,
        attachment: true,
        input: {
          ...model.capabilities.input,
          image: true,
        },
      },
    }
    const images = [
      { mime: "image/png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64") },
      { mime: "image/gif", data: Buffer.from("GIF89a").toString("base64") },
      { mime: "image/webp", data: Buffer.from("RIFFWEBP").toString("base64") },
    ]
    const userID = "m-user-xai-gif"
    const assistantID = "m-assistant-xai-gif"
    const input: SessionV1.WithParts[] = [
      {
        info: userInfo(userID),
        parts: [
          {
            ...basePart(userID, "u1-xai-gif"),
            type: "text",
            text: "describe the images",
          },
        ] as SessionV1.Part[],
      },
      {
        info: assistantInfo(assistantID, userID),
        parts: [
          {
            ...basePart(assistantID, "a1-xai-gif"),
            type: "tool",
            callID: "call-xai-gif",
            tool: "read",
            state: {
              status: "completed",
              input: { filePath: "/tmp/images" },
              output: "Images read successfully",
              title: "Read",
              metadata: {},
              time: { start: 0, end: 1 },
              attachments: images.map((image, index) => ({
                ...basePart(assistantID, `file-xai-gif-${index}`),
                type: "file" as const,
                mime: image.mime,
                filename: `image-${index}`,
                url: `data:${image.mime};base64,${image.data}`,
              })),
            },
          },
        ] as SessionV1.Part[],
      },
    ]

    const bodies: Record<string, unknown>[] = []
    const xai = createXai({
      apiKey: "test",
      fetch: Object.assign(
        async (url: RequestInfo | URL, init?: RequestInit) => {
          bodies.push(await new Request(url, init).json())
          return new Response("{}", { status: 400 })
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    })
    await generateText({
      model: xai.responses(xaiModel.api.id),
      messages: ProviderTransform.message(await MessageV2.toModelMessages(input, xaiModel), xaiModel, {}),
      maxRetries: 0,
    }).catch(() => undefined)

    expect(bodies).toHaveLength(1)
    expect(bodies[0].input).toContainEqual({
      type: "function_call_output",
      call_id: "call-xai-gif",
      output: [
        { type: "input_text", text: "Images read successfully" },
        { type: "input_image", image_url: `data:image/png;base64,${images[0].data}` },
        { type: "input_image", image_url: `data:image/webp;base64,${images[2].data}` },
      ],
    })
    expect(JSON.stringify(bodies[0])).not.toContain("image/gif")
  })

  test("moves bedrock pdf tool-result media into a separate user message", async () => {
    const bedrockModel: Provider.Model = {
      ...model,
      id: ModelV2.ID.make("amazon-bedrock/anthropic.claude-sonnet-4-6"),
      providerID: ProviderV2.ID.make("amazon-bedrock"),
      api: {
        id: "anthropic.claude-sonnet-4-6",
        url: "https://bedrock-runtime.us-east-1.amazonaws.com",
        npm: "@ai-sdk/amazon-bedrock",
      },
      capabilities: {
        ...model.capabilities,
        attachment: true,
        input: {
          ...model.capabilities.input,
          image: true,
          pdf: true,
        },
      },
    }
    const pdf = Buffer.from("%PDF-1.4\n").toString("base64")
    const userID = "m-user-bedrock-pdf"
    const assistantID = "m-assistant-bedrock-pdf"
    const input: SessionV1.WithParts[] = [
      {
        info: userInfo(userID),
        parts: [
          {
            ...basePart(userID, "u1-bedrock-pdf"),
            type: "text",
            text: "run tool",
          },
        ] as SessionV1.Part[],
      },
      {
        info: assistantInfo(assistantID, userID),
        parts: [
          {
            ...basePart(assistantID, "a1-bedrock-pdf"),
            type: "tool",
            callID: "call-bedrock-pdf-1",
            tool: "read",
            state: {
              status: "completed",
              input: { filePath: "/tmp/example.pdf" },
              output: "PDF read successfully",
              title: "Read",
              metadata: {},
              time: { start: 0, end: 1 },
              attachments: [
                {
                  ...basePart(assistantID, "file-bedrock-pdf-1"),
                  type: "file",
                  mime: "application/pdf",
                  filename: "example.pdf",
                  url: `data:application/pdf;base64,${pdf}`,
                },
              ],
            },
          },
        ] as SessionV1.Part[],
      },
    ]

    expect(await MessageV2.toModelMessages(input, bedrockModel)).toStrictEqual([
      {
        role: "user",
        content: [{ type: "text", text: "run tool" }],
      },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-bedrock-pdf-1",
            toolName: "read",
            input: { filePath: "/tmp/example.pdf" },
            providerExecuted: undefined,
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-bedrock-pdf-1",
            toolName: "read",
            output: { type: "text", value: "PDF read successfully" },
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "text", text: "Attached media from tool result:" },
          {
            type: "file",
            mediaType: "application/pdf",
            filename: "example.pdf",
            data: `data:application/pdf;base64,${pdf}`,
          },
        ],
      },
    ])
  })

  test("omits provider metadata when assistant model differs", async () => {
    const userID = "m-user"
    const assistantID = "m-assistant"

    const input: SessionV1.WithParts[] = [
      {
        info: userInfo(userID),
        parts: [
          {
            ...basePart(userID, "u1"),
            type: "text",
            text: "run tool",
          },
        ] as SessionV1.Part[],
      },
      {
        info: assistantInfo(assistantID, userID, undefined, { providerID: "other", modelID: "other" }),
        parts: [
          {
            ...basePart(assistantID, "a1"),
            type: "text",
            text: "done",
            metadata: { openai: { assistant: "meta" } },
          },
          {
            ...basePart(assistantID, "a2"),
            type: "reasoning",
            text: "thinking",
            metadata: { openai: { reasoning: "meta" } },
            time: { start: 0 },
          },
          {
            ...basePart(assistantID, "a3"),
            type: "tool",
            callID: "call-1",
            tool: "bash",
            state: {
              status: "completed",
              input: { cmd: "ls" },
              output: "ok",
              title: "Bash",
              metadata: {},
              time: { start: 0, end: 1 },
            },
            metadata: { openai: { tool: "meta" } },
          },
        ] as SessionV1.Part[],
      },
    ]

    expect(await MessageV2.toModelMessages(input, model)).toStrictEqual([
      {
        role: "user",
        content: [{ type: "text", text: "run tool" }],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "done" },
          { type: "text", text: "thinking" },
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "bash",
            input: { cmd: "ls" },
            providerExecuted: undefined,
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "bash",
            output: { type: "text", value: "ok" },
          },
        ],
      },
    ])
  })

  test("replaces compacted tool output with placeholder", async () => {
    const userID = "m-user"
    const assistantID = "m-assistant"

    const input: SessionV1.WithParts[] = [
      {
        info: userInfo(userID),
        parts: [
          {
            ...basePart(userID, "u1"),
            type: "text",
            text: "run tool",
          },
        ] as SessionV1.Part[],
      },
      {
        info: assistantInfo(assistantID, userID),
        parts: [
          {
            ...basePart(assistantID, "a1"),
            type: "tool",
            callID: "call-1",
            tool: "bash",
            state: {
              status: "completed",
              input: { cmd: "ls" },
              output: "this should be cleared",
              title: "Bash",
              metadata: {},
              time: { start: 0, end: 1, compacted: 1 },
            },
          },
        ] as SessionV1.Part[],
      },
    ]

    expect(await MessageV2.toModelMessages(input, model)).toStrictEqual([
      {
        role: "user",
        content: [{ type: "text", text: "run tool" }],
      },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "bash",
            input: { cmd: "ls" },
            providerExecuted: undefined,
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "bash",
            output: { type: "text", value: "[Old tool result content cleared]" },
          },
        ],
      },
    ])
  })

  test("truncates tool output when requested", async () => {
    const userID = "m-user"
    const assistantID = "m-assistant"

    const input: SessionV1.WithParts[] = [
      {
        info: userInfo(userID),
        parts: [
          {
            ...basePart(userID, "u1"),
            type: "text",
            text: "run tool",
          },
        ] as SessionV1.Part[],
      },
      {
        info: assistantInfo(assistantID, userID),
        parts: [
          {
            ...basePart(assistantID, "a1"),
            type: "tool",
            callID: "call-1",
            tool: "bash",
            state: {
              status: "completed",
              input: { cmd: "ls" },
              output: "abcdefghij",
              title: "Shell",
              metadata: {},
              time: { start: 0, end: 1 },
            },
          },
        ] as SessionV1.Part[],
      },
    ]

    expect(await MessageV2.toModelMessages(input, model, { toolOutputMaxChars: 4 })).toStrictEqual([
      {
        role: "user",
        content: [{ type: "text", text: "run tool" }],
      },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "bash",
            input: { cmd: "ls" },
            providerExecuted: undefined,
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "bash",
            output: {
              type: "text",
              value: "abcd\n[Tool output truncated for compaction: omitted 6 chars]",
            },
          },
        ],
      },
    ])
  })

  test("converts assistant tool error into error-text tool result", async () => {
    const userID = "m-user"
    const assistantID = "m-assistant"

    const input: SessionV1.WithParts[] = [
      {
        info: userInfo(userID),
        parts: [
          {
            ...basePart(userID, "u1"),
            type: "text",
            text: "run tool",
          },
        ] as SessionV1.Part[],
      },
      {
        info: assistantInfo(assistantID, userID),
        parts: [
          {
            ...basePart(assistantID, "a1"),
            type: "tool",
            callID: "call-1",
            tool: "bash",
            state: {
              status: "error",
              input: { cmd: "ls" },
              error: "nope",
              time: { start: 0, end: 1 },
              metadata: {},
            },
            metadata: { openai: { tool: "meta" } },
          },
        ] as SessionV1.Part[],
      },
    ]

    expect(await MessageV2.toModelMessages(input, model)).toStrictEqual([
      {
        role: "user",
        content: [{ type: "text", text: "run tool" }],
      },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "bash",
            input: { cmd: "ls" },
            providerExecuted: undefined,
            providerOptions: { openai: { tool: "meta" } },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "bash",
            output: { type: "error-text", value: "nope" },
            providerOptions: { openai: { tool: "meta" } },
          },
        ],
      },
    ])
  })

  test("forwards partial bash output for aborted tool calls", async () => {
    const userID = "m-user"
    const assistantID = "m-assistant"
    const output = [
      "31403",
      "12179",
      "4575",
      "",
      "<shell_metadata>",
      "User aborted the command",
      "</shell_metadata>",
    ].join("\n")

    const input: SessionV1.WithParts[] = [
      {
        info: userInfo(userID),
        parts: [
          {
            ...basePart(userID, "u1"),
            type: "text",
            text: "run tool",
          },
        ] as SessionV1.Part[],
      },
      {
        info: assistantInfo(assistantID, userID),
        parts: [
          {
            ...basePart(assistantID, "a1"),
            type: "tool",
            callID: "call-1",
            tool: "bash",
            state: {
              status: "error",
              input: { command: "for i in {1..20}; do print -- $RANDOM; sleep 1; done" },
              error: "Tool execution aborted",
              metadata: { interrupted: true, output },
              time: { start: 0, end: 1 },
            },
          },
        ] as SessionV1.Part[],
      },
    ]

    expect(await MessageV2.toModelMessages(input, model)).toStrictEqual([
      {
        role: "user",
        content: [{ type: "text", text: "run tool" }],
      },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "bash",
            input: { command: "for i in {1..20}; do print -- $RANDOM; sleep 1; done" },
            providerExecuted: undefined,
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "bash",
            output: { type: "text", value: output },
          },
        ],
      },
    ])
  })

  test("filters assistant messages with non-abort errors", async () => {
    const assistantID = "m-assistant"

    const input: SessionV1.WithParts[] = [
      {
        info: assistantInfo(
          assistantID,
          "m-parent",
          new SessionV1.APIError({ message: "boom", isRetryable: true }).toObject() as SessionV1.APIError,
        ),
        parts: [
          {
            ...basePart(assistantID, "a1"),
            type: "text",
            text: "should not render",
          },
        ] as SessionV1.Part[],
      },
    ]

    expect(await MessageV2.toModelMessages(input, model)).toStrictEqual([])
  })

  test("includes aborted assistant messages only when they have non-step-start/reasoning content", async () => {
    const assistantID1 = "m-assistant-1"
    const assistantID2 = "m-assistant-2"

    const aborted = new SessionV1.AbortedError({
      message: "aborted",
    }).toObject() as SessionV1.Assistant["error"]

    const input: SessionV1.WithParts[] = [
      {
        info: assistantInfo(assistantID1, "m-parent", aborted),
        parts: [
          {
            ...basePart(assistantID1, "a1"),
            type: "reasoning",
            text: "thinking",
            time: { start: 0 },
          },
          {
            ...basePart(assistantID1, "a2"),
            type: "text",
            text: "partial answer",
          },
        ] as SessionV1.Part[],
      },
      {
        info: assistantInfo(assistantID2, "m-parent", aborted),
        parts: [
          {
            ...basePart(assistantID2, "b1"),
            type: "step-start",
          },
          {
            ...basePart(assistantID2, "b2"),
            type: "reasoning",
            text: "thinking",
            time: { start: 0 },
          },
        ] as SessionV1.Part[],
      },
    ]

    expect(await MessageV2.toModelMessages(input, model)).toStrictEqual([
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "thinking", providerOptions: undefined },
          { type: "text", text: "partial answer" },
        ],
      },
    ])
  })

  test("preserves OpenRouter reasoning details through provider transform", async () => {
    const assistantID = "m-assistant"
    const openrouterModel: Provider.Model = {
      ...model,
      id: ModelV2.ID.make("deepseek/deepseek-v4-pro"),
      providerID: ProviderV2.ID.make("openrouter"),
      api: {
        id: "deepseek/deepseek-v4-pro",
        url: "https://openrouter.ai/api/v1",
        npm: "@openrouter/ai-sdk-provider",
      },
      capabilities: {
        ...model.capabilities,
        reasoning: true,
        interleaved: { field: "reasoning_details" },
      },
    }
    const reasoningDetails = [
      {
        type: "reasoning.text",
        text: "thinking",
        format: "unknown",
        index: 0,
      },
    ]
    const input: SessionV1.WithParts[] = [
      {
        info: assistantInfo(assistantID, "m-parent", undefined, {
          providerID: openrouterModel.providerID,
          modelID: openrouterModel.id,
        }),
        parts: [
          {
            ...basePart(assistantID, "a1"),
            type: "reasoning",
            text: "thinking",
            time: { start: 0 },
            metadata: {
              openrouter: {
                reasoning_details: reasoningDetails,
              },
            },
          },
          {
            ...basePart(assistantID, "a2"),
            type: "text",
            text: "answer",
          },
        ] as SessionV1.Part[],
      },
    ]

    expect(
      ProviderTransform.message(await MessageV2.toModelMessages(input, openrouterModel), openrouterModel, {}),
    ).toStrictEqual([
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "thinking",
            providerOptions: {
              openrouter: {
                reasoning_details: reasoningDetails,
              },
            },
          },
          { type: "text", text: "answer" },
        ],
      },
    ])
  })

  test("splits assistant messages on step-start boundaries", async () => {
    const assistantID = "m-assistant"

    const input: SessionV1.WithParts[] = [
      {
        info: assistantInfo(assistantID, "m-parent"),
        parts: [
          {
            ...basePart(assistantID, "p1"),
            type: "text",
            text: "first",
          },
          {
            ...basePart(assistantID, "p2"),
            type: "step-start",
          },
          {
            ...basePart(assistantID, "p3"),
            type: "text",
            text: "second",
          },
        ] as SessionV1.Part[],
      },
    ]

    expect(await MessageV2.toModelMessages(input, model)).toStrictEqual([
      {
        role: "assistant",
        content: [{ type: "text", text: "first" }],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "second" }],
      },
    ])
  })

  test("drops messages that only contain step-start parts", async () => {
    const assistantID = "m-assistant"

    const input: SessionV1.WithParts[] = [
      {
        info: assistantInfo(assistantID, "m-parent"),
        parts: [
          {
            ...basePart(assistantID, "p1"),
            type: "step-start",
          },
        ] as SessionV1.Part[],
      },
    ]

    expect(await MessageV2.toModelMessages(input, model)).toStrictEqual([])
  })

  test("converts pending/running tool calls to error results to prevent dangling tool_use", async () => {
    const userID = "m-user"
    const assistantID = "m-assistant"

    const input: SessionV1.WithParts[] = [
      {
        info: userInfo(userID),
        parts: [
          {
            ...basePart(userID, "u1"),
            type: "text",
            text: "run tool",
          },
        ] as SessionV1.Part[],
      },
      {
        info: assistantInfo(assistantID, userID),
        parts: [
          {
            ...basePart(assistantID, "a1"),
            type: "tool",
            callID: "call-pending",
            tool: "bash",
            state: {
              status: "pending",
              input: { cmd: "ls" },
              raw: "",
            },
          },
          {
            ...basePart(assistantID, "a2"),
            type: "tool",
            callID: "call-running",
            tool: "read",
            state: {
              status: "running",
              input: { path: "/tmp" },
              time: { start: 0 },
            },
          },
        ] as SessionV1.Part[],
      },
    ]

    const result = await MessageV2.toModelMessages(input, model)

    expect(result).toStrictEqual([
      {
        role: "user",
        content: [{ type: "text", text: "run tool" }],
      },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-pending",
            toolName: "bash",
            input: { cmd: "ls" },
            providerExecuted: undefined,
          },
          {
            type: "tool-call",
            toolCallId: "call-running",
            toolName: "read",
            input: { path: "/tmp" },
            providerExecuted: undefined,
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-pending",
            toolName: "bash",
            output: { type: "error-text", value: "[Tool execution was interrupted]" },
          },
          {
            type: "tool-result",
            toolCallId: "call-running",
            toolName: "read",
            output: {
              type: "error-text",
              value:
                "[Tool execution was interrupted]\nThe engine stopped while this tool was running, so its final result is unknown. Its effects may be missing, partial, complete or still in progress. Check the current state before running it again.",
            },
          },
        ],
      },
    ])
  })

  describe("output of a tool interrupted by a crash or by Stop", () => {
    const parcial = (id: string, state: object) => ({
      ...basePart("m-assistant", id),
      type: "tool",
      callID: `call-${id}`,
      tool: "bash",
      state: { input: { command: "./migrar.sh" }, ...state },
    })
    const caida = (output: string) => ({ status: "running", metadata: { output }, time: { start: 0 } })
    const detenida = (output: string) => ({
      status: "error",
      error: "Tool execution aborted",
      metadata: { interrupted: true, output },
      time: { start: 0, end: 1 },
    })
    const terminada = (compacted?: number) => ({
      status: "completed",
      output: "terminada",
      title: "",
      metadata: {},
      time: { start: 0, end: 1, compacted },
    })
    const enviar = async (partes: object[], toolOutputMaxChars?: number) => {
      const result = await MessageV2.toModelMessages(
        [{ info: assistantInfo("m-assistant", "m-user"), parts: partes as SessionV1.Part[] }],
        model,
        { toolOutputMaxChars },
      )
      return result.flatMap((msg) =>
        msg.role === "tool"
          ? msg.content.map((part) => String("output" in part && "value" in part.output && part.output.value))
          : [],
      )
    }

    test("a resumed task keeps its own interrupted helper even without compaction", async () => {
      const marca = (retomado?: string) => ({
        ...basePart("m-assistant", "marca"),
        ...Detenido.marca({ tipo: "respuesta", retomado }),
      })
      const tarea = (datos: object = {}) => ({
        ...parcial("tarea", {
          // Cada relleno mueve el corte a otro byte del carácter.
          ...detenida(""),
          input: { prompt: "informe", subagent_type: "general" },
          metadata: { interrupted: true, sessionId: "ses_propia", parentSessionId: sessionID, ...datos },
        }),
        tool: "task",
      })
      const si = marca("msg_continuar")
      const [aviso] = await enviar([tarea(), si])
      expect(aviso).toContain("Tool execution aborted")
      expect(aviso).toContain("task_id: ses_propia")
      const [avance] = await enviar([tarea({ output: "avance" }), si])
      expect(avance).toContain("avance")
      expect(avance).toContain("task_id: ses_propia")
      const anterior = tarea({ parentSessionId: "ses_anterior" })
      const input = { ...anterior.state.input, task_id: "ses_propia" }
      const parte = { ...anterior, state: { ...anterior.state, input } }
      const copia = await MessageV2.toModelMessages(
        [{ info: assistantInfo("m-assistant", "m-user"), parts: [parte, si] as SessionV1.Part[] }],
        model,
      )
      expect(JSON.stringify(copia)).not.toContain("ses_propia")
      expect(JSON.stringify(copia)).toContain("informe")
      expect(input.task_id).toBe("ses_propia")
      for (const partes of [
        [tarea()],
        [tarea(), marca()],
        [tarea({ parentSessionId: "ses_otra" }), si],
        [tarea({ parentSessionId: undefined }), si],
        [tarea({ sessionId: "ses_x\notra cosa" }), si],
        [tarea({ background: true }), si],
        [tarea({ interrupted: false }), si],
      ])
        expect(await enviar(partes)).toEqual(["Tool execution aborted"])
    })

    test("a copied task result drops only the engine's foreign helper ID before truncation", async () => {
      const { renderOutput } = await import("../../src/tool/task")
      const hija = SessionID.make("ses_hija")
      const texto = 'resultado literal (task_id: ses_hija) y <task id="ses_citada">'
      for (const state of ["completed", "running"] as const) {
        const output = renderOutput({ sessionID: hija, state, text: texto })
        const tarea = (padre?: string, id: string = hija, contenido = output) => ({
          ...parcial("tarea", {
            ...terminada(),
            metadata: { sessionId: id, parentSessionId: padre, background: state === "running" },
            output: contenido,
          }),
          tool: "task",
        })
        const copia = tarea("ses_anterior")
        expect(await enviar([copia])).toEqual([output.replace(' id="ses_hija"', "")])
        expect((await enviar([copia], 26))[0]).not.toContain(hija)
        expect(await enviar([tarea(sessionID)])).toEqual([output])
        expect(await enviar([tarea()])).toEqual([output])
        expect(await enviar([tarea("ses_anterior", "ses_otra")])).toEqual([output])
        expect(await enviar([tarea("ses_anterior", hija, "Cita: " + output)])).toEqual(["Cita: " + output])
      }
    })

    test("a copied task failure preserves the notice and the original error, including quoted IDs", async () => {
      const error = "Subagent failed (task_id: ses_hija): revisa el log (task_id: ses_hija)"
      for (const modelNotice of [undefined, "Aviso del modelo"]) {
        const aviso = modelNotice ? modelNotice + "\n" : ""
        const tarea = (parentSessionId: string, mensaje = error) => ({
          ...parcial("tarea", {
            ...detenida(""),
            metadata: { sessionId: "ses_hija", parentSessionId, modelNotice },
            error: aviso + mensaje,
          }),
          tool: "task",
        })
        expect(await enviar([tarea("ses_anterior")])).toEqual([aviso + "Subagent failed: revisa el log (task_id: ses_hija)"])
        expect(await enviar([tarea(sessionID)])).toEqual([aviso + error])
        expect(await enviar([tarea("ses_anterior", "Cita: " + error)])).toEqual([aviso + "Cita: " + error])
      }
    })

    test("a crash keeps what was printed and says the effects are unknown", async () => {
      const [texto] = await enviar([parcial("a1", caida("tabla clientes lista\n"))])
      expect(texto).toContain("Its effects may be missing, partial, complete or still in progress")
      expect(texto).toContain("Output received before the interruption:\ntabla clientes lista")
    })

    test("uses the same byte limits as a finished output", () => {
      for (const tool of ["bash", "webfetch", "read"])
        expect(MessageV2.topeSalida(tool)).toBe(Truncate.TOPES_HERRAMIENTA[tool]?.maxBytes ?? Truncate.MAX_BYTES)
      expect(Object.keys(Truncate.TOPES_HERRAMIENTA)).toEqual(["bash", "webfetch"])
    })

    for (const [nombre, estado] of [
      ["crash", caida],
      ["Stop", detenida],
    ] as const) {
      test(`${nombre}: respects toolOutputMaxChars like a finished output`, async () => {
        const [texto] = await enviar([parcial("a1", estado("x".repeat(5000)))], 100)
        expect(texto!.match(/x+/g)?.at(-1)).toHaveLength(100)
        expect(texto).toContain("omitted 4900 chars")
      })

      test(`${nombre}: a huge partial output never exceeds the limit of a finished one`, async () => {
        for (const letra of ["x", "界", "😀"]) {
          const [texto] = await enviar([parcial("a1", estado("a" + letra.repeat(1_000_000)))])
          const salida = texto!.split("Output received before the interruption:\n").at(-1)!
          expect(Buffer.from(salida).length).toBeLessThanOrEqual(Truncate.TOPES_HERRAMIENTA.bash!.maxBytes)
          expect(Buffer.from(salida).length).toBeGreaterThan(Truncate.TOPES_HERRAMIENTA.bash!.maxBytes - 40)
          expect(salida.isWellFormed()).toBe(true)
        }
      })

      test(`${nombre}: a preview that already lost its beginning keeps its end, with a single notice`, async () => {
        const tope = Truncate.TOPES_HERRAMIENTA.bash!.maxBytes
        for (const letra of ["x", "界", "😀"])
          for (const relleno of ["", "a", "ab", "abc"]) {
            const vista = preview(letra.repeat(20_000) + relleno + "y".repeat(12_000) + "\nERROR: 界😀 FIN")
            expect(vista).toStartWith("...\n\n")
            const [texto] = await enviar([parcial("a1", estado(vista))])
            const salida = texto!.split("Output received before the interruption:\n").at(-1)!
            expect(salida).toEndWith("\nERROR: 界😀 FIN")
            expect(salida).toStartWith("[Partial tool output truncated]\n" + letra)
            expect(salida.split("truncated]")).toHaveLength(2)
            expect(salida).not.toContain("...")
            expect(salida.isWellFormed()).toBe(true)
            expect(salida).not.toContain("\uFFFD")
            expect(Buffer.byteLength(salida)).toBeLessThanOrEqual(tope)
            expect(Buffer.byteLength(salida)).toBeGreaterThan(tope - 4)
          }
      })

      test(`${nombre}: both limits cut a preview that lost its beginning from the same side`, async () => {
        for (const [letra, chars] of [["x", 29_999], ["x", 100], ["界", 9_990], ["😀", 7_499], ["😀", 50]] as const) {
          const vista = preview(letra.repeat(45_000) + "\nERROR: 界😀 FIN")
          const [texto] = await enviar([parcial("a1", estado(vista))], chars)
          const [aviso, ...queda] = texto!.split("Output received before the interruption:\n").at(-1)!.split("\n")
          expect(aviso).toBe("[Partial tool output truncated]")
          expect(queda.join("\n")).toEndWith("\nERROR: 界😀 FIN")
          expect([...queda.join("\n")].length).toBeLessThanOrEqual(chars)
          expect(Buffer.byteLength([aviso, ...queda].join("\n"))).toBeLessThanOrEqual(30_000)
          expect(texto!.isWellFormed()).toBe(true)
        }
      })

      test(`${nombre}: the toolOutputMaxChars notice counts inside the byte limit`, async () => {
        const tope = Truncate.TOPES_HERRAMIENTA.bash!.maxBytes
        for (const [letra, chars] of [["x", 29_999], ["x", 29_945], ["😀", 7_499], ["😀", 20_000]] as const) {
          const [texto] = await enviar([parcial("a1", estado(letra.repeat(30_000)))], chars)
          const salida = texto!.split("Output received before the interruption:\n").at(-1)!
          const [queda, omitidos] = salida.split("\n[Tool output truncated for compaction: omitted ")
          expect(Buffer.byteLength(salida)).toBeLessThanOrEqual(tope)
          expect(queda!.length + Number.parseInt(omitidos!)).toBe(letra.length * 30_000)
          expect(salida.isWellFormed()).toBe(true)
        }
      })

      test(`${nombre}: never sends half an emoji`, async () => {
        const [porTope] = await enviar([parcial("a1", estado("z".repeat(99) + "😀" + "z".repeat(50)))], 100)
        expect(porTope).toContain("z😀\n[Tool output truncated")
        // La vista previa guardada ya podía venir partida.
        const [yaRota] = await enviar([parcial("a1", estado("\uDE00 hola"))])
        expect(yaRota!.isWellFormed()).toBe(true)
        expect(yaRota).toContain("hola")
      })

      test(`${nombre}: is cleared once pruning has passed it, and only then`, async () => {
        const [vieja, , nueva] = await enviar([
          parcial("a1", estado("PARCIAL-VIEJA")),
          parcial("a2", terminada(5)),
          parcial("a3", estado("PARCIAL-NUEVA")),
        ])
        expect(vieja).toContain("[Old tool result content cleared]")
        expect(vieja).not.toContain("PARCIAL-VIEJA")
        expect(nueva).toContain("PARCIAL-NUEVA")
        const [sinPodar] = await enviar([parcial("a1", estado("PARCIAL-VIEJA")), parcial("a2", terminada())])
        expect(sinPodar).toContain("PARCIAL-VIEJA")
      })
    }
  })

  test("drops the empty assistant left when the engine stopped before saving its text", async () => {
    const vacio = (id: string, parts: object[]) => ({
      info: assistantInfo(id, "m-user"),
      parts: parts.map((part, i) => ({ ...basePart(id, `${id}-${i}`), ...part })) as SessionV1.Part[],
    })
    const user = (id: string, text: string) => ({
      info: userInfo(id),
      parts: [{ ...basePart(id, `${id}-0`), type: "text", text }] as SessionV1.Part[],
    })

    expect(
      await MessageV2.toModelMessages(
        [
          user("m-user", "uno"),
          vacio("m-texto", [{ type: "step-start" }, { type: "text", text: "" }]),
          vacio("m-razon", [{ type: "step-start" }, { type: "reasoning", text: "", time: { start: 0 } }]),
          user("m-user-2", "dos"),
          vacio("m-firma", [
            {
              type: "reasoning",
              text: "",
              time: { start: 0 },
              metadata: { anthropic: { redactedData: "opaco" } },
            },
          ]),
        ],
        model,
      ),
    ).toMatchObject([
      { role: "user", content: [{ type: "text", text: "uno" }] },
      { role: "user", content: [{ type: "text", text: "dos" }] },
      { role: "assistant", content: [{ type: "reasoning", text: "" }] },
    ])
  })

  test("substitutes space for empty text between signed reasoning blocks", async () => {
    // Reproduces the bug pattern: [reasoning(sig), text(""), reasoning(sig), text(full)]
    const assistantID = "m-assistant"
    const input: SessionV1.WithParts[] = [
      {
        info: assistantInfo(assistantID, "m-parent"),
        parts: [
          { ...basePart(assistantID, "p1"), type: "step-start" },
          {
            ...basePart(assistantID, "p2"),
            type: "reasoning",
            text: "thinking-one",
            metadata: { anthropic: { signature: "sig1" } },
          },
          { ...basePart(assistantID, "p3"), type: "text", text: "" },
          { ...basePart(assistantID, "p4"), type: "step-start" },
          {
            ...basePart(assistantID, "p5"),
            type: "reasoning",
            text: "thinking-two",
            metadata: { anthropic: { signature: "sig2" } },
          },
          { ...basePart(assistantID, "p6"), type: "text", text: "the answer" },
        ] as SessionV1.Part[],
      },
    ]

    const result = await MessageV2.toModelMessages(input, model)

    // step-start splits into two assistant messages; SDK's groupIntoBlocks merges them later
    expect(result).toHaveLength(2)
    expect((result[0].content as any[]).find((p) => p.type === "text").text).toBe(" ")
    expect((result[1].content as any[]).find((p) => p.type === "text").text).toBe("the answer")
  })

  test("leaves empty text alone when reasoning signature is under 'bedrock' namespace", async () => {
    // Bedrock signed reasoning is preserved as reasoning metadata, but unlike the
    // direct Anthropic path we do not preserve empty text separators for Bedrock.
    const assistantID = "m-assistant-bedrock"
    const input: SessionV1.WithParts[] = [
      {
        info: assistantInfo(assistantID, "m-parent"),
        parts: [
          {
            ...basePart(assistantID, "p1"),
            type: "reasoning",
            text: "thinking-bedrock",
            metadata: { bedrock: { signature: "bedrock-sig" } },
          },
          { ...basePart(assistantID, "p2"), type: "text", text: "" },
          { ...basePart(assistantID, "p3"), type: "text", text: "answer" },
        ] as SessionV1.Part[],
      },
    ]

    const result = await MessageV2.toModelMessages(input, model)

    expect(result).toHaveLength(1)
    const texts = (result[0].content as any[]).filter((p) => p.type === "text")
    expect(texts.map((t) => t.text)).toStrictEqual(["", "answer"])
  })

  test("leaves empty text alone when reasoning has no Anthropic signature", async () => {
    // Non-Anthropic providers' reasoning doesn't position-validate, so empty text
    // should be filtered normally rather than substituted.
    const assistantID = "m-assistant-unsigned"
    const input: SessionV1.WithParts[] = [
      {
        info: assistantInfo(assistantID, "m-parent"),
        parts: [
          { ...basePart(assistantID, "p1"), type: "reasoning", text: "thinking" },
          { ...basePart(assistantID, "p2"), type: "text", text: "" },
          { ...basePart(assistantID, "p3"), type: "text", text: "answer" },
        ] as SessionV1.Part[],
      },
    ]

    const result = await MessageV2.toModelMessages(input, model)

    expect(result).toHaveLength(1)
    const texts = (result[0].content as any[]).filter((p) => p.type === "text")
    expect(texts.map((t) => t.text)).toStrictEqual(["", "answer"])
  })

  test("leaves empty text alone in assistant messages without reasoning", async () => {
    const assistantID = "m-assistant-no-reasoning"
    const input: SessionV1.WithParts[] = [
      {
        info: assistantInfo(assistantID, "m-parent"),
        parts: [
          { ...basePart(assistantID, "p1"), type: "text", text: "" },
          { ...basePart(assistantID, "p2"), type: "text", text: "hello" },
        ] as SessionV1.Part[],
      },
    ]

    const result = await MessageV2.toModelMessages(input, model)

    expect(result).toHaveLength(1)
    const texts = (result[0].content as any[]).filter((p) => p.type === "text")
    expect(texts.map((t) => t.text)).toStrictEqual(["", "hello"])
  })
})

describe("session.message-v2.fromError", () => {
  test("serializes context_length_exceeded as ContextOverflowError", () => {
    const input = {
      type: "error",
      error: {
        code: "context_length_exceeded",
      },
    }
    const result = MessageV2.fromError(input, { providerID })

    expect(result).toStrictEqual({
      name: "ContextOverflowError",
      data: {
        message: "Input exceeds context window of this model",
        responseBody: JSON.stringify(input),
      },
    })
  })

  test("serializes response error codes", () => {
    const cases = [
      {
        code: "insufficient_quota",
        message: "Quota exceeded. Check your plan and billing details.",
      },
      {
        code: "usage_not_included",
        message: "To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.",
      },
      {
        code: "invalid_prompt",
        message: "Invalid prompt from test",
      },
    ]

    cases.forEach((item) => {
      const input = {
        type: "error",
        error: {
          code: item.code,
          message: item.code === "invalid_prompt" ? item.message : undefined,
        },
      }
      const result = MessageV2.fromError(input, { providerID })

      expect(result).toStrictEqual({
        name: "APIError",
        data: {
          message: item.message,
          isRetryable: false,
          responseBody: JSON.stringify(input),
        },
      })
    })
  })

  test("serializes OpenAI response server_error stream chunks as retryable APIError", () => {
    const body = {
      type: "error",
      sequence_number: 2,
      error: {
        type: "server_error",
        code: "server_error",
        message:
          "An error occurred while processing your request. You can retry your request, or contact us through our help center at help.openai.com if the error persists. Please include the request ID req_77eccd008d984bf6bf82d1b2c2b68715 in your message.",
        param: null,
      },
    }
    const result = MessageV2.fromError({ message: JSON.stringify(body) }, { providerID })

    expect(result).toStrictEqual({
      name: "APIError",
      data: {
        message: body.error.message,
        isRetryable: true,
        responseBody: JSON.stringify(body),
      },
    })
  })

  test("detects context overflow from APICallError provider messages", () => {
    const cases = [
      "prompt is too long: 213462 tokens > 200000 maximum",
      "Your input exceeds the context window of this model",
      "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)",
      "tokens in request more than max tokens allowed",
      "Please reduce the length of the messages or completion",
      "400 status code (no body)",
      "413 status code (no body)",
    ]

    cases.forEach((message) => {
      const error = new APICallError({
        message,
        url: "https://example.com",
        requestBodyValues: {},
        statusCode: 400,
        responseHeaders: { "content-type": "application/json" },
        isRetryable: false,
      })
      const result = MessageV2.fromError(error, { providerID })
      expect(SessionV1.ContextOverflowError.isInstance(result)).toBe(true)
    })
  })

  test("detects context overflow from context_length_exceeded code in response body", () => {
    const error = new APICallError({
      message: "Request failed",
      url: "https://example.com",
      requestBodyValues: {},
      statusCode: 422,
      responseHeaders: { "content-type": "application/json" },
      responseBody: JSON.stringify({
        error: {
          message: "Some message",
          type: "invalid_request_error",
          code: "context_length_exceeded",
        },
      }),
      isRetryable: false,
    })
    const result = MessageV2.fromError(error, { providerID })
    expect(SessionV1.ContextOverflowError.isInstance(result)).toBe(true)
  })

  test("does not classify 429 no body as context overflow", () => {
    const result = MessageV2.fromError(
      new APICallError({
        message: "429 status code (no body)",
        url: "https://example.com",
        requestBodyValues: {},
        statusCode: 429,
        responseHeaders: { "content-type": "application/json" },
        isRetryable: false,
      }),
      { providerID },
    )
    expect(SessionV1.ContextOverflowError.isInstance(result)).toBe(false)
    expect(SessionV1.APIError.isInstance(result)).toBe(true)
  })

  test("serializes unknown inputs", () => {
    const result = MessageV2.fromError(123, { providerID })

    expect(result).toStrictEqual({
      name: "UnknownError",
      data: {
        message: "123",
      },
    })
  })

  test("serializes tagged errors with their message", () => {
    const result = MessageV2.fromError(new Question.RejectedError(), { providerID })

    expect(result).toStrictEqual({
      name: "UnknownError",
      data: {
        message: "The user dismissed this question",
      },
    })
  })

  test("classifies ZlibError from fetch as retryable APIError", () => {
    const zlibError = new Error(
      'ZlibError fetching "https://opencode.cloudflare.dev/anthropic/messages". For more information, pass `verbose: true` in the second argument to fetch()',
    )
    ;(zlibError as any).code = "ZlibError"
    ;(zlibError as any).errno = 0
    ;(zlibError as any).path = ""

    const result = MessageV2.fromError(zlibError, { providerID })

    expect(SessionV1.APIError.isInstance(result)).toBe(true)
    expect((result as SessionV1.APIError).data.isRetryable).toBe(true)
    expect((result as SessionV1.APIError).data.message).toInclude("decompression")
  })

  test("classifies ZlibError as AbortedError when abort context is provided", () => {
    const zlibError = new Error(
      'ZlibError fetching "https://opencode.cloudflare.dev/anthropic/messages". For more information, pass `verbose: true` in the second argument to fetch()',
    )
    ;(zlibError as any).code = "ZlibError"
    ;(zlibError as any).errno = 0

    const result = MessageV2.fromError(zlibError, { providerID, aborted: true })

    expect(result.name).toBe("MessageAbortedError")
  })
})

describe("session.message-v2.latest", () => {
  const TAIL_USER = MessageID.make("msg_001")
  const OVERFLOW_ASSISTANT = MessageID.make("msg_002")
  const COMPACTION_USER = MessageID.make("msg_003")
  const SUMMARY_ASSISTANT = MessageID.make("msg_004")
  const CONTINUE_USER = MessageID.make("msg_005")
  const NEW_COMPACTION_USER = MessageID.make("msg_006")

  const tailUser: SessionV1.WithParts = {
    info: userInfo(TAIL_USER),
    parts: [{ ...basePart(TAIL_USER, "p1"), type: "text", text: "original prompt" }] as SessionV1.Part[],
  }

  const overflowAssistant: SessionV1.WithParts = {
    info: {
      ...assistantInfo(OVERFLOW_ASSISTANT, TAIL_USER),
      finish: "tool-calls",
      tokens: { input: 280_000, output: 200, reasoning: 0, cache: { read: 0, write: 0 }, total: 280_200 },
    } as SessionV1.Assistant,
    parts: [],
  }

  const compactionUser: SessionV1.WithParts = {
    info: userInfo(COMPACTION_USER),
    parts: [
      {
        ...basePart(COMPACTION_USER, "p1"),
        type: "compaction",
        auto: true,
        tail_start_id: TAIL_USER,
      },
    ] as SessionV1.Part[],
  }

  const summaryAssistant: SessionV1.WithParts = {
    info: {
      ...assistantInfo(SUMMARY_ASSISTANT, COMPACTION_USER),
      summary: true,
      finish: "stop",
      tokens: { input: 150_000, output: 1_500, reasoning: 0, cache: { read: 0, write: 0 }, total: 151_500 },
    } as SessionV1.Assistant,
    parts: [{ ...basePart(SUMMARY_ASSISTANT, "p1"), type: "text", text: "## Objective" }] as SessionV1.Part[],
  }

  const continueUser: SessionV1.WithParts = {
    info: userInfo(CONTINUE_USER),
    parts: [
      {
        ...basePart(CONTINUE_USER, "p1"),
        type: "text",
        text: "Continue if you have next steps...",
        synthetic: true,
        metadata: { compaction_continue: true },
      },
    ] as SessionV1.Part[],
  }

  test("selects latest messages by creation time when IDs are nonmonotonic", () => {
    const oldUser = { ...userInfo("msg_z_user"), time: { created: 100 } }
    const newUser = { ...userInfo("msg_a_user"), time: { created: 200 } }
    const oldAssistant = {
      ...assistantInfo("msg_z_assistant", oldUser.id),
      time: { created: 300 },
      finish: "stop",
    } as SessionV1.Assistant
    const newAssistant = {
      ...assistantInfo("msg_a_assistant", newUser.id),
      time: { created: 400 },
      finish: "stop",
    } as SessionV1.Assistant

    const state = MessageV2.latest([
      { info: newAssistant, parts: [] },
      { info: oldUser, parts: [] },
      { info: oldAssistant, parts: [] },
      { info: newUser, parts: [] },
    ])

    expect(state.user?.id).toBe(newUser.id)
    expect(state.assistant?.id).toBe(newAssistant.id)
    expect(state.finished?.id).toBe(newAssistant.id)
  })

  test("uses ID as a deterministic tie-breaker for equal creation times", () => {
    const lower = { ...userInfo("msg_a_user"), time: { created: 100 } }
    const higher = { ...userInfo("msg_z_user"), time: { created: 100 } }

    const state = MessageV2.latest([
      { info: higher, parts: [] },
      { info: lower, parts: [] },
    ])

    expect(state.user?.id).toBe(higher.id)
  })

  // Regression for double auto-compaction. The reorder in filterCompacted
  // (#27145) returns [compaction-user, summary, ...tail..., continue-user],
  // so picking lastFinished by array position landed on the pre-compaction
  // overflow assistant and bypassed the `summary !== true` overflow guard
  // in SessionPrompt.runLoop, firing a second compaction.create immediately.
  test("finished is the chronologically-latest finished assistant, not the array-latest", () => {
    const filtered = MessageV2.filterCompacted([
      continueUser,
      summaryAssistant,
      compactionUser,
      overflowAssistant,
      tailUser,
    ])

    const state = MessageV2.latest(filtered)

    expect(state.finished?.id).toBe(SUMMARY_ASSISTANT)
    expect(state.finished?.summary).toBe(true)
    expect(state.user?.id).toBe(CONTINUE_USER)
    expect(state.tasks).toEqual([])
  })

  test("a fresh compaction-user newer than the latest summary surfaces in tasks", () => {
    const newCompactionUser: SessionV1.WithParts = {
      info: userInfo(NEW_COMPACTION_USER),
      parts: [
        {
          ...basePart(NEW_COMPACTION_USER, "p1"),
          type: "compaction",
          auto: true,
        },
      ] as SessionV1.Part[],
    }

    const state = MessageV2.latest([
      tailUser,
      overflowAssistant,
      compactionUser,
      summaryAssistant,
      continueUser,
      newCompactionUser,
    ])

    expect(state.finished?.id).toBe(SUMMARY_ASSISTANT)
    expect(state.user?.id).toBe(NEW_COMPACTION_USER)
    expect(state.tasks).toHaveLength(1)
    expect(state.tasks[0]).toMatchObject({ type: "compaction", auto: true })
  })

  test("selects compaction and subtask work after the finished boundary by creation time", () => {
    const finished = {
      ...assistantInfo("msg_z_finished", "msg_parent"),
      time: { created: 200 },
      finish: "stop",
    } as SessionV1.Assistant
    const oldTask: SessionV1.WithParts = {
      info: { ...userInfo("msg_z_old"), time: { created: 100 } },
      parts: [{ ...basePart("msg_z_old", "old"), type: "compaction", auto: true }] as SessionV1.Part[],
    }
    const newTask: SessionV1.WithParts = {
      info: { ...userInfo("msg_a_new"), time: { created: 300 } },
      parts: [
        {
          ...basePart("msg_a_new", "new"),
          type: "subtask",
          prompt: "inspect",
          description: "inspect ordering",
          agent: "general",
        },
      ] as SessionV1.Part[],
    }

    const state = MessageV2.latest([newTask, { info: finished, parts: [] }, oldTask])

    expect(state.tasks).toHaveLength(1)
    expect(state.tasks[0]).toMatchObject({ type: "subtask", prompt: "inspect" })
  })
})

describe("V28: argumentos de sesión inyectados en bgshell", () => {
  test.each(["bgshell_start", "bgshell_stop", "mcp_call"])(
    "%s conserva la llamada real sin presentar el argumento interno al modelo",
    async (tool) => {
      const args = {
        id: "bg_test",
        command: "python -m http.server 8133",
        cwd: "/project",
        lazunox_session: "ses_injected",
      }
      const input = tool === "mcp_call" ? { tool: "bgshell_start", arguments: args } : args
      const messages: SessionV1.WithParts[] = [
        {
          info: assistantInfo("m-assistant", "m-user"),
          parts: [
            {
              ...basePart("m-assistant", "p"),
              type: "tool",
              tool,
              callID: "call-bg",
              state: { status: "completed", input, output: "ok", title: "", metadata: {}, time: { start: 0, end: 1 } },
            },
          ] as SessionV1.Part[],
        },
      ]
      const result = JSON.stringify(await MessageV2.toModelMessages(messages, model))
      expect(result).not.toContain("lazunox_session")
      expect(result).not.toContain("ses_injected")
      expect(result).toContain("python -m http.server 8133")
      expect(args.lazunox_session).toBe("ses_injected")
    },
  )
})
