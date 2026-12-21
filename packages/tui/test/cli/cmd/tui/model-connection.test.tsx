/** @jsxImportSource @opentui/solid */
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { useRenderer } from "@opentui/solid"
import { expect, test } from "bun:test"
import { onCleanup, onMount } from "solid-js"
import { DialogModel } from "../../../../src/component/dialog-model"
import { TuiConfigProvider } from "../../../../src/config"
import { LocalProvider } from "../../../../src/context/local"
import { RouteProvider } from "../../../../src/context/route"
import { ThemeProvider } from "../../../../src/context/theme"
import { OpencodeKeymapProvider, registerOpencodeKeymap } from "../../../../src/keymap"
import { DialogProvider, useDialog } from "../../../../src/ui/dialog"
import { Toast, ToastProvider } from "../../../../src/ui/toast"
import { tmpdir } from "../../../fixture/fixture"
import { createTuiResolvedConfig } from "../../../fixture/tui-runtime"
import { json, mount, wait } from "./sync-fixture"

function OpenModels() {
  const dialog = useDialog()
  onMount(() => dialog.replace(() => <DialogModel />))
  return <Toast />
}

function Harness() {
  const renderer = useRenderer()
  const keymap = createDefaultOpenTuiKeymap(renderer)
  const config = createTuiResolvedConfig()
  onCleanup(registerOpencodeKeymap(keymap, renderer, config))
  return (
    <OpencodeKeymapProvider keymap={keymap}>
      <TuiConfigProvider config={config}>
        <ToastProvider>
          <RouteProvider>
            <ThemeProvider mode="dark">
              <LocalProvider>
                <DialogProvider>
                  <OpenModels />
                </DialogProvider>
              </LocalProvider>
            </ThemeProvider>
          </RouteProvider>
        </ToastProvider>
      </TuiConfigProvider>
    </OpencodeKeymapProvider>
  )
}

test.each(["api", "code", "auto", "custom"])("model picker handles %s provider connections", async (method) => {
  await using state = await tmpdir()
  await Bun.write(state.path + "/kv.json", "{}")
  const calls: string[] = []
  const all =
    method === "custom"
      ? []
      : [
          { id: "alpha", name: "Alpha" },
          { id: "beta", name: "Beta" },
        ]
  const { app } = await mount(
    (url) => {
      const ready = calls.includes("/instance/dispose")
      if (url.pathname === "/agent") return json([{ name: "build", mode: "primary" }])
      if (url.pathname === "/provider") return json({ all, default: {}, connected: ready ? ["alpha"] : [] })
      if (url.pathname === "/config/providers") {
        const providers = all.map((provider) => ({
          ...provider,
          models: {
            demo: { id: "demo", name: provider.name + " model", providerID: provider.id, release_date: "2026-01-01" },
          },
        }))
        return json({ providers: ready ? providers : [], default: {} })
      }
      if (url.pathname === "/provider/auth" && (method === "code" || method === "auto")) {
        return json({ alpha: [{ type: "oauth", label: "Sign in" }] })
      }
      if (url.pathname === "/provider/alpha/oauth/authorize") {
        return json({ method, url: "https://example.invalid", instructions: "Sign in" })
      }
      if (["/auth/alpha", "/auth/x", "/provider/alpha/oauth/callback", "/instance/dispose"].includes(url.pathname)) {
        calls.push(url.pathname)
        return json(true)
      }
    },
    state.path,
    Harness,
  )

  async function frame(title: string) {
    await wait(async () => {
      await app.renderOnce()
      return app.captureCharFrame().includes(title)
    })
  }

  try {
    await frame("Select model")
    if (method === "code") {
      app.mockInput.pressKey("l")
      await frame("Alpha")
      expect(app.captureCharFrame()).not.toContain("Beta")
    }
    if (method !== "code") {
      app.mockInput.pressKey("a", { ctrl: true })
      await frame("Connect a provider")
    }
    app.mockInput.pressEnter()
    if (method === "custom") {
      await frame("Provider id")
      app.mockInput.pressKey("x")
      app.mockInput.pressEnter()
    }
    if (method !== "auto") {
      await frame(method === "code" ? "Authorization code" : "API key")
      app.mockInput.pressKey("x")
      app.mockInput.pressEnter()
    }
    if (method === "custom") {
      await frame("Saved credential for x")
      expect(calls).toEqual(["/auth/x", "/instance/dispose"])
      expect(app.captureCharFrame()).not.toContain("Select model")
      return
    }
    await frame("Alpha model")
    expect(calls).toEqual([method === "api" ? "/auth/alpha" : "/provider/alpha/oauth/callback", "/instance/dispose"])
    expect(app.captureCharFrame()).not.toContain("Beta model")
  } finally {
    app.renderer.destroy()
  }
})
