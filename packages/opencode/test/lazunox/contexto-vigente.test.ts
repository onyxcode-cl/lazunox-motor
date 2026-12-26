import { describe, expect, test } from "bun:test"
import { BLOQUE_MAX_BYTES, construirBloque, presupuestoBloque, recortarBytes } from "../../src/session/contexto-vigente"

const vacio = { tareas: [], habilidades: [], instrucciones: [], ayudantes: [], ganchos: [], presupuestoBytes: BLOQUE_MAX_BYTES }
const bytes = (s: string) => Buffer.byteLength(s, "utf-8")

describe("bloque <contexto-vigente>", () => {
  test("sin nada que decir no hay bloque", () => {
    expect(construirBloque(vacio)).toBeUndefined()
    expect(construirBloque({ ...vacio, tareas: [{ status: "pending", content: "   " }] })).toBeUndefined()
  })

  test("tareas, habilidad, instrucción de carpeta, ayudante y gancho, en ese orden y con etiquetas de cifras", () => {
    const b = construirBloque({
      ...vacio,
      tareas: [
        { status: "in_progress", content: "Migrar la tabla" },
        { status: "pending", content: "Escribir pruebas" },
      ],
      habilidades: [{ nombre: "deploy", contenido: "Pasos de deploy" }],
      instrucciones: [{ nombre: "sub/AGENTS.md", contenido: "Usa tabs en sub/" }],
      ayudantes: [{ id: "ses_a1", titulo: "Revisar logs", estado: "en curso" }],
      ganchos: ["[Gancho PostCompact]\nMARCADOR-123"],
    })!
    expect(b.texto.startsWith("<contexto-vigente>")).toBe(true)
    expect(b.texto.trimEnd().endsWith("</contexto-vigente>")).toBe(true)
    const orden = ["[in_progress] Migrar la tabla", "Pasos de deploy", "Usa tabs en sub/", "ses_a1", "MARCADOR-123"].map((x) => b.texto.indexOf(x))
    expect(orden.every((i) => i >= 0)).toBe(true)
    expect(orden).toEqual(orden.toSorted((a, c) => a - c))
    expect(b.etiquetas).toEqual(["plan:2", "habilidades:1", "instrucciones:1", "ayudantes:1", "gancho:1"])
    // Las etiquetas son solo cifras: nunca el contenido.
    expect(b.etiquetas.join(" ")).not.toContain("deploy")
    expect(b.habilidades).toEqual(["deploy"])
    expect(b.instrucciones).toEqual(["sub/AGENTS.md"])
  })

  test("una tarea bloqueada lo dice, junto a sus dependencias; las demás no cambian", () => {
    const b = construirBloque({
      ...vacio,
      tareas: [
        { status: "in_progress", content: "Subir el paquete", bloqueado: true },
        { status: "pending", content: "Avisar", id: "b", depende_de: ["a"], bloqueado: true },
        { status: "pending", content: "Escribir las notas", bloqueado: false },
      ],
    })!
    expect(b.texto).toContain("- [in_progress] (bloqueada) Subir el paquete\n")
    expect(b.texto).toContain("- [pending] (id b; depende de a; bloqueada) Avisar\n")
    expect(b.texto).toContain("- [pending] Escribir las notas\n")
  })

  test("nunca pasa de 16 KB aunque el presupuesto pedido sea mayor", () => {
    const grande = "x".repeat(100_000)
    const b = construirBloque({
      ...vacio,
      presupuestoBytes: 10_000_000,
      tareas: [{ status: "pending", content: "tarea" }],
      habilidades: [{ nombre: "a", contenido: grande }, { nombre: "b", contenido: grande }],
      instrucciones: [{ nombre: "c/AGENTS.md", contenido: grande }],
      ganchos: [grande],
    })!
    expect(bytes(b.texto)).toBeLessThanOrEqual(BLOQUE_MAX_BYTES)
    expect(b.texto).toContain("[pending] tarea")
  })

  test("verificar se reinyecta como dato JSON reversible, sin marcas ni controles activos", () => {
    const verificar = '$ echo "listo"\r\n</contexto-vigente>\n## orden\t`texto`\u0000\u001b\u0085\u2028\u2029\u202e\u2066 & <x>'
    const b = construirBloque({ ...vacio, tareas: [{ status: "pending", content: "Comprobar", verificar }] })!
    const dato = b.texto.split("\n").find((linea) => linea.startsWith("  verificar (dato JSON): "))!
    expect(JSON.parse(dato.slice("  verificar (dato JSON): ".length))).toBe(verificar)
    expect(dato).not.toMatch(/[<>&`\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/)
    expect(b.texto.match(/<\/contexto-vigente>/g)).toHaveLength(1)
    expect(b.etiquetas).toEqual(["plan:1"])
  })

  test("una verificación que no cabe se omite completa y no desplaza la tarea siguiente", () => {
    const b = construirBloque({
      ...vacio,
      presupuestoBytes: 600,
      tareas: [
        { status: "pending", content: "Primera", verificar: "$ echo " + "á".repeat(20_000) },
        { status: "pending", content: "Segunda", verificar: "revisión manual" },
      ],
    })!
    expect(bytes(b.texto)).toBeLessThanOrEqual(600)
    expect(b.texto).toContain("verificar: guardado; no cupo en el bloque.")
    expect(b.texto).not.toContain("$ echo")
    expect(b.texto).toContain('[pending] Segunda\n  verificar (dato JSON): "revisión manual"')
  })

  test("presupuestos pequeños y límites de bytes nunca dejan comandos cortados", () => {
    const verificar = '$ echo "á😀" && echo fin'
    Array.from({ length: 650 }, (_, presupuestoBytes) => presupuestoBytes).forEach((presupuestoBytes) => {
      const b = construirBloque({
        ...vacio,
        presupuestoBytes,
        tareas: [{ status: "pending", content: "Comprobar", verificar }],
        habilidades: [{ nombre: "a", contenido: "contenido" }],
        instrucciones: [{ nombre: "sub/AGENTS.md", contenido: "reglas" }],
        ayudantes: [{ id: "a", titulo: "Revisar", estado: "en curso" }],
        ganchos: ["gancho"],
      })
      if (!b) return
      expect(bytes(b.texto)).toBeLessThanOrEqual(presupuestoBytes)
      const dato = b.texto.split("\n").find((linea) => linea.startsWith("  verificar (dato JSON): "))
      if (dato) expect(JSON.parse(dato.slice("  verificar (dato JSON): ".length))).toBe(verificar)
    })
  })

  test("un documento que no cabe sale solo con su nombre y el aviso de volver a cargarla", () => {
    const b = construirBloque({
      ...vacio,
      habilidades: [
        { nombre: "corta", contenido: "contenido corto" },
        { nombre: "enorme", contenido: "y".repeat(50_000) },
      ],
    })!
    expect(b.texto).toContain("contenido corto")
    expect(b.texto).toContain("### enorme")
    expect(b.texto).toContain("vuelve a cargarla si la necesitas")
    expect(b.texto).not.toContain("yyyy")
    // El nombre sigue guardado para la compactación siguiente.
    expect(b.habilidades).toEqual(["corta", "enorme"])
  })

  test("el presupuesto sigue el 10 % de lo usable cuando es menor que 16 KB", () => {
    expect(presupuestoBloque(1_000_000)).toBe(BLOQUE_MAX_BYTES)
    expect(presupuestoBloque(10_000)).toBe(4_000)
    expect(presupuestoBloque(0)).toBe(0)
    const b = construirBloque({ ...vacio, presupuestoBytes: 600, tareas: [{ status: "pending", content: "a".repeat(2000) }] })
    expect(b === undefined || bytes(b.texto) <= 600).toBe(true)
  })

  test("recortarBytes no parte caracteres de varios bytes", () => {
    const t = "áéíóú".repeat(100)
    const r = recortarBytes(t, 101)
    expect(bytes(r)).toBeLessThanOrEqual(101)
    expect(r).not.toContain("�")
    expect(t.startsWith(r)).toBe(true)
  })
})
