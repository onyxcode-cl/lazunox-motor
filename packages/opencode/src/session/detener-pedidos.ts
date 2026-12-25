// Guarda y retira la marca de los pedidos que la persona detuvo. Qué significa cada marca y qué lee el modelo está en `detenido.ts`.
import path from "path"
import { Database } from "@opencode-ai/core/database/database"
import { AbortedError, SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect } from "effect"
import { InstanceState } from "@/effect/instance-state"
import type { Agent } from "@/agent/agent"
import { Permission } from "@/permission"
import { Afirmaciones } from "./afirmaciones"
import { CierreTurno } from "./cierre-turno"
import { ComprobacionCambio } from "./comprobacion-cambio"
import { Continuidad } from "./continuidad"
import { Detenido } from "./detenido"
import { MessageV2 } from "./message-v2"
import { Parada } from "./parada"
import { PedidoGuardado } from "./pedido-guardado"
import { PedidoPendiente } from "./pedido-pendiente"
import { RespuestaVacia } from "./respuesta-vacia"
import { ResumenDegradado } from "./resumen-degradado"
import * as SalidaCortada from "./salida-cortada"
import { PartID, type MessageID, type SessionID } from "./schema"
import type { Session } from "./session"
import { Todo } from "./todo"

/** Marcas de los mensajes con los que el motor pide seguir trabajando en el mismo pedido. */
const AVISOS = [
  ComprobacionCambio.MARCA,
  Afirmaciones.MARCA,
  RespuestaVacia.MARCA,
  SalidaCortada.MARCA,
  "lazunox_stop",
  "lazunox_objetivo",
]

const sigueElPedido = (m: SessionV1.WithParts) =>
  Continuidad.reanudacion(m) ||
  m.parts.some((p) => p.type === "text" && p.synthetic && AVISOS.some((clave) => p.metadata?.[clave] !== undefined))

/** ¿Cerró el turno? Una parada no. Con llamadas propias pendientes de enviar, tampoco: el modelo todavía tenía que leer su resultado. */
function cierra(m: SessionV1.WithParts, hasta: number) {
  if (m.info.role !== "assistant" || m.info.summary || m.info.time.created > hasta) return false
  if (m.info.error) return !AbortedError.isInstance(m.info.error)
  return CierreTurno.finalizo(m.info.finish) && !m.parts.some((p) => p.type === "tool" && !p.metadata?.providerExecuted)
}

/** Copia íntegra de un texto que ya no viaja entero, solo si el agente del turno puede leerla sin permisos nuevos. */
export const copiaLegible = Effect.fn("DetenerPedidos.copiaLegible")(function* (
  deps: { agents: Agent.Interface; sessions: Session.Interface },
  user: SessionV1.User,
  texto: string,
) {
  const ag = yield* deps.agents.get(user.agent)
  if (!ag) return
  const ctx = yield* InstanceState.context
  const actual = yield* deps.sessions.get(user.sessionID).pipe(Effect.orElseSucceed(() => undefined))
  const reglas = Permission.efectivo({ agent: ag, session: actual, directory: ctx.directory })
  const ruta = PedidoPendiente.nuevaRuta()
  if (
    user.tools?.read === false ||
    Permission.disabled(["read"], reglas).has("read") ||
    Permission.evaluate("read", path.relative(ctx.worktree, ruta), reglas.ruleset).action === "deny" ||
    Permission.evaluate("external_directory", path.join(path.dirname(ruta), "*"), reglas.ruleset).action === "deny"
  )
    return
  return yield* Effect.promise(() =>
    PedidoPendiente.guardar(ruta, texto).then(
      () => ruta,
      () => undefined,
    ),
  )
})

export function crear(deps: {
  database: Database.Interface
  sessions: Session.Interface
  todos: Todo.Interface
  agents: Agent.Interface
}) {
  const { database, sessions, todos } = deps
  const { db } = database
  const leer = (sessionID: SessionID, hasta?: (m: SessionV1.WithParts) => boolean) =>
    MessageV2.stream(sessionID, hasta).pipe(
      Effect.provideService(Database.Service, database),
      Effect.map((msgs) => msgs.toReversed()),
    )

  const poner = (m: SessionV1.WithParts, d: Detenido.Datos) =>
    sessions.updatePart({
      id: Detenido.parte(m)?.id ?? PartID.ascending(),
      messageID: m.info.id,
      sessionID: m.info.sessionID,
      ...Detenido.marca(d),
    })

  /** Las tareas que ese turno dejó a medias se cancelan, para que ni la app ni el modelo las sigan contando. Devuelve cómo estaban. */
  const cancelarTareas = Effect.fnUntraced(function* (sessionID: SessionID) {
    const lista = yield* todos.get(sessionID)
    const vivas = lista.filter((t) => t.status === "pending" || t.status === "in_progress")
    if (!vivas.length) return
    yield* todos.update({
      sessionID,
      todos: lista.map((t) => (vivas.includes(t) ? { ...t, status: "cancelled" } : t)),
    })
    return vivas.map((t) => ({ content: t.content, id: t.id, status: t.status }))
  })

  /**
   * Marca lo que quedó sin contestar cuando la persona detuvo, hasta `corte`. Va en la transacción que anota la parada, así que se rehace
   * entera si esa falla o si el motor se cierra antes. Repetirla no cambia nada.
   */
  const marcar = Effect.fn("DetenerPedidos.marcar")(function* (marca: Parada.Marca, corte: number) {
    const { sessionID, hora } = marca
    // Basta con llegar al pedido que contestó la última respuesta terminada: lo anterior ya se atendió.
    let contestado: MessageID | undefined
    const msgs = yield* leer(sessionID, (m) => {
      if (contestado) return m.info.id === contestado
      if (m.info.role === "assistant" && cierra(m, hora)) contestado = m.info.parentID
      return false
    })
    const base = contestado ? msgs.findIndex((m) => m.info.id === contestado) : -1
    const respuesta = contestado
      ? msgs.findIndex(
          (m, i) => i > base && m.info.role === "assistant" && cierra(m, hora) && m.info.parentID === contestado,
        )
      : -1
    const avisos = yield* Parada.mensajesDeAviso(db, sessionID)
    const cubre = (m: SessionV1.WithParts) =>
      m.info.time.created <= corte &&
      !marca.posteriores.has(m.info.id) &&
      !Detenido.vigente(m) &&
      !PedidoGuardado.orden(m)
    type Nuevo = { m: SessionV1.WithParts; i: number; tipo: "pedido" | "aviso" }
    const nuevos = msgs.flatMap((m, i): Nuevo[] => {
      if (i <= base || m.info.role !== "user" || m.info.noReply || !cubre(m)) return []
      // Un pedido guardado justo antes de esa respuesta quedó delante de ella sin que lo tuviera en cuenta.
      if (Continuidad.pedidoReal(m)) return [{ m, i, tipo: "pedido" }]
      return i > respuesta && sigueElPedido(m) && !avisos.has(m.info.id) ? [{ m, i, tipo: "aviso" }] : []
    })
    const pedidos = nuevos.filter((n) => n.tipo === "pedido")
    const primero = pedidos[0]
    const planeo =
      !!primero &&
      msgs.some(
        (m, i) =>
          i > primero.i &&
          m.info.role === "assistant" &&
          m.info.time.created <= hora &&
          m.parts.some((p) => p.type === "tool" && p.tool === "todowrite" && p.state.status === "completed"),
      )
    const tareas = planeo ? yield* cancelarTareas(sessionID) : undefined
    for (const { m, tipo } of nuevos) yield* poner(m, { tipo, hora, ...(m === primero?.m && tareas ? { tareas } : {}) })
    if (primero)
      yield* marcarResumenes(
        sessionID,
        msgs,
        pedidos.map((n) => n.m),
        primero.i,
        hora,
      )
    // Los que marcó otra vuelta de esta misma parada pueden no tener copia todavía.
    const sinCopia = msgs.filter((m) => Detenido.es(m) && Detenido.datos(m)?.hora === hora && !Detenido.datos(m)?.ruta)
    return [...sinCopia, ...pedidos.map((n) => n.m)].map((m) => m.info)
  })

  /** Un resumen hecho a mitad del pedido lo cuenta como trabajo en curso. Se sustituye por lo que consta guardado. */
  const marcarResumenes = Effect.fnUntraced(function* (
    sessionID: SessionID,
    msgs: SessionV1.WithParts[],
    detenidos: SessionV1.WithParts[],
    desde: number,
    hora: number,
  ) {
    const resumidos = msgs.flatMap((m, i) => {
      if (i <= desde || !Continuidad.marcador(m) || Detenido.vigente(m)) return []
      const resumen = msgs.find(
        (r) => r.info.role === "assistant" && r.info.parentID === m.info.id && MessageV2.completedSummary(r),
      )
      if (!resumen) return []
      // Si el pedido quedó entero en la cola, el resumen es de lo anterior.
      const cola = m.parts.find((p) => p.type === "compaction")?.tail_start_id
      const inicio = cola ? msgs.findIndex((x) => x.info.id === cola) : i
      const contados = detenidos.filter((d) => msgs.indexOf(d) < i && (inicio < 0 || msgs.indexOf(d) < inicio))
      if (cola && inicio < 0) return []
      return contados.length ? [{ marcador: m, resumen, pedidos: contados.map((d) => Continuidad.identidad(d)) }] : []
    })
    if (!resumidos.length) return
    const propios = new Set(resumidos.map((r) => r.resumen.info.id))
    const previo = (m: SessionV1.WithParts) => MessageV2.completedSummary(m) && !propios.has(m.info.id)
    const todo = yield* leer(
      sessionID,
      (m) => previo(m) && msgs.every((x) => x.info.id !== m.info.id || msgs.indexOf(x) < desde),
    )
    const anterior = todo[0] && previo(todo[0]) ? todo[0] : undefined
    const visibles = todo.filter((m) => !Continuidad.marcador(m) && !(m.info.role === "assistant" && m.info.summary))
    const inicioDetenido = visibles.findIndex((m) => m.info.id === msgs[desde]!.info.id)
    for (const r of resumidos) {
      const hasta = visibles.findIndex((m) => m.info.time.created >= r.marcador.info.time.created)
      const texto = ResumenDegradado.sinPedido({
        messages: hasta < 0 ? visibles : visibles.slice(0, hasta),
        detenidos: Math.max(0, inicioDetenido),
        previousSummary: anterior && MessageV2.summaryText(anterior),
      })
      yield* poner(r.marcador, { tipo: "resumen", hora })
      yield* poner(r.resumen, { tipo: "resumen", hora, pedidos: r.pedidos, texto })
    }
  })

  /** Deja a mano lo que decía cada pedido. Es una ayuda: sin ella el aviso dice que se lo pidan a la persona. */
  const copiar = Effect.fn("DetenerPedidos.copiar")(function* (pedidos: readonly SessionV1.WithParts["info"][]) {
    for (const info of pedidos) {
      if (info.role !== "user") continue
      const guardadas = yield* MessageV2.parts(info.id).pipe(Effect.provideService(Database.Service, database))
      const texto = Detenido.original({ info, parts: guardadas })
      if (!texto) continue
      const ruta = yield* copiaLegible(deps, info, texto)
      if (!ruta) continue
      yield* db.transaction(
        () =>
          Effect.gen(function* () {
            const partes = yield* MessageV2.parts(info.id).pipe(Effect.provideService(Database.Service, database))
            // Entretanto pudo borrarse o retomarse.
            const d = Detenido.vigente({ parts: partes })
            if (d) yield* poner({ info, parts: partes }, { ...d, ruta })
          }),
        { behavior: "immediate" },
      )
    }
  })

  /** La persona pidió seguir: lo último que detuvo vuelve a valer tal como lo escribió, con sus tareas. `id`: el mensaje que lo pide. */
  const retomar = Effect.fn("DetenerPedidos.retomar")(function* (sessionID: SessionID, id: MessageID) {
    const msgs = yield* leer(sessionID, (m) => m.info.id !== id && Continuidad.pedidoReal(m))
    const marcados = msgs.flatMap((m) => {
      const d = Detenido.vigente(m)
      return d ? [{ m, d }] : []
    })
    const hora = marcados.findLast((x) => x.d.tipo === "pedido")?.d.hora
    if (hora === undefined) return
    const suyos = marcados.filter((x) => x.d.hora === hora)
    for (const { m, d } of suyos) yield* poner(m, { ...d, retomado: true })
    const tareas = suyos.flatMap((x) => x.d.tareas ?? [])
    if (tareas.length) {
      const lista = yield* todos.get(sessionID)
      yield* todos.update({
        sessionID,
        todos: lista.map((t) => {
          const antes = t.status === "cancelled" ? tareas.find((x) => Todo.mismaTarea(x, t)) : undefined
          return antes ? { ...t, status: antes.status } : t
        }),
      })
    }
    // Un resumen hecho después de detener ya no lo cuenta: su texto va con el mensaje que lo retoma.
    const aLaVista = new Set(
      (yield* MessageV2.filterCompactedEffect(sessionID).pipe(Effect.provideService(Database.Service, database))).map(
        (m) => m.info.id,
      ),
    )
    const ocultos = suyos.filter((x) => x.d.tipo === "pedido" && !aLaVista.has(x.m.info.id))
    // Si el resumen se hizo a mitad de ese pedido, lo cuenta con sus palabras y con su cita.
    if (!ocultos.length || suyos.some((x) => x.d.tipo === "resumen" && aLaVista.has(x.m.info.id))) return
    const textos: string[] = []
    for (const { m } of ocultos) {
      const parts = yield* MessageV2.parts(m.info.id).pipe(Effect.provideService(Database.Service, database))
      textos.push(Detenido.original({ info: m.info, parts }))
    }
    return textos.join("\n\n")
  })

  return { marcar, copiar, retomar }
}

export * as DetenerPedidos from "./detener-pedidos"
