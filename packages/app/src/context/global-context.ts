import { createSimpleContext } from "@opencode-ai/ui/context"
import { type Accessor, createMemo } from "solid-js"
import type { Global } from "./global"
import { useLanguage } from "./language"
import { type ServerConnection, useServer } from "./server"

export const { use: useGlobal, provider: GlobalContextProvider } = createSimpleContext({
  name: "Global",
  init: (props: { value: Global }) => props.value,
})

// Keep the subtree mounted when a draft switches servers.
export function createServerContext<K extends "sdk" | "sync">(name: string, key: K) {
  return createSimpleContext({
    name,
    init: (props: { server?: Accessor<ServerConnection.Any | undefined> }) => {
      const global = useGlobal()
      const language = useLanguage()
      const server = useServer()

      return createMemo(() => {
        const conn = props.server?.() ?? server.current
        if (!conn) throw new Error(language.t("error.serverSDK.noServerAvailable"))
        return global.ensureServerCtx(conn)[key]
      })
    },
  })
}
