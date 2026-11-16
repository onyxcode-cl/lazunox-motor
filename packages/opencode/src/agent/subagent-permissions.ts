import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import type { Agent } from "./agent"
import { topeDelPadre } from "./restringir-permisos"
import { topeDeModoPlan } from "@/session/plan-modo"
import { PermisoCapas } from "@/permission/capas"

/**
 * Lazunox (privacidad): los agentes nativos de SOLO LECTURA del proyecto no heredan nunca el `external_directory: allow` del padre
 * («Todo sin preguntar»): leerían fuera del proyecto (historial del shell, otros repos, el almacén de datos) sin tarjeta y ese contenido
 * iría al proveedor del modelo. Es una restricción del propio agente: gana sobre la herencia.
 */
const SOLO_LECTURA_NATIVOS = new Set(["revisor", "verificador", "explore"])
export const ayudanteDeSoloLectura = (a: Agent.Info) => a.native === true && SOLO_LECTURA_NATIVOS.has(a.name)

/** `external_directory: *` en ask (deny si el agente lo niega) y, DESPUÉS, las reglas concretas del propio agente (salidas truncadas, skills, temporales). */
export function topeExternos(a: Agent.Info): PermissionV1.Ruleset {
  const propias = a.permission.filter((r) => r.permission === "external_directory")
  const comodin = propias.findLast((r) => r.pattern === "*")
  return [
    { permission: "external_directory", pattern: "*", action: comodin?.action === "deny" ? "deny" : "ask" },
    ...propias.filter((r) => r.pattern !== "*"),
  ]
}

/**
 * Build the `permission` ruleset for a subagent's session when it's spawned
 * via the task tool. Combines:
 *
 * 1. The parent session's deny rules and external_directory rules.
 *    Parent agent restrictions only govern that agent; the subagent's own
 *    permissions determine its capabilities.
 * 2. Default `todowrite` and `task` denies if the subagent's own ruleset
 *    doesn't already permit them.
 * 3. Lazunox (2A, P06): para un agente definido por el usuario (`subagent.usuario`), el tope del padre: la cola de
 *    restricciones de lo que el padre tiene efectivo (permisos de su agente + de su sesión) y las negaciones propias del
 *    agente. La hija queda con la INTERSECCIÓN: nunca más que el padre. `parentAgentPermission` es el `permission` del agente
 *    que lanza la tarea; sin él solo cuenta la sesión del padre (el piso es el de `defaults + config` de agent.ts).
 *    `explore`, `revisor` y `verificador` usan también este tope; `general` conserva la herencia nativa.
 */
export function deriveSubagentSessionPermission(input: {
  parentSessionPermission: PermissionV1.Ruleset
  parentAgentPermission?: PermissionV1.Ruleset
  subagent: Agent.Info
}): PermissionV1.Ruleset {
  const canTask = input.subagent.permission.some((rule) => rule.permission === "task")
  const externos = ayudanteDeSoloLectura(input.subagent) ? topeExternos(input.subagent) : []
  const canTodo = input.subagent.permission.some((rule) => rule.permission === "todowrite")
  // Lazunox (B1, LAZUNOX_PERMISOS_CAPAS=1): la hija ya NO copia los `deny` de la sesión del padre (incluían restos de modos anteriores: «Solo explorar»
  // dejaba al ayudante sin editar para siempre). Lo vigente del padre viaja como foto en `bloquePadre` (la agrega `permisoDeHija`) y solo aprieta;
  // los `deny` de la config los pone el piso. `external_directory` se sigue heredando.
  // Con el contrato viejo (sin marca de bloque del modo, app 1.8.12) la hija sigue copiando los `deny` de la sesión (D5: conducta de lazunox.15).
  const capas = PermisoCapas.activo() && PermisoCapas.tieneMarcaDeModo(input.parentSessionPermission)
  return [
    ...(capas ? PermisoCapas.sinPadre(input.parentSessionPermission) : input.parentSessionPermission).filter(
      (rule) => rule.permission === "external_directory" || (!capas && rule.action === "deny"),
    ),
    ...(input.subagent.usuario
      ? topeDelPadre(
          [...(input.parentAgentPermission ?? []), ...input.parentSessionPermission],
          input.subagent.permission,
          input.subagent.estricto,
        )
      : []),
    // Lazunox (V31): explore declara `bash: ask` para no superar a ningún padre; en su sesión toma las reglas de
    // shell del padre (agente + sesión), así pregunta solo cuando el padre preguntaría. Nunca más que el padre; el tope de plan va después.
    ...(input.subagent.name === "explore" && input.subagent.native
      ? [...(input.parentAgentPermission ?? []), ...(capas ? PermisoCapas.sinPadre(input.parentSessionPermission) : input.parentSessionPermission)]
          .filter((rule) => rule.permission === "bash" || rule.permission === "*")
          .map((rule) => ({ ...rule, permission: "bash" }))
      : []),
    // Lazunox (2C): un ayudante lanzado desde el modo plan hereda su tope (sin edición fuera del plan y shell de solo lectura).
    ...(topeDeModoPlan(input.parentAgentPermission, input.parentSessionPermission) as PermissionV1.Ruleset),
    ...(canTodo ? [] : [{ permission: "todowrite" as const, pattern: "*" as const, action: "deny" as const }]),
    ...(canTask ? [] : [{ permission: "task" as const, pattern: "*" as const, action: "deny" as const }]),
    ...externos,
  ]
}
