import { afterEach, describe, expect, test } from "bun:test"
import { AhorroTokens } from "../../src/tool/ahorro-tokens"
import { ShellPrompt } from "../../src/tool/shell/prompt"
import { ToolSearch } from "../../src/tool/tool-search"

const limits = { maxLines: 2000, maxBytes: 51200 }

describe("LAZUNOX_AHORRO_TOKENS", () => {
  test("ausente = todos encendidos; 0/off/desconocida = ninguno", () => {
    expect(AhorroTokens.recortesActivos({}).size).toBe(AhorroTokens.RECORTES.length)
    for (const v of ["0", "off", "false", "no", "xyz"]) expect(AhorroTokens.recortesActivos({ LAZUNOX_AHORRO_TOKENS: v }).size).toBe(0)
  })
  test("on = todos; lista = solo los nombrados", () => {
    expect(AhorroTokens.recortesActivos({ LAZUNOX_AHORRO_TOKENS: "on" }).size).toBe(AhorroTokens.RECORTES.length)
    const s = AhorroTokens.recortesActivos({ LAZUNOX_AHORRO_TOKENS: "bash, task,nada" })
    expect([...s].sort()).toEqual(["bash", "task"])
  })
  test("la búsqueda diferida pasa a auto solo con el recorte, y la variable explícita manda", () => {
    expect(ToolSearch.config({}).mode).toBe("auto")
    expect(ToolSearch.config({ LAZUNOX_AHORRO_TOKENS: "0" }).mode).toBe("off")
    expect(ToolSearch.config({ LAZUNOX_AHORRO_TOKENS: "busqueda" }).mode).toBe("auto")
    expect(ToolSearch.config({ LAZUNOX_AHORRO_TOKENS: "on", LAZUNOX_TOOL_SEARCH: "off" }).mode).toBe("off")
  })
})

describe("descripción compacta del shell", () => {
  const previo = process.env.LAZUNOX_AHORRO_TOKENS
  afterEach(() => {
    if (previo === undefined) delete process.env.LAZUNOX_AHORRO_TOKENS
    else process.env.LAZUNOX_AHORRO_TOKENS = previo
  })
  process.env.LAZUNOX_AHORRO_TOKENS = "0"
  const largo = ShellPrompt.render("bash", "linux", limits, 120000).description
  if (previo === undefined) delete process.env.LAZUNOX_AHORRO_TOKENS
  else process.env.LAZUNOX_AHORRO_TOKENS = previo
  const corto = ShellPrompt.renderCompacto("bash", "linux", limits, 120000)
  test("es bastante más corta", () => {
    expect(corto.length).toBeLessThan(largo.length * 0.6)
  })
  test("conserva las reglas que importan", () => {
    for (const t of ["workdir", "120000ms", "2000 lines", "51200 bytes", "explicitly requested", "force-push", "skip hooks", "NEW commit", "Glob", "Grep", "Read", "apply_patch", "heredoc"])
      expect(corto).toContain(t)
  })
  test("ambas descripciones permiten programas sin archivo y reservan los cambios de texto a apply_patch", () => {
    for (const ahorro of ["0", "on"]) {
      process.env.LAZUNOX_AHORRO_TOKENS = ahorro
      for (const shell of ["bash", "zsh", "powershell", "pwsh", "cmd"]) {
        const description = ShellPrompt.render(shell, shell === "bash" || shell === "zsh" ? "linux" : "win32", limits, 1000).description
        for (const text of ["reading multiple files", "binary and office formats", "calculations and batch processing", "apply_patch", "heredoc", "without saving scripts to disk"])
          expect(description).toContain(text)
        expect(description).not.toMatch(/\b(?:Use|with) (?:Edit|Write)\b|\bWrite before\b/)
        for (const text of ["DO NOT use it for file operations", "Directory Verification", "Before creating files or directories", "DO NOT use newlines to separate commands", "Never separate commands with newlines"])
          expect(description).not.toContain(text)
      }
    }
  })
  test("PowerShell y cmd conservan su guía de encadenado", () => {
    expect(ShellPrompt.renderCompacto("powershell", "win32", limits, 1000)).toContain("does not support it")
    expect(ShellPrompt.renderCompacto("pwsh", "win32", limits, 1000)).toContain("PowerShell (7+) shell notes")
    expect(ShellPrompt.renderCompacto("cmd", "win32", limits, 1000)).toContain("cmd.exe")
  })
  test("los parámetros compactos tienen los mismos campos", () => {
    expect(Object.keys(ShellPrompt.parameterSchema(true).fields)).toEqual(Object.keys(ShellPrompt.parameterSchema().fields))
  })
})

describe("recorte cache", () => {
  test("la descripción compacta del shell no lleva la ruta temporal (queda en <env>)", async () => {
    const { Global } = await import("@opencode-ai/core/global")
    const d = ShellPrompt.renderCompacto("bash", "linux", limits, 1000)
    expect(d).not.toContain(Global.Path.tmp)
    expect(d).toContain("<env>")
  })
})
