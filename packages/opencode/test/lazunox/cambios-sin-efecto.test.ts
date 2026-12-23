import { describe, expect, test } from "bun:test"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { Bucles } from "@/session/bucles"

let n = 0
const parte = (tool: string, filePath: string, state: object) =>
  ({ id: `prt_${++n}`, type: "tool", tool, callID: `c${n}`, state: { input: { filePath }, time: { start: 1, end: 2 }, ...state } }) as unknown as SessionV1.Part
const igual = (archivo: string) => parte("write", archivo, { status: "completed", output: "", title: "", metadata: { sinCambios: true } })
const cambia = (archivo: string) => parte("write", archivo, { status: "completed", output: "", title: "", metadata: {} })
const falla = (archivo: string) => parte("edit", archivo, { status: "error", error: "oldString not found" })
const lee = (archivo: string) => parte("read", archivo, { status: "completed", output: "", title: "", metadata: {} })
const paso = (...parts: SessionV1.Part[]) =>
  ({ info: { id: `msg_${++n}`, role: "assistant", parentID: "msg_pedido", agent: "build" }, parts }) as unknown as SessionV1.WithParts
const veces = <T>(total: number, f: (i: number) => T) => Array.from({ length: total }, (_, i) => f(i))

describe("cambios de archivos sin efecto", () => {
  test("comprobar muchos archivos distintos que ya estaban al día no avisa ni corta", () => {
    const lote = [paso(...veces(40, (i) => igual(`/p/${i}.txt`)))]
    const deUno = veces(40, (i) => paso(igual(`/p/${i}.txt`)))
    for (const caso of [lote, deUno]) {
      expect(Bucles.avisoSinEfecto(caso)).toBeUndefined()
      expect(Bucles.atascado(caso)).toBe(false)
    }
  })

  test("un lote entero que falla recibe el aviso y ocasiones de cambiar antes del corte", () => {
    const lote = () => paso(...veces(10, (i) => falla(`/p/${i}.txt`)))
    expect(Bucles.avisoSinEfecto([lote()])).toContain("10 intentos")
    expect(Bucles.atascado([lote()])).toBe(false)
    expect(Bucles.atascado([lote(), lote(), lote()])).toBe(false)
    expect(Bucles.atascado([lote(), lote(), lote(), lote()])).toBe(true)
  })

  test("un bucle real sobre los mismos archivos se avisa a la tercera y se corta a la octava", () => {
    for (const f of [() => igual("/p/a.txt"), () => falla("/p/a.txt")]) {
      expect(Bucles.avisoSinEfecto(veces(2, () => paso(f())))).toBeUndefined()
      expect(Bucles.avisoSinEfecto(veces(3, () => paso(f())))).toContain("3 intentos")
      expect(Bucles.atascado(veces(7, () => paso(f())))).toBe(false)
      expect(Bucles.atascado(veces(8, () => paso(f())))).toBe(true)
    }
    expect(Bucles.atascado(veces(8, (i) => paso(igual(`/p/${i % 2}.txt`), lee("/p/0.txt"))))).toBe(true)
  })

  test("un cambio real o hacer otra cosa rompe la serie", () => {
    const bucle = veces(8, () => paso(falla("/p/a.txt")))
    expect(Bucles.atascado([...bucle, paso(cambia("/p/a.txt")), paso(falla("/p/a.txt"))])).toBe(false)
    expect(Bucles.atascado([...bucle, paso(lee("/p/a.txt"))])).toBe(false)
    expect(Bucles.avisoSinEfecto([...bucle, paso(lee("/p/a.txt"))])).toBeUndefined()
  })
})
