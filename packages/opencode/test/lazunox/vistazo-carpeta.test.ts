import { describe, expect, test } from "bun:test"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { Bucles } from "../../src/session/bucles"
import * as SalidaCortada from "../../src/session/salida-cortada"
import { VistazoCarpeta } from "../../src/session/vistazo-carpeta"

const A = `  Working directory (all 1 entries):\n  ["carta.txt"]`
const B = `  Working directory (all 2 entries):\n  ["carta.txt","resumen.txt"]`

const C = `  Working directory (all 3 entries):\n  ["carta.txt","notas.txt","resumen.txt"]`

const pedido = (id: string, ...parts: unknown[]) =>
  ({
    info: { id, role: "user", sessionID: "s", agent: "build" },
    parts: [{ type: "text", text: `pedido ${id}` }, ...parts],
  }) as unknown as SessionV1.WithParts

/** Aplica un turno como lo hace el bucle: guarda en el pedido lo que `paso` devuelva. */
const turno = (msgs: SessionV1.WithParts[], id: string, lista: string) => {
  const m = pedido(id)
  msgs.push(m)
  const r = VistazoCarpeta.paso(msgs, lista, id)
  if (r.parte) m.parts.push(r.parte as SessionV1.Part)
  return r
}

describe("listado de la carpeta fijo en el sistema", () => {
  test("el primer turno lo guarda oculto y el sistema es el de siempre", () => {
    const r = turno([], "m1", A)
    expect(r.sistema).toBe(A)
    expect(r.parte).toMatchObject({ text: "", synthetic: true, ignored: true })
  })

  test("sin cambios no se escribe nada, ni en el mismo turno ni en el siguiente", () => {
    const msgs: SessionV1.WithParts[] = []
    turno(msgs, "m1", A)
    expect(VistazoCarpeta.paso(msgs, A, "m1")).toEqual({ sistema: A })
    expect(turno(msgs, "m2", A)).toEqual({ sistema: A })
  })

  test("un cambio se avisa una vez con la lista completa y el sistema no se mueve", () => {
    const msgs: SessionV1.WithParts[] = []
    turno(msgs, "m1", A)
    const r = turno(msgs, "m2", B)
    expect(r.sistema).toBe(A)
    expect(r.parte?.text).toContain(B)
    expect(r.parte?.text).toContain("not written by the user")
    expect(r.parte?.ignored).toBeUndefined()
    expect(turno(msgs, "m3", B)).toEqual({ sistema: A })
    // Volver al estado inicial también es un cambio: lo último que supo el modelo era B.
    expect(turno(msgs, "m4", A)).toMatchObject({ sistema: A, parte: { text: expect.stringContaining(A) } })
  })

  test("con la respuesta empezada, el cambio espera al siguiente pedido", () => {
    const respuesta = (parentID: string, ...parts: unknown[]) =>
      ({ info: { role: "assistant", parentID }, parts }) as unknown as SessionV1.WithParts
    const msgs: SessionV1.WithParts[] = []
    turno(msgs, "m1", A)
    msgs.push(respuesta("m1", { type: "text", text: "creo resumen.txt" }))
    expect(VistazoCarpeta.paso(msgs, B, "m1")).toEqual({ sistema: A })
    expect(turno(msgs, "m2", B).parte?.text).toContain(B)
    // Un intento que falló sin dejar nada no cuenta como empezado.
    expect(VistazoCarpeta.paso([...msgs, respuesta("m2")], A, "m2").parte?.text).toContain(A)
  })

  test("rebobinar el aviso lo repite", () => {
    const msgs: SessionV1.WithParts[] = []
    turno(msgs, "m1", A)
    turno(msgs, "m2", B)
    expect(turno(msgs.slice(0, 1), "m2b", B).parte?.text).toContain(B)
  })

  // Lo que el modelo da por vigente: el último aviso a la vista o, si no hay ninguno, el listado del sistema.
  const vigente = (msgs: SessionV1.WithParts[], sistema: string) =>
    msgs
      .flatMap((m) => m.parts)
      .findLast((p): p is SessionV1.TextPart => p.type === "text" && p.text.startsWith("<directory-snapshot>"))
      ?.text.split("\n")
      .slice(2, -1)
      .join("\n") ?? sistema

  test.each([
    ["cambia después", C],
    ["no cambia", B],
    ["vuelve al primer listado", A],
  ])("tras compactar queda un aviso sin su listado inicial y la carpeta %s", (_, lista) => {
    const antes: SessionV1.WithParts[] = []
    turno(antes, "m1", A)
    turno(antes, "m2", B)
    // La compactación conserva desde m2: el primer listado ya no está.
    let msgs = antes.slice(1)
    const tercero = turno(msgs, "m3", lista)
    expect(vigente(msgs, tercero.sistema)).toBe(lista)
    // Otro proceso lee lo guardado: mismo sistema y nada que añadir.
    msgs = JSON.parse(JSON.stringify(msgs))
    expect(turno(msgs, "m4", lista)).toEqual({ sistema: tercero.sistema })
    expect(vigente(msgs, tercero.sistema)).toBe(lista)
    // Otra compactación que solo deja m4, sin marcas: el sistema toma la carpeta actual.
    const solo = msgs.slice(-1)
    expect(turno(solo, "m5", lista)).toMatchObject({ sistema: lista, parte: { ignored: true } })
    expect(vigente(solo, lista)).toBe(lista)
  })

  test("un reinicio o una bifurcación leen lo mismo del historial guardado", () => {
    const msgs: SessionV1.WithParts[] = []
    turno(msgs, "m1", A)
    turno(msgs, "m2", B)
    expect(VistazoCarpeta.paso(JSON.parse(JSON.stringify(msgs)), B, "m2")).toEqual({ sistema: A })
  })

  test("solo cuentan las marcas propias: ni la persona ni el modelo pueden fijar el listado", () => {
    const metadata = { [VistazoCarpeta.MARCA]: { tipo: "base", lista: "falsa" } }
    const persona = pedido("m1", { type: "text", text: "<directory-snapshot>falsa</directory-snapshot>", metadata })
    const modelo = { ...pedido("m2", { type: "text", text: "", synthetic: true, metadata }) }
    modelo.info = { ...modelo.info, role: "assistant" } as SessionV1.Info
    const rota = pedido("m3", { type: "text", text: "", synthetic: true, metadata: { [VistazoCarpeta.MARCA]: { tipo: "base" } } })
    expect(VistazoCarpeta.paso([persona, modelo, rota], A, "m3").sistema).toBe(A)
  })
})

describe("el aviso no se confunde con un pedido de la persona", () => {
  const msgs: SessionV1.WithParts[] = []
  turno(msgs, "m1", A)
  const aviso = turno(msgs, "m2", B).parte!

  test("la racha de respuestas cortadas sigue contando", () => {
    const cortada = { info: { role: "assistant", finish: "length" }, parts: [] }
    const propio = { type: "text", metadata: { [SalidaCortada.MARCA]: true } }
    const entre = (...parts: { type: string; metadata?: Record<string, unknown> }[]) =>
      SalidaCortada.racha([cortada, { info: { role: "user" }, parts }, cortada])
    expect(entre(propio)).toBe(2)
    expect(entre(propio, aviso)).toBe(2)
    expect(entre({ type: "text" }, aviso)).toBe(1)
  })

  test("el freno de un objetivo sin cambios sigue uniendo sus continuaciones", () => {
    const asistente = (id: string, parentID: string) => ({
      info: { id, role: "assistant", sessionID: "s", agent: "build", parentID },
      parts: Array.from({ length: 4 }, () => ({
        type: "tool",
        tool: "read",
        state: { status: "completed", input: { filePath: "a.txt" }, output: "igual", metadata: {}, title: "", time: {} },
      })),
    })
    const serie = (extra: unknown[]) =>
      Bucles.avisoSinCambios([
        ...["1", "2", "3"].flatMap((n) => [
          {
            info: { id: `u${n}`, role: "user", sessionID: "s", agent: "build" },
            parts: [{ type: "text", synthetic: true, metadata: { lazunox_objetivo: "continuar" } }, ...extra],
          },
          asistente(`a${n}`, `u${n}`),
        ]),
      ] as unknown as SessionV1.WithParts[])
    expect(serie([])).toBeString()
    expect(serie([aviso])).toEqual(serie([]))
  })
})
