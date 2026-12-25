import { describe, expect, test } from "bun:test"
import { readdirSync } from "fs"
import { spawn } from "../../src/pty/pty.bun"

const ptyTest = process.platform === "win32" ? test.skip : test
const opts = { name: "xterm-256color", cwd: "/tmp", env: { PATH: process.env.PATH ?? "" } }

// Un proceso corto puede terminar antes de que quien lo lanzó llegue a escuchar (hilo sin CPU, primera carga de
// bun-pty). Las pruebas fuerzan ese orden en lugar de depender de la carga de la máquina.
describe("aviso de salida del PTY", () => {
  ptyTest("espera a quien escucha, con el código y la primera salida", async () => {
    const proc = spawn("/usr/bin/env", ["sh", "-c", "echo hola; exit 4"], opts)
    await Bun.sleep(500)

    const chunks: string[] = []
    const exits: number[] = []
    proc.onData((chunk) => chunks.push(chunk))
    proc.onExit((event) => exits.push(event.exitCode))
    await Bun.sleep(200)

    expect(exits).toEqual([4])
    expect(chunks.join("")).toContain("hola")
  })

  ptyTest("llega una sola vez al oyente registrado después de haberse leído la salida", async () => {
    const proc = spawn("/usr/bin/env", ["sh", "-c", "exit 4"], opts)
    const first: number[] = []
    proc.onData(() => {})
    await new Promise<void>((resolve) =>
      proc.onExit((event) => {
        first.push(event.exitCode)
        resolve()
      }),
    )

    const late: number[] = []
    const disposed: number[] = []
    proc.onExit((event) => late.push(event.exitCode))
    proc.onExit((event) => disposed.push(event.exitCode)).dispose()
    await Bun.sleep(100)

    expect(first).toEqual([4])
    expect(late).toEqual([4])
    expect(disposed).toEqual([])
  })

  ptyTest("cerrar un proceso vivo avisa una sola vez", async () => {
    const proc = spawn("/usr/bin/env", ["sh", "-c", "sleep 30"], opts)
    const exits: number[] = []
    proc.onExit((event) => exits.push(event.exitCode))
    proc.kill()
    await Bun.sleep(100)

    expect(exits).toEqual([0])
  })

  ptyTest("los procesos que terminan solos avisan siempre y no dejan descriptores abiertos", async () => {
    const descriptors = () => readdirSync("/dev/fd").length
    const run = (code: number) =>
      new Promise<number>((resolve) => {
        const proc = spawn("/bin/sh", ["-c", `exit ${code}`], opts)
        proc.onData(() => {})
        proc.onExit((event) => resolve(event.exitCode))
      })
    await run(0)
    const before = descriptors()
    const codes = Array.from({ length: 30 }, (_, index) => (index % 2 ? 4 : 0))
    const exits: number[] = []
    for (const code of codes) exits.push(await run(code))

    expect(exits).toEqual(codes)
    // Sin cerrar el PTY nativo quedan tres por proceso (90). El margen cubre descriptores ajenos a esta prueba.
    expect(descriptors() - before).toBeLessThan(15)
  })

  ptyTest("una orden inexistente falla al lanzarla y no deja descriptores abiertos", () => {
    const attempt = () => expect(() => spawn("/no/existe/orden", [], opts)).toThrow("PTY spawn failed")
    attempt()
    const before = readdirSync("/dev/fd").length
    for (let index = 0; index < 30; index++) attempt()
    expect(readdirSync("/dev/fd").length - before).toBeLessThan(15)
  })
})
