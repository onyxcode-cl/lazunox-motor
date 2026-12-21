import { isRecord } from "@/util/record"
import type { MCP } from "."

type Esquema = Record<string, unknown>

// El escritorio antiguo acepta estos argumentos, aunque no siempre los publicó en tools/list.
const captura = new Set(["app_press", "app_menu", "app_set_value", "app_insert_text", "app_action", "request_access"])
const nivel = { type: "string", enum: ["view", "click", "full"] }
const nombre = { type: "string" }
const app = { type: "object", properties: { name: nombre, app: nombre, bundleId: nombre, level: nivel, tier: nivel } }

function tipo(valor: unknown, tipo: unknown) {
  switch (tipo) {
    case "array":
      return Array.isArray(valor)
    case "object":
      return isRecord(valor)
    case "integer":
      return Number.isSafeInteger(valor)
    case "number":
      return Number.isFinite(valor)
    case "null":
      return valor === null
    default:
      return typeof valor === tipo
  }
}

/** Solo menciona nombres y opciones del contrato. Nunca reproduce argumentos ni el nombre de una clave desconocida. */
function revisar(valor: unknown, spec: Esquema, ruta: string, apps = false): string | undefined {
  const tipos = Array.isArray(spec.type) ? spec.type : [spec.type]
  if (spec.type && !tipos.some((t) => tipo(valor, t))) return `${ruta} requiere ${tipos.join(" | ")}.`
  if (Array.isArray(spec.enum) && !spec.enum.includes(valor)) return `${ruta} admite ${spec.enum.join(", ")}.`
  if (Array.isArray(valor)) {
    if (typeof spec.maxItems === "number" && valor.length > spec.maxItems) return `${ruta} admite hasta ${spec.maxItems} elementos.`
    if (typeof spec.minItems === "number" && valor.length < spec.minItems) return `${ruta} requiere al menos ${spec.minItems} elementos.`
    if (!isRecord(spec.items)) return
    for (const [index, item] of valor.entries()) {
      const campo = `${ruta}[${index}]`
      const objetoApp = apps && isRecord(item)
      if (objetoApp && !["name", "app", "bundleId"].some((k) => Object.hasOwn(item, k))) {
        return `${campo} necesita name, app o bundleId.`
      }
      const fallo = revisar(item, objetoApp ? app : spec.items, campo)
      if (fallo) return fallo
    }
  }
  if (!isRecord(valor) || !isRecord(spec.properties)) return
  const props = spec.properties
  if (Array.isArray(spec.required)) {
    const faltan = spec.required.filter((k) => !Object.hasOwn(valor, k))
    if (faltan.length) return `${ruta} requiere ${faltan.join(", ")}.`
  }
  for (const [clave, contenido] of Object.entries(valor)) {
    if (!Object.hasOwn(props, clave)) {
      const permitidas = Object.keys(props).join(", ")
      return permitidas ? `${ruta} solo admite ${permitidas}.` : `${ruta} no recibe argumentos.`
    }
    const propiedad = props[clave]
    if (!isRecord(propiedad)) continue
    const fallo = revisar(contenido, propiedad, `${ruta}.${clave}`, ruta === "request_access" && clave === "apps")
    if (fallo) return fallo
  }
}

/** Valida la forma publicada por el MCP de escritorio, antes de enviar siquiera el primer paso de un lote. */
export function validarControl(
  entry: MCP.McpTool,
  args: Record<string, unknown>,
  catalogo?: ReadonlyMap<string, MCP.McpTool>,
  sesion?: string,
) {
  const nombre = entry.def.name
  const schema = entry.def.inputSchema
  const properties = { ...schema.properties, ...(captura.has(nombre) && { screenshot: { type: "boolean" } }) }
  const entrada = { ...args }
  if (sesion && entrada.lazunox_session === sesion) delete entrada.lazunox_session
  const fallo = revisar(entrada, { ...schema, properties }, nombre)
  if (fallo) return fallo
  if (nombre !== "batch" || !Array.isArray(entrada.actions)) return
  for (const [i, paso] of entrada.actions.entries()) {
    const ruta = `batch.actions[${i}]`
    if (!isRecord(paso) || typeof paso.tool !== "string" || paso.tool === "batch") return `${ruta} requiere tool y args.`
    const origen = catalogo?.get(`computer_${paso.tool}`)
    if (origen?.client !== entry.client || origen.server !== "computer" || origen.def.name !== paso.tool) {
      return `${ruta}.tool debe ser una herramienta de lote disponible en este cliente.`
    }
    const contrato = origen.def.inputSchema
    const { screenshot: _captura, ...campos } = contrato.properties ?? {}
    const fallo = revisar(paso.args === undefined ? {} : paso.args, { ...contrato, properties: campos }, `${ruta}.${paso.tool}`)
    if (fallo) return fallo
  }
}
