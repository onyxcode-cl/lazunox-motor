/**
 * Medición OPTATIVA y LOCAL de cada intento de llamada al modelo (`LAZUNOX_MEDIR_LATENCIA_MOTOR=<ruta absoluta .jsonl>`; apagada por
 * defecto). Completa la del escritorio (`LAZUNOX_MEDIR_LATENCIA`, `onyxcode-desktop/src/shared/latencia.ts`) con lo que solo sabe el motor.
 * Mismo formato: una línea JSON por hito, `v`, `proceso`, `t` (epoch ms) e `hito`; `origen: "motor"` la distingue.
 *
 * - Nunca escribe texto libre: cada campo sale de una lista cerrada, un número acotado o un filtro. Sesiones y turnos son contadores.
 * - Lo que no se sabe no se escribe. `salida` y `transporte` los anota solo quien llama de verdad a la red.
 * - Escribe aparte del turno, no borra ni rota, y nunca lanza.
 */
import { AsyncLocalStorage } from "node:async_hooks"
import { randomBytes } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeSync } from "node:fs"
import { open } from "node:fs/promises"
import { isAbsolute } from "node:path"
import type { LanguageModelV3Middleware } from "@ai-sdk/provider"
import { Flag } from "@opencode-ai/core/flag/flag"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import type { LLMEvent } from "@opencode-ai/llm"
import { Cause, Effect, Exit } from "effect"
import type { Provider } from "@/provider/provider"
import { clase } from "@/session/paralelismo"

export type Hito =
  /** Se pide una respuesta al modelo. Lleva proveedor, modelo y variante efectivos de ESTE intento. */
  | "inicio_intento"
  /** La petición ya está armada y entra en la capa del proveedor; aún puede renovar la clave o abrir el WebSocket. */
  | "peticion"
  /** Se llama a la red: `fetch` o envío por el WebSocket ya abierto. `n` = salida dentro del intento. */
  | "salida"
  /** HTTP: llegaron las cabeceras de la salida `n`, con su código en `estado`. */
  | "cabeceras"
  /** WebSocket: llegó el primer evento de la salida `n`. */
  | "primer_evento"
  | "primer_razonamiento"
  | "primer_texto"
  | "primera_herramienta"
  | "fin_intento"
  | "tope"
type Transporte = "http" | "websocket"
type Resultado = "bien" | "error" | "cancelado" | "sin_cierre"
type Campos = Record<string, string | number>

/** Copia de la lista pública del escritorio (`SANDBOX_PROVIDER_IDS` y los que no usan clave propia). Los demás salen como `otro`. */
const PROVEEDORES: ReadonlySet<string> = new Set(
  `
  302ai abacus abliteration-ai above agentrouter agnes ai-router ai21 aiand aimlapi ainetcafe aixy aki-io alibaba
  alibaba-cn alibaba-coding-plan alibaba-coding-plan-cn alibaba-token-plan alibaba-token-plan-cn ambient amd anthropic
  anyapi arcee auriko bailing baseten bee berget blueclaw bothub cerebras chutes clarifai claudinio cline-pass
  cloudferro-sherlock cohere coralbricks cortecs crof crossmodel crusoe daoxe deepinfra deepseek digitalocean dinference
  drun ebcloud echo edenai empiriolabs engy evroc fastrouter fireworks-ai freemodel friendli frogbot gmicloud google
  greenpt groq helicone hetzner hpc-ai huggingface hyper iflowcn impossibl inception inceptron inco infer inference
  inferx io-net iteracompute jalapeno jiekou kenari kilo kimi-code-plan-cn kimi-code-plan-global klokintegration kosmik
  kuae-cloud-coding-plan lilac llama llmgateway llmgateway-providers llmtech llmtr longcat lowrouter lucidquery meganova
  melious merge-gateway meta minimax minimax-cn minimax-cn-coding-plan minimax-coding-plan mistral mixlayer moark modal
  model-oracle-ai modelis modelscope moonshotai moonshotai-cn morph nan nano-gpt nearai nebius neosmith neuralwatt nova
  novita-ai nvidia oci ofox ollama-cloud openai opencode-go openreason openrouter opper orcarouter ovhcloud pareto
  pendra perplexity perplexity-agent pioneer poe poolside prime qihang-ai qiniu-ai regolo-ai requesty routing-run
  runinfra sakana sambanova sarvam scaleway scnet-token-plan scx-ai sensenova siliconflow siliconflow-cn stackit
  standardcompute stepfun stepfun-ai stepfun-ai-step-plan stepfun-step-plan subconscious submodel synthetic tempr
  tencent-coding-plan tencent-token-plan tencent-tokenhub tensorx the-grid-ai thinkingmachines tinfoil togetherai
  tokengo tokenrouter trustedrouter umans-ai umans-ai-coding-plan unorouter upstage vancine vercel vispark vivgrid
  volcengine volcengine-coding-plan vultr wafer.ai wallaby wandb xai xiaomi xiaomi-token-plan-ams xiaomi-token-plan-cn
  xiaomi-token-plan-sgp xpersona zai zai-coding-plan zeldoc zenifra zenmux zhipuai zhipuai-coding-plan opencode
  amazon-bedrock azure cloudflare-workers-ai github-copilot google-vertex google-vertex-anthropic
`
    .trim()
    .split(/\s+/),
)
const VARIANTES = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "thinking"])
const MOTIVOS = new Set(["stop", "length", "tool-calls", "content-filter", "error", "unknown"])
const SERVICIO =
  /^(?:service_tier_)?(?:auto|default|flex|priority|ultrafast|fast|standard|standard_only|batch|scale|on_demand|performance)$/i

const CABECERA = '{"v":1,"origen":"motor",'
const TOPE = 5 * 1024 * 1024
/** Hueco para la línea `tope`: el archivo nunca pasa del máximo. */
const RESERVA = 128
const COLA_MAX = 20_000
const FLAGS = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0)

/** Opciones de proveedor que no cambian a quién se llama. Cualquier otra (dirección, recurso, proyecto…) impide acreditar. */
const OPCIONES = new Set([
  "apiKey",
  "headers",
  "fetch",
  "timeout",
  "headerTimeout",
  "chunkTimeout",
  "includeUsage",
  "setCacheKey",
])
/** SDK cuyo destino es siempre una cuenta, un recurso o una instancia de la persona. */
const POR_CUENTA = /azure|bedrock|vertex|gitlab|sap-ai|ai-gateway-provider/
/** Direcciones que el SDK toma por su cuenta del entorno cuando nadie le da una. */
const BASE_DEL_ENTORNO: Record<string, string> = {
  "@ai-sdk/openai": "OPENAI_BASE_URL",
  "@ai-sdk/anthropic": "ANTHROPIC_BASE_URL",
}

type Proveedores = Record<string, Pick<Provider.Info, "options" | "models">>
type Configurados = Record<string, { api?: string; npm?: string; models?: Record<string, unknown> } | undefined>
/** Modelos cuyo nombre se puede escribir: el objeto exacto que entrega el proveedor, para no confundir dos carpetas o dos cuentas. */
const acreditados = new WeakSet<object>()

/**
 * Al cargar los proveedores: acredita los modelos cuyo par proveedor + modelo está en el catálogo público, tal como llega antes de
 * mezclar la configuración, y que van al destino público de ese catálogo. Todo lo demás se escribe como `otro`.
 */
export function acreditar(proveedores: Proveedores, catalogo: Proveedores, configurados: Configurados = {}) {
  // Un catálogo servido desde otra dirección no es una fuente pública comprobada.
  if (!medidor || Flag.OPENCODE_MODELS_URL) return
  try {
    for (const [id, proveedor] of Object.entries(proveedores)) {
      const propio = configurados[id]
      if (!Object.hasOwn(catalogo, id) || propio?.api || propio?.npm) continue
      if (Object.entries(proveedor.options).some(([k, v]) => v !== undefined && !OPCIONES.has(k))) continue
      const publicos = catalogo[id]!.models
      for (const [modelID, model] of Object.entries(proveedor.models)) {
        if (!Object.hasOwn(publicos, modelID) || propio?.models?.[modelID] || model.id !== modelID) continue
        const { api } = publicos[modelID]!
        if (model.api.id !== api.id || model.api.npm !== api.npm || model.api.url !== api.url) continue
        if (POR_CUENTA.test(api.npm) || api.url.includes("${")) continue
        if (!api.url && process.env[BASE_DEL_ENTORNO[api.npm] ?? ""]) continue
        acreditados.add(model)
      }
    }
  } catch {
    /* sin acreditar salen como `otro` */
  }
}

/** Igual que en el escritorio: un id de modelo público, o `otro` (rutas, claves, ajustes finos, ARN, despliegues). */
export function modeloPublico(v: unknown): string {
  if (typeof v !== "string" || !/^[a-z0-9][a-z0-9._:/@+-]{0,79}$/i.test(v)) return "otro"
  const privado =
    /^(?:ft|arn):|:ft-|:\/|\/\/|\.\.|@.*\.[a-z]+$|\.(?:gguf|bin|safetensors|onnx|pt)$/i.test(v) ||
    /^(?:users|home|private|var|tmp|mnt|opt|volumes)\//i.test(v) ||
    /(?:^|\/)accounts\/(?!fireworks\/)/i.test(v) ||
    /(?:^|[^a-z])(?:(?:sk|pk|rk|key|token|xox[abpr]|glpat)[-_]|gh[pousr]_|akia|aiza|eyj)[a-z0-9_-]{8,}/i.test(v) ||
    /\d{9,}|[a-z0-9]{28,}/i.test(v) ||
    v.split("/").length > 4
  return privado ? "otro" : v
}

/** La clase que DEVUELVE el proveedor en la respuesta (nunca la pedida). Sin ella, `undefined`. */
export function claseServicio(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== "object") return
  for (const valor of Object.values(metadata)) {
    const clase = valor?.serviceTier ?? valor?.usage?.service_tier
    if (typeof clase === "string" && clase) return SERVICIO.test(clase) ? clase : "otra"
  }
}

class Medidor {
  private readonly proceso = randomBytes(3).toString("hex")
  private readonly sesiones = new Map<string, number>()
  private readonly turnos = new Map<string, { n: number; vueltas: Map<string, { n: number; intentos: number }> }>()
  private cola: string[] = []
  private enCurso: Promise<void> | undefined
  lleno = false

  constructor(
    private readonly archivo: string,
    private readonly max: number,
  ) {}

  /** Contadores de este proceso; los ids reales se quedan en memoria. */
  ubicar(sesion: string, turno: string, vuelta: string) {
    if (!this.sesiones.has(sesion)) this.sesiones.set(sesion, this.sesiones.size + 1)
    const clave = `${sesion}|${turno}`
    const t = this.turnos.get(clave) ?? { n: this.turnos.size + 1, vueltas: new Map() }
    this.turnos.set(clave, t)
    const v = t.vueltas.get(vuelta) ?? { n: t.vueltas.size + 1, intentos: 0 }
    t.vueltas.set(vuelta, v)
    return { sesion: this.sesiones.get(sesion)!, turno: t.n, vuelta: v.n, intento: ++v.intentos }
  }

  anotar(hito: Hito, campos: Campos) {
    if (this.lleno || this.cola.length >= COLA_MAX) return
    this.cola.push(this.linea(hito, campos))
    this.enCurso ??= this.vaciar()
  }

  private linea(hito: Hito, campos: Campos = {}) {
    return `${CABECERA}${JSON.stringify({ proceso: this.proceso, t: Date.now(), hito, ...campos }).slice(1)}\n`
  }

  /** Lo que cabe en el archivo; si no cabe todo, cierra con `tope`. */
  private recortar(lineas: string[], bytes: number) {
    let texto = ""
    for (const linea of lineas) {
      if (bytes + texto.length + linea.length <= this.max - RESERVA) {
        texto += linea
        continue
      }
      this.lleno = true
      return bytes > this.max - RESERVA ? "" : texto + this.linea("tope")
    }
    return texto
  }

  private async vaciar() {
    await new Promise<void>((listo) => setImmediate(listo))
    while (this.cola.length > 0) {
      const lineas = this.cola.splice(0)
      try {
        const f = await open(this.archivo, FLAGS, 0o600)
        try {
          const st = await f.stat()
          if (st.isFile()) await f.writeFile(this.recortar(lineas, st.size))
        } finally {
          await f.close()
        }
      } catch {
        /* se pierde este lote; medir nunca debe romper el turno */
      }
    }
    this.enCurso = undefined
  }

  /** Al salir del proceso ya no hay asincronía: escribe de una vez lo que quede en la cola. */
  alSalir() {
    if (this.cola.length === 0) return
    try {
      const fd = openSync(this.archivo, FLAGS, 0o600)
      try {
        const st = fstatSync(fd)
        if (st.isFile()) writeSync(fd, this.recortar(this.cola.splice(0), st.size))
      } finally {
        closeSync(fd)
      }
    } catch {
      /* igual que arriba */
    }
  }

  async terminar() {
    while (this.enCurso) await this.enCurso
  }
}

/** Un intento de llamada al modelo. Ningún método lanza. */
export class Intento {
  private readonly vistos = new Set<Hito>()
  private peticiones = 0
  private salidas = 0
  private motivo: string | undefined
  private servicio: string | undefined
  private llamadas = 0
  private readonly clases = { lectura: 0, delegada: 0, mcp: 0 }
  private cerrado = false

  constructor(
    private readonly medidor: Medidor,
    private readonly lugar: Campos,
    datos: Campos,
  ) {
    this.anotar("inicio_intento", datos)
  }

  private anotar(hito: Hito, campos: Campos = {}) {
    if (!this.cerrado) this.medidor.anotar(hito, { ...this.lugar, ...campos })
  }

  private primera(hito: Hito) {
    if (this.vistos.has(hito)) return
    this.vistos.add(hito)
    this.anotar(hito)
  }

  peticion() {
    this.anotar("peticion", { n: ++this.peticiones })
  }

  salida(transporte: Transporte) {
    this.anotar("salida", { n: ++this.salidas, transporte })
    return this.salidas
  }

  respuesta(hito: "cabeceras" | "primer_evento", n: number, estado?: number) {
    this.anotar(hito, {
      n,
      ...(Number.isInteger(estado) && estado! >= 100 && estado! <= 599 ? { estado: estado! } : {}),
    })
  }

  evento(event: LLMEvent, herramientas: Record<string, object> = {}) {
    if (event.type === "text-delta" && event.text) this.primera("primer_texto")
    else if (event.type === "reasoning-delta" && event.text) this.primera("primer_razonamiento")
    else if (event.type === "tool-input-start") this.primera("primera_herramienta")
    else if (event.type === "tool-call") {
      this.primera("primera_herramienta")
      this.llamadas++
      const tipo = clase(event.name, herramientas[event.name], event.input)
      if (tipo) this.clases[tipo]++
    }
    else if (event.type === "step-finish") {
      this.motivo = MOTIVOS.has(event.reason) ? event.reason : "unknown"
      this.servicio = claseServicio(event.providerMetadata) ?? this.servicio
    }
  }

  fin(exit: Exit.Exit<unknown, unknown>) {
    const resultado: Resultado = Exit.isFailure(exit)
      ? Cause.hasInterruptsOnly(exit.cause)
        ? "cancelado"
        : "error"
      : this.motivo === "error"
        ? "error"
        : this.motivo && this.motivo !== "unknown"
          ? "bien"
          : "sin_cierre"
    this.anotar("fin_intento", {
      resultado,
      ...(this.motivo ? { motivo: this.motivo } : {}),
      ...(this.servicio ? { servicio: this.servicio } : {}),
      // Cuántas herramientas pidió en esta respuesta. Aparte, las que pueden correr a la vez: lecturas propias, ayudantes (`task`) y MCP que
      // declaran `readOnlyHint`. Sin nombres ni argumentos.
      ...(this.llamadas
        ? {
            llamadas: this.llamadas,
            lecturas: this.clases.lectura,
            delegadas: this.clases.delegada,
            lecturas_mcp: this.clases.mcp,
          }
        : {}),
    })
    this.cerrado = true
  }
}

let medidor: Medidor | undefined
let salidaVigilada = false
/** Une la petición de red con su intento. Se cierra en cuanto el proveedor responde: una herramienta posterior no la hereda. */
const contexto = new AsyncLocalStorage<{ intento: Intento; abierta: boolean } | undefined>()

/** Sirve si es nuevo, está vacío o ya es una medición del motor. Nunca un archivo ajeno, una carpeta ni un enlace. */
function archivoValido(archivo: string) {
  if (!isAbsolute(archivo) || !archivo.endsWith(".jsonl")) return false
  const st = lstatSync(archivo, { throwIfNoEntry: false })
  if (!st) return true
  if (!st.isFile() || st.nlink > 1 || (process.getuid && st.uid !== process.getuid())) return false
  if (st.size === 0) return true
  const inicio = Buffer.alloc(CABECERA.length)
  const fd = openSync(archivo, "r")
  try {
    readSync(fd, inicio, 0, inicio.length, 0)
  } finally {
    closeSync(fd)
  }
  return inicio.toString("utf8") === CABECERA
}

/** Se llama sola al cargar el módulo; las pruebas la repiten con su archivo (`""` la apaga). */
export function iniciar(archivo = process.env.LAZUNOX_MEDIR_LATENCIA_MOTOR, max = TOPE): boolean {
  medidor = undefined
  if (!archivo) return false
  try {
    if (archivoValido(archivo)) medidor = new Medidor(archivo, max)
  } catch {
    /* apagada */
  }
  if (!medidor)
    console.warn(
      "[latencia] LAZUNOX_MEDIR_LATENCIA_MOTOR no sirve: usa una ruta absoluta .jsonl nueva o de otra medición del motor.",
    )
  else if (!salidaVigilada) {
    salidaVigilada = true
    process.once("exit", () => medidor?.alSalir())
  }
  return medidor !== undefined
}

/** Espera a que lo anotado esté en el archivo (pruebas). */
export const terminar = async () => medidor?.terminar()

/** Abre un intento, o `undefined` si no se mide. La variante es la que se aplica de verdad (`llm/request.ts`), no la pedida. */
export function abrir(
  input: { user: SessionV1.User; sessionID: string; parentSessionID?: string; model: Provider.Model; small?: boolean },
  mensaje: Pick<SessionV1.Assistant, "id" | "summary">,
): Intento | undefined {
  if (!medidor || medidor.lleno) return
  try {
    const { model } = input
    const conocido = PROVEEDORES.has(model.providerID)
    const pedida = input.user.model.variant
    const variante = !input.small && pedida && model.variants?.[pedida] ? pedida : undefined
    return new Intento(medidor, medidor.ubicar(input.sessionID, input.user.id, mensaje.id), {
      papel: mensaje.summary ? "resumen" : input.parentSessionID ? "ayudante" : "principal",
      proveedor: conocido ? model.providerID : "otro",
      modelo: conocido && acreditados.has(model) ? modeloPublico(model.id) : "otro",
      ...(variante ? { variante: VARIANTES.has(variante) ? variante : "otra" } : {}),
    })
  } catch {
    return
  }
}

export const cerrar =
  (intento: Intento | undefined) =>
  <A, E, R>(flujo: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    intento ? flujo.pipe(Effect.onExit((exit) => Effect.sync(() => intento.fin(exit)))) : flujo

/** Capa del modelo que da a la red el intento en curso. También sin intento (títulos): así no hereda el de otra llamada. */
export function capas(intento: Intento | undefined): LanguageModelV3Middleware[] {
  if (!medidor) return []
  return [
    {
      specificationVersion: "v3",
      wrapStream: ({ doStream }) => {
        const actual = intento && { intento, abierta: true }
        return contexto.run(actual, async () => {
          try {
            return await doStream()
          } finally {
            if (actual) actual.abierta = false
          }
        })
      },
    },
  ]
}

/** El intento cuya petición se está enviando ahora mismo, si se mide. */
export function actual(): Intento | undefined {
  if (!medidor) return
  const c = contexto.getStore()
  return c?.abierta ? c.intento : undefined
}

/** Envuelve el `fetch` que sale a la red. Apagada, devuelve el mismo `fetch`. */
export function red(f: typeof globalThis.fetch): typeof globalThis.fetch {
  if (!medidor) return f
  const medido = async (...args: Parameters<typeof globalThis.fetch>) => {
    const intento = actual()
    if (!intento) return f(...args)
    const n = intento.salida("http")
    const res = await f(...args)
    intento.respuesta("cabeceras", n, res.status)
    return res
  }
  return Object.assign(medido, { preconnect: f.preconnect })
}

iniciar()

export * as LatenciaMotor from "./latencia-motor"
