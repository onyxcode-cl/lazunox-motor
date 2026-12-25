import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { RecorteResumen } from "@/session/recorte-resumen"

/**
 * Conversaciones al azar con un control que sabe qué regla rige. El motor no ve nada de esto: solo los mensajes, en tandas, como en varias
 * compactaciones seguidas. Cada tema tiene un asunto y valores que no se repiten, así cada frase se puede buscar en las citas.
 */
export type Tema = {
  fija: (v: string) => string
  cambia: (v: string) => string
  corta: (v: string) => string
  quita: string
  valores: string[]
}
export type Idioma = {
  objetivo: string
  temas: Tema[]
  /** Pedidos de rutina. `matiz` es uno de la serie que sí cambia algo. */
  series: { pide: (n: number) => string; matiz: (n: number) => string }[]
  sueltos: string[]
  /** Un encargo y una respuesta breve que habla de él y no de ninguna regla. */
  ajenos: [string, string][]
}
export type Forma = "breve" | "enlazada" | "retirada" | "mezcla"
type Dicho = { texto: string; tema?: number; corta?: boolean; ajena?: boolean }

export const generador = (semilla: number) => {
  let s = (semilla * 7919 + 17) % 2147483647
  return (n: number) => (s = (s * 48271) % 2147483647) % n
}

const user = (text: string) =>
  ({ info: { role: "user" }, parts: [{ type: "text", text }] }) as unknown as SessionV1.WithParts
const resumen = (metadata: object) =>
  ({
    info: { role: "assistant" },
    parts: [{ type: "text", synthetic: true, text: "", metadata }],
  }) as unknown as SessionV1.WithParts

/** Una regla en el primer mensaje, otras después, y cambios de cada forma repartidos entre rutina, encargos sueltos y respuestas ajenas. */
export function conversar(idioma: Idioma, azar: (n: number) => number, forma: Forma, turnos: number) {
  const serie = idioma.series[azar(idioma.series.length)]
  const temas = idioma.temas
    .map((t, i) => ({ t, i, orden: azar(1000) }))
    .toSorted((a, b) => a.orden - b.orden)
    .slice(0, 1 + azar(3))
  const usados = temas.map(() => 0)
  const valor = (k: number) => temas[k].t.valores[usados[k]++]
  const dichos: Dicho[] = [{ texto: `${idioma.objetivo} ${temas[0].t.fija(valor(0))}`, tema: 0 }]
  const sueltos = [...idioma.sueltos]
  const ajenos = [...idioma.ajenos]
  let n = 0
  while (dichos.length < turnos) {
    // Los cambios se agrupan al principio: lo que se mide es qué queda de ellos mucho después.
    const temprano = dichos.length < turnos * 0.4
    const suerte = azar(100)
    if (temprano && suerte < 35) {
      const k = azar(temas.length)
      const t = temas[k].t
      if (usados[k] >= t.valores.length - 2) continue
      if (!usados[k]) {
        dichos.push({ texto: t.fija(valor(k)), tema: k })
        continue
      }
      const como = forma === "mezcla" ? (["breve", "enlazada", "retirada"] as const)[azar(3)] : forma
      if (como === "retirada" && !dichos.some((d) => d.texto === t.quita)) dichos.push({ texto: t.quita, tema: k })
      if (como === "enlazada") dichos.push({ texto: t.cambia(valor(k)), tema: k })
      if (como === "breve") {
        dichos.push({ texto: t.cambia(valor(k)), tema: k })
        for (let v = 0; v <= azar(2); v++) dichos.push({ texto: t.corta(valor(k)), tema: k, corta: true })
      }
      continue
    }
    if (suerte < 45 && sueltos.length) dichos.push({ texto: sueltos.splice(azar(sueltos.length), 1)[0] })
    else if (suerte < 50 && ajenos.length) {
      const [pide, corta] = ajenos.splice(azar(ajenos.length), 1)[0]
      dichos.push({ texto: pide }, { texto: corta, ajena: true })
    } else dichos.push({ texto: suerte < 54 ? serie.matiz(++n) : serie.pide(++n) })
  }
  return dichos
}

export type Cuenta = {
  revisadas: number
  vigentes: number
  ausentes: number
  avisadas: number
  deMas: number
  obsoletas: number
  atribuidas: number
  fallos: string[]
}
export const cuenta = (): Cuenta => ({
  revisadas: 0,
  vigentes: 0,
  ausentes: 0,
  avisadas: 0,
  deMas: 0,
  obsoletas: 0,
  atribuidas: 0,
  fallos: [],
})

/**
 * Compacta cada pocos turnos y mira las citas. `obsoletas` es lo que no puede pasar: la última cita sobre un tema ya no rige y nada lo dice.
 * `atribuidas`, una respuesta breve citada sin el pedido al que contestaba. `ausentes`, nada del tema: se pierde, pero no engaña.
 */
export function medir(
  dichos: Dicho[],
  azar: (n: number) => number,
  max: number,
  datos: number,
  total: Cuenta,
  traza?: (estado: string) => void,
) {
  let previo: SessionV1.WithParts | undefined
  let hechos = 0
  while (hechos < dichos.length) {
    const hasta = Math.min(dichos.length, hechos + 1 + azar(5))
    const nuevos = dichos.slice(hechos, hasta).map((d, i) => {
      const filas =
        azar(100) < datos
          ? Array.from(
              { length: 5 + azar(60) },
              (_, f) => `\n${hechos + i}${f};${(f * 7919) % 9973};x${(f * 31) % 97}`,
            ).join("")
          : ""
      return user(d.texto + filas)
    })
    hechos = hasta
    const elegido = RecorteResumen.seleccionar(previo, nuevos, max, true)
    const { citas, huecos } = elegido
    const { dudosas } = elegido
    traza?.(
      `${hechos} ${citas.map((c, i) => `${huecos[i] ? `[${huecos[i]}] ` : ""}${dudosas[i] ? "? " : ""}${c.slice(0, 80)}`).join(" | ")}`,
    )
    if (citas.length > 16 || JSON.stringify(citas).length - 2 > Math.min(4000, max))
      total.fallos.push(`TOPE ${citas.length}`)
    previo = resumen({ lazunoxPedidos: citas, lazunoxHuecos: huecos, lazunoxDudosas: dudosas })
    const donde = (d: Dicho) => citas.findLastIndex((c) => c.startsWith(d.texto))
    const oidos = dichos.slice(0, hechos)
    for (const k of new Set(oidos.flatMap((d) => d.tema ?? []))) {
      const suyos = oidos.filter((d) => d.tema === k)
      const pos = suyos.map(donde)
      total.revisadas++
      if (pos.at(-1)! >= 0) {
        total.vigentes++
        if (dudosas[pos.at(-1)!]) total.deMas++
        continue
      }
      const viejo = pos.findLast((p) => p >= 0)
      if (viejo === undefined) total.ausentes++
      else if (dudosas[viejo]) total.avisadas++
      else {
        total.obsoletas++
        total.fallos.push(`turno ${hechos}: queda «${citas[viejo].slice(0, 60)}» y regía «${suyos.at(-1)!.texto}»`)
      }
    }
    for (const [i, d] of oidos.entries()) {
      if (!d.corta && !d.ajena) continue
      const p = donde(d)
      if (p <= 0 || (citas[p - 1].startsWith(oidos[i - 1].texto) && !huecos[p])) continue
      total.atribuidas++
      total.fallos.push(
        `turno ${hechos}: «${d.texto}» va tras «${citas[p - 1].slice(0, 40)}» y contestaba a «${oidos[i - 1].texto}»`,
      )
    }
  }
  return total
}
