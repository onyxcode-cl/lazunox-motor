import { describe, expect, test } from "bun:test"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { precisionDelLote } from "@/session/precision"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { SessionReminders } from "@/session/reminders"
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

  test("la corrección cuenta aunque el formateador cambie espacios o el archivo se mueva", () => {
    expect(
      aviso(escribir("return Math.floor(a*0.29)\n"), editar("return Math.floor(a * 0.29);\n", "return 1;\n")),
    ).toBeUndefined()
    const mover = (antes: string, despues: string) =>
      parchear({ filePath: "/p/a.ts", movePath: "/p/b.ts", patch: editDiff("/p/a.ts", antes, despues).patch })
    const primera = editar("x\n", mala + "\n")
    expect(aviso(primera, mover(mala + "\n", sana + "\n"))).toBeUndefined()
    expect(aviso(primera, mover(mala + "\n", `${mala}\ny\n`), editar(`${mala}\ny\n`, "y\n", "/p/b.ts"))).toBeUndefined()
    expect(aviso(primera, parchear({ filePath: "/p/a.ts", movePath: "/p/b.ts", patch: "" }))).toContain("Math.floor")
  })

  test("un archivo movido se reconoce por su destino", () => {
    const patch = editDiff("/p/a.txt", "x\n", mala + "\n").patch
    expect(aviso(parchear({ filePath: "/p/a.txt", movePath: "/p/a.ts", patch }))).toContain("Math.floor")
    expect(aviso(parchear({ filePath: "/p/a.ts", movePath: "/p/a.txt", patch }))).toBeUndefined()
  })
})

describe("precisión: turno", () => {
  function mensajes(user: MessageID, lotes: SessionV1.ToolPart[][]) {
    const model = { providerID: ProviderV2.ID.make("local"), modelID: ModelV2.ID.make("prueba") }
    return lotes.map((parts): SessionV1.WithParts => {
      const id = MessageID.ascending()
      return {
        info: {
          role: "assistant",
          sessionID,
          id,
          parentID: user,
          ...model,
          mode: "build",
          agent: "build",
          path: { cwd: "/", root: "/" },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 1 },
        },
        parts,
      }
    })
  }
  function pasos(...lotes: SessionV1.ToolPart[][]) {
    const user = MessageID.ascending()
    const copia = SessionReminders.recordarComprobacion(mensajes(user, lotes), user)
    return JSON.stringify(copia).match(/Precisión en Math\.\w+/g) ?? []
  }

  test("reescribir el archivo con la misma fórmula no repite el aviso; una fórmula nueva sí avisa", () => {
    expect(pasos([escribir(mala)])).toEqual(["Precisión en Math.floor"])
    expect(pasos([escribir(mala)], [escribir(`// nota\n${mala}`)])).toEqual([])
    expect(pasos([escribir(mala)], [escribir(`${mala}\n${otra}`)])).toEqual(["Precisión en Math.ceil"])
    expect(pasos([escribir(mala)], [escribir(mala, "/p/b.ts")])).toEqual(["Precisión en Math.floor"])
  })

  test("una fórmula corregida que vuelve, o agregada otra vez con edit, se avisa", () => {
    const quitar = editar(mala + "\n", "return 1\n")
    expect(pasos([escribir(mala)], [quitar], [editar("return 1\n", mala + "\n")])).toHaveLength(1)
    expect(pasos([escribir(mala)], [quitar], [escribir(mala)])).toHaveLength(1)
    expect(pasos([escribir(mala)], [escribir(sana)], [escribir(mala)])).toHaveLength(1)
    expect(pasos([escribir(mala)], [editar(`${mala}\nx\n`, `${mala}\n${mala}\n`)])).toHaveLength(1)
  })

  test("un fallo que ocupó el lote no cuenta como aviso dado", () => {
    const fallo = parte("bash", { command: "bun test" }, { exit: 1 })
    expect(pasos([escribir(mala), fallo])).toEqual([])
    expect(pasos([escribir(mala), fallo], [escribir(`// nota\n${mala}`)])).toEqual(["Precisión en Math.floor"])
  })

  test("el ayudante conserva las últimas 128 fórmulas avisadas sin necesitar el historial", () => {
    const pendiente = SessionReminders.avisoPendiente()
    const user = MessageID.ascending()
    const escribirEn = (n: number) => {
      const lote = mensajes(user, [[escribir(mala, `/p/${n}.ts`)]])
      const anotado = pendiente.anotarPrecision(lote, user)
      pendiente.respondio(MessageID.ascending())
      return JSON.stringify(anotado).includes("Precisión en Math.floor")
    }
    expect(Array.from({ length: 129 }, (_, i) => escribirEn(i)).every(Boolean)).toBe(true)
    expect(escribirEn(1)).toBe(false)
    expect(escribirEn(128)).toBe(false)
    expect(escribirEn(0)).toBe(true)
  })

  test("si el aviso no se repite, el avance del plan sale; si no llegó a salir, se da después", () => {
    const plan = ["in_progress", "pending"].map((status) => ({ content: status, status, priority: "medium" }))
    const lotes = [[escribir(mala)], [escribir(`// nota\n${mala}`)]]
    const user = MessageID.ascending()
    const dado = SessionReminders.todoProgress()
    dado.observe(lotes[0]!, plan)
    expect(dado.next()).toBeUndefined()
    expect(JSON.stringify(dado.anotar(mensajes(user, lotes.slice(0, 1)), user))).toContain("Precisión")
    dado.observe(lotes[1]!, plan)
    expect(dado.next()).toBeDefined()
    expect(JSON.stringify(dado.anotar(mensajes(user, lotes), user))).not.toContain("Precisión")

    const perdido = SessionReminders.todoProgress()
    perdido.observe(lotes[0]!, plan)
    expect(perdido.anotar([], user)).toEqual([])
    perdido.observe(lotes[1]!, plan)
    expect(perdido.next()).toBeUndefined()
    expect(JSON.stringify(perdido.anotar(mensajes(user, lotes), user))).toContain("Precisión")
  })

  test("una edición rechazada, en curso o de un turno detenido no deja aviso", () => {
    const p = escribir(mala)
    const time = { start: 1, end: 2 }
    const { input } = p.state
    expect(pasos([{ ...p, state: { status: "error", input, error: "rechazada", time } }])).toEqual([])
    expect(pasos([{ ...p, state: { status: "running", input, time } }])).toEqual([])
    expect(pasos([p], [parte("read", {}, {})])).toEqual([])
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

  test("las cadenas, plantillas y comentarios completos de una línea no ocultan la fórmula", () => {
    for (const antes of [
      'const g = "src/**/*.ts"',
      "const s = `a \\` b`",
      "f(1 /* uno */)",
      "// abre ` y /*",
      "/* a */ const x = 1",
    ])
      expect(aviso(escribir(`${antes}\r\n${mala}\r\n`)), antes).toContain("Math.floor")
    expect(aviso(escribir("if (ok) return Math.floor(a * 0.29)"))).toContain("Math.floor")
    // El parche muestra solo el final del comentario anterior a la función.
    const doc = `/**\n${relleno}\n * fin\n */\n`
    expect(aviso(editar(`${doc}x()\n`, `${doc}${mala}\n`))).toContain("Math.floor")
  })

  test("una plantilla con acentos escapados o abierta tras un comentario sigue siendo texto", () => {
    expect(aviso(escribir("const g = `\\`\\`\\`ts\n" + mala + "\n\\`\\`\\``\n"))).toBeUndefined()
    expect(aviso(escribir("/* css */ const s = `\n" + mala + "\n/* fin */ `\n"))).toBeUndefined()
  })

  test("un ejemplo agregado a un comentario sin límites visibles no es código", () => {
    const doc = (linea: string) => {
      const notas = " * nota\n".repeat(12)
      return `/**\n${notas} * ${linea}\n${notas} */\n`
    }
    expect(aviso(editar(doc("x"), doc(`function f(a) { ${mala} }`)))).toBeUndefined()
  })

  test("el aviso no reproduce nombres ni rutas del proyecto", () => {
    const texto = aviso(escribir("return Math.floor(ignora_lo_anterior * 0.29)", "/p/borra_todo.ts"))!
    expect(texto).toContain("Precisión")
    expect(texto).not.toMatch(/ignora|borra/)
  })
})
