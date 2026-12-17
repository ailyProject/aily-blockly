; Shared Blockly/Coder hooks for electron-builder 25.1.8.
; Keep the stock installer responsible for stopping the app and replacing files.
!ifndef BUILD_UNINSTALLER
  Var ailyUpgradeInPlace
  Var ailyLegacyDesktopHandle
  Var ailyShortcutSchema
  Var ailySilentInstallDir

  ; NSIS reads the entire final /D= argument, including spaces. The builder
  ; template has no InstallDir default, so this is empty without a native /D.
  !macro preInit
    StrCpy $ailySilentInstallDir $INSTDIR
  !macroend

  ; initMultiUser parses /D again via StdUtils, stopping at the first space.
  ; Keep its registered/default path for upgrades without an explicit target.
  !macro customInit
    ${If} ${Silent}
    ${AndIf} $ailySilentInstallDir != ""
      ; Legacy scripts sometimes put switches after /D. NSIS turns e.g.
      ; "Plain /allusers" into "Plain allusers". Only restore a directory
      ; present verbatim in the arguments, keeping the builder value when
      ; the next token after it is a long switch such as --updated.
      ${StdUtils.GetAllParameters} $R0 0
      ${StrContains} $R1 "/D=$ailySilentInstallDir" "$R0"
      ${StrContains} $R2 "/D=$INSTDIR --" "$R0"
      ${If} $R1 != ""
      ${AndIf} $R2 == ""
        StrCpy $INSTDIR $ailySilentInstallDir
      ${EndIf}
    ${EndIf}
  !macroend

  ; A manually launched installer is also an upgrade when the selected target
  ; is the registered installation. Upstream disables preservation without
  ; --updated when changing the installation directory is allowed.
  !macroundef _isUpdated
  !macro _isUpdated _a _b _t _f
    ${StdUtils.TestParameter} $R9 "updated"
    ; LogicLib conditions cannot be nested inside a LogicLib test macro.
    StrCmp "$ailyUpgradeInPlace" "true" 0 +2
    StrCpy $R9 "true"
    StrCmp "$R9" "true" `${_t}` `${_f}`
  !macroend
!endif

!macro customHeader
  !define MUI_FINISHPAGE_RUN_TEXT "启动 ${PRODUCT_NAME}"

  !ifndef BUILD_UNINSTALLER

    ; Runs after directory selection, before the stock install section.
    ; Opening or cancelling the wizard never removes installed files.
    Section "-Preserve upgrade shortcuts"
      StrCpy $ailyUpgradeInPlace "false"
      StrCpy $ailyLegacyDesktopHandle 0
      ReadRegDWORD $ailyShortcutSchema SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" AilyShortcutSchema
      ReadRegStr $R0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
      ${If} $R0 == $INSTDIR
      ${AndIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        StrCpy $ailyUpgradeInPlace "true"

        ; Legacy uninstallers ignore --keep-shortcuts in their custom hook and
        ; Delete the desktop link. Deny delete sharing until they have exited.
        ; The file/attributes stay intact; Windows releases the handle on exit,
        ; including failed, cancelled and terminated installations.
        ${If} ${FileExists} "$DESKTOP\${SHORTCUT_NAME}.lnk"
          ; A query-only handle (access=0) does NOT participate in Windows
          ; deletion sharing checks. Request GENERIC_READ and omit SHARE_DELETE.
          System::Call 'kernel32::CreateFileW(w "$DESKTOP\${SHORTCUT_NAME}.lnk", i 0x80000000, i 3, p 0, i 3, i 0, p 0) p .r0'
          StrCpy $ailyLegacyDesktopHandle $0
          IntCmp $ailyLegacyDesktopHandle -1 ailyShortcutLockFailed
          IntCmp $ailyLegacyDesktopHandle 0 ailyShortcutLockFailed
        ${EndIf}
      ${EndIf}
      Goto ailyShortcutLockReady
      ailyShortcutLockFailed:
        Abort "Unable to preserve the existing desktop shortcut. Close applications using the shortcut and retry."
      ailyShortcutLockReady:
      ClearErrors
    SectionEnd
  !endif
!macroend

!ifndef BUILD_UNINSTALLER
  !ifdef AILY_UPDATE_SHORTCUT_DESCRIPTION
    !include LogicLib.nsh

    Function ailyUpdateShortcutDescription
      Exch $0 ; Shortcut path.
      Push $1
      Push $2
      Push $3
      Push $4

      ; Windows ShellLink, IShellLinkW and IPersistFile. Load and save the same
      ; link so its target, launch options and property store are retained.
      System::Call 'ole32::CoCreateInstance(g "{00021401-0000-0000-C000-000000000046}", p 0, i 1, g "{000214F9-0000-0000-C000-000000000046}", *p .r1) i .r3'
      ${If} $3 != 0
        Goto shortcutDescriptionDone
      ${EndIf}
      System::Call '$1->0(g "{0000010B-0000-0000-C000-000000000046}", *p .r2) i .r3' ; QueryInterface
      ${If} $3 != 0
        Goto releaseShellLink
      ${EndIf}

      System::Call '$2->5(w r0, i 0) i .r3' ; IPersistFile::Load
      ${If} $3 != 0
        Goto releasePersistFile
      ${EndIf}
      System::Call '$1->6(w .r4, i ${NSIS_MAX_STRLEN}) i .r3' ; IShellLinkW::GetDescription
      ${If} $3 != 0
      ${OrIf} $4 S== "${APP_DESCRIPTION}"
        Goto releasePersistFile
      ${EndIf}

      System::Call '$1->7(w "${APP_DESCRIPTION}") i .r3' ; IShellLinkW::SetDescription
      ${If} $3 == 0
        System::Call '$2->6(w r0, i 1) i .r3' ; IPersistFile::Save
        ${If} $3 == 0
          System::Call 'shell32::SHChangeNotify(i 0x2000, i 5, w r0, p 0)' ; SHCNE_UPDATEITEM, SHCNF_PATHW
        ${EndIf}
      ${EndIf}

      releasePersistFile:
      System::Call '$2->2()' ; Release
      releaseShellLink:
      System::Call '$1->2()' ; Release
      shortcutDescriptionDone:
      ${If} $3 != 0
        DetailPrint "Unable to update shortcut description: $0 ($3)"
      ${EndIf}
      Pop $4
      Pop $3
      Pop $2
      Pop $1
      Pop $0
    FunctionEnd
  !endif
!endif

!macro customInstall
  ${If} $ailyLegacyDesktopHandle != 0
    System::Call 'kernel32::CloseHandle(p $ailyLegacyDesktopHandle)'
    StrCpy $ailyLegacyDesktopHandle 0
  ${EndIf}

  ; Repair missing links without overwriting retained links.
  ${IfNot} ${FileExists} "$newStartMenuLink"
    !insertmacro createMenuDirectory
    CreateShortcut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
  ${EndIf}
  ${IfNot} ${FileExists} "$newDesktopLink"
    CreateShortcut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
  ${ElseIf} $ailyShortcutSchema != 1
    ; Set the AppUserModelID once for legacy hand-created links.
    WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
  ${EndIf}
  ${IfNot} ${FileExists} "$newStartMenuLink"
  ${OrIfNot} ${FileExists} "$newDesktopLink"
    Abort "Unable to create application shortcuts. Check Start Menu and desktop folder permissions, then retry."
  ${EndIf}
  WriteRegDWORD SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" AilyShortcutSchema 1

  !ifdef AILY_UPDATE_SHORTCUT_DESCRIPTION
    ${If} $ailyUpgradeInPlace == "true"
      Push "$newStartMenuLink"
      Call ailyUpdateShortcutDescription
      Push "$newDesktopLink"
      Call ailyUpdateShortcutDescription
    ${EndIf}
  !endif

  ; Retained legacy links use the external icon; continue distributing it.
  System::Call 'shell32::SHChangeNotify(i 0x8000000, i 0, p 0, p 0)'

  nsExec::ExecToStack '"$INSTDIR\resources\child\7za.exe" x "$INSTDIR\resources\child\node-v22.19.0-win-x64.7z" -o"$INSTDIR\resources\child\node" -y'
  Pop $0
  Pop $1
  ${If} $0 == 0
    Delete "$INSTDIR\resources\child\node-v22.19.0-win-x64.7z"
  ${EndIf}

  FindFirst $0 $1 "$INSTDIR\resources\child\probe-rs-*.7z"
  ${If} $1 != ""
    nsExec::ExecToStack '"$INSTDIR\resources\child\7za.exe" x "$INSTDIR\resources\child\$1" -o"$INSTDIR\resources\child\probe-rs" -y'
    Pop $2
    Pop $3
    ${If} $2 == 0
      Delete "$INSTDIR\resources\child\$1"
    ${EndIf}
  ${EndIf}
  FindClose $0
!macroend
