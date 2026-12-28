param([Parameter(Mandatory)][string]$SetupPath)

$ErrorActionPreference = 'Stop'
trap { Write-Output "::error::Installer test setup failed at line $($_.InvocationInfo.ScriptLineNumber) - $($_.Exception.Message)"; exit 1 }
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'This installer test requires a disposable GitHub-hosted Windows runner.'
}

# NSIS Modern UI control IDs work with both Chinese and English captions.
# Only interact with the window belonging to the installer we just launched.
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class DirectoryWizard {
    // Use the Unicode Shell interface even when the runner uses a Western code page.
    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    class ShellLink {}
    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellLinkW {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int size, IntPtr findData, uint flags);
    }
    public static string ShortcutTarget(string file) {
        var link = new ShellLink();
        try {
            ((System.Runtime.InteropServices.ComTypes.IPersistFile)link).Load(file, 0);
            var path = new StringBuilder(260);
            ((IShellLinkW)link).GetPath(path, path.Capacity, IntPtr.Zero, 0);
            return path.ToString();
        } finally { Marshal.ReleaseComObject(link); }
    }
    [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern uint GetFinalPathNameByHandle(Microsoft.Win32.SafeHandles.SafeFileHandle file, StringBuilder path, uint size, uint flags);
    public static string FinalPath(string file) {
        using var handle = System.IO.File.OpenHandle(file);
        var path = new StringBuilder(1024);
        uint length = GetFinalPathNameByHandle(handle, path, (uint)path.Capacity, 2); // VOLUME_NAME_NT
        if (length == 0 || length >= path.Capacity) throw new Exception("Cannot resolve file " + file);
        return path.ToString();
    }

    delegate bool Visitor(IntPtr child, IntPtr data);
    [DllImport("user32")] static extern bool EnumChildWindows(IntPtr parent, Visitor visit, IntPtr data);
    [DllImport("user32")] static extern IntPtr GetDlgItem(IntPtr parent, int id);
    [DllImport("user32")] static extern bool IsWindowVisible(IntPtr control);
    [DllImport("user32")] static extern bool IsWindowEnabled(IntPtr control);
    [DllImport("user32")] static extern int GetWindowLongW(IntPtr control, int index);
    [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr control, StringBuilder name, int size);
    [DllImport("user32")] static extern bool PostMessageW(IntPtr window, uint message, IntPtr id, IntPtr button);
    [DllImport("user32", CharSet=CharSet.Unicode)]
    static extern IntPtr SendMessageTimeout(IntPtr control, uint message, IntPtr parameter, [In, Out] StringBuilder text,
                                            uint flags, uint timeout, out IntPtr result);

    static IntPtr Send(IntPtr control, uint message, int parameter = 0, StringBuilder text = null) {
        if (SendMessageTimeout(control, message, (IntPtr)parameter, text, 2, 5000, out var result) == IntPtr.Zero)
            throw new Exception("Installer control did not respond to message " + message);
        return result;
    }
    static string Text(IntPtr control) {
        var value = new StringBuilder(1024);
        Send(control, 0x000D, value.Capacity, value); // WM_GETTEXT
        return value.ToString();
    }
    static bool Ready(IntPtr control) => control != IntPtr.Zero && IsWindowVisible(control) && IsWindowEnabled(control);
    static IntPtr Wait(Process process, string page, Func<IntPtr,IntPtr> find) {
        var timer = Stopwatch.StartNew();
        while (timer.Elapsed.TotalSeconds < 100) {
            process.Refresh();
            if (process.HasExited) throw new Exception("Installer exited before " + page + ", code " + process.ExitCode);
            var window = process.MainWindowHandle;
            if (Ready(window) && GetDlgItem(window, 1037) != IntPtr.Zero && Ready(GetDlgItem(window, 1))) {
                var control = find(window);
                if (Ready(control)) return control;
            }
            Thread.Sleep(150);
        }
        throw new TimeoutException("Waiting for " + page + " in " + process.MainWindowTitle);
    }
    static void Next(IntPtr window) {
        if (!PostMessageW(window, 0x0111, (IntPtr)1, GetDlgItem(window, 1))) // WM_COMMAND, IDOK
            throw new Exception("Could not advance the wizard");
    }
    public static void Install(Process process, string expected, string destination) {
        var window = Wait(process, "welcome page", w => w);
        Next(window);
        var edit = Wait(process, "directory edit and Browse button", w => {
            IntPtr result = IntPtr.Zero;
            EnumChildWindows(w, (child, data) => {
                if (Ready(GetDlgItem(child, 1001)) && Ready(GetDlgItem(child, 1019))) result = GetDlgItem(child, 1019);
                return result == IntPtr.Zero;
            }, IntPtr.Zero);
            return result;
        });
        var original = Text(edit);
        if (!String.Equals(original, expected, StringComparison.OrdinalIgnoreCase))
            throw new Exception("Unexpected default directory: " + original);
        Send(edit, 0x000C, 0, new StringBuilder(destination)); // WM_SETTEXT
        if (Text(edit) != destination) throw new Exception("Directory field did not accept " + destination);
        Next(Wait(process, "Install button", w => w));
        var run = Wait(process, "Finish page", w => {
            IntPtr result = IntPtr.Zero;
            EnumChildWindows(w, (child, data) => {
                if (Ready(child) && (GetWindowLongW(child, -16) & 15) == 3) { // BS_AUTOCHECKBOX
                    var name = new StringBuilder(64);
                    GetClassName(child, name, name.Capacity);
                    if (String.Equals(name.ToString(), "Button", StringComparison.OrdinalIgnoreCase)) result = child;
                }
                return result == IntPtr.Zero;
            }, IntPtr.Zero);
            return result;
        });
        Send(run, 0x00F1); // BM_SETCHECK: let Playwright launch with a temporary profile instead.
        if (Send(run, 0x00F0) != IntPtr.Zero) throw new Exception("Launch checkbox remained checked");
        Next(window);
        if (!process.WaitForExit(30000) || process.ExitCode != 0) throw new Exception("Installer did not finish successfully");
    }
}
'@

$stage = 'preflight'
$registry = [Microsoft.Win32.RegistryKey]::OpenBaseKey('CurrentUser', 'Registry32')
$key = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\DevToolsWorkbench'
$default = Join-Path $env:LOCALAPPDATA 'Programs\DevTools Workbench'
$links = foreach ($folder in 'DesktopDirectory', 'Programs') {
  Join-Path ([Environment]::GetFolderPath($folder)) 'DevTools Workbench.lnk'
}
$scratch = Join-Path $env:RUNNER_TEMP ("installer-" + [guid]::NewGuid())
$previousExe = $env:DEVTOOLS_APP_EXECUTABLE
$mapping = $null
$wizard = $null

function Assert-CustomInstallation {
  $entry = $registry.OpenSubKey($key)
  if (-not $entry) { throw 'Missing uninstall registry entry' }
  try {
    if ($entry.GetValue('InstallLocation') -ne $destination) { throw 'Incorrect registered install directory' }
    if ($entry.GetValue('UninstallString') -ne ('"' + $uninstaller + '"')) { throw 'Incorrect registered uninstaller' }
  } finally { $entry.Dispose() }
  if (-not [IO.File]::Exists($exe) -or [IO.File]::Exists("$default\DevTools Workbench.exe")) {
    throw "Expected the executable only under $destination"
  }
  foreach ($link in $links) {
    if (-not [IO.File]::Exists($link)) { throw "Missing shortcut $link" }
    $target = [DirectoryWizard]::ShortcutTarget($link)
    if (-not [IO.File]::Exists($target) -or [DirectoryWizard]::FinalPath($target) -ne [DirectoryWizard]::FinalPath($exe)) {
      throw "Shortcut $link points to '$target', expected '$exe'"
    }
  }
}

try {
  if ($registry.OpenSubKey($key) -or [IO.File]::Exists("$default\DevTools Workbench.exe") -or ($links | Where-Object { Test-Path -LiteralPath $_ })) {
    throw 'Expected a clean runner after the default uninstall'
  }
  $SetupPath = (Resolve-Path -LiteralPath $SetupPath).Path
  $root = (New-Item -ItemType Directory -Path $scratch).FullName
  if ([IO.Path]::GetPathRoot($root) -eq [IO.Path]::GetPathRoot($default)) {
    $drive = 'Z:', 'Y:', 'X:' | Where-Object { "$_\" -notin [IO.Directory]::GetLogicalDrives() } | Select-Object -First 1
    if (-not $drive) { throw 'No spare drive letter for the installer test' }
    subst.exe $drive $scratch
    if ($LASTEXITCODE -ne 0) { throw 'Cannot map the temporary drive' }
    $mapping = $drive
    $root = $drive
  }
  $destination = "$root\开发工具 Test\DevTools Workbench"
  $exe = "$destination\DevTools Workbench.exe"
  $uninstaller = "$destination\Uninstall.exe"
  $stage = 'reject an unrelated non-empty directory'
  $occupied = Join-Path $scratch 'occupied'
  $null = New-Item -ItemType Directory -Path $occupied
  [IO.File]::WriteAllText("$occupied\existing.txt", 'keep')
  $blocked = Start-Process -FilePath $SetupPath -ArgumentList "/S /D=$occupied" -PassThru -Wait
  if ($blocked.ExitCode -eq 0 -or [IO.File]::Exists("$occupied\DevTools Workbench.exe") -or
      [IO.File]::ReadAllText("$occupied\existing.txt") -ne 'keep') {
    throw 'Installer did not reject an occupied target'
  }

  $stage = 'interactive install'
  $null = New-Item -ItemType Directory -Path $destination -Force
  $wizard = Start-Process -FilePath $SetupPath -PassThru
  [DirectoryWizard]::Install($wizard, $default, $destination)
  Assert-CustomInstallation

  $stage = 'launch from selected directory'
  $env:DEVTOOLS_APP_EXECUTABLE = $exe
  node scripts/desktop-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Desktop smoke test failed' }

  $stage = 'reuse selected directory on reinstall'
  $repair = Start-Process -FilePath $SetupPath -ArgumentList '/S' -PassThru -Wait
  if ($repair.ExitCode -ne 0) { throw "Reinstall failed with code $($repair.ExitCode)" }
  Assert-CustomInstallation

  $stage = 'reject a second installation in a different folder'
  $other = Join-Path $scratch 'other'
  $blocked = Start-Process -FilePath $SetupPath -ArgumentList "/S /D=$other" -PassThru -Wait
  if ($blocked.ExitCode -eq 0 -or [IO.File]::Exists("$other\DevTools Workbench.exe")) {
    throw 'Installer allowed a second installation over the same registration'
  }
  Assert-CustomInstallation

  $stage = 'reject a copied uninstaller outside the installed directory'
  $copy = Join-Path $occupied 'Uninstall.exe'
  Copy-Item -LiteralPath $uninstaller -Destination $copy
  # LICENSE is also in the application's uninstall manifest.
  [IO.File]::WriteAllText("$occupied\LICENSE", 'keep')
  Start-Process -FilePath $copy -ArgumentList '/S' -Wait
  if ([IO.File]::ReadAllText("$occupied\LICENSE") -ne 'keep') {
    throw 'A copied uninstaller changed files outside the registered directory'
  }
  Assert-CustomInstallation

  $stage = 'uninstall and preserve unrelated files'
  $marker = "$destination\user-file.txt"
  [IO.File]::WriteAllText($marker, 'keep')
  $remove = Start-Process -FilePath $uninstaller -ArgumentList '/S' -PassThru -Wait
  if ($remove.ExitCode -ne 0 -or $registry.OpenSubKey($key) -or [IO.File]::ReadAllText($marker) -ne 'keep') {
    throw 'Uninstall did not clean the registry or preserve the user file'
  }
  foreach ($file in @($exe, $uninstaller) + $links) {
    if ([IO.File]::Exists($file)) { throw "Uninstall left $file" }
  }
  Write-Output "Verified directory selection, shortcuts, launch, reinstall and uninstall at $destination"
} catch {
  Write-Output "::error::Windows directory test ($stage), line $($_.InvocationInfo.ScriptLineNumber) - $($_.Exception.Message)"
  exit 1
} finally {
  if ($wizard -and -not $wizard.HasExited) { $wizard.Kill($true) }
  $registry.Dispose()
  $env:DEVTOOLS_APP_EXECUTABLE = $previousExe
  if ($mapping) { subst.exe $mapping /D }
  if (Test-Path -LiteralPath $scratch) { Remove-Item -LiteralPath $scratch -Recurse -Force }
}
