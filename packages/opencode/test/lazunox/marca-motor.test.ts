import { describe, expect, test } from "bun:test"
import { OpenApi } from "effect/unstable/httpapi"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { OauthCallbackPage } from "../../../core/src/oauth/page"
import { UI } from "@/cli/ui"
import type { Provider } from "@/provider/provider"
import { PublicApi } from "@/server/routes/instance/httpapi/public"
import { SystemPrompt } from "@/session/system"

describe("Lazunox Motor", () => {
  test("usa el nombre del motor en los prompts habituales y conserva el nombre del modelo", () => {
    for (const id of ["claude-test", "gpt-6", "gpt-codex", "gemini-test", "kimi-test", "muse-spark", "modelo"]) {
      const model = {
        id: ModelV2.ID.make(id),
        providerID: ProviderV2.ID.make("test"),
        api: { id, url: "http://localhost", npm: "@ai-sdk/openai-compatible" },
      } as Provider.Model
      expect(SystemPrompt.provider(model)[0].split("\n")[0]).toContain("Lazunox Motor")
    }
  })

  test("la presentación cambia y el identificador de la ruta de salud se conserva", () => {
    expect(UI.logo()).toContain("Lazunox Motor")
    const spec = OpenApi.fromApi(PublicApi)
    expect(spec.info.title).toBe("Lazunox Motor")
    expect(spec.paths["/global/health"]?.get?.operationId).toBe("global.health")
    expect(spec.paths["/global/upgrade"]?.post?.summary).toBe("Request a Lazunox Motor update")
  })

  test("la página de autorización muestra el motor y el proveedor por separado", () => {
    expect(OauthCallbackPage.success({ provider: "Snowflake" })).toContain("Lazunox Motor is now connected to Snowflake.")
    expect(OauthCallbackPage.error("error")).toContain("Authorization failed · Lazunox Motor")
    expect(OauthCallbackPage.bootstrap({ tokenPath: "/callback" })).toContain('var PRODUCT="Lazunox Motor";')
  })
})
