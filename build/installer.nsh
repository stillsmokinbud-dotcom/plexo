# Custom NSIS hooks, picked up automatically by electron-builder from build/installer.nsh.

# Replaces electron-builder's default finish page (assistedInstaller.nsh) to add a
# "Create a desktop shortcut" checkbox, checked by default. The install step has already created
# the shortcut (createDesktopShortcut in electron-builder.yml), so the checkbox only decides whether
# it stays: unchecked deletes it, checked recreates it if an earlier install left it missing.
# Silent installs and auto-updates skip this page and keep the default behaviour.
!macro customFinishPage
  # Same "Run Plexo" checkbox as the default finish page.
  !ifndef HIDE_RUN_AFTER_FINISH
    Function StartApp
      ${if} ${isUpdated}
        StrCpy $1 "--updated"
      ${else}
        StrCpy $1 ""
      ${endif}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
    FunctionEnd

    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
  !endif

  # MUI only offers a "Show Readme" checkbox here; we relabel it and point it at our function.
  !define MUI_FINISHPAGE_SHOWREADME ""
  !define MUI_FINISHPAGE_SHOWREADME_TEXT "Create a desktop shortcut"
  !define MUI_FINISHPAGE_SHOWREADME_FUNCTION "CreateDesktopShortcut"
  !define MUI_PAGE_CUSTOMFUNCTION_LEAVE "RemoveDesktopShortcutIfUnchecked"

  !insertmacro MUI_PAGE_FINISH

  # Defined after MUI_PAGE_FINISH because that is what declares $mui.FinishPage.ShowReadme.

  # Called by the finish page only when the checkbox is checked.
  Function CreateDesktopShortcut
    ${ifNot} ${FileExists} "$newDesktopLink"
      CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
      System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
    ${endIf}
  FunctionEnd

  # Runs when the user clicks Finish, before the checkbox actions above.
  Function RemoveDesktopShortcutIfUnchecked
    ${NSD_GetState} $mui.FinishPage.ShowReadme $0
    ${if} $0 <> ${BST_CHECKED}
      WinShell::UninstShortcut "$newDesktopLink"
      Delete "$newDesktopLink"
      System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
    ${endIf}
  FunctionEnd
!macroend

# Replaces electron-builder's "is the app running?" check (_CHECK_APP_RUNNING in
# allowOnlyOneInstallerInstance.nsh), which this installer inserts here instead when the macro is
# defined.
#
# Its own check doesn't ask for Plexo by name. Where PowerShell is available it asks WMI for every
# running process and treats a hit as Plexo if the process's path merely STARTS WITH $INSTDIR:
#
#   Get-CimInstance Win32_Process | ? { $_.Path -and $_.Path.StartsWith('$INSTDIR', ...) }
#
# A prefix match against an install folder is not the same question as "is plexo.exe running", and
# when it answers yes wrongly there is no way out: killing plexo.exe changes nothing, Retry asks
# the same broken question, and the installer can never proceed. Seen in the wild with no plexo.exe
# running at all - tasklist clean before and after a forced kill - and the install blocked anyway.
#
# This asks the question that was meant: is there a process called plexo.exe? tasklist answers it
# without WMI. If the app is found it is closed; if the check itself cannot run, that counts as not
# running, so a broken check can never again wedge the installer shut.
!macro customCheckAppRunning
  DetailPrint "Checking whether ${PRODUCT_NAME} is running..."
  StrCpy $R1 0
  ${Do}
    nsExec::Exec `"$SYSDIR\cmd.exe" /C tasklist /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /NH | "$SYSDIR\findstr.exe" /I /C:"${APP_EXECUTABLE_FILENAME}"`
    Pop $R0
    # findstr: 0 found, 1 not found. nsExec pops "error" if it could not run at all - not a reason
    # to hold the install up, so anything but a clean 0 means carry on.
    ${If} $R0 != 0
      ${ExitDo}
    ${EndIf}

    IntOp $R1 $R1 + 1
    ${If} $R1 > 3
      # Still there after three forced attempts: it is running as another user, or elevated.
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDOK IDOK +2
      Quit
      StrCpy $R1 0
    ${EndIf}

    DetailPrint "$(appClosing)"
    nsExec::Exec `"$SYSDIR\taskkill.exe" /F /T /IM "${APP_EXECUTABLE_FILENAME}"`
    Pop $R0
    Sleep 1500
  ${Loop}
!macroend
