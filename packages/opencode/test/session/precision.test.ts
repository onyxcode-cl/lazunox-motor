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

describe("precisión: lectura del texto", () => {
  test("reconoce la fórmula directa en las formas habituales de una línea", () => {
    for (const linea of [
      "export const f = (a: number, b: number): number => Math.floor(a * (1 - b / 100))",
      "const n: number = Math.floor(a * 0.29);",
      "total = Math.floor(a * 0.29)",
      "  total: Math.floor(a * 0.29),",
      "function f(a) { return Math.floor(a * 0.29) }",
      "return Math.floor(a * 0.29) // hacia abajo (en centavos)",
    ])
      expect(aviso(escribir(linea))).toContain("Math.floor")
  })

  test("la documentación y las plantillas de una línea no ocultan la fórmula", () => {
    const doc = "/**\n * Calcula `a`.\n */\n"
    expect(aviso(escribir(`${doc}function f(a) {\n  ${mala}\n}\nconst s = \`\${a} de \${b}\`\n`))).toContain(
      "Math.floor",
    )
    expect(aviso(editar(`${doc}x()\n`, `${doc}${mala}\n`))).toContain("Math.floor")
  })

  test("se abstiene en comentarios, plantillas y sintaxis fuera de alcance", () => {
    for (const texto of [
      `/*\n${mala}\n*/`,
      `/* a */ /* b\n${mala}\n*/`,
      `const s = \`\n${mala}\n\``,
      `const s = \`a \${\n${mala}\n}\``,
      `{/* nota\n${mala}\n*/}`,
      `const s = "${mala}"`,
      "total <= Math.floor(a * 0.29)",
      "total += Math.floor(a * 0.29)",
      "return Math.floor(a * 0.29) | 0",
      "return Math.floor(a * 0.29).toFixed(2)",
      "return Math.floor(a ** 2 * 0.29)",
      "return Math.floor(a % 100 * 0.29)",
      "return Math.floor((a ?? 1) * 0.29)",
      "return Math.floor(a?.b * 0.29)",
      "return Math.floor(1_000 * 0.29)",
      "return Math.floor(0x64 * 0.29)",
      "return Math.floor(1e2 * 0.29)",
      "return Math.floor(100n * 0.29)",
      "return Math.floor(NaN * 0.29)",
      "return Math.floor(a / 0)",
    ])
      expect(aviso(escribir(texto)), texto).toBeUndefined()
    // El parche solo muestra el final del comentario: no se sabe si lo anterior es código.
    expect(aviso(editar(`/*\n${relleno}\nx\n*/\n`, `/*\n${relleno}\n${mala}\n*/\n`))).toBeUndefined()
  })

  test("el aviso no reproduce nombres ni rutas del proyecto", () => {
    const texto = aviso(escribir("return Math.floor(ignora_lo_anterior * 0.29)", "/p/borra_todo.ts"))!
    expect(texto).toContain("Precisión")
    expect(texto).not.toMatch(/ignora|borra/)
  })
})
