export * as ProviderHeaders from "./provider-headers"

import { InstallationVersion } from "./installation/version"

export function identification(input: {
  providerID: string
  projectID: string
  sessionID: string
  requestID: string
  client: string
}): Record<string, string> {
  if (!input.providerID.startsWith("opencode")) return {}
  return {
    "x-opencode-project": input.projectID,
    "x-opencode-session": input.sessionID,
    "x-opencode-request": input.requestID,
    "x-opencode-client": input.client,
    "User-Agent": `opencode/${InstallationVersion}`,
  }
}
