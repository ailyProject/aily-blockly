; Shared, per-machine Coder and Blockly installer. Read the saved target, never
; resolve or launch a shortcut. Public evidence is visited before user hints.
!include Win\Propkey.nsh

; Read System.AppUserModel.ID from the IShellLinkW already loaded in $1.
; Preserve $0-$2 (path and COM objects), $4 (target) and the enumeration.
Function ailyGetLinkAppId
  StrCpy $ailyLinkAppId ""
  System::Call '$1->0(g "{886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99}", *p .r5) i .r3'
  StrCmp $3 0 0 done
  Push $0
  Push $7
  System::Call '*${SYSSTRUCT_PROPERTYKEY}(${PKEY_AppUserModel_ID}) p.r6'
  ; A struct literal with only VT_EMPTY allocates just the two-byte tag in
  ; System.dll. GetValue writes the entire PROPVARIANT, including its union.
  System::Alloc ${SYSSIZEOF_PROPVARIANT}
  Pop $7
  StrCmp $6 0 freeBuffers
  StrCmp $7 0 freeBuffers
  System::Call '$5->5(p r6, p r7) i .r3' ; IPropertyStore::GetValue
  ${If} $3 == 0
    System::Call 'propsys::PropVariantToString(p r7, w .r3, i ${NSIS_MAX_STRLEN}) i .r0'
    ${If} $0 == 0
      StrCpy $ailyLinkAppId $3
    ${EndIf}
  ${EndIf}
  System::Call 'ole32::PropVariantClear(p r7)'
  freeBuffers:
  System::Free $7
  System::Free $6
  Pop $7
  Pop $0
  System::Call '$5->2()'
  done:
FunctionEnd

; $4 is the raw target. A missing target may identify a link to repair after
; installation, but must never be used to choose an installation directory.
Function ailyConsiderLink
  StrCpy $3 $4 2 1
  StrCmp $3 ":\" 0 done
  ${StdUtils.GetParentPath} $5 "$4"
  StrCmp $4 "$5\${APP_EXECUTABLE_FILENAME}" 0 done
  StrCpy $3 $4 3
  System::Call 'kernel32::GetDriveTypeW(w r3) i .r6'
  StrCmp $6 3 0 done ; DRIVE_FIXED, no network, removable or unavailable drives
  ; NSIS GetFullPathName returns empty for a deleted directory. Normalize
  ; lexically so a dangling target is still available for comparison.
  System::Call 'kernel32::GetFullPathNameW(w r5, i ${NSIS_MAX_STRLEN}, w .r3, p 0) i .r6'
  StrCmp $6 0 done
  IntCmp $6 ${NSIS_MAX_STRLEN} done +1 done
  StrCmp $3 $5 0 done
  Push $5
  Call ailyGetLinkAppId
  Pop $5
  StrCmp $ailyLinkAppId "${APP_ID}" 0 done
  System::Call 'kernel32::GetFileAttributesW(w r4) i .r3 ?e'
  Pop $6
  ${If} $3 = -1
    ${If} $6 = 2 ; ERROR_FILE_NOT_FOUND
    ${OrIf} $6 = 3 ; ERROR_PATH_NOT_FOUND
      ${If} $ailyMissingDir == ""
        StrCpy $ailyMissingDir $5
      ${ElseIf} $ailyMissingDir != $5
        StrCpy $ailyMissingConflict "true"
      ${EndIf}
    ${EndIf}
    Return
  ${EndIf}
  IntOp $3 $3 & 0x410 ; directory or reparse point
  StrCmp $3 0 0 done
  System::Call 'kernel32::GetFileAttributesW(w "$5\${UNINSTALL_FILENAME}") i .r3'
  IntOp $3 $3 & 0x410
  StrCmp $3 0 0 done
  ; Do not follow directory junctions or accept a volume root.
  StrCpy $6 $5
  loop:
    StrCpy $3 $6 "" 3
    StrCmp $3 "" done
    System::Call 'kernel32::GetFileAttributesW(w r6) i .r3'
    IntOp $3 $3 & 0x400
    StrCmp $3 0 0 done
    ${StdUtils.GetParentPath} $6 "$6"
    StrLen $3 $6
    IntCmp $3 3 accepted accepted loop
  accepted:
  ${If} $ailyLinkDir == ""
    StrCpy $ailyLinkDir $5
  ${ElseIf} $ailyLinkDir != $5
    StrCpy $ailyLinkConflict "true"
  ${EndIf}
  ${If} $ailyLinkScope == "public"
    StrCpy $ailyPublicLinkDir $5
  ${EndIf}
  done:
FunctionEnd

; Only inspect the desktop and the Programs folder used by the installer.
; A renamed link is identified by product ID and target, not by display name.
Function ailyVisitFolder
  StrCmp $9 "" done
  FindFirst $7 $8 "$9\*.lnk"
  loop:
    StrCmp $8 "" close
    StrCpy $0 "$9\$8"
    ${If} $ailyLinkAction == "repair"
      ; The standard public link has its own ownership and migration rules.
      StrCmp $0 "$newDesktopLink" next
      StrCpy $ailyDesktopOldExe "$ailyRetargetDir\${APP_EXECUTABLE_FILENAME}"
    ${EndIf}
    Call ailyReadDesktopLink
    next:
    FindNext $7 $8
    Goto loop
  close:
  FindClose $7
  done:
  ClearErrors
FunctionEnd

Function ailyVisitLinks
  StrCpy $9 "$DESKTOP"
  Call ailyVisitFolder
  ${If} $ailyLinkAction == "scan"
    !ifdef MENU_FILENAME
      StrCpy $9 "$SMPROGRAMS\${MENU_FILENAME}"
    !else
      StrCpy $9 "$SMPROGRAMS"
    !endif
    Call ailyVisitFolder
  ${EndIf}
FunctionEnd

Function ailyFindInstallLinks
  StrCpy $ailyLinkAction "scan"
  StrCpy $ailyLinkScope "public"
  SetShellVarContext all
  Call ailyVisitLinks
  StrCpy $ailyLinkScope "personal"
  SetShellVarContext current
  Call ailyVisitLinks
  SetShellVarContext all
FunctionEnd

; Both the replacement and the duplicate must be ordinary launchers. Treat
; failures and custom fields conservatively. $1 is the loaded IShellLinkW.
Function ailyCheckPlainLink
  Call ailyGetLinkAppId
  StrCmp $ailyLinkAppId "${APP_ID}" 0 done
  System::Call '$1->10(w .r5, i ${NSIS_MAX_STRLEN}) i.r3' ; arguments
  StrCmp $3 0 0 done
  StrCmp $5 "" 0 done
  System::Call '$1->12(*i .r5) i.r3' ; hotkey
  StrCmp $3 0 0 done
  StrCmp $5 0 0 done
  System::Call '$1->14(*i .r5) i.r3' ; show command
  StrCmp $3 0 0 done
  StrCmp $5 1 0 done
  System::Call '$1->6(w .r5, i ${NSIS_MAX_STRLEN}) i.r3' ; description
  StrCmp $3 0 0 done
  StrCmp $5 "" +2
  StrCmp $5 "${APP_DESCRIPTION}" 0 done
  ${StdUtils.GetParentPath} $6 "$4"
  System::Call '$1->8(w .r5, i ${NSIS_MAX_STRLEN}) i.r3'
  StrCmp $3 0 0 done
  StrCmp $5 "" +2
  StrCmp $5 "$6" 0 done
  System::Call '$1->16(w .r5, i ${NSIS_MAX_STRLEN}, *i .r6) i.r3'
  StrCmp $3 0 0 done
  StrCmp $6 0 0 done
  StrCmp $5 "" +2
  StrCmp $5 "$4" 0 done
  ; IShellLinkDataList::GetFlags, including Run as administrator.
  System::Call '$1->0(g "{45E2B4AE-B1C3-11D0-B92F-00A0C90312E1}", *p .r5) i.r3'
  StrCmp $3 0 0 done
  System::Call '$5->6(*i .r6) i.r3'
  System::Call '$5->2()'
  StrCmp $3 0 0 done
  IntOp $6 $6 & 0x2000
  StrCmp $6 0 0 done
  StrCpy $ailyPlainLink "true"
  done:
FunctionEnd

; A personal link can never authorize removal of a shared entry. Check both
; standard filenames again after installation, before repairing moved links.
Function ailyRemoveStaleDuplicate
  StrCmp $ailyDesktopOwned 1 0 done
  StrCmp $ailyMissingDir "" done
  StrCmp $ailyMissingConflict "true" done
  StrCmp $ailyLinkConflict "true" done
  StrCmp $ailyMissingDir $INSTDIR done
  IfFileExists "$appExe" 0 done
  StrCpy $ailyLinkAction "verify"
  StrCpy $ailyPlainLink ""
  StrCpy $0 "$newDesktopLink"
  Call ailyReadDesktopLink
  StrCmp $4 "$appExe" 0 done
  StrCmp $ailyPlainLink "true" 0 done
  StrCpy $ailyPlainLink ""
  StrCpy $0 "$DESKTOP\${SHORTCUT_NAME}.lnk"
  StrCmp $0 "$newDesktopLink" done
  Call ailyReadDesktopLink
  StrCmp $4 "$ailyMissingDir\${APP_EXECUTABLE_FILENAME}" 0 done
  StrCmp $ailyPlainLink "true" 0 done
  ; A disconnected volume or access denied does not mean the file is gone.
  StrCpy $5 $4 3
  System::Call 'kernel32::GetDriveTypeW(w r5) i.r3'
  StrCmp $3 3 0 done
  System::Call 'kernel32::GetFileAttributesW(w r4) i.r3 ?e'
  Pop $5
  IntCmp $3 -1 0 done done
  StrCmp $5 2 +2
  StrCmp $5 3 0 done
  System::Call 'kernel32::DeleteFileW(w r0) i.r3'
  ${If} $3 != 0
    System::Call 'shell32::SHChangeNotify(i 4, i 5, w r0, p 0)' ; SHCNE_DELETE
  ${EndIf}
  done:
FunctionEnd

; SetShellVarContext changes folders, not privileges. Never save a user-owned
; link as administrator. If this session has no Explorer token, leave it alone.
Function ailyRepairPersonalLinks
  System::Call 'user32::GetShellWindow() p.r0'
  StrCmp $0 0 done
  System::Call 'user32::GetWindowThreadProcessId(p r0, *i .r1) i.r2'
  StrCmp $2 0 done
  System::Call 'kernel32::OpenProcess(i 0x1000, i 0, i r1) p.r0'
  StrCmp $0 0 done
  System::Call 'advapi32::OpenProcessToken(p r0, i 10, *p .r1) i.r2'
  System::Call 'kernel32::CloseHandle(p r0)'
  StrCmp $2 0 done
  System::Call 'advapi32::ImpersonateLoggedOnUser(p r1) i.r2'
  System::Call 'kernel32::CloseHandle(p r1)'
  StrCmp $2 0 done
  SetShellVarContext current
  Call ailyRemoveStaleDuplicate
  ${If} $ailyRetargetDir != ""
  ${AndIf} $ailyRetargetDir != $INSTDIR
    StrCpy $ailyLinkAction "repair"
    Call ailyVisitLinks
  ${EndIf}
  SetShellVarContext all
  System::Call 'advapi32::RevertToSelf() i.r2'
  ${If} $2 == 0
    Abort "Could not restore installation privileges."
  ${EndIf}
  done:
FunctionEnd

Function ailyRepairDesktopLinks
  StrCpy $ailyRetargetDir $ailyOldDir
  ; Never let an unrelated stale copy displace the confirmed installation
  ; or change ownership of its public shortcut on a normal update.
  ${If} $ailyOldDir == ""
  ${AndIf} $ailyOriginalDir == ""
  ${AndIf} $ailyConfirmDir == "true"
  ${AndIf} $ailyMissingDir != ""
  ${AndIf} $ailyMissingConflict != "true"
    ${If} $ailyMissingDir == $INSTDIR
    ${OrIfNot} ${FileExists} "$ailyMissingDir\${APP_EXECUTABLE_FILENAME}"
      StrCpy $ailyRetargetDir $ailyMissingDir
    ${EndIf}
  ${EndIf}
  StrCpy $ailyDesktopNewExe "$appExe"
  ${If} $ailyRetargetDir != ""
  ${AndIf} $ailyRetargetDir != $INSTDIR
    StrCpy $ailyLinkAction "repair"
    Call ailyVisitLinks
  ${EndIf}
  StrCpy $ailyLinkAction "standard"
  StrCpy $ailyDesktopOldExe ""
FunctionEnd
