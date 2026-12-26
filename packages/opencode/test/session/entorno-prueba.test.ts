import { describe, expect, test } from "bun:test"
import path from "node:path"
import { EntornoPrueba } from "@/session/entorno-prueba"
import { OrdenShell } from "@/session/orden-shell"

describe("assert en Python", () => {
  for (const orden of [
    "python -O calcular.py",
    "python3.12 -OO calcular.py",
    "py -3.11 -BOO -m unittest",
    "'/ruta con espacio/python3' -IO -c 'assert 0'",
    "python -W ignore -X dev -O -",
    "python -Oc 'assert 0'",
    "python -OOm pytest",
    "python.exe -OB calcular.py",
  ])
    test(orden, () => expect(EntornoPrueba.sinAssert(orden)).toBe(true))

  for (const orden of [
    "python -B calcular.py -OO",
    "python3 -c 'print(\"-O\")'",
    "python -m herramienta -O",
    "python -W O -X O calcular.py",
    "python -Xopcion=O calcular.py",
    "python -- -O",
    "node -O verifica.js",
  ])
    test(orden, () => expect(EntornoPrueba.sinAssert(orden)).toBe(false))

  const orden = "python3 revision.py"
  for (const prefijo of [
    "PYTHONOPTIMIZE=1",
    'env PYTHONOPTIMIZE="2"',
    "export PYTHONOPTIMIZE=false &&",
    "cd src && env PATH=/bin PYTHONOPTIMIZE='yes'",
    "PYTHONOPTIMIZE=1 uv run",
    "export PYTHONOPTIMIZE=1 && echo listo &&",
  ])
    test(prefijo, () => expect(EntornoPrueba.sinAssert(orden, `${prefijo} ${orden}`)).toBe(true))

  for (const prefijo of [
    "PYTHONOPTIMIZE=0",
    "PYTHONOPTIMIZE=''",
    'env PYTHONOPTIMIZE="00"',
    "export PYTHONOPTIMIZE=1 && unset PYTHONOPTIMIZE &&",
    "export PYTHONOPTIMIZE=1 && PYTHONOPTIMIZE=0",
    "PYTHONOPTIMIZE=1 python3 otra.py &&",
    "echo 'PYTHONOPTIMIZE=1' &&",
  ])
    test(prefijo, () => expect(EntornoPrueba.sinAssert(orden, `${prefijo} ${orden}`)).toBe(false))

  test("aislar el intérprete ignora el entorno, pero admite -O explícito", () => {
    for (const opcion of ["-I", "-E", "-BE"]) {
      const texto = `python ${opcion} -c "assert True"`
      expect(EntornoPrueba.sinAssert(texto, "PYTHONOPTIMIZE=2 " + texto)).toBe(false)
    }
    expect(EntornoPrueba.sinAssert("python -IO ver.py")).toBe(true)
  })

  test("repetir la misma orden en una cadena conserva el entorno de cada ejecución", () => {
    const cadena = `PYTHONOPTIMIZE=1 ${orden} && ${orden}`
    expect(OrdenShell.segmentos(cadena).map((s) => s.texto)).toEqual([orden, orden])
    expect(OrdenShell.segmentos(cadena, true).map((s) => s.texto)).toEqual(["PYTHONOPTIMIZE=1 " + orden, orden])
    expect(EntornoPrueba.sinAssert(orden, cadena, 0)).toBe(true)
    expect(EntornoPrueba.sinAssert(orden, cadena, 1)).toBe(false)
  })
})

describe("entorno de una comprobación fallida", () => {
  const cwd = path.resolve("proyecto")
  const ruta = (archivo: string) => path.resolve(cwd, archivo)
  const base = ruta("pruebas")
  const fallo = {
    inicio: 10,
    corrida: "fallo",
    temas: [ruta("producto.py")],
    programas: [
      { codigo: "from producto import f\nfrom datos import casos\nassert f(1) in casos", base, python: true },
    ],
    cwd,
    pytest: true,
  }
  const edicion = (archivo: string, fin = 15) => ({ archivo: ruta(archivo), fin })

  test("solo cambios en el intervalo y ajenos a la propia orden que falló", () => {
    const datos = "pruebas/datos.py"
    expect(EntornoPrueba.cambio(fallo, 20, [edicion(datos)])).toBe(true)
    expect(EntornoPrueba.cambio(fallo, 20, [edicion(datos, 8), edicion(datos, 21)])).toBe(false)
    expect(EntornoPrueba.cambio(fallo, 20, [{ ...edicion(datos), parte: "fallo" }])).toBe(false)
    expect(EntornoPrueba.cambio(fallo, 20, [edicion("producto.py"), edicion("ajeno/datos.py")])).toBe(false)
  })

  for (const [codigo, archivo] of [
    ["import os, muestras as x", "pruebas/muestras.py"],
    ["from datos.serie import valores as v", "datos/serie.py"],
    ["from . import muestras", "pruebas/muestras.py"],
    ["from ..datos import (\\\n    muestras as m,\\\n)", "datos/muestras.py"],
    ["from datos import muestras", "datos/__init__.py"],
    ["import datos.muestras as x", "datos/muestras.py"],
    ["from .valores import precio", "pruebas/valores.py"],
  ] as const)
    test(codigo, () => {
      const programa = { codigo, base, python: true, desde: cwd }
      const prueba = { ...fallo, programas: [programa], pytest: false }
      expect(EntornoPrueba.cambio(prueba, 20, [edicion(archivo)])).toBe(true)
      expect(EntornoPrueba.cambio(prueba, 20, [edicion("datos/otra.py")])).toBe(false)
    })

  test("una mención en comentarios, texto o un programa ajeno a Python no es un import", () => {
    const codigo = '# from muestras import valores\n"""ejemplo\nimport muestras\n"""'
    const programas = [
      { codigo, base, python: true },
      { codigo: "import muestras", base, python: false },
    ]
    expect(EntornoPrueba.cambio({ ...fallo, programas }, 20, [edicion("pruebas/muestras.py")])).toBe(false)
  })

  test("pytest carga la configuración del árbol de pruebas aunque nadie la importe", () => {
    for (const archivo of [
      "pruebas/conftest.py",
      "conftest.py",
      "pytest.ini",
      "pyproject.toml",
      "setup.cfg",
      "tox.ini",
    ]) {
      expect(EntornoPrueba.cambio(fallo, 20, [edicion(archivo)])).toBe(true)
      expect(EntornoPrueba.cambio({ ...fallo, pytest: false }, 20, [edicion(archivo)])).toBe(false)
    }
    expect(EntornoPrueba.cambio(fallo, 20, [edicion("otro/conftest.py")])).toBe(false)
    expect(EntornoPrueba.cambio({ ...fallo, programas: [] }, 20, [edicion("pruebas/conftest.py")])).toBe(true)
  })
})
