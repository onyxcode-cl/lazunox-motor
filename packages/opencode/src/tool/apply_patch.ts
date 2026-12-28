import { EstadoGuion } from "./shell/estado-guion"
import * as path from "path"
import { Effect, Schema } from "effect"
import * as Tool from "./tool"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Watcher } from "@opencode-ai/core/filesystem/watcher"
import { InstanceState } from "@/effect/instance-state"
import { Patch } from "../patch"
import { createTwoFilesPatch, diffLines } from "diff"
import { assertExternalDirectoryEffect } from "./external-directory"
import { trimDiff } from "./edit"
import { LSP } from "@/lsp/lsp"
import { LecturasSesion } from "@/session/lecturas"
import { VerificadorEditado } from "@/session/verificador-editado"
import { FSUtil } from "@opencode-ai/core/fs-util"
import DESCRIPTION from "./apply_patch.txt"
import { FileSystem } from "@opencode-ai/core/filesystem"
import { Format } from "../format"
import * as Bom from "@/util/bom"

export const Parameters = Schema.Struct({
  patchText: Schema.String.annotate({ description: "The full patch text that describes all changes to be made" }),
})

export const ApplyPatchTool = Tool.define(
  "apply_patch",
  Effect.gen(function* () {
    const lsp = yield* LSP.Service
    const afs = yield* FSUtil.Service
    const format = yield* Format.Service
    const events = yield* EventV2Bridge.Service

    const run = Effect.fn("ApplyPatchTool.execute")(function* (
      params: Schema.Schema.Type<typeof Parameters>,
      ctx: Tool.Context,
    ) {
      if (!params.patchText) {
        return yield* Effect.fail(new Error("patchText is required"))
      }

      // Parse the patch to get hunks
      let hunks: Patch.Hunk[]
      try {
        const parseResult = Patch.parsePatch(params.patchText)
        hunks = parseResult.hunks
      } catch (error) {
        return yield* Effect.fail(new Error(`apply_patch verification failed: ${error}`))
      }

      if (hunks.length === 0) {
        const normalized = params.patchText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim()
        if (normalized === "*** Begin Patch\n*** End Patch") {
          return yield* Effect.fail(new Error("patch rejected: empty patch"))
        }
        return yield* Effect.fail(new Error("apply_patch verification failed: no hunks found"))
      }

      const instance = yield* InstanceState.context

      // Validate file paths and check permissions
      const fileChanges: Array<{
        filePath: string
        oldContent: string
        newContent: string
        type: "add" | "update" | "delete" | "move"
        movePath?: string
        diff: string
        additions: number
        deletions: number
        bom: boolean
        utf16?: boolean
        renameOnly?: boolean
      }> = []

      let totalDiff = ""

      for (const hunk of hunks) {
        const filePath = path.resolve(instance.directory, hunk.path)
        yield* assertExternalDirectoryEffect(ctx, filePath)

        switch (hunk.type) {
          case "add": {
            const oldContent = ""
            const newContent =
              hunk.contents.length === 0 || hunk.contents.endsWith("\n") ? hunk.contents : `${hunk.contents}\n`
            const next = Bom.split(newContent)
            const diff = trimDiff(createTwoFilesPatch(filePath, filePath, oldContent, next.text))

            let additions = 0
            let deletions = 0
            for (const change of diffLines(oldContent, next.text)) {
              if (change.added) additions += change.count || 0
              if (change.removed) deletions += change.count || 0
            }

            fileChanges.push({
              filePath,
              oldContent,
              newContent: next.text,
              type: "add",
              diff,
              additions,
              deletions,
              bom: next.bom,
            })

            totalDiff += diff + "\n"
            break
          }

          case "update": {
            // Check if file exists for update
            const stats = yield* afs.stat(filePath).pipe(Effect.catch(() => Effect.succeed(undefined)))
            if (!stats || stats.type === "Directory") {
              return yield* Effect.fail(
                new Error(`apply_patch verification failed: Failed to read file to update: ${filePath}`),
              )
            }

            const movePath = hunk.move_path ? path.resolve(instance.directory, hunk.move_path) : undefined
            yield* assertExternalDirectoryEffect(ctx, movePath)
            if (movePath) {
              yield* Patch.verifyMoveDestination(movePath).pipe(
                Effect.provideService(FSUtil.Service, afs),
                Effect.mapError((error) => new Error(`apply_patch verification failed: ${error.message}`)),
              )
            }

            // A pure move must never decode or rewrite the source (including binary files).
            if (movePath && hunk.chunks.length === 0) {
              fileChanges.push({
                filePath,
                movePath,
                oldContent: "",
                newContent: "",
                type: "move",
                diff: "",
                additions: 0,
                deletions: 0,
                bom: false,
                renameOnly: true,
              })
              break
            }

            const source = yield* Bom.readFile(afs, filePath)
            const oldContent = source.text
            let newContent = oldContent
            let bom = source.bom

            // Apply the update chunks to get new content
            try {
              const fileUpdate = Patch.deriveNewContentsFromChunks(
                filePath,
                hunk.chunks,
                Bom.join(source.text, source.bom),
              )
              newContent = fileUpdate.content
              bom = fileUpdate.bom
            } catch (error) {
              return yield* Effect.fail(new Error(`apply_patch verification failed: ${error}`))
            }

            const diff = trimDiff(createTwoFilesPatch(filePath, filePath, oldContent, newContent))

            let additions = 0
            let deletions = 0
            for (const change of diffLines(oldContent, newContent)) {
              if (change.added) additions += change.count || 0
              if (change.removed) deletions += change.count || 0
            }

            fileChanges.push({
              filePath,
              oldContent,
              newContent,
              type: hunk.move_path ? "move" : "update",
              movePath,
              diff,
              additions,
              deletions,
              bom,
              utf16: source.utf16,
            })

            totalDiff += diff + "\n"
            break
          }

          case "delete": {
            const source = yield* Bom.readFileLossy(afs, filePath).pipe(
              Effect.catch((error) =>
                Effect.fail(
                  new Error(
                    `apply_patch verification failed: ${error instanceof Error ? error.message : String(error)}`,
                  ),
                ),
              ),
            )
            const contentToDelete = source.text
            const deleteDiff = trimDiff(createTwoFilesPatch(filePath, filePath, contentToDelete, ""))

            const deletions = contentToDelete.split("\n").length

            fileChanges.push({
              filePath,
              oldContent: contentToDelete,
              newContent: "",
              type: "delete",
              diff: deleteDiff,
              additions: 0,
              deletions,
              bom: source.bom,
            })

            totalDiff += deleteDiff + "\n"
            break
          }
        }
      }

      // Build per-file metadata for UI rendering (used for both permission and result)
      const files = fileChanges.map((change) => ({
        filePath: change.filePath,
        relativePath: path.relative(instance.worktree, change.movePath ?? change.filePath).replaceAll("\\", "/"),
        type: change.type,
        patch: change.diff,
        additions: change.additions,
        deletions: change.deletions,
        ...(change.movePath ? { movePath: change.movePath } : {}),
      }))

      // Check permissions if needed
      // Lazunox (lazunox.15): también el DESTINO de «Move to»; si no, mover un archivo sobre opencode.json / .git/config / .mcp.json
      // evaluaba solo el origen y se saltaba la protección de rutas.
      const relativePaths = [
        ...new Set(
          fileChanges.flatMap((c) =>
            [c.filePath, ...(c.movePath ? [c.movePath] : [])].map((f) =>
              // En POSIX `\` es un carácter válido de un nombre: no se cambia (si no, el patrón apuntaba a otro archivo).
              path.sep === "\\"
                ? path.relative(instance.worktree, f).replaceAll("\\", "/")
                : path.relative(instance.worktree, f),
            ),
          ),
        ),
      ]
      yield* ctx.ask({
        permission: "edit",
        patterns: relativePaths,
        always: ["*"],
        metadata: {
          filepath: relativePaths.join(", "),
          diff: totalDiff,
          files,
        },
      })

      // Apply the changes
      const updates: Array<{ file: string; event: "add" | "change" | "unlink" }> = []
      // La vista previa del permiso permanece intacta. Las huellas solo existen tras escribir.
      const aplicados: Array<
        (typeof files)[number] & {
          selloGuion?: string
          creado?: string
          versiones?: ReturnType<typeof VerificadorEditado.versiones>
        }
      > = [...files]

      for (const [i, change] of fileChanges.entries()) {
        const edited = change.type === "delete" ? undefined : (change.movePath ?? change.filePath)
        let creado = false
        switch (change.type) {
          case "add": {
            const contenido = Bom.join(change.newContent, change.bom)
            if (VerificadorEditado.esGuion(change.newContent)) {
              // Add File también sobrescribe. Solo una creación exclusiva acredita un archivo nuevo.
              const alta = afs.writeFileString(change.filePath, contenido, { flag: "wx" }).pipe(
                Effect.as(true),
                Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.succeed(false)),
              )
              creado = yield* alta.pipe(
                Effect.catchReason("PlatformError", "NotFound", () =>
                  afs.ensureDir(path.dirname(change.filePath)).pipe(Effect.andThen(alta)),
                ),
              )
            }
            if (!creado) yield* afs.writeWithDirs(change.filePath, contenido)
            updates.push({ file: change.filePath, event: "add" })
            break
          }

          case "update":
            yield* afs.writeWithDirs(change.filePath, Bom.salida(change.newContent, change.bom, change.utf16))
            updates.push({ file: change.filePath, event: "change" })
            break

          case "move":
            if (change.movePath) {
              if (change.renameOnly) {
                yield* Patch.moveFile(change.filePath, change.movePath).pipe(Effect.provideService(FSUtil.Service, afs))
                updates.push({ file: change.filePath, event: "unlink" })
                updates.push({ file: change.movePath, event: "add" })
                break
              }
              // Create parent directories (recursive: true is safe on existing/root dirs)

              yield* afs.writeWithDirs(change.movePath!, Bom.salida(change.newContent, change.bom, change.utf16))
              yield* afs.remove(change.filePath)
              updates.push({ file: change.filePath, event: "unlink" })
              updates.push({ file: change.movePath, event: "add" })
            }
            break

          case "delete":
            yield* afs.remove(change.filePath)
            updates.push({ file: change.filePath, event: "unlink" })
            break
        }

        if (edited) {
          let final: string | undefined = change.newContent
          if (!change.renameOnly && (yield* format.file(edited))) {
            final = change.utf16 ? undefined : yield* Bom.syncFile(afs, edited, change.bom)
          }
          if (final !== undefined && change.type === "update") {
            const versiones = VerificadorEditado.versiones(change.oldContent, final)
            if (versiones) aplicados[i] = { ...files[i]!, versiones }
          }
          if (final !== undefined && creado && VerificadorEditado.esGuion(final)) {
            aplicados[i] = { ...files[i]!, creado: LecturasSesion.hash(final.replaceAll("\r\n", "\n")) }
          }
          if (final !== undefined && !change.renameOnly) {
            const contenido = final
            const selloGuion = yield* Effect.promise(() => EstadoGuion.trasEdicion(edited, contenido))
            if (selloGuion) aplicados[i] = { ...aplicados[i]!, selloGuion }
          }
          yield* events.publish(FileSystem.Event.Edited, { file: edited })
        }
      }

      // Publish file change events
      for (const update of updates) {
        yield* events.publish(Watcher.Event.Updated, update)
      }

      // Notify LSP of file changes and collect diagnostics
      for (const change of fileChanges) {
        if (change.type === "delete") continue
        const target = change.movePath ?? change.filePath
        yield* lsp.touchFile(target, "document")
      }
      const diagnostics = yield* lsp.diagnostics()

      // Generate output summary
      const summaryLines = fileChanges.map((change) => {
        if (change.type === "add") {
          return `A ${path.relative(instance.worktree, change.filePath).replaceAll("\\", "/")}`
        }
        if (change.type === "delete") {
          return `D ${path.relative(instance.worktree, change.filePath).replaceAll("\\", "/")}`
        }
        const target = path.relative(instance.worktree, change.movePath ?? change.filePath).replaceAll("\\", "/")
        if (change.renameOnly) {
          return `M ${target} (renombrado de ${path.relative(instance.worktree, change.filePath).replaceAll("\\", "/")} a ${target}, sin cambios de contenido)`
        }
        return `M ${target}`
      })
      let output = `Success. Updated the following files:\n${summaryLines.join("\n")}`

      for (const change of fileChanges) {
        if (change.type === "delete") continue
        const target = change.movePath ?? change.filePath
        const block = LSP.Diagnostic.report(target, diagnostics[FSUtil.normalizePath(target)] ?? [])
        if (!block) continue
        const rel = path.relative(instance.worktree, target).replaceAll("\\", "/")
        output += `\n\nLSP errors detected in ${rel}, please fix:\n${block}`
      }

      return {
        title: output,
        metadata: {
          diff: totalDiff,
          files: aplicados,
          diagnostics,
        },
        output,
      }
    })

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        run(params, ctx).pipe(Effect.orDie),
    }
  }),
)
