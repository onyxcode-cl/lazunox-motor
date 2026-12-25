/**
 * Condiciones que la persona fijó y siguen en pie («no incluyas…», «usa solo…»). Al compactar varias veces, los cambios puntuales más
 * recientes ocupaban todas las citas y una condición antigua salía del contexto sin que nadie la retirara.
 *
 * Solo decide qué citas literales tienen sitio reservado. No interpreta si una condición sigue vigente: la cita junto con lo que la persona
 * dijo después sobre lo mismo, y si no cabe todo, no reserva nada. Así nunca vuelve una condición sin el mensaje que la cambió.
 */

// «no» seguido de una forma de mandato, y las palabras que limitan todo el encargo. «No puedes», «no funciona» o «no aparece» cuentan algo.
const CONDICION =
  /(?<!\p{L})(?:nunca|jam[aá]s|siempre|evit[ae]n?|prohibido|sin|s[oó]lo|no quiero|never|always|avoid|without|only|don['’]?t|do not|must not|no\s+(?:(?:me|te|se|les?|l[oa]s?|nos)\s+)*(?!(?:puedes|tienes|quieres|sabes|entiendes|debes|eres|vas|estás|has|ves|haces|es|más|menos|las|los)(?!\p{L}))\p{L}+(?:[aeáé]s|[aá]is|[aá]i|[íi]s))(?!\p{L})/iu

// Dar más libertad no es una condición que haya que mantener viva. Un permiso antiguo no se vuelve a poner delante.
const PERMISO =
  /(?<!\p{L})(?:sin\s+(?:preguntar|pregunt[aá]rmelo|confirmar|confirmaci[oó]n|consultar|pedir(?:me)?\s+permiso|avisar)|no\s+(?:me\s+)?(?:preguntes|consultes|pidas\s+(?:permiso|confirmaci[oó]n))|(?:without|don['’]?t)\s+ask(?:ing)?|(?:without|no)\s+confirm(?:ation|ing)?)(?!\p{L})/iu

// Cambiar de idea sin repetir el tema: «al final sí, ponlas», «olvida lo que dije antes».
const RETIRA =
  /(?<!\p{L})(?:ya\s+no|ya\s+(?:puedes|se\s+puede)|ahora\s+s[ií]|al\s+final(?!\s+de)|mejor\s+s[ií]|olv[ií]da(?:lo|te)?|ignora|cambi[eé]\s+de\s+(?:idea|opini[oó]n)|me\s+arrepent[ií]|(?:esa|la)\s+(?:regla|restricci[oó]n|condici[oó]n)|lo\s+que\s+(?:te\s+)?(?:dije|ped[ií])|never\s*mind|forget|ignore|no\s+longer|you\s+can\s+now|changed\s+my\s+mind)(?!\p{L})/iu

// Un tema que sale en casi todos los pedidos no señala a ninguno.
const COMUN = 3
const VACIAS = new Set([
  "para",
  "este",
  "esta",
  "esto",
  "como",
  "pero",
  "todo",
  "toda",
  "cada",
  "algo",
  "nada",
  "solo",
  "ahor",
  "quie",
  "nunc",
  "siem",
  "evit",
  "with",
  "that",
  "this",
  "from",
  "only",
  "neve",
  "alwa",
  "avoi",
  "dont",
])

// En las escrituras sin espacios una palabra no tiene bordes: valen los trozos de dos signos, o de cuatro donde son letras sueltas.
const TROZOS =
  /[\p{Script=Han}]+|[\p{Script=Katakana}ー]+|[\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]+|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}])[\p{L}\p{N}])+/gu
const seguidos = (texto: string, n: number) => Array.from({ length: Math.max(0, texto.length - n + 1) }, (_, i) => texto.slice(i, i + n))

/** Raíces de cuatro letras: «incluyas» e «incluye», «borres» y «borra» son el mismo tema. `minimo` es la palabra más corta que cuenta. */
export const temas = (texto: string, minimo = 4) =>
  new Set(
    (texto.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().match(TROZOS) ?? [])
      .flatMap((p) => {
        if (/^\p{Script=Han}/u.test(p)) return seguidos(p, 2)
        if (/^[\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u.test(p)) return seguidos(p, 4)
        // En árabe y hebreo las vocales no se escriben: la raíz son tres letras, detrás del artículo.
        if (/^[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(p)) {
          const raiz = p.replace(/^(?:[وفبك]?ال|لل|ה)(?=.{3})/u, "")
          return raiz.length >= 3 ? [raiz.slice(0, 3)] : []
        }
        return p.length >= minimo ? [p.slice(0, 4)] : []
      })
      .filter((p) => !VACIAS.has(p)),
  )

const frases = (texto: string) => texto.split(/(?<=[.!?;])\s+|\n+/)

/** Un tramo que fija o retira una condición. Dentro de un mensaje largo entra en la cita antes que el resto. */
export const importa = (tramo: string) => CONDICION.test(tramo) || RETIRA.test(tramo)

/** Alguna de las listas sabe qué es esto. Lo que ninguna reconoce puede estar en otro idioma: no se sabe si cambia algo. */
export const reconoce = (texto: string) => importa(texto) || PERMISO.test(texto)

/** Grupos de índices, del más antiguo al más nuevo: cada condición con todo lo posterior que la toca. Va entero o no va. */
export function grupos(pedidos: string[]) {
  const condiciones = pedidos.map((p) =>
    frases(p)
      .filter((f) => CONDICION.test(f) && !PERMISO.test(f))
      .join("\n"),
  )
  if (!condiciones.some(Boolean)) return []
  const todos = pedidos.map((p) => temas(p))
  const veces = new Map<string, number>()
  for (const t of todos) for (const x of t) veces.set(x, (veces.get(x) ?? 0) + 1)
  const propios = condiciones.map((c) => (c ? temas(c) : new Set<string>()))
  const toca = (i: number, j: number) => [...propios[i]].some((x) => todos[j].has(x) && veces.get(x)! <= COMUN + 1)
  const retiran = pedidos.flatMap((p, j) => (RETIRA.test(p) ? [j] : []))
  // Un cambio de idea que nombra su tema es de esa condición. Si no nombra ninguno puede ser de cualquiera anterior.
  const sueltos = retiran.filter((j) => !condiciones.some((c, i) => c && i < j && toca(i, j)))
  return condiciones.flatMap((c, i) => {
    if (!c) return []
    const despues = pedidos.flatMap((_, j) => (j > i && (toca(i, j) || sueltos.includes(j)) ? [j] : []))
    return [[i, ...despues]]
  })
}

// «No» con un verbo que cuenta algo: «no aparece», «no puedes». Con una coma detrás puede ser una respuesta: «no, tres».
const RELATO = /^[^,;:]*(?<!\p{L})no\s+(?:(?:me|te|se|les?|l[oa]s?|nos)\s+)*\p{L}+[^,;:]*$/iu

/** Se sabe que no cambia ninguna regla anterior: cuenta un fallo o da un permiso. */
export const ajeno = (texto: string) => PERMISO.test(texto) || (RELATO.test(texto) && !importa(texto))

export * as Condiciones from "./condiciones"
