import { EstadoGuion } from "./shell/estado-guion"
import { Schema } from "effect"
import * as path from "path"
import { Effect } from "effect"
import * as Tool from "./tool"
import { LSP } from "@/lsp/lsp"
import { createTwoFilesPatch } from "diff"
import DESCRIPTION from "./write.txt"
import DESCRIPTION_CORTA from "./write-corto.txt"
import { recorteActivo } from "./ahorro-tokens"
import { EventV2Bridge } from "@/event-v2-bridge"
import { FileSystem } from "@opencode-ai/core/filesystem"
import { Watcher } from "@opencode-ai/core/filesystem/watcher"
import { Format } from "../format"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { InstanceState } from "@/effect/instance-state"
import { trimDiff } from "./edit"
import { assertExternalDirectoryEffect } from "./external-directory"
import * as Bom from "@/util/bom"

const MAX_PROJECT_DIAGNOSTICS_FILES = 5

const contarLineas = (texto: string) => (texto ? texto.split("\n").length - (texto.endsWith("\n") ? 1 : 0) : 0)

export const Parameters = Schema.Struct({
  content: Schema.String.annotate({ description: "The content to write to the file" }),
  filePath: Schema.String.annotate({
    description: "The absolute path to the file to write (must be absolute, not relative)",
  }),
})

export const WriteTool = Tool.define(
  "write",
  Effect.gen(function* () {
    const lsp = yield* LSP.Service
    const fs = yield* FSUtil.Service
    const events = yield* EventV2Bridge.Service
    const format = yield* Format.Service

    return {
      description: recorteActivo("herramientas") ? DESCRIPTION_CORTA : DESCRIPTION,
      parameters: Parameters,
      execute: (params: { content: string; filePath: string }, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const instance = yield* InstanceState.context
          // Lazunox (lazunox.15): SIEMPRE se normaliza (resolve), también la ruta absoluta: el permiso se calcula con `path.relative`, que
          // aplica `..` sobre el texto; si se escribiera la ruta cruda, `<proyecto>/s/../config` con `s -> .git/hooks` pediría permiso
          // para `config` y el sistema escribiría `.git/config`.
          const filepath = path.resolve(instance.directory, params.filePath)
          yield* assertExternalDirectoryEffect(ctx, filepath)

          const exists = yield* fs.existsSafe(filepath)
          const source = exists ? yield* Bom.readFile(fs, filepath) : { bom: false, text: "", utf16: false }
          const next = Bom.split(params.content)
          // Lazunox (7.8): no se escribe texto con U+FFFD que el archivo no tenía (señal de una lectura degradada).
          if (Bom.edicionSegura() && next.text.includes("\uFFFD") && !source.text.includes("\uFFFD")) {
            throw new Error(
              `El contenido nuevo trae el carácter de reemplazo U+FFFD (�), señal de que el texto se leyó con la codificación equivocada. ` +
                `No se escribió ${filepath}. Vuelve a leer el original y corrige el contenido, o usa un comando de shell que conserve la codificación.`,
            )
          }
          const desiredBom = source.bom || next.bom
          const contentOld = source.text
          const contentNew = next.text

          const diff = trimDiff(createTwoFilesPatch(filepath, filepath, contentOld, contentNew))
          yield* ctx.ask({
            permission: "edit",
            patterns: [path.relative(instance.worktree, filepath)],
            always: ["*"],
            metadata: {
              filepath,
              diff,
            },
          })

          yield* fs.writeWithDirs(filepath, Bom.salida(contentNew, desiredBom, source.utf16))
          let final = contentNew
          if ((yield* format.file(filepath)) && !source.utf16) {
            final = yield* Bom.syncFile(fs, filepath, desiredBom)
          }
          const selloGuion = yield* Effect.promise(() => EstadoGuion.trasEdicion(filepath, final))
          const sinCambios = exists && final === contentOld && desiredBom === source.bom
          yield* events.publish(FileSystem.Event.Edited, { file: filepath })
          yield* events.publish(Watcher.Event.Updated, {
            file: filepath,
            event: exists ? "change" : "add",
          })

          // Decir «actualizado» cuando el archivo queda igual hace que el modelo lo relea, crea que falló la escritura y la repita.
          let output = sinCambios
            ? `Nothing changed. The file already had exactly this content (${contarLineas(final)} lines), so writing it again has no effect. If you meant to change it, the content you sent does not include that change yet.`
            : exists
              ? "Wrote file successfully. Updated an existing file."
              : "Wrote file successfully. Created a new file; no existing file was overwritten."
          yield* lsp.touchFile(filepath, "document")
          const diagnostics = yield* lsp.diagnostics(filepath) // Lazunox (4B): con LAZUNOX_LSP=1 solo este archivo
          const normalizedFilepath = FSUtil.normalizePath(filepath)
          let projectDiagnosticsCount = 0
          for (const [file, issues] of Object.entries(diagnostics)) {
            const current = file === normalizedFilepath
            if (!current && projectDiagnosticsCount >= MAX_PROJECT_DIAGNOSTICS_FILES) continue
            const block = LSP.Diagnostic.report(current ? filepath : file, issues)
            if (!block) continue
            if (current) {
              output += `\n\nLSP errors detected in this file, please fix:\n${block}`
              continue
            }
            projectDiagnosticsCount++
            output += `\n\nLSP errors detected in other files:\n${block}`
          }

          return {
            title: path.relative(instance.worktree, filepath),
            metadata: {
              diagnostics,
              filepath,
              ...(selloGuion ? { selloGuion } : {}),
              exists: exists,
              ...(sinCambios ? { sinCambios: true } : {}),
            },
            output,
          }
        }).pipe(Effect.orDie),
    }
  }),
)
