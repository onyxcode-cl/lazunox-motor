import { Effect } from "effect"
import { effectCmd } from "../effect-cmd"
import { withNetworkOptions, resolveNetworkOptions } from "../network"
import { Flag } from "@opencode-ai/core/flag/flag"
import { ENGINE_NAME } from "@opencode-ai/core/installation/brand"

export const ServeCommand = effectCmd({
  command: "serve",
  builder: (yargs) => withNetworkOptions(yargs),
  describe: `start the ${ENGINE_NAME} server without an interface`,
  // Server loads instances per-request via x-opencode-directory header — no
  // need for an ambient project InstanceContext at startup.
  instance: false,
  handler: Effect.fn("Cli.serve")(function* (args) {
    const { Server } = yield* Effect.promise(() => import("../../server/server"))
    if (!Flag.OPENCODE_SERVER_PASSWORD) {
      console.log(`Warning: ${ENGINE_NAME} has no server password. Set OPENCODE_SERVER_PASSWORD to require one.`)
    }
    const opts = yield* resolveNetworkOptions(args)
    const server = yield* Effect.promise(() => Server.listen(opts))
    // The SDK recognizes the original readiness prefix on a piped stdout stream.
    const listener = process.stdout.isTTY ? ENGINE_NAME : "opencode"
    console.log(`${listener} server listening on http://${server.hostname}:${server.port}`)

    yield* Effect.never
  }),
})
