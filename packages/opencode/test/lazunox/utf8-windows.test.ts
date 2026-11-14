import { describe, expect, test } from "bun:test"
import { utf8Command } from "../../src/tool/shell/utf8-windows"

describe("utf8Command (Windows)", () => {
  test("cmd no se toca (el cambio de página de códigos no funciona sin consola)", () => {
    expect(utf8Command("C:\\Windows\\System32\\cmd.exe", "echo áéíóú ñ", false, "win32")).toBe("echo áéíóú ñ")
  })
  test("PowerShell: fija la codificación de salida a UTF-8 sin BOM", () => {
    const out = utf8Command(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      "Write-Output 'ñ'",
      true,
      "win32",
    )
    expect(out).toContain("[Console]::OutputEncoding")
    expect(out).toContain("UTF8Encoding]::new($false)")
    expect(out).toContain("Write-Output 'ñ'\n$script:lazunoxSucceeded = $?")
  })
  test("Git Bash y otros shells no se tocan", () => {
    expect(utf8Command("C:\\Program Files\\Git\\bin\\bash.exe", "echo ñ", false, "win32")).toBe("echo ñ")
  })
  test("fuera de Windows nunca se toca nada", () => {
    expect(utf8Command("/bin/zsh", "echo ñ", false, "darwin")).toBe("echo ñ")
    expect(utf8Command("/bin/bash", "echo ñ", true, "linux")).toBe("echo ñ")
  })
})

test("PowerShell conserva el comando y usa LASTEXITCODE sin confundir stderr con errores de cmdlet", () => {
  const command = "python -m unittest test_estadistica 2>&1"
  const script = utf8Command("powershell", command, true, "win32")
  expect(script).toContain(command + "\n$script:lazunoxSucceeded = $?")
  expect(script).toContain("exit $lazunoxExit")
  expect(script).toContain("NativeCommandError")
})

describe("PowerShell real en Windows: código con stderr nativo", () => {
  for (const [command, code] of [
    ["python -c \"import sys; print('OK', file=sys.stderr)\" 2>&1", 0],
    ["python -c \"import sys; print('FAILED', file=sys.stderr); sys.exit(7)\" 2>&1", 7],
    ['python -c "import sys; print(\'OK\', file=sys.stderr)" 2>&1; echo "Código de salida: $LASTEXITCODE"', 0],
    ['python -c "import sys; print(\'OK\', file=sys.stderr)" 2>&1; Write-Output "---EXIT $LASTEXITCODE"', 0],
    ["Write-Error 'fallo real'", 1],
    ["python -c \"print('ok')\"; Write-Error 'fallo real'", 1],
    ["exit 4", 4],
  ] as const) {
    test.skipIf(process.platform !== "win32")(`${command} → ${code}`, () => {
      const script = utf8Command("powershell", command, true, "win32")
      const result = Bun.spawnSync(["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script])
      expect(result.exitCode).toBe(code)
      const output = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr)
      if (command.includes("file=sys.stderr")) {
        expect(output).toContain(code === 0 ? "OK" : "FAILED")
        expect(output).not.toContain("NativeCommandError")
        expect(output).not.toContain("CategoryInfo")
      }
      if (command.includes("Write-Error")) expect(output).toContain("fallo real")
    })
  }
})
