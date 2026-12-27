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

  test("quita lo que va delante y conserva el documento en línea con su orden", () => {
    expect(OrdenShell.segmentos('A=1 timeout 5 node x.mjs "a;b"')[0]!.texto).toBe('node x.mjs "a;b"')
    const [a, b] = OrdenShell.segmentos("cat > a.py <<'E' && python3 a.py\nassert 1; x\nE\necho fin")
    expect(a!.texto).toContain("assert 1; x")
    expect(b!.texto).toBe("python3 a.py")
  })
})
