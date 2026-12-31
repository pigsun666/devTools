# Exercise an installed release build in a fresh, disposable Windows environment.
param([Parameter(Mandatory)][string]$SetupPath, [string]$Baseline, [switch]$Stable)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Requires a disposable GitHub-hosted Windows runner.'
}

$started = Get-Date
$stage = 'install'
$app = $null
$configPath = if ($Stable) { 'src-tauri/tauri.conf.json' } else { 'src-tauri/tauri.preview.conf.json' }
$config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
$product = $config.productName
$binary = $config.mainBinaryName + '.exe'
$folder = Join-Path $env:LOCALAPPDATA $product
$exe = Join-Path $folder $binary
$data = Join-Path $env:APPDATA $config.identifier
$marker = Join-Path $data 'keep-test.txt'
$stderr = Join-Path $env:RUNNER_TEMP 'tauri-startup.stderr'
try {
  if (Test-Path -LiteralPath $folder) { throw 'Expected a clean runner.' }
  $arguments = "/S /D=$folder"
  if ($Stable) {
    $stage = 'prepare an isolated Electron registration'
    $oldKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\DevToolsWorkbench'
    if (Test-Path -LiteralPath "HKCU:\$oldKey") { throw 'Expected an empty legacy registration' }
    $legacy = Join-Path $env:RUNNER_TEMP 'Old Electron'
    New-Item -ItemType Directory -Path $legacy | Out-Null
    $oldExe = Join-Path $legacy 'DevTools Workbench.exe'
    Set-Content -LiteralPath $oldExe -Value 'preserve'
    # A clean runner may not even have the per-user Uninstall parent key.
    $currentUser = [Microsoft.Win32.Registry]::CurrentUser
    $registration = $currentUser.CreateSubKey($oldKey)
    try {
      try {
        $registration.SetValue('InstallLocation', $legacy, [Microsoft.Win32.RegistryValueKind]::String)
      } finally {
        $registration.Dispose()
      }
      if ((Get-ItemPropertyValue -LiteralPath "HKCU:\$oldKey" -Name InstallLocation) -ne $legacy) {
        throw 'Could not verify the simulated Electron installation'
      }
      $stage = 'reject a conflicting Electron installation'
      $blocked = Start-Process -FilePath (Resolve-Path -LiteralPath $SetupPath).Path -ArgumentList $arguments -PassThru
      if (-not $blocked.WaitForExit(120000)) { throw 'Electron conflict check timed out' }
      if ($blocked.ExitCode -ne 14) { throw "Expected Electron conflict exit code 14, got $($blocked.ExitCode)" }
      if ((Test-Path $exe) -or (Get-Content -LiteralPath $oldExe -Raw).Trim() -ne 'preserve') {
        throw 'Installer changed an existing installation'
      }
    } finally {
      $currentUser.DeleteSubKey($oldKey, $false)
    }
    $stage = 'install'
    $arguments = '/S'
  }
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
  if ($Stable) {
    $stage = 'verify the installed NSIS payload'
    # Tauri patches the bundle type and can sign the executable during bundling.
    # Compare the installed bytes to the final payload, not the Cargo input.
    $payload = Join-Path $env:RUNNER_TEMP 'verified-nsis-payload'
    New-Item -ItemType Directory -Path $payload | Out-Null
    & 7z e -y -r "-o$payload" (Resolve-Path -LiteralPath $SetupPath).Path $binary
    if ($LASTEXITCODE -ne 0) { throw 'Could not extract the NSIS payload' }
    if ((Get-FileHash -LiteralPath $exe).Hash -ne (Get-FileHash -LiteralPath (Join-Path $payload $binary)).Hash) {
      throw 'Installed executable differs from the NSIS payload'
    }
    $stream = [IO.File]::OpenRead($exe)
    try {
      $reader = [IO.BinaryReader]::new($stream)
      $stream.Position = 0x3c
      $stream.Position = $reader.ReadUInt32()
      if ($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -ne 0x8664) { throw 'Expected installed AMD64 PE' }
    } finally { $stream.Dispose() }
    if ($env:DEVTOOLS_SIGN_RELEASE -eq '1') {
      foreach ($file in $SetupPath, $exe) {
        $signature = Get-AuthenticodeSignature -LiteralPath $file
        if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Thumbprint -ne $env:WINDOWS_CERTIFICATE_THUMBPRINT) {
          throw "Invalid Windows code signature for $file"
        }
      }
    }
  }
  if ($Baseline -and (Get-FileHash $exe).Hash -eq $oldHash) { throw 'Upgrade did not replace the old app' }
  if ((Get-Content -LiteralPath $marker -Raw).Trim() -ne 'preserve') { throw 'Upgrade removed application data' }
  Get-ChildItem -LiteralPath $folder | Select-Object Name, Length
  $stage = 'check shortcuts'
  $shell = New-Object -ComObject WScript.Shell
  foreach ($location in 'DesktopDirectory', 'Programs') {
    $link = Join-Path ([Environment]::GetFolderPath($location)) "$product.lnk"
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
  Write-Output "::error::Windows $stage failed at line $($_.InvocationInfo.ScriptLineNumber) - $($_.Exception.Message)"
  if (Test-Path $stderr) { Get-Content $stderr -Tail 15 | ForEach-Object { Write-Output "::error::$_" } }
  Get-WinEvent -FilterHashtable @{ LogName='Application'; StartTime=$started; Level=2 } -ErrorAction SilentlyContinue |
    Where-Object Message -Match $config.mainBinaryName | Select-Object -First 2 -ExpandProperty Message
  throw
} finally {
  if ($app -and -not $app.HasExited) { $app.Kill($true) }
}

# Exercise the same HKCU registration and sibling uninstaller as the Settings
# dialog. Only this disposable, previously empty runner ever uses silent mode.
$stage = 'uninstall'
$key = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$product"
$record = Get-ItemProperty -LiteralPath $key
$helper = Join-Path $folder 'uninstall.exe'
if ($record.MainBinaryName -ne $binary -or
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
  $link = Join-Path ([Environment]::GetFolderPath($location)) "$product.lnk"
  if (Test-Path -LiteralPath $link) { throw "Uninstall left a shortcut at $link" }
}
if ((Get-Content -LiteralPath $marker -Raw).Trim() -ne 'preserve') { throw 'Uninstall removed user data' }
Write-Host 'Verified uninstall, shortcut cleanup and retention of application data'
