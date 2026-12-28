import { expect, test } from "bun:test"
import { link, mkdtemp, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { EstadoGuion } from "@/tool/shell/estado-guion"
import { PartID, SessionID } from "@/session/schema"
import type { Tool } from "@/tool/tool"

test("una opción o aviso interno no pierde la versión del guion, ni se cruza a otro pedido", async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "lazunox-guion-")))
  try {
    const filePath = path.join(dir, "prueba.py")
    const texto = "assert 1 == 1"
    await writeFile(filePath, texto)
    const selloGuion = await EstadoGuion.trasEdicion(filePath, texto)
    expect(selloGuion).toBeString()
    const sessionID = "ses_prueba"
    const edit = {
      info: { role: "assistant", sessionID, path: { cwd: dir } },
      parts: [
        { type: "tool", tool: "edit", state: { status: "completed", input: { filePath }, metadata: { selloGuion } } },
      ],
    }
    const mensaje = (synthetic: boolean) => ({
      info: { role: "user", sessionID },
      parts: [{ type: "text", text: "Verifica", synthetic }],
    })
    const consultar = (orden: string, extra: unknown[] = []) =>
      EstadoGuion.antesDeLanzar(
        { sessionID, messages: [edit, ...extra], lecturaPermitida: () => true } as unknown as Tool.Context,
        orden,
        dir,
        dir,
      )
    await writeFile(filePath, "")
    for (const orden of [
      "python -B prueba.py",
      "python3.12 -X utf8 prueba.py caso",
      "node --no-warnings prueba.py",
      'node -- "prueba.py" "nombre de caso"',
      "/usr/bin/python3 prueba.py",
      "python prueba.py --caso A",
    ]) {
      expect(await consultar(orden)).toBe("vacio")
    }
    expect(await consultar("python prueba.py", [mensaje(true)])).toBe("vacio")
    expect(await consultar("python prueba.py", [mensaje(false)])).toBeUndefined()
    for (const orden of [
      "node -e prueba.py",
      "python -c prueba.py",
      "python -X prueba.py otro.py",
      "node --require prueba.py otro.js",
      "node otro.js prueba.py",
      "python 'prueba.py'x",
      'python "$FILE"',
      "python prueba.py && echo ok",
      "python prueba.py\necho ok",
      "python prueba.py > salida",
    ]) {
      expect(await consultar(orden)).toBeUndefined()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("una orden encadenada deja constancia de qué archivos editados se volvieron a escribir mientras corría", async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "lazunox-versiones-")))
  try {
    const [prueba, producto] = [path.join(dir, "prueba.py"), path.join(dir, "producto.py")]
    await writeFile(prueba, "assert 1 == 1")
    await writeFile(producto, "x = 1")
    const sessionID = "ses_prueba"
    const parte = (id: string, filePath: string, content = "", metadata = {}) => ({
      info: { role: "assistant", sessionID, path: { cwd: dir } },
      parts: [
        { type: "tool", id, tool: "write", state: { status: "completed", input: { filePath, content }, metadata } },
      ],
    })
    const vigilar = (
      orden: string,
      lecturaPermitida = () => true,
      messages: unknown[] = [parte("prt_a", prueba), parte("prt_b", producto)],
    ) =>
      EstadoGuion.vigilar(
        {
          sessionID,
          messages,
          lecturaPermitida,
        } as unknown as Tool.Context,
        orden,
        dir,
      )
    const orden = "sh a.sh && python3 prueba.py && sh b.sh"
    const ver = (a: boolean, b: boolean) => [
      { id: PartID.make("prt_a"), indice: 0, igual: a },
      { id: PartID.make("prt_b"), indice: 0, igual: b },
    ]
    expect(await (await vigilar(orden))!()).toMatchObject(ver(true, true))
    const repuesta = (await vigilar(orden))!
    const { atime, mtime } = await stat(prueba)
    await writeFile(prueba, "")
    await writeFile(prueba, "assert 1 == 1")
    await utimes(prueba, atime, mtime)
    expect(await repuesta()).toMatchObject(ver(false, true))
    const movida = (await vigilar(orden))!
    await rename(producto, producto + ".x")
    await rename(producto + ".x", producto)
    expect(await movida()).toMatchObject(ver(true, false))
    // Un archivo que la prueba nombra también cuenta, salvo que lo escriba ella misma.
    const datos = path.join(dir, "casos.json")
    await writeFile(datos, "[1]")
    const lectora = [parte("prt_a", prueba, "casos = json.load(open('casos.json'))")]
    const escritora = [parte("prt_a", prueba, "with open('casos.json', 'w') as f: pass")]
    for (const [messages, citados] of [
      [lectora, { citados: false as const }],
      [escritora, {}],
    ] as const) {
      const vigila = (await vigilar(orden, () => true, messages))!
      await writeFile(datos, "[1]")
      expect(await vigila()).toMatchObject([{ id: PartID.make("prt_a"), indice: 0, igual: true, ...citados }])
    }
    // Lo que ya estaba distinto o vacío al empezar no es lo que dejó la edición.
    const selloGuion = await EstadoGuion.trasEdicion(prueba, "assert 1 == 1")
    await writeFile(prueba, "")
    expect(await (await vigilar(orden, () => true, [parte("prt_a", prueba, "", { selloGuion })]))!()).toMatchObject([
      { id: PartID.make("prt_a"), indice: 0, igual: false, inicio: false },
    ])
    // Sin permiso de lectura no se mira.
    expect(await vigilar(orden, () => false)).toBeUndefined()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("entre órdenes consta qué contenido y cuántos datos había, sin abrir lo que nadie editó", async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "lazunox-entre-")))
  try {
    const sessionID = SessionID.descending()
    const [prueba, datos] = [path.join(dir, "prueba.py"), path.join(dir, "casos.txt")]
    const codigo = "assert open('casos.txt').read()"
    await writeFile(prueba, codigo)
    await writeFile(datos, "1\n2\n3\n")
    const selloGuion = await EstadoGuion.trasEdicion(prueba, codigo)
    const ctx = (legible = true) =>
      ({
        sessionID,
        lecturaPermitida: (ruta: string) => legible || !ruta.endsWith(".txt"),
        messages: [
          {
            info: { role: "assistant", sessionID, path: { cwd: dir } },
            parts: [
              {
                type: "tool",
                id: PartID.make("prt_a"),
                tool: "write",
                state: { status: "completed", input: { filePath: prueba, content: codigo }, metadata: { selloGuion } },
              },
            ],
          },
        ],
      }) as unknown as Tool.Context
    const tras = async (orden: string, cambia: () => Promise<unknown>, legible = true) => {
      const comparar = (await EstadoGuion.vigilar(ctx(legible), orden, dir))!
      await cambia()
      return (await comparar())[0]!
    }
    const duda = () => EstadoGuion.antesDeLanzar(ctx(), "python3 prueba.py", dir, dir)
    const nada = async () => {}
    expect(await tras("sh a.sh", nada)).toMatchObject({ igual: true, version: [0, 0] })
    // Volver a escribir lo mismo, cambiar la fecha o los permisos no es otra versión.
    expect(await tras("sh a.sh", () => writeFile(prueba, codigo))).toMatchObject({ igual: false, version: [0, 0] })
    expect(await duda()).toBeUndefined()
    expect(await tras("sh a.sh", () => writeFile(prueba, "pass"))).toMatchObject({ version: [0, 1] })
    expect(await duda()).toBe("distinto")
    expect(await tras("sh a.sh", () => writeFile(prueba, codigo))).toMatchObject({ version: [1, 0] })
    expect(await duda()).toBeUndefined()

    expect(await tras("sh a.sh", () => writeFile(datos, ""))).toMatchObject({
      datos: [[1, 0, 1]],
      vacios: [false, true],
    })
    expect(await tras("python3 prueba.py", nada)).toMatchObject({ datos: [[1, 1, 1]], vacios: [true, true] })
    const repuesta = await tras("sh a.sh", () => writeFile(datos, "1\n2\n3\n"))
    expect(repuesta).toMatchObject({ datos: [[1, 1, 0]], vacios: [true, false] })
    // Lo que se recorta a la vista es la referencia nueva.
    await tras("seq 2 > casos.txt", () => writeFile(datos, "1\n2\n"))
    expect(await tras("python3 prueba.py", nada)).not.toHaveProperty("vacios")
    // Menos datos siguen siendo datos. Sin el archivo no hay una versión a la que volver.
    expect(await tras("sh a.sh", () => writeFile(datos, "1\n\n"))).not.toHaveProperty("vacios")
    const quitado = await tras("sh a.sh", () => rm(datos))
    expect(quitado.datos![0]![2]).toBe(EstadoGuion.AUSENTE)
    expect(quitado).not.toHaveProperty("vacios")
    await writeFile(datos, "1\n2\n3\n")
    // Con otro nombre para el mismo archivo no se lee, así que no se afirma nada de su contenido.
    await link(prueba, path.join(dir, "otra.py"))
    expect(await EstadoGuion.vigilar(ctx(), "sh a.sh", dir)).toBeUndefined()
    await rm(path.join(dir, "otra.py"))
    expect(await tras("sh a.sh", () => writeFile(datos, ""), false)).not.toHaveProperty("datos")
    expect(JSON.stringify(repuesta)).not.toMatch(/casos|prueba\.py|[0-9a-f]{16}/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
