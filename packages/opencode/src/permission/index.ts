import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ConfigPermissionV1 } from "@opencode-ai/core/v1/config/permission"
import { InstanceState } from "@/effect/instance-state"
import { EffectBridge } from "@/effect/bridge"
import { Wildcard } from "@opencode-ai/core/util/wildcard"
import { Deferred, Effect, Layer, Context } from "effect"
import os from "os"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Plugin } from "@/plugin"
import { SiempreDisco } from "./siempre-disco"
import { ShellRules } from "@opencode-ai/core/permission/shell-rules"
import * as RutasProtegidas from "./rutas-protegidas"
import * as Sugerencia from "./sugerencia"
import * as Capas from "./capas"

export const Event = PermissionV1.Event

/** Lazunox (lazunox.16, B1): `AskInput` más las capas (`Permission.efectivo`). Sin `efectivo` (o con la bandera apagada) se evalúa solo `ruleset`, como siempre. */
export type AskInput = PermissionV1.AskInput & { readonly efectivo?: Capas.Efectivo }

export interface Interface {
  readonly ask: (input: AskInput, abort?: AbortSignal) => Effect.Effect<void, PermissionV1.Error>
  readonly reply: (
    input: PermissionV1.ReplyInput,
  ) => Effect.Effect<void, PermissionV1.NotFoundError | PermissionV1.InvalidRulesError>
  readonly list: () => Effect.Effect<ReadonlyArray<PermissionV1.Request>>
  /** Lazunox (Ola 7, 7.22): gestionar los «siempre» guardados de esta carpeta (opcional para no romper dobles de prueba). */
  readonly siempre?: {
    readonly listar: () => Effect.Effect<{ activo: boolean; reglas: SiempreDisco.Guardada[]; aviso?: string }>
    readonly borrar: (id: string) => Effect.Effect<boolean>
    readonly borrarTodos: () => Effect.Effect<number>
  }
}

interface PendingEntry {
  abort?: AbortSignal
  info: PermissionV1.Request
  deferred: Deferred.Deferred<void, PermissionV1.RejectedError | PermissionV1.CorrectedError>
}

interface State {
  pending: Map<PermissionV1.ID, PendingEntry>
  approved: PermissionV1.Rule[]
  directory: string
  worktree: string
  /** Carpeta contra la que las herramientas construyen los patrones de `edit` (el worktree real; `/` en un proyecto sin git). */
  baseRutas: string
}

export function evaluate(permission: string, pattern: string, ...rulesets: PermissionV1.Ruleset[]): PermissionV1.Rule {
  return (
    rulesets
      .flat()
      .findLast((rule) => Wildcard.match(permission, rule.permission) && Wildcard.match(pattern, rule.pattern)) ?? {
      action: "ask",
      permission,
      pattern: "*",
    }
  )
}

const coincide = (permission: string, pattern: string) => (rule: PermissionV1.Rule) =>
  Wildcard.match(permission, rule.permission) && Wildcard.match(pattern, rule.pattern)

export class Service extends Context.Service<Service, Interface>()("@opencode/Permission") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const plugin = yield* Plugin.Service
    const instances = new Set<State>()
    const state = yield* InstanceState.make<State>(
      Effect.fn("Permission.state")(function* (ctx) {
        // Lazunox: los «siempre» guardados de esta carpeta (si la app lo encendió) arrancan ya aprobados.
        const state: State = {
          pending: new Map<PermissionV1.ID, PendingEntry>(),
          approved: [],
          directory: ctx.worktree && ctx.worktree !== "/" ? ctx.worktree : ctx.directory,
          worktree: ctx.worktree && ctx.worktree !== "/" ? ctx.worktree : ctx.directory,
          baseRutas: ctx.worktree || ctx.directory,
        }

        // Import valid legacy folder rules into the project once; remove the source so revocation stays effective.
        if (state.directory !== ctx.directory && SiempreDisco.activo()) {
          const legacy = SiempreDisco.cargar(ctx.directory)
          if (legacy.length) SiempreDisco.guardar(state.directory, legacy)
          if (
            legacy.length &&
            legacy.every((rule) =>
              SiempreDisco.cargar(state.directory).some(
                (saved) => saved.permission === rule.permission && saved.pattern === rule.pattern,
              ),
            )
          )
            SiempreDisco.olvidar(ctx.directory)
        }
        state.approved.push(
          ...SiempreDisco.cargar(state.directory).map((rule) => ({ ...rule, action: "allow" as const })),
        )
        instances.add(state)

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            for (const item of state.pending.values()) {
              yield* Deferred.fail(item.deferred, new PermissionV1.RejectedError())
            }
            state.pending.clear()
            instances.delete(state)
          }),
        )

        return state
      }),
    )

    const solicitar = Effect.fn("Permission.ask")(function* (input: AskInput, abort?: AbortSignal) {
      const current = yield* InstanceState.get(state)
      const { approved, pending, worktree, baseRutas } = current
      for (const rule of SiempreDisco.cargar(current.directory)) {
        if (!approved.some((saved) => saved.permission === rule.permission && saved.pattern === rule.pattern))
          approved.push({ ...rule, action: "allow" })
      }
      const { ruleset: rulesetPlano, efectivo: efectivoIn, ...request } = input
      // Lazunox (B1): con capas, `decidir` aplica política > `deny` de la config > agente+modo > padre; sin ellas es `evaluate(ruleset)`.
      const ef: Capas.Efectivo = efectivoIn ?? { ruleset: rulesetPlano, piso: [] }
      const ruleset: PermissionV1.Ruleset = ef.piso.length ? [...ef.ruleset, ...ef.piso.flat()] : ef.ruleset
      const decidir = (pattern: string) => Capas.decidir(ef, request.permission, pattern)
      const agente =
        typeof request.metadata?.["lazunox_agente"] === "string" ? request.metadata["lazunox_agente"] : undefined
      let needsAsk = false
      // Lazunox (6.8): aviso `permission.denied` a los plugins (solo informa; sin argumentos de la llamada) y el error de siempre.
      const negar = (ruleset: PermissionV1.Ruleset, origen: "regla" | "plugin", permission = request.permission) =>
        Effect.gen(function* () {
          const reglas = ruleset.filter((rule) => Wildcard.match(permission, rule.permission))
          yield* plugin
            .trigger(
              "permission.denied",
              {
                sessionID: String(request.sessionID),
                ...(request.tool?.callID ? { callID: request.tool.callID } : {}),
                permission,
                origen,
                reglas: reglas
                  .slice(0, 20)
                  .map((r) => ({ permission: r.permission, pattern: r.pattern, action: r.action })),
              },
              {},
            )
            .pipe(Effect.ignore)
          return yield* new PermissionV1.DeniedError({ ruleset: reglas })
        })
      // Lazunox: ediciones en rutas protegidas (.git, .opencode, .claude, .mcp.json…) siempre se preguntan, salvo `deny`.
      let protegido = false

      for (const pattern of request.patterns) {
        if (
          request.permission === "edit" &&
          RutasProtegidas.activo() &&
          RutasProtegidas.esProtegida(pattern, process.env, { agente, raiz: worktree, base: baseRutas })
        ) {
          if (decidir(pattern).action === "deny") {
            return yield* negar(ruleset, "regla")
          }
          protegido = true
          needsAsk = true
          continue
        }
        // Lazunox: un «siempre» (de esta sesión o guardado en disco) nunca levanta un `deny` vigente de las reglas de la llamada.
        const base = decidir(pattern)
        const rule =
          base.action === "deny" || request.metadata.unparsed === true
            ? base
            : (approved.findLast(coincide(request.permission, pattern)) ?? base)
        yield* Effect.logInfo("evaluated", { permission: request.permission, pattern, action: rule })
        if (rule.action === "deny") {
          return yield* negar(ruleset, "regla")
        }
        if (rule.action === "allow") continue
        needsAsk = true
      }

      // Shell access checks share the bash card. Explicit deny still wins; approval covers this whole invocation.
      if (request.permission === "bash") {
        for (const permission of ["external_directory", "read"]) {
          const values = request.metadata[permission === "read" ? "readPatterns" : "patterns"]
          if (!Array.isArray(values)) continue
          for (const pattern of values.filter((value): value is string => typeof value === "string")) {
            const rule = Capas.decidir(ef, permission, pattern)
            if (rule.action === "deny") return yield* negar([rule], "regla", permission)
            const remembered = approved.findLast(coincide(permission, pattern))
            if (rule.action === "ask" && remembered?.action !== "allow") needsAsk = true
          }
        }
      }

      if (!needsAsk) return

      const id = request.id ?? PermissionV1.ID.ascending()

      // Lazunox: el gancho de plugin `permission.ask` (tipado en OpenCode pero nunca disparado) decide antes de preguntar a la persona:
      // `deny` rechaza, `allow` aprueba, `ask` (por defecto) sigue el camino normal. Solo lo usan plugins propios de confianza.
      const decision = yield* plugin.trigger(
        "permission.ask",
        {
          id,
          type: request.permission,
          pattern: request.patterns.length === 1 ? request.patterns[0] : request.patterns,
          sessionID: request.sessionID,
          messageID: request.tool?.messageID ?? "",
          ...(request.tool?.callID ? { callID: request.tool.callID } : {}),
          title: request.permission,
          metadata: request.metadata ?? {},
          time: { created: Date.now() },
        },
        { status: "ask" as "ask" | "deny" | "allow" },
      )
      if (decision.status === "deny") {
        return yield* negar(ruleset, "plugin")
      }
      if (decision.status === "allow" && !protegido) return

      // Lazunox (5A): sugerencia del modelo pequeño como DATO adjunto. No toca `needsAsk`, `always` ni la decisión: solo informa a la persona.
      // Falla cerrado (error/plazo/basura = sin sugerencia). Una clave con ese nombre que venga de la herramienta se descarta.
      const { [Sugerencia.CLAVE_METADATA]: _ajena, ...metaLimpia } = (request.metadata ?? {}) as Record<string, unknown>
      const sugerencia = yield* Sugerencia.sugerir({
        sessionID: String(request.sessionID),
        permiso: request.permission,
        patrones: request.patterns,
        regla: request.patterns
          .slice(0, 5)
          .map((p) => {
            const r = approved.findLast(coincide(request.permission, p)) ?? decidir(p)
            return `${r.action} (${r.permission}: ${r.pattern})`
          })
          .join("; "),
      })

      const info: PermissionV1.Request = {
        id,
        sessionID: request.sessionID,
        permission: request.permission,
        patterns: request.patterns,
        metadata:
          protegido || sugerencia || Sugerencia.CLAVE_METADATA in (request.metadata ?? {})
            ? {
                ...metaLimpia,
                ...(protegido ? { lazunoxProtegido: true } : {}),
                ...(sugerencia ? { [Sugerencia.CLAVE_METADATA]: sugerencia } : {}),
              }
            : request.metadata,
        // Una ruta protegida no se puede aprobar con «siempre» (el «siempre» de un archivo no debe cubrir los demás).
        always: protegido ? [] : request.permission === "bash" ? ShellRules.selected(request.always) : request.always,
        tool: request.tool,
      }
      yield* Effect.logInfo("asking", { id, permission: info.permission, patterns: info.patterns })

      const deferred = yield* Deferred.make<void, PermissionV1.RejectedError | PermissionV1.CorrectedError>()
      const entrada = { info, deferred, abort }
      // Cubrir también el envío de Asked. Si reply ya retiró la solicitud, solo él publica el cierre.
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => pending.set(id, entrada)),
        () => events.publish(Event.Asked, info).pipe(Effect.andThen(Deferred.await(deferred))),
        () =>
          Effect.gen(function* () {
            if (pending.get(id) !== entrada) return
            pending.delete(id)
            yield* events.publish(Event.Replied, { sessionID: info.sessionID, requestID: id, reply: "reject" })
          }),
      )
    })

    // Cortar la espera de esta llamada incluso si la herramienta no es interrumpible. El permiso y la señal no
    // se comparten con otra llamada ni se exponen en los eventos de la interfaz.
    const ask: Interface["ask"] = (input, abort) => EffectBridge.conSenal(solicitar(input, abort), abort)

    const reply = Effect.fn("Permission.reply")(function* (input: PermissionV1.ReplyInput) {
      const state_ = yield* InstanceState.get(state)
      const { approved, pending } = state_
      const existing = pending.get(input.requestID)
      if (!existing || existing.abort?.aborted)
        return yield* new PermissionV1.NotFoundError({ requestID: input.requestID })

      if (
        input.reply === "always" &&
        input.rules &&
        existing.info.permission === "bash" &&
        input.rules.some((rule) => !existing.info.always.includes(rule) || !ShellRules.valid(rule))
      )
        return yield* new PermissionV1.InvalidRulesError({
          message: "Las reglas deben ser un subconjunto de las sugeridas y no tener prefijos vetados.",
        })

      pending.delete(input.requestID)
      yield* events.publish(Event.Replied, {
        sessionID: existing.info.sessionID,
        requestID: existing.info.id,
        reply: input.reply,
      })

      if (input.reply === "reject") {
        yield* Deferred.fail(
          existing.deferred,
          existing.info.permission === "doom_loop"
            ? new PermissionV1.RejectedError()
            : new PermissionV1.CorrectedError({
                feedback: input.message?.trim() || "La persona no aprobó esta acción.",
              }),
        )
        return
      }

      // Un oyente de Replied pudo detener el turno mientras se publicaba la respuesta.
      if (existing.abort?.aborted) return
      yield* Deferred.succeed(existing.deferred, undefined)
      if (input.reply === "once") return

      const rules =
        existing.info.permission === "bash"
          ? ShellRules.selected(existing.info.always, input.rules)
          : existing.info.always
      for (const pattern of rules) {
        approved.push({
          permission: existing.info.permission,
          pattern,
          action: "allow",
        })
      }
      SiempreDisco.guardar(
        state_.directory,
        rules.map((pattern) => ({ permission: existing.info.permission, pattern })),
      )

      for (const [id, item] of pending.entries()) {
        if (item.abort?.aborted || item.info.sessionID !== existing.info.sessionID) continue
        if (item.info.metadata?.lazunoxProtegido || item.info.metadata?.unparsed === true) continue
        if (
          item.info.permission === "bash" &&
          Array.isArray(item.info.metadata.externalDirectories) &&
          item.info.metadata.externalDirectories.length
        )
          continue
        if (
          item.info.permission === "bash" &&
          Array.isArray(item.info.metadata.readPatterns) &&
          item.info.metadata.readPatterns.length
        )
          continue
        const ok = item.info.patterns.every(
          (pattern) => evaluate(item.info.permission, pattern, approved).action === "allow",
        )
        if (!ok) continue
        pending.delete(id)
        yield* events.publish(Event.Replied, {
          sessionID: item.info.sessionID,
          requestID: item.info.id,
          reply: "always",
        })
        yield* Deferred.succeed(item.deferred, undefined)
      }
    })

    const list = Effect.fn("Permission.list")(function* () {
      const pending = (yield* InstanceState.get(state)).pending
      return Array.from(pending.values(), (item) => item.info)
    })

    // Lazunox (Ola 7, 7.22): además de quitarlo del disco, se quita de lo ya aprobado en memoria (si no, seguiría valiendo hasta reiniciar).
    const olvidarEnMemoria = (approved: PermissionV1.Rule[], r: { permission: string; pattern: string }) => {
      for (let i = approved.length - 1; i >= 0; i--)
        if (approved[i]!.permission === r.permission && approved[i]!.pattern === r.pattern) approved.splice(i, 1)
    }
    const siempre = {
      listar: Effect.fn("Permission.siempre.listar")(function* () {
        const { directory } = yield* InstanceState.get(state)
        const l = SiempreDisco.leer(directory)
        const aviso =
          l.estado === "corrupto"
            ? "El archivo de «siempre» guardados está dañado y se ignora; borrar todos lo elimina."
            : l.ignoradas > 0
              ? `${l.ignoradas} regla(s) guardadas no son válidas y se ignoran.`
              : undefined
        return { activo: SiempreDisco.activo(), reglas: l.reglas, ...(aviso ? { aviso } : {}) }
      }),
      borrar: Effect.fn("Permission.siempre.borrar")(function* (id: string) {
        const st = yield* InstanceState.get(state)
        const quitada = SiempreDisco.borrarUno(st.directory, id)
        if (!quitada) return false
        for (const instance of instances)
          if (instance.directory === st.directory) olvidarEnMemoria(instance.approved, quitada)
        return true
      }),
      borrarTodos: Effect.fn("Permission.siempre.borrarTodos")(function* () {
        const st = yield* InstanceState.get(state)
        const quitadas = SiempreDisco.borrarTodas(st.directory)
        for (const instance of instances)
          if (instance.directory === st.directory) for (const r of quitadas) olvidarEnMemoria(instance.approved, r)
        return quitadas.length
      }),
    }

    return Service.of({ ask, reply, list, siempre })
  }),
)

function expand(pattern: string): string {
  if (pattern.startsWith("~/")) return os.homedir() + pattern.slice(1)
  if (pattern === "~") return os.homedir()
  if (pattern.startsWith("$HOME/")) return os.homedir() + pattern.slice(5)
  if (pattern.startsWith("$HOME")) return os.homedir() + pattern.slice(5)
  return pattern
}

export function fromConfig(permission: ConfigPermissionV1.Info) {
  const ruleset: PermissionV1.Rule[] = []
  for (const [key, value] of Object.entries(permission)) {
    if (typeof value === "string") {
      ruleset.push({ permission: key, action: value, pattern: "*" })
      continue
    }
    ruleset.push(
      ...Object.entries(value).map(([pattern, action]) => ({ permission: key, pattern: expand(pattern), action })),
    )
  }
  return ruleset
}

export function merge(...rulesets: PermissionV1.Ruleset[]): PermissionV1.Rule[] {
  return rulesets.flat()
}

// Nombres reservados de la búsqueda diferida (ver tool/tool-search.ts; se repiten aquí para no importar la herramienta).
const DEFERRED_TOOL_NAMES = ["tool_search", "mcp_call"]

/** Lazunox (B1): una sola función que arma las reglas de UNA llamada (agente + sesión + cola) y, con LAZUNOX_PERMISOS_CAPAS=1, el piso de la config. Ver `capas.ts`. */
export const efectivo = Capas.efectivo
export type Efectivo = Capas.Efectivo
export const decidir = Capas.decidir
export const capasActivas = Capas.activo

export function disabled(tools: string[], rulesetOEfectivo: PermissionV1.Ruleset | Capas.Efectivo): Set<string> {
  const conCapas = "ruleset" in rulesetOEfectivo
  const ruleset: PermissionV1.Ruleset = conCapas ? rulesetOEfectivo.ruleset : rulesetOEfectivo
  const piso = conCapas ? rulesetOEfectivo.piso : []
  const edits = ["edit", "write", "apply_patch"]
  const reads = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]
  return new Set(
    tools.filter((tool) => {
      if (piso.length && Capas.pisoOculta(piso, tool)) return true
      // Lazunox: tool_search y mcp_call no se ocultan por un `*: deny` genérico (su contenido ya viene filtrado por
      // permisos), solo por una regla que los nombre exactamente.
      if (DEFERRED_TOOL_NAMES.includes(tool)) {
        const exact = ruleset.findLast((rule) => rule.permission === tool)
        return exact?.pattern === "*" && exact.action === "deny"
      }
      const permission = edits.includes(tool) ? "edit" : reads.includes(tool) ? "read" : tool
      const rule = ruleset.findLast((rule) => Wildcard.match(permission, rule.permission))
      return rule?.pattern === "*" && rule.action === "deny"
    }),
  )
}

export function visibleTools<T>(
  tools: Record<string, T>,
  ruleset: PermissionV1.Ruleset | Capas.Efectivo,
): Record<string, T> {
  const hidden = disabled(Object.keys(tools), ruleset)
  return Object.fromEntries(Object.entries(tools).filter(([name]) => !hidden.has(name)))
}

export const node = LayerNode.make({ service: Service, layer: layer, deps: [EventV2Bridge.node, Plugin.node] })

export * as Permission from "."
