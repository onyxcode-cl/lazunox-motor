/**
 * ¿Pide este mensaje seguir con lo que la persona detuvo? Gramática cerrada sobre el mensaje entero, con sus palabras y pausas en orden:
 *
 *   mensaje := (cortesía)* orden (pausa orden)* (cortesía)*
 *   orden   := verbo de seguir en forma de orden + complemento que señala a lo detenido (opcional)
 *
 * Lo que no encaje entero no es una orden: el modelo lo lee con el aviso y decide. Por eso no hay listas de negaciones, tiempos pasados ni
 * preguntas: «la tarea sigue» no encaja porque nada con contenido puede ir delante del verbo, y «sigue con el informe» porque el complemento
 * no señala a lo detenido.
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
const PARTICIPIO = o("detenid[oa]", "parad[oa]", "cancelad[oa]", "interrumpid[oa]", "pausad[oa]", "pendiente")
const DETUVE = o(
  "detuve",
  "par[eé]",
  "cancel[eé]",
  "cort[eé]",
  "interrump[ií]",
  "paus[eé]",
  "anul[eé]",
  "suspend[ií]",
  "fren[eé]",
  "dej[eé]",
)
const A_MEDIAS = o("a medias", "pendiente", "sin terminar", "en pausa")
const RELATIVO =
  "que " +
  o(
    `(?:yo )?(?:te )?${DETUVE}` + quiza(o("antes", "reci[eé]n", "sin querer", "por error", A_MEDIAS)),
    "te (?:ped[ií]|encargu[eé]|mand[eé]|di|hab[ií]a (?:pedido|encargado|mandado|dado))" + quiza("antes"),
    "(?:he|hab[ií]a) (?:detenido|parado|cancelado|cortado|interrumpido|pausado|anulado|dejado)" + quiza(A_MEDIAS),
    "acabo de (?:detener|parar|cancelar|cortar|interrumpir|pausar|anular)",
    "(?:detuvimos|dejamos)" + quiza(A_MEDIAS),
    "(?:t[uú] )?(?:estabas|ibas|ven[ií]as)" + quiza("haciendo"),
    "estaban? haciendo",
    "dejaste" + quiza(A_MEDIAS),
    "qued[oó] " + A_MEDIAS,
    "se (?:detuvo|cort[oó]|interrumpi[oó]|par[oó])",
  )
const TAREA =
  "(?:(?:el|la|mi|tu|es[ea]|est[ea]|aquel|aquella) )?(?:(?:[uú]ltim[oa]|mism[oa]) )?" +
  NOMBRE +
  quiza(o("anterior", "previ[oa]", "de antes", PARTICIPIO)) +
  quiza(RELATIVO)
const ESO = o(
  "(?:eso|esto|ello|aquello)" + quiza(RELATIVO),
  `lo ${o("mismo", "anterior", "de antes", PARTICIPIO, RELATIVO)}`,
)
const COSA = o(TAREA, ESO)
const DONDE = o(
  "(?:desde |en |de )?donde (?:(?:te )?quedaste|(?:nos )?quedamos|ibas|estabas|(?:l[oa] )?(?:dejaste|dejamos))",
  `desde (?:ah[ií]|donde (?:qued[oó]|(?:l[oa] )?${DETUVE}|se (?:detuvo|cort[oó]|interrumpi[oó]|par[oó])))`,
  "en lo que (?:estabas|ibas)" + quiza("haciendo"),
)
const CON = o(`(?:adelante )?con ${COSA}` + quiza(DONDE), "adelante", DONDE)
const TRABAJANDO = o("trabajando", "haci[eé]ndolo", `haciendo ${ESO}`) + quiza(`en ${COSA}`)

const DETUVE_EN = "(?:stopped|paused|cancell?ed|interrupted)"
const COSA_EN = o(
  "it",
  "that",
  "this",
  `what (?:you were doing|i ${DETUVE_EN})`,
  `(?:the|my|that|this|your) (?:(?:previous|last|same|${DETUVE_EN}) )?(?:task|request|work|job)` +
    quiza(`(?:that |which )?(?:i (?:just )?${DETUVE_EN}|i (?:asked for|gave you)|you were (?:doing|working on))`),
)
const DONDE_EN = "(?:from there|(?:from )?where (?:you|we) (?:left|stopped)(?: off)?)"

const POR_FAVOR = o("por ?favor", "porfa(?:vor|vorcito|s)?", "porfis", "please")
const E = `(?:(?: ,)? ${POR_FAVOR}(?: ,)?)? `

/** Formas que solo pueden ser una orden, o que con ese complemento se leen como una. */
const CLARAS = [
  // Imperativo y tercera persona se escriben igual: valen solas o con «con…», no con un nombre detrás, que podría ser quien sigue.
  `(?:sigue|prosigue|contin[uú]a|continue)(?:${E}${CON})?`,
  // Estas formas no afirman nada, así que admiten el nombre sin preposición. «Continué» y «retomé» son pasado y no están.
  `(?:sigan?|prosigan?|continúe|contin[uú]en|continuá|seguid|proseguid|continuad|sigamos|prosigamos|continuemos|seguir|proseguir|continuar)(?:${E}${o(CON, COSA, TRABAJANDO)})?`,
  // «Seguí» es también «yo seguí».
  `(?:pro)?segu[ií](?:${E}${DONDE})?`,
  `(?:retom|reanud)(?:a|á|e|en|ad|emos|ar)(?:${E}${o(COSA + quiza(DONDE), CON)})?`,
  // Con el pronombre pegado detrás solo puede ser una orden, aunque lo detenido se nombre antes.
  `(?:${COSA}(?: ,)? )?${o(
    "(?:contin[uú]|ret[oó]m|rean[uú]d)(?:[aáe]|en)l[oa]",
    "(?:continuar|seguir|retomar|reanudar)l[oa]",
    "s[ií]g(?:ue|a|an)l[oa]",
  )}(?:${E}${DONDE})?`,
  "s[ií]guele",
  `(?:quiero|necesito|te pido) que (?:l[oa] )?(?:siga[sn]?|prosiga[sn]?|contin[uú]e[sn]?|retome[sn]?|reanude[sn]?)(?: ${o(CON, COSA, TRABAJANDO)})?`,
  `(?:lets )?(?:continue|carry on|go on|keep going)(?: (?:with )?${COSA_EN})?(?: ${DONDE_EN})?`,
  `(?:lets )?keep working(?: on ${COSA_EN})?`,
  // «Resume», sin más, en español pide un resumen.
  `(?:lets )?resume ${o(COSA_EN, DONDE_EN)}`,
  `(?:lets )?pick (?:it )?(?:back )?up ${DONDE_EN}`,
  `i (?:want|need) you to (?:continue|carry on|go on|keep going|resume)(?: (?:with )?${COSA_EN})?(?: ${DONDE_EN})?`,
]

/** Formas que también pueden contar algo: «continúa la tarea», «sigue trabajando», «seguí con eso». Valen si el mensaje trae `SENAL`. */
const DOBLES = [
  `(?:contin[uú]a|continue)${E}${COSA}`,
  `(?:sigue|prosigue|contin[uú]a|continue)${E}${TRABAJANDO}`,
  `(?:pro)?segu[ií]${E}${o(CON, TRABAJANDO)}`,
]

const PUES = "(?:pues|pos?|poh)"
const LLAMADO = o("lazunox", "onyx", "claude", "asistente")

/** Cortesías que pueden ir pegadas al verbo sin cambiar lo que dice. */
const PEGADAS = o(
  `s[ií] ${PUES}`,
  "sí",
  `ya ${PUES}`,
  `(?:ok|okey|okay|dale|vale|bueno)${quiza(PUES)}`,
  "mejor",
  "yes",
  "yeah",
  "yep",
  "sure",
  "go ahead(?: and)?",
  POR_FAVOR,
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
  "pues",
  "gracias",
  "perd[oó]n",
  "disculpa",
  "vamos",
  "venga",
  "adelante",
  "me equivoqu[eé]",
  "me arrepent[ií]",
  "cambi[eé] de (?:opini[oó]n|idea)",
  "fue (?:un error|sin querer)",
  "l[oa] detuve (?:sin querer|por error)",
  "thanks",
  "sorry",
  "alright",
  LLAMADO,
)
const COLETILLA = o(
  PUES,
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
const DESPUES = o("sí", "ok", "okey", "okay", "dale", "vale", "adelante", "yes", LLAMADO, COLETILLA)

const mensaje = (ordenes: readonly string[]) => {
  const orden = `${o(...ordenes)}(?: nom[aá]s| no m[aá]s)?(?: ${COLETILLA})*`
  return new RegExp(
    `^(?:, )?(?:${PEGADAS}(?: ,)? |${SUELTAS} , )*${orden}(?: ,(?: ${DESPUES} ,)* ${orden})*(?: , ${DESPUES})*(?: ,)?$`,
    "u",
  )
}

const CLARO = mensaje(CLARAS)
const CON_SENAL = mensaje([...CLARAS, ...DOBLES])
/** Lo que solo se dice al pedir algo. Llamar por el nombre no basta: también se hace para quejarse. */
const SENAL = new RegExp(`(?:^| )(?:${POR_FAVOR}|dale)(?: |$)`, "u")

/** Solo letras y pausas. Comillas, signos de pregunta, dos puntos, cifras o marcas de código traen algo más que una orden. */
const AJENO = /[^\p{L}\s.,!¡…]/u
const GESTOS = /(?:👍|👌|🙏|🙂|😊)\p{Emoji_Modifier}?\uFE0F?/gu

export function pideRetomar(texto: string) {
  // Un renglón con sangría es un bloque de código en Markdown.
  if (texto.length > 160 || /^(?: {4}|\t)/m.test(texto)) return false
  const llano = texto
    .normalize("NFC")
    .toLowerCase()
    .replace(GESTOS, " ")
    .replace(/\blet['’]s\b/g, "lets")
  if (AJENO.test(llano)) return false
  const dicho = llano
    .replace(/\s*[.,!¡…\n\r][\s.,!¡…]*/g, " , ")
    .replace(/\s+/g, " ")
    .trim()
  return CLARO.test(dicho) || (SENAL.test(dicho) && CON_SENAL.test(dicho))
}

/**
 * Una orden de seguir que dice que es lo detenido («retoma», «continúa con lo que detuve»). Vale aunque se haya hablado de otra cosa después; un
 * «continúa» a secas, entonces, es seguir con eso otro. Solo tiene sentido para lo que `pideRetomar` acepta.
 */
export const senalaLoDetenido = (texto: string) =>
  /ret[oó]m|rean[uú]d|resume|detuv|det[ei]n|par[eéa]|cancel|cort[eéaó]|interr[uú]mp|paus|anul|suspend|fren[eé]|stopped/iu.test(
    texto.normalize("NFC"),
  )
