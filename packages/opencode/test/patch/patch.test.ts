import { describe, test, expect, beforeEach, afterEach } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Effect, Exit } from "effect"
import { systemError } from "effect/PlatformError"
import * as fs from "fs/promises"
import * as path from "path"
import { tmpdir } from "os"
import { Patch } from "../../src/patch"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(FSUtil.node))

describe("Patch namespace", () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(tmpdir(), "patch-test-"))
  })

  afterEach(async () => {
    // Clean up temp directory
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  describe("parsePatch", () => {
    test("should parse simple add file patch", () => {
      const patchText = `*** Begin Patch
*** Add File: test.txt
+Hello World
*** End Patch`

      const result = Patch.parsePatch(patchText)
      expect(result.hunks).toHaveLength(1)
      expect(result.hunks[0]).toEqual({
        type: "add",
        path: "test.txt",
        contents: "Hello World",
      })
    })

    test("should parse delete file patch", () => {
      const patchText = `*** Begin Patch
*** Delete File: old.txt
*** End Patch`

      const result = Patch.parsePatch(patchText)
      expect(result.hunks).toHaveLength(1)
      const hunk = result.hunks[0]
      expect(hunk.type).toBe("delete")
      expect(hunk.path).toBe("old.txt")
    })

    test("should parse patch with multiple hunks", () => {
      const patchText = `*** Begin Patch
*** Add File: new.txt
+This is a new file
*** Update File: existing.txt
@@
 old line
-new line
+updated line
*** End Patch`

      const result = Patch.parsePatch(patchText)
      expect(result.hunks).toHaveLength(2)
      expect(result.hunks[0].type).toBe("add")
      expect(result.hunks[1].type).toBe("update")
    })

    test("should parse file move operation", () => {
      const patchText = `*** Begin Patch
*** Update File: old-name.txt
*** Move to: new-name.txt
@@
-Old content
+New content
*** End Patch`

      const result = Patch.parsePatch(patchText)
      expect(result.hunks).toHaveLength(1)
      const hunk = result.hunks[0]
      expect(hunk.type).toBe("update")
      expect(hunk.path).toBe("old-name.txt")
      if (hunk.type === "update") {
        expect(hunk.move_path).toBe("new-name.txt")
      }
    })

    test("should throw error for invalid patch format", () => {
      const invalidPatch = `This is not a valid patch`

      expect(() => Patch.parsePatch(invalidPatch)).toThrow("Invalid patch format")
    })
  })

  describe("maybeParseApplyPatch", () => {
    test("should parse direct apply_patch command", () => {
      const patchText = `*** Begin Patch
*** Add File: test.txt
+Content
*** End Patch`

      const result = Patch.maybeParseApplyPatch(["apply_patch", patchText])
      expect(result.type).toBe(Patch.MaybeApplyPatch.Body)
      if (result.type === Patch.MaybeApplyPatch.Body) {
        expect(result.args.patch).toBe(patchText)
        expect(result.args.hunks).toHaveLength(1)
      }
    })

    test("should parse applypatch command", () => {
      const patchText = `*** Begin Patch
*** Add File: test.txt
+Content
*** End Patch`

      const result = Patch.maybeParseApplyPatch(["applypatch", patchText])
      expect(result.type).toBe(Patch.MaybeApplyPatch.Body)
    })

    test("should handle bash heredoc format", () => {
      const script = `apply_patch <<'PATCH'
*** Begin Patch
*** Add File: test.txt
+Content
*** End Patch
PATCH`

      const result = Patch.maybeParseApplyPatch(["bash", "-lc", script])
      expect(result.type).toBe(Patch.MaybeApplyPatch.Body)
      if (result.type === Patch.MaybeApplyPatch.Body) {
        expect(result.args.hunks).toHaveLength(1)
      }
    })

    test("should return NotApplyPatch for non-patch commands", () => {
      const result = Patch.maybeParseApplyPatch(["echo", "hello"])
      expect(result.type).toBe(Patch.MaybeApplyPatch.NotApplyPatch)
    })
  })

  describe("applyPatch", () => {
    ;[false, true].forEach((failCopy) => {
      it.live(`direct EXDEV move preserves binary bytes and cleans up (copy failure: ${failCopy})`, () =>
        Effect.gen(function* () {
          const afs = yield* FSUtil.Service
          const source = path.join(tempDir, "source.bin")
          const target = path.join(tempDir, "new", "nested", "target.bin")
          const bytes = Buffer.from([0xff, 0x00, 0x80, 0x0d, 0x0a])
          yield* afs.writeFile(source, bytes)
          const exit = yield* Patch.applyPatch(
            `*** Begin Patch\n*** Update File: ${source}\n*** Move to: ${target}\n*** End Patch`,
          ).pipe(
            Effect.provideService(FSUtil.Service, {
              ...afs,
              rename: (from, to) =>
                from === source
                  ? Effect.fail(
                      systemError({
                        _tag: "Unknown",
                        module: "FileSystem",
                        method: "rename",
                        cause: Object.assign(new Error("EXDEV"), { code: "EXDEV" }),
                      }),
                    )
                  : afs.rename(from, to),
              copyFile: (from, to) =>
                failCopy
                  ? afs.writeFile(to, bytes.subarray(0, 2)).pipe(
                      Effect.andThen(
                        Effect.fail(
                          systemError({
                            _tag: "PermissionDenied",
                            module: "FileSystem",
                            method: "copyFile",
                            description: "EACCES",
                          }),
                        ),
                      ),
                    )
                  : afs.copyFile(from, to),
              readFileString: () => Effect.die("EXDEV must not decode"),
              writeWithDirs: () => Effect.die("EXDEV must not rewrite text"),
            }),
            Effect.exit,
          )
          expect(Exit.isFailure(exit)).toBe(failCopy)
          expect(yield* Effect.promise(() => fs.readFile(failCopy ? source : target))).toEqual(bytes)
          expect(yield* afs.exists(failCopy ? path.join(tempDir, "new") : source)).toBe(false)
          expect(yield* afs.readDirectory(failCopy ? tempDir : path.dirname(target))).toEqual([
            failCopy ? "source.bin" : "target.bin",
          ])
        }),
      )
    })
    ;["", "\n@@\n-old\n+new"].forEach((chunks) => {
      it.live(`directory move destination fails preflight in direct and verified paths (chunks: ${!!chunks})`, () =>
        Effect.gen(function* () {
          const afs = yield* FSUtil.Service
          const first = path.join(tempDir, "first.txt")
          const source = path.join(tempDir, "source.txt")
          const target = path.join(tempDir, "target")
          yield* afs.writeFileString(first, "first\n")
          yield* afs.writeFileString(source, "old\n")
          yield* afs.makeDirectory(target)
          const patchText = `*** Begin Patch\n*** Update File: ${first}\n@@\n-first\n+changed\n*** Add File: ${tempDir}/new/added.txt\n+added\n*** Update File: ${source}\n*** Move to: ${target}${chunks}\n*** End Patch`
          const verified = yield* Patch.maybeParseApplyPatchVerified(["apply_patch", patchText], tempDir)
          expect(verified.type).toBe(Patch.MaybeApplyPatchVerified.CorrectnessError)
          if (verified.type === Patch.MaybeApplyPatchVerified.CorrectnessError) {
            expect(verified.error.message).toContain("Move destination is a directory")
          }
          expect(Exit.isFailure(yield* Effect.exit(Patch.applyPatch(patchText)))).toBe(true)
          expect(yield* afs.readFileString(first)).toBe("first\n")
          expect(yield* afs.readFileString(source)).toBe("old\n")
          expect(yield* afs.exists(path.join(tempDir, "new"))).toBe(false)
          expect(yield* afs.readDirectory(target)).toEqual([])
        }),
      )
    })

    it.live("pure binary move and verified parse never read the source", () =>
      Effect.gen(function* () {
        const afs = yield* FSUtil.Service
        const source = path.join(tempDir, "source.bin")
        const target = path.join(tempDir, "nested", "target.bin")
        const bytes = Buffer.from([0xff, 0x00, 0x80, 0x0d, 0x0a])
        yield* Effect.promise(() => fs.writeFile(source, bytes))
        const patchText = `*** Begin Patch\n*** Update File: ${source}\n*** Move to: ${target}\n*** End Patch`
        yield* Effect.gen(function* () {
          const verified = yield* Patch.maybeParseApplyPatchVerified(["apply_patch", patchText], tempDir)
          expect(verified.type).toBe(Patch.MaybeApplyPatchVerified.Body)
          if (verified.type === Patch.MaybeApplyPatchVerified.Body) {
            expect(verified.action.changes.get(target)).toEqual({ type: "move", move_path: target })
          }
          expect((yield* Patch.applyPatch(patchText)).modified).toEqual([target])
        }).pipe(
          Effect.provideService(FSUtil.Service, {
            ...afs,
            readFile: () => Effect.die("pure move must not read"),
            readFileString: () => Effect.die("pure move must not decode"),
            writeWithDirs: () => Effect.die("pure move must not rewrite"),
            remove: () => Effect.die("pure move must not remove separately"),
          }),
        )
        expect(yield* Effect.promise(() => fs.readFile(target))).toEqual(bytes)
        expect(yield* afs.exists(source)).toBe(false)
      }),
    )

    it.live("should add a new file", () =>
      Effect.gen(function* () {
        const patchText = `*** Begin Patch
*** Add File: ${tempDir}/new-file.txt
+Hello World
+This is a new file
*** End Patch`

        const result = yield* Patch.applyPatch(patchText)
        expect(result.added).toHaveLength(1)
        expect(result.modified).toHaveLength(0)
        expect(result.deleted).toHaveLength(0)

        const content = yield* Effect.promise(() => fs.readFile(result.added[0], "utf-8"))
        expect(content).toBe("Hello World\nThis is a new file")
      }),
    )

    it.live("should delete an existing file", () =>
      Effect.gen(function* () {
        const filePath = path.join(tempDir, "to-delete.txt")
        yield* Effect.promise(() => fs.writeFile(filePath, "This file will be deleted"))

        const patchText = `*** Begin Patch
*** Delete File: ${filePath}
*** End Patch`

        const result = yield* Patch.applyPatch(patchText)
        expect(result.deleted).toHaveLength(1)
        expect(result.deleted[0]).toBe(filePath)

        const exists = yield* Effect.promise(() =>
          fs
            .access(filePath)
            .then(() => true)
            .catch(() => false),
        )
        expect(exists).toBe(false)
      }),
    )

    it.live("should update an existing file", () =>
      Effect.gen(function* () {
        const filePath = path.join(tempDir, "to-update.txt")
        yield* Effect.promise(() => fs.writeFile(filePath, "line 1\nline 2\nline 3\n"))

        const patchText = `*** Begin Patch
*** Update File: ${filePath}
@@
 line 1
-line 2
+line 2 updated
 line 3
*** End Patch`

        const result = yield* Patch.applyPatch(patchText)
        expect(result.modified).toHaveLength(1)
        expect(result.modified[0]).toBe(filePath)

        const content = yield* Effect.promise(() => fs.readFile(filePath, "utf-8"))
        expect(content).toBe("line 1\nline 2 updated\nline 3\n")
      }),
    )

    it.live("should move and update a file", () =>
      Effect.gen(function* () {
        const oldPath = path.join(tempDir, "old-name.txt")
        const newPath = path.join(tempDir, "new-name.txt")
        yield* Effect.promise(() => fs.writeFile(oldPath, "old content\n"))

        const patchText = `*** Begin Patch
*** Update File: ${oldPath}
*** Move to: ${newPath}
@@
-old content
+new content
*** End Patch`

        const result = yield* Patch.applyPatch(patchText)
        expect(result.modified).toHaveLength(1)
        expect(result.modified[0]).toBe(newPath)

        const oldExists = yield* Effect.promise(() =>
          fs
            .access(oldPath)
            .then(() => true)
            .catch(() => false),
        )
        expect(oldExists).toBe(false)

        const newContent = yield* Effect.promise(() => fs.readFile(newPath, "utf-8"))
        expect(newContent).toBe("new content\n")
      }),
    )

    it.live("should handle multiple operations in one patch", () =>
      Effect.gen(function* () {
        const file1 = path.join(tempDir, "file1.txt")
        const file2 = path.join(tempDir, "file2.txt")
        const file3 = path.join(tempDir, "file3.txt")

        yield* Effect.promise(() => fs.writeFile(file1, "content 1"))
        yield* Effect.promise(() => fs.writeFile(file2, "content 2"))

        const patchText = `*** Begin Patch
*** Add File: ${file3}
+new file content
*** Update File: ${file1}
@@
-content 1
+updated content 1
*** Delete File: ${file2}
*** End Patch`

        const result = yield* Patch.applyPatch(patchText)
        expect(result.added).toHaveLength(1)
        expect(result.modified).toHaveLength(1)
        expect(result.deleted).toHaveLength(1)
      }),
    )

    it.live("should create parent directories when adding files", () =>
      Effect.gen(function* () {
        const nestedPath = path.join(tempDir, "deep", "nested", "file.txt")

        const patchText = `*** Begin Patch
*** Add File: ${nestedPath}
+Deep nested content
*** End Patch`

        const result = yield* Patch.applyPatch(patchText)
        expect(result.added).toHaveLength(1)
        expect(result.added[0]).toBe(nestedPath)

        const exists = yield* Effect.promise(() =>
          fs
            .access(nestedPath)
            .then(() => true)
            .catch(() => false),
        )
        expect(exists).toBe(true)
      }),
    )
  })

  describe("error handling", () => {
    it.live("should fail when updating non-existent file", () =>
      Effect.gen(function* () {
        const nonExistent = path.join(tempDir, "does-not-exist.txt")

        const patchText = `*** Begin Patch
*** Update File: ${nonExistent}
@@
-old line
+new line
*** End Patch`

        const exit = yield* Effect.exit(Patch.applyPatch(patchText))
        expect(exit._tag).toBe("Failure")
      }),
    )

    it.live("should fail when deleting non-existent file", () =>
      Effect.gen(function* () {
        const nonExistent = path.join(tempDir, "does-not-exist.txt")

        const patchText = `*** Begin Patch
*** Delete File: ${nonExistent}
*** End Patch`

        const exit = yield* Effect.exit(Patch.applyPatch(patchText))
        expect(exit._tag).toBe("Failure")
      }),
    )
  })

  describe("edge cases", () => {
    test.each([
      { original: "first\nlast", patch: "@@\n-first\n+FIRST", expected: "FIRST\nlast" },
      { original: "first\nlast", patch: "@@\n-first\n+FIRST\n last", expected: "FIRST\nlast" },
      { original: "first\nlast", patch: "@@\n first\n+middle\n last", expected: "first\nmiddle\nlast" },
      { original: "first\nlast", patch: "@@\n-last\n+LAST", expected: "first\nLAST\n" },
      { original: "first\nlast", patch: "@@\n+extra", expected: "first\nlast\nextra\n" },
      { original: "first\nlast", patch: "@@\n-last", expected: "first\n" },
      { original: "last", patch: "@@\n-last", expected: "" },
      { original: "first\nlast\n\n", patch: "@@\n-first\n+FIRST", expected: "FIRST\nlast\n\n" },
      { original: "\ufefffirst\r\nlast", patch: "@@\n-first\n+FIRST\n last", expected: "FIRST\r\nlast" },
      { original: "first\r\nlast\r\n", patch: "@@\n-first\n+FIRST", expected: "FIRST\r\nlast\r\n" },
      { original: "first\nsecond\r\nlast", patch: "@@\n-first\n+FIRST", expected: "FIRST\nsecond\r\nlast" },
      { original: "first\nlast", patch: "", expected: "first\nlast" },
      { original: "", patch: "", expected: "" },
    ])("preserves line endings unless the last line changes: %j", (sample) => {
      const parsed = Patch.parsePatch(`*** Begin Patch\n*** Update File: file.txt\n${sample.patch}\n*** End Patch`)
      const hunk = parsed.hunks[0]
      if (hunk.type !== "update") throw new Error("expected update")
      const result = Patch.deriveNewContentsFromChunks(hunk.path, hunk.chunks, sample.original)
      expect(result.content).toBe(sample.expected)
      expect(result.bom).toBe(sample.original.startsWith("\ufeff"))
    })

    test.each(["@@ missing\n-first\n+FIRST", "@@\n-missing\n+FIRST"])(
      "mismatched context directs the model to re-read: %s",
      (chunk) => {
        const parsed = Patch.parsePatch(`*** Begin Patch\n*** Update File: file.txt\n${chunk}\n*** End Patch`)
        const hunk = parsed.hunks[0]
        if (hunk.type !== "update") throw new Error("expected update")
        expect(() => Patch.deriveNewContentsFromChunks(hunk.path, hunk.chunks, "first\nlast")).toThrow(
          "Re-read the target file and rebuild this hunk using its current contents before retrying.",
        )
      },
    )

    it.live("should handle empty files", () =>
      Effect.gen(function* () {
        const emptyFile = path.join(tempDir, "empty.txt")
        yield* Effect.promise(() => fs.writeFile(emptyFile, ""))

        const patchText = `*** Begin Patch
*** Update File: ${emptyFile}
@@
+First line
*** End Patch`

        const result = yield* Patch.applyPatch(patchText)
        expect(result.modified).toHaveLength(1)

        const content = yield* Effect.promise(() => fs.readFile(emptyFile, "utf-8"))
        expect(content).toBe("First line\n")
      }),
    )

    it.live("should handle files with no trailing newline", () =>
      Effect.gen(function* () {
        const filePath = path.join(tempDir, "no-newline.txt")
        yield* Effect.promise(() => fs.writeFile(filePath, "no newline"))

        const patchText = `*** Begin Patch
*** Update File: ${filePath}
@@
-no newline
+has newline now
*** End Patch`

        const result = yield* Patch.applyPatch(patchText)
        expect(result.modified).toHaveLength(1)

        const content = yield* Effect.promise(() => fs.readFile(filePath, "utf-8"))
        expect(content).toBe("has newline now\n")
      }),
    )

    it.live("should handle multiple update chunks in single file", () =>
      Effect.gen(function* () {
        const filePath = path.join(tempDir, "multi-chunk.txt")
        yield* Effect.promise(() => fs.writeFile(filePath, "line 1\nline 2\nline 3\nline 4\n"))

        const patchText = `*** Begin Patch
*** Update File: ${filePath}
@@
 line 1
-line 2
+LINE 2
@@
 line 3
-line 4
+LINE 4
*** End Patch`

        const result = yield* Patch.applyPatch(patchText)
        expect(result.modified).toHaveLength(1)

        const content = yield* Effect.promise(() => fs.readFile(filePath, "utf-8"))
        expect(content).toBe("line 1\nLINE 2\nline 3\nLINE 4\n")
      }),
    )
  })
})
