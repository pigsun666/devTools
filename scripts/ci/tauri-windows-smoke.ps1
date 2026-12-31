# Exercise an installed release build in a fresh, disposable Windows environment.
param([Parameter(Mandatory)][string]$SetupPath)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Requires a disposable GitHub-hosted Windows runner.'
}

$started = Get-Date
$stage = 'install'
$app = $null
$folder = Join-Path $env:LOCALAPPDATA 'DevTools Workbench Tauri'
$exe = Join-Path $folder 'devtools-pg-prototype.exe'
$stderr = Join-Path $env:RUNNER_TEMP 'tauri-startup.stderr'
try {
  if (Test-Path -LiteralPath $folder) { throw 'Expected a clean runner.' }
  $setup = Start-Process -FilePath (Resolve-Path -LiteralPath $SetupPath).Path -ArgumentList "/S /D=$folder" -PassThru
  if (-not $setup.WaitForExit(120000)) { throw 'Installation timed out' }
  if ($setup.ExitCode -ne 0) { throw "Installer returned $($setup.ExitCode)" }
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw "Missing installed executable at $exe" }
  Get-ChildItem -LiteralPath $folder | Select-Object Name, Length
  $stage = 'check shortcuts'
  $shell = New-Object -ComObject WScript.Shell
  foreach ($location in 'DesktopDirectory', 'Programs') {
    $link = Join-Path ([Environment]::GetFolderPath($location)) 'DevTools Workbench Tauri.lnk'
    if (Test-Path -LiteralPath $link) {
      $target = $shell.CreateShortcut($link).TargetPath
      Write-Host "Shortcut $link -> $target"
      if ($target -ne $exe) { throw "Unexpected shortcut target $target" }
    }
  }
  $stage = 'start installed workbench'
  $app = Start-Process -FilePath $exe -WorkingDirectory $folder -PassThru -RedirectStandardError $stderr
  $visible = 0
  for ($i = 0; $i -lt 90; $i++) {
    Start-Sleep -Milliseconds 500
    $app.Refresh()
    if ($app.HasExited) { throw ('Exited before startup, code 0x{0:X8}' -f $app.ExitCode) }
    if ($app.MainWindowHandle -ne 0 -and $app.MainWindowTitle -like '*DevTools Workbench*' -and $app.Responding) {
      $visible++
      if ($visible -ge 10) { break }
    } else { $visible = 0 }
  }
  if ($visible -lt 10) { throw "No responsive workbench window, title '$($app.MainWindowTitle)'" }
  $webview = Get-CimInstance Win32_Process -Filter "Name = 'msedgewebview2.exe' AND ParentProcessId = $($app.Id)"
  if (-not $webview) { throw 'No WebView2 browser process for the installed app' }
  Write-Host "Verified responsive window '$($app.MainWindowTitle)' and WebView2 for PID $($app.Id)"
} catch {
  Write-Output "::error::Windows $stage failed - $($_.Exception.Message)"
  if (Test-Path $stderr) { Get-Content $stderr -Tail 15 | ForEach-Object { Write-Output "::error::$_" } }
  Get-WinEvent -FilterHashtable @{ LogName='Application'; StartTime=$started; Level=2 } -ErrorAction SilentlyContinue |
    Where-Object Message -Match 'devtools-pg-prototype' | Select-Object -First 2 -ExpandProperty Message
  throw
} finally {
  if ($app -and -not $app.HasExited) { $app.Kill($true) }
}
