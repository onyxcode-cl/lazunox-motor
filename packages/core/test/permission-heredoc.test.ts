import { expect, test } from "bun:test"
import { ShellAnalysis } from "../src/permission/shell-analysis"

const patch = `apply_patch <<'PATCH'
*** Begin Patch
*** Add File: index.html
+<!DOCTYPE html>
+<html lang="es"><head><title>Librería El Faro de Papel</title></head>
+<body><main>Libros</main></body></html>
*** End Patch
PATCH`
const python = `python3 - <<'PY'
from html.parser import HTMLParser
from pathlib import Path
class Check(HTMLParser):
    def __init__(self):
        super().__init__()
        self.stack = []
    def handle_endtag(self, tag):
        if tag in self.stack:
            i = len(self.stack) - 1 - self.stack[::-1].index(tag)
            del self.stack[i:]
        if tag == '/':
            print('</' + tag + '>')
parser = Check()
parser.feed(Path('index.html').read_text())
PY`

for (const command of [patch, python]) {
  for (const cwd of ["/work/proyecto", "C:/work/proyecto"]) {
    test(`V31: stdin no produce rutas ni reglas persistentes: ${command.split("\n")[0]}, ${cwd}`, async () => {
      const tree = await ShellAnalysis.parse(command, false)
      try {
        const result = ShellAnalysis.analyze(tree.rootNode, "bash", cwd, cwd)
        expect(result.externalDirectories).toEqual([])
        expect(await ShellAnalysis.externalDirectories(result, cwd)).toEqual([])
        expect(result.paths).toEqual([cwd])
        expect(result.always).toEqual([])
        expect(result.subcommands.every((part) => part.rule === null)).toBe(true)
      } finally {
        tree.delete()
      }
    })
  }
}
for (const command of [
  "cat <<'EOF' > /etc/salida\ntexto\nEOF",
  "cat <<EOF\n$(cat /etc/passwd)\nEOF",
  "bash <<'EOF'\nrm -rf /etc/salida\nEOF",
  "sh <<EOF\ncp secreto /etc/salida\nEOF",
  "/bin/zsh -s <<'X'\ncat /etc/passwd\nX",
  python + "\ncat /etc/passwd",
]) {
  test(`V31: redirecciones y sustituciones ejecutables conservan rutas: ${command.split("\n")[0]}`, async () => {
    const tree = await ShellAnalysis.parse(command, false)
    try {
      const result = ShellAnalysis.analyze(tree.rootNode, "bash", "/work/proyecto", "/work/proyecto")
      expect(result.externalDirectories).toContain("/etc")
    } finally {
      tree.delete()
    }
  })
}
