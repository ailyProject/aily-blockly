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

  Var ailySkipOldUninstall

  Var ailyLinkDir
  Var ailyPublicLinkDir
  Var ailyLinkConflict
  Var ailyMissingDir
  Var ailyMissingConflict
  Var ailyLinkAction
  Var ailyLinkScope
  Var ailyLinkAppId
  Var ailyPlainLink
  Var ailyRetargetDir
  Var ailyDesktopOldExe
  Var ailyDesktopNewExe

  ; Pick a candidate for the directory page. It is only safe for unattended
  ; replacement after checking all the other locations and both executables.
  !macro ailyConsiderDir candidate
    ${If} $ailyOriginalDir == ""
    ${AndIf} ${candidate} != ""
    ${AndIf} ${FileExists} "${candidate}\${APP_EXECUTABLE_FILENAME}"
      GetFullPathName $R4 "${candidate}"
      ${If} $R4 == ${candidate}
        StrCpy $ailyOriginalDir $R4
      ${EndIf}
    ${EndIf}
  !macroend

  !macro ailyResolveInstallLocation
    StrCpy $ailyUpgrade "false"
    StrCpy $ailyConfirmDir "false"
    StrCpy $ailySkipOldUninstall "false"
    StrCpy $ailyOldDir ""
    StrCpy $ailyOriginalDir ""
    Call ailyFindInstallLinks
    ReadRegStr $R0 HKLM "${UNINSTALL_REGISTRY_KEY}" UninstallString
    ReadRegStr $R6 HKLM "${UNINSTALL_REGISTRY_KEY}" QuietUninstallString
    ReadRegStr $R7 HKLM "${UNINSTALL_REGISTRY_KEY}" DisplayIcon
    ${StdUtils.GetParameter} $R1 "D" ""
    ${If} $R1 != ""
      ; customInit restored spaces in the path. Without /D the builder's
      ; implicit Program Files default is not evidence of an installation.
      StrCpy $R1 $INSTDIR
    ${EndIf}
    ${If} $perMachineInstallationFolder != ""
    ${OrIf} $R0 != ""
    ${OrIf} $R6 != ""
    ${OrIf} $R7 != ""
    ${OrIf} $ailyLinkDir != ""
    ${OrIf} $ailyMissingDir != ""
    ${OrIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      StrCpy $ailyUpgrade "true"
    ${ElseIf} ${isUpdated}
      ; NsisUpdater starts with --updated. Keep the legacy first-install
      ; deployment form /S /D=<empty directory> --updated working.
      ${StdUtils.GetAllParameters} $R2 0
      StrCpy $R2 $R2 9
      ${If} $R1 == ""
      ${OrIf} $R2 == "--updated"
      ${OrIf} ${isForceRun}
        StrCpy $ailyUpgrade "true"
      ${EndIf}
    ${EndIf}

    ${If} $ailyUpgrade == "true"
      ; Prefer the running client, then the registered uninstall command.
      !insertmacro ailyConsiderDir $R1
      Push $R0
      Call GetInQuotes
      Pop $R2
      ${StdUtils.GetParentPath} $R3 "$R2"
      ${If} $R0 == '"$R3\${UNINSTALL_FILENAME}" /allusers'
        !insertmacro ailyConsiderDir $R3
        ${If} ${FileExists} "$R2"
        ${AndIf} ${FileExists} "$R3\${APP_EXECUTABLE_FILENAME}"
          GetFullPathName $R4 "$R3"
          ${If} $R4 == $R3
            StrCpy $ailyOldDir $R3
          ${EndIf}
        ${EndIf}
      ${EndIf}
      !insertmacro ailyConsiderDir $perMachineInstallationFolder
      Push $R6
      Call GetInQuotes
      Pop $R2
      ${StdUtils.GetParentPath} $R3 "$R2"
      ${If} $R6 == '"$R3\${UNINSTALL_FILENAME}" /allusers /S'
        !insertmacro ailyConsiderDir $R3
      ${EndIf}
      ; Only the builder's own executable icon identifies an installation.
      ${StdUtils.GetParentPath} $R3 "$R7"
      ${If} $R7 == "$R3\${APP_EXECUTABLE_FILENAME},0"
        !insertmacro ailyConsiderDir $R3
      ${Else}
        StrCpy $R7 ""
      ${EndIf}

      ; A per-user link can suggest a directory, but cannot authorize a
      ; machine-wide install or the execution of an old uninstaller.
      ${If} $ailyOriginalDir == ""
      ${AndIf} $ailyLinkDir != ""
      ${AndIf} $ailyPublicLinkDir == ""
        StrCpy $ailyConfirmDir "true"
      ${EndIf}
      !insertmacro ailyConsiderDir $ailyLinkDir

      ; A missing record can be repaired. A contradictory record must not be
      ; silently overridden, even if only one of the copies still exists.
      ${If} $ailyOriginalDir == ""
      ${OrIfNot} ${FileExists} "$ailyOriginalDir\${UNINSTALL_FILENAME}"
      ${OrIf} $ailyLinkConflict == "true"
        StrCpy $ailyConfirmDir "true"
      ${ElseIf} $ailyLinkDir != ""
      ${AndIf} $ailyLinkDir != $ailyOriginalDir
        StrCpy $ailyConfirmDir "true"
      ${ElseIf} $R1 != ""
      ${AndIf} $R1 != $ailyOriginalDir
        StrCpy $ailyConfirmDir "true"
      ${ElseIf} $perMachineInstallationFolder != ""
      ${AndIf} $perMachineInstallationFolder != $ailyOriginalDir
        StrCpy $ailyConfirmDir "true"
      ${ElseIf} $R0 != ""
      ${AndIf} $R0 != '"$ailyOriginalDir\${UNINSTALL_FILENAME}" /allusers'
        StrCpy $ailyConfirmDir "true"
      ${ElseIf} $R6 != ""
      ${AndIf} $R6 != '"$ailyOriginalDir\${UNINSTALL_FILENAME}" /allusers /S'
        StrCpy $ailyConfirmDir "true"
      ${ElseIf} $R7 != ""
      ${AndIf} $R7 != "$ailyOriginalDir\${APP_EXECUTABLE_FILENAME},0"
        StrCpy $ailyConfirmDir "true"
      ${EndIf}

      ; The previous uninstaller reads the registry a second time. An
      ; in-place repair must bypass it even when the directory is certain.
      ${If} $ailyConfirmDir == "true"
      ${OrIf} $ailyOldDir == ""
      ${OrIf} $perMachineInstallationFolder != $ailyOldDir
        StrCpy $ailySkipOldUninstall "true"
      ${EndIf}
      StrCpy $INSTDIR $ailyOriginalDir
      ${If} $ailyConfirmDir != "true"
        StrCpy $ailyOldDir $ailyOriginalDir
      ${Else}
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
