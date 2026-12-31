; The Electron NSIS installer owns the same shortcuts but a different uninstall
; key. Never let its uninstaller remove the new version's shortcuts afterwards.
!macro NSIS_HOOK_PREINSTALL
  !if "${PRODUCTNAME}" == "DevTools Workbench"
    Push $0
    ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DevToolsWorkbench" "InstallLocation"
    ${If} $0 != ""
    ${AndIf} ${FileExists} "$0\DevTools Workbench.exe"
      MessageBox MB_OK|MB_ICONSTOP "请先用迁移助手导出数据，然后在 Windows 设置中卸载旧版 DevTools Workbench。旧版数据会保留。$\r$\nExport with Migration Assistant, then uninstall the Electron version in Windows Settings. Your data will be kept." /SD IDOK
      SetErrorLevel 14
      Abort
    ${EndIf}
    Pop $0
  !endif
  ${If} ${FileExists} "$INSTDIR\DevTools Workbench.exe"
  !if "${PRODUCTNAME}" == "DevTools Workbench"
    ${OrIf} ${FileExists} "$INSTDIR\devtools-pg-prototype.exe"
  !else
    ${OrIf} ${FileExists} "$INSTDIR\devtools-workbench.exe"
  !endif
    MessageBox MB_OK|MB_ICONSTOP "此目录已有其他版本，请另选安装目录。$\r$\nChoose a directory without another edition of DevTools Workbench." /SD IDOK
    SetErrorLevel 15
    Abort
  ${EndIf}
!macroend
