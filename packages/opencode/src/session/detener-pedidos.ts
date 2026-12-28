// Guarda y retira la marca de los pedidos que la persona detuvo. Qué significa cada marca y qué lee el modelo está en `detenido.ts`.
import path from "path"
import { Database } from "@opencode-ai/core/database/database"
import { MessageTable, PartTable } from "@opencode-ai/core/session/sql"
import { AbortedError, SessionV1 } from "@opencode-ai/core/v1/session"
import { and, eq, sql } from "drizzle-orm"
import { Effect, Semaphore } from "effect"
import { InstanceState } from "@/effect/instance-state"
import type { Agent } from "@/agent/agent"
import { Permission } from "@/permission"
import { Afirmaciones } from "./afirmaciones"
import { CierreTurno } from "./cierre-turno"
import { ComprobacionCambio } from "./comprobacion-cambio"
import { Continuidad } from "./continuidad"
import { Detenido } from "./detenido"
import { Vuelta } from "./vuelta"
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

/** Los mensajes de la conversación que están anulados ahora, sin contar los resúmenes. */
export const anulados = Effect.fn("DetenerPedidos.anulados")(function* (
  db: Database.Interface["db"],
  sessionID: SessionID,
) {
  const filas = yield* db
    .select({ mensaje: PartTable.message_id, data: PartTable.data })
    .from(PartTable)
    .where(and(eq(PartTable.session_id, sessionID), sql`instr(${PartTable.data}, ${`"${Detenido.MARCA}"`}) > 0`))
    .all()
    .pipe(Effect.orDie)
  return filas.flatMap((x) => {
    const tipo = Detenido.vigente({ parts: [x.data as SessionV1.Part] })?.tipo
    return tipo === "pedido" || tipo === "aviso" ? [x.mensaje] : []
  })
})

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
  const ruta = PedidoPendiente.nuevaRuta(user.id)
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
  const copiasDeUnaEnUna = Semaphore.makeUnsafe(1)
  const leer = (sessionID: SessionID, hasta?: (m: SessionV1.WithParts) => boolean) =>
    MessageV2.stream(sessionID, hasta).pipe(
      Effect.provideService(Database.Service, database),
      Effect.map((msgs) => msgs.toReversed()),
    )

  /** Los ayudantes de esta conversación. Una duplicada nombra también a los de la original, que siguen siendo de ella. */
  const propios = (sessionID: SessionID, msgs: readonly SessionV1.WithParts[]) =>
    Effect.filter(ayudantes(msgs), (id) =>
      sessions.get(id).pipe(
        Effect.map((s) => s.parentID === sessionID),
        Effect.orElseSucceed(() => false),
      ),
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
    const lejanos: SessionV1.Info[] = []
    if (primero) {
      const detenidos = new Set(nuevos.map((n) => n.m.info.id))
      // Con el reloj justo, la respuesta que se corta pudo crearse un instante después de pulsar Detener.
      const suyas = msgs.filter(
        (m, i) =>
          i > primero.i &&
          m.info.role === "assistant" &&
          // Lo que contestó a un pedido ya terminado es de ese, aunque este se guardara justo antes.
          (detenidos.has(m.info.parentID) || (m.info.time.created <= hora && m.info.parentID !== cierre?.parentID)),
      )
      const canceladas = suyas.some(lista) ? yield* cancelarTareas(sessionID, primero.m.info.id) : undefined
      for (const { m, tipo } of nuevos)
        yield* poner(m, {
          tipo,
          hora,
          copias: Detenido.datos(m)?.copias,
          ...(m === primero.m && canceladas ? { tareas: canceladas } : {}),
        })
      // La lista se escribió antes que las marcas, y sin ellas no se sabe qué tareas son de este pedido.
      if (canceladas) yield* Vuelta.guardarTareas(db, sessionID)
      for (const m of suyas) if (libre(m) && !m.info.summary) yield* poner(m, { tipo: "respuesta", hora })
      // Si lo detenido era el mensaje que retomó otro pedido, ese también vuelve a quedar detenido, por lejos que esté.
      const deNuevo = (d: Detenido.Datos) => detenidos.has(d.retomado as MessageID)
      if ((yield* retomadores(sessionID)).some((id) => detenidos.has(id)))
        lejanos.push(...(yield* cambiar(yield* leer(sessionID), deNuevo, undefined, hora)))
      // Después de anularlos todos: lo que ocupa el lugar de esos resúmenes no puede citar ninguno.
      yield* marcarResumenes(
        sessionID,
        msgs,
        nuevos.map((n) => n.m),
        primero.i,
        hora,
      )
      // El encargo a un ayudante es parte del pedido: si después se le vuelve a hablar, tampoco debe leerlo como orden.
      for (const hija of yield* propios(sessionID, suyas)) {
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
    // También los que marcó otra vuelta de esta misma parada: pudo cortarse antes de retirar sus copias.
    const marcados = msgs.filter((m) => m.info.role === "user" && Detenido.vigente(m)?.hora === hora)
    return [...marcados, ...nuevos.map((n) => n.m)].map((m) => m.info).concat(lejanos, deAyudantes)
  })

  /** Un resumen hecho a mitad del pedido lo cuenta como trabajo en curso. Se sustituye por lo que consta guardado. */
  const marcarResumenes = Effect.fnUntraced(function* (
    sessionID: SessionID,
    msgs: SessionV1.WithParts[],
    detenidos: SessionV1.WithParts[],
    desde: number,
    hora: number,
  ) {
    // También los que se habían retomado, que pueden estar más atrás: el resumen los cita igual.
    if (!msgs.some((m, i) => i > desde && Continuidad.marcador(m) && !Detenido.vigente(m))) return
    const todos = yield* anulados(db, sessionID)
    const indices = new Map(msgs.map((m, i) => [m.info.id, i]))
    // Un reintento válido se guarda antes de retirar el primer cierre. Tras un corte pueden
    // coexistir ambos, y si uno desaparece cualquiera de los dos puede volver a leerse.
    const cierres = new Map<MessageID, SessionV1.WithParts[]>()
    for (const r of msgs) {
      if (r.info.role !== "assistant" || !MessageV2.completedSummary(r)) continue
      const grupo = cierres.get(r.info.parentID)
      if (grupo) grupo.push(r)
      else cierres.set(r.info.parentID, [r])
    }
    type Resumido = { marcador: SessionV1.WithParts; resumenes: SessionV1.WithParts[] }
    const resumidos = msgs.flatMap((m, i): Resumido[] => {
      if (i <= desde || !Continuidad.marcador(m) || Detenido.vigente(m)) return []
      const grupo = cierres.get(m.info.id)
      if (!grupo) return []
      // También si el pedido quedó entero detrás: quien resume lo ve igualmente en las citas y en la lista de tareas.
      const resumenes = grupo.filter((resumen) => {
        const no = new Set(Detenido.noCuenta(resumen, m))
        return todos.some((id) => !no.has(id) && (indices.get(id) ?? -1) < i)
      })
      // El marcador puede contener tareas pendientes aunque los cierres ya excluyan el pedido.
      return [{ marcador: m, resumenes }]
    })
    if (!resumidos.length) return
    const pedidos = [...new Set([...todos, ...detenidos.map(Continuidad.identidad)])]
    const propios = new Set(resumidos.flatMap((r) => r.resumenes.map((m) => m.info.id)))
    const previo = (m: SessionV1.WithParts) => MessageV2.completedSummary(m) && !propios.has(m.info.id)
    // Se lee hasta el resumen anterior y, si dejó mensajes enteros sin contarlos, hasta el primero de ellos.
    let anterior: SessionV1.WithParts | undefined
    let hastaId: string | undefined
    const todo = yield* leer(sessionID, (m) => {
      if (hastaId) return m.info.id === hastaId
      if (anterior) {
        if (m.info.id !== (anterior.info.role === "assistant" ? anterior.info.parentID : undefined)) return false
        hastaId = m.parts.find((p) => p.type === "compaction")?.tail_start_id
        return !hastaId || hastaId === m.info.id
      }
      if (previo(m) && msgs.every((x) => x.info.id !== m.info.id || msgs.indexOf(x) < desde)) anterior = m
      return false
    })
    const visibles = todo.filter((m) => !Continuidad.marcador(m) && !(m.info.role === "assistant" && m.info.summary))
    const inicioDetenido = visibles.findIndex((m) => m.info.id === msgs[desde]!.info.id)
    for (const r of resumidos) {
      yield* poner(r.marcador, { tipo: "resumen", hora })
      if (!r.resumenes.length) continue
      const hasta = visibles.findIndex((m) => m.info.time.created >= r.marcador.info.time.created)
      const texto = ResumenDegradado.sinPedido({
        messages: (hasta < 0 ? visibles : visibles.slice(0, hasta)).map((m, i) =>
          i < inicioDetenido
            ? m
            : { ...m, parts: m.parts.flatMap(m.info.role === "assistant" ? Detenido.hechos : Detenido.sinOrden) },
        ),
        detenidos: Math.max(0, inicioDetenido),
        previousSummary: anterior && MessageV2.summaryText(anterior),
      })
      for (const resumen of r.resumenes) yield* poner(resumen, { tipo: "resumen", hora, pedidos, texto })
    }
  })

  /**
   * La compactación pudo dejar en disco una copia del pedido para que el agente la leyera entera. Detenido, esa copia es la orden otra vez: se
   * retira y su texto queda en la marca, de donde vuelve al mismo sitio si la persona lo retoma. Va después de guardar el cambio y de una en
   * una, y cada vuelta mira lo que consta entonces: una limpieza que llegue tarde no quita lo que ya se retomó.
   */
  const ajustarCopias = Effect.fn("DetenerPedidos.ajustarCopias")(
    function* (mensajes: readonly SessionV1.Info[]) {
      if (!mensajes.length) return
      const enDisco = yield* Effect.promise(() => PedidoPendiente.copias(new Set(mensajes.map((m) => m.id))))
      for (const info of mensajes) {
        const estado = yield* db.transaction(
          () =>
            Effect.gen(function* () {
              const parts = yield* MessageV2.parts(info.id).pipe(Effect.provideService(Database.Service, database))
              const d = Detenido.datos({ parts })
              if (!d || d.retomado !== undefined) return { vale: true, copias: d?.copias ?? {} }
              const nuevas = enDisco.filter((c) => c.de === info.id && d.copias?.[c.ruta] !== c.texto)
              const copias = { ...d.copias, ...Object.fromEntries(nuevas.map((c) => [c.ruta, c.texto])) }
              if (nuevas.length) yield* poner({ info, parts }, { ...d, copias })
              return { vale: false, copias }
            }),
          { behavior: "immediate" },
        )
        for (const [ruta, texto] of Object.entries(estado.copias))
          yield* Effect.promise(() =>
            estado.vale ? PedidoPendiente.reponer(ruta, texto) : PedidoPendiente.quitar(ruta),
          )
      }
    },
    (efecto) => copiasDeUnaEnUna.withPermits(1)(efecto),
    Effect.uninterruptible,
  )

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

  /** Los mensajes con los que se retomó algo en esta conversación. `instr` evita interpretar el JSON de cada parte de una muy larga. */
  const retomadores = Effect.fnUntraced(function* (sessionID: SessionID) {
    const filas = yield* db
      .select({ data: PartTable.data })
      .from(PartTable)
      .where(and(eq(PartTable.session_id, sessionID), sql`instr(${PartTable.data}, '"retomado"') > 0`))
      .all()
      .pipe(Effect.orDie)
    return [
      ...new Set(
        filas.flatMap((x) => {
          const id = Detenido.datos({ parts: [x.data as SessionV1.Part] })?.retomado
          return id ? [MessageID.make(id)] : []
        }),
      ),
    ]
  })

  /**
   * Un pedido detenido y lo que se encargó por él a sus ayudantes se retoman, o se vuelven a detener, a la vez. Devuelve los mensajes que
   * cambiaron, para `ajustarCopias`.
   */
  const cambiar = Effect.fnUntraced(function* (
    msgs: readonly SessionV1.WithParts[],
    suyo: (d: Detenido.Datos, m: SessionV1.WithParts) => boolean,
    retomado: MessageID | undefined,
    /** Al volver a detenerlo, la hora de esa parada: se retoma junto con lo demás que detuvo. */
    hora?: number,
  ) {
    const vistas = new Set<SessionID>()
    const cambiados: SessionV1.Info[] = []
    let grupos: { sessionID: SessionID; msgs: readonly SessionV1.WithParts[] }[] = msgs[0]
      ? [{ sessionID: msgs[0].info.sessionID, msgs }]
      : []
    while (grupos.length) {
      const hijas: SessionID[] = []
      for (const grupo of grupos) {
        vistas.add(grupo.sessionID)
        const suyos = grupo.msgs.flatMap((m) => {
          const d = Detenido.datos(m)
          return d && suyo(d, m) ? [{ m, d }] : []
        })
        for (const { m, d } of suyos) yield* poner(m, { ...d, retomado, hora: hora ?? d.hora })
        cambiados.push(...suyos.map((x) => x.m.info).filter((info) => info.role === "user"))
        yield* devolverTareas(
          grupo.sessionID,
          suyos.flatMap((x) => x.d.tareas ?? []),
          retomado !== undefined,
        )
        hijas.push(
          ...(yield* propios(
            grupo.sessionID,
            suyos.map((x) => x.m),
          )).filter((id) => !vistas.has(id)),
        )
      }
      grupos = []
      for (const sessionID of new Set(hijas)) grupos.push({ sessionID, msgs: yield* leer(sessionID) })
    }
    return cambiados
  })

  /** Un pedido de verdad, no una nota ni el resultado de un trabajo de fondo. */
  const deLaPersona = (m: SessionV1.WithParts, avisos: ReadonlySet<string>) =>
    !(m.info.role === "user" && m.info.noReply) && !avisos.has(m.info.id) && Continuidad.pedidoReal(m)

  /** Deshacer el mensaje con el que se retomó devuelve lo detenido a como estaba. */
  const deshacerRetomados = Effect.fn("DetenerPedidos.deshacerRetomados")(function* (sessionID: SessionID) {
    // En un ayudante, el mensaje que lo retomó está en la conversación de quien le encargó el trabajo.
    const cambiados: SessionV1.Info[] = []
    for (const id of yield* retomadores(sessionID)) {
      const sigue = yield* db
        .select({ id: MessageTable.id })
        .from(MessageTable)
        .where(eq(MessageTable.id, id))
        .get()
        .pipe(Effect.orDie)
      if (!sigue) cambiados.push(...(yield* cambiar(yield* leer(sessionID), (d) => d.retomado === id, undefined)))
    }
    return cambiados
  })

  /**
   * La persona pidió seguir: lo último que detuvo vuelve a valer tal como lo escribió, con sus tareas. `id`: el mensaje que lo pide.
   * `loDetenido`: dijo que era eso, así que se busca aunque después haya escrito otras cosas.
   */
  const retomar = Effect.fn("DetenerPedidos.retomar")(function* (
    sessionID: SessionID,
    id: MessageID,
    loDetenido: boolean,
  ) {
    const avisos = yield* Parada.mensajesDeAviso(db, sessionID)
    let hallado: number | undefined
    let hablado = false
    const cercanos = yield* leer(sessionID, (m) => {
      if (m.info.id === id) return false
      const d = Detenido.datos(m)
      if (d && (d.tipo === "pedido" || d.tipo === "aviso")) {
        if (hallado !== undefined && d.hora !== hallado) return true
        hallado = d.hora
        // Ya se retomó: lo que se detuvo antes de eso es otra cosa.
        return d.retomado !== undefined
      }
      if (!deLaPersona(m, avisos)) return false
      hablado ||= hallado === undefined
      return hallado !== undefined || !loDetenido
    })
    const hora = cercanos.map(Detenido.vigente).findLast((d) => d?.tipo === "pedido" || d?.tipo === "aviso")?.hora
    if (hora === undefined) return { cambiados: [] }
    // Si se detuvo el mensaje que retomaba un pedido, ese pedido está más atrás, con otros en medio.
    const marcas = yield* db
      .select({ mensaje: PartTable.message_id })
      .from(PartTable)
      .where(and(eq(PartTable.session_id, sessionID), sql`instr(${PartTable.data}, ${`"hora":${hora}`}) > 0`))
      .all()
      .pipe(Effect.orDie)
    const lejos = marcas.some((x) => !cercanos.some((m) => m.info.id === x.mensaje))
    const msgs = lejos ? yield* leer(sessionID) : cercanos
    const suyos = msgs.flatMap((m) => {
      const d = Detenido.vigente(m)
      return d?.hora === hora ? [{ m, d }] : []
    })
    const cambiados = yield* cambiar(msgs, (d) => d.hora === hora && d.retomado === undefined, id)
    // Un resumen hecho después de detener ya no lo cuenta: su texto va con el mensaje que lo retoma.
    const vista = yield* MessageV2.filterCompactedEffect(sessionID).pipe(
      Effect.provideService(Database.Service, database),
    )
    const aLaVista = new Set(vista.map((m) => m.info.id))
    const citas = vista.flatMap(Detenido.citas)
    // Con otros mensajes en medio, también: «lo que detuve» ya no se distingue de lo demás.
    // Lo mismo con lo que se ejecutó por él: se lee guardado, porque la vista de lo detenido omite el comando que se cortó.
    const tapadas = yield* Effect.forEach(
      suyos.filter((x) => x.d.tipo === "respuesta" && !aLaVista.has(x.m.info.id)),
      ({ m }) =>
        MessageV2.parts(m.info.id).pipe(
          Effect.provideService(Database.Service, database),
          Effect.map((parts) => ({ info: m.info, parts })),
        ),
    )
    const ejecutado = ResumenDegradado.ejecutado(tapadas)
    const ocultos = suyos.filter((x) => x.d.tipo === "pedido" && (hablado || lejos || !aLaVista.has(x.m.info.id)))
    const textos: string[] = []
    for (const { m } of ocultos) {
      const parts = yield* MessageV2.parts(m.info.id).pipe(Effect.provideService(Database.Service, database))
      const original = { info: m.info, parts }
      const texto = Detenido.original(original)
      const origen = Continuidad.identidad(original)
      // Un resumen hecho a mitad de ese pedido puede traerlo entre sus citas. Si está entero y es lo último que se habló, no se repite.
      if (hablado || !citas.some((cita) => cita.origen === origen && cita.texto.includes(texto))) textos.push(texto)
    }
    return { cambiados, texto: textos.join("\n\n") || undefined, ejecutado }
  })

  return { marcar, ajustarCopias, retomar, deshacerRetomados }
}

export * as DetenerPedidos from "./detener-pedidos"
