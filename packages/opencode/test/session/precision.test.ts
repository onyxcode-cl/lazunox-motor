import { describe, expect, test } from "bun:test"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { precisionDelLote } from "@/session/precision"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { editDiff } from "@/tool/edit"

const sessionID = SessionID.make("ses_precision")
const mala = "return Math.floor(a * 0.29)"
const otra = "return Math.ceil(t * 0.07)"
const sana = "return Math.floor(a / 4)"

function parte(tool: string, input: Record<string, unknown>, metadata: Record<string, unknown>) {
  const id = PartID.ascending()
  return {
    id,
    sessionID,
    type: "tool",
    tool,
    messageID: MessageID.ascending(),
    callID: id,
    state: { status: "completed", input, metadata, title: "", output: "Listo", time: { start: 1, end: 2 } },
  } satisfies SessionV1.ToolPart
}
const editar = (antes: string, despues: string, filePath = "/p/a.ts") => {
  const filediff = editDiff(filePath, antes, despues)
  return parte("edit", { filePath }, { diff: filediff.patch, filediff })
}
const escribir = (content: string, filePath = "/p/a.ts") =>
  parte("write", { filePath, content }, { filepath: filePath })
const parchear = (...files: { filePath: string; patch: string; movePath?: string }[]) =>
  parte("apply_patch", {}, { files })
const aviso = (...parts: SessionV1.ToolPart[]) => precisionDelLote(parts)?.aviso
const relleno = Array.from({ length: 30 }, (_, i) => `const n${i} = ${i}`).join("\n")
const archivo = (inicio: string, fin: string) => `${inicio}\n${relleno}\n${fin}\n`

describe("precisión: varios cambios en un lote", () => {
  test("un cambio posterior en otra zona del mismo archivo no oculta la fórmula", () => {
    const uno = archivo(mala, "fin()")
    expect(aviso(editar(archivo("inicio()", "fin()"), uno), editar(uno, archivo(mala, sana)))).toContain("Math.floor")
  })

  test("la fórmula corregida o borrada en el mismo lote no se avisa", () => {
    const uno = archivo(mala, "fin()")
    const primera = editar(archivo("inicio()", "fin()"), uno)
    expect(aviso(primera, editar(uno, archivo(sana, "fin()")))).toBeUndefined()
    expect(aviso(primera, escribir(archivo(sana, "fin()")))).toBeUndefined()
    const patch = editDiff("/p/a.ts", uno, "").patch
    expect(aviso(primera, parchear({ filePath: "/p/a.ts", patch }))).toBeUndefined()
  })

  test("un archivo grande, líneas con otras funciones de Math o muchas lecturas no agotan el examen", () => {
    expect(aviso(editar("x\n", mala + "\n"), escribir("a\n".repeat(20000), "/p/datos.ts"))).toContain("Math.floor")
    expect(aviso(escribir("const m = Math.max(a, b)\n".repeat(8) + mala))).toContain("Math.floor")
    const lecturas = Array.from({ length: 14 }, () => parte("read", { filePath: "/p/b.ts" }, {}))
    expect(aviso(escribir(mala), ...lecturas)).toContain("Math.floor")
  })

  test("un solo ejemplo, con la cantidad de las demás fórmulas afectadas", () => {
    const texto = aviso(escribir(`${mala}\n${sana}\n`), escribir(otra, "/p/b.ts"))!
    expect(texto).toContain("Math.ceil")
    expect(texto).not.toContain("Math.floor")
    expect(texto).toEndWith("otras fórmulas con diferencias: 1.")
    expect(aviso(escribir(mala))).not.toContain("otras fórmulas")
  })

  test("mover o cambiar la sangría de una fórmula existente no la vuelve nueva", () => {
    expect(aviso(editar(`${mala}\n`, `if (a) {\n  ${mala}\n}\n`))).toBeUndefined()
  })

  test("un archivo movido se reconoce por su destino", () => {
    const patch = editDiff("/p/a.txt", "x\n", mala + "\n").patch
    expect(aviso(parchear({ filePath: "/p/a.txt", movePath: "/p/a.ts", patch }))).toContain("Math.floor")
    expect(aviso(parchear({ filePath: "/p/a.ts", movePath: "/p/a.txt", patch }))).toBeUndefined()
  })
})
