// Guarda y retira la marca de los pedidos que la persona detuvo. Qué significa cada marca y qué lee el modelo está en `detenido.ts`.
import path from "path"
import { Database } from "@opencode-ai/core/database/database"
import { MessageTable, PartTable } from "@opencode-ai/core/session/sql"
import { AbortedError, SessionV1 } from "@opencode-ai/core/v1/session"
import { and, eq, sql } from "drizzle-orm"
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
import { MessageID, PartID, SessionID } from "./schema"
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
  Detenido.SIGUE,
]

const sigueElPedido = (m: SessionV1.WithParts) =>
  Continuidad.reanudacion(m) ||
  m.parts.some((p) => p.type === "text" && p.synthetic && AVISOS.some((clave) => p.metadata?.[clave] !== undefined))

/**
 * ¿Terminó el turno con esta respuesta? Una parada no lo termina, y con llamadas propias por contestar el modelo aún tenía que leer su resultado.
 * `ultima`: es la última respuesta a ese pedido. Un permiso rechazado o una pregunta descartada acaban el turno ahí, sin otro cierre, salvo que ya
 * hubiera otro mensaje esperando (`siguiente`: cuándo se escribió): entonces el motor siguió con los dos.
 */
function cierra(m: SessionV1.WithParts, ultima: boolean, siguiente: number | undefined) {
  if (m.info.role !== "assistant" || m.info.summary) return false
  if (m.info.error) return !AbortedError.isInstance(m.info.error)
  if (m.info.structured !== undefined) return true
  const esperaba = siguiente !== undefined && siguiente < (m.info.time.completed ?? Infinity)
  if (ultima && !esperaba && CierreTurno.huboRechazo([m], m.info.parentID)) return true
  return (
    CierreTurno.finalizo(m.info.finish) &&
    !m.parts.some((p) => p.type === "tool" && !p.metadata?.providerExecuted && !CierreTurno.interrumpida(p))
  )
}

const viva = (t: { status: string }) => t.status === "pending" || t.status === "in_progress"

const lista = (m: SessionV1.WithParts) =>
  m.parts.some((p) => p.type === "tool" && p.tool === "todowrite" && p.state.status === "completed")

/** Las sesiones de los ayudantes a los que se encargó trabajo en estas respuestas. */
const ayudantes = (msgs: readonly SessionV1.WithParts[]) => [
  ...new Set(
    msgs.flatMap((m) =>
      m.parts.flatMap((p) => {
        const id =
          p.type === "tool" && p.tool === "task" && "metadata" in p.state ? p.state.metadata?.sessionId : undefined
        return typeof id === "string" ? [SessionID.make(id)] : []
      }),
    ),
  ),
]

/** La lista de tareas sin las que canceló una parada: al modelo no le llegan ni siquiera como canceladas, porque su texto es la orden. */
export const tareas = Effect.fn("DetenerPedidos.tareas")(function* (
  deps: { db: Database.Interface["db"]; todos: Todo.Interface },
  sessionID: SessionID,
) {
  const todas = yield* deps.todos.get(sessionID)
  if (!todas.some((t) => t.status === "cancelled")) return todas
  const marcas = yield* deps.db
    .select({ data: PartTable.data })
    .from(PartTable)
    .where(
      and(
        eq(PartTable.session_id, sessionID),
        sql`json_extract(${PartTable.data}, ${`$.metadata.${Detenido.MARCA}.tareas`}) is not null`,
      ),
    )
    .all()
    .pipe(Effect.orDie)
  const anuladas = marcas.flatMap((fila) => Detenido.vigente({ parts: [fila.data as SessionV1.Part] })?.tareas ?? [])
  return todas.filter((t) => t.status !== "cancelled" || !anuladas.some((a) => Todo.mismaTarea(a, t)))
})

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

  /**
   * Las tareas que ese turno dejó a medias se cancelan, para que ni la app ni el modelo las sigan contando. Las que ya estaban en un plan
   * anterior se quedan como estaban. Devuelve las canceladas con su estado.
   */
  const cancelarTareas = Effect.fnUntraced(function* (sessionID: SessionID, desde: MessageID) {
    let empezado = false
    const previo = (yield* leer(sessionID, (m) => {
      if (m.info.id === desde) empezado = true
      return empezado && !Detenido.vigente(m) && lista(m)
    }))[0]
    const llamada = previo?.parts.findLast(
      (p) => p.type === "tool" && p.tool === "todowrite" && p.state.status === "completed",
    )
    const entrada =
      llamada?.type === "tool" && previo!.info.id !== desde && !Detenido.vigente(previo!)
        ? llamada.state.input.todos
        : []
    const previas = (Array.isArray(entrada) ? entrada : []) as Todo.Info[]
    const todas = yield* todos.get(sessionID)
    const cambios = todas.map((t) => {
      if (!viva(t)) return t
      const antes = previas.find((x) => Todo.mismaTarea(x, t))
      return { ...t, status: antes && viva(antes) ? antes.status : "cancelled" }
    })
    const canceladas = todas.filter((_, i) => viva(todas[i]!) && cambios[i]!.status === "cancelled")
    if (!canceladas.length) return
    yield* todos.update({ sessionID, todos: cambios })
    return canceladas.map((t) => ({ content: t.content, id: t.id, status: t.status }))
  })

  /**
   * Marca lo que quedó sin contestar cuando la persona detuvo, hasta `corte`. Va en la transacción que anota la parada, así que se rehace
   * entera si esa falla o si el motor se cierra antes. Repetirla no cambia nada.
   */
  const marcar = Effect.fn("DetenerPedidos.marcar")(function* (
    marca: Parada.Marca,
    corte: number,
    vistas: Set<SessionID> = new Set(),
  ): Effect.fn.Return<SessionV1.Info[]> {
    const { sessionID, hora } = marca
    vistas.add(sessionID)
    // Basta con llegar al pedido que contestó la última respuesta terminada: lo anterior ya se atendió.
    let cierre: SessionV1.Assistant | undefined
    let siguiente: number | undefined
    const padres = new Set<MessageID>()
    const msgs = yield* leer(sessionID, (m) => {
      if (cierre && m.info.id === cierre.parentID) return true
      if (m.info.role === "user" && !m.info.noReply) siguiente = m.info.time.created
      if (m.info.role !== "assistant" || m.info.time.created > hora) return false
      const ultima = !padres.has(m.info.parentID)
      padres.add(m.info.parentID)
      if (!cierra(m, ultima, siguiente)) return false
      // Si el pedido de ese cierre se borró, el turno terminado anterior ya queda fuera.
      if (cierre) return m.info.parentID !== cierre.parentID
      cierre = m.info
      return false
    })
    const respuesta = msgs.findIndex((m) => m.info.id === cierre?.id)
    const pedido = msgs.findIndex((m) => m.info.id === cierre?.parentID)
    const base = pedido < 0 ? respuesta : pedido
    const avisos = yield* Parada.mensajesDeAviso(db, sessionID)
    const libre = (m: SessionV1.WithParts) => {
      const d = Detenido.datos(m)
      // Lo que la persona retomó después de esta misma parada sigue en pie, aunque la parada se anote más tarde.
      return !d || (d.retomado !== undefined && (d.hora ?? 0) < hora)
    }
    const cubre = (m: SessionV1.WithParts) =>
      m.info.time.created <= corte && !marca.posteriores.has(m.info.id) && libre(m) && !PedidoGuardado.orden(m)
    type Nuevo = { m: SessionV1.WithParts; i: number; tipo: "pedido" | "aviso" }
    const nuevos = msgs.flatMap((m, i): Nuevo[] => {
      // El resultado de un trabajo de fondo es un dato, lo escriba como lo escriba quien lo entrega.
      if (i <= base || m.info.role !== "user" || m.info.noReply || avisos.has(m.info.id) || !cubre(m)) return []
      // Un pedido guardado justo antes de esa respuesta quedó delante de ella sin que lo tuviera en cuenta.
      if (Continuidad.pedidoReal(m)) return [{ m, i, tipo: "pedido" }]
      return i > respuesta && sigueElPedido(m) ? [{ m, i, tipo: "aviso" }] : []
    })
    const primero = nuevos[0]
    const deAyudantes: SessionV1.Info[] = []
    if (primero) {
      const suyas = msgs.filter((m, i) => i > primero.i && m.info.role === "assistant" && m.info.time.created <= hora)
      const canceladas = suyas.some(lista) ? yield* cancelarTareas(sessionID, primero.m.info.id) : undefined
      for (const { m, tipo } of nuevos)
        yield* poner(m, { tipo, hora, ...(m === primero.m && canceladas ? { tareas: canceladas } : {}) })
      for (const m of suyas)
        if (libre(m) && m.parts.some(Detenido.repiteOrden)) yield* poner(m, { tipo: "respuesta", hora })
      yield* marcarResumenes(
        sessionID,
        msgs,
        nuevos.map((n) => n.m),
        primero.i,
        hora,
      )
      // El encargo a un ayudante es parte del pedido: si después se le vuelve a hablar, tampoco debe leerlo como orden.
      for (const hija of ayudantes(suyas)) {
        if (vistas.has(hija)) continue
        // Se detuvo por su cuenta casi a la vez. Con la misma hora se reconoce como parte de este pedido, y se retoma con él.
        const desde = suyas.find((m) => ayudantes([m]).includes(hija))!.info.time.created
        for (const m of yield* leer(hija)) {
          const d = Detenido.vigente(m)
          if (d && (d.hora ?? 0) >= desde && d.hora !== hora) yield* poner(m, { ...d, hora })
        }
        const suya = { ...marca, sessionID: hija, corte: undefined, recuperada: true }
        const hasta = yield* Parada.corteDe(db, suya)
        if (hasta !== undefined) deAyudantes.push(...(yield* marcar(suya, hasta, vistas)))
      }
    }
    // Los que marcó otra vuelta de esta misma parada pueden no tener copia todavía.
    const sinCopia = msgs.filter((m) => Detenido.es(m) && Detenido.datos(m)?.hora === hora && !Detenido.datos(m)?.ruta)
    return [...sinCopia, ...nuevos.flatMap((n) => (n.tipo === "pedido" ? [n.m] : []))]
      .map((m) => m.info)
      .concat(deAyudantes)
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
      // También si el pedido quedó entero detrás: quien resume lo ve igualmente en las citas y en la lista de tareas.
      const contados = detenidos.filter((d) => msgs.indexOf(d) < i)
      return [{ marcador: m, resumen, pedidos: contados.flatMap((d) => [d.info.id, Continuidad.identidad(d)]) }]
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
        messages: (hasta < 0 ? visibles : visibles.slice(0, hasta)).map((m, i) =>
          i < inicioDetenido ? m : { ...m, parts: m.parts.map(Detenido.sinOrden) },
        ),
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

  const devolverTareas = Effect.fnUntraced(function* (
    sessionID: SessionID,
    suyas: NonNullable<Detenido.Datos["tareas"]>,
    devolver: boolean,
  ) {
    if (!suyas.length) return
    yield* todos.update({
      sessionID,
      todos: (yield* todos.get(sessionID)).map((t) => {
        const antes = suyas.find((x) => Todo.mismaTarea(x, t))
        if (!antes || (devolver ? t.status !== "cancelled" : !viva(t))) return t
        return { ...t, status: devolver ? antes.status : "cancelled" }
      }),
    })
  })

  /** Un pedido detenido y lo que se encargó por él a sus ayudantes se retoman, o se vuelven a detener, a la vez. */
  const cambiar = Effect.fnUntraced(function* (
    msgs: readonly SessionV1.WithParts[],
    suyo: (d: Detenido.Datos) => boolean,
    retomado: MessageID | undefined,
  ) {
    const vistas = new Set<SessionID>()
    let grupos: { sessionID: SessionID; msgs: readonly SessionV1.WithParts[] }[] = msgs[0]
      ? [{ sessionID: msgs[0].info.sessionID, msgs }]
      : []
    while (grupos.length) {
      const hijas: SessionID[] = []
      for (const grupo of grupos) {
        vistas.add(grupo.sessionID)
        const suyos = grupo.msgs.flatMap((m) => {
          const d = Detenido.datos(m)
          return d && suyo(d) ? [{ m, d }] : []
        })
        for (const { m, d } of suyos) yield* poner(m, { ...d, retomado })
        yield* devolverTareas(
          grupo.sessionID,
          suyos.flatMap((x) => x.d.tareas ?? []),
          retomado !== undefined,
        )
        hijas.push(...ayudantes(suyos.map((x) => x.m)).filter((id) => !vistas.has(id)))
      }
      grupos = []
      for (const sessionID of new Set(hijas)) grupos.push({ sessionID, msgs: yield* leer(sessionID) })
    }
  })

  /** Un pedido de verdad, no una nota ni el resultado de un trabajo de fondo. */
  const deLaPersona = (m: SessionV1.WithParts, avisos: ReadonlySet<string>) =>
    !(m.info.role === "user" && m.info.noReply) && !avisos.has(m.info.id) && Continuidad.pedidoReal(m)

  /** Deshacer el mensaje con el que se retomó devuelve lo detenido a como estaba. */
  const deshacerRetomados = Effect.fn("DetenerPedidos.deshacerRetomados")(function* (sessionID: SessionID) {
    const avisos = yield* Parada.mensajesDeAviso(db, sessionID)
    const msgs = yield* leer(sessionID, (m) => deLaPersona(m, avisos) && Detenido.datos(m)?.retomado === undefined)
    // En un ayudante, el mensaje que lo retomó está en la conversación de quien le encargó el trabajo.
    for (const id of new Set(msgs.flatMap((m) => Detenido.datos(m)?.retomado ?? []))) {
      const sigue = yield* db
        .select({ id: MessageTable.id })
        .from(MessageTable)
        .where(eq(MessageTable.id, MessageID.make(id)))
        .get()
        .pipe(Effect.orDie)
      if (!sigue) yield* cambiar(msgs, (d) => d.retomado === id, undefined)
    }
  })

  /** La persona pidió seguir: lo último que detuvo vuelve a valer tal como lo escribió, con sus tareas. `id`: el mensaje que lo pide. */
  const retomar = Effect.fn("DetenerPedidos.retomar")(function* (sessionID: SessionID, id: MessageID) {
    const avisos = yield* Parada.mensajesDeAviso(db, sessionID)
    const msgs = yield* leer(sessionID, (m) => m.info.id !== id && deLaPersona(m, avisos))
    const marcados = msgs.flatMap((m) => {
      const d = Detenido.vigente(m)
      return d ? [{ m, d }] : []
    })
    const hora = marcados.findLast((x) => x.d.tipo === "pedido" || x.d.tipo === "aviso")?.d.hora
    if (hora === undefined) return
    const suyos = marcados.filter((x) => x.d.hora === hora)
    yield* cambiar(msgs, (d) => d.hora === hora && d.retomado === undefined, id)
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

  return { marcar, copiar, retomar, deshacerRetomados }
}

export * as DetenerPedidos from "./detener-pedidos"
