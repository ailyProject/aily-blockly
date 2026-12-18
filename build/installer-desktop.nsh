; Both products install for all users. Own the public desktop entry, never the
; current user's desktop. Builder normally recreates/removes links by name
; when --keep-shortcuts is unavailable (e.g. a change of install directory).
!include LogicLib.nsh
!define DO_NOT_CREATE_DESKTOP_SHORTCUT

Var ailyDesktopOwned

!ifdef BUILD_UNINSTALLER
  !macro customUnInit
    !insertmacro ailyCheckUninstallLocation
    ReadRegDWORD $ailyDesktopOwned SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" AilyDesktopOwned
  !macroend

  !macro customUnInstall
    ${If} $ailyDesktopOwned == "1"
    ${AndIfNot} ${isUpdated}
    ${AndIfNot} ${isKeepShortcuts}
      StrCpy $0 "$DESKTOP\${SHORTCUT_NAME}.lnk"
      Call un.ailyReadDesktopLink
      ${If} $4 == "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        WinShell::UninstShortcut "$0"
        Delete "$0"
      ${EndIf}
    ${EndIf}
  !macroend
!else
  Var ailyLegacyDesktopHandle
  Var ailyShortcutSchema
  Var ailyDesktopOldExe
  Var ailyDesktopNewExe

  !macro ailyPrepareDesktop
    ReadRegDWORD $ailyShortcutSchema SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" AilyShortcutSchema
    ReadRegDWORD $ailyDesktopOwned SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" AilyDesktopOwned
    StrCpy $ailyLegacyDesktopHandle 0
    ${If} $ailyUpgrade == "true"
    ${AndIf} ${FileExists} "$DESKTOP\${SHORTCUT_NAME}.lnk"
      ; Old uninstallers delete by name, even with --keep-shortcuts. Request
      ; GENERIC_READ (query-only handles do not participate in share checks)
      ; without SHARE_DELETE until they exit. Protect unrelated links too.
      System::Call 'kernel32::CreateFileW(w "$DESKTOP\${SHORTCUT_NAME}.lnk", i 0x80000000, i 3, p 0, i 3, i 0, p 0) p .r0'
      ${If} $0 = -1
      ${OrIf} $0 = 0
        Abort "Unable to preserve the existing desktop shortcut. Close applications using the shortcut and retry."
      ${EndIf}
      StrCpy $ailyLegacyDesktopHandle $0
    ${EndIf}
    ClearErrors
  !macroend

  !macro ailyInstallDesktop
    ${If} $ailyLegacyDesktopHandle != 0
      System::Call 'kernel32::CloseHandle(p $ailyLegacyDesktopHandle)'
      StrCpy $ailyLegacyDesktopHandle 0
    ${EndIf}

    ; A personal link can be a moved shortcut or a deliberately distinct
    ; launcher. Don't delete either user's link or the other users' entry.
    SetShellVarContext current
    StrCpy $0 "$DESKTOP\${SHORTCUT_NAME}.lnk"
    SetShellVarContext all
    StrCpy $ailyDesktopOldExe ""
    Call ailyReadDesktopLink
    ${If} $4 == $appExe
      DetailPrint "Existing personal desktop shortcut points to this installation."
    ${ElseIf} $4 != ""
      DetailPrint "Preserving a personal desktop shortcut with a different target."
    ${EndIf}

    ${If} ${FileExists} "$newDesktopLink"
      ; An explicit 0 marks a pre-existing, unmanaged link. Older installers
      ; had no marker; require the exact executable of a verified installation.
      ${If} $ailyDesktopOwned != "0"
      ${AndIf} $ailyOldDir != ""
        StrCpy $ailyDesktopOldExe "$ailyOldDir\${APP_EXECUTABLE_FILENAME}"
      ${EndIf}
      StrCpy $ailyDesktopOwned 0
      StrCpy $ailyDesktopNewExe "$appExe"
      StrCpy $0 "$newDesktopLink"
      Call ailyReadDesktopLink
      ${If} $ailyDesktopOldExe != ""
      ${AndIf} $4 == $appExe
        StrCpy $ailyDesktopOwned 1
        ${If} $ailyShortcutSchema != 1
          WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
        ${EndIf}
        !ifdef AILY_UPDATE_SHORTCUT_DESCRIPTION
          Push "$newDesktopLink"
          Call ailyUpdateShortcutDescription
        !endif
      ${Else}
        DetailPrint "Preserving an unmanaged public desktop shortcut."
      ${EndIf}
    ${Else}
      StrCpy $ailyDesktopOwned 0
      ; No desktop entry on upgrade is a valid user choice, including when
      ; an existing shortcut was renamed or moved off the desktop entirely.
      ${If} $ailyUpgrade != "true"
      ${AndIfNot} ${isNoDesktopShortcut}
      ${AndIfNot} ${FileExists} "$0"
        CreateShortcut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
        ${IfNot} ${FileExists} "$newDesktopLink"
          Abort "Unable to create the desktop shortcut. Check desktop folder permissions, then retry."
        ${EndIf}
        WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
        StrCpy $ailyDesktopOwned 1
      ${EndIf}
    ${EndIf}
    WriteRegDWORD SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" AilyDesktopOwned $ailyDesktopOwned
    WriteRegDWORD SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" AilyShortcutSchema 1
  !macroend
!endif

; $0: shortcut path. Returns the raw target in $4, empty on error. No Resolve
; (which could follow a moved target or prompt). Clobbers $1-$3, $5-$6.
!ifdef BUILD_UNINSTALLER
  Function un.ailyReadDesktopLink
!else
  Function ailyReadDesktopLink
!endif
  StrCpy $4 ""
  ${IfNot} ${FileExists} "$0"
    Return
  ${EndIf}
  System::Call 'kernel32::GetFileAttributesW(w r0) i .r3'
  IntOp $3 $3 & 0x400 ; FILE_ATTRIBUTE_REPARSE_POINT
  ${If} $3 != 0
    Return
  ${EndIf}
  System::Call 'ole32::CoCreateInstance(g "{00021401-0000-0000-C000-000000000046}", p 0, i 1, g "{000214F9-0000-0000-C000-000000000046}", *p .r1) i .r3'
  StrCmp $3 0 0 done
  System::Call '$1->0(g "{0000010B-0000-0000-C000-000000000046}", *p .r2) i .r3'
  StrCmp $3 0 0 releaseLink
  System::Call '$2->5(w r0, i 0) i .r3' ; IPersistFile::Load
  StrCmp $3 0 0 releaseFile
  System::Call '$1->3(w .r4, i ${NSIS_MAX_STRLEN}, p 0, i 4) i .r3' ; IShellLinkW::GetPath(SLGP_RAWPATH)
  ${If} $3 != 0
    StrCpy $4 ""
    Goto releaseFile
  ${EndIf}

  !ifndef BUILD_UNINSTALLER
    ; Only change the known public entry after an explicit directory change.
    ; Keep its launch options and custom icon/working directory intact.
    ${If} $4 != $ailyDesktopOldExe
      StrCpy $ailyDesktopOldExe ""
    ${ElseIf} $ailyDesktopOldExe != ""
    ${AndIf} $4 != $ailyDesktopNewExe
      System::Call '$1->20(w "$ailyDesktopNewExe") i .r3' ; SetPath
      StrCmp $3 0 0 releaseFile
      System::Call '$1->8(w .r5, i ${NSIS_MAX_STRLEN}) i .r3' ; GetWorkingDirectory
      ${If} $3 == 0
      ${AndIf} $5 == $ailyOldDir
        System::Call '$1->9(w "$INSTDIR") i .r3'
      ${EndIf}
      System::Call '$1->16(w .r5, i ${NSIS_MAX_STRLEN}, *i .r6) i .r3' ; GetIconLocation
      ${If} $3 == 0
        ${If} $5 == $ailyDesktopOldExe
          System::Call '$1->17(w "$ailyDesktopNewExe", i r6) i .r3'
        ${ElseIf} $5 == "$ailyOldDir\resources\icon.ico"
          System::Call '$1->17(w "$INSTDIR\resources\icon.ico", i r6) i .r3'
        ${EndIf}
      ${EndIf}
      System::Call '$2->6(w r0, i 1) i .r3' ; IPersistFile::Save
      ${If} $3 == 0
        StrCpy $4 $ailyDesktopNewExe
      ${Else}
        DetailPrint "Could not retarget the public desktop shortcut ($3)."
      ${EndIf}
    ${EndIf}
  !endif

  releaseFile:
  System::Call '$2->2()'
  releaseLink:
  System::Call '$1->2()'
  done:
  ClearErrors
FunctionEnd
