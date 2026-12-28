import { SessionReminders } from "./reminders"
import { Todo } from "./todo"
import { completeWrittenTask, escriturasOcultas, TAREA_COMPLETADA, writtenFiles } from "./todo-files"
import { Agent } from "@/agent/agent"
import { conGanchoDeFallo } from "./ganchos-fallo"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { MCP } from "@/mcp"
import {
  McpInvocar,
  MAX_MCP_RESOURCE_BLOB_BYTES,
  SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES,
  base64Size,
  formatBytes,
} from "@/mcp/invocar"
import { McpCatalog } from "@/mcp/catalog"
import { PermisoCapas } from "@/permission/capas"
import { Permission } from "@/permission"
import { Tool } from "@/tool/tool"
import { ToolJsonSchema } from "@/tool/json-schema"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { ToolSearch } from "@/tool/tool-search"

import { Plugin } from "@/plugin"
import type { TaskPromptOps } from "@/tool/task"
import { type Tool as AITool, tool, jsonSchema, type ToolExecutionOptions, asSchema } from "ai"
import { Effect, Option } from "effect"
import path from "path"
import { Instruction } from "./instruction"
import { InstanceState } from "@/effect/instance-state"
import { rutasDePatch } from "./reglas-ruta"
import { MessageV2 } from "./message-v2"
import { Session } from "./session"
import { SessionProcessor } from "./processor"
import { PartID } from "./schema"
import { EffectBridge } from "@/effect/bridge"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { isRecord } from "@/util/record"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { marcaModoPlan } from "./plan-modo"
import { metadatosGuardados, resultadoParaElModelo } from "./sanitizar-partes"
import { activo as candadoActivo, conCandado, esSoloLectura, mcpSoloLectura, recordarMcp } from "./paralelismo"
import { activa as repararActiva, repararEntrada } from "@/tool/reparar-entrada"
import { Politica } from "@/permission/politica"

const MCP_RESOURCE_TOOLS = {
  list: "list_mcp_resources",
  listTemplates: "list_mcp_resource_templates",
  read: "read_mcp_resource",
} as const

export const resolve = Effect.fn("SessionTools.resolve")(function* (input: {
  agent: Agent.Info
  model: Provider.Model
  session: Session.Info
  processor: Pick<
    SessionProcessor.Handle,
    "message" | "updateToolCall" | "completeToolCall" | "alGuardarSalida" | "alEjecutar" | "vigencia"
  >
  bypassAgentCheck: boolean
  messages: SessionV1.WithParts[]
  promptOps: TaskPromptOps
  /** `tools` del último mensaje del usuario: `false` oculta una herramienta (también a tool_search/mcp_call). */
  userTools?: Record<string, boolean>
  /** Historial guardado, de lo más nuevo a lo más viejo. Solo se lee si un resumen pudo ocultar parte de una tarea. */
  historial?: (hasta: (m: SessionV1.WithParts) => boolean) => Effect.Effect<SessionV1.WithParts[]>
}) {
  const tools: Record<string, AITool> = {}
  const run = yield* EffectBridge.make()
  const plugin = yield* Plugin.Service
  const permission = yield* Permission.Service
  const registry = yield* ToolRegistry.Service
  const mcp = yield* MCP.Service
  const truncate = yield* Truncate.Service
  const flags = yield* RuntimeFlags.Service
  // Lazunox (4D): opcional para no exigirlo a quien arma esta capa sin instrucciones.
  const instruction = Option.getOrUndefined(yield* Effect.serviceOption(Instruction.Service))
  // También se usa este resolvedor fuera del bucle de sesión, sin servicio de plan.
  const todos = Option.getOrUndefined(yield* Effect.serviceOption(Todo.Service))

  // Lazunox (4D): tras editar un archivo se adjuntan las reglas por ruta que le corresponden (una vez por turno, con tope).
  const conReglas = Effect.fnUntraced(function* <T extends { output: string }>(
    id: string,
    args: Record<string, unknown>,
    ctx: Tool.Context,
    result: T,
  ) {
    if (!instruction || (id !== "edit" && id !== "write" && id !== "apply_patch" && id !== "cuaderno_editar"))
      return result
    const dir = yield* InstanceState.directory
    const archivos =
      id === "apply_patch"
        ? typeof args.patchText === "string"
          ? rutasDePatch(args.patchText)
          : []
        : typeof args.filePath === "string"
          ? [args.filePath]
          : []
    const adjuntas: { filepath: string; content: string }[] = []
    for (const archivo of archivos) {
      const abs = path.isAbsolute(archivo) ? archivo : path.resolve(dir, archivo)
      adjuntas.push(
        ...(yield* instruction
          .reglas(ctx.messages, abs, ctx.messageID)
          .pipe(Effect.orElseSucceed(() => [] as { filepath: string; content: string }[]))),
      )
    }
    if (adjuntas.length === 0) return result
    const previa: unknown = (result as { metadata?: unknown }).metadata
    const meta: Record<string, unknown> = isRecord(previa) ? previa : {}
    return {
      ...result,
      output: `${result.output}\n\n<system-reminder>\n${adjuntas.map((item) => item.content).join("\n\n")}\n</system-reminder>`,
      metadata: {
        ...meta,
        loaded: adjuntas.map((item) => item.filepath),
        reglasBytes: adjuntas.reduce((a, b) => a + Buffer.byteLength(b.content, "utf-8"), 0),
        reglasN: adjuntas.length,
      },
    }
  })

  const efectivoDeLlamada = () => {
    const e = Permission.efectivo({
      agent: input.agent,
      session: input.session,
      // Lazunox (2C): en modo plan las reglas de `edit` del agente van al FINAL: un `* allow` de la sesión (modo «sin preguntar»)
      // no puede abrir la edición fuera del archivo del plan.
      cola:
        flags.lazunoxPlan && input.agent.name === "plan"
          ? [input.agent.permission.filter((rule) => rule.permission === "edit")]
          : [],
    })
    return { ruleset: e.ruleset, efectivo: e }
  }

  const context = (args: Record<string, unknown>, options: ToolExecutionOptions): Tool.Context => ({
    sessionID: input.session.id,
    abort: options.abortSignal!,
    messageID: input.processor.message.id,
    callID: options.toolCallId,
    extra: {
      model: input.model,
      bypassAgentCheck: input.bypassAgentCheck,
      promptOps: input.promptOps,
      turno: input.processor.message.parentID,
      // Lazunox (2C): en modo plan (agente plan o ayudante lanzado desde él) el shell solo puede leer.
      // Lazunox (3C): el `revisor` también, siempre (no depende de LAZUNOX_PLAN): su shell solo lee, sin redirecciones ni opciones que escriban.
      soloLectura:
        input.agent.name === "revisor" ||
        (flags.lazunoxPlan && (input.agent.name === "plan" || marcaModoPlan(input.session.permission))),
    },
    agent: input.agent.name,
    messages: input.messages,
    lecturaPermitida: (patron) => PermisoCapas.decidir(efectivoDeLlamada().efectivo, "read", patron).action === "allow",
    metadata: (val) =>
      input.processor.updateToolCall(options.toolCallId, (match) => {
        if (!["running", "pending"].includes(match.state.status)) return match
        return {
          ...match,
          state: {
            title: val.title,
            metadata: val.metadata,
            status: "running",
            input: args,
            time: match.state.status === "running" ? match.state.time : { start: Date.now() },
          },
        }
      }),
    // Code Mode copia este contexto para una celda que puede sobrevivir al paso. Seguir su señal propia.
    // Si alguien extrae ask del contexto, se conserva la señal original de la llamada.
    ask(req) {
      return permission
        .ask({
          ...req,
          // Lazunox (H4): el motor (no la herramienta) dice qué agente pide el permiso; lo lee `rutas-protegidas`.
          // Lazunox (7.5): el comando que se muestra en la petición de permiso sale sin secretos (los patrones no cambian).
          metadata: { ...metadatosGuardados(req.metadata), lazunox_agente: input.agent.name },
          sessionID: input.session.id,
          tool: { messageID: input.processor.message.id, callID: options.toolCallId },
          // Lazunox (B1): UNA función arma las reglas (`Permission.efectivo`); con LAZUNOX_PERMISOS_CAPAS apagada es el mismo `merge` de siempre.
          ...efectivoDeLlamada(),
        }, this?.abort ?? options.abortSignal)
        .pipe(Effect.orDie)
    },
  })

  for (const item of yield* registry.tools({
    modelID: ModelV2.ID.make(input.model.api.id),
    providerID: input.model.providerID,
    agent: input.agent,
    permission: input.session.permission,
  })) {
    if (item.id === "cambiar_modelo" && input.session.parentID) continue
    const schema = ProviderTransform.schema(input.model, ToolJsonSchema.fromTool(item))
    tools[item.id] = tool({
      description: item.description,
      inputSchema: jsonSchema(schema),
      execute(args, options) {
        return run.promise(
          Effect.gen(function* () {
            const ctx = context(args, options)
            const alGuardar = input.processor.alGuardarSalida
            if (item.id === "task_wait" && alGuardar) ctx.alGuardarSalida = (confirmar) => alGuardar(options.toolCallId, confirmar)
            // PreToolUse puede reemplazar los argumentos en el mismo objeto después de emitir la llamada.
            const plan = item.id === "todowrite" ? JSON.stringify(args) : undefined
            yield* plugin.trigger(
              "tool.execute.before",
              { tool: item.id, sessionID: ctx.sessionID, callID: ctx.callID },
              { args },
            )
            if (plan !== undefined && plan !== JSON.stringify(args) && ctx.extra) ctx.extra.planModificado = true
            const result = yield* Effect.gen(function* () {
              return yield* conReglas(item.id, args as Record<string, unknown>, ctx, yield* item.execute(args, ctx))
            }).pipe(
              conGanchoDeFallo(plugin, { tool: item.id, sessionID: ctx.sessionID, callID: ctx.callID ?? "", args }),
            )
            const output = {
              ...result,
              attachments: result.attachments?.map((attachment) => ({
                ...attachment,
                id: PartID.ascending(),
                sessionID: ctx.sessionID,
                messageID: input.processor.message.id,
              })),
            }
            yield* plugin.trigger(
              "tool.execute.after",
              { tool: item.id, sessionID: ctx.sessionID, callID: ctx.callID, args },
              output,
            )
            // Aquí solo se confirma un avance real. Para sugerirlo hay que esperar al resto del lote.
            const files = writtenFiles(item.id, args, output.metadata)
            if (
              todos &&
              files.length &&
              !options.abortSignal?.aborted &&
              SessionReminders.tracksTodos(input.session, input.agent.name) &&
              SessionReminders.avisaResultado(item.id, output.metadata)
            ) {
              const hasta = escriturasOcultas(yield* todos.get(ctx.sessionID), files, ctx.messages)
              const guardado = hasta && input.historial ? yield* input.historial(hasta) : []
              const visibles = new Set(ctx.messages.map((m) => m.info.id))
              const ocultos = guardado
                .filter((m) => !visibles.has(m.info.id) && m.info.id !== ctx.messageID)
                .toReversed()
              // La lista se vuelve a leer: otra llamada del lote pudo cambiarla mientras se leía el historial.
              const completed = completeWrittenTask(yield* todos.get(ctx.sessionID), files, [
                ...ocultos,
                ...ctx.messages,
              ])
              if (completed) {
                yield* todos.update({
                  sessionID: ctx.sessionID,
                  turno: input.processor.message.parentID,
                  todos: completed.todos,
                })
                output.metadata = {
                  ...output.metadata,
                  [SessionReminders.AVANCE_AUTOMATICO]: true,
                  [TAREA_COMPLETADA]: completed.completada,
                }
                output.output += `\n\n${completed.notice}`
              }
            }
            if (options.abortSignal?.aborted) {
              yield* input.processor.completeToolCall(options.toolCallId, output)
            }
            return output
          }),
        )
      },
    })
  }

  const hasMcpResourceServer = Object.values(yield* mcp.clients()).some(
    (client) => !!client.getServerCapabilities()?.resources,
  )
  if (hasMcpResourceServer) {
    tools[MCP_RESOURCE_TOOLS.list] = tool({
      description:
        "Lists resources provided by connected MCP servers. Resources provide context such as files, database schemas, or application-specific information.",
      inputSchema: jsonSchema(
        ProviderTransform.schema(input.model, {
          type: "object",
          properties: {
            server: {
              type: "string",
              description: "Optional MCP server name. When omitted, lists resources from every connected server.",
            },
          },
          additionalProperties: false,
        }),
      ),
      execute(args, opts) {
        return run.promise(
          Effect.gen(function* () {
            const parsed = parseListMcpResourcesArgs(args)
            const ctx = context(toRecord(args), opts)
            const clients = yield* mcp.clients()
            const resourceServers = Object.entries(clients)
              .filter((entry) => !!entry[1].getServerCapabilities()?.resources)
              .map((entry) => entry[0])
              .sort((a, b) => a.localeCompare(b))
            if (parsed.server && !resourceServers.includes(parsed.server)) {
              throw new Error(
                resourceServers.length === 0
                  ? `MCP server "${parsed.server}" does not support resources`
                  : `MCP server "${parsed.server}" does not support resources. Available resource servers: ${resourceServers.join(", ")}`,
              )
            }
            const permissionPatterns = parsed.server
              ? [`mcp:${parsed.server}:*`]
              : resourceServers.map((server) => `mcp:${server}:*`)
            yield* plugin.trigger(
              "tool.execute.before",
              { tool: MCP_RESOURCE_TOOLS.list, sessionID: ctx.sessionID, callID: opts.toolCallId },
              { args },
            )
            yield* ctx.ask({
              permission: "read",
              metadata: parsed.server ? { server: parsed.server } : {},
              patterns: permissionPatterns,
              always: permissionPatterns,
            })

            const resources = Object.values(yield* mcp.resources(parsed.server))
            const filtered = resources
              .filter((resource) => !parsed.server || resource.client === parsed.server)
              .toSorted((a, b) =>
                (a.client + "\u0000" + a.name + "\u0000" + a.uri).localeCompare(
                  b.client + "\u0000" + b.name + "\u0000" + b.uri,
                ),
              )
            const content = JSON.stringify({ resources: filtered.map(formatMcpResource) }, null, 2)
            const truncated = yield* truncate.output(content, {}, input.agent)
            const output = {
              title: parsed.server ? `MCP resources: ${parsed.server}` : "MCP resources",
              metadata: {
                count: filtered.length,
                servers: resourceServers,
                ...(parsed.server ? { server: parsed.server } : {}),
                truncated: truncated.truncated,
                ...(truncated.truncated && { outputPath: truncated.outputPath }),
              },
              output: truncated.content,
            }
            yield* plugin.trigger(
              "tool.execute.after",
              { tool: MCP_RESOURCE_TOOLS.list, sessionID: ctx.sessionID, callID: opts.toolCallId, args },
              output,
            )
            if (opts.abortSignal?.aborted) {
              yield* input.processor.completeToolCall(opts.toolCallId, output)
            }
            return output
          }),
        )
      },
    })

    tools[MCP_RESOURCE_TOOLS.listTemplates] = tool({
      description:
        "Lists resource templates provided by connected MCP servers. Resource templates are parameterized resources that can be read after filling in their URI template.",
      inputSchema: jsonSchema(
        ProviderTransform.schema(input.model, {
          type: "object",
          properties: {
            server: {
              type: "string",
              description:
                "Optional MCP server name. When omitted, lists resource templates from every connected server.",
            },
          },
          additionalProperties: false,
        }),
      ),
      execute(args, opts) {
        return run.promise(
          Effect.gen(function* () {
            const parsed = parseListMcpResourcesArgs(args)
            const ctx = context(toRecord(args), opts)
            const clients = yield* mcp.clients()
            const resourceServers = Object.entries(clients)
              .filter((entry) => !!entry[1].getServerCapabilities()?.resources)
              .map((entry) => entry[0])
              .sort((a, b) => a.localeCompare(b))
            if (parsed.server && !resourceServers.includes(parsed.server)) {
              throw new Error(
                resourceServers.length === 0
                  ? `MCP server "${parsed.server}" does not support resources`
                  : `MCP server "${parsed.server}" does not support resources. Available resource servers: ${resourceServers.join(", ")}`,
              )
            }
            const permissionPatterns = parsed.server
              ? [`mcp:${parsed.server}:*`]
              : resourceServers.map((server) => `mcp:${server}:*`)
            yield* plugin.trigger(
              "tool.execute.before",
              { tool: MCP_RESOURCE_TOOLS.listTemplates, sessionID: ctx.sessionID, callID: opts.toolCallId },
              { args },
            )
            yield* ctx.ask({
              permission: "read",
              metadata: parsed.server ? { server: parsed.server } : {},
              patterns: permissionPatterns,
              always: permissionPatterns,
            })

            const templates = Object.values(yield* mcp.resourceTemplates(parsed.server))
            const filtered = templates
              .filter((template) => !parsed.server || template.client === parsed.server)
              .toSorted((a, b) =>
                (a.client + "\u0000" + a.name + "\u0000" + a.uriTemplate).localeCompare(
                  b.client + "\u0000" + b.name + "\u0000" + b.uriTemplate,
                ),
              )
            const content = JSON.stringify({ resourceTemplates: filtered.map(formatMcpResourceTemplate) }, null, 2)
            const truncated = yield* truncate.output(content, {}, input.agent)
            const output = {
              title: parsed.server ? `MCP resource templates: ${parsed.server}` : "MCP resource templates",
              metadata: {
                count: filtered.length,
                servers: resourceServers,
                ...(parsed.server ? { server: parsed.server } : {}),
                truncated: truncated.truncated,
                ...(truncated.truncated && { outputPath: truncated.outputPath }),
              },
              output: truncated.content,
            }
            yield* plugin.trigger(
              "tool.execute.after",
              { tool: MCP_RESOURCE_TOOLS.listTemplates, sessionID: ctx.sessionID, callID: opts.toolCallId, args },
              output,
            )
            if (opts.abortSignal?.aborted) {
              yield* input.processor.completeToolCall(opts.toolCallId, output)
            }
            return output
          }),
        )
      },
    })

    tools[MCP_RESOURCE_TOOLS.read] = tool({
      description:
        "Read a specific resource from an MCP server using the server name and resource URI. The URI is an MCP identifier and does not need to be a file URL.",
      inputSchema: jsonSchema(
        ProviderTransform.schema(input.model, {
          type: "object",
          properties: {
            server: {
              type: "string",
              description: "MCP server name exactly as returned by list_mcp_resources.",
            },
            uri: {
              type: "string",
              description: "Resource URI to read. Use the exact URI string returned by list_mcp_resources.",
            },
          },
          required: ["server", "uri"],
          additionalProperties: false,
        }),
      ),
      execute(args, opts) {
        return run.promise(
          Effect.gen(function* () {
            const parsed = parseReadMcpResourceArgs(args)
            const ctx = context(toRecord(args), opts)
            const clients = yield* mcp.clients()
            const client = clients[parsed.server]
            if (!client) {
              throw new Error(`MCP server "${parsed.server}" is not connected`)
            }
            if (!client.getServerCapabilities()?.resources) {
              throw new Error(`MCP server "${parsed.server}" does not support resources`)
            }
            yield* plugin.trigger(
              "tool.execute.before",
              { tool: MCP_RESOURCE_TOOLS.read, sessionID: ctx.sessionID, callID: opts.toolCallId },
              { args },
            )
            yield* ctx.ask({
              permission: "read",
              metadata: { server: parsed.server, uri: parsed.uri },
              patterns: [`mcp:${parsed.server}:${parsed.uri}`],
              always: [`mcp:${parsed.server}:*`],
            })

            const content = yield* mcp.readResource(parsed.server, parsed.uri)
            if (!content) throw new Error(`Failed to read MCP resource: ${parsed.server}/${parsed.uri}`)

            const formatted = formatMcpResourceContent(parsed.server, parsed.uri, content)
            const truncated = yield* truncate.output(formatted.text, {}, input.agent)
            const output = {
              title: `MCP resource: ${parsed.uri}`,
              metadata: {
                server: parsed.server,
                uri: parsed.uri,
                contents: formatted.contents,
                attachments: formatted.attachments.length,
                truncated: truncated.truncated,
                ...(truncated.truncated && { outputPath: truncated.outputPath }),
              },
              output: truncated.content,
              attachments: formatted.attachments.map((attachment) => ({
                ...attachment,
                id: PartID.ascending(),
                sessionID: ctx.sessionID,
                messageID: input.processor.message.id,
              })),
            }
            yield* plugin.trigger(
              "tool.execute.after",
              { tool: MCP_RESOURCE_TOOLS.read, sessionID: ctx.sessionID, callID: opts.toolCallId, args },
              output,
            )
            if (opts.abortSignal?.aborted) {
              yield* input.processor.completeToolCall(opts.toolCallId, output)
            }
            return output
          }),
        )
      },
    })
  }

  // Lazunox (Ola 7 — 7.3): candado de lectura/escritura por sesión alrededor de cada `execute` (ver paralelismo.ts).
  // Se envuelve al final, en un solo punto: las de solo lectura comparten el candado; el resto es exclusivo y en orden.
  const conParalelismoSeguro = (
    mcpLectura: (key: string, args: unknown) => boolean,
    control?: ReadonlyMap<string, MCP.McpTool>,
  ) => {
    // Lazunox (7.20): último filtro de la política de la organización, para TODAS las herramientas que se arman aquí (registro, MCP directas,
    // recursos MCP, tool_search, mcp_call): lo denegado no se ofrece al modelo y, si lo nombra igual, no existe para el bucle.
    if (Politica.hayPolitica())
      for (const key of Object.keys(tools)) if (Politica.herramientaDenegada(key)) delete tools[key]
    for (const [key, def] of Object.entries(tools)) {
      const original = def.execute
      if (!original) continue
      recordarMcp(def, (args) => mcpLectura(key, args))
      const bruto: unknown = repararActiva() ? asSchema(def.inputSchema).jsonSchema : undefined
      const esquema = bruto && typeof (bruto as { then?: unknown }).then !== "function" ? bruto : undefined
      def.execute = ((rawArgs: unknown, opts: ToolExecutionOptions) => {
        // Lazunox (7.13): la entrada se repara ANTES de ganchos, permisos y candado; lo reparado es lo que se muestra y evalúa.
        // Las entradas de control deben llegar tal cual al validador. Convertir una cadena en una acción sería ambiguo.
        const reparada = !control?.has(key) && esquema && repararActiva() ? repararEntrada(rawArgs, esquema) : undefined
        // Sin cambios se conserva la MISMA referencia (los ganchos mutan `args` y la herramienta debe verlo).
        const preparado = reparada && reparada.cambios.length > 0 ? reparada.valor : rawArgs
        const diferida = key === ToolSearch.MCP_CALL && isRecord(preparado) ? preparado.tool : undefined
        const args = typeof diferida === "string" && control?.has(diferida) ? rawArgs : preparado
        const lectura = esSoloLectura(key) || mcpLectura(key, args)
        const medir = !lectura && candadoActivo()
        return conCandado(input.session.id, lectura, opts.abortSignal, async () => {
          const vigencia = medir ? input.processor.vigencia : undefined
          let permisos: ReturnType<typeof efectivoDeLlamada> | undefined
          const leer = (patron: string) => {
            permisos ??= efectivoDeLlamada()
            return PermisoCapas.decidir(permisos.efectivo, "read", patron).action === "allow"
          }
          const revisar = vigencia
            ? await vigencia.iniciar(opts.toolCallId, leer, opts.abortSignal).catch(() => undefined)
            : undefined
          // Detener puede llegar entre la concesión del turno y este punto. Lo que no empezó ya no empieza.
          opts.abortSignal?.throwIfAborted()
          const terminar = medir ? input.processor.alEjecutar?.(opts.toolCallId, key) : undefined
          let archivos: string[] = []
          try {
            const salida = await original(args as never, opts)
            if (revisar && isRecord(args) && isRecord(salida) && isRecord(salida.metadata))
              archivos = writtenFiles(key, args, salida.metadata)
            // Lazunox (7.5, nivel 2): con LAZUNOX_SANITIZAR_MODELO=1 la salida de comandos llega al modelo sin secretos.
            return resultadoParaElModelo(key, salida)
          } finally {
            terminar?.()
            await revisar?.(archivos).catch(() => undefined)
          }
        })
      }) as typeof def.execute
    }
    return tools
  }

  if (flags.experimentalCodeMode) return conParalelismoSeguro(() => false)

  // Lazunox: búsqueda diferida (ver tool/tool-search.ts). Las herramientas MCP diferibles salen de la lista y se
  // alcanzan con tool_search + mcp_call; todo pasa por McpInvocar.run, igual que la llamada directa.
  const searchConfig = ToolSearch.config()
  const ruleset = Permission.efectivo({ agent: input.agent, session: input.session })
  const catalog = Effect.fn("SessionTools.catalog")(function* () {
    const [mcpTools, clients] = yield* Effect.all([mcp.tools(), mcp.clients()])
    // Un cliente puede tener varios nombres. KEEP y el índice usan el primero registrado, incluso sin source.server.
    const servers = new Map<MCP.McpTool["client"], string>()
    for (const [name, client] of Object.entries(clients)) {
      if (!servers.has(client)) servers.set(client, name)
    }
    const entries: ToolSearch.Entry<MCP.McpTool>[] = Object.entries(mcpTools).map(([key, source]) => ({
      key,
      server: servers.get(source.client) ?? key.split("_")[0],
      def: source.def,
      source,
    }))
    const visibleByRules = Permission.visibleTools(
      Object.fromEntries(entries.map((entry) => [entry.key, entry])),
      ruleset,
    )
    const visible = new Set(Object.keys(visibleByRules).filter((key) => input.userTools?.[key] !== false))
    const control = new Map(
      entries.filter((e) => e.source.server === "computer" && visible.has(e.key)).map((e) => [e.key, e.source]),
    )
    return { entries, visible, control, decision: ToolSearch.decide(entries, visible, searchConfig, false) }
  })
  const { decision, control } = yield* catalog()

  for (const { key, source: entry } of decision.direct) {
    const item = McpCatalog.convertTool(entry.def, entry.client, entry.timeout)
    const execute = item.execute
    if (!execute) continue

    const schema = yield* Effect.promise(() => Promise.resolve(asSchema(item.inputSchema).jsonSchema))
    const transformed = ProviderTransform.schema(input.model, { ...schema, properties: schema.properties ?? {} })
    item.inputSchema = jsonSchema(transformed)
    item.execute = async (args, opts) => {
      if (entry.server === "computer" && !isRecord(args)) {
        throw new Error("No se ejecutó ningún paso. Envía un objeto JSON con los argumentos de la herramienta.")
      }
      return run.promise(
        McpInvocar.run({
          key,
          entry,
          control,
          args: toRecord(args),
          opts,
          ctx: context(args as Record<string, unknown>, opts),
          messageID: input.processor.message.id,
          turno: input.processor.message.parentID,
          plugin,
          truncate,
          agent: input.agent,
          processor: input.processor,
          admiteImagen: input.model.capabilities?.input?.image,
        }),
      )
    }
    tools[key] = item
  }

  if (decision.deferred.length > 0) {
    const fail = (message: string): never => {
      throw new Error(message)
    }
    tools[ToolSearch.TOOL_SEARCH] = tool({
      description: ToolSearch.describeSearch(decision.deferred),
      inputSchema: jsonSchema(
        ProviderTransform.schema(input.model, {
          type: "object",
          properties: {
            query: { type: "string", description: "Texto libre o `select:nombre1,nombre2` (nombres exactos)." },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: ToolSearch.MAX_LIMIT,
              description: "Máximo de resultados (5 por defecto).",
            },
          },
          required: ["query"],
        }),
      ),
      execute(args, options) {
        return run.promise(
          Effect.gen(function* () {
            const params = toRecord(args)
            const ctx = context(params, options)
            yield* plugin.trigger(
              "tool.execute.before",
              { tool: ToolSearch.TOOL_SEARCH, sessionID: ctx.sessionID, callID: ctx.callID },
              { args: params },
            )
            if (typeof params.query !== "string" || params.query.trim() === "") fail("query is required (string)")
            const query = String(params.query)
            const now = (yield* catalog()).decision.deferred
            const found = ToolSearch.search(now, query, params.limit)
            const output = {
              title: `${ToolSearch.TOOL_SEARCH}: ${query}`,
              metadata: { query, matches: found.matches.map((entry) => entry.key), total: found.total },
              output: ToolSearch.formatResult(found, query),
            }
            yield* plugin.trigger(
              "tool.execute.after",
              { tool: ToolSearch.TOOL_SEARCH, sessionID: ctx.sessionID, callID: ctx.callID, args: params },
              output,
            )
            return output
          }),
        )
      },
    })
    tools[ToolSearch.MCP_CALL] = tool({
      description: ToolSearch.describeCall(),
      inputSchema: jsonSchema(
        ProviderTransform.schema(input.model, {
          type: "object",
          properties: {
            tool: { type: "string", description: "Nombre exacto de la herramienta (del índice de tool_search)." },
            arguments: {
              type: "object",
              description: "Argumentos según el esquema devuelto por tool_search.",
              additionalProperties: true,
            },
          },
          required: ["tool"],
        }),
      ),
      execute(args, options) {
        return run.promise(
          Effect.gen(function* () {
            const params = toRecord(args)
            const name = params.tool
            if (typeof name !== "string" || name === "") fail("tool is required (string)")
            let callArgs = params.arguments === undefined || params.arguments === null ? {} : params.arguments
            if (!isRecord(callArgs)) fail("arguments must be an object")
            // Se recalcula el catálogo AHORA con las reglas del agente y la sesión y user.tools del mensaje:
            // lo que no esté visible o no sea diferido no se ejecuta (coincidencia exacta, sin comodines).
            const now = yield* catalog()
            const found = now.decision.deferred.find((entry) => entry.key === name)
            if (!found) {
              const direct = now.decision.direct.some((entry) => entry.key === name && now.visible.has(entry.key))
              const hint = ToolSearch.suggest(now.decision.deferred, String(name))
              fail(
                direct
                  ? `\`${name}\` no es una herramienta diferida: llámala directamente.`
                  : `No existe la herramienta \`${name}\` entre las disponibles.${hint.length ? ` ¿Quisiste decir: ${hint.join(", ")}?` : ""} Usa tool_search.`,
              )
            }
            const entry = found!
            // Lazunox (7.13): los argumentos de la herramienta diferida se reparan con SU esquema.
            if (entry.source.server === "computer") {
              if (params.arguments === null || Object.keys(params).some((k) => k !== "tool" && k !== "arguments")) {
                fail("No se ejecutó ningún paso. mcp_call solo admite tool y arguments (objeto JSON).")
              }
            } else if (repararActiva()) {
              const rep = repararEntrada(callArgs, entry.def.inputSchema)
              if (rep.cambios.length > 0 && isRecord(rep.valor)) callArgs = rep.valor
            }
            const invalid =
              entry.source.server === "computer" ? undefined : ToolSearch.validateArguments(entry.def, callArgs as Record<string, unknown>)
            if (invalid) fail(`${invalid} Revisa el esquema con tool_search { query: "select:${name}" }.`)
            return yield* McpInvocar.run({
              key: entry.key,
              entry: entry.source,
              control: now.control,
              args: callArgs as Record<string, unknown>,
              opts: options,
              ctx: context(callArgs as Record<string, unknown>, options),
              messageID: input.processor.message.id,
              turno: input.processor.message.parentID,
              plugin,
              truncate,
              agent: input.agent,
              processor: input.processor,
              admiteImagen: input.model.capabilities?.input?.image,
              title: entry.key,
              extraMetadata: { lazunoxMcp: { tool: entry.key, server: entry.server } },
            })
          }),
        )
      },
    })
  }

  const lecturaMcp = (key: string, args: unknown) => {
    const directa = decision.direct.find((e) => e.key === key)
    if (directa) return mcpSoloLectura(directa.source.def)
    if (key !== ToolSearch.MCP_CALL) return false
    const nombre = toRecord(args).tool
    const diferida = typeof nombre === "string" ? decision.deferred.find((e) => e.key === nombre) : undefined
    return !!diferida && mcpSoloLectura(diferida.source.def)
  }
  return conParalelismoSeguro(lecturaMcp, control)
})

function toRecord(value: unknown) {
  if (isRecord(value)) return value
  return {}
}

function parseListMcpResourcesArgs(value: unknown) {
  const args = toRecord(value)
  return { server: optionalString(args, "server") }
}

function parseReadMcpResourceArgs(value: unknown) {
  const args = toRecord(value)
  return { server: requiredString(args, "server"), uri: requiredString(args, "uri") }
}

function optionalString(args: Record<string, unknown>, key: string) {
  const value = args[key]
  if (value === undefined || value === null || value === "") return undefined
  if (typeof value !== "string") throw new Error(`${key} must be a string`)
  return value
}

function requiredString(args: Record<string, unknown>, key: string) {
  const value = optionalString(args, key)
  if (value) return value
  throw new Error(`${key} is required`)
}

function formatMcpResource(resource: MCP.Resource) {
  const result = Object.fromEntries(Object.entries(resource).filter((entry) => entry[0] !== "client"))
  return { ...result, server: resource.client }
}

function formatMcpResourceTemplate(template: Record<string, unknown> & { client: string }) {
  const result = Object.fromEntries(Object.entries(template).filter((entry) => entry[0] !== "client"))
  return { ...result, server: template.client }
}

function formatMcpResourceContent(server: string, uri: string, content: { contents: unknown }) {
  const items = (Array.isArray(content.contents) ? content.contents : [content.contents]).filter(isRecord)
  const text: string[] = []
  const attachments: Omit<SessionV1.FilePart, "id" | "sessionID" | "messageID">[] = []

  for (const item of items) {
    const itemUri = typeof item.uri === "string" ? item.uri : uri
    const mime = typeof item.mimeType === "string" ? item.mimeType : "application/octet-stream"
    if (typeof item.text === "string") {
      text.push(`Resource: ${itemUri}\nMIME: ${mime}\n${item.text}`)
      continue
    }
    if (typeof item.blob === "string") {
      const size = base64Size(item.blob)
      if (!SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES.has(mime)) {
        text.push(
          `[Binary MCP resource omitted: ${itemUri} (${mime}, ${formatBytes(size)}) is not a supported attachment type]`,
        )
        continue
      }
      if (size > MAX_MCP_RESOURCE_BLOB_BYTES) {
        text.push(
          `[Binary MCP resource omitted: ${itemUri} (${mime}, ${formatBytes(size)}) exceeds ${formatBytes(MAX_MCP_RESOURCE_BLOB_BYTES)}]`,
        )
        continue
      }
      text.push(`[Binary MCP resource attached: ${itemUri} (${mime})]`)
      attachments.push({
        type: "file",
        mime,
        url: `data:${mime};base64,${item.blob}`,
        filename: itemUri,
      })
      continue
    }
    text.push(`[MCP resource content without text or blob: ${itemUri}]`)
  }

  return {
    contents: items.length,
    attachments,
    text: text.join("\n\n") || `MCP resource ${uri} from ${server} returned no contents.`,
  }
}

export * as SessionTools from "./tools"
