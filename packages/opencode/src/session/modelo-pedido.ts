import type { SessionV1 } from "@opencode-ai/core/v1/session"
import type { Provider } from "@/provider/provider"

type Modelo = Pick<Provider.Model, "id" | "providerID" | "name" | "family" | "variants">

// Conserva límites de palabra: «sol» no autoriza cambiar de modelo por haber escrito «solo».
function normalizar(texto: string) {
  return texto
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/(?<!\d)\.|\.(?!\d)/g, " ")
    .replace(/[^a-z0-9.]+/g, " ")
    .trim()
}

function contiene(texto: string, nombre: string) {
  const palabras = normalizar(texto).split(" ")
  const pedido = normalizar(nombre).replaceAll(" ", "")
  return (
    pedido !== "" &&
    palabras.some((_, inicio) => {
      let unido = ""
      for (const palabra of palabras.slice(inicio, inicio + pedido.length)) {
        unido += palabra
        if (unido === pedido) return true
        if (unido.length >= pedido.length) return false
      }
      return false
    })
  )
}

export function resolverModeloPedido(
  nombre: string,
  mensajes: readonly SessionV1.WithParts[],
  modelos: readonly Modelo[],
  proveedorActual: Provider.Model["providerID"],
) {
  const pedido = normalizar(nombre)
  const textos = mensajes
    .filter((m) => m.info.role === "user")
    .flatMap((m) => m.parts.flatMap((p) => (p.type === "text" && !p.synthetic && !p.ignored ? [p.text] : [])))
  if (!/[a-z]/.test(pedido) || !textos.some((texto) => contiene(texto, pedido))) {
    throw new Error("La persona no pidió ese modelo")
  }
  const coincidencias = modelos.filter((m) =>
    [m.name, m.family ?? "", m.id, `${m.providerID}/${m.id}`].some((alias) => contiene(alias, pedido)),
  )
  if (!coincidencias.length) throw new Error(`No tienes conectado ningún modelo ${nombre}`)
  const mismoProveedor = coincidencias.filter((m) => m.providerID === proveedorActual)
  const candidatas = mismoProveedor.length ? mismoProveedor : coincidencias
  if (candidatas.length === 1) return candidatas[0]

  // Los números de versión se comparan como números (5.10 > 5.9); las fechas de snapshots no son versiones.
  const versiones = candidatas.map((modelo) => ({
    modelo,
    version: (
      modelo.name.replace(/\d{8}/g, "").match(/\d+(?:[.-]\d+)*/g) ??
      modelo.id.replace(/\d{8}/g, "").match(/\d+(?:[.-]\d+)*/g) ??
      []
    ).flatMap((v) => v.split(/[.-]/).map(Number)),
  }))
  const ordenadas = versiones.toSorted((a, b) => compararVersion(b.version, a.version))
  if (ordenadas.every((m) => m.version.length) && compararVersion(ordenadas[0].version, ordenadas[1].version) > 0)
    return ordenadas[0].modelo
  throw new Error(
    `El modelo «${nombre}» es ambiguo. Opciones: ${candidatas.map((m) => `${m.providerID}/${m.id} (${m.name})`).join(", ")}`,
  )
}

function compararVersion(a: number[], b: number[]) {
  return (
    Array.from({ length: Math.max(a.length, b.length) }, (_, i) => (a[i] ?? 0) - (b[i] ?? 0)).find((n) => n !== 0) ?? 0
  )
}

export function varianteAnterior(modelo: Modelo, mensajes: readonly SessionV1.WithParts[]) {
  const anterior = mensajes.findLast(
    (m) =>
      m.info.role === "user" &&
      m.info.model.providerID === modelo.providerID &&
      m.info.model.modelID === modelo.id &&
      m.parts.some((p) => p.type === "text" && !p.synthetic && !p.ignored),
  )
  if (anterior?.info.role !== "user") return
  const variante = anterior.info.model.variant
  return variante && modelo.variants?.[variante] ? variante : undefined
}
