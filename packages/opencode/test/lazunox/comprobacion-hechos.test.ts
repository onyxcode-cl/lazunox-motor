import { describe, expect, test } from "bun:test"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { ComprobacionCambio } from "@/session/comprobacion-cambio"
import { MessageID, PartID, SessionID } from "@/session/schema"

const sessionID = SessionID.make("ses_hechos")
const model = { providerID: ProviderV2.ID.make("local"), modelID: ModelV2.ID.make("prueba") }

/** Hechos ya guardados. Cada elemento es una respuesta; el reloj avanza con cada herramienta. */
type Hecho = { tool: string; input: Record<string, unknown>; metadata?: Record<string, unknown>; output?: string }
function historia(...respuestas: Hecho[][]) {
  let reloj = 10
  const id = MessageID.ascending()
  const mensajes: SessionV1.WithParts[] = [
    {
      info: { role: "user", sessionID, id, model, agent: "build", time: { created: 1 } },
      parts: [{ type: "text", id: PartID.ascending(), sessionID, messageID: id, text: "Corrige el cálculo" }],
    },
  ]
  for (const hechos of respuestas) {
    const messageID = MessageID.ascending()
    mensajes.push({
      info: {
        role: "assistant",
        sessionID,
        id: messageID,
        parentID: id,
        ...model,
        mode: "build",
        agent: "build",
        path: { cwd: "/p", root: "/p" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: reloj },
      },
      parts: hechos.map((h) => ({
        id: PartID.ascending(),
        sessionID,
        messageID,
        type: "tool" as const,
        tool: h.tool,
        callID: "c" + reloj,
        state: {
          status: "completed" as const,
          input: h.input,
          metadata: h.metadata ?? {},
          title: "",
          output: h.output ?? "",
          time: { start: (reloj += 10), end: (reloj += 5) },
        },
      })),
    })
  }
  return mensajes
}
const estado = (...respuestas: Hecho[][]) => ComprobacionCambio.resumir(historia(...respuestas))

const editar = (archivo = "tarifa.mjs", nombre = "tarifa", cuenta = "a * b / 3"): Hecho => ({
  tool: "edit",
  input: { filePath: `/p/${archivo}` },
  metadata: { diff: `@@ -1,3 +1,3 @@\n export function ${nombre}(a, b) {\n-  return a\n+  return ${cuenta}\n }\n` },
})
const escribir = (archivo: string, content: string): Hecho => ({
  tool: "write",
  input: { filePath: `/p/${archivo}`, content },
})
const orden = (command: string, metadata: Record<string, unknown> = {}, output = ""): Hecho => ({
  tool: "bash",
  input: { command },
  metadata: { exit: 0, ...metadata },
  output,
})
const contraste = (modulo = "tarifa") =>
  `node -e "import('./${modulo}.mjs').then(m => { for (let i = 0; i < 99; i++) assert.equal(m.${modulo}(i, 3), i) })"`
const RANGO = "import { tarifa } from './tarifa.mjs'\nfor (let i = 0; i < 99; i++) assert.equal(tarifa(i, 3), i)\n"

describe("vigencia de las versiones comprobadas", () => {
  const marca = (estado: string, hora?: number, id = "c10", indice = 0) => ({
    lazunox_vigencia_edicion: [{ id, indice, estado, hora }],
  })
  const cambio = editar()
  const prueba = orden(contraste())

  test("una sustitución opaca del guion invalida sus casos hasta otra escritura completa", () => {
    const guion = escribir("test.mjs", RANGO)
    const corre = orden("node test.mjs")
    const genera = (tipo: string) => orden("node gen.mjs", marca(tipo, undefined, "c25"))
    expect(estado([cambio, guion, genera("igual"), corre]).estado).toBe("suficiente")
    for (const tipo of ["antes", "despues", "perdida"]) {
      const inicio = [cambio, guion, genera(tipo)]
      expect(estado([...inicio, corre]).estado).not.toBe("suficiente")
      const retoque = { ...editar("test.mjs"), metadata: { diff: "+// otra versión" } }
      expect(estado([...inicio, retoque, corre]).estado).not.toBe("suficiente")
      expect(estado([...inicio, guion, corre]).estado).toBe("suficiente")
    }
  })

  test("un error conserva las observaciones de cambios, sin acreditar las ediciones solicitadas", () => {
    const resultado = (tool: string, tipo: string) => {
      const mensajes = historia([cambio, prueba, { tool, input: {}, metadata: marca(tipo) }])
      const parte = mensajes.at(-1)!.parts.at(-1)!
      if (parte.type !== "tool" || parte.state.status !== "completed") throw new Error("falta el resultado")
      parte.state = {
        status: "error",
        error: "falló el segundo archivo",
        input: parte.state.input,
        metadata: {
          ...parte.state.metadata,
          files: [{ filePath: "/p/otro.mjs", type: "update", patch: "+export const otro = x => x * 2" }],
        },
        time: parte.state.time,
      }
      return ComprobacionCambio.resumir(mensajes)
    }
    for (const tool of ["apply_patch", "mcp_editar"]) {
      expect(resultado(tool, "igual").estado).toBe("suficiente")
      for (const tipo of ["antes", "despues", "perdida"])
        expect(resultado(tool, tipo)).toMatchObject({ estado: "anterior", archivos: ["tarifa.mjs"] })
    }
  })

  test("manda la hora observada aunque la herramienta comunique el inicio o el fin a destiempo", () => {
    const observar = (tipo: string, hora: number) => ({ tool: "execute", input: {}, metadata: marca(tipo, hora) })
    // El primer cambio termina en 25. La prueba arranca en 35 o, si va detrás de execute, en 50.
    expect(estado([cambio, observar("antes", 60), prueba]).estado).toBe("anterior")
    for (const tipo of ["despues", "perdida"]) {
      expect(estado([cambio, prueba, observar(tipo, 30)]).estado).toBe("suficiente")
      expect(estado([cambio, prueba, observar(tipo, 0)]).estado).toBe("anterior")
    }
  })

  test("un destino explícito de shell no retrasa una reescritura cuya hora ya se conoce", () => {
    const reescribe = orden("sed -i 's/3/4/' tarifa.mjs", marca("despues", 40))
    const mensajes = historia([cambio, reescribe, prueba])
    const parte = mensajes.at(-1)!.parts[1]!
    if (parte.type !== "tool" || parte.state.status !== "completed") throw new Error("falta la orden")
    parte.state.time.end = 60
    expect(ComprobacionCambio.resumir(mensajes).estado).toBe("suficiente")
  })

  test("la observación al cerrar el paso remite a la propia edición por identificador e índice", () => {
    for (const origen of [cambio, escribir("tarifa.mjs", "export const tarifa = (a, b) => a * b / 3")]) {
      const alCerrar = (id: string, indice: number) => ({
        ...origen,
        metadata: { ...origen.metadata, ...marca("despues", 60, id, indice) },
      })
      const tarea = { tool: "task", input: {} }
      expect(estado([alCerrar("c10", 0), prueba, tarea]).estado).toBe("anterior")
      expect(estado([alCerrar("c10", 1), prueba, tarea]).estado).toBe("suficiente")
      expect(estado([alCerrar("otro", 0), prueba, tarea]).estado).toBe("suficiente")
      expect(estado([alCerrar("c10", 0), prueba, tarea], [prueba]).estado).toBe("suficiente")
    }
  })

  test("restaurar el producto en otro paso conserva la prueba solo si hay dos instantáneas y no cambió", () => {
    const mutante = orden("cp tarifa.mjs c; sed -i 's/3/4/' tarifa.mjs; node test.mjs; cp c tarifa.mjs")
    const mensajes = historia([cambio], [prueba], [mutante])
    const paso = mensajes.at(-1)!
    const parte = () => ({ id: PartID.ascending(), sessionID, messageID: paso.info.id })
    const resultado = () => ComprobacionCambio.resumir(mensajes).estado
    expect(resultado()).toBe("anterior")
    paso.parts.unshift({ ...parte(), type: "step-start", snapshot: "inicio" })
    expect(resultado()).toBe("anterior")
    paso.parts.push({
      ...parte(),
      type: "step-finish",
      snapshot: "fin",
      reason: "stop",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    // Un archivo ignorado, demasiado grande o externo puede faltar en ambos árboles.
    expect(resultado()).toBe("anterior")
    const inicial = mensajes[1]!
    inicial.parts.push({ ...parte(), messageID: inicial.info.id, type: "patch", hash: "p", files: ["/p/otro.mjs"] })
    expect(resultado()).toBe("anterior")
    inicial.parts.push({ ...parte(), messageID: inicial.info.id, type: "patch", hash: "p", files: ["/p/tarifa.mjs"] })
    expect(resultado()).toBe("suficiente")
    paso.parts.push({ ...parte(), type: "patch", hash: "h", files: ["/p/c"] })
    expect(resultado()).toBe("suficiente")
    const intermedio = mensajes[2]!
    intermedio.parts.push({
      ...parte(),
      messageID: intermedio.info.id,
      type: "patch",
      hash: "ignorar",
      files: ["/p/.gitignore"],
    })
    expect(resultado()).toBe("anterior")
    intermedio.parts.pop()
    expect(resultado()).toBe("suficiente")
    paso.parts.push({ ...parte(), type: "patch", hash: "h", files: ["/p/tarifa.mjs"] })
    expect(resultado()).toBe("anterior")
  })
})

describe("órdenes detrás de la comprobación", () => {
  const cambio: Hecho = {
    ...editar("tarifa.py"),
    metadata: { diff: "@@ -1,2 +1,2 @@\n def tarifa(a, b):\n-    return a\n+    return a * b // 3\n" },
  }
  const recorre = (cuerpo: string) =>
    `python3 - <<'PY'\nfrom tarifa import tarifa\nfor a in range(60):\n    for b in range(1, 20):\n        ${cuerpo}\nprint("todo bien")\nPY\n`
  const BIEN = recorre("assert tarifa(a, b) == sum(a for _ in range(b)) // 3")
  const ESTADO = 'echo "exit=$?"'
  const correr = (orden_: string, salida: string, metadata = {}) => estado([cambio], [orden(orden_, metadata, salida)])

  test("una reescritura en el mismo paso deja anterior el contraste del archivo editado", () => {
    const verifica = orden(BIEN, {}, "todo bien\n")
    const reescribe = orden("sed -i 's/3/4/' tarifa.py")
    expect(estado([cambio, verifica, reescribe]).estado).toBe("anterior")
    const marca = (estado: string) => ({ lazunox_vigencia_edicion: [{ id: "c10", indice: 0, estado }] })
    const observada = orden("sed -i 's/3/4/' tarifa.py", marca("despues"))
    expect(estado([cambio, observada, verifica]).estado).toBe("suficiente")
    expect(estado([cambio, verifica, observada], [verifica]).estado).toBe("suficiente")
    expect(estado([cambio, verifica, orden("sed -i 's/9/4/' tarifa.py", marca("igual"))]).estado).toBe("suficiente")
    expect(estado([cambio, verifica, orden("node generar.mjs", marca("despues"))]).estado).toBe("anterior")
    expect(estado([cambio, verifica, orden("node probar.mjs", marca("igual"))]).estado).toBe("suficiente")
    expect(estado([cambio, verifica, orden("rm tarifa.py", marca("perdida"))]).estado).toBe("anterior")
    expect(estado([cambio, verifica, { tool: "execute", input: {}, metadata: marca("despues") }]).estado).toBe(
      "anterior",
    )
    expect(estado([cambio, verifica, orden("cat tarifa.py")]).estado).toBe("suficiente")
    expect(estado([cambio, verifica, orden("sed -i 's/3/4/' copia/tarifa.py")]).estado).toBe("suficiente")
  })

  test("las rutas de escritura se resuelven con la carpeta y variables del comando", () => {
    const verifica = orden(BIEN, {}, "todo bien\n")
    expect(estado([cambio, verifica, orden("cd otra && cp nueva.py ../tarifa.py")]).estado).toBe("anterior")
    expect(estado([cambio, verifica, orden('F=tarifa.py; echo 0 > "$F"')]).estado).toBe("anterior")
    expect(estado([cambio, verifica, orden("cd otra && echo 0 > tarifa.py")]).estado).toBe("suficiente")
  })

  test("una salida con identificador ambiguo no acredita el comando", () => {
    const ambigua = orden(BIEN, { lazunox_id_repetido: true }, "todo bien\n")
    expect(estado([cambio, ambigua]).estado).not.toBe("suficiente")
    expect(estado([cambio, ambigua], [orden(BIEN, {}, "todo bien\n")]).estado).toBe("suficiente")
  })

  test("el estado impreso justo detrás basta, también con más órdenes", () => {
    expect(correr(BIEN + ESTADO, "todo bien\nexit=0\n").estado).toBe("suficiente")
    expect(correr(`${BIEN + ESTADO}\npython3 tarifa.py 3 4`, "todo bien\nexit=0\n4\n").estado).toBe("suficiente")
  })

  test.each<[string, string, string]>([
    ["el estado impreso no es 0", BIEN + ESTADO, "AssertionError\nexit=1\n"],
    ["un mensaje propio no es el estado", BIEN + "python3 tarifa.py 3 4", "todo bien\n4\n"],
    ["la rama no corrió", `if false; then\n${BIEN}${ESTADO}\nelse\necho "exit=0"\nfi`, "exit=0\n"],
    ["la tubería lo tapa", BIEN.replace("<<'PY'", "<<'PY' | tail -3") + ESTADO, "todo bien\nexit=0\n"],
  ])("sigue sin verse si %s", (_, orden_, salida) =>
    expect(correr(orden_, salida)).toMatchObject({ estado: "insuficiente", motivo: "salida" }),
  )

  // La orden acaba en 0 y la prueba está bien escrita, pero no corrió o su fallo se perdió.
  test.each<[string, string]>([
    ["una rama no tomada", `set -e\nif false; then\n${BIEN}fi`],
    ["un bucle sin vueltas", `set -e\nfor x in; do\n${BIEN}done`],
    ["una salida anterior", `[ -f nada ] || exit 0\n${BIEN}`],
    ["otro programa en su lugar", `exec ls\n${BIEN}`],
    ["una salida que lo cambia", `trap 'exit 0' EXIT\n${BIEN}`],
    ["un set -e que no llegó a activarse", `[ -f nada ] && set -e\n${BIEN}echo fin`],
    ["el segundo plano", BIEN.replace("<<'PY'", "<<'PY' &")],
    ["un ! delante de su tubería", `! : | ${BIEN}`],
  ])("no basta detrás de %s", (_, orden_) =>
    expect(correr(orden_, "")).toMatchObject({ estado: "insuficiente", motivo: "salida" }),
  )

  test("un trap de limpieza o una guarda que sale con error no estorban", () => {
    expect(correr(`trap 'rm -f a.tmp' EXIT\n[ -f tarifa.py ] || exit 1\n${BIEN}`, "").estado).toBe("suficiente")
    expect(correr(`set -e\nif [ -f a ]; then echo a; fi\n${BIEN}echo fin`, "").estado).toBe("suficiente")
  })

  test("la redirección de salida puede ir delante o detrás del programa", () => {
    expect(correr(`>a.log ${BIEN}`, "").estado).toBe("suficiente")
    expect(correr(`1>> ./acumulado.txt ${BIEN}`, "").estado).toBe("suficiente")
    expect(correr(BIEN.replace("<<'PY'", ">a.log <<'PY'"), "").estado).toBe("suficiente")
  })

  test("una redirección inicial no prueba que el programa se ejecutara con aserciones y estado visible", () => {
    const prueba = `>a.log ${BIEN}`
    for (const linea of [
      `DATO=1 exit 0; ${prueba}`,
      `DATO=1 exec true; ${prueba}`,
      `true || ${prueba}`,
      `${prueba}echo fin`,
      prueba.replace("<<'PY'", "<<'PY' &"),
      prueba.replace("python3", "python3 -O"),
      `PYTHONOPTIMIZE=1 ${prueba}`,
      `>$salida ${BIEN}`,
      `>tarifa.py ${BIEN}`,
    ])
      expect(correr(linea, "").estado).not.toBe("suficiente")
    expect(correr(prueba, "", { truncated: true }).estado).not.toBe("suficiente")
    expect(correr(prueba, "AssertionError", { exit: 1 }).fallo).toBe(true)
  })

  test("una invocación cuyo guion ya no corresponde no acredita la escritura anterior aunque devuelva cero", () => {
    for (const guionSinConfirmar of ["vacio", "distinto", "desconocido"]) {
      const inicio = [[editar()], [escribir("revisar.mjs", RANGO)], [orden("sh preparar.sh")]]
      const paso = orden("node revisar.mjs", { guionSinConfirmar })
      expect(estado(...inicio, [orden("node revisar.mjs")]).estado).toBe("suficiente")
      expect(estado(...inicio, [paso]).estado).not.toBe("suficiente")
      expect(estado(...inicio, [paso], [escribir("revisar.mjs", RANGO)], [orden("node revisar.mjs")]).estado).toBe(
        "suficiente",
      )
    }
  })

  test("el destino de la redirección no es el intérprete ni puede vaciar el guion de la prueba", () => {
    const resultado = (linea: string) => estado([editar()], [escribir("revisar.mjs", RANGO)], [orden(linea)]).estado
    expect(resultado(">a.log node revisar.mjs")).toBe("suficiente")
    expect(resultado("node revisar.mjs >a.log")).toBe("suficiente")
    expect(resultado(">a.log node revisar.mjs x () { pwd; }")).not.toBe("suficiente")
    expect(resultado(">informes/node revisar.mjs")).not.toBe("suficiente")
    expect(resultado(">revisar.mjs node revisar.mjs")).not.toBe("suficiente")
    expect(resultado(">a.log node revisar.mjs >revisar.mjs")).not.toBe("suficiente")
    expect(resultado(">a.log node revisar.mjs | cat")).not.toBe("suficiente")
    expect(resultado(">a.log node revisar.mjs || true")).not.toBe("suficiente")
    expect(resultado(">a.log node --test revisar.mjs")).not.toBe("suficiente")
    expect(resultado(">a.log node --check revisar.mjs")).not.toBe("suficiente")
  })

  test.each([
    "node revisar.mjs >revisar.mjs",
    "node revisar.mjs 2>./REVISAR.MJS",
    "node revisar.mjs >dist/otra.mjs",
    "node revisar.mjs >otra.config.mjs",
    ">casos.txt node revisar.mjs",
    "node revisar.mjs >./casos.txt",
    "node revisar.mjs >a.log 2>/p/casos.txt",
    "node revisar.mjs >$archivo",
    'node revisar.mjs >"casos.txt"',
  ])("la redirección no puede vaciar un guion o sus datos: %s", (linea) => {
    expect(
      estado([editar()], [escribir("casos.txt", "1")], [escribir("revisar.mjs", RANGO)], [orden(linea)]).estado,
    ).not.toBe("suficiente")
  })

  describe("escrituras previas de la shell", () => {
    const archivo = escribir("revisar.mjs", RANGO)
    const prueba = orden("node revisar.mjs")
    const datos = escribir("casos.txt", "1,2")
    const lee = escribir(
      "revisar.mjs",
      'import { readFileSync } from "node:fs"\n' +
        RANGO.replace("let i = 0; i < 99; i++", 'const i of readFileSync("casos.txt", "utf8").split(",")'),
    )

    test.each([
      ": >revisar.mjs",
      ': >"./REVISAR.MJS"',
      "cp /dev/null revisar.mjs",
      "/bin/cp -f /dev/null '/p/revisar.mjs'",
      "mv vacio revisar.mjs",
      "truncate -s 0 revisar.mjs",
      "printf '' | tee revisar.mjs",
      "cd sub && : >../revisar.mjs && cd ..",
      ": >tarifa.mjs",
    ])("una prueba vaciada o sustituida no acredita, ni en otra orden, tras %s", (antes) => {
      expect(estado([editar()], [archivo], [orden(antes + "; node revisar.mjs")]).estado).not.toBe("suficiente")
      expect(estado([editar()], [archivo], [orden(antes)], [prueba]).estado).not.toBe("suficiente")
    })

    test.each([": >casos.txt", "cp /dev/null ./casos.txt", "echo 0 2>'/p/casos.txt'"])(
      "se comprueban los datos que lee el guion tras %s",
      (antes) => {
        expect(estado([editar()], [datos], [lee], [orden(antes + "; node revisar.mjs")]).estado).not.toBe("suficiente")
        expect(estado([editar()], [datos], [lee], [orden(antes)], [prueba]).estado).not.toBe("suficiente")
        expect(estado([editar()], [datos], [archivo], [orden(antes)], [prueba]).estado).toBe("suficiente")
      },
    )

    test.each([
      "cp revisar.mjs copia.mjs",
      "cat revisar.mjs >copia.mjs",
      "echo '>revisar.mjs'",
      "printf '%s' 'cp /dev/null revisar.mjs'",
      ": >sub/revisar.mjs",
      "cd sub && : >revisar.mjs && cd ..",
      "cat copia.txt 2>/dev/null",
    ])("un nombre parecido, una lectura o un destino ajeno no estorban tras %s", (antes) => {
      expect(estado([editar()], [archivo], [orden(antes + "; node revisar.mjs")]).estado).toBe("suficiente")
      expect(estado([editar()], [archivo], [orden(antes)], [prueba]).estado).toBe("suficiente")
    })

    test.each([
      ": >|revisar.mjs",
      ": >&revisar.mjs",
      'f=revisar.mjs; : >"$f"',
      ': >"$PWD/revisar.mjs"',
      ": >rev*.mjs",
      ": >{revisar,otra}.mjs",
      "cp vacio/revisar.mjs .",
      "cp -f vacio/* ./",
      "mv vacio/revisar.mjs /p/",
      "nice cp /dev/null revisar.mjs",
      "(: >revisar.mjs)",
      "{ : >revisar.mjs; }",
      "for f in revisar.mjs; do : >$f; done",
      "f=salida.txt; for f in revisar.mjs; do : >$f; done",
      "sh -c ': >revisar.mjs'",
      "eval ': >revisar.mjs'",
      "dd if=/dev/null of=revisar.mjs",
      "python3 -c \"open('revisar.mjs','w').close()\"",
      "node -e \"require('fs').writeFileSync('revisar.mjs','')\"",
      "sed -Ei '' d revisar.mjs",
      "perl -pi -e '$_=\"\"' revisar.mjs",
      "ln -sf /dev/null revisar.mjs",
      "find . -name revisar.mjs -exec cp /dev/null {} \\;",
      "echo revisar.mjs | xargs cp /dev/null",
      'cd "$PWD" && : >revisar.mjs',
      "pushd sub >/dev/null && : >../revisar.mjs; popd >/dev/null",
      "git restore -- tarifa.mjs",
      "git stash",
    ])("un destino indirecto puede sustituir la versión guardada con %s", (antes) => {
      expect(estado([editar()], [archivo], [orden(antes + "; node revisar.mjs")]).estado).not.toBe("suficiente")
      expect(estado([editar()], [archivo], [orden(antes)], [prueba]).estado).not.toBe("suficiente")
    })

    test.each([
      "cp revisar.mjs copias/",
      "cp fixtures/otras.mjs .",
      "nice cp revisar.mjs copia.mjs",
      "sh -c 'cat revisar.mjs > copia.mjs'",
      "sed -n 1,3p revisar.mjs",
      "find . -name revisar.mjs -exec cat {} \\;",
      "rm -f resultados/*.txt",
      "git checkout -- otras.mjs",
      "python3 -c \"print(open('revisar.mjs').read())\"",
      "node -e \"require('fs').readFileSync('revisar.mjs')\"",
      ": >rev*.log",
      "f=salida.log; : >$f",
      "cat >>revisar.mjs <<'FIN'\n// detalle\nFIN\n",
    ])("un archivo distinto o una lectura sigue sin interferir con %s", (antes) => {
      expect(estado([editar()], [archivo], [orden(antes)], [prueba]).estado).toBe("suficiente")
    })

    describe("referencia del producto tras una orden de alcance incierto", () => {
      test.each([
        "echo inicio >$LOG",
        'echo inicio >"$LOG"',
        "tmp=$(mktemp); echo x >$tmp",
        "git stash && git stash pop",
        "git stash -u; git stash pop",
        "for f in *.log; do rm $f; done",
        "ls *.bak | xargs rm",
      ])("la primera edición posterior permite comprobar el cambio tras %s", (texto) => {
        const antes = orden(texto)
        expect(estado([antes], [editar()], [archivo], [prueba]).estado).toBe("suficiente")
        expect(estado([antes], [editar()], [orden(contraste())]).estado).toBe("suficiente")
        expect(estado([antes], [editar()], [archivo], [editar()], [prueba]).estado).toBe("suficiente")
        expect(estado([editar()], [archivo], [antes], [prueba]).estado).not.toBe("suficiente")
        expect(estado([editar()], [antes], [editar()], [archivo], [prueba]).estado).not.toBe("suficiente")
        expect(estado([archivo], [antes], [editar()], [prueba]).estado).not.toBe("suficiente")
      })

      test("una escritura dirigida al producto o a datos previos no desaparece con una edición parcial", () => {
        for (const texto of [
          ": >tarifa.mjs",
          "p=tarifa.mjs; : >$p",
          ": >tar*.mjs",
          "git restore -- tarifa.mjs",
          "git stash push -- tarifa.mjs",
          "ls *.bak | xargs rm tarifa.mjs",
        ])
          expect(estado([orden(texto)], [editar()], [archivo], [prueba]).estado).not.toBe("suficiente")
        expect(estado([datos], [orden("echo x >$LOG")], [editar()], [lee], [prueba]).estado).not.toBe("suficiente")
      })

      test("una importación nativa no es un dato pero leer el mismo nombre sí", () => {
        const antes = orden("git stash && git stash pop")
        const nativo = 'import assert from "node:assert/strict"\n' + RANGO
        expect(estado([antes], [editar()], [escribir("revisar.mjs", nativo)], [prueba]).estado).toBe("suficiente")
        const lectura = nativo + 'readFileSync("node:assert/strict")\n'
        expect(estado([antes], [editar()], [escribir("revisar.mjs", lectura)], [prueba]).estado).not.toBe("suficiente")
      })

      test("la orden debe terminar antes de empezar la edición", () => {
        const mensajes = historia([orden("echo x >$LOG")], [editar()], [archivo], [prueba])
        const inicial = mensajes[1]!.parts[0]!
        const cambio = mensajes[2]!.parts[0]!
        if (
          inicial.type !== "tool" ||
          inicial.state.status !== "completed" ||
          cambio.type !== "tool" ||
          cambio.state.status !== "completed"
        )
          throw new Error("faltan las herramientas")
        inicial.state.time.end = cambio.state.time.start + 1
        expect(ComprobacionCambio.resumir(mensajes).estado).not.toBe("suficiente")
      })
    })

    test.each([
      "cp -r vacio/. .",
      "cp -R vacio/ .",
      "cp -Rf vacio/ ./",
      "cp -a vacio/. /p",
      "cp --recursive vacio/ /p/",
      "rsync -a vacio/ .",
      "rsync -r vacio/. .",
      "rsync --archive --delete vacio/ .",
    ])("una copia recursiva puede vaciar un guion dentro del destino con %s", (antes) => {
      expect(estado([editar()], [archivo], [orden(antes)], [prueba]).estado).not.toBe("suficiente")
      expect(estado([editar()], [archivo], [orden(antes + "; node revisar.mjs")]).estado).not.toBe("suficiente")
      const anidado = escribir("test/uno/tarifa.test.js", RANGO.replace("./", "../../"))
      expect(estado([editar()], [anidado], [orden("npm test")]).estado).toBe("suficiente")
      expect(estado([editar()], [anidado], [orden(antes)], [orden("npm test")]).estado).not.toBe("suficiente")
    })

    test.each(["cp -r vacio/. respaldo/", "cp -R fotos .", "rsync -a vacio/ dist/", "rsync -r fotos ."])(
      "la copia recursiva fuera de la prueba no la invalida con %s",
      (antes) => {
        expect(estado([editar()], [archivo], [orden(antes)], [prueba]).estado).toBe("suficiente")
      },
    )

    test("limpiar una salida del guion no equivale a vaciar una entrada", () => {
      const salida = escribir("revisar.mjs", RANGO + 'writeFileSync("resultado.txt", "ok")\n')
      expect(estado([editar()], [salida], [orden("rm -f resultado.txt; node revisar.mjs")]).estado).toBe("suficiente")
      expect(estado([editar()], [salida], [orden("rm -f resultado.txt")], [prueba]).estado).toBe("suficiente")
      expect(estado([editar()], [lee], [orden("rm -f casos.txt")], [prueba]).estado).not.toBe("suficiente")
      expect(
        estado([editar()], [archivo], [orden("cat >>revisar.mjs <<'FIN'\nfunction fallo() {}\nFIN\n")], [prueba])
          .estado,
      ).not.toBe("suficiente")
    })

    test("una copia de contenido desconocido y una sola fila no demuestran el barrido", () => {
      for (const antes of ["cp fixtures/casos.txt casos.txt", "printf '1,3,1\\n' >casos.txt"])
        expect(estado([editar()], [lee], [orden(antes + " && node revisar.mjs")]).estado).not.toBe("suficiente")
    })

    test("una escritura completa posterior recupera el contenido y una prueba nueva sigue siendo independiente", () => {
      const vacia = orden(": >revisar.mjs")
      expect(estado([editar()], [vacia], [archivo], [prueba]).estado).toBe("suficiente")
      expect(estado([editar()], [archivo], [vacia], [archivo], [prueba]).estado).toBe("suficiente")
      expect(estado([editar()], [archivo], [vacia], [prueba], [orden(contraste())]).estado).toBe("suficiente")
      expect(estado([editar()], [archivo], [prueba], [vacia]).estado).toBe("suficiente")
      expect(estado([editar()], [datos], [lee], [orden(": >casos.txt")], [datos], [prueba]).estado).toBe("suficiente")
    })

    test("solo vale el último contenido del guion creado en la misma orden", () => {
      const crea = `cat > ver.mjs <<'FIN'\n${RANGO}FIN\n`
      expect(estado([editar()], [orden(crea + ": >ver.mjs; node ver.mjs")]).estado).not.toBe("suficiente")
      expect(estado([editar()], [orden(crea + ": >otro.mjs; node ver.mjs")]).estado).toBe("suficiente")
    })

    test("datos indicados como argumento y escritura en otro directorio de trabajo", () => {
      const antes = orden(": >casos.txt")
      const conDatos = orden("node revisar.mjs casos.txt")
      const fuera = { ...antes, input: { ...antes.input, workdir: "/otra" } }
      expect(estado([editar()], [archivo], [datos], [antes], [conDatos]).estado).not.toBe("suficiente")
      expect(estado([editar()], [archivo], [datos], [fuera], [conDatos]).estado).toBe("suficiente")
    })

    test("una instantánea de la shell no certifica el contenido anterior del verificador", () => {
      const ruta = "/p/revisar.test.mjs"
      const mensajes = historia(
        [editar()],
        [escribir("revisar.test.mjs", RANGO)],
        [orden(": >revisar.test.mjs; node revisar.test.mjs")],
      )
      const paso = mensajes.at(-1)!
      paso.parts.push({
        type: "patch",
        id: PartID.ascending(),
        sessionID,
        messageID: paso.info.id,
        hash: "h",
        files: [ruta],
      })
      const parche = "@@ -1,2 +0,0 @@\n-" + RANGO.trimEnd().replaceAll("\n", "\n-") + "\n"
      const parches = new Map([[ComprobacionCambio.clave(paso.info.id, ruta), parche]])
      expect(ComprobacionCambio.resumir(mensajes, parches).estado).not.toBe("suficiente")
    })

    test("un fallo previo no queda resuelto con el guion vacío", () => {
      const fallo = orden("node revisar.mjs", { exit: 1 }, "AssertionError")
      expect(estado([editar()], [archivo], [fallo], [editar()], [orden(": >revisar.mjs")], [prueba]).fallo).toBe(true)
    })

    test("el corredor no puede dar por ejecutado lo que se sustituyó", () => {
      const nueva = escribir("test/tarifa.test.js", RANGO.replace("./", "../"))
      expect(estado([editar()], [nueva], [orden(": >test/tarifa.test.js")], [orden("npm test")]).estado).not.toBe(
        "suficiente",
      )
    })
  })

  describe("destinos literales de salida", () => {
    const resultado = (linea: string, codigo = RANGO) =>
      estado([editar()], [escribir("casos.txt", "1")], [escribir("revisar.mjs", codigo)], [orden(linea)]).estado

    test.each(['>"a.log"', "> 'sal ida.log'", '> "año 1.log"', ">año.txt", ">a,b.log", '2>>"errores.log"'])(
      "un nombre literal e independiente puede ir a ambos lados del programa %s",
      (salida) => {
        expect(resultado("node revisar.mjs " + salida)).toBe("suficiente")
        expect(resultado(salida + " node revisar.mjs")).toBe("suficiente")
      },
    )

    test.each([
      '>"./CASOS.TXT"',
      '>"/p/casos.txt"',
      "2>'revisar.mjs'",
      '>"otro archivo.mjs"',
      '>"a.log" 2>"casos.txt"',
      '>"casos."txt',
      '>"$salida"',
      '>a"$x".log',
      '>"$(pwd)/casos.txt"',
      ">~/salida.log",
      '>"casos\\.txt"',
      '>".."/casos.txt',
    ])("se conserva la cautela ante un destino peligroso o dinámico %s", (salida) => {
      expect(resultado("node revisar.mjs " + salida)).not.toBe("suficiente")
      expect(resultado(salida + " node revisar.mjs")).not.toBe("suficiente")
    })

    test("una salida entre comillas no puede vaciar datos nombrados que ya existían", () => {
      const lee = 'const casos = readFileSync("sin cambios.txt", "utf8")\n' + RANGO
      expect(resultado('node revisar.mjs >"sin cambios.txt"', lee)).not.toBe("suficiente")
      expect(resultado('node revisar.mjs >"otros datos.txt"', lee)).toBe("suficiente")
    })

    test("un destino entre comillas no puede reemplazar un dato pasado como argumento", () => {
      expect(resultado('node revisar.mjs entrada.txt >"entrada.txt"')).not.toBe("suficiente")
      expect(resultado('node revisar.mjs "mi archivo.txt" >"mi archivo.txt"')).not.toBe("suficiente")
      expect(resultado('>"entrada.txt" node revisar.mjs entrada.txt')).not.toBe("suficiente")
      expect(resultado('node revisar.mjs datos.txt > "salida.log"')).toBe("suficiente")
    })

    test("un destino literal no puede ocultar una sustitución con otra escritura", () => {
      expect(resultado('node revisar.mjs "$(: >casos.txt)" >"a.log"')).not.toBe("suficiente")
    })

    test("las comillas no cambian el descriptor de la salida visible", () => {
      const decision = editar("tarifa.mjs", "tarifa", "a > b ? a : b")
      const ejecutar = (linea: string) => estado([decision], [orden(linea, {}, "4")]).estado
      expect(ejecutar('node tarifa.mjs 2>"mi error.log"')).toBe("suficiente")
      expect(ejecutar('node tarifa.mjs >"mi salida.log" && echo 4')).not.toBe("suficiente")
      expect(ejecutar('node tarifa.mjs dato2>"mi salida.log" && echo 4')).not.toBe("suficiente")
    })
  })

  test("la redirección se comprueba en la cabecera completa y no en las comparaciones", () => {
    const revisar = (destino: string) =>
      estado([cambio], [escribir("casos.txt", "1")], [orden(BIEN.replace("<<'PY'", "<<'PY' >" + destino))]).estado
    expect(revisar("casos.txt")).not.toBe("suficiente")
    expect(revisar("salida.log")).toBe("suficiente")
    expect(correr(BIEN.replace("assert tarifa", "assert a > -1 and tarifa"), "").estado).toBe("suficiente")
  })

  test.each(["2>/dev/null", "2>err.log", "2>> err.log", "2>&1"])(
    "redirigir solo errores mantiene la salida visible: %s",
    (sufijo) => {
      const decision = editar("tarifa.mjs", "tarifa", "a > b ? a : b")
      const evaluar = (linea: string) => estado([decision], [orden(linea, {}, "4")]).estado
      expect(evaluar("node tarifa.mjs " + sufijo)).toBe("suficiente")
      expect(evaluar("node tarifa.mjs >salida.log " + sufijo)).not.toBe("suficiente")
      expect(evaluar("node tarifa.mjs " + sufijo + " >salida.log")).not.toBe("suficiente")
    },
  )

  test("el descriptor de errores tiene que estar separado y no puede vaciar el guion", () => {
    const decision = editar("tarifa.mjs", "tarifa", "a > b ? a : b")
    const evaluar = (linea: string) => estado([decision], [orden(linea, {}, "4")]).estado
    expect(evaluar("2>err.log node tarifa.mjs")).toBe("suficiente")
    expect(evaluar("node tarifa.mjs caso2>salida.log")).not.toBe("suficiente")
    expect(evaluar("node tarifa.mjs 2>tarifa.mjs")).not.toBe("suficiente")
    expect(evaluar("node tarifa.mjs 2>err.log 1>&2")).not.toBe("suficiente")
  })

  test("la salida de otra orden no prueba que la decisión redirigida llegara a ejecutarse", () => {
    const decision = editar("tarifa.mjs", "tarifa", "a > b ? a : b")
    for (const linea of [
      "echo hecho; true || >a.log node tarifa.mjs",
      ">a.log node tarifa.mjs && echo hecho",
      "node tarifa.mjs >a.log && echo hecho",
    ]) {
      expect(estado([decision], [orden(linea, {}, "hecho")]).estado).not.toBe("suficiente")
    }
  })

  test("sigue sin verse si la salida está recortada", () =>
    expect(correr(BIEN + ESTADO, "todo bien\nexit=0\n", { truncated: true }).motivo).toBe("salida"))

  test.each<[string, string, string]>([
    ["contraste", "no compara lo que cambió", recorre("tarifa(a, b); assert a + b == b + a")],
    ["casos", "prueba un solo valor", recorre("pass").replace("print(", "assert tarifa(3, 4) == 4\nprint(")],
    ["sueltas", "ata una entrada a la otra", recorre("assert tarifa(a, a) == sum(a for _ in range(a)) // 3")],
  ])("ver el estado no la vuelve suficiente: %s, %s", (motivo, _, programa) => {
    expect(correr(programa, "todo bien\n").motivo as string).toBe(motivo)
    expect(correr(programa + ESTADO, "todo bien\nexit=0\n").motivo as string).toBe(motivo)
  })

  test("un fallo anterior solo se supera repitiendo el mismo programa con el estado a la vista", () => {
    const tras = (orden_: string, salida: string) =>
      estado([cambio], [orden(BIEN, { exit: 1 }, "AssertionError")], [cambio], [orden(orden_, {}, salida)])
    expect(tras(BIEN + ESTADO, "todo bien\nexit=0\n").fallo).toBe(false)
    expect(tras(BIEN + ESTADO, "AssertionError\nexit=1\n")).toMatchObject({ fallo: true, otra: "tapada" })
    expect(tras(BIEN + "ls", "todo bien\nREADME\n")).toMatchObject({ fallo: true, otra: "tapada" })
  })
})

describe("salir bien antes de comparar", () => {
  const enJs = (antes: string, despues = "") =>
    `import assert from 'node:assert/strict'\nimport { tarifa } from './tarifa.mjs'\n${antes}\nfor (let a = 0; a < 60; a++) for (let b = 1; b < 20; b++) assert.equal(tarifa(a, b), Number((BigInt(a) * BigInt(b)) / 3n))\n${despues}`
  const enPy = (antes: string, despues = "") =>
    `import sys\nfrom tarifa import tarifa\n${antes}\nfor a in range(60):\n    for b in range(1, 20):\n        assert tarifa(a, b) == sum(a for _ in range(b)) // 3\n${despues}`
  const corre = (archivo: string, codigo: string, inicial?: string) => {
    const python = archivo.endsWith(".py")
    const cambio = python
      ? {
          ...editar("tarifa.py"),
          metadata: { diff: "@@ -1,2 +1,2 @@\n def tarifa(a, b):\n-    return a\n+    return a * b // 3\n" },
        }
      : editar()
    return estado(
      [cambio],
      ...(inicial ? [[escribir(archivo, inicial)]] : []),
      [escribir(archivo, codigo)],
      [orden(`${python ? "python3" : "node"} ${archivo}`)],
    )
  }

  test.each<[string, string, string]>([
    ["ver.mjs", enJs(""), enJs("console.log('ok')\nprocess.exit(0)")],
    ["ver.py", enPy(""), enPy("sys.exit(0)")],
  ])(
    "reescribir %s antes de ejecutarlo por primera vez no acredita las líneas posteriores",
    (archivo, inicial, final) => {
      const r = corre(archivo, final, inicial)
      expect(ComprobacionCambio.falta(r)).toBe(true)
      expect(ComprobacionCambio.siguiente(r, new Set())).toBe("pedir")
    },
  )

  test.each([
    ["ver.mjs", enJs("process.exit();")],
    ["ver.mjs", enJs("if (tarifa(0, 1) === 0) {\n  console.log('ok')\n}\nprocess.exit(0)")],
    ["ver.mjs", enJs("/* process.exit(0) */\nprocess.exit(0) // hecho")],
    ["ver.py", enPy("print(tarifa(1, 2)); sys.exit()")],
    ["ver.py", enPy("raise SystemExit")],
    ["ver.py", enPy("sys.exit(None)")],
    ["ver.py", enPy("sys.exit(False)")],
    ["ver.py", enPy("raise SystemExit(0) # hecho")],
  ])("lo que va detrás no corrió: %s %#", (archivo, codigo) => {
    expect(ComprobacionCambio.siguiente(corre(archivo, codigo), new Set())).toBe("pedir")
  })

  test.each([
    ["ver.mjs", enJs("", "console.log('ok')\nprocess.exit(0)\n")],
    ["ver.mjs", enJs("if (process.argv[2] === 'nada')\n  process.exit(0)")],
    ["ver.mjs", enJs("if (process.argv[2] === 'nada') { process.exit(0) }")],
    ["ver.mjs", enJs("const sal = () => {\n  process.exit(0)\n}")],
    ["ver.mjs", enJs("// process.exit(0)\nconst ayuda = 'usa process.exit(0)'")],
    ["ver.mjs", enJs("const ayuda = `\nprocess.exit(0)\n`")],
    ["ver.mjs", enJs("/* Uso:\nprocess.exit(0)\n*/")],
    ["ver.mjs", enJs("process.on('SIGINT', () => process.exit(0))")],
    ["ver.py", enPy("", "print('ok')\nsys.exit(0)\n")],
    ["ver.py", enPy("if len(sys.argv) > 3:\n    sys.exit(0)")],
    ["ver.py", enPy("if len(sys.argv) > 3: sys.exit(0)")],
    ["ver.py", enPy("if len(sys.argv) > 3: print('fin'); sys.exit(0)")],
    ["ver.py", enPy("sys.exit(0) if len(sys.argv) > 3 else None")],
    ["ver.py", enPy("def sal():\n    sys.exit(0)\n")],
    ["ver.py", enPy("# sys.exit(0)")],
    ["ver.py", '"""Uso:\nsys.exit(0)\nal terminar bien.\n"""\n' + enPy("")],
  ])("al final, condicional o dentro de un texto o una función, sí corrió: %s %#", (archivo, codigo) => {
    expect(corre(archivo, codigo).estado).toBe("suficiente")
  })
})

describe("qué acredita un cambio", () => {
  const conImportacion = (importa: string, cuerpo: string) =>
    estado(
      [editar()],
      [
        escribir(
          "ver.test.mjs",
          `${importa}\nimport { tarifa } from './tarifa.mjs'\nfor (let i = 0; i < 99; i++) ${cuerpo}\n`,
        ),
      ],
      [orden("node ver.test.mjs", {}, "ok")],
    )

  test.each([
    ["import assert, { equal } from 'node:assert/strict'", "equal(tarifa(i, 3), i)"],
    ["import { strictEqual as igual } from 'node:assert'", "igual(tarifa(i, 3), i)"],
    ["import {\n equal as igual,\n} from 'assert/strict'", "igual(tarifa(i, 3), i)"],
  ])("reconoce una comparación importada y llamada · %s", (importa, cuerpo) => {
    expect(conImportacion(importa, cuerpo).estado).toBe("suficiente")
  })

  test.each([
    ["import assert, { equal } from 'node:assert/strict'", "console.log(equal, tarifa(i, 3))"],
    ["import {\n strict as assert,\n} from 'node:assert'", "console.log(tarifa(i, 3) === i)"],
    ["import { equal as igual } from 'node:assert'", "obj.igual(tarifa(i, 3), i)"],
    ["import { equal as igual } from 'node:assert'", "obj . igual(tarifa(i, 3), i)"],
    ["import { equal as igual } from 'node:assert'", "console.log('igual(', tarifa(i, 3))"],
    ["import { equal as igual } from 'node:assert'", "try { igual(tarifa(i, 3), i) } catch {}"],
    ["import { equal as igual } from 'node:assert'", "igual(tarifa(i, 3), tarifa(i, 3))"],
    ["import { equal as igual } from './otro.mjs'", "igual(tarifa(i, 3), i)"],
    ["// import { equal as igual } from 'node:assert'", "igual(tarifa(i, 3), i)"],
    ["import { equal as igual } from 'node:assert'", "{ const igual = console.log; igual(tarifa(i, 3), i) }"],
  ])("no acredita una comparación no exigida · %s · %s", (importa, cuerpo) => {
    expect(conImportacion(importa, cuerpo)).toMatchObject({ estado: "insuficiente", motivo: "contraste" })
  })

  test("una decisión nueva junto a un cálculo reeditado mantiene los criterios del cálculo", () => {
    const decision = editar("valida.mjs", "valida", "a > b")
    const primero = [editar()]
    const prueba = [orden(contraste())]
    const mixto = estado(primero, prueba, [editar(), decision])
    expect(mixto).toMatchObject({ estado: "anterior", primeraPrueba: "calculo" })
    expect(ComprobacionCambio.nota(mixto, new Set(["antes"]))?.texto).toContain("crúzalas en el mismo recorrido")
    expect(estado(primero, prueba, [decision])).toMatchObject({ estado: "anterior", primeraPrueba: "decision" })
  })

  test("un contraste posterior; no uno anterior", () => {
    expect(estado([editar()], [orden(contraste())]).estado).toBe("suficiente")
    expect(estado([editar()], [orden(contraste())], [editar()]).estado).toBe("anterior")
    expect(estado([editar()]).estado).toBe("ninguna")
  })

  test("una prueba nueva solo cuenta si ya existía cuando corrieron las pruebas", () => {
    const nueva = escribir("tarifa.test.js", RANGO)
    expect(estado([editar()], [nueva], [orden("npm test")]).estado).toBe("suficiente")
    expect(estado([editar()], [orden("npm test")], [nueva]).estado).toBe("ninguna")
    expect(estado([editar()], [nueva], [orden("node --test otra.test.js")]).estado).toBe("ninguna")
  })

  test.each([
    "node --check tarifa.mjs",
    "node -c tarifa.mjs",
    "bun build tarifa.mjs",
    "npx tsc --noEmit tarifa.mjs",
    "npm run lint -- tarifa.mjs",
    "node tarifa.mjs --help",
    "cat tarifa.mjs",
    "git diff tarifa.mjs",
    "echo node tarifa.mjs",
  ])("no ejercita la lógica: %s", (command) => {
    const decision = editar("tarifa.mjs", "tarifa", "a > b ? a : b")
    expect(estado([decision], [orden(command)]).estado).toBe("ninguna")
  })

  test("en una decisión basta verla correr; en un cálculo hace falta contrastar varios valores", () => {
    const ver = orden("node -e \"import('./tarifa.mjs').then(m => console.log(m.tarifa(1, 2)))\"", {}, "2")
    expect(estado([editar("tarifa.mjs", "tarifa", "a > b ? a : b")], [ver]).estado).toBe("suficiente")
    expect(estado([editar()], [ver])).toMatchObject({ estado: "insuficiente", motivo: "contraste" })
  })

  test("repetir la fórmula del cambio no es otra vía, tampoco dentro de `-e`", () => {
    const cambio = editar("tarifa.mjs", "tarifa", "Math.round(a * b / 3)")
    const copia = `node -e "import('./tarifa.mjs').then(m => { for (let i = 0; i < 99; i++) assert.equal(m.tarifa(i, 3), Math.round(i * 3 / 3)) })"`
    expect(estado([cambio], [orden(copia)])).toMatchObject({ estado: "insuficiente", motivo: "copia" })
  })

  test("una salida recortada, un tiempo agotado o una señal no acreditan ni demuestran una diferencia", () => {
    for (const metadata of [{ truncated: true }, { exit: null }, { exit: 124 }, { exit: 137 }])
      expect(estado([editar()], [orden(contraste(), metadata)])).toMatchObject({
        estado: "insuficiente",
        motivo: "salida",
        fallo: false,
      })
    const escrita = orden(contraste(), { exit: 1 }, "SyntaxError: Unexpected token")
    expect(estado([editar()], [escrita])).toMatchObject({ estado: "insuficiente", fallo: false })
  })

  const PARADAS: [string, number, string][] = [
    ["zsh sin temporal", 1, "zsh:1: can't create temp file for here document: operation not permitted"],
    ["disco lleno", 1, "zsh:1: cannot create temp file for here-document: No space left on device"],
    ["bash sin temporal", 1, "bash: line 1: cannot create temp file for here-document: Read-only file system"],
    ["comodín sin archivos", 1, "zsh:1: no matches found: *.mjs"],
    ["comillas sin cerrar", 2, "/bin/bash: -c: line 1: unexpected EOF while looking for matching `\"'"],
    ["sin permiso", 126, "bash: node: Permission denied"],
    ["sin comando, en otro idioma", 127, "bash: línea 1: node: orden no encontrada"],
    ["opción desconocida", 9, "/usr/local/bin/node: bad option: --input"],
    ["PowerShell", 1, "    + FullyQualifiedErrorId : CommandNotFoundException"],
    ["módulo ausente", 1, "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'x'"],
  ]
  test.each(PARADAS)("no arrancar no es encontrar una diferencia: %s", (_, exit, salida) => {
    const r = estado([editar()], [orden(contraste(), { exit }, salida)])
    expect(r).toMatchObject({ estado: "insuficiente", motivo: "arranque", fallo: false })
    expect(ComprobacionCambio.siguiente(r, new Set(["pedir"]))).toBeUndefined()
    expect(ComprobacionCambio.siguiente(r, new Set())).toBe("pedir")
    expect(ComprobacionCambio.texto("pedir", r)).toContain("no llegó a arrancar")
    expect(ComprobacionCambio.limite(r)).toContain("no llegó a arrancar")
    // Lanzada de otra forma y en verde, basta. Y no arrancar no borra un fallo visto antes.
    const parada = orden(contraste(), { exit }, salida)
    expect(estado([editar()], [parada], [orden(contraste())]).estado).toBe("suficiente")
    expect(estado([editar()], [orden(contraste(), { exit: 1 })], [parada])).toMatchObject({ fallo: true })
  })

  test.each([
    ["sin salida", ""],
    ["aserción", "AssertionError [ERR_ASSERTION]: 0 !== 1"],
    ["Python", 'Traceback (most recent call last):\n  File "<stdin>", line 3\nAssertionError'],
    ["excepción", "TypeError: tarifa is not a function\n    at file:///x.mjs:2:3"],
    [
      "aserción sobre un texto parecido",
      "AssertionError: 'bash: x: command not found' == 'bash: x: Permission denied'",
    ],
    [
      "esperado y recibido",
      'error: expect(received).toBe(expected)\n\nExpected: "No such file or directory"\nReceived: ""',
    ],
    [
      "aviso inofensivo de la shell",
      "bash: warning: setlocale: LC_ALL: cannot change locale (es_CL.UTF-8): No such file or directory\nsuma 3 != 4",
    ],
    [
      "permiso que falla dentro del programa",
      "Error: EACCES: permission denied, open 'x'\n    at tarifa (file:///x.mjs:1:1)",
    ],
  ])("un fallo real se conserva: %s", (_, salida) => {
    const r = estado([editar()], [orden(contraste(), { exit: 1 }, salida)])
    expect(r).toMatchObject({ estado: "fallida", fallo: true })
    expect(ComprobacionCambio.siguiente(r, new Set(["pedir"]))).toBe("contraejemplo")
  })
})

describe("qué programa corrió de verdad", () => {
  const decision = editar("tarifa.mjs", "tarifa", "a > b ? a : b")
  const node = (codigo: string, extra: Record<string, unknown> = {}, output = "3"): Hecho => {
    const o = orden(`node --input-type=module -e '${codigo}'`, {}, output)
    return { ...o, input: { ...o.input, ...extra } }
  }

  test("vale la prueba tal como estaba al correr, no una versión anterior", () => {
    const [fuerte, vacia] = [
      escribir("tarifa.test.js", RANGO),
      escribir("tarifa.test.js", 'console.log("pendiente")\n'),
    ]
    const suite = orden("node --test tarifa.test.js")
    expect(estado([editar()], [fuerte], [vacia], [suite]).estado).toBe("ninguna")
    expect(estado([editar()], [vacia], [fuerte], [suite]).estado).toBe("suficiente")
    const quitar: Hecho = {
      tool: "edit",
      input: { filePath: "/p/tarifa.test.js" },
      metadata: {
        diff: "@@ -2,1 +2,1 @@\n-for (let i = 0; i < 99; i++) assert.equal(tarifa(i, 3), i)\n+console.log(tarifa)\n",
      },
    }
    expect(estado([editar()], [fuerte], [quitar], [suite]).estado).toBe("ninguna")
  })

  test.each([
    ["solo cargar", 'import("./tarifa.mjs")'],
    ["cargar y guardar", 'const { tarifa } = await import("./tarifa.mjs"); console.log(typeof tarifa)'],
    ["solo nombrarla en un texto", 'console.log("tarifa(1, 2) assert for")'],
    ["un comentario", "// tarifa(1, 2)\nconsole.log(1)"],
    [
      "una copia escrita en la comprobación",
      "function tarifa(a, b) { return a > b ? a : b }\nconsole.log(tarifa(1, 2))",
    ],
  ])("no llama a la lógica cambiada: %s", (_, codigo) =>
    expect(estado([decision], [node(codigo)]).estado).toBe("ninguna"),
  )

  test("palabras del detector dentro de un texto no son una comparación", () => {
    const r = estado(
      [editar()],
      [node('import { tarifa } from "./tarifa.mjs"; console.log(tarifa(1, 2), "for assert expect(")')],
    )
    expect(r).toMatchObject({ estado: "insuficiente", motivo: "contraste" })
  })

  test.each([
    ["con otro nombre", 'import calcular from "./tarifa.mjs"; console.log(calcular(1, 2))'],
    ["todo el módulo", 'import * as m from "./tarifa.mjs"; console.log(m.tarifa(1, 2))'],
    ["sin guardarla", 'console.log(require("./tarifa.mjs")(1, 2))'],
    ["renombrada", 'const { tarifa: t } = require("./tarifa.mjs"); console.log(t(1, 2))'],
    ["por el índice del paquete", 'import { tarifa } from "./index.mjs"; console.log(tarifa(1, 2))'],
    ["dentro de una plantilla", 'import { tarifa } from "./tarifa.mjs"; console.log(`${tarifa(1, 2)}`)'],
  ])("sí la llama: %s", (_, codigo) => expect(estado([decision], [node(codigo)]).estado).toBe("suficiente"))

  test("otra copia con el mismo nombre no es el archivo cambiado", () => {
    const ver = 'import { tarifa } from "./tarifa.mjs"; console.log(tarifa(1, 2))'
    expect(estado([decision], [node(ver, { workdir: "/otra" })]).estado).toBe("ninguna")
    expect(estado([decision], [node(ver, { workdir: "copia" })]).estado).toBe("ninguna")
    expect(estado([decision], [node(ver.replace("./", "../"), { workdir: "copia" })]).estado).toBe("suficiente")
    expect(estado([decision], [node(ver.replace("./", "/p/"), { workdir: "/otra" })]).estado).toBe("suficiente")
    for (const [cd, esperado] of [
      ["cd /otra", "ninguna"],
      ["cd copia", "ninguna"],
      ['cd "$X"', "ninguna"],
      ["cd copia && cd ..", "suficiente"],
    ] as const)
      expect(estado([decision], [orden(`${cd} && node -e '${ver}'`, {}, "3")]).estado).toBe(esperado)
    expect(
      estado([editar()], [{ ...orden("npm test", { exit: 1 }), input: { command: "npm test", workdir: "/otra" } }])
        .fallo,
    ).toBe(false)
  })

  test("Python: con formato, alias, módulo y otra carpeta", () => {
    const cambio = editar("tarifa.py", "tarifa", "a if a > b else b")
    const py = (codigo: string, workdir = ".") => {
      const o = orden(`python3 -c '${codigo}'`, {}, "3")
      return { ...o, input: { ...o.input, workdir } }
    }
    expect(estado([cambio], [py('from tarifa import tarifa as t\nprint(f"da {t(1, 2)}")')]).estado).toBe("suficiente")
    expect(estado([cambio], [py("import tarifa\nprint(tarifa.tarifa(1, 2))")]).estado).toBe("suficiente")
    expect(estado([cambio], [py("import tarifa\nprint(1)  # tarifa.tarifa(1)")]).estado).toBe("ninguna")
    expect(estado([cambio], [py("import tarifa\nprint(tarifa.tarifa(1, 2))", "/otra")]).estado).toBe("ninguna")
    expect(estado([cambio], [orden("python3 tarifa.py 1 2", {}, "2")]).estado).toBe("suficiente")
    expect(estado([cambio], [orden("python3 tarifa.py", {}, "(no output)")]).estado).toBe("ninguna")
  })

  test("un guion escrito en la misma orden, y pruebas elegidas por nombre", () => {
    const guion = `cat > ver.mjs <<'FIN'\n${RANGO}FIN\nnode ver.mjs`
    expect(estado([editar()], [orden(guion)]).estado).toBe("suficiente")
    const nueva = escribir("test/tarifa.test.js", RANGO.replace("./", "../"))
    for (const [command, esperado] of [
      ["npx vitest run", "suficiente"],
      ["npx vitest run tarifa", "suficiente"],
      ["npx vitest run test/", "suficiente"],
      ["npx vitest run cuota", "ninguna"],
      ["npm test -- --reporter dot", "suficiente"],
      ["npm test 2>&1", "suficiente"],
    ] as const)
      expect([command, estado([editar()], [nueva], [orden(command)]).estado]).toEqual([command, esperado])
  })

  test("cada cálculo cambiado necesita su comprobación, sobre su última versión", () => {
    const [a, b] = [editar(), editar("cuota.mjs", "cuota")]
    expect(estado([a, b], [orden(contraste())])).toMatchObject({ estado: "ninguna", archivos: ["cuota.mjs"] })
    expect(estado([a], [orden(contraste())], [b], [orden(contraste("cuota"))]).estado).toBe("suficiente")
    expect(estado([a, b], [orden(contraste())], [orden(contraste("cuota"))]).estado).toBe("suficiente")
  })
})

describe("un fallo queda pendiente", () => {
  const dos = [editar(), editar("cuota.mjs", "cuota")]
  test("aunque después pase la comprobación de otra cosa", () => {
    const r = estado(dos, [orden(contraste("cuota"), { exit: 1 })], [orden(contraste("tarifa"))])
    expect(r).toMatchObject({ estado: "fallida", fallo: true })
    expect(ComprobacionCambio.siguiente(r, new Set())).toBe("contraejemplo")
  })

  test("aunque pase otra de lo mismo sin tocar el código, o a la vez en la misma respuesta", () => {
    const facil = orden(contraste().replace("99", "2"))
    expect(estado([editar()], [orden(contraste(), { exit: 1 })], [facil]).estado).toBe("fallida")
    expect(estado([editar()], [orden(contraste(), { exit: 1 }), orden(contraste())]).estado).toBe("fallida")
  })

  test("hasta que pasa la misma, o una equivalente después de corregir", () => {
    const mal = orden(contraste(), { exit: 1 })
    expect(estado([editar()], [mal], [editar()], [orden(contraste())]).estado).toBe("suficiente")
    expect(estado([editar()], [mal], [editar()], [orden(contraste().replace("99", "500"))]).estado).toBe("suficiente")
    expect(estado([editar()], [mal], [editar()])).toMatchObject({ estado: "anterior", fallo: true })
  })

  test("también el de las pruebas del proyecto, salvo que ya fallaran antes del cambio", () => {
    const suite = (exit: number, command = "npm test") => orden(command, { exit })
    expect(estado([editar()], [suite(1)], [orden(contraste())]).estado).toBe("fallida")
    expect(estado([editar()], [suite(1)], [editar()], [suite(0)], [orden(contraste())]).estado).toBe("suficiente")
    expect(estado([suite(1)], [editar()], [suite(1)], [orden(contraste())]).estado).toBe("suficiente")
    const [a, b] = ["node --test a.test.js", "node --test b.test.js"]
    // Hubo comprobaciones posteriores, pero ninguna repite la que falló.
    expect(estado([editar()], [suite(1, a)], [editar()], [suite(0, b)], [orden(contraste())])).toMatchObject({
      estado: "por_confirmar",
      fallo: true,
    })
  })
})

describe("segundo plano", () => {
  const lanzar = orden(contraste(), { running: true, exit: null, shellId: "sh_1" })
  const esperar = (metadata: Record<string, unknown>, input = {}): Hecho => ({
    tool: "shell_wait",
    input: { shell_id: "sh_1", ...input },
    metadata: { shellId: "sh_1", running: false, ...metadata },
  })
  test("vale el resultado final de shell_wait, desde que arrancó", () => {
    expect(estado([editar()], [lanzar]).estado).toBe("ninguna")
    expect(estado([editar()], [lanzar], [esperar({ running: true, exit: null })]).estado).toBe("ninguna")
    expect(estado([editar()], [lanzar], [esperar({ exit: 0 })]).estado).toBe("suficiente")
    expect(estado([editar()], [lanzar], [esperar({ exit: 1 })])).toMatchObject({ estado: "fallida", fallo: true })
    expect(estado([editar()], [lanzar], [esperar({ exit: 0 }, { terminate: true })]).estado).toBe("ninguna")
    expect(estado([editar()], [lanzar], [editar()], [esperar({ exit: 0 })]).estado).toBe("anterior")
  })
})

test("los pasos se cuentan por pedido", () => {
  expect(ComprobacionCambio.pasosDados([...historia([], [], []), ...historia([], [])])).toBe(2)
})

test("los parches leídos no pasan de un pedido a otro", () => {
  const leidos = ComprobacionCambio.leidos()
  leidos.de("a").set("x", { patch: "p", binary: false })
  expect(leidos.de("a").size).toBe(1)
  expect(leidos.de("b").size).toBe(0)
  expect(leidos.de("a").size).toBe(0)
})

describe("un fallo superado y lo que aún falta son cosas distintas", () => {
  const lista = (extra = "") => `[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10${extra}]`
  const programa = (as: string, debe = "suma(a, b)") =>
    `import assert from 'node:assert'; import { tarifa } from './tarifa.mjs'; const suma = (a, b) => { let s = 0; for (let i = 0; i < b; i++) s += a; return s }; for (const a of ${as}) { for (const b of [1, 2]) { const debe = ${debe}; assert.equal(tarifa(a, b), debe) } }`
  const corre = (codigo: string, exit = 0, extra: Record<string, unknown> = {}, detras = "") =>
    orden(
      `node --input-type=module -e "${codigo}"${detras}`,
      { exit, ...extra },
      exit ? "AssertionError [ERR_ASSERTION]: distinto" : "bien",
    )
  const mal = editar()
  const bien = editar("tarifa.mjs", "tarifa", "Math.round(a * b / 3)")
  const copia = "a < 11 ? suma(a, b) : Math.round(a * b / 3)"
  const falla = corre(programa(lista()), 1)
  const amplia = programa(lista(", 90"), copia)

  test("ampliada con una fórmula copiada: superado, y falta solo esa línea", () => {
    const r = estado([mal], [falla], [bien], [corre(amplia)])
    expect(r).toMatchObject({ estado: "insuficiente", motivo: "copia", fallo: false })
    expect(r.formula).toContain("Math.round(a * b / 3)")
  })

  test.each<[string, Hecho[][]]>([
    ["sin corregir nada entre medio", [[corre(amplia)]]],
    ["con casos de menos", [[bien], [corre(programa("[0, 1, 2, 90]", copia))]]],
    ["con el fallo tapado", [[bien], [corre(amplia, 0, {}, " || true")]]],
    ["interrumpida", [[bien], [corre(amplia, 0, { interrupted: true })]]],
    ["con la salida recortada", [[bien], [corre(amplia, 0, { truncated: true })]]],
    ["a la vez que la que falla", [[bien, falla, corre(amplia)]]],
    ["sobre otro archivo", [[bien], [corre(amplia.replace("./tarifa.mjs", "./otra.mjs"))]]],
  ])("sigue pendiente: %s", (_, despues) => {
    expect(estado([mal], [falla], ...despues).fallo).toBe(true)
  })

  test.each<[string, string, boolean]>([
    ["un barrido sin el caso que falló no lo resuelve", "for (let a = 0; a < 10; a++)", true],
    ["un barrido que lo incluye sí", "for (let a = 0; a <= 10; a++)", false],
  ])("%s", (_, bucle, fallo) => {
    const otro = programa(lista()).replace(`for (const a of ${lista()})`, bucle)
    expect(otro).toContain(bucle)
    expect(estado([mal], [falla], [bien], [corre(otro)]).fallo).toBe(fallo)
  })

  test("la misma indicación no se repite sin una comprobación nueva; con ella, solo se recuerda", () => {
    const { NOTA, nota, notas, resumir } = ComprobacionCambio
    const suelta = corre(
      "import assert from 'node:assert'; import { tarifa } from './tarifa.mjs'; assert.equal(tarifa(9, 2), 18)",
    )
    const lee: Hecho = { tool: "read", input: { filePath: "/demo/tarifa.mjs" }, metadata: {} }
    const h = historia([mal], [suelta], [lee], [orden("git status --short")], [suelta], [suelta])
    // Paso a paso, como en el bucle: cada indicación queda guardada en su resultado.
    const dadas = h.slice(1).map((_, i) => {
      const hasta = h.slice(0, i + 2)
      const n = nota(resumir(hasta), notas(hasta))
      const part = hasta.at(-1)!.parts.find((p) => p.type === "tool")
      if (n && part?.type === "tool" && part.state.status === "completed")
        part.state.metadata = { ...part.state.metadata, [NOTA]: n }
      return n
    })
    expect(dadas.map((n) => n?.tipo)).toEqual(["antes", "ampliar", undefined, undefined, "precisar", undefined])
    expect(dadas[4]!.texto).toContain("La nueva comprobación tampoco basta.")
    expect(dadas[4]!.texto.length).toBeLessThan(dadas[1]!.texto.length / 2)
  })

  test("si no se ve si pasó, se dice en el momento y por qué", () => {
    const r = estado([mal], [falla], [bien], [corre(programa(lista()), 0, {}, "\ngit status --short")])
    expect(r).toMatchObject({ fallo: true, otra: "tapada" })
    const nota = ComprobacionCambio.nota(r, new Set(["antes", "repetir"]))!
    expect(nota.tipo).toBe("precisar")
    expect(nota.texto).toContain("no permite ver si falló")
    expect(nota.texto).toContain("si puede llevar decimales")
    expect(ComprobacionCambio.nota(r, new Set(["antes", "repetir", "precisar"]))?.tipo).not.toBe("precisar")
  })

  test("una exploración que solo imprime no gasta la indicación", () => {
    const mirar = corre("import { tarifa } from './tarifa.mjs'; console.log(tarifa(1, 2))")
    const r = estado([mal], [falla], [bien], [mirar])
    expect(r.fallo).toBe(true)
    expect(r.otra).toBeUndefined()
  })

  test("editar después de superarlo deja la versión final sin comprobar", () => {
    const otra = editar("tarifa.mjs", "tarifa", "Math.floor(a * b / 3)")
    expect(estado([mal], [falla], [bien], [corre(amplia)], [otra]).estado).not.toBe("suficiente")
  })

  test("mirar valores sueltos no borra el punto que falta", () => {
    const mirar = corre("import { tarifa } from './tarifa.mjs'; console.log(tarifa(1, 2))")
    expect(estado([mal], [falla], [bien], [corre(amplia)], [mirar])).toMatchObject({ motivo: "copia", fallo: false })
  })

  test("preservar la salida se indica antes de ejecutar y al recuperar una prueba tapada", () => {
    const previa = ComprobacionCambio.nota(estado([mal]), new Set())!
    expect(previa.texto).toContain("Deja la prueba al final")
    const tapada = estado([mal], [corre(programa(lista()), 0, {}, " || true")])
    expect(tapada.motivo).toBe("salida")
    const aviso = ComprobacionCambio.texto("pedir", tapada)
    expect(aviso).toContain("en una llamada separada")
    expect(aviso).toContain("ya recibe el código de salida")
    expect(aviso).toContain("sin echo")
    expect(ComprobacionCambio.siguiente(tapada, new Set(["pedir"]))).toBeUndefined()
  })

  test("la guía pide decimales solo donde caben, en el mismo recorrido", () => {
    const r = estado([mal])
    const texto = ComprobacionCambio.nota(r, new Set())!.texto
    for (const x of ["si puede llevar decimales", "en ese mismo recorrido", "si solo puede ser entera"])
      expect(texto).toContain(x)
    expect(ComprobacionCambio.nota({ ...r, nivel: "decision" }, new Set())!.texto).not.toContain("decimales")
  })
})

describe("no haber comprobado y no poder confirmarlo son cosas distintas", () => {
  const { limite, nota, siguiente, resumir, clave } = ComprobacionCambio
  const DESPUES = "después de la última edición"
  const mal = editar()
  const bien = editar("tarifa.mjs", "tarifa", "a * b")
  const falla = orden(contraste(), { exit: 1 }, "AssertionError [ERR_ASSERTION]: distinto")
  // Los mismos casos menos uno: pasa, pero no dice nada del que falta.
  const otra = contraste().replace("let i = 0", "let i = 1")

  /** Una orden que escribe el código y sigue. El cambio solo consta en las instantáneas del paso. */
  const escribe = (despues: string, exit = 0, cuenta = "a * b") => ({
    hecho: orden(`cat > tarifa.mjs <<'FIN'\nexport const x = 1\nFIN\n${despues}`, { exit }, exit ? "1 failed" : "bien"),
    parche: `@@ -1,3 +1,3 @@\n export function tarifa(a, b) {\n-  return a\n+  return ${cuenta}\n }\n`,
  })
  type Paso = Hecho | ReturnType<typeof escribe>
  const enOrden = (...pasos: Paso[]) => {
    const mensajes = historia(...pasos.map((p) => ["hecho" in p ? p.hecho : p]))
    const parches = new Map<string, string>()
    pasos.forEach((p, i) => {
      if (!("hecho" in p)) return
      const m = mensajes[i + 1]!
      const messageID = m.info.id
      m.parts.push({ type: "patch", id: PartID.ascending(), sessionID, messageID, hash: "h", files: ["/p/tarifa.mjs"] })
      parches.set(clave(messageID, "/p/tarifa.mjs"), p.parche)
    })
    return resumir(mensajes, parches)
  }

  test.each<[string, Paso[]]>([
    ["en órdenes separadas", [mal, falla, bien, orden(otra)]],
    ["en la misma orden", [mal, falla, escribe(otra)]],
  ])("pasa otra comprobación, %s: ni aprobado ni «sin comprobar»", (_, pasos) => {
    const r = enOrden(...pasos)
    expect(r).toMatchObject({ estado: "por_confirmar", fallo: true, otra: "distinta" })
    expect(limite(r)).toContain(DESPUES)
    expect(limite(r)).toContain("no se pudo confirmar que repita los casos")
    expect(limite(r)).not.toContain("sin comprobar")
    // Se sigue exigiendo repetir la que falló.
    expect(siguiente(r, new Set())).toBe("contraejemplo")
    expect(nota(r, new Set(["antes"]))?.texto).toContain("la comprobación que falló, con sus mismos casos")
  })

  test.each<[string, Paso[]]>([
    ["en órdenes separadas", [mal, falla, bien, orden(contraste())]],
    ["en la misma orden", [mal, falla, escribe(contraste())]],
  ])("repetir la que falló sí lo resuelve, %s", (_, pasos) => {
    expect(enOrden(...pasos)).toMatchObject({ estado: "suficiente", fallo: false })
  })

  test("sin nada posterior se dice así, y que antes falló", () => {
    const r = enOrden(mal, falla, bien)
    expect(r).toMatchObject({ estado: "anterior", fallo: true })
    expect(limite(r)).toContain("hubo cambios en `tarifa.mjs` después de la última comprobación")
    expect(limite(r)).toContain("Antes había fallado")
  })

  test.each<[string, Hecho, string]>([
    ["las pruebas que ya existían", orden("npm test"), "solo pasaron las pruebas que ya existían"],
    [
      "mirar valores",
      orden("node -e \"import('./tarifa.mjs').then(m => console.log(m.tarifa(1, 2)))\"", {}, "2"),
      "solo se mostraron resultados",
    ],
    ["un éxito tapado", orden(otra + " || true"), "no permite ver si falló"],
    ["un intento que no arranca", orden(otra, { exit: 127 }, "zsh: command not found: node"), "no llegó a arrancar"],
  ])("salir con 0, o intentarlo, no demuestra que se repitió: %s", (_, hecho, dicho) => {
    const r = enOrden(mal, falla, bien, hecho)
    expect(r.fallo).toBe(true)
    expect(limite(r)).toContain(dicho)
    expect(limite(r)).toContain(DESPUES)
  })

  test("si la orden que edita falla, ese fallo es de la versión final", () => {
    expect(enOrden(escribe(contraste(), 1))).toMatchObject({ estado: "fallida", fallo: true })
    // Tampoco es un fallo que ya estuviera antes del cambio.
    expect(enOrden(escribe("npm test", 1), orden(contraste()))).toMatchObject({ estado: "fallida", fallo: true })
    // Y la propia edición no cuenta como la corrección de ese fallo.
    const amplia = orden(contraste().replace("99", "500"))
    expect(enOrden(escribe(contraste(), 1), amplia).fallo).toBe(true)
    expect(enOrden(escribe(contraste(), 1), bien, amplia).fallo).toBe(false)
  })

  test("una flecha o un «mayor que» detrás no es otra escritura; una redirección sí", () => {
    const detras = (x: string) => enOrden(escribe(`${contraste()} && ${x}`))
    expect(detras(`node -e "const f = (x) => x > 1; console.log(f(2))"`).estado).toBe("suficiente")
    expect(detras("ls > /dev/null 2>&1").estado).toBe("suficiente")
    for (const x of ["cat otra.mjs > tarifa.mjs", "sh -c 'cat otra.mjs > tarifa.mjs'", "mv otra.mjs tarifa.mjs"]) {
      const r = detras(x)
      expect(r).toMatchObject({ estado: "anterior", posterior: "junto" })
      expect(limite(r)).toContain("en la misma orden")
    }
  })

  test("solo se nombra lo que cambió después", () => {
    const r = estado([editar()], [orden(contraste())], [editar("cuota.mjs", "cuota")])
    expect(limite(r)).toContain("cuota.mjs")
    expect(limite(r)).not.toContain("tarifa.mjs")
  })

  test("se recuerda una vez más solo si hay una comprobación nueva", () => {
    const r = enOrden(mal, falla, bien, orden(otra))
    const dadas = (contraste?: string) =>
      new Map([
        ["antes", { texto: "" }],
        ["precisar", { texto: "", contraste }],
      ] as const)
    expect(nota(r, dadas(r.contraste))).toBeUndefined()
    expect(nota(r, dadas("anterior"))?.tipo).toBe("repetir")
  })
})

describe("un fallo con objetos solo se da por superado si se repite de verdad", () => {
  const programa = (cuerpo: string) =>
    `import assert from 'node:assert'; import { turno } from './turno.mjs'; const cuadra = (n) => { let s = 0; for (let i = 0; i < n; i++) s += 2; return s }; ${cuerpo}`
  const barrido = (pares: string, uno = "[n, m]", dato = "{ horas: n, dias: [m] }", debe = "cuadra(n) + m") =>
    programa(
      `for (const ${uno} of ${pares}) { const debe = ${debe}; assert.equal(turno(${dato}, 1), debe) } for (let k = 0; k < 40; k++) for (const j of [1, 2, 5, 9]) assert.equal(turno(k, j), cuadra(k) * j)`,
    )
  const corre = (codigo: string, exit = 0) =>
    orden(
      `node --input-type=module -e "${codigo}"`,
      { exit },
      exit ? "AssertionError [ERR_ASSERTION]: distinto" : "bien",
    )
  const cambia = (cuenta: string) => editar("turno.mjs", "turno", cuenta)
  const tras = (codigo: string) =>
    estado(
      [cambia("a.horas * b / 3")],
      [corre(barrido("[[-1, 1], [9, 4]]"), 1)],
      [cambia("a.horas * b / 2")],
      [corre(codigo)],
    )

  test.each<[string, string]>([
    ["el mismo barrido", barrido("[[-1, 1], [9, 4]]")],
    ["más casos", barrido("[[-1, 1], [9, 4], [30, 2]]")],
    [
      "las mismas entradas con una constante",
      barrido("[[-1, 1], [9, 4]]")
        .replace("const debe", "const dias = [m]; const debe")
        .replace("dias: [m] }", "dias }"),
    ],
  ])("superado: %s", (_, codigo) => expect(tras(codigo)).toMatchObject({ fallo: false, estado: "suficiente" }))

  // Editar el código no dice que la primera cuenta estuviera mal: no se pide nada más, pero la persona se entera.
  test("más casos y otro valor esperado: queda la duda", () =>
    expect(tras(barrido("[[-1, 1], [9, 4], [30, 2]]", "[n, m]", undefined, "n * 2 + m"))).toMatchObject({
      fallo: false,
      estado: "por_confirmar",
      otra: "cambiado",
    }))

  test.each<[string, string]>([
    ["sin el caso que falló", barrido("[[9, 4], [30, 2]]")],
    ["con las posiciones cambiadas", barrido("[[-1, 1], [9, 4]]", "[m, n]")],
    ["con un hueco delante", barrido("[[-1, 1, 0], [9, 4, 0]]", "[, n, m]")],
    ["con otra cuenta en la entrada", barrido("[[-1, 1], [9, 4]]", "[n, m]", "{ horas: n + 1, dias: [m] }")],
    ["con otro campo", barrido("[[-1, 1], [9, 4]]", "[n, m]", "{ horas: m, dias: [n] }")],
    ["comparada consigo misma", barrido("[[-1, 1], [9, 4]]", "[n, m]", undefined, "turno({ horas: n, dias: [m] }, 1)")],
  ])("sigue pendiente: %s", (_, codigo) => expect(tras(codigo).fallo).toBe(true))

  test("el mismo objeto repetido no se supera con copias", () => {
    const repite = (a: string) =>
      programa(
        `${a} for (let k = 0; k < 40; k++) for (const j of [1, 2, 5, 9]) assert.equal(turno(k, j), cuadra(k) * j)`,
      )
    const viejo = repite("const x = [1]; assert.equal(turno(x, x), 0);")
    const con = (codigo: string) =>
      estado([cambia("a.horas * b / 3")], [corre(viejo, 1)], [cambia("a.horas * b / 2")], [corre(codigo)]).fallo
    expect(con(repite("assert.equal(turno([1], [1]), 0);"))).toBe(true)
    expect(con(repite("const y = [1]; assert.equal(turno(y, y), 0);"))).toBe(false)
  })

  // Sigue mal tras el cambio: solo pasa porque la primera llamada ya vació la lista de otra forma.
  const barre = "for (let i = 0; i < 40; i++) for (const j of [1, 2, 5, 9]) assert.equal(turno(i, j), i * j)"
  test.each<[string, string, string]>([
    [
      "las mismas líneas en otro orden",
      "const a = [2, 1]\nassert.equal(turno(a, 1), true)\nassert.equal(turno(a, 2), true)",
      "const a = [2, 1]\nassert.equal(turno(a, 2), true)\nassert.equal(turno(a, 1), true)",
    ],
    [
      "una consulta repetida que se quita",
      "const a = [2, 1]\nfor (const x of [2, 2]) assert.equal(turno(a, x), true)",
      "const a = [2, 1]\nfor (const x of [2]) assert.equal(turno(a, x), true)",
    ],
  ])("un objeto que la función vacía, sigue pendiente: %s", (_, viejo, nuevo) => {
    const con = (codigo: string) =>
      estado(
        [cambia("a.shift() === b / 3")],
        [corre(programa(`${viejo}\n${barre}`), 1)],
        [cambia("a.shift() === b / 2")],
        [corre(programa(`${codigo}\n${barre}`))],
      )
    expect(con(nuevo)).toMatchObject({ fallo: true })
    expect(con(viejo)).toMatchObject({ fallo: false })
  })

  test("lo mismo en Python", () => {
    const cuerpo = (lineas: string) =>
      `from turno import turno\na = [2, 1]\n${lineas}\nfor i in range(40):\n    for j in [1, 2, 5, 9]:\n        assert turno(i, j) == i * j`
    const lanza = (lineas: string, exit = 0) =>
      orden(`python3 - <<'EOF'\n${cuerpo(lineas)}\nEOF`, { exit }, exit ? "AssertionError" : "bien")
    const cambio = (cuenta: string): Hecho => ({
      tool: "edit",
      input: { filePath: "/p/turno.py" },
      metadata: { diff: `@@ -1,2 +1,2 @@\n def turno(a, b):\n-    return a\n+    return ${cuenta}\n` },
    })
    const con = (viejo: string, nuevo: string) =>
      estado([cambio("a.pop(0) == b / 3")], [lanza(viejo, 1)], [cambio("a.pop(0) == b / 2")], [lanza(nuevo)]).fallo
    const [uno, dos] = ["assert turno(a, 1) == True", "assert turno(a, 2) == True"]
    expect(con(`${uno}\n${dos}`, `${dos}\n${uno}`)).toBe(true)
    expect(con(`${dos}\n${dos}`, dos)).toBe(true)
    expect(con(`${dos}\n${uno}`, `${dos}\n${uno}`)).toBe(false)
  })
})

describe("un archivo que compara algo y cuya última lógica nadie pudo ejecutar", () => {
  const GUARDA = (cuenta: string) =>
    `import { tarifa } from './tarifa.mjs'\nexport const cobro = (a, p) => {\n  if (p < 0) process.exit(1)\n  return ${cuenta}\n}\n`
  const probado = [[editar()], [escribir("rango.mjs", RANGO)], [orden("node rango.mjs")]]

  test("calcular en una variable no convierte el segundo archivo en una prueba del primero", () => {
    const alta = escribir(
      "resumen.mjs",
      "import { tarifa } from './tarifa.mjs'\nexport function resumen(x, p) {\n  assert.ok(p > 0)\n  const coste = tarifa(x, 3) * p\n  return coste\n}",
    )
    const r = estado(...probado, [{ ...alta, metadata: { exists: true } }], [orden("node rango.mjs")])
    expect(r.archivos).toContain("resumen.mjs")
    expect(ComprobacionCambio.siguiente(r, new Set())).toBe("pedir")
  })

  test("una aserción de entrada no verifica la función exportada que ni siquiera arrancó", () => {
    const exportada = GUARDA("tarifa(a, 3) * * p").replace("if (p < 0) process.exit(1)", "assert.ok(p >= 0)")
    const intento = orden("node cobro.mjs", { exit: 1 }, "SyntaxError: Unexpected token '*'")
    const r = estado(...probado, [escribir("cobro.mjs", exportada)], [intento])
    expect(r).toMatchObject({ estado: "insuficiente", motivo: "arranque", archivos: ["cobro.mjs"] })
  })

  test("la revisión de guiones omitidos espera al cierre y conserva los fallos al leer parches", () => {
    const h = historia(...probado, [escribir("cobro.mjs", GUARDA("tarifa(a, 3) * p / 2"))])
    expect(ComprobacionCambio.resumir(h, undefined, undefined, "paso").sinLanzar).toBeUndefined()
    const cierre = ComprobacionCambio.resumir(h)
    expect(cierre.sinLanzar).toBe(true)
    const fallo = estado([editar()], [escribir("rango.mjs", RANGO)], [orden("node rango.mjs", { exit: 1 })])
    expect(fallo.fallo).toBe(true)
    expect(ComprobacionCambio.alLeer(cierre, fallo)).toBe(fallo)
  })

  test("un parche sin cambio lógico libera solo el archivo al que corresponde", () => {
    const uno = escribir("cobro.mjs", GUARDA("tarifa(a, 3) * p / 2"))
    const dos = escribir("abono.mjs", GUARDA("tarifa(a, 2) * p / 5"))
    const r = estado(...probado, [uno], [dos])
    expect(r.archivos).toEqual(["cobro.mjs", "abono.mjs"])
    expect(ComprobacionCambio.alLeer(r, { ...r, sinLanzar: false, rutas: ["/p/abono.mjs"] })).toMatchObject({
      archivos: ["abono.mjs"],
      rutas: ["/p/abono.mjs"],
      editados: ["abono.mjs"],
      sinLanzar: true,
    })
  })

  test("se pide, estuviera ya en el proyecto o sea nuevo", () => {
    for (const exists of [true, false]) {
      const r = estado(...probado, [{ ...escribir("cobro.mjs", GUARDA("tarifa(a, 3) * p / 2")), metadata: { exists } }])
      expect(r).toMatchObject({ estado: "anterior", archivos: ["cobro.mjs"], nivel: "calculo", sinLanzar: true })
      expect(ComprobacionCambio.siguiente(r, new Set())).toBe("pedir")
      expect(ComprobacionCambio.texto("pedir", r)).toContain("Si ese archivo es la propia comprobación")
      expect(ComprobacionCambio.limite(r)).toContain("no consta que se ejecutara la última versión de `cobro.mjs`")
    }
  })
  test("también si es una comprobación reforzada después de lanzarla", () => {
    expect(estado(...probado, [escribir("rango.mjs", RANGO.replace("i < 99", "i < 2 * 99"))])).toMatchObject({
      estado: "anterior",
      archivos: ["rango.mjs"],
    })
  })
  test("y si no hay ningún otro cambio de código", () => {
    const r = estado(
      [
        escribir(
          "tarifa.mjs",
          "// lo usa cobro\nexport const tarifa = (a, b) => {\n  if (!b) process.exit(1)\n  return a * b / 3\n}\n",
        ),
      ],
      [escribir("cobro.mjs", GUARDA("tarifa(a, 3) * p"))],
    )
    expect(r).toMatchObject({ estado: "ninguna", archivos: ["tarifa.mjs", "cobro.mjs"], sinLanzar: true })
  })
  test("mirar o seguir escribiendo no es ejecutarlo", () => {
    const cobro = escribir("cobro.mjs", GUARDA("tarifa(a, 3) * p / 2"))
    const lee: Hecho = { tool: "read", input: { filePath: "/p/cobro.mjs" } }
    expect(estado(...probado, [cobro], [orden("git diff && cat cobro.mjs")], [lee]).sinLanzar).toBe(true)
  })
  test("si algo pudo ejecutarlo no se afirma nada", () => {
    const cobro = escribir("cobro.mjs", GUARDA("tarifa(a, 3) * p / 2"))
    const otras: Hecho[] = [
      orden("node cobro.mjs"),
      orden("npm run -s revisa"),
      orden("for f in *.mjs; do node $f; done"),
      orden("rm cobro.mjs"),
      { tool: "task", input: { prompt: "revisa" } },
      { tool: "shell_wait", input: { shell_id: "s1" }, metadata: { exit: 0 } },
    ]
    for (const otra of otras) expect(estado(...probado, [cobro], [otra]).estado).toBe("suficiente")
    // Una vigilancia en segundo plano lo vuelve a lanzar sola.
    const vigila = orden("node --watch cobro.mjs", { running: true, shellId: "s1" })
    expect(estado([vigila], ...probado, [cobro]).estado).toBe("suficiente")
  })
  describe("si después corrió otra cosa", () => {
    const nuevo = (archivo: string, contenido: string): Hecho => ({
      ...escribir(archivo, contenido),
      metadata: { exists: false },
    })
    const cobro = nuevo("cobro.mjs", GUARDA("tarifa(a, 3) * p / 2"))
    const rango = nuevo("rango.mjs", RANGO)
    const corre = orden("node rango.mjs")

    test("se pide si era nuevo y nada de lo que corrió podía cargarlo", () => {
      const casos = [
        estado([editar()], [cobro], [rango], [corre]),
        estado([editar()], [cobro], [rango], [orden("cd /p && node ./rango.mjs")]),
        estado([editar()], [cobro], [nuevo("LEEME.md", "Usa cobro.mjs")], [rango], [corre]),
        estado(
          [editar()],
          [rango],
          [cobro],
          [orden("node rango.mjs && node cobro.mjs")],
          [{ ...escribir("cobro.mjs", GUARDA("tarifa(a, 3) * p / 5")), metadata: { exists: true } }],
          [corre],
        ),
      ]
      for (const r of casos) expect(r).toMatchObject({ archivos: ["cobro.mjs"], sinLanzar: true })
    })
    test("no, si ya existía o pudo cargarlo", () => {
      const ayuda = nuevo("rango.mjs", "import { cobro } from './cobro.mjs'\nconsole.log(cobro(1, 2))\n" + RANGO)
      const busca = nuevo(
        "rango.mjs",
        "import { readdirSync } from 'node:fs'\nfor (const f of readdirSync('.')) console.log(f)\n" + RANGO,
      )
      const casos = [
        estado([editar()], [escribir("cobro.mjs", GUARDA("tarifa(a, 3) * p / 2"))], [rango], [corre]),
        estado([editar()], [cobro], [ayuda], [corre]),
        estado([editar()], [cobro], [busca], [corre]),
        estado(
          [editar()],
          [cobro],
          [rango],
          [nuevo("package.json", '{"scripts":{"x":"node cobro.mjs"}}')],
          [corre],
          [orden("npm run x")],
        ),
        ...["npm run x", "node todo.mjs", "node $GUION", "for f in *.mjs; do node $f; done", "make", "node --test"].map(
          (o) => estado([editar()], [cobro], [rango], [corre], [orden(o)]),
        ),
      ]
      for (const r of casos) expect(r.sinLanzar).toBeUndefined()
    })
  })
  test("cambiar solo comentarios o formato no cuenta", () => {
    expect(
      estado(...probado, [escribir("rango.mjs", "// tarifas\n" + RANGO.replace("(i, 3)", "( i, 3 )"))]).estado,
    ).toBe("suficiente")
  })
  test("no se anota al escribirla: lo normal es lanzarla después", () => {
    const r = estado(...probado, [escribir("cobro.mjs", GUARDA("tarifa(a, 3) * p / 2"))])
    expect(ComprobacionCambio.nota(r, new Set())).toEqual(ComprobacionCambio.nota(estado(...probado), new Set()))
    expect(ComprobacionCambio.nota(r, new Set(["ampliar"] as const))).toBeUndefined()
  })
  test("solo se leen los parches de ese archivo, y mandan si no cambió su lógica", () => {
    const r = estado(...probado, [escribir("cobro.mjs", GUARDA("tarifa(a, 3) * p / 2"))])
    expect(ComprobacionCambio.porConfirmar(r, [{ archivo: "/p/rango.mjs" }, { archivo: "/p/cobro.mjs" }])).toEqual([
      { archivo: "/p/cobro.mjs" },
    ])
    const bien = estado(...probado)
    expect(ComprobacionCambio.alLeer(r, bien)).toBe(bien)
    expect(ComprobacionCambio.alLeer(r, { ...bien, estado: "ninguna" })).toBe(r)
  })
})

describe("un verificador nuevo que calcula el valor esperado en una función con guarda", () => {
  const cambio: Hecho = {
    ...editar("tarifa.py"),
    metadata: { diff: "@@ -1,2 +1,2 @@\n def tarifa(a, b):\n-    return a\n+    return a * b // 3\n" },
  }
  const nuevo = (archivo: string, codigo: string): Hecho => ({
    ...escribir(archivo, codigo),
    metadata: { exists: false },
  })
  const VARIABLE = "    total = sum(a for _ in range(b)) // 3\n    return total\n"
  const DIRECTO = "    return sum(a for _ in range(b)) // 3\n"
  const AYUDANTE = (retorno: string) => `def esperado(a, b):\n    assert b > 0\n${retorno}`
  const RECORRE = (nombre: string, compara = "assert tarifa(a, b) == esperado(a, b)") =>
    `def ${nombre}():\n    for a in range(60):\n        for b in range(1, 20):\n            ${compara}\n`
  const IMPORTA = "from tarifa import tarifa\n"
  const PRUEBA = IMPORTA + AYUDANTE(VARIABLE) + RECORRE("test_tarifa")
  const GUION = IMPORTA + AYUDANTE(VARIABLE) + RECORRE("revisar") + 'if __name__ == "__main__":\n    revisar()\n'
  const PYTEST = "python3 -m pytest -q revisar.py"
  const probar = (codigo: string, ...ordenes: Hecho[]) =>
    estado([cambio], [nuevo("revisar.py", codigo)], ...ordenes.map((o) => [o]))
  const pasa = (command = PYTEST) => orden(command, {}, "1 passed in 0.01s")
  /** El archivo sigue contando como lógica sin comprobar y se pide comprobarla. */
  const avisa = (r: ComprobacionCambio.Resultado) => avisaDe(r, "revisar.py")
  const avisaDe = (r: ComprobacionCambio.Resultado, archivo: string) => {
    expect(r.estado).not.toBe("suficiente")
    expect(r.archivos).toContain(archivo)
    expect(ComprobacionCambio.siguiente(r, new Set())).not.toBeUndefined()
  }

  test("ambos retornos valen con pytest, con una llamada al final y con el nombre de siempre", () => {
    for (const retorno of [VARIABLE, DIRECTO]) {
      const prueba = PRUEBA.replace(VARIABLE, retorno)
      const guion = GUION.replace(VARIABLE, retorno)
      const suelta = guion.replace('if __name__ == "__main__":\n    revisar()', 'revisar()\nprint("bien")')
      const casos = [
        [prueba, pasa()],
        [prueba, pasa(`cd /p && ${PYTEST} --tb=short 2>&1`)],
        [guion, orden("python3 revisar.py")],
        [suelta, orden("python3 revisar.py", {}, "bien")],
      ] as const
      for (const [codigo, corre] of casos)
        expect(probar(codigo, corre)).toMatchObject({ estado: "suficiente", archivos: ["tarifa.py"] })
      expect(estado([cambio], [nuevo("test_tarifa.py", prueba)], [pasa("pytest -q test_tarifa.py")]).estado).toBe(
        "suficiente",
      )
    }
  })

  test("escrituras previas de la shell sobre el auxiliar de Python mantienen el aviso", () => {
    avisa(probar(GUION, orden(": >revisar.py; python3 revisar.py")))
    avisa(probar(GUION, orden("cp /dev/null revisar.py"), orden("python3 revisar.py")))
    expect(probar(GUION, orden("cp revisar.py copia.py"), orden("python3 revisar.py")).estado).toBe("suficiente")
  })

  test("también si guarda los dos valores o recorre una lista de casos", () => {
    const guardados = PRUEBA.replace(
      "assert tarifa(a, b) == esperado(a, b)",
      'visto = tarifa(a, b)\n            debido = esperado(a, b)\n            assert visto == debido, (a, b, "difiere")',
    )
    const lista = `${IMPORTA}CASOS = [(1, 2), (5, 3), (7, 4), (9, 1), (10, 7), (11, 5), (20, 3), (33, 2), (41, 8)]\n${AYUDANTE(VARIABLE)}def test_tarifa():\n    for a, b in CASOS:\n        assert tarifa(a, b) == esperado(a, b)\n`
    for (const codigo of [guardados, lista]) expect(probar(codigo, pasa()).archivos).toEqual(["tarifa.py"])
  })

  test("un fallo anterior del mismo verificador se resuelve al corregir y repetir", () => {
    const falla = orden(PYTEST, { exit: 1 }, "E   AssertionError: assert 1 == 2\n1 failed")
    const alta = nuevo("revisar.py", PRUEBA)
    expect(estado([cambio], [alta], [falla], [cambio], [pasa()])).toMatchObject({ estado: "suficiente", fallo: false })
    expect(estado([cambio], [alta], [pasa()], [cambio]).estado).toBe("anterior")
    expect(estado([cambio], [alta], [pasa()], [cambio], [falla]).fallo).toBe(true)
  })

  test("sin una ejecución que alcance la comparación se conserva el aviso", () => {
    // Definir la función no la ejecuta.
    avisa(probar(PRUEBA, orden("python3 revisar.py")))
    avisa(probar(PRUEBA, orden("python3 revisar.py", {}, "1 passed")))
    // pytest no recoge «revisar» ni entra en el bloque principal.
    avisa(probar(GUION, pasa()))
    // Una de las dos comparaciones no corre.
    avisa(probar(PRUEBA + RECORRE("otra"), pasa()))
    // Nunca ejecutado, o solo antes de escribirlo.
    avisa(probar(PRUEBA))
    avisa(estado([cambio], [pasa()], [nuevo("revisar.py", PRUEBA)]))
    // pytest sin la ruta no lo recoge por su nombre.
    avisa(probar(PRUEBA, pasa("python3 -m pytest -q")))
  })

  test("si falla, o su fallo no se vería, se conserva el aviso", () => {
    avisa(probar(PRUEBA, orden(PYTEST, { exit: 1 }, "E   AssertionError\n1 failed")))
    for (const o of [
      `${PYTEST} || true`,
      `${PYTEST}; echo listo`,
      `${PYTEST} | tail -3`,
      `python3 -O -m pytest -q revisar.py`,
      `PYTEST_ADDOPTS=--co ${PYTEST}`,
      `${PYTEST} --co`,
      `${PYTEST} -k otra`,
      `${PYTEST}::test_otra`,
    ])
      avisa(probar(PRUEBA, pasa(o)))
    avisa(probar(PRUEBA, orden(PYTEST, {}, "1 skipped in 0.01s")))
    avisa(probar(PRUEBA, orden(PYTEST, { truncated: true }, "1 passed")))
  })

  test("una comparación irrelevante no acredita el archivo", () => {
    for (const compara of [
      "assert esperado(a, b) == esperado(a, b)",
      "assert tarifa(a, b) == tarifa(a, b)",
      "assert esperado(a, b) == sum(a for _ in range(b)) // 3",
      "assert tarifa(a, b) is not None",
      "assert (tarifa(a, b) == esperado(a, b), 'nunca falla')",
      "assert tarifa(a, b) == esperado(a, b) or True",
      "assert tarifa(a, b) == esperado(a, 3)",
      "assert tarifa(a, b) == esperado(a, b) + 0 * tarifa(a, b)",
      "visto = tarifa(a, b)\n            assert visto == visto",
      "if a > 100: assert tarifa(a, b) == esperado(a, b)",
    ])
      avisa(probar(IMPORTA + AYUDANTE(VARIABLE) + RECORRE("test_tarifa", compara), pasa()))
    avisa(probar(PRUEBA.replace("range(60)", "range(0)"), pasa()))
    avisa(probar(PRUEBA.replace("    for a in", "    return\n    for a in"), pasa()))
  })

  test("el valor esperado no puede salir del producto ni sustituirlo", () => {
    avisa(probar(PRUEBA.replace("sum(a for _ in range(b)) // 3", "tarifa(a, b) * 1"), pasa()))
    avisa(probar(PRUEBA.replace(IMPORTA, `${IMPORTA}from copia import tarifa\n`), pasa()))
    avisa(probar(PRUEBA.replace(IMPORTA, `${IMPORTA}def tarifa(a, b):\n    return a * b // 3\n`), pasa()))
    avisa(probar(PRUEBA.replace("    assert b > 0", "    assert b > 0\n    exit(0)"), pasa()))
    avisa(
      probar(
        PRUEBA.replace(IMPORTA, `${IMPORTA}import os.path\n`).replace("total = ", "os._exit(0)\n    total = "),
        pasa(),
      ),
    )
  })

  test("repetir el cálculo del producto no vale con ningún nombre de archivo", () => {
    const con = (cuenta: string) => PRUEBA.replace("sum(a for _ in range(b)) // 3", cuenta)
    for (const cuenta of ["a * b // 3", "b * a // 3", "(a * b) // 3", "a*b//3"]) {
      const revisar = probar(con(cuenta), pasa())
      avisa(revisar)
      const otra = estado([cambio], [nuevo("test_tarifa.py", con(cuenta))], [pasa("pytest -q test_tarifa.py")])
      expect(otra).toMatchObject({ estado: "insuficiente", motivo: "copia" })
      expect(ComprobacionCambio.siguiente(otra, new Set())).toBe("pedir")
    }
    // También repartida en variables, con otra división o escrita al comparar.
    avisa(probar(con("a * b\n    total = total // 3"), pasa()))
    avisa(probar(con("int(a * b / 3)"), pasa()))
    const partida = estado(
      [cambio],
      [nuevo("test_tarifa.py", con("a * b\n    total = total // 3"))],
      [pasa("pytest -q test_tarifa.py")],
    )
    expect(partida).toMatchObject({ estado: "insuficiente", motivo: "copia" })
    // La suma independiente vale con los dos nombres.
    expect(probar(PRUEBA, pasa())).toMatchObject({ estado: "suficiente", archivos: ["tarifa.py"] })
    expect(estado([cambio], [nuevo("test_tarifa.py", PRUEBA)], [pasa("pytest -q test_tarifa.py")])).toMatchObject({
      estado: "suficiente",
      archivos: ["tarifa.py"],
    })
  })

  test("otra lógica en el archivo, o usarlo desde fuera, conserva el aviso", () => {
    avisa(probar(`${PRUEBA}def rebaja(a, b):\n    assert b > 0\n    neto = a * b // 7\n    return neto\n`, pasa()))
    avisa(probar(`${PRUEBA}class Cobro:\n    pass\n`, pasa()))
    const alta = nuevo("revisar.py", PRUEBA)
    const usa = nuevo("cobro.py", "from revisar import esperado\ndef cobro(a, b):\n    return esperado(a, b) * 2\n")
    avisa(estado([cambio], [alta], [usa], [pasa()]))
    avisa(probar(PRUEBA, pasa(), orden('python3 -c "from revisar import esperado; print(esperado(3, 4))"', {}, "4")))
    // Si ya existía, no se sabe quién lo usa.
    avisa(estado([cambio], [{ ...alta, metadata: { exists: true } }], [pasa()]))
    avisa(estado([cambio], [nuevo("conftest.py", "collect_ignore = []\n")], [alta], [pasa()]))
  })

  test("un producto nuevo con guarda y retorno de una variable sigue pendiente", () => {
    const cotizador = nuevo(
      "cotizador.py",
      `${IMPORTA}def cotizar(a, b):\n    assert b > 0\n    total = tarifa(a, b) * 2 // 5\n    return total\n`,
    )
    const r = estado([cambio], [nuevo("revisar.py", PRUEBA)], [cotizador], [pasa()], [orden("python3 cotizador.py")])
    expect(r.estado).not.toBe("suficiente")
    expect(r.archivos).toContain("cotizador.py")
    expect(r.archivos).not.toContain("revisar.py")
  })

  describe("en JavaScript, auxiliares privados y exportados", () => {
    const REDUCE = "Array(b).fill(a).reduce((x, y) => x + y, 0) / 3"
    const SUMA = "function suma(a, b) {\n  let s = 0\n  for (let i = 0; i < b; i++) s += a\n  return s\n}\n"
    const con = (exporta: string, cuenta: string, aparte = "") =>
      estado(
        [editar()],
        [
          nuevo(
            "revisar.mjs",
            `import assert from 'node:assert/strict'\nimport { tarifa } from './tarifa.mjs'\n${exporta}function esperado(a, b) {\n  assert.ok(b > 0)\n  const total = ${cuenta}\n  return total\n}\n${aparte}for (let a = 0; a < 60; a++) for (let b = 1; b < 20; b++) assert.equal(tarifa(a, b), esperado(a, b))\n`,
          ),
        ],
        [orden("node revisar.mjs")],
      )

    test("un auxiliar privado vale de las dos formas", () => {
      for (const r of [con("", REDUCE), con("", "suma(a, b) / 3", SUMA)])
        expect(r).toMatchObject({ estado: "suficiente", archivos: ["tarifa.mjs"] })
    })

    test("exportado y con una llamada, conserva el aviso", () =>
      avisaDe(con("export ", "suma(a, b) / 3", SUMA), "revisar.mjs"))

    test("exportado y con una flecha en la llamada, conserva el aviso del cálculo exterior", () =>
      avisaDe(con("export ", REDUCE), "revisar.mjs"))
  })
})
