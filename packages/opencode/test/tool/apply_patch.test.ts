import { describe, expect } from "bun:test"
import path from "path"
import * as fs from "fs/promises"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Cause, Effect, Exit, Layer, Schema } from "effect"
import { systemError } from "effect/PlatformError"
import { ApplyPatchTool } from "../../src/tool/apply_patch"
import { LSP } from "@/lsp/lsp"
import { LecturasSesion } from "@/session/lecturas"
import { VerificadorEditado } from "@/session/verificador-editado"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Format } from "../../src/format"
import { Agent } from "../../src/agent/agent"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Truncate } from "@/tool/truncate"
import { TestInstance } from "../fixture/fixture"
import { SessionID, MessageID } from "../../src/session/schema"
import { testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(
    LayerNode.group([LSP.node, FSUtil.node, Format.node, EventV2Bridge.node, Truncate.node, Agent.node]),
  ),
)

const baseCtx = {
  sessionID: SessionID.make("ses_test"),
  messageID: MessageID.make("msg_test"),
  callID: "",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
}

type AskInput = {
  permission: string
  patterns: string[]
  always: string[]
  metadata: {
    diff: string
    filepath: string
    files: Array<{
      filePath: string
      relativePath: string
      type: "add" | "update" | "delete" | "move"
      patch: string
      additions: number
      deletions: number
      movePath?: string
    }>
  }
}

type ToolCtx = typeof baseCtx & {
  ask: (input: AskInput) => Effect.Effect<void>
}

const execute = Effect.fn("ApplyPatchToolTest.execute")(function* (params: { patchText: string }, ctx: ToolCtx) {
  const info = yield* ApplyPatchTool
  const tool = yield* info.init()
  return yield* tool.execute(params, ctx)
})

const makeCtx = () => {
  const calls: AskInput[] = []
  const ctx: ToolCtx = {
    ...baseCtx,
    ask: (input) =>
      Effect.sync(() => {
        calls.push(input)
      }),
  }

  return { ctx, calls }
}

const readText = (filepath: string) => Effect.promise(() => fs.readFile(filepath, "utf-8"))
const writeText = (filepath: string, content: string) => Effect.promise(() => fs.writeFile(filepath, content, "utf-8"))
const makeDir = (dir: string) => Effect.promise(() => fs.mkdir(dir, { recursive: true }))

const expectFailure = <A, E, R>(effect: Effect.Effect<A, E, R>, message?: string) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit) && message) expect(Cause.pretty(exit.cause)).toContain(message)
  })

const expectReadFailure = (filepath: string) => expectFailure(readText(filepath))

describe("tool.apply_patch freeform", () => {
  ;[
    { name: "without final newline", bytes: Buffer.from("photo-0") },
    { name: "with final newline", bytes: Buffer.from("photo-0\n") },
    { name: "with BOM and CRLF", bytes: Buffer.from("\ufeffone\r\ntwo") },
    { name: "binary", bytes: Buffer.from([0xff, 0xd8, 0x00, 0x80, 0xff, 0xd9]) },
    { name: "empty", bytes: Buffer.alloc(0) },
  ].forEach((sample) => {
    it.instance(
      `pure move preserves bytes and inode: ${sample.name}`,
      () =>
        Effect.gen(function* () {
          const test = yield* TestInstance
          const afs = yield* FSUtil.Service
          const format = yield* Format.Service
          const lsp = yield* LSP.Service
          const context = makeCtx()
          const touched: string[] = []
          const source = path.join(test.directory, "source.jpg")
          const target = path.join(test.directory, "nested", "target.jpg")
          yield* Effect.promise(() => fs.writeFile(source, sample.bytes))
          const before = yield* Effect.promise(() => fs.stat(source))
          const result = yield* execute(
            {
              patchText: "*** Begin Patch\n*** Update File: source.jpg\n*** Move to: nested/target.jpg\n*** End Patch",
            },
            context.ctx,
          ).pipe(
            Effect.provideService(FSUtil.Service, {
              ...afs,
              readFile: () => Effect.die("pure move must not read bytes"),
              readFileString: () => Effect.die("pure move must not read text"),
              writeWithDirs: () => Effect.die("pure move must not write content"),
              remove: () => Effect.die("pure move must not delete the source separately"),
            }),
            Effect.provideService(Format.Service, {
              ...format,
              file: () => Effect.die("pure move must not format"),
            }),
            Effect.provideService(LSP.Service, {
              ...lsp,
              touchFile: (file) =>
                Effect.sync(() => {
                  touched.push(file)
                }),
            }),
          )
          expect(yield* Effect.promise(() => fs.readFile(target))).toEqual(sample.bytes)
          expect((yield* Effect.promise(() => fs.stat(target))).ino).toBe(before.ino)
          yield* expectReadFailure(source)
          expect(context.calls[0].patterns).toEqual(["source.jpg", "nested/target.jpg"])
          expect(context.calls[0].metadata.files[0]).toMatchObject({
            type: "move",
            patch: "",
            additions: 0,
            deletions: 0,
          })
          expect(result.output).toContain("renombrado de source.jpg a nested/target.jpg, sin cambios de contenido")
          expect(touched).toEqual([target])
        }),
      { git: true },
    )
  })
  ;[
    { name: "BOM, CRLF and no final newline", bytes: Buffer.from("\ufeffone\r\ntwo") },
    { name: "binary", bytes: Buffer.from([0xff, 0xd8, 0x00, 0x80, 0xff, 0xd9]) },
  ].forEach((sample) => {
    it.instance(`EXDEV moves identical bytes without temporary files: ${sample.name}`, () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const afs = yield* FSUtil.Service
        const format = yield* Format.Service
        const source = path.join(test.directory, "source.bin")
        const target = path.join(test.directory, "nested", "target.bin")
        yield* afs.writeFile(source, sample.bytes)
        yield* afs.writeWithDirs(target, "previous destination")
        yield* execute(
          { patchText: "*** Begin Patch\n*** Update File: source.bin\n*** Move to: nested/target.bin\n*** End Patch" },
          makeCtx().ctx,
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
            readFileString: () => Effect.die("EXDEV must not decode"),
            writeWithDirs: () => Effect.die("EXDEV must not rewrite text"),
          }),
          Effect.provideService(Format.Service, { ...format, file: () => Effect.die("EXDEV must not format") }),
        )
        expect(yield* Effect.promise(() => fs.readFile(target))).toEqual(sample.bytes)
        expect(yield* afs.exists(source)).toBe(false)
        expect(yield* afs.readDirectory(path.dirname(target))).toEqual(["target.bin"])
      }),
    )
  })
  ;["copy", "install", "remove"].forEach((failure) => {
    ;[false, true].forEach((existing) => {
      it.instance(`EXDEV ${failure} failure rolls back files and directories (existing destination: ${existing})`, () =>
        Effect.gen(function* () {
          const test = yield* TestInstance
          const afs = yield* FSUtil.Service
          const source = path.join(test.directory, "source.bin")
          const target = path.join(test.directory, "new", "nested", "target.bin")
          const bytes = Buffer.from([0xff, 0x00, 0x80, 0x0d, 0x0a])
          yield* afs.writeFile(source, bytes)
          if (existing) yield* afs.writeWithDirs(target, "previous destination")
          const before = yield* afs.readDirectory(test.directory)
          const error = systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: failure,
            description: "EACCES",
          })
          yield* expectFailure(
            execute(
              {
                patchText:
                  "*** Begin Patch\n*** Update File: source.bin\n*** Move to: new/nested/target.bin\n*** End Patch",
              },
              makeCtx().ctx,
            ).pipe(
              Effect.provideService(FSUtil.Service, {
                ...afs,
                rename: (from, to) => {
                  if (from === source)
                    return Effect.fail(
                      systemError({
                        _tag: "Unknown",
                        module: "FileSystem",
                        method: "rename",
                        cause: Object.assign(new Error("EXDEV"), { code: "EXDEV" }),
                      }),
                    )
                  if (failure === "install" && path.basename(from) === "content") return Effect.fail(error)
                  return afs.rename(from, to)
                },
                copyFile: (from, to) =>
                  failure === "copy"
                    ? afs.writeFile(to, bytes.subarray(0, 2)).pipe(Effect.andThen(Effect.fail(error)))
                    : afs.copyFile(from, to),
                remove: (file, options) =>
                  failure === "remove" && file === source ? Effect.fail(error) : afs.remove(file, options),
              }),
            ),
            "EACCES",
          )
          expect(yield* Effect.promise(() => fs.readFile(source))).toEqual(bytes)
          expect(yield* afs.readDirectory(test.directory)).toEqual(before)
          if (!existing) {
            expect(yield* afs.exists(path.join(test.directory, "new"))).toBe(false)
            return
          }
          expect(yield* readText(target)).toBe("previous destination")
          expect(yield* afs.readDirectory(path.dirname(target))).toEqual(["target.bin"])
        }),
      )
    })
  })
  ;["EPERM", "EACCES"].forEach((code) => {
    it.instance(`${code} never falls back and removes newly created parents`, () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const afs = yield* FSUtil.Service
        yield* afs.writeFileString(path.join(test.directory, "source.txt"), "unchanged")
        yield* expectFailure(
          execute(
            {
              patchText:
                "*** Begin Patch\n*** Update File: source.txt\n*** Move to: new/nested/target.txt\n*** End Patch",
            },
            makeCtx().ctx,
          ).pipe(
            Effect.provideService(FSUtil.Service, {
              ...afs,
              rename: () =>
                Effect.fail(
                  systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "rename",
                    description: code,
                    cause: Object.assign(new Error(code), { code }),
                  }),
                ),
              copyFile: () => Effect.die("permission errors must not trigger copying"),
            }),
          ),
          `FileSystem.rename: ${code}`,
        )
        expect(yield* readText(path.join(test.directory, "source.txt"))).toBe("unchanged")
        expect(yield* afs.exists(path.join(test.directory, "new"))).toBe(false)
      }),
    )
  })
  ;["", "\n@@\n-old\n+new"].forEach((chunks) => {
    it.instance(`directory move destination rejects the whole patch before writes (chunks: ${!!chunks})`, () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const afs = yield* FSUtil.Service
        const context = makeCtx()
        yield* afs.writeFileString(path.join(test.directory, "first.txt"), "first\n")
        yield* afs.writeFileString(path.join(test.directory, "source.txt"), "old\n")
        yield* afs.makeDirectory(path.join(test.directory, "target"))
        yield* expectFailure(
          execute(
            {
              patchText: `*** Begin Patch\n*** Update File: first.txt\n@@\n-first\n+changed\n*** Add File: new/added.txt\n+added\n*** Update File: source.txt\n*** Move to: target${chunks}\n*** End Patch`,
            },
            context.ctx,
          ),
          "Move destination is a directory",
        )
        expect(yield* readText(path.join(test.directory, "first.txt"))).toBe("first\n")
        expect(yield* readText(path.join(test.directory, "source.txt"))).toBe("old\n")
        expect(yield* afs.exists(path.join(test.directory, "new"))).toBe(false)
        expect(yield* afs.readDirectory(path.join(test.directory, "target"))).toEqual([])
        expect(context.calls).toHaveLength(0)
      }),
    )
  })

  it.instance("failed pure rename keeps the source and existing destination intact", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const source = path.join(test.directory, "source.txt")
      const target = path.join(test.directory, "target")
      yield* writeText(source, "unchanged")
      yield* makeDir(target)
      yield* writeText(path.join(target, "keep.txt"), "keep")
      yield* expectFailure(
        execute(
          { patchText: "*** Begin Patch\n*** Update File: source.txt\n*** Move to: target\n*** End Patch" },
          makeCtx().ctx,
        ),
        "Move destination is a directory",
      )
      expect(yield* readText(source)).toBe("unchanged")
      expect(yield* Effect.promise(() => fs.readdir(target))).toEqual(["keep.txt"])
      expect(yield* readText(path.join(target, "keep.txt"))).toBe("keep")
    }),
  )

  it.instance("denied pure rename leaves no copy and retains the app permission error", () =>
    Effect.gen(function* () {
      if (process.platform === "win32" || process.getuid?.() === 0) return
      const test = yield* TestInstance
      const source = path.join(test.directory, "locked", "source.txt")
      const target = path.join(test.directory, "target.txt")
      yield* makeDir(path.dirname(source))
      yield* writeText(source, "unchanged")
      yield* Effect.promise(() => fs.chmod(path.dirname(source), 0o555))
      const exit = yield* Effect.exit(
        execute(
          { patchText: "*** Begin Patch\n*** Update File: locked/source.txt\n*** Move to: target.txt\n*** End Patch" },
          makeCtx().ctx,
        ),
      ).pipe(Effect.ensuring(Effect.promise(() => fs.chmod(path.dirname(source), 0o755))))
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toMatch(/FileSystem\.rename/)
        expect(Cause.pretty(exit.cause)).toMatch(/EPERM|EACCES/)
      }
      expect(yield* readText(source)).toBe("unchanged")
      yield* expectReadFailure(target)
    }),
  )

  it.instance(
    "pure move still requests permission for a protected destination",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const context = makeCtx()
        yield* writeText(path.join(test.directory, "source.json"), '{"renamed":true}')
        yield* makeDir(path.join(test.directory, "sub"))
        yield* writeText(path.join(test.directory, "sub", "opencode.json"), "{}")
        yield* execute(
          { patchText: "*** Begin Patch\n*** Update File: source.json\n*** Move to: sub/opencode.json\n*** End Patch" },
          context.ctx,
        )
        expect(context.calls[0].patterns).toEqual(["source.json", "sub/opencode.json"])
        expect(yield* readText(path.join(test.directory, "sub", "opencode.json"))).toBe('{"renamed":true}')
      }),
    { git: true },
  )

  it.instance("denied edit permission prevents pure rename", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* writeText(path.join(test.directory, "source.txt"), "unchanged")
      yield* expectFailure(
        execute(
          { patchText: "*** Begin Patch\n*** Update File: source.txt\n*** Move to: target.txt\n*** End Patch" },
          { ...baseCtx, ask: () => Effect.die("edit denied") },
        ),
        "edit denied",
      )
      expect(yield* readText(path.join(test.directory, "source.txt"))).toBe("unchanged")
      yield* expectReadFailure(path.join(test.directory, "target.txt"))
    }),
  )

  it.instance("formatter controls line endings and final newline while BOM stays synchronized", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const format = yield* Format.Service
      const target = path.join(test.directory, "style.txt")
      yield* writeText(target, "\ufeffone\r\ntwo\r\nlast")
      yield* execute(
        { patchText: "*** Begin Patch\n*** Update File: style.txt\n@@\n-one\n+ONE\n two\n last\n*** End Patch" },
        makeCtx().ctx,
      ).pipe(
        Effect.provideService(Format.Service, {
          ...format,
          file: (file) =>
            Effect.gen(function* () {
              expect(yield* readText(file)).toBe("\ufeffONE\r\ntwo\r\nlast")
              yield* writeText(file, "ONE\ntwo\nlast\n")
              return true
            }),
        }),
      )
      expect(yield* readText(target)).toBe("\ufeffONE\ntwo\nlast\n")
    }),
  )

  it.instance("verificador: las huellas corresponden al resultado del formateador y solo aparecen al terminar", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const format = yield* Format.Service
      const { ctx, calls } = makeCtx()
      const antes = "assert.equal(f(1), 2)\n"
      const nuevo = "expect(f(3)).toBe(6)\n"
      const despues = "assert.equal(f(2), 4)\n"
      yield* writeText(path.join(test.directory, "anterior.mjs"), "\ufeff" + antes.replaceAll("\n", "\r\n"))
      const result = yield* execute(
        {
          patchText: [
            "*** Begin Patch",
            "*** Add File: sub/nuevo.mjs",
            "+expect( f(3) ).toBe(6)",
            "*** Update File: anterior.mjs",
            "@@",
            "-assert.equal(f(1), 2)",
            "+assert.equal(f(2),4)",
            "*** End Patch",
          ].join("\n"),
        },
        ctx,
      ).pipe(
        Effect.provideService(Format.Service, {
          ...format,
          file: (file) =>
            writeText(file, (file.endsWith("nuevo.mjs") ? nuevo : despues).replaceAll("\n", "\r\n")).pipe(
              Effect.as(true),
            ),
        }),
      )
      const [alta, cambio] = calls[0].metadata.files
      expect(alta).not.toHaveProperty("creado")
      expect(cambio).not.toHaveProperty("versiones")
      expect(alta).not.toHaveProperty("selloGuion")
      expect(cambio).not.toHaveProperty("selloGuion")
      expect(result.metadata.files).toEqual([
        { ...alta, selloGuion: expect.stringMatching(/^[a-f0-9]{64}$/), creado: LecturasSesion.hash(nuevo) },
        {
          ...cambio,
          selloGuion: expect.stringMatching(/^[a-f0-9]{64}$/),
          versiones: { antes: LecturasSesion.hash(antes), despues: LecturasSesion.hash(despues) },
        },
      ])
    }),
  )

  it.instance("verificador: Add File puede sobrescribir y no acredita el alta de un archivo previo", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const format = yield* Format.Service
      const afs = yield* FSUtil.Service
      const archivo = path.join(test.directory, "previo.mjs")
      const patchText = [
        "*** Begin Patch",
        "*** Add File: previo.mjs",
        "+assert.ok(true)",
        "*** Add File: nuevo.mjs",
        "+assert.ok(true)",
        "*** Add File: modulo.mjs",
        "+export const valor = 3",
        "*** Add File: grande.mjs",
        "+assert.ok(true) // " + "á".repeat(16 * 1024),
        "*** End Patch",
      ].join("\n")
      // Incluso si aparece vacío mientras se concede el permiso.
      const result = yield* execute({ patchText }, { ...baseCtx, ask: () => writeText(archivo, "") }).pipe(
        Effect.provideService(FSUtil.Service, {
          ...afs,
          readFile: () => Effect.die("un alta sin formato no necesita releer el archivo"),
        }),
        Effect.provideService(Format.Service, { ...format, file: () => Effect.succeed(false) }),
      )
      expect(yield* readText(archivo)).toBe("assert.ok(true)\n")
      const [previo, nuevo, modulo, grande] = result.metadata.files
      expect(previo).not.toHaveProperty("creado")
      expect(nuevo).toHaveProperty("creado", LecturasSesion.hash("assert.ok(true)\n"))
      expect(modulo).not.toHaveProperty("creado")
      expect(grande).not.toHaveProperty("creado")
    }),
  )

  it.instance("verificador: el alta y la edición sin formateador se reconstruyen solo con parches y huellas", () =>
    Effect.gen(function* () {
      const format = yield* Format.Service
      const ejecutar = (patchText: string) =>
        execute({ patchText }, makeCtx().ctx).pipe(
          Effect.provideService(Format.Service, { ...format, file: () => Effect.succeed(false) }),
        )
      const alta = yield* ejecutar("*** Begin Patch\n*** Add File: ver.mjs\n+assert.ok(f(1))\n*** End Patch")
      const edicion = yield* ejecutar(
        "*** Begin Patch\n*** Update File: ver.mjs\n@@\n-assert.ok(f(1))\n+assert.ok(f(2))\n*** End Patch",
      )
      const creado = alta.metadata.files[0]!
      const editado = edicion.metadata.files[0]!
      const original = VerificadorEditado.aplicar("", creado.patch, creado.creado)
      expect(original).toBe("assert.ok(f(1))\n")
      expect(editado.versiones?.antes).toBe(creado.creado)
      expect(VerificadorEditado.aplicar(original!, editado.patch, editado.versiones?.despues)).toBe("assert.ok(f(2))\n")
    }),
  )

  it.instance("verificador: un error de permisos en el alta no permite sobrescribir", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const afs = yield* FSUtil.Service
      const destino = path.join(test.directory, "protegido.mjs")
      yield* writeText(destino, "intacto")
      const patchText = "*** Begin Patch\n*** Add File: protegido.mjs\n+assert.ok(f(1))\n*** End Patch"
      yield* expectFailure(
        execute({ patchText }, makeCtx().ctx).pipe(
          Effect.provideService(FSUtil.Service, {
            ...afs,
            writeFileString: () =>
              Effect.fail(
                systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "writeFileString",
                  description: "EACCES",
                }),
              ),
          }),
        ),
        "EACCES",
      )
      expect(yield* readText(destino)).toBe("intacto")
    }),
  )

  it.live("requires patchText", () =>
    Effect.gen(function* () {
      const { ctx } = makeCtx()
      yield* expectFailure(execute({ patchText: "" }, ctx), "patchText is required")
    }),
  )

  it.live("rejects invalid patch format", () =>
    Effect.gen(function* () {
      const { ctx } = makeCtx()
      yield* expectFailure(execute({ patchText: "invalid patch" }, ctx), "apply_patch verification failed")
    }),
  )

  it.live("rejects empty patch", () =>
    Effect.gen(function* () {
      const { ctx } = makeCtx()
      yield* expectFailure(execute({ patchText: "*** Begin Patch\n*** End Patch" }, ctx), "patch rejected: empty patch")
    }),
  )

  it.instance(
    "produces JSON-encodable permission metadata",
    () =>
      Effect.gen(function* () {
        const { ctx, calls } = makeCtx()
        yield* execute({ patchText: "*** Begin Patch\n*** Add File: new.txt\n+created\n*** End Patch" }, ctx)

        expect(() => {
          const request = Schema.encodeUnknownSync(PermissionV1.Request)({
            id: PermissionV1.ID.ascending(),
            sessionID: baseCtx.sessionID,
            ...calls[0],
          })
          Schema.encodeUnknownSync(Schema.Json)(request)
        }).not.toThrow()
      }),
    { git: true },
  )

  it.instance(
    "applies add/update/delete in one patch",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const { ctx, calls } = makeCtx()
        const modifyPath = path.join(test.directory, "modify.txt")
        const deletePath = path.join(test.directory, "delete.txt")
        yield* writeText(modifyPath, "line1\nline2\n")
        yield* writeText(deletePath, "obsolete\n")

        const patchText =
          "*** Begin Patch\n*** Add File: nested/new.txt\n+created\n*** Delete File: delete.txt\n*** Update File: modify.txt\n@@\n-line2\n+changed\n*** End Patch"

        const result = yield* execute({ patchText }, ctx)

        expect(result.title).toContain("Success. Updated the following files")
        expect(result.output).toContain("Success. Updated the following files")
        // Strict formatting assertions for slashes
        expect(result.output).toMatch(/A nested\/new\.txt/)
        expect(result.output).toMatch(/D delete\.txt/)
        expect(result.output).toMatch(/M modify\.txt/)
        if (process.platform === "win32") {
          expect(result.output).not.toContain("\\")
        }
        expect(result.metadata.diff).toContain("Index:")
        expect(calls.length).toBe(1)

        // Verify permission metadata includes files array for UI rendering
        const permissionCall = calls[0]
        expect(permissionCall.metadata.files).toHaveLength(3)
        expect(permissionCall.metadata.files.map((f) => f.type).sort()).toEqual(["add", "delete", "update"])

        const addFile = permissionCall.metadata.files.find((f) => f.type === "add")
        expect(addFile?.relativePath).toBe("nested/new.txt")
        expect(addFile?.patch).toContain("+created")

        const updateFile = permissionCall.metadata.files.find((f) => f.type === "update")
        expect(updateFile?.patch).toContain("-line2")
        expect(updateFile?.patch).toContain("+changed")

        expect(yield* readText(path.join(test.directory, "nested", "new.txt"))).toBe("created\n")
        expect(yield* readText(modifyPath)).toBe("line1\nchanged\n")
        yield* expectReadFailure(deletePath)
      }),
    { git: true },
  )

  it.instance(
    "permission metadata includes move file info",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const { ctx, calls } = makeCtx()
        const original = path.join(test.directory, "old", "name.txt")
        yield* makeDir(path.dirname(original))
        yield* writeText(original, "old content\n")

        const patchText =
          "*** Begin Patch\n*** Update File: old/name.txt\n*** Move to: renamed/dir/name.txt\n@@\n-old content\n+new content\n*** End Patch"

        yield* execute({ patchText }, ctx)

        expect(calls.length).toBe(1)
        const permissionCall = calls[0]
        expect(permissionCall.metadata.files).toHaveLength(1)

        const moveFile = permissionCall.metadata.files[0]
        expect(moveFile.type).toBe("move")
        expect(moveFile.relativePath).toBe("renamed/dir/name.txt")
        expect(moveFile.movePath).toBe(path.join(test.directory, "renamed/dir/name.txt"))
        expect(moveFile.patch).toContain("-old content")
        expect(moveFile.patch).toContain("+new content")
      }),
    { git: true },
  )

  it.instance(
    "lazunox.15: «Move to» mete el DESTINO en los patrones de permiso (para que opencode.json / .git/config / .mcp.json pregunten)",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const { ctx, calls } = makeCtx()
        yield* writeText(path.join(test.directory, "notas.json"), "viejo\n")
        const patchText =
          "*** Begin Patch\n*** Update File: notas.json\n*** Move to: sub/opencode.json\n@@\n-viejo\n+nuevo\n*** End Patch"
        yield* execute({ patchText }, ctx)
        expect(calls[0]!.patterns).toEqual(["notas.json", "sub/opencode.json"])
        // y la protección de rutas lo reconoce
        const { esProtegida } = yield* Effect.promise(() => import("../../src/permission/rutas-protegidas"))
        expect(calls[0]!.patterns.some((p) => esProtegida(p))).toBe(true)
      }),
    { git: true },
  )

  it.instance(
    "lazunox.15: en POSIX un nombre con \\ no se cambia en el patrón (b\\c es un archivo, no b/c), y el enlace b\\c -> .git/config se detecta",
    () =>
      Effect.gen(function* () {
        if (path.sep !== "/") return
        const test = yield* TestInstance
        const { ctx, calls } = makeCtx()
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(test.directory, ".git", "config"), "[core]\n")
          await fs.symlink(".git/config", path.join(test.directory, "b\\c"))
        })
        const patchText = "*** Begin Patch\n*** Update File: b\\c\n@@\n-[core]\n+[core]\n+\teditor = x\n*** End Patch"
        yield* execute({ patchText }, ctx)
        expect(calls[0]!.patterns).toEqual(["b\\c"])
        const { esProtegida } = yield* Effect.promise(() => import("../../src/permission/rutas-protegidas"))
        expect(esProtegida(calls[0]!.patterns[0]!, process.env, { raiz: test.directory, base: test.directory })).toBe(
          true,
        )
      }),
    { git: true },
  )

  it.instance("applies multiple hunks to one file", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { ctx } = makeCtx()
      const target = path.join(test.directory, "multi.txt")
      yield* writeText(target, "line1\nline2\nline3\nline4\n")

      const patchText =
        "*** Begin Patch\n*** Update File: multi.txt\n@@\n-line2\n+changed2\n@@\n-line4\n+changed4\n*** End Patch"

      yield* execute({ patchText }, ctx)

      expect(yield* readText(target)).toBe("line1\nchanged2\nline3\nchanged4\n")
    }),
  )

  it.instance("does not invent a first-line diff for BOM files", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { ctx, calls } = makeCtx()
      const bom = String.fromCharCode(0xfeff)
      const target = path.join(test.directory, "example.cs")
      yield* writeText(target, `${bom}using System;\n\nclass Test {}\n`)

      const patchText =
        "*** Begin Patch\n*** Update File: example.cs\n@@\n class Test {}\n+class Next {}\n*** End Patch"

      yield* execute({ patchText }, ctx)

      expect(calls.length).toBe(1)
      const shown = calls[0].metadata.files[0]?.patch ?? ""
      expect(shown).not.toContain(bom)
      expect(shown).not.toContain("-using System;")
      expect(shown).not.toContain("+using System;")

      const content = yield* readText(target)
      expect(content.charCodeAt(0)).toBe(0xfeff)
      expect(content.slice(1)).toBe("using System;\n\nclass Test {}\nclass Next {}\n")
    }),
  )

  it.instance("inserts lines with insert-only hunk", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { ctx } = makeCtx()
      const target = path.join(test.directory, "insert_only.txt")
      yield* writeText(target, "alpha\nomega\n")

      const patchText = "*** Begin Patch\n*** Update File: insert_only.txt\n@@\n alpha\n+beta\n omega\n*** End Patch"

      yield* execute({ patchText }, ctx)

      expect(yield* readText(target)).toBe("alpha\nbeta\nomega\n")
    }),
  )

  it.instance("appends trailing newline on update", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { ctx } = makeCtx()
      const target = path.join(test.directory, "no_newline.txt")
      yield* writeText(target, "no newline at end")

      const patchText =
        "*** Begin Patch\n*** Update File: no_newline.txt\n@@\n-no newline at end\n+first line\n+second line\n*** End Patch"

      yield* execute({ patchText }, ctx)

      const contents = yield* readText(target)
      expect(contents.endsWith("\n")).toBe(true)
      expect(contents).toBe("first line\nsecond line\n")
    }),
  )

  it.instance("moves file to a new directory", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { ctx } = makeCtx()
      const original = path.join(test.directory, "old", "name.txt")
      yield* makeDir(path.dirname(original))
      yield* writeText(original, "old content\n")

      const patchText =
        "*** Begin Patch\n*** Update File: old/name.txt\n*** Move to: renamed/dir/name.txt\n@@\n-old content\n+new content\n*** End Patch"

      yield* execute({ patchText }, ctx)

      const moved = path.join(test.directory, "renamed", "dir", "name.txt")
      yield* expectReadFailure(original)
      expect(yield* readText(moved)).toBe("new content\n")
    }),
  )

  it.instance("moves file overwriting existing destination", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { ctx } = makeCtx()
      const original = path.join(test.directory, "old", "name.txt")
      const destination = path.join(test.directory, "renamed", "dir", "name.txt")
      yield* makeDir(path.dirname(original))
      yield* makeDir(path.dirname(destination))
      yield* writeText(original, "from\n")
      yield* writeText(destination, "existing\n")

      const patchText =
        "*** Begin Patch\n*** Update File: old/name.txt\n*** Move to: renamed/dir/name.txt\n@@\n-from\n+new\n*** End Patch"

      yield* execute({ patchText }, ctx)

      yield* expectReadFailure(original)
      expect(yield* readText(destination)).toBe("new\n")
    }),
  )

  it.instance("adds file overwriting existing file", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { ctx } = makeCtx()
      const target = path.join(test.directory, "duplicate.txt")
      yield* writeText(target, "old content\n")

      const patchText = "*** Begin Patch\n*** Add File: duplicate.txt\n+new content\n*** End Patch"

      yield* execute({ patchText }, ctx)
      expect(yield* readText(target)).toBe("new content\n")
    }),
  )

  it.instance("rejects update when target file is missing", () =>
    Effect.gen(function* () {
      const { ctx } = makeCtx()
      const patchText = "*** Begin Patch\n*** Update File: missing.txt\n@@\n-nope\n+better\n*** End Patch"

      yield* expectFailure(
        execute({ patchText }, ctx),
        "apply_patch verification failed: Failed to read file to update",
      )
    }),
  )

  it.instance("rejects delete when file is missing", () =>
    Effect.gen(function* () {
      const { ctx } = makeCtx()
      const patchText = "*** Begin Patch\n*** Delete File: missing.txt\n*** End Patch"

      yield* expectFailure(execute({ patchText }, ctx))
    }),
  )

  it.instance("rejects delete when target is a directory", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { ctx } = makeCtx()
      const dirPath = path.join(test.directory, "dir")
      yield* makeDir(dirPath)

      const patchText = "*** Begin Patch\n*** Delete File: dir\n*** End Patch"

      yield* expectFailure(execute({ patchText }, ctx))
    }),
  )

  it.instance("rejects invalid hunk header", () =>
    Effect.gen(function* () {
      const { ctx } = makeCtx()
      const patchText = "*** Begin Patch\n*** Frobnicate File: foo\n*** End Patch"

      yield* expectFailure(execute({ patchText }, ctx), "apply_patch verification failed")
    }),
  )

  it.instance("rejects update with missing context", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { ctx } = makeCtx()
      const target = path.join(test.directory, "modify.txt")
      yield* writeText(target, "line1\nline2\n")

      const patchText = "*** Begin Patch\n*** Update File: modify.txt\n@@\n-missing\n+changed\n*** End Patch"

      yield* expectFailure(
        execute({ patchText }, ctx),
        "Re-read the target file and rebuild this hunk using its current contents before retrying.",
      )
      expect(yield* readText(target)).toBe("line1\nline2\n")
    }),
  )

  it.instance("verification failure leaves no side effects", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { ctx } = makeCtx()
      const patchText =
        "*** Begin Patch\n*** Add File: created.txt\n+hello\n*** Update File: missing.txt\n@@\n-old\n+new\n*** End Patch"

      yield* expectFailure(execute({ patchText }, ctx))
      yield* expectReadFailure(path.join(test.directory, "created.txt"))
    }),
  )

  it.instance("supports end of file anchor", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { ctx } = makeCtx()
      const target = path.join(test.directory, "tail.txt")
      yield* writeText(target, "alpha\nlast\n")

      const patchText = "*** Begin Patch\n*** Update File: tail.txt\n@@\n-last\n+end\n*** End of File\n*** End Patch"

      yield* execute({ patchText }, ctx)
      expect(yield* readText(target)).toBe("alpha\nend\n")
    }),
  )

  it.instance("rejects missing second chunk context", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { ctx } = makeCtx()
      const target = path.join(test.directory, "two_chunks.txt")
      yield* writeText(target, "a\nb\nc\nd\n")

      const patchText = "*** Begin Patch\n*** Update File: two_chunks.txt\n@@\n-b\n+B\n\n-d\n+D\n*** End Patch"

      yield* expectFailure(execute({ patchText }, ctx))
      expect(yield* readText(target)).toBe("a\nb\nc\nd\n")
    }),
  )

  it.instance("disambiguates change context with @@ header", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { ctx } = makeCtx()
      const target = path.join(test.directory, "multi_ctx.txt")
      yield* writeText(target, "fn a\nx=10\ny=2\nfn b\nx=10\ny=20\n")

      const patchText = "*** Begin Patch\n*** Update File: multi_ctx.txt\n@@ fn b\n-x=10\n+x=11\n*** End Patch"

      yield* execute({ patchText }, ctx)
      expect(yield* readText(target)).toBe("fn a\nx=10\ny=2\nfn b\nx=11\ny=20\n")
    }),
  )

  it.instance("EOF anchor matches from end of file first", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { ctx } = makeCtx()
      const target = path.join(test.directory, "eof_anchor.txt")
      // File has duplicate "marker" lines - one in middle, one at end
      yield* writeText(target, "start\nmarker\nmiddle\nmarker\nend\n")

      // With EOF anchor, should match the LAST "marker" line, not the first
      const patchText =
        "*** Begin Patch\n*** Update File: eof_anchor.txt\n@@\n-marker\n-end\n+marker-changed\n+end\n*** End of File\n*** End Patch"

      yield* execute({ patchText }, ctx)
      // First marker unchanged, second marker changed
      expect(yield* readText(target)).toBe("start\nmarker\nmiddle\nmarker-changed\nend\n")
    }),
  )

  it.instance("parses heredoc-wrapped patch", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { ctx } = makeCtx()
      const patchText = `cat <<'EOF'
*** Begin Patch
*** Add File: heredoc_test.txt
+heredoc content
*** End Patch
EOF`

      yield* execute({ patchText }, ctx)
      expect(yield* readText(path.join(test.directory, "heredoc_test.txt"))).toBe("heredoc content\n")
    }),
  )

  it.instance("parses heredoc-wrapped patch without cat", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { ctx } = makeCtx()
      const patchText = `<<EOF
*** Begin Patch
*** Add File: heredoc_no_cat.txt
+no cat prefix
*** End Patch
EOF`

      yield* execute({ patchText }, ctx)
      expect(yield* readText(path.join(test.directory, "heredoc_no_cat.txt"))).toBe("no cat prefix\n")
    }),
  )

  it.instance("matches with trailing whitespace differences", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { ctx } = makeCtx()
      const target = path.join(test.directory, "trailing_ws.txt")
      // File has trailing spaces on some lines
      yield* writeText(target, "line1  \nline2\nline3   \n")

      // Patch doesn't have trailing spaces - should still match via rstrip pass
      const patchText = "*** Begin Patch\n*** Update File: trailing_ws.txt\n@@\n-line2\n+changed\n*** End Patch"

      yield* execute({ patchText }, ctx)
      expect(yield* readText(target)).toBe("line1  \nchanged\nline3   \n")
    }),
  )

  it.instance("matches with leading whitespace differences", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { ctx } = makeCtx()
      const target = path.join(test.directory, "leading_ws.txt")
      // File has leading spaces
      yield* writeText(target, "  line1\nline2\n  line3\n")

      // Patch without leading spaces - should match via trim pass
      const patchText = "*** Begin Patch\n*** Update File: leading_ws.txt\n@@\n-line2\n+changed\n*** End Patch"

      yield* execute({ patchText }, ctx)
      expect(yield* readText(target)).toBe("  line1\nchanged\n  line3\n")
    }),
  )

  it.instance("matches with Unicode punctuation differences", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { ctx } = makeCtx()
      const target = path.join(test.directory, "unicode.txt")
      // File has fancy Unicode quotes (U+201C, U+201D) and em-dash (U+2014)
      const leftQuote = "\u201C"
      const rightQuote = "\u201D"
      const emDash = "\u2014"
      yield* writeText(target, `He said ${leftQuote}hello${rightQuote}\nsome${emDash}dash\nend\n`)

      // Patch uses ASCII equivalents - should match via normalized pass
      // The replacement uses ASCII quotes from the patch (not preserving Unicode)
      const patchText =
        '*** Begin Patch\n*** Update File: unicode.txt\n@@\n-He said "hello"\n+He said "hi"\n*** End Patch'

      yield* execute({ patchText }, ctx)
      // Result has ASCII quotes because that's what the patch specifies
      expect(yield* readText(target)).toBe(`He said "hi"\nsome${emDash}dash\nend\n`)
    }),
  )
})
