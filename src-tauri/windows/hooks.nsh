; What the installer does beside Tauri's own steps.

; An uninstall has Windows forget the certificate the app made for its browser
; tabs (desktop.rs, REMOVE_CERTIFICATE), about which Windows asks the user. An
; update keeps it, so that nobody is asked twice: the updater's (/UPDATE), and
; that of a newer installer, which runs this uninstaller where it is installed
; instead of from the copy in a temporary folder it otherwise runs from.
; Deleting the app's data takes it along in any case: nothing would know it.
; A silent uninstall asks nothing, and leaves it.
!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
  ${AndIfNot} ${Silent}
    ${If} $EXEDIR != $INSTDIR
    ${OrIf} $DeleteAppDataCheckboxState = 1
      ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --remove-browser-certificate'
    ${EndIf}
  ${EndIf}

  ; Windows also forgets the container the thumbnail worker is confined to
  ; (backend/thumbnails), which is the user's. Another Dirac installed for
  ; them tells Windows of it again when it needs it.
  ${If} $UpdateMode <> 1
    System::Call 'userenv::DeleteAppContainerProfile(w "chat.dirac.thumbnails") i .r0'
  ${EndIf}
!macroend

; The update window (dirac-update.exe) runs from here while it installs this,
; and a running program cannot be replaced. The current helper moves itself to
; `dirac-update.old.exe` before starting this installer, so this leaves that
; running copy alone and only moves `dirac-update.exe` aside when an older
; helper did not. Any stale completion mark is cleared before copying files.
!macro NSIS_HOOK_PREINSTALL
  Delete "$INSTDIR\dirac-update.done"
  Delete "$INSTDIR\dirac-update.exe.old"
  Delete "$INSTDIR\dirac-update.old.exe"
  ${IfNot} ${FileExists} "$INSTDIR\dirac-update.old.exe"
    ${If} ${FileExists} "$INSTDIR\dirac-update.exe"
      Rename "$INSTDIR\dirac-update.exe" "$INSTDIR\dirac-update.old.exe"
    ${EndIf}
  ${EndIf}
!macroend

; Written only after every file, registry entry and shortcut is in place, so
; recovery knows whether an interrupted update finished or stopped halfway.
!macro NSIS_HOOK_POSTINSTALL
  ${If} $UpdateMode = 1
    ClearErrors
    FileOpen $R9 "$INSTDIR\dirac-update.done" w
    ${IfNot} ${Errors}
      FileWrite $R9 "${VERSION}"
      System::Call 'kernel32::FlushFileBuffers(p $R9)'
      FileClose $R9
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  Delete "$INSTDIR\dirac-update.exe.old"
  Delete "$INSTDIR\dirac-update.old.exe"
  Delete "$INSTDIR\dirac-update.lock"
  Delete "$INSTDIR\dirac-update.done"
  Delete "$INSTDIR\${MAINBINARYNAME}.exe.prev"
!macroend
