import { expect, test } from "bun:test"
import { createTwoFilesPatch, diffLines } from "diff"
import { editDiff, trimDiff } from "../../src/tool/edit"

test("la vista y los contadores coinciden con la comparación completa, incluidos archivos mixtos", () => {
  const file = "carpeta/ejemplo.md"
  const texts = [
    "",
    "\n",
    "\r",
    "fin",
    "fin\n",
    "fin\r\n",
    "a\r\nb\nc\r",
    "   +++ encabezado\n   --- texto\n",
    "   á\n   😀\n   \n",
    "uno\n" + "contexto\n".repeat(30) + "dos",
    "otro\n" + "contexto\n".repeat(30) + "tres\n",
  ]
  for (const before of texts) {
    for (const after of texts) {
      for (const create of before ? [false] : [false, true]) {
        const view = (s: string) => (create ? s : s.replaceAll("\r\n", "\n"))
        const changes = diffLines(before, after)
        expect(editDiff(file, before, after, create)).toEqual({
          file,
          patch: trimDiff(createTwoFilesPatch(file, file, view(before), view(after))),
          additions: changes.reduce((n, c) => n + (c.added ? c.count : 0), 0),
          deletions: changes.reduce((n, c) => n + (c.removed ? c.count : 0), 0),
        })
      }
    }
  }
})
