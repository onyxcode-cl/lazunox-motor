// Importar una conversación que se corta a la mitad no puede dejar un pedido detenido sin su marca: volvería a ser un pedido normal.
import { Database } from "bun:sqlite"
import { expect } from "bun:test"
import { Effect } from "effect"
import path from "node:path"
import { Detenido } from "../../src/session/detenido"
import { cliIt } from "../lib/cli-process"

const sessionID = "ses_importada00000000000000"
const parte = (id: string, messageID: string, p: object) => ({ id: `prt_${id}`, messageID, sessionID, ...p })
const mensaje = (id: string, parts: object[]) => ({
  info: {
    id,
    sessionID,
    role: "user",
    time: { created: 1 },
    agent: "build",
    model: { providerID: "test", modelID: "test-model" },
  },
  parts,
})
const conversacion = (rota: boolean) => ({
  info: {
    id: sessionID,
    slug: "importada",
    projectID: "global",
    directory: "/",
    title: "Prueba",
    version: "1",
    time: { created: 1, updated: 1 },
  },
  messages: [
    mensaje("msg_1", [parte("1", "msg_1", { type: "text", text: "REGLA-PREVIA" })]),
    mensaje("msg_2", [
      parte("2", "msg_2", { type: "text", text: "Haz ORDEN-ALFA" }),
      ...(rota ? [parte("3", "msg_2", { type: "inventada" })] : []),
      parte("4", "msg_2", Detenido.marca({ tipo: "pedido" } as never)),
    ]),
  ],
})

cliIt.live(
  "una importación cortada no deja a la vista lo detenido, y se puede repetir",
  ({ home, opencode }) =>
    Effect.gen(function* () {
      const base = path.join(home, "importar.db")
      const importar = Effect.fnUntraced(function* (rota: boolean) {
        const archivo = path.join(home, "conversacion.json")
        yield* Effect.promise(() => Bun.write(archivo, JSON.stringify(conversacion(rota))))
        const r = yield* opencode.spawn(["import", archivo], { env: { OPENCODE_DB: base } })
        const db = new Database(base, { readonly: true })
        const filas = db.query("select data from part order by id").all() as { data: string }[]
        db.close()
        return { r, partes: filas.map((f) => JSON.parse(f.data)) }
      })
      const cortada = yield* importar(true)
      expect(cortada.r.exitCode).not.toBe(0)
      expect(cortada.partes).toEqual([{ type: "text", text: "REGLA-PREVIA" }])

      const entera = yield* importar(false)
      opencode.expectExit(entera.r, 0)
      expect(entera.partes).toHaveLength(3)
      expect(entera.partes.filter((p) => p.type === "text").map((p) => p.text)).not.toContain("Haz ORDEN-ALFA")
    }),
  60_000,
)
