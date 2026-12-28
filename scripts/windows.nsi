Unicode true
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 16
!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "x64.nsh"
!include "WinVer.nsh"

!define NAME "DevTools Workbench"
!define EXE "${NAME}.exe"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\DevToolsWorkbench"

Name "${NAME}"
OutFile "${INSTALLER}"
InstallDir "$LOCALAPPDATA\Programs\${NAME}"
InstallDirRegKey HKCU "${UNINSTALL_KEY}" "InstallLocation"
AllowRootDirInstall false
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${NAME}"
VIAddVersionKey "FileDescription" "${NAME} Setup (x64)"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "${NAME}"

!insertmacro MUI_PAGE_WELCOME
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE CheckInstallDirectory
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXE}"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"

LangString UnsupportedOS ${LANG_ENGLISH} "This version requires 64-bit Windows 10 or later."
LangString UnsupportedOS ${LANG_SIMPCHINESE} "此版本需要 64 位 Windows 10 或更高版本。"
LangString CloseApp ${LANG_ENGLISH} "Please close DevTools Workbench and try again."
LangString CloseApp ${LANG_SIMPCHINESE} "请先关闭 DevTools Workbench，然后重试。"
LangString ChooseFolder ${LANG_ENGLISH} "Choose a dedicated, empty folder for DevTools Workbench."
LangString ChooseFolder ${LANG_SIMPCHINESE} "请选择一个空的专用文件夹，例如 D:\Apps\DevTools Workbench。"
LangString MoveApp ${LANG_ENGLISH} "DevTools Workbench is installed in $1. To change locations, uninstall it first. Your saved connections will be kept."
LangString MoveApp ${LANG_SIMPCHINESE} "已安装在 $1。要更换目录，请先卸载旧版，再重新安装。已保存的连接会保留。"
LangString NotWritable ${LANG_ENGLISH} "Cannot write to $INSTDIR. Choose a folder you can write to."
LangString NotWritable ${LANG_SIMPCHINESE} "无法写入 $INSTDIR。请选择当前用户可写的文件夹。"
LangString WrongUninstaller ${LANG_ENGLISH} "This folder is not your registered installation. Uninstall DevTools Workbench from Windows Settings > Apps."
LangString WrongUninstaller ${LANG_SIMPCHINESE} "此目录与当前用户的安装位置不符。请在 Windows「设置 → 应用」中卸载 DevTools Workbench。"

Function .onInit
  ${IfNot} ${RunningX64}
  ${OrIfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONSTOP "$(UnsupportedOS)" /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
FunctionEnd

; Check both the interactive directory page and silent installations using /D=.
Function CheckInstallDirectory
  ; GetFullPathName can return an empty string when a first-install target
  ; does not exist yet. NSIS supplies an absolute path for the page and /D=.
  ${GetRoot} "$INSTDIR" $0
  ${If} $0 == ""
  ${OrIf} $INSTDIR == "$0\"
  ${OrIf} $INSTDIR == "$0"
    Goto invalid
  ${EndIf}

  ; Only one directory can own this user's shortcuts and uninstall entry.
  ReadRegStr $1 HKCU "${UNINSTALL_KEY}" "InstallLocation"
  ${If} $1 != ""
  ${AndIf} ${FileExists} "$1\${EXE}"
    ${If} $INSTDIR != $1
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(MoveApp)" /SD IDOK
      IfSilent 0 +2
      SetErrorLevel 11
      Abort
    ${EndIf}
    Return
  ${EndIf}

  ; Never overwrite unrelated files in a folder selected for a new install.
  ${If} ${FileExists} "$INSTDIR\*.*"
    System::Call 'shlwapi::PathIsDirectoryEmptyW(w "$INSTDIR") i.r0'
    StrCmp $0 1 0 invalid
  ${EndIf}
  Return
  invalid:
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(ChooseFolder)" /SD IDOK
    IfSilent 0 +2
    SetErrorLevel 10
    Abort
FunctionEnd

!macro CheckAppClosed
  retry:
  IfFileExists "$INSTDIR\${EXE}" 0 done
  ClearErrors
  FileOpen $0 "$INSTDIR\${EXE}" a
  ${If} ${Errors}
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(CloseApp)" /SD IDCANCEL IDRETRY retry
    SetErrorLevel 1
    Abort
  ${EndIf}
  FileClose $0
  done:
!macroend

Section "Install"
  Call CheckInstallDirectory
  !insertmacro CheckAppClosed
  ClearErrors
  SetOutPath "$INSTDIR"
  IfErrors writeFailed
  GetTempFileName $0 "$INSTDIR"
  IfErrors writeFailed
  Delete "$0"
  File /r "${APP_DIR}/*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\${NAME}.lnk" "$INSTDIR\${EXE}"
  CreateShortcut "$DESKTOP\${NAME}.lnk" "$INSTDIR\${EXE}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${NAME}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "${NAME}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\${EXE}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "EstimatedSize" ${SIZE_KB}
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
  Goto installed
  writeFailed:
    MessageBox MB_OK|MB_ICONSTOP "$(NotWritable)" /SD IDOK
    SetErrorLevel 12
    Abort
  installed:
SectionEnd

Section "Uninstall"
  ReadRegStr $1 HKCU "${UNINSTALL_KEY}" "InstallLocation"
  ${If} $1 != $INSTDIR
    MessageBox MB_OK|MB_ICONSTOP "$(WrongUninstaller)" /SD IDOK
    SetErrorLevel 13
    Abort
  ${EndIf}
  !insertmacro CheckAppClosed
  Delete "$DESKTOP\${NAME}.lnk"
  Delete "$SMPROGRAMS\${NAME}.lnk"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  !include "out/windows-uninstall.nsh"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
