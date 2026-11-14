// Lazunox: en Windows PowerShell 5 escribe en la página de códigos del sistema (cp850/1252) y el motor lee UTF-8, así que «áéíóú ñ»
// llegaba como «�». Se antepone al comando lo mínimo para que escriba UTF-8 (probado en el PC de pruebas). Bash/zsh/Git Bash no cambian.
// Solo toca lo que se EJECUTA: el análisis de permisos sigue viendo el comando original.
// `cmd` NO se arregla así: sin consola, `chcp 65001` cambia la página pero `echo` sigue saliendo en cp850 (probado). El motor solo cae en
// `cmd` cuando no hay Git Bash ni PowerShell; queda como límite conocido.
const PS =
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding; "

export function utf8Command(
  _shell: string,
  command: string,
  isPowerShell: boolean,
  platform: NodeJS.Platform = process.platform,
) {
  if (platform !== "win32") return command
  if (isPowerShell)
    return (
      PS +
      "$global:LASTEXITCODE = $null; $lazunoxErrorCount = $Error.Count;\n" +
      "& {\n" +
      command +
      // -Command toma $? como salida: PowerShell 5.1 puede ponerlo a false solo por stderr nativo con 2>&1.
      // Se captura antes de ejecutar otra instrucción. Un error real de cmdlet sigue fallando.
      "\n$script:lazunoxSucceeded = $?; $script:lazunoxExit = $LASTEXITCODE; " +
      // PS 5 convierte stderr nativo en ErrorRecord con 2>&1. Conservamos el mensaje, sin su marco rojo.
      // Los errores de cmdlet mantienen su ErrorRecord y el código del programa sigue decidiendo el fallo.
      "} 2>&1 | ForEach-Object { if ($_ -is [System.Management.Automation.ErrorRecord] -and $_.FullyQualifiedErrorId -in @('NativeCommandError', 'NativeCommandErrorMessage')) { $_.Exception.Message } else { $_ } }; " +
      "$lazunoxErrors = @($Error | Select-Object -First ([Math]::Max(0, $Error.Count - $lazunoxErrorCount)) | Where-Object { $_.FullyQualifiedErrorId -notin @('NativeCommandError', 'NativeCommandErrorMessage') }); " +
      "if (-not $lazunoxSucceeded -and $lazunoxErrors.Count -gt 0) { exit 1 }; " +
      "if ($null -ne $lazunoxExit) { exit $lazunoxExit }; " +
      "if (-not $lazunoxSucceeded) { exit 1 }"
    )
  return command
}
