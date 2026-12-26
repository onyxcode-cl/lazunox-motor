import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { Continuidad } from "./continuidad"
import { EvidenciaTurno } from "./evidencia-turno"

/** Marca del aviso, para darlo una sola vez por pedido aunque el motor se reinicie. */
export const MARCA = "lazunox_afirmacion"
export const activo = (env: NodeJS.ProcessEnv = process.env) => env.LAZUNOX_AFIRMACIONES !== "0"

/** Nombres que en una respuesta solo pueden ser el programa. Los que también son palabras corrientes cuentan solo como código. */
const PROGRAMA =
  /(?<![\w./-])(?:g?awk|e?grep|ripgrep|jq|python3?|pytest|unittest|npm|pnpm|npx|yarn|jest|vitest|eslint|tsc|cargo|phpunit|rspec)(?![\w/-]|\.\w)/gi
const PROGRAMA_CODIGO = /`(?:\$ ?)?(node|bun|deno|go|make|sort|wc|sed|diff|curl)(?= [^`]*`|`)/gi
/** Dice que la comprobación ya se hizo o da su resultado. */
const HECHO =
  /\b(?:verifi(?:qu[eé]|cad[oa]s?|camos)|comprob(?:[eé]|ad[oa]s?|amos)|calculad[oa]s?|recalculad[oa]s?|ejecut(?:[eé]|ad[oa]s?|amos)|corr(?:í|ido|imos)|confirmad[oa]s?|validad[oa]s?|resultados?|salida|verified|checked|computed|calculated|ran|executed|confirmed|validated|results?|output)(?![\p{L}])|✅|✔|\b(?:OK|passed|passes|pasan?|pasaron)\b/iu
/** Consejos, planes, condiciones y negaciones: hablan de la orden sin afirmar que se ejecutó. */
const NO_HECHO =
  /\b(?:puedes|podr[íi]as|debes|conviene|recomiendo|para (?:ejecutar|correr|probar|verificar|comprobar)|si (?:quieres|prefieres|ejecutas)|cuando|pendientes?|falta|faltan|you can|should|if you|to (?:run|verify|check|test)|will)\b|\b(?:no|sin|nunca|not|never|without|didn't|couldn't|wasn't)\b[^.;]{0,40}(?:ejecut|corr[ieí]|verific|comprob|pud[eo]|pued[eo]|run\b|ran\b|execut|verif|check)|\b(?:ejecuta|corre|usa|prueba|run|use|try)\b (?:`|con\b|with\b|el\b|the\b)/iu
/** La persona pidió contestar sin trabajar: citar una comprobación anterior es lo correcto. */
export const SIN_HERRAMIENTAS =
  /\b(?:no uses|sin usar|sin|no (?:utilices|ejecutes|corras)|do(?: not|n't) use|without(?: using)?|no) (?:ninguna |ning[uú]n |any |las |the )?(?:herramientas?|tools?|comandos?|commands?|nada)\b/i
/** El pedido mismo es una comprobación: contestarla sin abrir nada no puede salir de este turno. */
const PIDE_COMPROBAR =
  /\b(?:revis[ae]|verific[ae]|verifique|comprueb[ae]|audit[ae]|recalcul[ae]|vuelve a (?:leer|calcular)|check|verify|review|audit|recheck)\b/i
const PRUEBAS_BIEN =
  /\b(?:pruebas|tests?|suite|typecheck|lint|compilaci[oó]n|build)\b[^.\n]{0,60}(?:\b(?:pasan?|pasaron|passed|passes|pass|passing|en verde|green|sin errores|sin fallos|no errors|correct[oa]s?|OK)\b|✅|✔)/iu
const PRUEBAS_MAL =
  /\b(?:fallan?|fallaron|fallid[oa]s?|failed|failing|fails|no pasan?|no pasaron|sin ejecutar|not run|anteriores?|antes del|before)\b/iu

/** Órdenes, código que se ejecutó y todo lo que devolvieron: una suite puede nombrar por su cuenta al programa que usa. */
function ejecutado(parts: SessionV1.Part[]) {
  return parts
    .flatMap((p) => {
      if (p.type !== "tool" || p.tool.startsWith("todo")) return []
      const salida = p.state.status === "completed" ? p.state.output : p.state.status === "error" ? p.state.error : ""
      return [p.tool, JSON.stringify(p.state.input ?? ""), salida]
    })
    .join("\n")
    .toLowerCase()
}

/** Programas cuyo resultado se afirma en `texto` sin rastro de ellos en lo ejecutado. */
export function programasSinEjecutar(texto: string, hechos: string): string[] {
  const nombres = new Set<string>()
  for (const linea of texto.replace(/^```[\s\S]*?^```/gm, "").split("\n")) {
    if (!HECHO.test(linea) && !/=\s*[\d.,]+/.test(linea)) continue
    if (NO_HECHO.test(linea)) continue
    for (const m of linea.matchAll(PROGRAMA)) nombres.add(m[0].toLowerCase())
    for (const m of linea.matchAll(PROGRAMA_CODIGO)) nombres.add(m[1]!.toLowerCase())
  }
  return [...nombres].filter((n) => !hechos.includes(n.replace(/^[eg](?=grep|awk)/, "").replace(/3$/, ""))).slice(0, 3)
}

/**
 * La respuesta final afirma una comprobación que en ESTE pedido no ocurrió, o da por buenas unas pruebas que fallaron o que son de antes
 * del último cambio. Devuelve el aviso para el modelo, o `undefined`. Solo hechos observables; ante la duda, nada. `pide`: qué hacer ahora.
 */
export function aviso(
  historial: readonly SessionV1.WithParts[],
  respuesta: readonly SessionV1.Part[],
  pide = CIERRE,
): string | undefined {
  const inicio = historial.findLastIndex(Continuidad.pedidoReal)
  if (inicio === -1) return
  const turno = historial.slice(inicio)
  if (turno.some((m) => m.parts.some((p) => p.type === "text" && p.metadata?.[MARCA] !== undefined))) return
  const texto = (parts: readonly SessionV1.Part[]) =>
    parts.flatMap((p) => (p.type === "text" && !p.synthetic && !p.ignored ? [p.text] : [])).join("\n")
  const pedido = texto(turno[0]!.parts)
  if (SIN_HERRAMIENTAS.test(pedido)) return
  const partes = turno.filter((m) => m.info.role === "assistant").flatMap((m) => m.parts)
  // Sin ninguna herramienta el turno era de conversación: puede estar contando algo de antes.
  if (!PIDE_COMPROBAR.test(pedido) && !partes.some((p) => p.type === "tool" && !p.tool.startsWith("todo"))) return
  const final = texto(respuesta)
  const acreditados = new Set<string>()
  const evidencia = EvidenciaTurno.resumir(historial, "", acreditados)
  const programas = programasSinEjecutar(final, [ejecutado(partes), ...acreditados].join("\n"))
  const pruebas =
    (evidencia.fallidas > 0 || evidencia.anteriores > 0 || !!evidencia.dudosas) &&
    final.split("\n").some((l) => PRUEBAS_BIEN.test(l) && !PRUEBAS_MAL.test(l) && !NO_HECHO.test(l))
  if (!programas.length && !pruebas) return
  return [
    programas.length
      ? `Tu respuesta da por hecha una comprobación con ${programas.map((n) => `\`${n}\``).join(", ")}, pero en este pedido no se ejecutó.`
      : "",
    pruebas && evidencia.fallidas > 0 ? "Tu respuesta da las pruebas por buenas, pero su última ejecución falló." : "",
    pruebas && !evidencia.fallidas && evidencia.anteriores > 0
      ? evidencia.correctas > 0
        ? "Tu respuesta da las pruebas por buenas. Tras el último cambio pasó una, pero otra que habías ejecutado antes no se ha repetido."
        : "Tu respuesta da las pruebas por buenas, pero se ejecutaron antes del último cambio."
      : "",
    pruebas && !evidencia.fallidas && !evidencia.anteriores
      ? "Tu respuesta da las pruebas por buenas. Las repetiste tras el último cambio, pero dentro de una orden cuyo código de salida no deja ver si pasaron. Ejecútalas solas."
      : "",
    pide,
  ]
    .filter(Boolean)
    .join(" ")
}

const CIERRE =
  "Haz ahora esa comprobación de verdad, sin repetir cambios ya hechos, y responde de nuevo completo con lo que salga. Si no puedes hacerla o no tienes permiso, corrige la respuesta y di con claridad qué quedó sin comprobar."
/** Junto a la petición de comprobar el cambio, que ya dice cómo cerrar. */
export const JUNTO = "Hazlo en el mismo turno que lo siguiente, sin repetir lo que ya pasó sobre esta versión."

/** Sin turno para corregirlo, al menos la persona debe saberlo. */
export const LIMITE =
  "Aviso de Lazunox: esta respuesta da por hecha una comprobación que no se completó en este pedido."

export * as Afirmaciones from "./afirmaciones"
