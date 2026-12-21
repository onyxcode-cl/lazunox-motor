import { ENGINE_NAME } from "@opencode-ai/core/installation/brand"
import { TextAttributes } from "@opentui/core"
import { useTheme } from "../context/theme"

export function Logo() {
  const { theme } = useTheme()
  return (
    <text fg={theme.text} attributes={TextAttributes.BOLD} selectable={false}>
      {ENGINE_NAME}
    </text>
  )
}
