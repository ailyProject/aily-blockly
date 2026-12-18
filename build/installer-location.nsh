; Both products are assisted, per-machine installations. The old uninstaller
; re-reads InstallLocation, even when invoked with an explicit _?= directory.
!macro ailyCheckUninstallLocation
  ReadRegStr $R0 HKLM "${UNINSTALL_REGISTRY_KEY}" UninstallString
  ; un.onInit sets OUTDIR to the original location before initMultiUser
  ; replaces INSTDIR. A stale copy must not uninstall a different one.
  ${If} $OUTDIR != $INSTDIR
  ${OrIf} $perMachineInstallationFolder == ""
  ${OrIf} $perMachineInstallationFolder != $INSTDIR
  ${OrIf} $R0 != '"$INSTDIR\${UNINSTALL_FILENAME}" /allusers'
    SetErrorLevel 2
    Quit
  ${EndIf}
!macroend

!ifndef BUILD_UNINSTALLER
  Var ailyUpgrade
  Var ailyOldDir
  Var ailyConfirmDir
  Var ailyOriginalDir

  !macro ailyResolveInstallLocation
    StrCpy $ailyUpgrade "false"
    StrCpy $ailyConfirmDir "false"
    StrCpy $ailyOldDir ""
    ReadRegStr $R0 HKLM "${UNINSTALL_REGISTRY_KEY}" UninstallString
    ${StdUtils.GetParameter} $R1 "D" ""
    ${If} $perMachineInstallationFolder != ""
    ${OrIf} $R0 != ""
    ${OrIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      StrCpy $ailyUpgrade "true"
    ${ElseIf} ${isUpdated}
      ; Keep explicit /D deployments to a new, empty target working.
      ${If} $R1 == ""
        StrCpy $ailyUpgrade "true"
      ${EndIf}
    ${EndIf}

    ${If} $ailyUpgrade == "true"
      ; An uninstaller registered on another drive is useful for suggesting
      ; the directory, but must never run with a missing or conflicting key.
      Push $R0
      Call GetInQuotes
      Pop $R2
      ${StdUtils.GetParentPath} $R3 "$R2"
      GetFullPathName $R4 "$R3"
      ${If} $R3 != ""
      ${AndIf} $R4 == $R3
      ${AndIf} $R0 == '"$R3\${UNINSTALL_FILENAME}" /allusers'
      ${AndIf} ${FileExists} "$R2"
      ${AndIf} ${FileExists} "$R3\${APP_EXECUTABLE_FILENAME}"
        StrCpy $ailyOldDir $R3
      ${EndIf}

      ; /D from a packaged client identifies the running copy. Older clients
      ; pass no hint, so they still need the two registry records to agree.
      ${If} $ailyOldDir == ""
      ${OrIf} $perMachineInstallationFolder != $ailyOldDir
      ${OrIf} $INSTDIR != $ailyOldDir
        StrCpy $ailyConfirmDir "true"
        ; Prefer the running copy to stale machine-wide registration.
        ${If} $R1 != ""
        ${AndIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
          StrCpy $ailyOriginalDir $INSTDIR
        ${ElseIf} $ailyOldDir != ""
          StrCpy $ailyOriginalDir $ailyOldDir
        ${ElseIf} $perMachineInstallationFolder != ""
        ${AndIf} ${FileExists} "$perMachineInstallationFolder\${APP_EXECUTABLE_FILENAME}"
          StrCpy $ailyOriginalDir $perMachineInstallationFolder
        ${Else}
          StrCpy $ailyOriginalDir ""
        ${EndIf}
        StrCpy $INSTDIR $ailyOriginalDir
        ${If} $ailyOriginalDir == ""
          ; Mirror electron-builder's per-machine first-install suggestion.
          ; Never treat this suggestion as a verified previous installation.
          StrCpy $INSTDIR "$PROGRAMFILES"
          !ifdef APP_64
            ${If} ${RunningX64}
              StrCpy $INSTDIR "$PROGRAMFILES64"
            ${EndIf}
          !endif
          !ifdef MENU_FILENAME
            StrCpy $INSTDIR "$INSTDIR\${MENU_FILENAME}"
          !endif
          StrCpy $INSTDIR "$INSTDIR\${APP_FILENAME}"
        ${EndIf}
        ; With no usable uninstall command, a link previously created by
        ; this installer can still be identified by the registered EXE.
        ReadRegDWORD $R5 HKLM "${INSTALL_REGISTRY_KEY}" AilyDesktopOwned
        ${If} $ailyOldDir == ""
        ${AndIf} $R5 == "1"
        ${AndIf} $perMachineInstallationFolder != ""
        ${AndIf} ${FileExists} "$perMachineInstallationFolder\${APP_EXECUTABLE_FILENAME}"
          StrCpy $ailyOldDir $perMachineInstallationFolder
        ${EndIf}
        ${If} ${Silent}
          ; Never install unattended into the default directory on recovery.
          ; A service without an interactive window station cannot prompt.
          System::Call 'user32::GetProcessWindowStation() p.r0'
          System::Alloc 12
          Pop $1
          System::Call 'user32::GetUserObjectInformationW(p r0, i 1, p r1, i 12, *i .r2) i.r3'
          System::Call '*$1(i, i, i .r2)'
          System::Free $1
          IntOp $2 $2 & 1 ; WSF_VISIBLE
          ${If} $3 == 0
          ${OrIf} $2 == 0
            SetErrorLevel 1459
            Quit
          ${EndIf}
          SetSilent normal
        ${EndIf}
      ${Else}
        StrCpy $ailyOriginalDir $INSTDIR
      ${EndIf}
    ${EndIf}
    ClearErrors
  !macroend

  !macro ailyDirectoryCallbacks
    Function ailyDirectoryPre
      ${If} ${isUpdated}
      ${AndIf} $ailyConfirmDir != "true"
        Abort
      ${EndIf}
    FunctionEnd

    Function ailyDirectoryShow
      ${If} $ailyConfirmDir == "true"
        ${If} $ailyOriginalDir == ""
          SendMessage $mui.DirectoryPage.Text ${WM_SETTEXT} 0 "STR:$(ailySuggestInstallDirectory)"
        ${Else}
          SendMessage $mui.DirectoryPage.Text ${WM_SETTEXT} 0 "STR:$(ailyConfirmInstallDirectory)"
        ${EndIf}
      ${EndIf}
    FunctionEnd
  !macroend
!endif
