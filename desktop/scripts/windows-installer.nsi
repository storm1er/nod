Unicode true
!include "MUI2.nsh"
!include "x64.nsh"
!include "FileFunc.nsh"
Name "Nod"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\nod"
InstallDirRegKey HKCU "Software\nod" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID zlib
!ifdef SIGNER
  !uninstfinalize '"${NODE}" "${SIGNER}" "%1"' = 0
!endif
ShowInstDetails hide
AutoCloseWindow true
!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_ABORTWARNING
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE CheckInstallDirectory
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Function .onInit
  ${IfNot} ${IsNativeAMD64}
    MessageBox MB_ICONSTOP "Sorry, Nod requires Windows 11 on an Intel or AMD x64 computer. Windows on Arm is not supported." /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
  ReadRegStr $0 HKLM "Software\Microsoft\Windows NT\CurrentVersion" "CurrentBuildNumber"
  ${If} $0 < 22000
    MessageBox MB_ICONSTOP "Sorry, Nod requires Windows 11 or later." /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
FunctionEnd

Function .onInstSuccess
  IfRebootFlag 0 launch
    IfSilent 0 restart_question
      SetErrorLevel 3010
      Goto installed
    restart_question:
    MessageBox MB_YESNO|MB_ICONQUESTION "Nod is installed. Restart your PC now to finish installing WSL?$\r$\n$\r$\nNod's browser and workspace start after the restart. Until then, you can already chat with Nod." IDNO launch
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\RunOnce" "Nod" '"$INSTDIR\nod.exe"'
    Reboot
  launch:
  IfSilent installed
  Exec '"$INSTDIR\nod.exe"'
  installed:
FunctionEnd

Function .onRebootFailed
  Exec '"$INSTDIR\nod.exe"'
FunctionEnd

Function InstallWsl
  IfSilent 0 wsl_check
    ${GetParameters} $0
    ClearErrors
    ${GetOptions} $0 "/WSL" $1
    IfErrors wsl_done
  wsl_check:
  nsExec::Exec `"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$$p=Start-Process -FilePath (Join-Path $$env:SYSTEMROOT 'System32\wsl.exe') -ArgumentList '--status' -WindowStyle Hidden -PassThru; $$null=$$p.Handle; if (-not $$p.WaitForExit(15000)) { exit 0 }; exit $$p.ExitCode"`
  Pop $0
  StrCmp $0 "error" wsl_done
  StrCmp $0 "0" wsl_done
  MessageBox MB_YESNO|MB_ICONQUESTION "Nod runs its private browser and workspace in Windows Subsystem for Linux (WSL), which isn't on this PC yet.$\r$\n$\r$\nInstall it now? Windows asks for administrator approval, and you restart your PC afterwards." /SD IDYES IDNO wsl_done
  DetailPrint "Installing Windows Subsystem for Linux..."
  nsExec::Exec `"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$$ErrorActionPreference='Stop'; try { $$p=Start-Process -FilePath (Join-Path $$env:SYSTEMROOT 'System32\wsl.exe') -ArgumentList '--install','--no-distribution','--web-download' -Verb RunAs -Wait -PassThru } catch { exit 1223 }; exit $$p.ExitCode"`
  Pop $0
  StrCmp $0 "0" 0 wsl_done
  SetRebootFlag true
  CreateDirectory "$APPDATA\nod"
  FileOpen $1 "$APPDATA\nod\wsl-installer.json" w
  FileWrite $1 '{"trigger":"installer"}'
  FileClose $1
  wsl_done:
  ClearErrors
FunctionEnd

Function CheckInstallDirectory
  IfFileExists "$INSTDIR\.nod-installation" directory_ready
  FindFirst $0 $1 "$INSTDIR\*"
  directory_next:
    StrCmp $1 "" directory_empty
    StrCmp $1 "." directory_continue
    StrCmp $1 ".." directory_continue
    FindClose $0
    MessageBox MB_ICONSTOP "Choose an empty folder for Nod. The selected folder contains other files." /SD IDOK
    SetErrorLevel 1
    Abort
  directory_continue:
    FindNext $0 $1
    Goto directory_next
  directory_empty:
    FindClose $0
  directory_ready:
    SetErrorLevel 0
    ClearErrors
FunctionEnd

!macro CLOSE_NOD UN
Function ${UN}CloseNod
  IfFileExists "$INSTDIR\nod.exe" 0 nod_closed
  StrCpy $1 0
  nod_check:
    ClearErrors
    FileOpen $0 "$INSTDIR\nod.exe" a
    IfErrors nod_running
    FileClose $0
    Goto nod_closed
  nod_running:
    IntCmp $1 0 0 nod_wait nod_wait
    MessageBox MB_OKCANCEL|MB_ICONINFORMATION "Nod is still running. Select OK to quit Nod and continue." /SD IDOK IDOK nod_quit
    SetErrorLevel 1
    Abort
  nod_quit:
    DetailPrint "Waiting for Nod to quit..."
    Exec '"$INSTDIR\nod.exe" --quit'
  nod_wait:
    IntOp $1 $1 + 1
    IntCmp $1 240 nod_stuck 0 nod_stuck
    Sleep 500
    Goto nod_check
  nod_stuck:
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Nod is still running. Select its icon at the right of the taskbar, choose Quit Nod, then select Retry." /SD IDCANCEL IDRETRY nod_retry
    SetErrorLevel 1
    Abort
  nod_retry:
    StrCpy $1 1
    Goto nod_check
  nod_closed:
  System::Call 'Kernel32::SetEnvironmentVariable(t "NOD_INSTALL_DIR", t "$INSTDIR")i'
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process -Filter 'Name=''postgres.exe''' | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$env:NOD_INSTALL_DIR + '\', 'OrdinalIgnoreCase') } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"`
  Pop $0
  ClearErrors
FunctionEnd
!macroend
!insertmacro CLOSE_NOD ""
!insertmacro CLOSE_NOD "un."

Section "nod"
  Call CheckInstallDirectory
  Call CloseNod
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  FileOpen $0 "$INSTDIR\.nod-installation" w
  FileWrite $0 "nod-win32-x64"
  FileClose $0
  IfErrors 0 directory_marked
    SetErrorLevel 1
    Abort
  directory_marked:
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  RMDir /r "$INSTDIR\previous-resources"
  IfFileExists "$INSTDIR\resources\*.*" 0 resources_moved
    ClearErrors
    Rename "$INSTDIR\resources" "$INSTDIR\previous-resources"
    IfErrors 0 resources_moved
      MessageBox MB_ICONSTOP "Nod could not replace the files of its previous version. Close any program that has files open in the Nod folder, then run this installer again." /SD IDOK
      SetErrorLevel 1
      Abort
  resources_moved:
  ClearErrors
  File /r "${APP_DIR}\*"
  IfErrors install_failed
  IfFileExists "$INSTDIR\resources\engine\src\shared\app-pages.json" 0 install_failed
  !ifdef POSTGRES_FILES
    !include "${POSTGRES_FILES}"
  !endif
  Goto install_verified
  install_failed:
    IfFileExists "$INSTDIR\previous-resources\*.*" 0 install_abort
      RMDir /r "$INSTDIR\resources"
      Rename "$INSTDIR\previous-resources" "$INSTDIR\resources"
    install_abort:
    MessageBox MB_ICONSTOP "Nod could not finish extracting its files. Check free disk space and close any program using the Nod folder, then run this installer again." /SD IDOK
    SetErrorLevel 1
    Abort
  install_verified:
  ClearErrors
  Rename "$INSTDIR\previous-resources\engine\windows-runtime\guest.tar.gz" "$INSTDIR\resources\engine\windows-runtime\guest.tar.gz"
  ClearErrors
  RMDir /r "$INSTDIR\previous-resources"
  IfFileExists "$EXEDIR\nod-Runtime-win32-x64.tar.gz" 0 runtime_copied
    ClearErrors
    CopyFiles /SILENT "$EXEDIR\nod-Runtime-win32-x64.tar.gz" "$INSTDIR\resources\engine\windows-runtime\guest.tar.gz"
    IfErrors 0 runtime_copied
      MessageBox MB_ICONSTOP "Nod could not copy its runtime. Check free disk space, then run this installer again." /SD IDOK
      SetErrorLevel 1
      Abort
  runtime_copied:
  CreateDirectory "$SMPROGRAMS\Nod"
  CreateShortcut "$SMPROGRAMS\Nod\Nod.lnk" "$INSTDIR\nod.exe"
  CreateShortcut "$SMPROGRAMS\Nod\Uninstall.lnk" "$INSTDIR\Uninstall.exe"
  CreateShortcut "$DESKTOP\Nod.lnk" "$INSTDIR\nod.exe"
  WriteRegStr HKCU "Software\nod" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\nod" "DisplayName" "Nod"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\nod" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\nod" "Publisher" "n8n GmbH"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\nod" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\nod" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\nod" "NoRepair" 1
  Call InstallWsl
SectionEnd

Section "Uninstall"
  Call un.CloseNod
  SetShellVarContext current
  Delete "$DESKTOP\Nod.lnk"
  Delete "$SMPROGRAMS\Nod\Nod.lnk"
  Delete "$SMPROGRAMS\Nod\Uninstall.lnk"
  RMDir "$SMPROGRAMS\Nod"
  IfFileExists "$INSTDIR\.nod-installation" 0 files_removed
    RMDir /r "$INSTDIR"
  files_removed:
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\nod"
  DeleteRegKey HKCU "Software\nod"
SectionEnd
