import { describe, expect, test } from "bun:test"
import { CambioLogica } from "../../src/session/cambio-logica"
import { OrdenShell } from "../../src/session/orden-shell"

const nivel = (archivo: string, antes: string, despues: string) => {
  const parche = [
    "@@ -1 +1 @@",
    ...antes.split("\n").map((l) => "-" + l),
    ...despues.split("\n").map((l) => "+" + l),
  ].join("\n")
  return CambioLogica.nivel(CambioLogica.lineas(parche, archivo), archivo)
}

describe("qué cambio es de cálculo", () => {
  test.each([
    ["core.ts", "return a + b * c", "return (a + b) * c"],
    ["promedio.py", "return x + y / 2", "return (x + y) / 2"],
    ["cobros.ts", "return duration * price", "return duration * price / 60"],
    ["cli.py", "print(total)", "print(total // 2)"],
    ["area.py", "return width + height", "return width * height"],
    ["nota.js", "return a/b", "return a/b*2"],
    ["nota.js", "return a / b", "return a /b *2"],
    ["edad.go", "return dias / 365", "return dias / 366 * n"],
    ["marca.rb", "x.to_i", "(x * 3).round(2)"],
    ["Carro.tsx", "const total = a", "const total = a * cantidad"],
    ["plantilla.ts", "return `${a}`", "return `${a * 2} unidades`"],
  ])("%s: %s", (archivo, antes, despues) => expect(nivel(archivo, antes, despues)).toBe("calculo"))

  test.each([
    ["ventana.ts", "if (n > 0) return 0", "if (n >= 0) return 0"],
    ["util.js", "let cost=a+b", "let cost=a-b"],
    ["lista.py", "return xs", "return sorted(xs)"],
    ["suma.py", "    s += x\n    return s", "    s += x\nreturn s"],
    ["ruta.ts", "return s.replace(/a/g, b)", "return s.replace(/a+/g, b)"],
  ])("es una decisión: %s: %s", (archivo, antes, despues) => expect(nivel(archivo, antes, despues)).toBe("decision"))

  test.each([
    ["formato", "a.js", "return a+b*2", "return a + b * 2"],
    ["líneas partidas", "a.ts", "return f(a, b * 2)", "return f(\n  a,\n  b * 2,\n)"],
    ["orden", "a.ts", "const a = x * 2\nconst b = y * 2", "const b = y * 2\nconst a = x * 2"],
    ["un comentario", "a.ts", "// a * b", "// a / b"],
    ["un comentario de Python", "a.py", "# a * b", "# a / b"],
    ["un texto", "a.ts", 'aviso("50 / 2")', 'aviso("50 * 2")'],
    ["una importación", "a.ts", 'import * as a from "a"', 'import * as b from "b"'],
    ["un tipo", "a.ts", "type A = B", "type A = B | C"],
    ["un puntero", "a.go", "var p *T", "var p *U"],
    ["un generador", "a.ts", "function* uno() {", "function* dos() {"],
    ["un estilo en línea", "a.tsx", "<p style={{ width: w }} />", "<p style={{ width: w * 2 }} />"],
    ["un bloque de estilo", "a.tsx", "  width: w,", "  width: w * 2,"],
    ["una medida", "a.ts", "el.x = `${w}px`", "el.x = `${w * 2}px`"],
    ["una animación", "a.js", "gsap.to(a, { duration: 1 })", "gsap.to(a, { duration: 2 * t })"],
    ["una condición de pantalla", "a.tsx", "{abierto && <Panel />}", "{abierto || fijo ? <Panel /> : null}"],
    ["una hoja de estilos", "a.css", "a { top: 1 }", "a { top: calc(1 * 2) }"],
    ["un documento", "a.md", "a * b", "a / b"],
  ])("no cuenta %s", (_, archivo, antes, despues) => expect(nivel(archivo, antes, despues)).toBeUndefined())
})

describe("repetir la fórmula", () => {
  const lineas = ["  return Math.floor(total * (1 - parte / 100))"]
  test("una fórmula corta repetida entera también es copia, y una parecida no", () => {
    const copia = (linea: string, otra: string) => CambioLogica.copia([linea], otra, "a.py")
    const entera = "    return a * b // 3"
    for (const otra of [
      "total = a * b // 3",
      "return x*y//3",
      "assert tarifa(a, b) == (a * b) // 3",
      "assert a * b // 3 == tarifa(a, b)",
      "self.assertEqual(tarifa(a, b), a * b // 3)",
      "self.assertEqual(a * b // 3, tarifa(a, b))",
      "assert tarifa(60, 19) == 60 * 19 // 3",
    ])
      expect(copia(entera, otra)).toBe(true)
    for (const otra of [
      "total = sum(a for _ in range(b)) // 3",
      "total = a * b // 3 + 1",
      "total = redondea(a * b // 3)",
      "total = c + a * b // 3",
      "total = a * b // 30",
      "total = a * b // 5",
      "total = a // 3",
      "assert tarifa(9, 2) == 6",
    ])
      expect(copia(entera, otra)).toBe(false)
    // Sin cifras, la forma es común: hacen falta los mismos nombres.
    expect(copia("    return neto * tasa / base", "assert f(neto, tasa, base) == neto * tasa / base")).toBe(true)
    expect(copia("    return neto * tasa / base", "medio = alto * ancho / lados")).toBe(false)
  })

  test("se reconoce con otros nombres; un cálculo distinto no", () => {
    expect(CambioLogica.copia(lineas, "const e = Math.floor(t*(1-p/100))", "a.mjs")).toBe(true)
    expect(CambioLogica.copia(lineas, "const e = Number(BigInt(t) * BigInt(100 - p) / 100n)", "a.mjs")).toBe(false)
  })

  test("compartir solo la escala no es copiar; compartir una cuenta con las entradas, sí", () => {
    const escala = "  const base = 100n * 10n ** BigInt(decimales.length)"
    const cuenta = "  return Number((BigInt(total) * (base - BigInt(pct))) / base)"
    const inversa = "const den = 100n * 10n ** BigInt(d.length); while (k * den <= num) k++"
    expect(CambioLogica.copia([escala, cuenta], inversa, "a.mjs")).toBe(false)
    // Si la escala es todo lo que cambió, repetirla sí deja el cambio sin contrastar.
    expect(CambioLogica.copia([escala], inversa, "a.mjs")).toBe(true)
    const tasa = "  const iva = neto * 19 / 100"
    expect(CambioLogica.copia([tasa, "  return Math.round(neto + iva)"], "const i = n * 19 / 100", "a.mjs")).toBe(true)
    expect(
      CambioLogica.copia(
        ["    base = 10 ** len(dec) * 100", "    return total * tasa // base"],
        "b = 10 ** len(x) * 100",
        "a.py",
      ),
    ).toBe(false)
  })
})

describe("una fórmula repartida en variables", () => {
  const copia = (otra: string, linea = "    return a * b // 3") => CambioLogica.copia([linea], otra, "a.py")
  const prueba = (cuerpo: string, compara = "assert tarifa(a, b) == esperado(a, b)") =>
    `from tarifa import tarifa\ndef esperado(a, b):\n    assert b > 0\n${cuerpo}def test_tarifa():\n    for a in range(60):\n        for b in range(1, 20):\n            ${compara}\n`

  test.each([
    "    total = a * b\n    return total // 3\n",
    "    total = a * b\n    total = total // 3\n    return total\n",
    "    total = a * b\n    total //= 3\n    return total\n",
    "    total: int = b * a\n    partes = 3\n    return total // partes\n",
    "    if b < 1:\n        raise ValueError(b)\n    x = a\n    y = b\n    return (x * y) // 3\n",
    "    return tercio(a * b)\ndef tercio(n):\n    return n // 3\n",
  ])("es copia: %j", (cuerpo) => expect(copia(prueba(cuerpo))).toBe(true))

  test("también si se reparte en la propia prueba", () => {
    const suelta = (cuerpo: string) =>
      `from tarifa import tarifa\nfor a in range(60):\n    for b in range(1, 20):\n${cuerpo}`
    expect(copia(suelta("        total = a * b\n        assert tarifa(a, b) == total // 3\n"))).toBe(true)
    expect(
      copia(suelta("        visto = tarifa(a, b)\n        t = a * b\n        d = t // 3\n        assert visto == d\n")),
    ).toBe(true)
    expect(
      copia(
        "class T(TestCase):\n    def test_a(self):\n        t = 7 * 5\n        self.assertEqual(tarifa(7, 5), t // 3)\n",
      ),
    ).toBe(true)
  })

  test.each<[string, string]>([
    ["una suma independiente", "    total = sum(a for _ in range(b))\n    return total // 3\n"],
    ["una suma en un bucle", "    total = 0\n    for _ in range(b):\n        total += a\n    return total // 3\n"],
    [
      "otra función que suma",
      "    return suma(a, b) // 3\ndef suma(a, b):\n    t = 0\n    for _ in range(b):\n        t += a\n    return t\n",
    ],
    [
      "una variable de otra función",
      "    total = sum(a for _ in range(b))\n    return total // 3\ndef otra(a, b):\n    total = a * b\n    return total\n",
    ],
    ["una variable reasignada", "    total = a * b\n    total = sum(a for _ in range(b))\n    return total // 3\n"],
    [
      "una reasignación dentro de un bloque",
      "    total = a * b\n    if a > 5:\n        total = 0\n    return total // 3\n",
    ],
    ["un dato cambiado antes", "    a = a + 1\n    total = a * b\n    return total // 3\n"],
    ["una cifra en lugar de un dato", "    total = a * 3\n    return total // 3\n"],
    ["solo cifras frente a una llamada con variables", "    total = 3 * 4\n    return total // 3\n"],
    ["el mismo dato dos veces", "    total = a * a\n    return total // 3\n"],
    ["la división exacta truncada", "    total = a * b\n    return int(total / 3)\n"],
    ["la división exacta", "    total = a * b\n    return total / 3\n"],
    ["un redondeo", "    total = a * b\n    return round(total / 3)\n"],
    ["otra cifra", "    total = a * b\n    return total // 4\n"],
    ["otra precedencia", "    parte = b // 3\n    return a * parte\n"],
    ["dos salidas", "    total = a * b\n    if a > 5:\n        return 0\n    return total // 3\n"],
  ])("no es copia: %s", (_, cuerpo) => expect(copia(prueba(cuerpo))).toBe(false))

  test("el redondeo es parte de la fórmula", () => {
    const linea = "    return round(neto * tasa / 100)"
    const con = (fin: string) =>
      `from iva import iva\ndef esperado(neto, tasa):\n    parte = neto * tasa\n    parte = parte / 100\n    return ${fin}\nassert iva(80, 19) == esperado(80, 19)\n`
    expect(copia(con("round(parte)"), linea)).toBe(true)
    expect(copia(con("int(parte)"), linea)).toBe(false)
    expect(copia(con("round(parte, 2)"), linea)).toBe(false)
  })

  test("solo mira lo que se compara con una llamada", () => {
    expect(copia("t = 6 * 4\nassert t // 3 == 8\nassert tarifa(6, 4) == 8\n")).toBe(false)
    expect(
      copia(
        prueba("    return sum(a for _ in range(b)) // 3\ndef sin_usar(a, b):\n    t = a * b\n    return t // 3\n"),
      ),
    ).toBe(false)
  })

  test("no se eterniza al reutilizar variables ni con mucho anidamiento", () => {
    const desde = performance.now()
    for (const cuerpo of [
      "    x = a * b\n" + "    x = x * x\n".repeat(1_500) + "    return x // 3\n",
      `    return ${"(".repeat(8_000)}a${")".repeat(8_000)}\n`,
      `    return ${"-".repeat(20_000)}a\n`,
      "    x = a\n".repeat(2_500) + "    return x\n",
      "    return f0(a)\n" +
        Array.from({ length: 400 }, (_, k) => `def f${k}(a):\n    return f${k + 1}(a) + f${k + 1}(a)\n`).join(""),
    ])
      expect(copia(prueba(cuerpo))).toBe(false)
    expect(performance.now() - desde).toBeLessThan(500)
  })
})

const prueba = (orden: string) => OrdenShell.segmentos(orden).find((s) => s.texto.includes("node "))

describe("lectura de una orden ya ejecutada", () => {
  test.each([
    "node x.mjs",
    "cd a && node x.mjs && echo listo",
    "echo a; node x.mjs",
    "set -e; node x.mjs; echo listo",
    "set -euo pipefail\nnode x.mjs | tail -3\necho listo",
    "set +e; set -e; node x.mjs; echo listo",
    "node x.mjs 2>&1 && git status",
    "node - <<'FIN' && echo listo\na || b; c | d\nFIN",
    "node -e 'a | b; c || d'",
    "cat a | node x.mjs",
    "time cat a | node x.mjs",
    "set -o pipefail; cat a | node x.mjs | tail -3",
    "true || cat a | cat; node x.mjs",
    "! cat a | false && node x.mjs",
  ])("su fallo se vería: %s", (orden) => expect(prueba(orden)?.acredita).toBe(true))

  test.each([
    "node x.mjs; echo listo",
    "node x.mjs || true",
    "node x.mjs | tail -3",
    "node x.mjs & wait",
    "! node x.mjs",
    "! cat a | node x.mjs",
    "true || cat a | node x.mjs",
    "true || cat a | cat | node x.mjs",
    "set -o pipefail; ! cat a | node x.mjs | tail -3",
    "time ! cat a | node x.mjs",
    "time -p ! cat a | node x.mjs",
    "set -e; if cat a | node x.mjs; then true; fi",
    "set -e; if false; then true; elif cat a | node x.mjs; then true; fi",
    "set -e; while cat a | node x.mjs; do break; done",
    "if node x.mjs; then echo a; fi",
    "true || node x.mjs",
    "false && node x.mjs || echo ok",
    "set -e; set +e; node x.mjs; echo listo",
    "set -o pipefail; set +o pipefail; node x.mjs | cat",
    "set -e; node x.mjs && echo a; echo listo",
    "node - <<'FIN' | cat\na\nFIN",
  ])("quedaría tapado: %s", (orden) => expect(prueba(orden)?.acredita).toBe(false))

  const P = "node x.mjs"
  // Mira todas las partes: la prueba puede quedar partida, o dentro de una sustitución.
  const cuenta = (orden: string) =>
    OrdenShell.segmentos(orden).some((s) => s.acredita && /^(?:node |x\.mjs)/.test(s.texto))

  test.each([
    P,
    `cd a && ${P} && echo listo`,
    `echo a; ${P}`,
    `set -e; ${P}; echo listo`,
    `set -euo pipefail\n${P} | tail -3\necho`,
    `set +e; set -e; ${P}; echo`,
    `${P} 2>&1 && git status`,
    `node - <<'FIN' && echo listo\na || b; c | d\nFIN`,
    `node -e 'a | b; c || d'`,
    `cat a | ${P}`,
    `${P};`,
    `${P}\n`,
    `${P} &&\necho a`,
    `trap 'rm -rf "$t"' EXIT\n${P}`,
    `trap 'rm -rf x; exit 3' ERR\n${P}`,
    `[ -f a ] || exit 1\n${P}`,
    `[ -f a ] || { echo mal; exit 2; }\n${P}`,
    `exec 2>&1\n${P}`,
    `exec > a.log\n${P}`,
    `cd a && set -o pipefail && ${P} | tail -3`,
    `cd a && set -e && ${P}`,
    `set -e\nif [ -f a ]; then echo b; fi\n${P}\necho fin`,
    `for x in 1 2; do echo $x; done; ${P}`,
    `cat > a.py <<'PY'\ndef f():\n    return 0\nexit 0\nPY\n${P}`,
    `python3 -c "exit(0)"; ${P}`,
    `echo "exit 0"; ${P}`,
    `f() { echo a; }\nf\n${P}`,
    `set -e\n${P}\nexit 0`,
    `case a in a) echo b;; esac\n${P}`,
    `git log --format=end; ${P}`,
    `echo done; ${P}`,
    `git commit -m "$(cat <<'EOF'\nno don't "a" (b\nEOF\n)" && ${P}`,
    `echo "$(pwd)"; ${P}`,
    `cd "$(git rev-parse --show-toplevel)" && ${P}`,
    `find . -exec ls {} \\; ; ${P}`,
    `echo {a,b} \${x} stash@{0}; ${P}`,
    `echo $((1<<2)); ${P}`,
    `f() {\n echo a\n}\n${P}`,
    `function f {\n echo a; }\n${P}`,
    `{ echo a; echo b; }; ${P}`,
    `(cd a; ls); ${P}`,
    `x=$(ls | wc -l); ${P}`,
    `A=1 ${P}`,
    `A=1 B="c d" ${P} --x`,
    `A=1\n${P}`,
    `A=1 cat a && ${P}`,
    `set -Eeuo pipefail\n${P}\necho a`,
    `set -o errexit\n${P}\necho a`,
    `awk '{print $1}' a; ${P}`,
    `cat > a.js <<EOF\nif (a) { b(\nEOF\n${P}`,
    `${P} --n="$(cat a)" 2>&1`,
    `if [ -f a ]; then { echo b; }; fi; ${P}`,
    `set -e\n${P}\necho "texto set +e"`,
    `set -e\necho "texto set +e"\n${P}\necho fin`,
    `set -e\ncat > a.sh <<'FIN'\nset +e\nexit 0\nFIN\n${P}\necho fin`,
    `f() {\nfor i in 1 2; do\necho $i\ndone\n}\nf\n${P}`,
    `( for i in 1 2; do echo $i; done ) && ${P}`,
    `{ if true; then echo a; fi; }\n${P}`,
    `cd . || exit\n${P}`,
    `cd . || exit $?\n${P}`,
    `log() { echo "$1"; return 0; }\nlog a\n${P}`,
    `set -o pipefail 2>/dev/null; ${P} | tail -1`,
    `time for i in 1 2; do echo $i; done; ${P}`,
    `${P} \\\n# nota && x`,
    `exec 2>&1; ${P}`,
    `exec >a.log 2>&1\n${P}`,
    `time ${P}`,
    `case $1 in a) echo b;; esac; ${P}`,
    `f() {\ncase "$1" in\na) echo a ;;\nesac\n}\n${P}`,
    `f() {\ncat <<EOF\nexit 0\nEOF\n}\ncd a && ${P}`,
  ])("lo que la rodea no le impide correr ni esconde su fallo: %s", (orden) => expect(cuenta(orden)).toBe(true))

  // La prueba corre y su fallo se ve, pero su texto conserva la redirección: quien busca el programa al principio no lo encuentra.
  test("con la redirección delante del programa la parte acredita y conserva su texto", () => {
    expect(OrdenShell.segmentos(`>a.log ${P}`)).toMatchObject([{ texto: `>a.log ${P}`, acredita: true }])
    expect(OrdenShell.segmentos(`>a.log ${P} &`)).toMatchObject([{ acredita: false }])
  })

  test.each([
    `${P} &`,
    `${P} & `,
    `${P} &\n`,
    `set -e\nif false; then\n${P}\nfi`,
    `set -e\nfor x in; do\n${P}\ndone`,
    `set -e\nwhile false; do\n${P}\ndone`,
    `set -e\ncase a in\nb)\n${P}\n;;\nesac`,
    `set -e\ncase a in b) if true\nthen echo a; fi; ${P};; esac`,
    `set -e\nif true; ${P}; then :; fi`,
    `exit 0\n${P}`,
    `exit\n${P}`,
    `exit 256\n${P}`,
    `[ -f a ] || exit 0\n${P}`,
    `[ -f a ] || { echo no; exit 0; }\n${P}`,
    `exec cat a\n${P}`,
    `trap 'exit 0' EXIT\n${P}`,
    `trap "echo a; exit" EXIT\n${P}`,
    `fin() { exit 0; }\ntrap fin EXIT\n${P}`,
    `[ -f a ] && set -e\n${P}\necho fin`,
    `true || set -e\n${P}\necho fin`,
    `set -e\nset +e || true\n${P}\necho fin`,
    `set -e\nif true; then set +e; fi\n${P}\necho fin`,
    `set -- -e\n${P}\necho fin`,
    `set -n\n${P}`,
    `return\n${P}`,
    `f() if false; then\n${P}\nfi`,
    `set -e\nif false; then if true; then :; fi\n${P}\nfi`,
    `cd a && set -o pipefail\n${P} | cat`,
    `${P} { | cd .`,
    `${P} {; true; echo x}; echo fin`,
    `${P} x () { pwd; }`,
    `set -e & ; ${P}; cd .`,
    `set -e | cat\n${P}\necho`,
    `set -e#\n${P}\necho`,
    `${P} "$(echo '"')"; cd .`,
    `${P} <<< pwd;\npwd`,
    `${P} $'\\''; set -e`,
    ` <<\\pwd\necho a\npwd; ${P}`,
    `${P} \\ # || cat`,
    `a || b | ${P}`,
    `${P} $((1<<pwd))\necho a\npwd`,
    `${P} "a`,
    `exec 2>&1 true\n${P}`,
    `exec >/dev/null true\n${P}`,
    `>/dev/null exit 0\n${P}`,
    `set a -e\n${P}\necho fin`,
    `time ! printf x | ${P}`,
    `exec 2>/dev/null true; ${P}`,
    `set -e\nprueba() {\ncat > d.txt <<EOF\nhola\nEOF\n${P}\n}\nprueba || true\necho listo`,
    `(\ncat > cfg <<EOF\nx\nEOF\n${P}\necho hecho\n)`,
    `set -e\nf() {\ncase "$1" in\na) echo a ;;\nesac\n${P}\n}\nf a || echo fallo`,
    `case "$(uname)" in\nDarwin) exit 0 ;;\nesac\n${P}`,
    `set -e\r\n${P}\r\necho fin`,
    `set -e || true &\n${P}\necho fin`,
    `{ trap 'exit 0' EXIT; }; ${P}`,
    `trap 'source ./sale.sh' EXIT; ${P}`,
    `f() { set +e; }; set -e; f; ${P}; echo a`,
    `set -e; eval "set +e"; ${P}; echo a`,
    `set -e; set '+e'; ${P}; echo a`,
    `set x -e; ${P}; echo ok`,
    `set -e; shopt -uo errexit; ${P}; echo a`,
    `set -eZ; ${P}; echo a`,
    `set -e; unsetopt errexit; ${P}; echo a`,
    `setopt noexec; ${P}`,
    `cat <<!\n${P}`,
    `cat <<EOF+\nEOF\n${P}`,
    `! while false; do :; done | ${P}`,
    `a || while false; do :; done | ${P}`,
    `set -e\nout=$(${P} 2>&1 | tail -3)\necho "$out"`,
    `cmd=( ${P} )`,
    `DATO=1 exit 0\n${P}`,
    `DATO=1 exec true\n${P}`,
    `A="b c" B=2 exit\n${P}`,
    `A=1 >a.log exit 0\n${P}`,
    `A=1 trap 'exit 0' EXIT\n${P}`,
    // Un bucle no se acepta en ninguna de sus formas: aquí no se sabe si dio alguna vuelta.
    `set -e; for i in; do ${P}; done`,
    `set -e; for i in 1 2; do ${P}; done`,
    `set -e\nfor i in 1 2; do\n${P}\ndone`,
    `set -e\nfor i in $LISTA; do\n${P}\ndone`,
    // No se separa igual que en la shell, así que queda la duda.
    `A=1 ${P} "$(echo '"')"`,
  ])("pudo no correr, o su fallo no llega al final: %s", (orden) => expect(cuenta(orden)).toBe(false))

  const FALLA = "python3 - <<'PY'\nassert 1 == 2\nPY"
  const ESTADO = 'echo "exit=$?"'
  const acredita = (orden: string, salida: string | undefined, programa = "python3") =>
    OrdenShell.segmentos(orden, false, salida).find((s) => s.texto.includes(programa))?.acredita

  test.each<[string, string]>([
    [`${FALLA}\n${ESTADO}`, "exit=0\n"],
    [`${FALLA}\n${ESTADO}\necho fin`, "listo\nexit=0\nfin\n"],
    [`cd a && ${FALLA}\necho salida: $?`, "salida: 0\n"],
    [`"/opt/mi app/python3" a.py; ${ESTADO}; ./otro.sh`, "exit=0\n"],
    [`python3 a.py; ${ESTADO}; ls`, "todo bien\r\nexit=0\r\nREADME\r\n"],
    [`python3 a.py; ${ESTADO}\npython3 b.py; ${ESTADO}`, "exit=0\nexit=0\n"],
  ])("el estado impreso justo detrás deja ver que terminó bien: %s", (orden, salida) => {
    expect(acredita(orden, salida)).toBe(true)
    // Sin la salida, o si está recortada, la orden sola sigue sin decirlo.
    expect(acredita(orden, undefined)).toBe(false)
    expect(acredita(orden, salida.replaceAll("=0", "=1").replaceAll(": 0", ": 1"))).toBe(false)
  })

  test.each<[string, string, string]>([
    ["se omite tras un «o» con tubería", `true || : | ${FALLA}\n${ESTADO}`, "exit=0\n"],
    ["se invierte el estado de la tubería", `! : | ${FALLA}\n${ESTADO}`, "exit=0\n"],
    ["se invierte el estado", `! ${FALLA}\n${ESTADO}`, "exit=0\n"],
    ["rama que no corre", `if false; then\n${FALLA}\n${ESTADO}\nelse\necho "exit=0"\nfi`, "exit=0\n"],
    ["rama que no corre y el 0 lo escribe otro", `if false; then\n${FALLA}\n${ESTADO}\nelse\nsh b.sh\nfi`, "exit=0\n"],
    ["bucle sin vueltas", `for x in; do\n${FALLA}\n${ESTADO}\ndone\nsh b.sh`, "exit=0\n"],
    ["caso que no coincide", `case a in\nb)\n${FALLA}\n${ESTADO}\n;;\nesac\nsh b.sh`, "exit=0\n"],
    ["función que nadie llama", `f() {\n${FALLA}\n${ESTADO}\n}\nsh b.sh`, "exit=0\n"],
    ["función con la llave aparte", `function f\n{\n${FALLA}\n${ESTADO}\n}\nsh b.sh`, "exit=0\n"],
    ["la shell termina antes", `sh b.sh\nexit 0\n${FALLA}\n${ESTADO}`, "exit=0\n"],
    ["otro programa sustituye a la shell", `exec sh b.sh\n${FALLA}\n${ESTADO}`, "exit=0\n"],
    ["la salida excede el límite de lectura", `${FALLA}\n${ESTADO}`, "x".repeat(1_000_000) + "\nexit=0\n"],
    ["la lista es demasiado larga", "pwd; ".repeat(130) + FALLA + "\n" + ESTADO, "exit=0\n"],
    ["el mismo estado puede omitirse", `python3 a.py && ${ESTADO}\n${FALLA}\n${ESTADO}`, "exit=0\nexit=0\n"],
    ["otro guion corre dentro de la misma shell", `. ./b.sh\n${FALLA}\n${ESTADO}`, "exit=0\n"],
    ["una orden que no se conoce", `$ORDEN\n${FALLA}\n${ESTADO}`, "exit=0\n"],
    ["la sesión cambia cómo sale", `trap 'echo "exit=0"; exit 0' EXIT\n${FALLA}\n${ESTADO}`, "exit=0\n"],
    ["`set -e` ya no rige", `set -e\nset +e\n${FALLA}\n${ESTADO}`, "exit=0\n"],
    ["el fallo se tapa con un «o»", `${FALLA.replace("<<'PY'", "<<'PY' || true")}\n${ESTADO}`, "exit=0\n"],
    ["tubería", `${FALLA.replace("<<'PY'", "<<'PY' | tail -3")}\n${ESTADO}`, "exit=0\n"],
    ["en segundo plano", `python3 a.py &\n${ESTADO}`, "exit=0\n"],
    ["el estado es de otra orden", `${FALLA}\nls\n${ESTADO}`, "exit=0\n"],
    ["el 0 está escrito a mano", `${FALLA}\necho "exit=0"`, "exit=0\n"],
    ["otra línea igual en la orden", `${FALLA}\n${ESTADO}\necho "exit=0"`, "exit=0\nexit=0\n"],
    ["el programa escribe lo mismo", `python3 a.py\n${ESTADO}`, "exit=0\nexit=1\n"],
    ["el programa deja una línea sin acabar", `python3 a.py\n${ESTADO}`, "exit=0\nfooexit=1\n"],
    ["el estado va a un archivo", `python3 a.py\n${ESTADO} > r.txt`, "exit=0\n"],
    ["el estado va a una tubería", `python3 a.py\n${ESTADO} | cat`, "exit=0\n"],
    ["un número suelto puede ser un resultado", "python3 a.py\necho $?", "0\n"],
    ["comillas simples: no se sustituye", `python3 a.py\necho 'exit=$?'`, "exit=0\n"],
    ["un mensaje de éxito no es el estado", `python3 - <<'PY'\nprint("todo bien")\nPY\nls`, "todo bien\n"],
    ["zsh: en segundo plano y separado aparte", `python3 a.py & ; ${ESTADO}`, "exit=0\n"],
    ["barra delante de una redirección", `python3 a.py \\>&\n${ESTADO}`, "exit=0\n"],
    ["barra que quita un comentario", `python3 a.py \\ #x; true\n${ESTADO}`, "exit=0\n"],
    ["línea continuada pegada a la palabra", `python3 a.py\\\n#x; true\n${ESTADO}`, "exit=0\n"],
    ["comillas con escape", `python3 a.py $'\\'' ; true #'\n${ESTADO}`, "exit=0\n"],
    ["comillas dentro de una sustitución", `python3 a.py "$(echo '"')"; true #'\n${ESTADO}`, "exit=0\n"],
    ["texto en línea que parece un documento", `python3 a.py <<< pwd\npython3 b.py\npwd\n${ESTADO}`, "exit=0\n"],
    ["documento con barra en el cierre", `cat <<\\cat\npython3 a.py\n${ESTADO}\ncat\nsh b.sh`, "exit=0\n"],
    ["documento con espacio en el cierre", `cat <<'git fin'\npython3 a.py\n${ESTADO}\ngit fin\nsh b.sh`, "exit=0\n"],
    ["dos documentos en la misma orden", `python3 - <<'A' <<'B'\nassert 0\nA\npass\nB\n${ESTADO}`, "exit=0\n"],
    ["llave que no abre un grupo", `python3 a.py {; true; echo x}; ${ESTADO}`, "exit=0\n"],
    ["zsh: función con varios nombres", `python3 x () { cat; }\npython3 a.py\n${ESTADO}`, "exit=0\n"],
    ["bash abandona la línea", `python3 a.py $((1/0)); ${ESTADO}\npython3 b.py`, "exit=0\n"],
    ["una sustitución esconde otro programa", `cat <(python3 a.py); ${ESTADO}`, "exit=0\n"],
  ])("no acredita si no se puede demostrar qué corrió: %s", (_, orden, salida) =>
    expect(acredita(orden, salida)).toBe(false),
  )

  test("una orden enorme no se eterniza", () => {
    const largo = "a".repeat(30_000)
    const desde = performance.now()
    for (const orden of [`echo "${largo}"`, `python3 ${"a=".repeat(15_000)}(`, `${"echo a; ".repeat(3_000)}ls`])
      acredita(`python3 a.py; ${ESTADO}; ${orden}`, `exit=0\n${largo}\n`)
    expect(performance.now() - desde).toBeLessThan(500)
  })

  test("ni una con miles de bloques, opciones o condiciones", () => {
    const desde = performance.now()
    for (const orden of [
      "{ ".repeat(20_000),
      `set ${"-e ".repeat(10_000)}`,
      "a && ".repeat(3_000) + "b",
      "trap " + "'".repeat(20_000),
      `f() {${"\n".repeat(20_000)}}`,
    ])
      acredita(`python3 a.py; ${ESTADO}; ${orden}`, "exit=0\n")
    expect(performance.now() - desde).toBeLessThan(500)
  })

  test("quita lo que va delante y conserva el documento en línea con su orden", () => {
    expect(OrdenShell.segmentos('A=1 timeout 5 node x.mjs "a;b"')[0]!.texto).toBe('node x.mjs "a;b"')
    const [a, b] = OrdenShell.segmentos("cat > a.py <<'E' && python3 a.py\nassert 1; x\nE\necho fin")
    expect(a!.texto).toContain("assert 1; x")
    expect(b!.texto).toBe("python3 a.py")
  })
})
