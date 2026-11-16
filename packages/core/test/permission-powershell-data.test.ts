import { expect, test } from "bun:test"
import { ShellAnalysis } from "../src/permission/shell-analysis"

const cwd = "C:\\work\\project"
const listing = String.raw`Get-ChildItem -Force -Recurse -File | Where-Object { $_.FullName -notmatch '\\node_modules\\' -and $_.FullName -notmatch '\\\.git\\' } | ForEach-Object { $_.FullName.Substring(3) }`

for (const command of [
  listing,
  ...[
    "match",
    "notmatch",
    "like",
    "notlike",
    "replace",
    "split",
    "eq",
    "ne",
    "gt",
    "le",
    "contains",
    "notin",
    "cmatch",
    "inotlike",
  ].flatMap((op) => [
    String.raw`Get-ChildItem | Where-Object { $_.FullName -${op} 'C:\patterns\text' }`,
    String.raw`if ($x -${op} 'C:\patterns\text') { Get-ChildItem }`,
    String.raw`if ('C:\patterns\text' -${op} $x) { Get-ChildItem }`,
  ]),
  String.raw`Get-ChildItem | Where-Object FullName -notmatch 'C:\patterns\text'`,
]) {
  test(`V31: PowerShell comparison data is not a path: ${command}`, async () => {
    const tree = await ShellAnalysis.parse(command, true)
    try {
      const result = ShellAnalysis.analyze(tree.rootNode, "powershell", cwd, cwd)
      expect(result.externalDirectories).toEqual([])
      expect(result.paths).toEqual([cwd])
      if (command.includes("{")) expect(result.unparsed).toBe(true)
    } finally {
      tree.delete()
    }
  })
}

for (const command of [
  String.raw`Get-ChildItem -Path C:\other`,
  String.raw`Get-ChildItem -LiteralPath 'C:\other'`,
  String.raw`Set-Location 'C:\other'`,
  String.raw`Remove-Item C:\other\x`,
  String.raw`Remove-Item -LiteralPath 'C:\other\x'`,
  listing + String.raw`; Remove-Item C:\other\x`,
  String.raw`Where-Object { (Get-Content 'C:\other\x') -match 'C:\patterns\text' }`,
  String.raw`if ($x -match (Get-Content 'C:\other\x')) { Get-ChildItem }`,
  String.raw`if ([System.IO.File]::ReadAllText('C:\other\x') -eq 'C:\patterns\text') { Get-ChildItem }`,
  String.raw`if ($x -eq "$(Get-Content 'C:\other\x')") { Get-ChildItem }`,
  String.raw`if ($x -eq "$([System.IO.File]::ReadAllText('C:\other\x'))") { Get-ChildItem }`,
  String.raw`if ($x -eq 'C:\patterns\text') { Remove-Item 'C:\other\x' }`,
  String.raw`Get-ChildItem | Where-Object { $_.FullName -notmatch '\\node_modules\\' } > C:\other\out.txt`,
]) {
  test(`V31: PowerShell real filesystem arguments still count: ${command}`, async () => {
    const tree = await ShellAnalysis.parse(command, true)
    try {
      const result = ShellAnalysis.analyze(tree.rootNode, "powershell", cwd, cwd)
      expect(result.externalDirectories.length).toBeGreaterThan(0)
      expect(result.paths.some((file) => file.startsWith("C:\\other"))).toBe(true)
      expect(result.paths.some((file) => file.startsWith("C:\\patterns"))).toBe(false)
    } finally {
      tree.delete()
    }
  })
}
