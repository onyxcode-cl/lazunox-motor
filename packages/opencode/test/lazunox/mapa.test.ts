import { expect, test } from "bun:test"
import path from "node:path"
import { expandir } from "@/session/imports"
import { aplicar } from "@/session/tope-instrucciones"

const root = path.resolve(import.meta.dir, "../../../..")

test("las guías del motor llegan completas tras expandir inclusiones", async () => {
  for (const file of ["AGENTS.md", "packages/opencode/AGENTS.md"]) {
    const full = path.join(root, file)
    const expanded = await expandir(await Bun.file(full).text(), full, root)
    expect(aplicar(expanded.texto, {}) === expanded.texto).toBe(true)
  }
})

test("cada entrada del mapa conserva su archivo, texto de búsqueda y prueba", async () => {
  const map = await Bun.file(path.join(root, "MAPA-DE-CAMBIOS.md")).text()
  const rows = map.split(/\r?\n/).filter((line) => line.startsWith("| ") && !/^\| (Cambio \||---)/.test(line))
  expect(rows.length).toBeGreaterThan(0)
  for (const row of rows) {
    const cells = row.split("|")
    const entry = Array.from(cells[2]!.matchAll(/`([^`]+)`/g), (match) => match[1]!)
    const source = await Bun.file(path.join(root, entry[0]!)).text()
    if (entry[1]) expect(source.includes(entry[1]), row).toBe(true)
    for (const cell of cells.slice(3, 5)) {
      const file = path.join(root, cell.trim().slice(1, -1))
      expect(await Bun.file(file).exists(), file).toBe(true)
    }
  }
})
