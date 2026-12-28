import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Cause, Duration, Effect, Layer, Schedule, Schema, Semaphore, Context } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { formatPatch, structuredPatch } from "diff"
import path from "path"
import fsp from "fs/promises"
import { AppProcess } from "@opencode-ai/core/process"
import * as GitSeguro from "@opencode-ai/core/git-seguro"
import { InstanceState } from "@/effect/instance-state"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Hash } from "@opencode-ai/core/util/hash"
import { Config } from "@/config/config"
import { Global } from "@opencode-ai/core/global"
import { Info } from "@opencode-ai/schema/file-diff"

export const Patch = Schema.Struct({
  hash: Schema.String,
  files: Schema.mutable(Schema.Array(Schema.String)),
})
export type Patch = typeof Patch.Type

export const FileDiff = Info
export type FileDiff = typeof FileDiff.Type

/**
 * Lazunox: el punto de control ya no existe (el árbol fue podado por `git gc` o nunca se creó).
 * Es un ERROR, nunca «el archivo no existía»: así no se borra nada del proyecto de la persona.
 */
export class ExpiredError extends Schema.TaggedErrorClass<ExpiredError>()(
  "SnapshotExpiredError",
  { hash: Schema.String, message: Schema.String },
  { httpApiStatus: 409 },
) {}

/** Lazunox: una fila del resumen de cambios entre dos árboles (rutas relativas a la carpeta del proyecto). */
export interface FilaNumstat {
  readonly file: string
  readonly status: "added" | "deleted" | "modified"
  readonly additions: number
  readonly deletions: number
  readonly binary: boolean
}

/** Lazunox: resultado de restaurar archivos concretos. `file` siempre relativo a la carpeta del proyecto. */
export interface RestoreReport {
  readonly restaurados: string[]
  readonly borrados: string[]
  readonly omitidos: { file: string; motivo: string }[]
}

const prune = "7.days"
const limit = 2 * 1024 * 1024
const core = ["-c", "core.longpaths=true", "-c", "core.symlinks=true"]
const cfg = ["-c", "core.autocrlf=false", ...core]
const quote = [...cfg, "-c", "core.quotepath=false"]
/** Lazunox: sin acabar en este tiempo se anota. Detener y cada paso del turno esperan a la instantánea y nada decía a qué esperaban. */
const AVISO_LENTO_MS = 2_000
/** Solo el nombre de la orden: los argumentos llevan rutas de la persona. */
const operacion = (cmd: string[]) =>
  cmd.find((x) =>
    /^(add|cat-file|check-ignore|config|diff|diff-files|gc|init|log|ls-files|ls-tree|rev-parse|rm|write-tree)$/.test(x),
  ) ?? "otra"
interface GitResult {
  readonly code: ChildProcessSpawner.ExitCode
  readonly text: string
  readonly stderr: string
}

/**
 * Lazunox: una instantánea y si midió toda la carpeta. Cuando git no puede listar o indexar, `write-tree` devuelve igual el árbol
 * anterior: el mismo hash no prueba que no cambiara nada, y por eso el dato va con la captura y no con el árbol.
 */
export interface Captura {
  readonly hash: string | undefined
  readonly completa: boolean
}

type State = Omit<Interface, "init">

export interface Interface {
  readonly init: () => Effect.Effect<void>
  readonly cleanup: () => Effect.Effect<void>
  readonly track: () => Effect.Effect<string | undefined>
  /** Lazunox: como `track`, y además dice si la captura fue completa. */
  readonly capturar: () => Effect.Effect<Captura>
  readonly patch: (hash: string) => Effect.Effect<Patch>
  /**
   * Lazunox: archivos que cambiaron desde `from` hasta una captura ya tomada, sin volver a barrer la carpeta. Si la captura no fue
   * completa o git no puede comparar los árboles, vuelve a medir con `patch(from)`: nunca da por hecho que no cambió nada.
   */
  readonly patchHasta: (from: string, captura: Captura) => Effect.Effect<Patch>
  /** Lazunox: como `patch` pero si el árbol no existe o git falla FALLA (ExpiredError) en vez de devolver `files: []`. Para decisiones de seguridad (conflictos). */
  readonly patchEstricto: (hash: string) => Effect.Effect<Patch, ExpiredError>
  readonly restore: (snapshot: string) => Effect.Effect<void, ExpiredError>
  readonly revert: (patches: Patch[]) => Effect.Effect<RestoreReport, ExpiredError>
  /** Lazunox: restaura SOLO estos archivos (rutas absolutas o relativas al proyecto) a como estaban en `tree`. Nunca toca nada más. */
  readonly restoreFiles: (tree: string, files: string[]) => Effect.Effect<RestoreReport, ExpiredError>
  /** Lazunox: ¿existe el árbol en el repositorio de instantáneas? */
  readonly has: (hash: string) => Effect.Effect<boolean>
  /** Lazunox: de estos árboles, cuáles existen (una sola llamada a git). */
  readonly hasMany: (hashes: string[]) => Effect.Effect<Set<string>>
  /** Lazunox: crea/actualiza una ref que apunta al árbol, para que `git gc` no lo pode. Falla en silencio (false). */
  readonly keep: (ref: string, tree: string) => Effect.Effect<boolean>
  /** Lazunox: refs bajo un prefijo (p. ej. `refs/lazunox/<sesión>/`), con el árbol al que apuntan. */
  readonly refs: (prefix: string) => Effect.Effect<{ ref: string; tree: string }[]>
  /** Lazunox: borra todas las refs bajo un prefijo. Devuelve cuántas. */
  readonly forget: (prefix: string) => Effect.Effect<number>
  /** Lazunox: resumen ligero (sin parches) de lo que cambió entre dos árboles, solo bajo la carpeta abierta. */
  readonly numstat: (from: string, to: string) => Effect.Effect<FilaNumstat[]>
  /** Lazunox: parche de UN archivo entre dos árboles, contexto 3, recortado a `maxBytes`. `fallo`: git no pudo leerlo; no es «sin cambios». */
  readonly fileDiff: (
    from: string,
    to: string,
    file: string,
    maxBytes: number,
  ) => Effect.Effect<{ patch: string; binary: boolean; truncated: boolean; fallo?: boolean }>
  /** Lazunox: commits del repo de la persona con fecha posterior a `sinceMs` (solo lectura). */
  readonly commitsSince: (sinceMs: number) => Effect.Effect<{ hash: string; asunto: string }[]>
  readonly diff: (hash: string) => Effect.Effect<string>
  readonly diffFull: (from: string, to: string) => Effect.Effect<FileDiff[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Snapshot") {}

const layer: Layer.Layer<Service, never, FSUtil.Service | AppProcess.Service | Config.Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const appProcess = yield* AppProcess.Service
    const config = yield* Config.Service
    const locks = new Map<string, Semaphore.Semaphore>()
    const anotar = Effect.runForkWith(yield* Effect.context())

    // Un temporizador y no una carrera de fibras: esto también corre al detener, donde nada se puede interrumpir.
    const avisarSiTarda = <A, E, R>(cmd: string[], fx: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        const reloj = setTimeout(
          () =>
            anotar(Effect.logWarning("snapshot git still running", { operation: operacion(cmd), ms: AVISO_LENTO_MS })),
          AVISO_LENTO_MS,
        )
        return fx.pipe(Effect.ensuring(Effect.sync(() => clearTimeout(reloj))))
      })

    const lock = (key: string) => {
      const hit = locks.get(key)
      if (hit) return hit

      const next = Semaphore.makeUnsafe(1)
      locks.set(key, next)
      return next
    }

    const state = yield* InstanceState.make<State>(
      Effect.fn("Snapshot.state")(function* (ctx) {
        const state = {
          directory: ctx.directory,
          worktree: ctx.worktree,
          gitdir: path.join(Global.Path.data, "snapshot", ctx.project.id, Hash.fast(ctx.worktree)),
          vcs: ctx.project.vcs,
        }

        const args = (cmd: string[]) => ["--git-dir", state.gitdir, "--work-tree", state.worktree, ...cmd]

        const encodeNulTerminatedPaths = (files: string[]) => files.join("\0") + "\0"
        const encodeTopLevelLiteralPathspecs = (files: string[]) =>
          encodeNulTerminatedPaths(files.map((file) => `:(top,literal)${file}`))

        // Lazunox (motor-18, B): git seguro. En el repositorio PROPIO de fotos (`state.gitdir`): config canónica, sin info/attributes y
        // con los .gitattributes de la carpeta ignorados (`attr.tree` vacío): ningún filtro clean/smudge corre. Sin ganchos ni fsmonitor,
        // sin config de sistema ni global, entorno limpio.
        const comando = (cmd: string[], env?: Record<string, string>) => {
          const esPropio = cmd.includes(state.gitdir) || env?.GIT_DIR === state.gitdir
          if (esPropio) GitSeguro.sanearRepoPropio(state.gitdir)
          return {
            args: [...GitSeguro.config({ propio: esPropio }), ...GitSeguro.blindar(cmd)],
            env: GitSeguro.entorno(env),
          }
        }

        const git = Effect.fnUntraced(
          function* (cmd: string[], opts?: { cwd?: string; env?: Record<string, string>; stdin?: string }) {
            const c = comando(cmd, opts?.env)
            const result = yield* avisarSiTarda(
              cmd,
              appProcess.run(ChildProcess.make("git", c.args, { cwd: opts?.cwd, env: c.env, extendEnv: false }), {
                stdin: opts?.stdin,
              }),
            )
            return {
              code: ChildProcessSpawner.ExitCode(result.exitCode),
              text: result.stdout.toString("utf8"),
              stderr: result.stderr.toString("utf8"),
            } satisfies GitResult
          },
          Effect.catch((err) =>
            Effect.succeed({
              code: ChildProcessSpawner.ExitCode(1),
              text: "",
              stderr: err instanceof Error ? err.message : String(err),
            }),
          ),
        )

        // Lazunox (motor-18, G): `ignore` (check-ignore con el .git del PROYECTO) y `rev-parse --git-path info/exclude` (cwd en el
        // proyecto) leen la config del repositorio de la persona: pasan por `comando()` como todo lo demás (sin ganchos ni fsmonitor por
        // `-c` y por GIT_CONFIG_COUNT, sin config de sistema ni global). Ninguno de los dos aplica filtros.
        const ignore = Effect.fnUntraced(function* (files: string[]) {
          if (!files.length) return new Set<string>()
          // check-ignore treats a leading colon as pathspec magic but accepts and echoes a protective ./ prefix.
          const checkIgnorePaths = files.map((item) => (item.startsWith(":") ? `./${item}` : item))
          const check = yield* git(
            [
              ...quote,
              "--git-dir",
              path.join(state.worktree, ".git"),
              "--work-tree",
              state.worktree,
              "check-ignore",
              "--no-index",
              "--stdin",
              "-z",
            ],
            {
              cwd: state.worktree,
              stdin: encodeNulTerminatedPaths(checkIgnorePaths),
            },
          )
          if (check.code !== 0 && check.code !== 1) return new Set<string>()
          return new Set(
            check.text
              .split("\0")
              .filter(Boolean)
              .map((item) => (item.startsWith("./:") ? item.slice(2) : item)),
          )
        })

        const drop = Effect.fnUntraced(function* (files: string[]) {
          if (!files.length) return true
          const result = yield* git(
            [
              ...cfg,
              ...args(["rm", "--cached", "-f", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"]),
            ],
            {
              cwd: state.worktree,
              stdin: encodeTopLevelLiteralPathspecs(files),
            },
          )
          return result.code === 0
        })

        const stage = Effect.fnUntraced(function* (files: string[]) {
          if (!files.length) return true
          const result = yield* git(
            [...cfg, ...args(["add", "--all", "--sparse", "--pathspec-from-file=-", "--pathspec-file-nul"])],
            {
              cwd: state.worktree,
              stdin: encodeTopLevelLiteralPathspecs(files),
            },
          )
          if (result.code === 0) return true
          yield* Effect.logWarning("failed to add snapshot files", {
            exitCode: result.code,
            stderr: result.stderr,
          })
          return false
        })

        const exists = (file: string) => fs.exists(file).pipe(Effect.orDie)
        const read = (file: string) => fs.readFileString(file).pipe(Effect.catch(() => Effect.succeed("")))
        const locked = <A, E, R>(fx: Effect.Effect<A, E, R>) => lock(state.gitdir).withPermits(1)(fx)

        const enabled = Effect.fnUntraced(function* () {
          if (state.vcs !== "git") return false
          return (yield* config.get()).snapshot !== false
        })

        const excludes = Effect.fnUntraced(function* () {
          const result = yield* git(["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], {
            cwd: state.worktree,
          })
          return result.code === 0 ? result.text.trim() || undefined : undefined
        })

        // Las rutas son del proyecto, no del repositorio de instantáneas que se crea en paralelo.
        // Si hay saltos de línea en una ruta o Git no acepta la consulta, vuelve a pedirlas por separado.
        const origen = Effect.fnUntraced(function* () {
          const result = yield* git(
            ["rev-parse", "--path-format=absolute", "--git-common-dir", "--git-path", "info/exclude"],
            { cwd: state.worktree },
          )
          const paths = result.text.replace(/\r?\n$/, "").split(/\r?\n/)
          if (result.code === 0 && paths.length === 2 && paths.every((item) => path.isAbsolute(item)))
            return { source: paths[0], exclude: paths[1] }

          const common = yield* git(["rev-parse", "--path-format=absolute", "--git-common-dir"], {
            cwd: state.worktree,
          })
          return { source: common.code === 0 ? common.text.trim() : undefined, exclude: undefined }
        })

        const sync = Effect.fnUntraced(function* (rules: string, list: string[] = []) {
          const target = path.join(state.gitdir, "info", "exclude")
          const text = [rules, ...list.map((item) => `/${item.replaceAll("\\", "/")}`)].filter(Boolean).join("\n")
          yield* fs.ensureDir(path.join(state.gitdir, "info")).pipe(Effect.orDie)
          yield* fs.writeFileString(target, text ? `${text}\n` : "").pipe(Effect.orDie)
        })

        // Reuse the hashes for the git storage between the original repo and snapshot
        // on huge repos like chromium checkout the git add --all rebuilding the
        // hashes can take minutes. By doing this we eliminating this at all
        const seed = Effect.fnUntraced(function* (source?: string) {
          if (!source || !(yield* exists(source))) return

          // Share the source object database (and the source's own alternates,
          // skipping any that no longer exist) so seeded blobs resolve.
          const sourceObjects = path.join(source, "objects")
          const chained = (yield* read(path.join(sourceObjects, "info", "alternates")))
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
          const alternates: string[] = []
          for (const candidate of [sourceObjects, ...chained]) {
            if (yield* exists(candidate)) alternates.push(candidate)
          }
          if (!alternates.length) return

          yield* fs.ensureDir(path.join(state.gitdir, "objects", "info")).pipe(Effect.orDie)
          yield* fs
            .writeFileString(path.join(state.gitdir, "objects", "info", "alternates"), alternates.join("\n") + "\n")
            .pipe(Effect.orDie)

          // Seed the index from the source repo so already-hashed entries are reused.
          // Best-effort: a missing/incompatible index just falls back to a full add.
          const sourceIndex = path.join(source, "index")
          if (yield* exists(sourceIndex)) {
            yield* fs.copyFile(sourceIndex, path.join(state.gitdir, "index")).pipe(Effect.catch(() => Effect.void))
          }
        })

        const arbol = () => git(args(["write-tree"]), { cwd: state.directory })

        // Git publica cambios de índice reemplazando el archivo. Un enlace privado permite que
        // write-tree actualice su caché sin tocar el índice de otra captura o de otro proceso.
        const indice = path.join(state.gitdir, "index")
        const identidad = (file: string) =>
          Effect.promise(() =>
            fsp
              .lstat(file, { bigint: true })
              .then((s) => (s.isFile() && s.ino ? `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}` : undefined))
              .catch(() => undefined),
          )

        // write-tree también deja en el índice persistente la referencia al árbol actual que
        // necesita Git al podar objetos. Una copia temporal nunca puede sustituir ese primer guardado.
        let confirmado: { id: string; hash: string } | undefined
        const adelanto = Effect.fnUntraced(function* () {
          if (!confirmado) return
          const copia = path.join(state.gitdir, "index-" + crypto.randomUUID())
          return yield* Effect.acquireUseRelease(
            Effect.promise(() =>
              fsp.link(indice, copia).then(
                () => true,
                () => false,
              ),
            ),
            (ok) =>
              Effect.gen(function* () {
                if (!ok) return
                const id = yield* identidad(copia)
                if (!id || id !== confirmado?.id) return
                const result = yield* git(args(["write-tree"]), {
                  cwd: state.directory,
                  env: { GIT_INDEX_FILE: copia },
                })
                if (result.code === 0 && result.text.trim() === confirmado?.hash) return { id, result }
              }),
            (ok) => (ok ? Effect.promise(() => fsp.unlink(copia).catch(() => undefined)) : Effect.void),
          )
        })

        const updateIndex = Effect.fnUntraced(function* (
          exclude?: string,
          adelantar = false,
        ): Effect.fn.Return<{ completa: boolean; arbol?: GitResult } | undefined> {
          // Bajo el mismo bloqueo, Git puede calcular el árbol del índice privado mientras se
          // consultan las reglas del proyecto. Solo sirve si ambos listados confirman cero cambios.
          const [file, previo] = yield* Effect.all(
            [exclude ? Effect.succeed(exclude) : excludes(), adelantar ? adelanto() : Effect.succeed(undefined)],
            { concurrency: 2 },
          )
          if (!file) return
          const rules = (yield* read(file)).trimEnd()
          // Se quitan las exclusiones por tamaño de la captura anterior por si ahora los archivos son pequeños.
          yield* sync(rules)
          const [diff, other] = yield* Effect.all(
            [
              git([...quote, ...args(["diff-files", "--name-only", "-z", "--", "."])], {
                cwd: state.directory,
              }),
              git([...quote, ...args(["ls-files", "--full-name", "--others", "--exclude-standard", "-z", "--", "."])], {
                cwd: state.directory,
              }),
            ],
            { concurrency: 2 },
          )
          if (diff.code !== 0 || other.code !== 0) {
            yield* Effect.logWarning("failed to list snapshot files", {
              diffCode: diff.code,
              diffStderr: diff.stderr,
              otherCode: other.code,
              otherStderr: other.stderr,
            })
            return { completa: false }
          }

          const tracked = diff.text.split("\0").filter(Boolean)
          const untracked = other.text.split("\0").filter(Boolean)
          const all = Array.from(new Set([...tracked, ...untracked]))
          if (!all.length) {
            if (previo && previo.id === (yield* identidad(indice))) return { completa: true, arbol: previo.result }
            return { completa: true }
          }

          // Resolve source-repo ignore rules against the exact candidate set.
          // --no-index keeps this pattern-based even when a path is already tracked.
          const ignored = yield* ignore(all)

          // Remove newly-ignored files from snapshot index to prevent re-adding
          let completa = true
          if (ignored.size > 0) {
            const ignoredFiles = Array.from(ignored)
            yield* Effect.logInfo("removing gitignored files from snapshot", { count: ignoredFiles.length })
            completa = yield* drop(ignoredFiles)
          }

          const allow = all.filter((item) => !ignored.has(item))
          if (!allow.length) return { completa }

          // Los archivos ya guardados se actualizan o eliminan incluso si crecieron por encima del límite.
          const added = untracked.filter((item) => !ignored.has(item))
          const block = new Set(
            (yield* Effect.all(
              added.map((item) =>
                fs
                  .stat(path.join(state.worktree, item))
                  .pipe(Effect.catch(() => Effect.void))
                  .pipe(
                    Effect.map((stat) => {
                      if (!stat || stat.type !== "File") return
                      const size = typeof stat.size === "bigint" ? Number(stat.size) : stat.size
                      return size > limit ? item : undefined
                    }),
                  ),
              ),
              { concurrency: 8 },
            )).filter((item): item is string => Boolean(item)),
          )
          // El proyecto puede editar sus exclusiones mientras enumeramos los archivos.
          if ((yield* read(file)).trimEnd() !== rules) return
          if (block.size) yield* sync(rules, Array.from(block))
          // Stage only the allowed candidate paths so snapshot updates stay scoped.
          return { completa: (yield* stage(allow.filter((item) => !block.has(item)))) && completa }
        })

        /** Reintenta una vez si cambian las reglas o no se pudo determinar su ruta. */
        const add = Effect.fnUntraced(function* (exclude?: string, adelantar = false) {
          return (yield* updateIndex(exclude, adelantar)) ?? (yield* updateIndex()) ?? { completa: false }
        })

        const cleanup = Effect.fnUntraced(function* () {
          return yield* locked(
            Effect.gen(function* () {
              if (!(yield* enabled())) return
              if (!(yield* exists(state.gitdir))) return
              const result = yield* git(args(["gc", `--prune=${prune}`]), { cwd: state.directory })
              if (result.code !== 0) {
                yield* Effect.logWarning("cleanup failed", {
                  exitCode: result.code,
                  stderr: result.stderr,
                })
                return
              }
              yield* Effect.logInfo("cleanup", { prune })
            }),
          )
        })

        const capturar = Effect.fnUntraced(function* () {
          return yield* locked(
            Effect.gen(function* (): Effect.fn.Return<Captura> {
              if (!(yield* enabled())) return { hash: undefined, completa: false }
              const existed = yield* exists(state.gitdir)
              yield* fs.ensureDir(state.gitdir).pipe(Effect.orDie)
              let exclude: string | undefined
              if (!existed) {
                const [paths] = yield* Effect.all(
                  [origen(), git(["init"], { env: { GIT_DIR: state.gitdir, GIT_WORK_TREE: state.worktree } })],
                  { concurrency: 2 },
                )
                exclude = paths.exclude
                if (GitSeguro.activo()) {
                  // Lazunox (motor-18, B): la config del repositorio de fotos la escribe el motor entera (la misma de abajo, canónica) y la
                  // vuelve a imponer antes de cada uso.
                  GitSeguro.sanearRepoPropio(state.gitdir)
                } else {
                  yield* git(["--git-dir", state.gitdir, "config", "core.autocrlf", "false"])
                  yield* git(["--git-dir", state.gitdir, "config", "core.longpaths", "true"])
                  yield* git(["--git-dir", state.gitdir, "config", "core.symlinks", "true"])
                  yield* git(["--git-dir", state.gitdir, "config", "core.fsmonitor", "false"])
                  // Tuning for very large worktrees so the first add stays bounded.
                  yield* git(["--git-dir", state.gitdir, "config", "feature.manyFiles", "true"])
                  yield* git(["--git-dir", state.gitdir, "config", "index.version", "4"])
                  yield* git(["--git-dir", state.gitdir, "config", "index.threads", "true"])
                  yield* git(["--git-dir", state.gitdir, "config", "core.untrackedCache", "true"])
                }
                yield* seed(paths.source)
                yield* Effect.logInfo("initialized")
              }
              const medida = yield* add(exclude, existed && GitSeguro.activo())
              const result = medida.arbol ?? (yield* arbol())
              const hash = result.text.trim()
              if (!medida.arbol) {
                const id = medida.completa && result.code === 0 && hash ? yield* identidad(indice) : undefined
                confirmado = id ? { id, hash } : undefined
              }
              yield* Effect.logInfo("tracking", { hash, cwd: state.directory, git: state.gitdir })
              return { hash, completa: medida.completa && result.code === 0 }
            }),
          )
        })
        const track = () => capturar().pipe(Effect.map((c) => c.hash))

        const patchBase = Effect.fnUntraced(function* (hash: string) {
          return yield* locked(
            Effect.gen(function* () {
              yield* add()
              const result = yield* git(
                // Lazunox: sin `--no-renames` git junta un cambio de nombre y solo da el destino: Deshacer no devolvía el original.
                [
                  ...quote,
                  ...args(["diff", "--cached", "--no-ext-diff", "--no-renames", "--name-only", "-z", hash, "--", "."]),
                ],
                {
                  cwd: state.directory,
                },
              )
              if (result.code !== 0) {
                yield* Effect.logWarning("failed to get diff", { hash, exitCode: result.code })
                return { hash, files: [] as string[], fallo: true }
              }
              return { hash, fallo: false, files: yield* visibles(result.text) }
            }),
          )
        })

        const visibles = Effect.fnUntraced(function* (salida: string) {
          const files = salida.split("\0").filter(Boolean)

          // Hide ignored-file removals from the user-facing patch output.
          const ignored = yield* ignore(files)

          return files
            .filter((item) => !ignored.has(item))
            .map((x) => path.join(state.worktree, x).replaceAll("\\", "/"))
        })

        const patch = Effect.fnUntraced(function* (hash: string) {
          const r = yield* patchBase(hash)
          return { hash: r.hash, files: r.files }
        })

        const patchHasta = Effect.fnUntraced(function* (from: string, captura: Captura) {
          if (!captura.completa || !captura.hash) return yield* patch(from)
          if (captura.hash === from) return { hash: from, files: [] as string[] }
          const result = yield* git(
            [
              ...quote,
              ...args(["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", from, captura.hash, "--", "."]),
            ],
            { cwd: state.directory },
          )
          if (result.code !== 0) return yield* patch(from)
          return { hash: from, files: yield* visibles(result.text) }
        })

        const validHash = (hash: string) => /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(hash)

        const has = Effect.fnUntraced(function* (hash: string) {
          if (!validHash(hash)) return false
          if (!(yield* exists(state.gitdir))) return false
          const result = yield* git([...core, ...args(["cat-file", "-e", `${hash}^{tree}`])], { cwd: state.worktree })
          return result.code === 0
        })

        const expired = (hash: string) =>
          new ExpiredError({
            hash,
            message: `El punto de control ${hash.slice(0, 12)} ya no existe (caducó o se limpió). No se cambió ningún archivo.`,
          })

        const patchEstricto = Effect.fnUntraced(function* (hash: string) {
          if (!(yield* has(hash))) return yield* Effect.fail(expired(hash))
          const r = yield* patchBase(hash)
          if (r.fallo) return yield* Effect.fail(expired(hash))
          return { hash: r.hash, files: r.files }
        })

        /**
         * Guardia de rutas para TODA escritura o borrado: el archivo tiene que estar dentro de la carpeta del
         * proyecto, no puede ser parte de `.git` y ninguna carpeta del camino puede ser un enlace simbólico
         * (se revisa cada componente con lstat, igual que los puntos de restauración de la app).
         */
        const safe = (file: string) =>
          Effect.promise(async (): Promise<{ ok: true; rel: string; abs: string } | { ok: false; motivo: string }> => {
            const abs = path.resolve(state.worktree, file)
            const rel = path.relative(state.worktree, abs)
            if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
              return { ok: false, motivo: "fuera-del-proyecto" }
            }
            const parts = rel.split(path.sep)
            if (parts.some((part) => part.toLowerCase() === ".git")) return { ok: false, motivo: "git" }
            let current = state.worktree
            for (const part of parts.slice(0, -1)) {
              current = path.join(current, part)
              const stat = await fsp.lstat(current).catch((error: NodeJS.ErrnoException) => error)
              if (stat instanceof Error) {
                if (stat.code === "ENOENT") break // no existe: git lo crea; más allá no hay nada que seguir
                return { ok: false, motivo: "inaccesible" }
              }
              if (stat.isSymbolicLink()) return { ok: false, motivo: "enlace-simbolico" }
              // Un archivo normal en el lugar de una carpeta (cambio archivo/carpeta): git lo sustituye; más allá no hay nada.
              if (!stat.isDirectory()) break
            }
            return { ok: true, rel: parts.join("/"), abs }
          })

        /** Un enlace simbólico del árbol solo se restaura si apunta dentro del proyecto. */
        const linkInside = Effect.fnUntraced(function* (hash: string, rel: string, abs: string) {
          const blob = yield* git([...core, ...args(["cat-file", "blob", `${hash}:${rel}`])], { cwd: state.worktree })
          if (blob.code !== 0) return false
          const target = blob.text
          if (!target || target.includes("\0")) return false
          const resolved = path.resolve(path.dirname(abs), target)
          const back = path.relative(state.worktree, resolved)
          return !!back && back !== ".." && !back.startsWith(`..${path.sep}`) && !path.isAbsolute(back)
        })

        type Located = { mode: string; type: string } | "ausente" | "error"

        /** Qué había en `rel` dentro del árbol. «ausente» solo si el árbol existe Y de verdad no tenía ese camino. */
        const locate = Effect.fnUntraced(function* (hash: string, rel: string) {
          const listed = yield* git([...core, ...args(["ls-tree", "-z", hash, "--", rel])], { cwd: state.worktree })
          if (listed.code !== 0) return "error" as Located
          for (const row of listed.text.split("\0").filter(Boolean)) {
            const tab = row.indexOf("\t")
            if (tab < 0) continue
            if (row.slice(tab + 1) !== rel) continue
            const [mode, type] = row.slice(0, tab).split(" ")
            return { mode: mode ?? "", type: type ?? "" } as Located
          }
          // ls-tree no lo listó: se confirma con cat-file (sin comodines) antes de decir «no existía».
          const probe = yield* git([...core, ...args(["cat-file", "-e", `${hash}:${rel}`])], { cwd: state.worktree })
          if (probe.code === 0) return "error" as Located
          return "ausente" as Located
        })

        /**
         * Núcleo de revert/restoreFiles. Orden: (1) comprobar que TODOS los árboles existen (si falta uno, error y
         * no se toca nada), (2) borrados de lo que no existía, (3) restauraciones. Falta de objeto o fallo de git
         * NUNCA se interpreta como «no existía».
         */
        const apply = Effect.fnUntraced(function* (ops: { hash: string; file: string }[]) {
          const report: { restaurados: string[]; borrados: string[]; omitidos: { file: string; motivo: string }[] } = {
            restaurados: [],
            borrados: [],
            omitidos: [],
          }
          if (!ops.length) return report
          for (const hash of new Set(ops.map((op) => op.hash))) {
            if (!(yield* has(hash))) return yield* Effect.fail(expired(hash))
          }

          const clash = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
          const relOf = (file: string) =>
            path.relative(state.worktree, path.resolve(state.worktree, file)).replaceAll("\\", "/")

          // Tandas de archivos del mismo árbol cuyas rutas no se afectan entre sí; se respeta el orden de los parches.
          const runs: { hash: string; files: string[] }[] = []
          for (const op of ops) {
            const last = runs[runs.length - 1]
            const rel = relOf(op.file)
            if (
              last &&
              last.hash === op.hash &&
              last.files.length < 100 &&
              !last.files.some((item) => clash(relOf(item), rel))
            ) {
              last.files.push(op.file)
              continue
            }
            runs.push({ hash: op.hash, files: [op.file] })
          }

          for (const run of runs) {
            const hash = run.hash
            const toDelete: { rel: string; abs: string }[] = []
            const toRestore: { rel: string; abs: string }[] = []
            for (const file of run.files) {
              const check = yield* safe(file)
              if (!check.ok) {
                report.omitidos.push({ file, motivo: check.motivo })
                continue
              }
              const found = yield* locate(hash, check.rel)
              if (found === "error") {
                report.omitidos.push({ file: check.rel, motivo: "no-se-pudo-leer-el-punto" })
                continue
              }
              if (found === "ausente") {
                toDelete.push({ rel: check.rel, abs: check.abs })
                continue
              }
              if (found.type !== "blob") {
                report.omitidos.push({
                  file: check.rel,
                  motivo: found.type === "commit" ? "submodulo" : "era-una-carpeta",
                })
                continue
              }
              if (found.mode === "120000" && !(yield* linkInside(hash, check.rel, check.abs))) {
                report.omitidos.push({ file: check.rel, motivo: "enlace-fuera-del-proyecto" })
                continue
              }
              toRestore.push({ rel: check.rel, abs: check.abs })
            }

            for (const item of toDelete) {
              yield* Effect.logInfo("file did not exist in snapshot, deleting", { file: item.rel, hash })
              // Solo el archivo exacto (unlink): nunca recursivo, nunca una carpeta.
              const result = yield* Effect.promise(() =>
                fsp.unlink(item.abs).then(
                  () => "ok" as const,
                  (error: NodeJS.ErrnoException) => error.code ?? "error",
                ),
              )
              if (result === "ok") report.borrados.push(item.rel)
              else if (result === "ENOENT") continue
              else
                report.omitidos.push({
                  file: item.rel,
                  motivo: result === "EISDIR" || result === "EPERM" ? "es-carpeta" : "no-se-pudo-borrar",
                })
            }

            if (!toRestore.length) continue
            const batch = yield* git(
              [...core, ...args(["checkout", hash, "--pathspec-from-file=-", "--pathspec-file-nul"])],
              { cwd: state.worktree, stdin: encodeTopLevelLiteralPathspecs(toRestore.map((item) => item.rel)) },
            )
            if (batch.code === 0) {
              report.restaurados.push(...toRestore.map((item) => item.rel))
              continue
            }
            yield* Effect.logInfo("batched checkout failed, falling back to single-file revert", {
              hash,
              files: toRestore.length,
            })
            for (const item of toRestore) {
              const one = yield* git(
                [...core, ...args(["checkout", hash, "--pathspec-from-file=-", "--pathspec-file-nul"])],
                { cwd: state.worktree, stdin: encodeTopLevelLiteralPathspecs([item.rel]) },
              )
              if (one.code === 0) report.restaurados.push(item.rel)
              else {
                // Existía en el punto pero git no pudo escribirlo: se deja como está, NO se borra.
                yield* Effect.logWarning("file existed in snapshot but checkout failed, keeping", {
                  file: item.rel,
                  hash,
                  stderr: one.stderr,
                })
                report.omitidos.push({ file: item.rel, motivo: "no-se-pudo-restaurar" })
              }
            }
          }
          return report
        })

        // Compatibilidad: restaura el árbol ENTERO. La sesión ya no lo usa (usa restoreFiles con la lista exacta).
        const restore = Effect.fnUntraced(function* (snapshot: string) {
          return yield* locked(
            Effect.gen(function* () {
              yield* Effect.logInfo("restore", { commit: snapshot })
              if (!(yield* has(snapshot))) return yield* Effect.fail(expired(snapshot))
              const result = yield* git([...core, ...args(["read-tree", snapshot])], { cwd: state.worktree })
              if (result.code === 0) {
                const checkout = yield* git([...core, ...args(["checkout-index", "-a", "-f"])], {
                  cwd: state.worktree,
                })
                if (checkout.code === 0) return
                yield* Effect.logError("failed to restore snapshot", {
                  snapshot,
                  exitCode: checkout.code,
                  stderr: checkout.stderr,
                })
                return
              }
              yield* Effect.logError("failed to restore snapshot", {
                snapshot,
                exitCode: result.code,
                stderr: result.stderr,
              })
            }),
          )
        })

        const restoreFiles = Effect.fnUntraced(function* (tree: string, files: string[]) {
          return yield* locked(apply(files.map((file) => ({ hash: tree, file }))))
        })

        const revert = Effect.fnUntraced(function* (patches: Patch[]) {
          return yield* locked(
            Effect.gen(function* () {
              const ops: { hash: string; file: string }[] = []
              const seen = new Set<string>()
              for (const item of patches) {
                for (const file of item.files) {
                  if (seen.has(file)) continue
                  seen.add(file)
                  ops.push({ hash: item.hash, file })
                }
              }
              return yield* apply(ops)
            }),
          )
        })

        const refOk = (ref: string) =>
          /^refs\/lazunox\/[A-Za-z0-9_.\/-]+$/.test(ref) &&
          !ref.includes("..") &&
          !ref.endsWith("/") &&
          !ref.endsWith(".lock")

        const hasMany = Effect.fnUntraced(function* (hashes: string[]) {
          const found = new Set<string>()
          const valid = Array.from(new Set(hashes.filter(validHash)))
          if (!valid.length || !(yield* exists(state.gitdir))) return found
          const result = yield* git([...core, ...args(["cat-file", "--batch-check=%(objectname) %(objecttype)"])], {
            cwd: state.worktree,
            stdin: valid.map((hash) => `${hash}^{tree}`).join("\n") + "\n",
          })
          if (result.code !== 0) return found
          const lines = result.text.split("\n").filter(Boolean)
          // Una línea por entrada, en el mismo orden. «missing» = no existe.
          lines.forEach((line, index) => {
            const hash = valid[index]
            if (hash && !line.endsWith(" missing") && line.endsWith(" tree")) found.add(hash)
          })
          return found
        })

        const keep = Effect.fnUntraced(function* (ref: string, tree: string) {
          if (!refOk(ref) || !validHash(tree)) return false
          return yield* locked(
            Effect.gen(function* () {
              // El resumen vuelve a conservar los árboles de los pasos anteriores. Comprobar a la vez
              // árbol y referencia en Git, sin caché. Las referencias móviles de deshacer siguen usando has.
              let existe = false
              if (ref.endsWith("/" + tree)) {
                const check = yield* git([...core, ...args(["cat-file", "--batch-check=%(objectname) %(objecttype)"])], {
                  cwd: state.worktree,
                  stdin: `${tree}^{tree}\n${ref}\n`,
                })
                const [objeto, actual] = check.text.split(/\r?\n/)
                existe = check.code === 0 && objeto === `${tree} tree`
                if (existe && !check.stderr && actual === objeto) return true
              }
              if (!existe && !(yield* has(tree))) return false
              const result = yield* git([...core, ...args(["update-ref", ref, tree])], { cwd: state.worktree })
              if (result.code !== 0) {
                yield* Effect.logWarning("failed to keep snapshot ref", { ref, stderr: result.stderr })
                return false
              }
              return true
            }),
          )
        })

        const refs = Effect.fnUntraced(function* (prefix: string) {
          if (!refOk(prefix.endsWith("/") ? prefix + "x" : prefix) || !(yield* exists(state.gitdir))) return []
          const result = yield* git([...core, ...args(["for-each-ref", "--format=%(refname) %(objectname)", prefix])], {
            cwd: state.worktree,
          })
          if (result.code !== 0) return []
          return result.text
            .split("\n")
            .filter(Boolean)
            .flatMap((line) => {
              const [ref, tree] = line.split(" ")
              return ref && tree ? [{ ref, tree }] : []
            })
        })

        const forget = Effect.fnUntraced(function* (prefix: string) {
          return yield* locked(
            Effect.gen(function* () {
              const list = yield* refs(prefix)
              if (!list.length) return 0
              const result = yield* git([...core, ...args(["update-ref", "--stdin", "-z"])], {
                cwd: state.worktree,
                stdin: list.map((item) => `delete ${item.ref}\0\0`).join(""),
              })
              if (result.code !== 0) {
                yield* Effect.logWarning("failed to delete snapshot refs", { prefix, stderr: result.stderr })
                return 0
              }
              return list.length
            }),
          )
        })

        const numstat = Effect.fnUntraced(function* (from: string, to: string) {
          if (from === to || !validHash(from) || !validHash(to)) return []
          const [names, nums] = yield* Effect.all(
            [
              git(
                [
                  ...quote,
                  ...args(["diff", "--no-ext-diff", "--name-status", "--no-renames", "-z", from, to, "--", "."]),
                ],
                {
                  cwd: state.directory,
                },
              ),
              git(
                [...quote, ...args(["diff", "--no-ext-diff", "--no-renames", "--numstat", "-z", from, to, "--", "."])],
                {
                  cwd: state.directory,
                },
              ),
            ],
            { concurrency: 2 },
          )
          if (names.code !== 0 || nums.code !== 0) return []
          const status = new Map<string, FilaNumstat["status"]>()
          const tokens = names.text.split("\0").filter(Boolean)
          for (let i = 0; i + 1 < tokens.length; i += 2) {
            const code = tokens[i]!
            status.set(tokens[i + 1]!, code.startsWith("A") ? "added" : code.startsWith("D") ? "deleted" : "modified")
          }
          const rows: FilaNumstat[] = []
          for (const entry of nums.text.split("\0").filter(Boolean)) {
            const [adds, dels, ...rest] = entry.split("\t")
            const file = rest.join("\t")
            if (!file) continue
            const binary = adds === "-" && dels === "-"
            const additions = binary ? 0 : parseInt(adds ?? "0")
            const deletions = binary ? 0 : parseInt(dels ?? "0")
            rows.push({
              file,
              status: status.get(file) ?? "modified",
              additions: Number.isFinite(additions) ? additions : 0,
              deletions: Number.isFinite(deletions) ? deletions : 0,
              binary,
            })
          }
          const ignored = yield* ignore(rows.map((row) => row.file))
          return ignored.size ? rows.filter((row) => !ignored.has(row.file)) : rows
        })

        const fileDiff = Effect.fnUntraced(function* (from: string, to: string, file: string, maxBytes: number) {
          if (!validHash(from) || !validHash(to)) return { patch: "", binary: false, truncated: false, fallo: true }
          const result = yield* git(
            [
              ...quote,
              ...args([
                "diff",
                "--no-ext-diff",
                "--no-renames",
                "--no-color",
                "-U3",
                from,
                to,
                "--",
                `:(top,literal)${file}`,
              ]),
            ],
            { cwd: state.directory },
          )
          if (result.code !== 0) {
            yield* Effect.logWarning("failed to read file diff", { exitCode: result.code, stderr: result.stderr })
            return { patch: "", binary: false, truncated: false, fallo: true }
          }
          if (/^Binary files .* differ$/m.test(result.text) || result.text.includes("GIT binary patch")) {
            return { patch: "", binary: true, truncated: false }
          }
          const bytes = Buffer.from(result.text, "utf8")
          if (bytes.length <= maxBytes) return { patch: result.text, binary: false, truncated: false }
          return { patch: bytes.subarray(0, maxBytes).toString("utf8"), binary: false, truncated: true }
        })

        const commitsSince = Effect.fnUntraced(function* (sinceMs: number) {
          const iso = new Date(sinceMs).toISOString()
          // Lectura pura del repositorio de la persona (sin tocar nada).
          const result = yield* git(
            [...core, "log", `--since=${iso}`, "--max-count=50", "--format=%H%x1f%s%x1e", "HEAD"],
            { cwd: state.worktree },
          )
          if (result.code !== 0) return []
          return result.text
            .split("\x1e")
            .map((item) => item.trim())
            .filter(Boolean)
            .flatMap((item) => {
              const [hash, asunto] = item.split("\x1f")
              return hash ? [{ hash, asunto: asunto ?? "" }] : []
            })
        })

        const diff = Effect.fnUntraced(function* (hash: string) {
          return yield* locked(
            Effect.gen(function* () {
              yield* add()
              const result = yield* git([...quote, ...args(["diff", "--cached", "--no-ext-diff", hash, "--", "."])], {
                cwd: state.worktree,
              })
              if (result.code !== 0) {
                yield* Effect.logWarning("failed to get diff", {
                  hash,
                  exitCode: result.code,
                  stderr: result.stderr,
                })
                return ""
              }
              return result.text.trim()
            }),
          )
        })

        const diffFull = Effect.fnUntraced(function* (from: string, to: string) {
          // El resumen del paso compara árboles ya guardados. Si es el mismo, no ocupa el
          // candado de la próxima captura. Una captura incompleta se sigue comprobando en patchHasta.
          if (from === to && validHash(from)) return []
          return yield* locked(
            Effect.gen(function* () {
              type Row = {
                file: string
                status: "added" | "deleted" | "modified"
                binary: boolean
                additions: number
                deletions: number
              }

              type Ref = {
                file: string
                side: "before" | "after"
                ref: string
              }

              const show = Effect.fnUntraced(function* (row: Row) {
                if (row.binary) return ["", ""]
                if (row.status === "added") {
                  return [
                    "",
                    yield* git([...cfg, ...args(["show", `${to}:${row.file}`])]).pipe(Effect.map((item) => item.text)),
                  ]
                }
                if (row.status === "deleted") {
                  return [
                    yield* git([...cfg, ...args(["show", `${from}:${row.file}`])]).pipe(
                      Effect.map((item) => item.text),
                    ),
                    "",
                  ]
                }
                return yield* Effect.all(
                  [
                    git([...cfg, ...args(["show", `${from}:${row.file}`])]).pipe(Effect.map((item) => item.text)),
                    git([...cfg, ...args(["show", `${to}:${row.file}`])]).pipe(Effect.map((item) => item.text)),
                  ],
                  { concurrency: 2 },
                )
              })

              const load = Effect.fnUntraced(
                function* (rows: Row[]) {
                  const refs = rows.flatMap((row) => {
                    if (row.binary) return []
                    if (row.status === "added")
                      return [{ file: row.file, side: "after", ref: `${to}:${row.file}` } satisfies Ref]
                    if (row.status === "deleted") {
                      return [{ file: row.file, side: "before", ref: `${from}:${row.file}` } satisfies Ref]
                    }
                    return [
                      { file: row.file, side: "before", ref: `${from}:${row.file}` } satisfies Ref,
                      { file: row.file, side: "after", ref: `${to}:${row.file}` } satisfies Ref,
                    ]
                  })
                  if (!refs.length) return new Map<string, { before: string; after: string }>()

                  const c = comando([...cfg, ...args(["cat-file", "--batch"])])
                  const batch = yield* appProcess.run(
                    ChildProcess.make("git", c.args, {
                      cwd: state.directory,
                      env: c.env,
                      extendEnv: false,
                    }),
                    { stdin: refs.map((item) => item.ref).join("\n") + "\n" },
                  )
                  if (batch.exitCode !== 0) {
                    yield* Effect.logInfo(
                      "git cat-file --batch failed during snapshot diff, falling back to per-file git show",
                      {
                        stderr: batch.stderr.toString("utf8"),
                        refs: refs.length,
                      },
                    )
                    return
                  }
                  const out = batch.stdout

                  const fail = (msg: string, extra?: Record<string, string>) => {
                    return undefined
                  }

                  const map = new Map<string, { before: string; after: string }>()
                  const dec = new TextDecoder()
                  let i = 0
                  for (const ref of refs) {
                    let end = i
                    while (end < out.length && out[end] !== 10) end += 1
                    if (end >= out.length) {
                      return fail(
                        "git cat-file --batch returned a truncated header during snapshot diff, falling back to per-file git show",
                      )
                    }

                    const head = dec.decode(out.slice(i, end))
                    i = end + 1
                    const hit = map.get(ref.file) ?? { before: "", after: "" }
                    if (head.endsWith(" missing")) {
                      map.set(ref.file, hit)
                      continue
                    }

                    const match = head.match(/^[0-9a-f]+ blob (\d+)$/)
                    if (!match) {
                      return fail(
                        "git cat-file --batch returned an unexpected header during snapshot diff, falling back to per-file git show",
                        { head },
                      )
                    }

                    const size = Number(match[1])
                    if (!Number.isInteger(size) || size < 0 || i + size >= out.length || out[i + size] !== 10) {
                      return fail(
                        "git cat-file --batch returned truncated content during snapshot diff, falling back to per-file git show",
                        { head },
                      )
                    }

                    const text = dec.decode(out.slice(i, i + size))
                    if (ref.side === "before") hit.before = text
                    if (ref.side === "after") hit.after = text
                    map.set(ref.file, hit)
                    i += size + 1
                  }

                  if (i !== out.length) {
                    return fail(
                      "git cat-file --batch returned trailing data during snapshot diff, falling back to per-file git show",
                    )
                  }

                  return map
                },
                Effect.scoped,
                Effect.catch(() =>
                  Effect.succeed<Map<string, { before: string; after: string }> | undefined>(undefined),
                ),
              )

              const result: FileDiff[] = []
              const status = new Map<string, "added" | "deleted" | "modified">()

              const statuses = yield* git(
                [...quote, ...args(["diff", "--no-ext-diff", "--name-status", "--no-renames", from, to, "--", "."])],
                { cwd: state.directory },
              )

              for (const line of statuses.text.trim().split("\n")) {
                if (!line) continue
                const [code, file] = line.split("\t")
                if (!code || !file) continue
                status.set(file, code.startsWith("A") ? "added" : code.startsWith("D") ? "deleted" : "modified")
              }

              const numstat = yield* git(
                [...quote, ...args(["diff", "--no-ext-diff", "--no-renames", "--numstat", from, to, "--", "."])],
                {
                  cwd: state.directory,
                },
              )

              const rows = numstat.text
                .trim()
                .split("\n")
                .filter(Boolean)
                .flatMap((line) => {
                  const [adds, dels, file] = line.split("\t")
                  if (!file) return []
                  const binary = adds === "-" && dels === "-"
                  const additions = binary ? 0 : parseInt(adds)
                  const deletions = binary ? 0 : parseInt(dels)
                  return [
                    {
                      file,
                      status: status.get(file) ?? "modified",
                      binary,
                      additions: Number.isFinite(additions) ? additions : 0,
                      deletions: Number.isFinite(deletions) ? deletions : 0,
                    } satisfies Row,
                  ]
                })

              // Hide ignored-file removals from the user-facing diff output.
              const ignored = yield* ignore(rows.map((r) => r.file))
              if (ignored.size > 0) {
                const filtered = rows.filter((r) => !ignored.has(r.file))
                rows.length = 0
                rows.push(...filtered)
              }

              const step = 100
              const patch = (file: string, before: string, after: string) =>
                formatPatch(structuredPatch(file, file, before, after, "", "", { context: Number.MAX_SAFE_INTEGER }))

              for (let i = 0; i < rows.length; i += step) {
                const run = rows.slice(i, i + step)
                const text = yield* load(run)

                for (const row of run) {
                  const hit = text?.get(row.file) ?? { before: "", after: "" }
                  const [before, after] = row.binary ? ["", ""] : text ? [hit.before, hit.after] : yield* show(row)
                  result.push({
                    file: row.file,
                    patch: row.binary ? "" : patch(row.file, before, after),
                    additions: row.additions,
                    deletions: row.deletions,
                    status: row.status,
                  })
                }
              }

              return result
            }),
          )
        })

        yield* cleanup().pipe(
          Effect.catchCause((cause) => Effect.logError("cleanup loop failed", { cause: Cause.pretty(cause) })),
          Effect.repeat(Schedule.spaced(Duration.hours(1))),
          Effect.delay(Duration.minutes(1)),
          Effect.forkScoped,
        )

        return {
          cleanup,
          track,
          capturar,
          patch,
          patchHasta,
          patchEstricto,
          restore,
          restoreFiles,
          has,
          hasMany,
          keep,
          refs,
          forget,
          numstat,
          fileDiff,
          commitsSince,
          revert,
          diff,
          diffFull,
        }
      }),
    )

    return Service.of({
      init: Effect.fn("Snapshot.init")(function* () {
        yield* InstanceState.get(state)
      }),
      cleanup: Effect.fn("Snapshot.cleanup")(function* () {
        return yield* InstanceState.useEffect(state, (s) => s.cleanup())
      }),
      track: Effect.fn("Snapshot.track")(function* () {
        return yield* InstanceState.useEffect(state, (s) => s.track())
      }),
      capturar: Effect.fn("Snapshot.capturar")(function* () {
        return yield* InstanceState.useEffect(state, (s) => s.capturar())
      }),
      patch: Effect.fn("Snapshot.patch")(function* (hash: string) {
        return yield* InstanceState.useEffect(state, (s) => s.patch(hash))
      }),
      patchHasta: Effect.fn("Snapshot.patchHasta")(function* (from: string, captura: Captura) {
        return yield* InstanceState.useEffect(state, (s) => s.patchHasta(from, captura))
      }),
      patchEstricto: Effect.fn("Snapshot.patchEstricto")(function* (hash: string) {
        return yield* InstanceState.useEffect(state, (s) => s.patchEstricto(hash))
      }),
      restore: Effect.fn("Snapshot.restore")(function* (snapshot: string) {
        return yield* InstanceState.useEffect(state, (s) => s.restore(snapshot))
      }),
      restoreFiles: Effect.fn("Snapshot.restoreFiles")(function* (tree: string, files: string[]) {
        return yield* InstanceState.useEffect(state, (s) => s.restoreFiles(tree, files))
      }),
      hasMany: Effect.fn("Snapshot.hasMany")(function* (hashes: string[]) {
        return yield* InstanceState.useEffect(state, (s) => s.hasMany(hashes))
      }),
      keep: Effect.fn("Snapshot.keep")(function* (ref: string, tree: string) {
        return yield* InstanceState.useEffect(state, (s) => s.keep(ref, tree))
      }),
      refs: Effect.fn("Snapshot.refs")(function* (prefix: string) {
        return yield* InstanceState.useEffect(state, (s) => s.refs(prefix))
      }),
      forget: Effect.fn("Snapshot.forget")(function* (prefix: string) {
        return yield* InstanceState.useEffect(state, (s) => s.forget(prefix))
      }),
      numstat: Effect.fn("Snapshot.numstat")(function* (from: string, to: string) {
        return yield* InstanceState.useEffect(state, (s) => s.numstat(from, to))
      }),
      fileDiff: Effect.fn("Snapshot.fileDiff")(function* (from: string, to: string, file: string, maxBytes: number) {
        return yield* InstanceState.useEffect(state, (s) => s.fileDiff(from, to, file, maxBytes))
      }),
      commitsSince: Effect.fn("Snapshot.commitsSince")(function* (sinceMs: number) {
        return yield* InstanceState.useEffect(state, (s) => s.commitsSince(sinceMs))
      }),
      has: Effect.fn("Snapshot.has")(function* (hash: string) {
        return yield* InstanceState.useEffect(state, (s) => s.has(hash))
      }),
      revert: Effect.fn("Snapshot.revert")(function* (patches: Patch[]) {
        return yield* InstanceState.useEffect(state, (s) => s.revert(patches))
      }),
      diff: Effect.fn("Snapshot.diff")(function* (hash: string) {
        return yield* InstanceState.useEffect(state, (s) => s.diff(hash))
      }),
      diffFull: Effect.fn("Snapshot.diffFull")(function* (from: string, to: string) {
        return yield* InstanceState.useEffect(state, (s) => s.diffFull(from, to))
      }),
    })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [FSUtil.node, AppProcess.node, Config.node],
})

export * as Snapshot from "."
