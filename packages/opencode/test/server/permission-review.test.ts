import { expect, test } from "bun:test"
import { ConfigProvider, Layer } from "effect"
import { HttpRouter } from "effect/unstable/http"
import { HttpApiApp } from "@/server/routes/instance/httpapi/server"
import { tmpdir } from "../fixture/fixture"

// In-process HTTP transport exercises the real route tree without opening a listening socket.
test("permission review routes reject missing requests and enforce authentication", async () => {
  await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })
  const web = HttpRouter.toWebHandler(
    HttpApiApp.routes.pipe(
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ OPENCODE_SERVER_PASSWORD: "review-test" }))),
    ),
    { disableLogger: true },
  )
  try {
    for (const pathname of [
      "/permission/per_missing/review",
      "/api/session/ses_missing/permission/per_missing/review",
    ]) {
      const request = (authorization?: string) =>
        web.handler(
          new Request(`http://localhost${pathname}`, {
            method: "POST",
            headers: { "x-opencode-directory": tmp.path, ...(authorization ? { authorization } : {}) },
          }),
          HttpApiApp.context,
        )
      expect((await request()).status).toBe(401)
      const response = await request(`Basic ${Buffer.from("opencode:review-test").toString("base64")}`)
      expect(response.status).toBe(404)
    }
  } finally {
    await web.dispose()
  }
})
