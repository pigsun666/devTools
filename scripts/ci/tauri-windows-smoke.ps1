# Exercise an installed release build in a fresh, disposable Windows environment.
param([Parameter(Mandatory)][string]$SetupPath, [string]$Baseline)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Requires a disposable GitHub-hosted Windows runner.'
}

$started = Get-Date
$stage = 'install'
$app = $null
$folder = Join-Path $env:LOCALAPPDATA 'DevTools Workbench Tauri'
$exe = Join-Path $folder 'devtools-pg-prototype.exe'
$data = Join-Path $env:APPDATA 'dev.devtools.workbench.pgprototype'
$marker = Join-Path $data 'keep-test.txt'
$stderr = Join-Path $env:RUNNER_TEMP 'tauri-startup.stderr'
try {
  if (Test-Path -LiteralPath $folder) { throw 'Expected a clean runner.' }
  $arguments = "/S /D=$folder"
  if ($Baseline) {
    $previous = Start-Process -FilePath $Baseline -ArgumentList $arguments -PassThru
    if (-not $previous.WaitForExit(120000) -or $previous.ExitCode -ne 0) { throw 'Baseline installation failed' }
    $oldHash = (Get-FileHash $exe).Hash
    # NSIS updater mode. Skip /R because the test starts the new app explicitly.
    $arguments = '/P /UPDATE'
    $stage = 'upgrade'
  }
  New-Item -ItemType Directory -Path $data -Force | Out-Null
  Set-Content -LiteralPath $marker -Value 'preserve'
  $setup = Start-Process -FilePath (Resolve-Path -LiteralPath $SetupPath).Path -ArgumentList $arguments -PassThru
  if (-not $setup.WaitForExit(120000)) { throw 'Installation timed out' }
  if ($setup.ExitCode -ne 0) { throw "Installer returned $($setup.ExitCode)" }
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw "Missing installed executable at $exe" }
  if ($Baseline -and (Get-FileHash $exe).Hash -eq $oldHash) { throw 'Upgrade did not replace the old app' }
  if ((Get-Content -LiteralPath $marker -Raw).Trim() -ne 'preserve') { throw 'Upgrade removed application data' }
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

# Exercise the same HKCU registration and sibling uninstaller as the Settings
# dialog. Only this disposable, previously empty runner ever uses silent mode.
$stage = 'uninstall'
$key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\DevTools Workbench Tauri'
$record = Get-ItemProperty -LiteralPath $key
$helper = Join-Path $folder 'uninstall.exe'
if ($record.MainBinaryName -ne 'devtools-pg-prototype.exe' -or
    $record.InstallLocation -ne ('"' + $folder + '"') -or
    $record.UninstallString -ne ('"' + $helper + '"')) {
  throw 'The NSIS registration does not match the installed workbench'
}
if (-not $app.WaitForExit(10000)) { throw 'Workbench did not exit' }
$remover = Start-Process -FilePath $helper -ArgumentList '/S' -PassThru
if (-not $remover.WaitForExit(30000) -or $remover.ExitCode -ne 0) { throw 'Uninstaller failed' }
# NSIS can relaunch its uninstaller in a temporary directory.
for ($i = 0; $i -lt 60; $i++) {
  if (-not ((Test-Path -LiteralPath $exe) -or (Test-Path -LiteralPath $helper) -or (Test-Path -LiteralPath $key))) { break }
  Start-Sleep -Milliseconds 500
}
if ($i -eq 60) { throw 'Uninstall left the executable or its registration behind' }
foreach ($location in 'DesktopDirectory', 'Programs') {
  $link = Join-Path ([Environment]::GetFolderPath($location)) 'DevTools Workbench Tauri.lnk'
  if (Test-Path -LiteralPath $link) { throw "Uninstall left a shortcut at $link" }
}
if ((Get-Content -LiteralPath $marker -Raw).Trim() -ne 'preserve') { throw 'Uninstall removed user data' }
Write-Host 'Verified uninstall, shortcut cleanup and retention of application data'
