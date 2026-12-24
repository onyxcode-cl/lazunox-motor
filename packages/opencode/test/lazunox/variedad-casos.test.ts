import { describe, expect, test } from "bun:test"
import { CambioLogica } from "../../src/session/cambio-logica"
import { VariedadCasos } from "../../src/session/variedad-casos"

const f = [{ local: "f", propio: "f" }]
const observar = (codigo: string, python: boolean) =>
  VariedadCasos.observar(codigo, f, (c) => CambioLogica.limpiar(c, python ? "x.py" : "x.js"), python)
const veredicto = (...vistas: ReturnType<typeof observar>[]) =>
  VariedadCasos.veredicto(
    vistas.flatMap((v) => v?.llamadas ?? []),
    8,
  )
const js = (codigo: string) => veredicto(observar(codigo, false))
const py = (codigo: string) => veredicto(observar(codigo, true))

describe("si un programa mueve las entradas de forma independiente", () => {
  test.each([
    ["dos bucles", "for (let a=0;a<90;a++) for (let b=0;b<50;b++) eq(f(a,b),1)"],
    ["uno depende del otro sin ir atado", "for (let a=1;a<200;a++) for (let b=1;b<=a;b++) eq(f(a,b),1)"],
    ["hacia atrás", "for (let a=200;a>0;a--) for (let b=40;b>0;b--) eq(f(a,b),1)"],
    [
      "una lista que crece",
      "const l=[0,1]\nfor(let i=0;i<99;i++) l.push(i)\nfor (let a=0;a<9;a++) for (const b of l) eq(f(a,b),1)",
    ],
    ["en una función auxiliar", "const ver=(a,b)=>eq(f(a,b),1);for(let a=0;a<99;a++)for(let b=1;b<40;b++)ver(a,b)"],
    ["al azar en cada vuelta", "for(let a=0;a<500;a++){const b=1+Math.floor(Math.random()*90);eq(f(a,b),1)}"],
    [
      "valores escritos uno a uno, y además un recorrido parcial",
      "for(let a=0;a<80;a++){" +
        Array.from({ length: 39 }, (_, i) => `eq(f(a,${i + 1}),1)`).join(";") +
        "}for(let b=1;b<40;b++)eq(f(0,b),0)",
    ],
  ])("cruzada: %s", (_, codigo) => expect(js(codigo)).toBe("cruzada"))

  test.each([
    ["dos bucles", "for a in range(100):\n  for b in range(50):\n    assert f(a, b) == 1"],
    ["product", "for a, b in product(range(90), range(90)):\n  assert f(a, b) == 1"],
    ["comprensión", "assert all(f(a, b) == 1 for a in range(90) for b in range(90))"],
    ["con nombre y en otro orden", "for a in range(99):\n  for b in range(99):\n    assert f(b=b, a=a) == 1"],
    [
      "en una función auxiliar",
      "def ver(a, b):\n  assert f(a, b) == 1\nfor a in range(99):\n  for b in range(1, 40):\n    ver(a, b)",
    ],
  ])("cruzada en Python: %s", (_, codigo) => expect(py(codigo)).toBe("cruzada"))

  test.each([
    [
      "rango con una lista breve, dentro de un objeto y una plantilla",
      "for (let t=0;t<=200;t++) { for (const p of [0,1,25,99]) eq(f([{v:`#${t}`,n:1}],p),1) }",
    ],
    ["la lista tiene nombre", "const l=[0,1,10]\nfor (let t=0;t<=200;t++) for (const p of l) eq(f(t,p),1)"],
    ["forEach", "const l=[1,2,3]\nl.forEach(a => { for (let b=0;b<99;b++) eq(f(a,b),1) })"],
    [
      "bastantes casos elegidos a mano",
      "const l=[[f(1,2),1],[f(7,3),3],[f(9,4),3],[f(10,5),2],[f(0,3),0],[f(8,8),1],[f(5,1),5],[f(6,4),2],[f(12,5),3]];for(const [a,e] of l)eq(a,e)",
    ],
    ["la otra entrada es un número fijo", "for (let t=0;t<=200;t++) eq(f(t,3),1)"],
  ])("corta: %s", (_, codigo) => expect(js(codigo)).toBe("corta"))

  test.each([
    ["cada una por su lado", "for (let t=0;t<=200;t++) eq(f(t,10),1)\nfor (let p=0;p<=100;p++) eq(f(1000,p),1)"],
    [
      "por su lado dentro de listas",
      "for (let t=0;t<=200;t++) eq(f([{v:t,n:2}],10),1)\nfor (let p=0;p<=100;p++) eq(f([{v:5,n:1},{v:7,n:1}],p),1)",
    ],
    [
      "dos bucles que llaman igual a sus variables",
      "for(let t=0;t<80;t++){const c=1;eq(f(t,c),t)}for(let c=1;c<40;c++){const t=0;eq(f(t,c),0)}",
    ],
    ["la misma en las dos", "for (let t=1;t<200;t++) eq(f(t,t),1)"],
    ["la misma con otro nombre", "for (let t=1;t<200;t++) { const c=t; eq(f(t,c),1) }"],
    ["una se calcula con la otra", "for (let t=1;t<200;t++) eq(f(t*2,t),2)"],
    ["un bucle que solo da una vuelta", "for (let t=1;t<200;t++) for (let c=1;c<=1;c++) eq(f(t,c),t)"],
    ["una lista de un solo valor", "for (let t=1;t<200;t++) for (const c of [1]) eq(f(t,c),t)"],
    ["un while con la misma en las dos", "let t=1;while(t<200){eq(f(t,t),1);t++}"],
    [
      "una función auxiliar",
      "const ver=(t,c)=>eq(f(t,c),1);for(let t=0;t<99;t++)ver(t,1);for(let c=1;c<99;c++)ver(0,c)",
    ],
    [
      "el cruce está, pero nadie mira su resultado",
      "for(let t=0;t<80;t++)eq(f(t,1),t);for(let c=1;c<40;c++)eq(f(0,c),0);for(let t=1;t<80;t++)for(let c=1;c<40;c++)f(t,c)",
    ],
  ])("sueltas: %s", (_, codigo) => expect(js(codigo)).toBe("sueltas"))

  test.each([
    [
      "por su lado, una con nombre",
      "for a in range(99):\n  assert f(a, 5) == 1\nfor b in range(50):\n  assert f(7, b=b) == 1",
    ],
    ["un range de un valor", "for t in range(500):\n  for c in range(1, 2):\n    assert f(t, c) == t"],
    ["la misma en las dos", "for t in range(1, 500):\n  assert f(t, t) == 1"],
    ["dos rangos a la par", "for t, c in zip(range(200), range(200)):\n  assert f(t, c) == 1"],
  ])("sueltas en Python: %s", (_, codigo) => expect(py(codigo)).toBe("sueltas"))

  test.each([
    ["valores de una función propia", "for (let k=0;k<200;k++) eq(f(azar(9),azar(100)),1)"],
    ["un acumulador", "let e=0\nfor (let t=0;t<=200;t++) { eq(f(e,1),1); eq(f(2,t),1); e+=3 }"],
    ["un resto puede dispersar los valores", "for (let k=0;k<500;k++) eq(f(1+k*17,k%100),1)"],
  ])("no opina: %s", (_, codigo) => expect(js(codigo)).toBeUndefined())

  test("una sola entrada no se cruza con nada, y dos casos son pocos", () => {
    expect(js("for (let t=0;t<=200;t++) eq(f(t),1)")).toBe("bastan")
    expect(js("eq(f(1,2),1);eq(f(2,3),1)")).toBe("pocos")
  })

  test("repartir la comprobación en varios programas no cambia lo que demuestra", () => {
    const una = "for(let t=0;t<80;t++)eq(f(t,1),t);"
    const otra = "for(let c=1;c<40;c++)eq(f(0,c),0);"
    const cruce = "for(let t=0;t<80;t++)for(let c=1;c<40;c++)eq(f(t,c),1);"
    const partes = [una, otra].map((c) => observar(c, false))
    expect(veredicto(...partes)).toBe(js(una + otra))
    expect(veredicto(...partes)).toBe("sueltas")
    expect(veredicto(observar(cruce, false), ...partes)).toBe("cruzada")
    expect(veredicto(...partes, observar(cruce, false))).toBe("cruzada")
  })

  test("llamar sin comparar no es comprobar", () => {
    expect(observar("for(let t=0;t<99;t++)f(t,1)", false)?.ignorada).toBe(true)
    expect(observar("for(let t=0;t<99;t++)console.log(f(t,1))", false)?.ignorada).toBe(true)
    expect(observar("for(let t=0;t<99;t++){const r=f(t,1);if(r!==t)throw new Error(t)}", false)?.ignorada).toBe(false)
  })

  test("una cadena larga de asignaciones no multiplica el trabajo", () => {
    const cadena = Array.from({ length: 900 }, (_, i) => `const v${i + 1}=v${i}+v${i}`).join("\n")
    expect(js(`${cadena}\neq(f(v900,1),1);eq(f(v899,2),1)`)).toBeUndefined()
    expect(observar("for (let a=0;a<9;a++) eq(f(a,a),1)\n" + " ".repeat(40_000), false)).toBeUndefined()
  })
})
