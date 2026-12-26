import { afterEach, beforeEach, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { SystemPrompt } from "../../src/session/system"
import type { Provider } from "../../src/provider/provider"
import { Token } from "../../src/util/token"
import { Comprension } from "../../src/session/comprension"
import { Ritmo } from "../../src/session/ritmo"
import hashes from "../fixture/prompts-comprension-sha256.json"

const original = {
  LAZUNOX_VISTAZO_CARPETA: process.env.LAZUNOX_VISTAZO_CARPETA,
  LAZUNOX_LINEAS_COMPRENSION: process.env.LAZUNOX_LINEAS_COMPRENSION,
  LAZUNOX_AHORRO_TOKENS: process.env.LAZUNOX_AHORRO_TOKENS,
  LAZUNOX_MENOS_TURNOS: process.env.LAZUNOX_MENOS_TURNOS,
  LAZUNOX_HAIKU_COMPACTO: process.env.LAZUNOX_HAIKU_COMPACTO,
}

beforeEach(() => {
  for (const key of Object.keys(original)) delete process.env[key]
})

afterEach(() => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

test("todos los textos de modelos piden comprobar el resultado y declarar las pruebas", () => {
  const dir = path.resolve(import.meta.dir, "../../src/session/prompt")
  for (const name of [
    "anthropic",
    "default",
    "default-compacto",
    "beast",
    "gemini",
    "gpt",
    "gpt-astra",
    "kimi",
    "meta",
    "codex",
    "trinity",
  ]) {
    const text = fs.readFileSync(path.join(dir, `${name}.txt`), "utf8")
    expect(text).toContain("review each request against the result")
    expect(text).toContain("only if it ran after the last relevant change")
  }
})

test("los modelos de la oferta gratuita reciben instrucciones coherentes sobre edición y verificación", () => {
  for (const id of ["ling-3.1-flash-free", "mimo-v2.6-flash-free", "big-pickle", "nemotron-3.5-lightning-free"]) {
    const prompt = SystemPrompt.provider({ providerID: "opencode", api: { id } } as Provider.Model).join("\n")
    expect(prompt).not.toMatch(/just stop|fewer than 4 lines|no summary of what you did/i)
    expect(prompt).toContain("Reproduce the bug")
    expect(prompt).toContain("rerun the failing check")
    expect(prompt).toContain("check the requested case and likely edge cases of each changed operation")
    expect(prompt).toContain("against an independent reference")
    expect(prompt).toContain("only if it ran after the last relevant change")
    expect(prompt).toContain("NEVER commit")
  }
})

test("Flash recibe la guía de cobertura una sola vez con el texto compacto", () => {
  const model = { providerID: "opencode-go", api: { id: "deepseek-v4.1-flash" } } as Provider.Model
  const prompt = () => SystemPrompt.provider(model).join("\n")
  const coverage = "Test every value of each small discrete input when cheap."
  expect(prompt().split(coverage)).toHaveLength(2)
  expect(prompt()).toContain("Probe limits and values just below, at and above thresholds")
  expect(prompt()).toContain("against an independent reference")
  process.env.LAZUNOX_AHORRO_TOKENS = "0"
  expect(prompt()).not.toContain(coverage)
})

const rules = [
  "When 'this' or 'that' has no clear referent or attachment, inspect the working directory and read the likely file before answering; ask only if ambiguity remains.",
  "Fill known details, including today's date for a new letter; mark only unknown details as placeholders.",
  "If you substitute an agent or tool, disclose the substitution and name what you actually used.",
  "Before claiming nothing was found, verify the search scope and filter with a broader check; report limits.",
  "When transforming an existing file (translation, summary, format or style), write a clearly named new file beside it and keep the original intact unless the user requests in-place changes; renaming, moving, sorting or dating files is in-place work, leave no copies. Work only on the requested file; preserve figures, currencies, dates and names when translating or summarizing.",
  "Change only files needed for the user's request; leave unrelated files untouched.",
  "For spreadsheet requests, use .xlsx unless another format is requested, if an available library or tool can create it; otherwise deliver CSV and explicitly say it is CSV.",
]

test("cada modelo recibe una sola copia de las siete reglas de comprensión, con coste fijo acotado", () => {
  for (const id of [
    "claude-sonnet",
    "gpt-4",
    "gemini-3",
    "gpt-5",
    "gpt-6-luna",
    "gpt-5-codex",
    "kimi-k2",
    "muse-spark",
    "trinity",
    "otro",
  ]) {
    const prompt = SystemPrompt.provider({ providerID: "test", api: { id } } as Provider.Model).join("\n")
    for (const rule of rules) expect(prompt.split(rule)).toHaveLength(2)
  }
  expect(rules).toHaveLength(7)
  expect(Token.estimate("\n" + rules.slice(0, 4).join("\n"))).toBeLessThanOrEqual(140)
  expect(Token.estimate("\n" + rules[4])).toBeLessThanOrEqual(100)
  expect(Token.estimate("\n" + rules.slice(5).join("\n"))).toBeLessThanOrEqual(65)
})

test("agrupar llamadas independientes conserva el orden de dependencias y no exige herramientas inexistentes", () => {
  for (const id of ["gpt-5", "deepseek-v4.1-flash", "mimo-v2.6-flash-free"]) {
    const text = SystemPrompt.provider({ providerID: "test", api: { id } } as Provider.Model).join("\n")
    expect(text).toContain("in one response")
    expect(text).toContain("Wait for prerequisite results before dependent work")
    expect(text).not.toContain("multi_tool_use.parallel")
    if (id !== "gpt-5") expect(text).toContain("a verified progress update alongside independent work")
  }
})

// Huellas de 7bac581 salvo default-compacto y gpt, revisados para agrupar trabajo independiente.
// La prueba no necesita git ni reconstruye el resultado histórico con el código nuevo.
test("los once textos base y la selección 1–4 coinciden con sus huellas revisadas", async () => {
  for (const [name, hash] of Object.entries(hashes)) {
    const text = await Bun.file(path.resolve(import.meta.dir, `../../src/session/prompt/${name}.txt`)).text()
    expect(new Bun.CryptoHasher("sha256").update(text).digest("hex")).toBe(hash.base)
    process.env.LAZUNOX_LINEAS_COMPRENSION = "1,2,3,4"
    expect(new Bun.CryptoHasher("sha256").update(Comprension.agregarLineas(text)).digest("hex")).toBe(hash.enabled)
    process.env.LAZUNOX_LINEAS_COMPRENSION = "0"
    expect(Comprension.agregarLineas(text)).toBe(text)
    delete process.env.LAZUNOX_LINEAS_COMPRENSION
  }
})

test("el texto compacto opcional de Haiku 5.5 respeta el ahorro y deja intactos los demás modelos", () => {
  const prompt = (id: string) => SystemPrompt.provider({ providerID: "test", api: { id } } as Provider.Model)
  const habitual = prompt("claude-sonnet")
  const astra = prompt("gpt-6-astra")
  expect(prompt("claude-haiku-5-5")).toEqual(habitual)
  process.env.LAZUNOX_HAIKU_COMPACTO = "1"
  expect(prompt("claude-haiku-5-5")).toEqual(prompt("otro"))
  expect(prompt("claude-haiku-5-5")).not.toEqual(habitual)
  expect(prompt("claude-sonnet")).toEqual(habitual)
  expect(prompt("claude-haiku-4-5")).toEqual(habitual)
  expect(prompt("gpt-6-astra")).toEqual(astra)
  process.env.LAZUNOX_AHORRO_TOKENS = "0"
  expect(prompt("claude-haiku-5-5")).toEqual(habitual)
})

const routes = [
  { id: "claude-sonnet", name: "anthropic" },
  { id: "gpt-4", name: "beast" },
  { id: "o1", name: "beast" },
  { id: "o3", name: "beast" },
  { id: "gemini-3", name: "gemini" },
  { id: "gpt-5", name: "gpt" },
  { id: "gpt-6-luna", name: "gpt-astra" },
  { id: "gpt-5-codex", name: "codex" },
  { id: "kimi-k2", name: "kimi" },
  { id: "k3", name: "kimi", providerID: "moonshotai" },
  { id: "muse-spark", name: "meta", modelName: "Muse Spark" },
  { id: "muse-glimmer", name: "meta", modelName: "Muse Glimmer" },
  { id: "trinity", name: "trinity" },
  { id: "otro", name: "default", ahorro: "0" },
  { id: "otro", name: "default-compacto", ahorro: "on" },
]

for (const preview of ["0", "1"]) {
  for (const mask of Array.from({ length: 2 ** rules.length }, (_, index) => index)) {
    test(`texto de sistema: vistazo=${preview}, subconjunto=${mask}`, async () => {
      const selected = rules.filter((_, index) => (mask & (1 << index)) !== 0)
      process.env.LAZUNOX_VISTAZO_CARPETA = preview
      process.env.LAZUNOX_LINEAS_COMPRENSION =
        rules.flatMap((_, index) => ((mask & (1 << index)) !== 0 ? [index + 1] : [])).join(",") || "0"
      for (const route of routes) {
        process.env.LAZUNOX_AHORRO_TOKENS = route.ahorro ?? "on"
        const base = (
          await Bun.file(path.resolve(import.meta.dir, `../../src/session/prompt/${route.name}.txt`)).text()
        ).replaceAll("{{MODEL_NAME}}", route.modelName ?? "")
        expect(
          SystemPrompt.provider({ providerID: route.providerID ?? "test", api: { id: route.id } } as Provider.Model),
        ).toEqual([
          base +
            (selected.length === 0 ? "" : "\n" + selected.join("\n") + "\n") +
            (route.name === "gpt-astra" ? Ritmo.bloque() : ""),
        ])
      }
    })
  }
}

test("la selección cambia después de importar; vacío/on activan todas, 1 solo la primera y la lista no duplica ni reordena", () => {
  for (const value of ["", "on", " ON "]) {
    process.env.LAZUNOX_LINEAS_COMPRENSION = value
    expect(Comprension.agregarLineas("base\n")).toBe("base\n\n" + rules.join("\n") + "\n")
  }
  process.env.LAZUNOX_LINEAS_COMPRENSION = "1"
  expect(Comprension.agregarLineas("base\n")).toBe("base\n\n" + rules[0] + "\n")
  process.env.LAZUNOX_LINEAS_COMPRENSION = " 4,2,2,desconocido,8 "
  expect(Comprension.agregarLineas("base\n")).toBe("base\n\n" + rules[1] + "\n" + rules[3] + "\n")
  process.env.LAZUNOX_LINEAS_COMPRENSION = "desconocido"
  expect(Comprension.agregarLineas("base\n")).toBe("base\n")
  process.env.LAZUNOX_LINEAS_COMPRENSION = "0"
  expect(Comprension.agregarLineas("base\n")).toBe("base\n")
})

test("la regla de transformación se activa por defecto, puede seleccionarse sola y 0 la apaga", () => {
  expect(Comprension.agregarLineas("base")).toContain(rules[4])
  process.env.LAZUNOX_LINEAS_COMPRENSION = "5"
  expect(Comprension.agregarLineas("base")).toBe("base\n" + rules[4] + "\n")
  process.env.LAZUNOX_LINEAS_COMPRENSION = "0"
  expect(Comprension.agregarLineas("base")).toBe("base")
})

test("la lista corta omite la invitación por duda y conserva la verificación antes de completar", async () => {
  const text = await Bun.file(path.resolve(import.meta.dir, "../../src/tool/todowrite-corto.txt")).text()
  expect(text).not.toContain("When in doubt, use it")
  expect(text).toContain("Skip it for a single straightforward task")
  expect(text).toContain("as soon as its work and its own verification are done")
})

test("las dos reglas nuevas se seleccionan por separado y no cambian las cinco anteriores", () => {
  process.env.LAZUNOX_LINEAS_COMPRENSION = "1,2,3,4,5"
  expect(Comprension.agregarLineas("base")).toBe("base\n" + rules.slice(0, 5).join("\n") + "\n")
  for (const index of [5, 6]) {
    process.env.LAZUNOX_LINEAS_COMPRENSION = String(index + 1)
    expect(Comprension.agregarLineas("base")).toBe("base\n" + rules[index] + "\n")
  }
})

test("menos turnos: solo gpt-6 recibe el bloque, una vez, al final, con coste acotado; 0 lo apaga", () => {
  const astra = (id: string) => SystemPrompt.provider({ providerID: "test", api: { id } } as Provider.Model).join("\n")
  const bloque = Ritmo.bloque()
  expect(bloque).toContain("Never send `todowrite` alone")
  expect(bloque).toContain("run in the order given")
  expect(bloque).toContain("Only for the last task")
  expect(bloque).not.toContain("close the list with that single call")
  expect(astra("gpt-6-luna").split(bloque)).toHaveLength(2)
  expect(astra("gpt-6-luna").endsWith(bloque)).toBe(true)
  for (const id of ["gpt-5", "gpt-5-codex", "claude-sonnet", "gemini-3", "kimi-k2", "otro"]) expect(astra(id)).not.toContain(bloque)
  expect(Token.estimate(bloque)).toBeLessThanOrEqual(240)
  process.env.LAZUNOX_MENOS_TURNOS = "0"
  expect(Ritmo.bloque()).toBe("")
  expect(astra("gpt-6-luna")).not.toContain("Never send `todowrite` alone")
  process.env.LAZUNOX_MENOS_TURNOS = "1"
  expect(Ritmo.bloque()).toBe(bloque)
})
