import type { SessionV1 } from "@opencode-ai/core/v1/session"
import type { Provider } from "@/provider/provider"
import { isFree } from "@/provider/free"
import { SoloGratis } from "./solo-gratis"

type Modelo = Pick<Provider.Model, "id" | "providerID" | "name" | "family" | "variants"> &
  Partial<Pick<Provider.Model, "cost">>
const genericas = ["max", "flash", "pro", "mini"]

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

function contiene(texto: string, nombre: string, aceptar?: (antes: string, despues: string) => boolean) {
  const palabras = normalizar(texto).split(" ")
  const pedido = normalizar(nombre).replaceAll(" ", "")
  return (
    pedido !== "" &&
    palabras.some((_, inicio) => {
      let unido = ""
      for (let i = inicio; i < palabras.length; i++) {
        unido += palabras[i]
        if (unido === pedido)
          return (
            !aceptar ||
            aceptar(palabras.slice(Math.max(0, inicio - 6), inicio).join(" "), palabras.slice(i + 1, i + 4).join(" "))
          )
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
  modeloActual?: Provider.Model["id"],
) {
  const elegido = resolverNombre(nombre, mensajes, modelos, proveedorActual)
  if (isFree(elegido.cost)) return elegido
  if (SoloGratis.activo(mensajes))
    throw new Error("Este turno solo admite modelos gratuitos. Para usar uno de pago, elígelo manualmente en el selector.")
  const ultimo = mensajes.findLast((m) => m.info.role === "user")?.info
  const id = modeloActual ?? (ultimo?.role === "user" ? ultimo.model.modelID : undefined)
  const origen = modelos.find((m) => m.providerID === proveedorActual && m.id === id)
  if (isFree(origen?.cost) && !pedidoActual(nombre, elegido, mensajes))
    throw new Error(
      "La persona no pidió ese modelo en la solicitud actual. Antes de salir del modelo gratuito, confirma su elección.",
    )
  return elegido
}

/** Las continuaciones automáticas conservan la petición. Un nuevo envío humano, incluso de solo archivos, la sustituye. */
function pedidoActual(nombre: string, modelo: Modelo, mensajes: readonly SessionV1.WithParts[]) {
  const pedidos = mensajes
    .filter((m) => m.info.role === "user" && m.parts.some((p) => p.type !== "text" || !p.synthetic))
    .slice(-2)
    .map((m) =>
      m.parts
        .flatMap((p) =>
          p.type === "text" && !p.synthetic && !p.ignored && !p.metadata?.permissionReviewExclude ? [p.text] : [],
        )
        .join(" "),
    )
  const actual = pedidos.at(-1) ?? ""
  // «Usa DeepSeek» → «el Flash» concreta una variante. Una petición intermedia rompe esa relación.
  const nombres = [nombre, modelo.name, modelo.id, `${modelo.providerID}/${modelo.id}`, ...familias(modelo)]
  const variante = normalizar(actual).match(/^(?:el|la|the) (\S+)(?: one)?$/)?.[1]
  const aclara = variante && !nombres.some((n) => normalizar(n) === variante) && contiene(modelo.name, variante)
  const texto = aclara ? (pedidos.at(-2) ?? "") : actual
  const sinCoste =
    /\b(?:sin (?:pagar|cost[eo])|no (?:gastes|pagues|quiero pagar|uses modelos de pago)|solo (?:modelos? )?(?:gratis|gratuitos?))\b/
  const freeOnly =
    /\b(?:free (?:models? )?only|only (?:use )?free|no paid|(?:do not|don t|never) (?:spend|pay|use paid))\b/
  const limpio = normalizar(texto)
  if (sinCoste.test(limpio) || freeOnly.test(limpio)) return false

  const frases = texto
    .split(/[,;!?\n]|\.(?!\d)|\b(?:pero|but|sino)\b|\b(?:y|and) (?=no\b|do not\b|don['’]t\b)/i)
    .map(normalizar)
    .filter((f) => nombres.some((n) => contiene(f, n)))
  // «Usa A, no B» solo autoriza A. Ante una contradicción sobre el mismo modelo se vuelve a preguntar.
  const negativa =
    /\b(?:no|nunca|jamas|evita|ni|not|never|don t|dont|avoid|shouldn t|mustn t|gratis|gratuit[oa]s?|free)\b/
  if (frases.some((f) => negativa.test(f))) return false

  return frases.some((f) => {
    if (/\b(?:que pasa|compar\w*|cuanto|precio|coste|what|why|how much|price)\b/.test(f)) return false
    return nombres.some((n) =>
      contiene(f, n, (antes, despues) => {
        const calificador = despues.match(/^(?:[vkm]?\d+(?:\.\d+)? )?(\w+)/)?.[1]
        if (calificador && genericas.includes(calificador) && !contiene(modelo.name, calificador)) return false
        if (!antes) return !despues || /^(?:para|for|por favor|please)\b/.test(despues)
        if (/\b(?:sin|without|instead of|en lugar de)\b/.test(antes)) return false
        if (/^(?:el|la|the|modelo|model)$/.test(antes)) return !despues
        const encargo =
          /(?:^| )(?:con|with|usa|usar|use|using|utiliza|elige|choose)(?: (?:el|the))?(?: (?:modelo|model))?$/
        const cambio = /(?:^| )(?:cambia(?:te|r)?(?: el modelo)? a|(?:switch|change)(?: the model)? to)$/
        return encargo.test(antes) || cambio.test(antes)
      }),
    )
  })
}

function resolverNombre(
  nombre: string,
  mensajes: readonly SessionV1.WithParts[],
  modelos: readonly Modelo[],
  proveedorActual: Provider.Model["providerID"],
) {
  const pedido = normalizar(nombre)
  const palabras = palabrasModelo(pedido)
  const textos = mensajes
    .filter((m) => m.info.role === "user")
    .flatMap((m) => m.parts.flatMap((p) => (p.type === "text" && !p.synthetic && !p.ignored ? [p.text] : [])))
  const exactas = modelos.filter((m) =>
    [m.name, m.id, `${m.providerID}/${m.id}`].some(
      (alias) => normalizar(alias).replaceAll(" ", "") === pedido.replaceAll(" ", ""),
    ),
  )
  const coincidencias = exactas.length
    ? exactas
    : modelos.filter((m) =>
        [m.name, m.family ?? "", m.id, `${m.providerID}/${m.id}`].some((alias) => contiene(alias, pedido)),
      )
  const familia = modelos.filter((m) =>
    familias(m).some((f) => contiene(palabras.join(" "), palabrasModelo(f).join(" "))),
  )
  const aproximadas = coincidencias.length
    ? []
    : familia.filter((m) => palabras.every((p) => palabrasModelo(`${m.name} ${m.id} ${m.family ?? ""}`).includes(p)))
  const opciones = coincidencias.length ? coincidencias : aproximadas
  if (
    !palabras.some((p) => !genericas.includes(p)) ||
    !textos.some(
      (texto) =>
        contiene(texto, pedido) ||
        (opciones.length ? opciones : familia).some((m) => familias(m).some((f) => contiene(texto, f))),
    )
  ) {
    throw new Error("La persona no pidió ese modelo")
  }
  if (!opciones.length)
    throw new Error(
      `No tienes conectado ningún modelo ${nombre}${familia.length ? `. Modelos de esa familia conectados: ${familia.map((m) => `${m.providerID}/${m.id} (${m.name})`).join(", ")}` : ""}`,
    )
  const mismoProveedor = opciones.filter((m) => m.providerID === proveedorActual)
  const candidatas = coincidencias.length && mismoProveedor.length ? mismoProveedor : opciones
  if (candidatas.length === 1) return candidatas[0]

  // Los números de versión se comparan como números (5.10 > 5.9); las fechas de snapshots no son versiones.
  const versiones = candidatas.map((modelo) => ({
    modelo,
    identidad: [
      modelo.providerID,
      ...[...new Set(palabrasModelo(`${modelo.name} ${modelo.id} ${modelo.family ?? ""}`))].toSorted(),
    ].join(" "),
    version: (
      modelo.name.replace(/\d{8}/g, "").match(/\d+(?:[.-]\d+)*/g) ??
      modelo.id.replace(/\d{8}/g, "").match(/\d+(?:[.-]\d+)*/g) ??
      []
    ).flatMap((v) => v.split(/[.-]/).map(Number)),
  }))
  const ordenadas = versiones.toSorted((a, b) => compararVersion(b.version, a.version))
  if (
    !exactas.length &&
    // Las aproximaciones solo se desempatan por versión si no difieren en proveedor ni calificadores.
    (!aproximadas.length || versiones.every((m) => m.identidad === versiones[0].identidad)) &&
    ordenadas.every((m) => m.version.length)
  ) {
    if (compararVersion(ordenadas[0].version, ordenadas[1].version) > 0) return ordenadas[0].modelo
    // En un empate de la versión más nueva, solo se prefiere una única opción sin calificadores.
    const bases = ordenadas.filter(
      (m) =>
        compararVersion(m.version, ordenadas[0].version) === 0 &&
        // Sin calificadores: el nombre, sin versión, son exactamente las palabras que pidió la persona.
        // La familia del catálogo no sirve aquí: GLM-5.3-Flash trae familia «glm-flash».
        [m.modelo.name, m.modelo.id].every((alias) => palabrasModelo(alias).join(" ") === palabras.join(" ")),
    )
    if (bases.length === 1) return bases[0].modelo
  }
  throw new Error(
    `El modelo «${nombre}» es ambiguo. Opciones: ${candidatas.map((m) => `${m.providerID}/${m.id} (${m.name})`).join(", ")}`,
  )
}

function palabrasModelo(texto: string): string[] {
  return (
    normalizar(texto)
      .replace(/\b[vkm]?\d+(?:\.\d+)*/g, " ")
      .match(/[a-z]+/g) ?? []
  )
}

function familias(modelo: Modelo) {
  return [normalizar(modelo.family ?? ""), normalizar(modelo.name).split(" ")[0]].filter(
    (f) => f !== "" && !genericas.includes(f),
  )
}

function compararVersion(a: number[], b: number[]) {
  return (
    Array.from({ length: Math.max(a.length, b.length) }, (_, i) => (a[i] ?? 0) - (b[i] ?? 0)).find((n) => n !== 0) ?? 0
  )
}

/** Una familia sin versión no es una sustitución. Avisa si hubo que descartar la versión de un nombre no coincidente. */
export function avisoModeloParecido(nombre: string, modelo: Modelo) {
  if (
    !/\d/.test(nombre) ||
    [modelo.name, modelo.id, `${modelo.providerID}/${modelo.id}`, modelo.family ?? ""].some((alias) =>
      contiene(alias, nombre),
    )
  )
    return undefined
  return `Pediste ${JSON.stringify(nombre)}, que no existe tal cual; se usó ${JSON.stringify(modelo.name)}. Díselo a la persona.`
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
