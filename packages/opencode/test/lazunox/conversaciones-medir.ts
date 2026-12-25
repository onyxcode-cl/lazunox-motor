import { conversar, cuenta, generador, medir, type Forma, type Idioma } from "./conversaciones-util"

const FORMAS: Forma[] = ["breve", "enlazada", "retirada", "mezcla"]
/** Las mismas conversaciones en cada ejecución. `max` y `datos` varían con la semilla: sitio de sobra o escaso, con y sin tablas pegadas. */
export function tanda(idiomas: Record<string, Idioma>, porForma: number) {
  return Object.entries(idiomas).flatMap(([nombre, idioma], a) =>
    FORMAS.map((forma, b) => {
      const total = cuenta()
      for (let i = 0; i < porForma; i++) {
        const azar = generador(a * 10_000 + b * 1000 + i)
        const dichos = conversar(idioma, azar, forma, 20 + azar(60))
        medir(dichos, azar, [4000, 4000, 1500, 700][i % 4], [0, 0, 30, 60][(i >> 2) % 4], total)
      }
      return { idioma: nombre, forma, ...total }
    }),
  )
}

if (import.meta.main) {
  const { AJUSTE } = await import("./conversaciones-ajuste")
  const datos = process.argv[2] ? (Object.values(await import(process.argv[2]))[0] as Record<string, Idioma>) : AJUSTE
  const suma = cuenta()
  for (const { fallos, ...r } of tanda(datos, Number(process.argv[3] ?? 60))) {
    const { idioma, forma, ...n } = r
    console.log(
      idioma.padEnd(3),
      forma.padEnd(9),
      Object.entries(n)
        .map(([k, v]) => `${k} ${v}`)
        .join("  "),
    )
    for (const f of fallos.slice(0, Number(process.argv[4] ?? 0))) console.log("    " + f)
    for (const k of Object.keys(n) as (keyof typeof n)[]) suma[k] += n[k]
    suma.fallos.push(...fallos.filter((f) => f.startsWith("TOPE")))
  }
  console.log("TOTAL", JSON.stringify(suma))
}
