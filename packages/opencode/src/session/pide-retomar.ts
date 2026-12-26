/**
 * ¿Pide este mensaje seguir con lo que la persona detuvo? Gramática cerrada sobre el mensaje entero, con sus palabras y pausas en orden:
 *
 *   mensaje := (cortesía)* orden (pausa orden)* (cortesía)*
 *   orden   := verbo de seguir en forma de orden + complemento que señala a lo detenido (opcional)
 *
 * Lo que no encaje entero no es una orden: el modelo lo lee con el aviso y decide. Por eso no hay listas de negaciones, tiempos pasados ni
 * preguntas: «la tarea sigue» no encaja porque nada con contenido puede ir delante del verbo, y «sigue con el informe» porque el complemento
 * no señala a lo detenido.
 *
 * Cuanto más dice el verbo por sí solo que se vuelve a lo de antes («retoma»), menos se exige al complemento. «Vuelve a», «haz», «quiero» o
 * «puedes» sirven para cualquier cosa, así que con ellos lo detenido tiene que ir nombrado (`DETENIDO`).
 */

const o = (...formas: string[]) => `(?:${formas.join("|")})`
const quiza = (forma: string) => `(?: ${forma})?`

// Lo que señala a lo detenido.
const NOMBRE = o(
  "pedido",
  "tarea",
  "encargo",
  "trabajo",
  "mensaje",
  "proceso",
  "orden",
  "solicitud",
  "petici[oó]n",
  "instrucci[oó]n",
)
const PARADO = o("detenid[oa]", "parad[oa]", "cancelad[oa]", "interrumpid[oa]", "pausad[oa]", "suspendid[oa]")
const PARTICIPIO = o(PARADO, "pendiente")
const PARE = o(
  "detuve",
  "par[eé]",
  "cancel[eé]",
  "cort[eé]",
  "interrump[ií]",
  "paus[eé]",
  "anul[eé]",
  "suspend[ií]",
  "fren[eé]",
)
const DETUVE = o(PARE, "dej[eé]")
const A_MEDIAS = o("a medias", "pendiente", "sin terminar", "en pausa")
const PEDI = "(?:ped[ií]|encargu[eé]|mand[eé]|di|hab[ií]a (?:pedido|encargado|mandado|dado))"
/** Dice que la persona lo detuvo, o que quedó a medias. */
const QUE_PARE =
  "que " +
  o(
    `(?:yo )?(?:te )?${PARE}` + quiza(o("antes", "reci[eé]n", "sin querer", "por error", A_MEDIAS)),
    `te ${PEDI} antes de (?:detener|parar|cancelar|cortar|interrumpir)(?:te|l[oa])`,
    "(?:he|hab[ií]a) (?:detenido|parado|cancelado|cortado|interrumpido|pausado|anulado)" + quiza(A_MEDIAS),
    "acabo de (?:detener|parar|cancelar|cortar|interrumpir|pausar|anular)",
    "detuvimos" + quiza(A_MEDIAS),
    "(?:dej[eé]|dejaste|dejamos|qued[oó]) " + A_MEDIAS,
    "se (?:detuvo|cort[oó]|interrumpi[oó]|par[oó])",
  )
const QUE_HACIAS =
  "que " + o("(?:t[uú] )?(?:estabas|ibas|ven[ií]as)" + quiza("haciendo"), "est[aá]bamos" + quiza("haciendo"))
const RELATIVO = o(
  QUE_PARE,
  QUE_HACIAS,
  "que estaban? haciendo",
  `que te ${PEDI}` + quiza("antes"),
  "que (?:yo )?(?:te )?dej[eé]" + quiza(o("antes", "reci[eé]n")),
  "que (?:he|hab[ií]a) dejado" + quiza(A_MEDIAS),
  "que (?:dejamos|dejaste)",
)
const EL = "(?:(?:el|la|mi|tu|es[ea]|est[ea]|aquel|aquella) )?"
const nombrada = (que: string) => `${EL}(?:(?:[uú]ltim[oa]|mism[oa]) )?${NOMBRE} ${que}`
const DETUVE_EN = "(?:stopped|paused|cancell?ed|interrupted)"
const TAREA_EN = "(?:task|request|work|job|assignment)"

/**
 * Cada manera de nombrar algo se cambia por una letra antes de mirar la orden: así la gramática de las órdenes es corta y rápida. El texto ya
 * está en minúsculas, de modo que una mayúscula solo puede ser una de estas. De arriba abajo, de lo más concreto a lo más vago.
 */
const NOMBRES = {
  // El artículo portugués distingue «o pedido» del español «pedido» y sus complementos.
  B: "o pedido",
  // «Lo que detuve», «eso que dejé a medias».
  P: o(`lo ${o(PARADO, QUE_PARE)}`, `(?:eso|esto|aquello) ${QUE_PARE}`),
  // «La tarea que detuve», «el trabajo cancelado».
  Q: o(
    nombrada(o(PARADO + quiza(RELATIVO), QUE_PARE)),
    `${EL}(?:operaci[oó]n|actividad|labor|cuesti[oó]n) ${QUE_PARE}`,
  ),
  // «Lo que estabas haciendo».
  H: o(`(?:lo|eso|esto|aquello) ${QUE_HACIAS}`, nombrada(QUE_HACIAS)),
  // «Lo que estaba haciendo»: usted, o la propia persona.
  U: o("(?:lo|eso|esto|aquello) que estaban? haciendo", nombrada("que estaban? haciendo")),
  // Referencia relativa al pedido anterior. Por sí sola no identifica lo detenido tras un cambio de tema.
  A: nombrada(o("anterior", "previ[oa]", "de antes") + quiza(RELATIVO)),
  // Lo demás que puede señalar a lo detenido, según el verbo.
  O: o(
    `(?:eso|esto|ello|aquello) ${RELATIVO}`,
    `lo ${o("mismo", "anterior", "de antes", "pendiente", "que (?:falta|queda)", RELATIVO)}`,
    nombrada(o("pendiente" + quiza(RELATIVO), RELATIVO)),
  ),
  E: "eso(?: mismo)?",
  L: "ello",
  T: `(?:el|la|es[ea]) ${NOMBRE}`,
  V: o("esto", "aquello", `${EL}(?:(?:[uú]ltim[oa]|mism[oa]) )?${NOMBRE}`),
  // En inglés.
  X: o(
    `what i (?:just )?${DETUVE_EN}`,
    `(?:the|my|that|this|your) ${DETUVE_EN} ${TAREA_EN}`,
    `(?:the|my|that|this|your) (?:(?:last|same|previous) )?${TAREA_EN} (?:that |which )?i (?:just )?${DETUVE_EN}`,
  ),
  Y: o(
    "what (?:you|we) were (?:doing|working on)",
    `(?:the|my|that|this|your) (?:(?:last|same|previous) )?${TAREA_EN} (?:that |which )?(?:you|we) were (?:doing|working on)`,
  ),
  Z: o(
    `(?:the|my|that|this|your) (?:(?:last|same|previous) )?${TAREA_EN}` +
      quiza("(?:that |which )?i (?:asked for|gave you)"),
    "that",
    "this",
  ),
  I: "it",
}
const NOMBRAR = new RegExp(
  `(?<=^| )(?:${Object.entries(NOMBRES)
    .map(([letra, forma]) => `(?<${letra}>${forma})`)
    .join("|")})(?= |$)`,
  "gu",
)
const nombrar = (dicho: string) =>
  dicho.replace(NOMBRAR, (...a) => {
    const grupos: Record<string, string | undefined> = a.at(-1)
    return Object.keys(grupos).find((letra) => grupos[letra] !== undefined)!
  })

const COSA = "[PQHUAOELTV]"
/** Lo que la persona detuvo, dicho así. */
const PARADA = "[PQ]"
/** Lo detenido o lo que se estaba haciendo. No vale «lo anterior» ni «lo que te pedí»: pueden ser algo previo a lo detenido. */
const DETENIDO = "[PQH]"
const COSA_EN = "[XYZI]"
const DETENIDO_EN = "[XY]"
const DONDE = o(
  "(?:(?:desde|en|de) (?:el punto (?:en )?)?)?donde (?:(?:te )?quedaste|(?:nos )?quedamos|ibas|estabas|est[aá]bamos|(?:l[oa] )?(?:dejaste|dejamos))",
  `desde (?:ah[ií]|donde (?:qued[oó]|(?:l[oa] |te )?${DETUVE}|se (?:detuvo|cort[oó]|interrumpi[oó]|par[oó])))`,
  "en H",
)
const CON = o(`(?:adelante )?con ${COSA}` + quiza(DONDE), "adelante", DONDE)
const TRABAJANDO = o("trabajando", "haci[eé]ndolo", `haciendo ${COSA}`) + quiza(`en ${COSA}`)

const DONDE_EN = "(?:from there|(?:from )?where (?:you|we) (?:left|stopped)(?: off)?)"

const POR_FAVOR = o("por ?favor", "porfa(?:vor|vorcito|s)?", "porfis", "xfa", "please", "pls")
const E = `(?:(?: ,)? ${POR_FAVOR}(?: ,)?| al ?tiro)? `

const OTRA = o("de nuevo", "otra vez", "nuevamente")
const PONER = o("con [PQHELT]", "a trabajar en [PQHEL]")
/** Adónde se vuelve. «Vuelve a la versión anterior», «vuelve a eso» o «vuelve a empezar» pueden pedir deshacer o repetir. */
const ADONDE = o(
  "al? [PQH]",
  "a L",
  "con [PQHE]",
  "(?:a )?donde (?:(?:te )?quedaste|(?:nos )?quedamos|l[oa] (?:dejaste|dejamos))",
)
/** Lo que se puede volver a hacer con lo detenido. */
const HACER = o(
  `(?:hacer|lanzar|ejecutar|correr|activar|iniciar|empezar|comenzar|arrancar|retomar|reanudar|continuar|trabajar en|(?:continuar|seguir|proseguir) con) ${DETENIDO}`,
  "(?:retomar|reanudar)l[oa]",
)
/** Seguir con lo detenido, en infinitivo, detrás de «quiero» o «puedes»: a secas podría ser seguir hablando. */
const SEGUIR = o(
  `(?:retomar|reanudar) ${COSA}`,
  "(?:retomar|reanudar)l[oa]",
  `(?:continuar|reactivar|(?:continuar|seguir|proseguir) con|(?:volver a )?trabajar en) ${DETENIDO}`,
  `(?:continuar|seguir|proseguir) ${DONDE}`,
  `volver ${ADONDE}`,
)
const SEGUIR_EN = o(
  `(?:resume|continue(?: with)?|(?:carry on|go on|keep going|proceed) with|(?:go back|get back|return) to|(?:keep|continue|resume) working on|pick (?:back )?up) ${DETENIDO_EN}`,
  `get back to I|(?:go|get) back to working on ${DETENIDO_EN}`,
)

const Y_TERMINALA = "(?: y (?:term[ií]nal[oa]|ac[aá]bal[oa]|compl[eé]tal[oa]))?"

// En portugués «pode continuar» también pregunta por capacidad. Se exige un punto de regreso o la tarea interrumpida.
const TAREFA = "(?:a tarefa|o trabalho|B)"
const VOLTAR = o(
  "(?:de )?onde (?:paramos|voc[eê] parou|parou|ficamos)",
  `(?:com )?(?:${TAREFA}|o) que (?:eu )?(?:parei|pausei|interrompi|cancelei)`,
  `(?:com )?${TAREFA} (?:interrompid[oa]|pausad[oa]|cancelad[oa])`,
)

/** Formas que solo pueden ser una orden, o que con ese complemento se leen como una. */
const CLARAS = [
  // Imperativo y tercera persona se escriben igual: valen solas o con «con…», no con un nombre detrás, que podría ser quien sigue.
  `(?:sigue|prosigue|contin[uú]a|continue)(?:${E}${CON})?`,
  // Estas formas no afirman nada, así que admiten el nombre sin preposición. «Continué» y «retomé» son pasado y no están.
  `(?:sigan?|prosigan?|continúe|contin[uú]en|continuá|seguid|proseguid|continuad|sigamos|prosigamos|continuemos|seguir|proseguir|continuar)(?:${E}${o(CON, COSA, TRABAJANDO)})?`,
  // «Seguí» es también «yo seguí».
  `(?:pro)?segu[ií](?:${E}${DONDE})?`,
  `(?:retom|reanud)(?:a|á|e|en|ad|emos|ar)(?:${E}${o(COSA + quiza(DONDE), CON)})?${Y_TERMINALA}`,
  // Con el pronombre pegado detrás solo puede ser una orden, aunque lo detenido se nombre antes.
  `(?:${COSA}(?: ,)? )?${o(
    "(?:contin[uú]|ret[oó]m|rean[uú]d)(?:[aáe]|en)l[oa]",
    "(?:continuar|seguir|retomar|reanudar)l[oa]",
    "s[ií]g(?:ue|a|an)l[oa]",
  )}(?:${E}${DONDE})?`,
  "s[ií]guele",
  "(?:sigue|prosigue|contin[uú]a) (?:t[uú]|vos)",
  // Volver. El pronombre dice a quién se le habla: «vuelve a ponerte» es una orden y «vuelve a ponerse» habla de otro.
  `(?:vuelve|volv[eé]|regres[aá]|volver|regresar)(?:${E}${o(ADONDE, `a ponerte ${PONER}`)})${Y_TERMINALA}`,
  `(?:vuelvan?|regresen?)(?:${E}${o(ADONDE, "al? U", "con U", `a ponerse ${PONER}`)})${Y_TERMINALA}`,
  `(?:volvamos|regresemos)(?:${E}${o(ADONDE, `a ponernos ${PONER}`)})${Y_TERMINALA}`,
  `volved(?:${E}${o(ADONDE, `a poneros ${PONER}`)})${Y_TERMINALA}`,
  `(?:volv[eé]|vuelvan?|volvamos|volved|volver)${E}a ${HACER}`,
  `(?:ponte|ponete|p[oó]nga(?:n)?se|pong[aá]monos|poneos)${E}${o(
    `${OTRA} ${PONER}`,
    "(?:con|a trabajar en) [PQHE]" + quiza(OTRA),
  )}`,
  // Hacer lo detenido. «Termina la tarea que detuve» puede pedir que acabe de una vez, así que solo vale «lo que».
  `(?:haz|hacé|hagan?|hagamos|haced|hacer)${E}${PARADA}`,
  `ejecut(?:á|en|emos|ad|ar)${E}${PARADA}`,
  `reactiv(?:a|á|e|en|emos|ad|ar)${E}${PARADA}`,
  `(?:pon|ponga|pongan|pongamos) en marcha ${PARADA}`,
  `(?:termin|acab|complet)(?:a|á|en|emos|ad|ar)${E}P`,
  `${PARADA}(?: ,)? (?:hazl[oa]|hacel[oa]|h[aá]ganl[oa]|h[aá]gal[oa]|react[ií]v[ae]n?l[oa])`,
  // Deseo y permiso.
  `(?:quiero|necesito|quisiera|querr[ií]a|me gustar[ií]a) ${SEGUIR}`,
  `(?:quiero|necesito|(?:te|les?) pido) que ${o(
    `(?:vuelvas|regreses) ${o(ADONDE, `a ponerte ${PONER}`, `a ${HACER}`)}`,
    `(?:vuelvan?|regresen?) ${o(ADONDE, `a ponerse ${PONER}`, `a ${HACER}`)}`,
    `(?:te pongas|se pongan?) (?:${OTRA} )?${PONER}`,
    `(?:haga[sn]?|ejecute[sn]?|reactive[sn]?) ${PARADA}`,
    `(?:termine[sn]?|acabe[sn]?|complete[sn]?) P`,
  )}`,
  `(?:puedes|pod[eé]s|pod[eé]is) ${SEGUIR}`,
  `(?:(?:te|les) autorizo a|(?:(?:te|les) doy|tienes|tienen) permiso para) ${o("continuar|seguir|proseguir|retomar|reanudar", SEGUIR)}`,
  `te doy permiso para que (?:sigas|contin[uú]es|retomes|reanudes)(?: ${o(CON, COSA)})?`,
  // «Ya puedes» da permiso ahora. Sin esa señal se conserva la lectura prudente de una posible pregunta.
  `(?:ya|ahora(?: s[ií])?) (?:puedes|pod[eé]s|pod[eé]is) ${o("(?:continuar|seguir|proseguir)(?: con A)?", "retomar|reanudar", SEGUIR)}`,
  `(?:ya|ahora(?: s[ií])?) pueden ${SEGUIR}`,
  `(?:quiero|necesito|(?:te|les?) pido) que (?:l[oa] )?(?:siga[sn]?|prosiga[sn]?|contin[uú]e[sn]?|retome[sn]?|reanude[sn]?)(?: ${o(CON, COSA, TRABAJANDO)})?`,
  `(?:lets )?(?:continue|carry on|go on|keep going)(?: (?:with )?${COSA_EN})?(?: ${DONDE_EN})?`,
  `(?:lets )?keep working(?: on ${COSA_EN})?`,
  // «Resume», sin más, en español pide un resumen.
  `(?:lets )?resume ${o(COSA_EN, DONDE_EN)}`,
  `(?:lets )?pick (?:I )?(?:back )?up ${DONDE_EN}`,
  `(?:lets )?${SEGUIR_EN}`,
  `(?:lets )?(?:finish|complete|do) X`,
  `i (?:want|need|would like) (?:you )?to ${SEGUIR_EN}`,
  `i (?:want|need|would like) you to (?:finish|complete|do) X`,
  `(?:now )?you (?:can|may) (?:now )?${o("continue", "resume", "carry on", "go on", "keep going", SEGUIR_EN)}`,
  `(?:continu[ae]|retom[ae]|prossiga|siga|(?:pode|vamos) (?:continuar|retomar|prosseguir)) ${VOLTAR}`,
  `(?:retom[ea]|(?:continue|siga|prossiga) com) ${TAREFA}`,
  "(?:prossiga|proceed)",
  `i (?:want|need|would like) you to (?:continue|carry on|go on|keep going|resume)(?: (?:with )?${COSA_EN})?(?: ${DONDE_EN})?`,
]

/** Formas que también pueden contar algo: «continúa la tarea», «sigue trabajando», «seguí con eso». Valen si el mensaje trae `SENAL`. */
const DOBLES = [
  `(?:contin[uú]a|continue)${E}${COSA}`,
  `(?:sigue|prosigue|contin[uú]a|continue)${E}${TRABAJANDO}`,
  `(?:pro)?segu[ií]${E}${o(CON, TRABAJANDO)}`,
  // «Vuelve a ejecutar lo que detuve» es también la queja de quien ve que se repite.
  `(?:vuelve|regresa)${E}a ${HACER}`,
  `ejecut[ae]${E}${PARADA}`,
  `(?:termine|acabe|complete)${E}P`,
]

const PUES = "(?:pues|pos?|poh)"
const LLAMADO = o("lazunox", "onyx", "claude", "asistente")

/** Cortesías que pueden ir pegadas al verbo sin cambiar lo que dice. */
const PEGADAS = o(
  `s[ií] ${PUES}`,
  "sí",
  `ya ${PUES}`,
  `(?:ok|okey|okay|dale|vale|bueno)${quiza("nom[aá]s")}`,
  "mejor",
  PUES,
  "entonces",
  "yes",
  "yeah",
  "yep",
  "sure",
  "go ahead(?: and)?",
  POR_FAVOR,
)
const SIN_QUERER = o(
  "(?:(?:l[oa]|te) detuve|(?:apret[eé]|puls[eé]|le di a) (?:detener|parar|cancelar)) (?:sin querer|por error)",
  "i stopped (?:I|you) by (?:mistake|accident)",
  "parei sem querer",
)
/** Sin una pausa detrás dirían otra cosa: «si sigue…» es una condición, y «ya sigue», «oye sigue» o «Claude sigue» cuentan algo. */
const SUELTAS = o(
  "si",
  "ya",
  "ahora s[ií]",
  "oye",
  "hola",
  "bien",
  "listo",
  "perfecto",
  "claro",
  "gracias",
  "perd[oó]n(?: por la interrupci[oó]n)?",
  "disculpa",
  "vamos",
  "venga",
  "adelante",
  "me equivoqu[eé]",
  "me arrepent[ií]",
  "cambi[eé] de (?:opini[oó]n|idea)",
  "fue (?:un error|sin querer)",
  SIN_QUERER,
  "thanks",
  "sorry",
  "wrong button",
  "alright",
  LLAMADO,
)
const COLETILLA = o(
  PUES,
  "entonces",
  "ya",
  "ahora(?: mismo)?",
  "al ?tiro",
  "de inmediato",
  "(?:muchas )?gracias",
  "now",
  "thanks",
  "thank you",
  POR_FAVOR,
)
/** Tras una pausa, lo que confirma la orden. Un «perdón» o un «me arrepentí» detrás la pondrían en duda. */
const DESPUES = o("sí", "ok", "okey", "okay", "dale", "vale", "adelante", "yes", LLAMADO, SIN_QUERER, COLETILLA)

const mensaje = (ordenes: readonly string[]) => {
  const orden = `${o(...ordenes)}(?: nom[aá]s| no m[aá]s)?(?: ${COLETILLA})*`
  return new RegExp(`^(?:, )?(?:${PEGADAS}(?: ,)? |${SUELTAS} , )*(?:${orden}(?: , ${DESPUES})*(?: , | ,$|$))+$`, "u")
}

const CLARO = mensaje(CLARAS)
const CON_SENAL = mensaje([...CLARAS, ...DOBLES])
/** Lo que solo se dice al pedir algo. Llamar por el nombre no basta: también se hace para quejarse. */
const SENAL = new RegExp(`(?:^| )(?:${POR_FAVOR}|dale)(?: |$)`, "u")

/** Solo letras y pausas. Comillas, signos de pregunta, dos puntos, cifras o marcas de código traen algo más que una orden. */
const AJENO = /[^\p{L}\s.,!¡…]/u
const GESTOS = /(?:👍|👌|🙏|🙂|😊)\p{Emoji_Modifier}?\uFE0F?/gu
// La explicación inicial no autoriza nada por sí sola. Debe seguir una orden completa, sin descartar su final.
// Tampoco identifica el pedido previo tras un cambio de tema. En «no quería detenerte, sigue» manda «sigue».
const CORTE = "(?:detener|cancelar|interrumpir|parar)(?:te|l[oa])"
const RECTIFICACION = new RegExp(
  "^(?:(?:perd[oó]n|disculp[ae]), +)?" +
    o(
      "no (?:pares|te detengas|l[oa] dejes a medias)",
      `(?:no, )?no (?:quise|quer[ií]a|era mi intenci[oó]n) ${CORTE}`,
      "me equivoqu[eé]" + quiza(`al ${CORTE}`),
      "(?:do(?: not|n['’]t) stop|i did(?: not|n['’]t) mean to (?:stop|interrupt) you)",
    ) +
    "[,;.:!…] +",
  "u",
)
// El chat conserva el texto original. Las dos decisiones leen la misma versión normalizada.
const ordenDicha = (texto: string) =>
  texto
    .normalize("NFC")
    .toLowerCase()
    .replace(GESTOS, " ")
    .trim()
    .replace(RECTIFICACION, "")
    .replace(/(\p{L}{3})([aeiouáéíóú])\2+(?!\p{L})/gu, "$1$2")
    .replace(/\bq(?=\s)/g, "que")
    .replace(/\r?\n(?=con )/g, " ")

export function pideRetomar(texto: string) {
  // Un renglón con sangría es un bloque de código en Markdown.
  if (texto.length > 160 || /^(?: {4}|\t)/m.test(texto)) return false
  const llano = ordenDicha(texto)
    .replace(/\blet['’]s\b/g, "lets")
    .replace(/\bi['’]d\b/g, "i would")
  if (AJENO.test(llano)) return false
  const dicho = llano
    .replace(/\s*[.,!¡…\n\r][\s.,!¡…]*/g, " , ")
    .replace(/\s+/g, " ")
    .trim()
  const orden = nombrar(dicho)
  return CLARO.test(orden) || (SENAL.test(orden) && CON_SENAL.test(orden))
}

/**
 * Una orden de seguir que dice que es lo detenido («retoma», «continúa con lo que detuve»). Vale aunque se haya hablado de otra cosa después; un
 * «continúa» a secas, o un «volvamos a lo que estábamos haciendo», entonces, es seguir con eso otro. Solo tiene sentido para lo que `pideRetomar` acepta.
 */
export const senalaLoDetenido = (texto: string) =>
  /ret[oó]m|rean[uú]d|react[ií]v|resume(?!\s+(?:that|this|it)\b)|detuv|det[ei]n|\bpar(?:[eéóo]|ei|ad[oa]|ar(?:te|l[ao])?)(?!\p{L})|cancel|cort[eéaó]|interr(?:[uú]mp|upted|omp)|paus|anul|suspend|fren[eé]|stopped/iu.test(
    ordenDicha(texto),
  )
