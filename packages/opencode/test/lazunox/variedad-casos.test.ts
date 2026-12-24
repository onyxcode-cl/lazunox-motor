import { describe, expect, test } from "bun:test"
import { CambioLogica } from "../../src/session/cambio-logica"
import { VariedadCasos } from "../../src/session/variedad-casos"

const js = (codigo: string) => VariedadCasos.variedad(codigo, ["f"], (c) => CambioLogica.limpiar(c, "x.js"))
const py = (codigo: string) => VariedadCasos.variedad(codigo, ["f"], (c) => CambioLogica.limpiar(c, "x.py"))

describe("si un programa combina las entradas", () => {
  test.each([
    ["dos bucles", "for (let a=0;a<90;a++) for (let b=0;b<50;b++) eq(f(a,b),1)"],
    [
      "una lista que crece",
      "const l=[0,1]\nfor(let i=0;i<99;i++) l.push(i)\nfor (let a=0;a<9;a++) for (const b of l) f(a,b)",
    ],
    [
      "una sola vuelta que mueve las dos",
      "for (let k=0;k<500;k++) { const a=1+k*17\n const l=[\n {p:a},\n {p:2+k}\n]\n f(l,k%100)}",
    ],
  ])("cruzada: %s", (_, codigo) => expect(js(codigo)).toBe("cruzada"))

  test.each([
    ["dos bucles", "for a in range(100):\n  for b in range(50):\n    assert f(a, b) == 1"],
    ["product", "for a, b in product(range(90), range(90)):\n  assert f(a, b) == 1"],
    ["comprensión", "assert all(f(a, b) == 1 for a in range(90) for b in range(90))"],
  ])("cruzada en Python: %s", (_, codigo) => expect(py(codigo)).toBe("cruzada"))

  test.each([
    [
      "rango con una lista breve, dentro de un objeto y una plantilla",
      "for (let t=0;t<=200;t++) { for (const p of [0,1,25,99]) f([{v:`#${t}`,n:1}],p) }",
    ],
    ["la lista tiene nombre", "const l=[0,1,10]\nfor (let t=0;t<=200;t++) for (const p of l) f(t,p)"],
    ["forEach", "const l=[1,2,3]\nl.forEach(a => { for (let b=0;b<99;b++) f(a,b) })"],
    ["una tabla de pocas filas", "for (const [a,b] of [[1,2],[3,4]]) f(a,b)"],
    ["la otra entrada es un número fijo", "for (let t=0;t<=200;t++) f(t,3)"],
  ])("corta: %s", (_, codigo) => expect(js(codigo)).toBe("corta"))

  test("sueltas: cada entrada varía por su lado", () => {
    expect(js("for (let t=0;t<=200;t++) f(t,10)\nfor (let p=0;p<=100;p++) f(1000,p)")).toBe("sueltas")
    expect(js("for (let t=0;t<=200;t++) f([{v:t,n:2}],10)\nfor (let p=0;p<=100;p++) f([{v:5,n:1},{v:7,n:1}],p)")).toBe(
      "sueltas",
    )
    expect(py("for a in range(100):\n  assert f(a, 5) == 1\nfor b in range(50):\n  assert f(7, b=b) == 1")).toBe(
      "sueltas",
    )
  })

  test.each([
    ["una sola entrada", "for (let t=0;t<=200;t++) f(t)"],
    ["la otra es un texto", "for (let t=0;t<=200;t++) f(t,'cm')"],
    ["valores al azar", "for (let k=0;k<200;k++) f(azar(9),azar(100))"],
    ["un generador propio", "function azar(){return 1}\nfor (let k=0;k<200;k++) {f(k,3);f(2,azar())}"],
    ["dentro de una función auxiliar", "function ver(t,p){eq(f(t,p),1)}\nfor (let t=0;t<9;t++) ver(t,1)"],
    ["un acumulador", "let e=0\nfor (let t=0;t<=200;t++) { f(e,1); f(2,t); e+=3 }"],
    ["la misma entrada en listas de distinto largo", "for (let t=0;t<=200;t++) { f([t],''); f([1,t],'') }"],
    ["sin recorridos", "f(1,2);f(2,3)"],
  ])("no opina: %s", (_, codigo) => expect(js(codigo)).toBeUndefined())

  test("una cadena larga de asignaciones no multiplica el trabajo", () => {
    const cadena = Array.from({ length: 900 }, (_, i) => `const v${i + 1}=v${i}+v${i}`).join("\n")
    expect(js(`${cadena}\nf(v900,1);f(v899,2)`)).toBeUndefined()
    expect(js("for (let a=0;a<9;a++) for (let b=0;b<9;b++) f(a,b)\n" + " ".repeat(40_000))).toBeUndefined()
  })
})
