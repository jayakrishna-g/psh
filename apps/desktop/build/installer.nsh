# Custom NSIS include (electron-builder `nsis.include`).
#
# Migration guard for the Windows install-dir collision fix: before the fix,
# every channel's NSIS install directory was the shared package.json name
# (`...\Programs\cairnly-desktop-client`), so pre-fix CairnlyBeta installs recorded
# that stable-owned folder under this channel's GUID:
#   HKCU\Software\<APP_GUID>       InstallLocation -> ...\cairnly-desktop-client
#   HKCU\...\Uninstall\<APP_GUID>  UninstallString -> ...\cairnly-desktop-client\Uninstall <name>.exe
# On upgrade, electron-builder's installer prefers those records over the
# default install dir (multiUser.nsh reads InstallLocation into $INSTDIR) and
# runs the old uninstaller from UninstallString against that folder — so a
# fixed installer would still land in, and wipe, the stable channel's
# directory. Discard the stale records so the install falls through to this
# channel's own default and no uninstaller runs against the shared folder.
#
# Two phases: preInit (before initMultiUser reads the registry) discards the
# stale records and remembers the folder; customInstall (after the installer
# has terminated running instances) reclaims the channel's orphaned files.
# The folder is handed from preInit to customInstall through a registry
# scratch value, NOT an NSIS Var: the one-click installer can re-run .onInit
# in a second process (UAC inner instance), where a Var resets and the
# already-cleared record reads empty. An interrupted install leaves the
# scratch value behind; the next successful install consumes it.

# The whole guard is scoped out of the uninstaller-generation pass: that pass
# EXECUTES the compiled stub on the build machine (so the body must not run
# there), and an unset/unreferenced Var trips makensis warnings-as-errors.
!ifndef BUILD_UNINSTALLER
  Var cairnlyStaleInstallDir
!endif

!macro preInit
  !ifndef BUILD_UNINSTALLER
    # Compiled only into non-stable installers: stable's packaged name IS the
    # legacy shared name, so for stable the recorded location is correct.
    # Gate on APP_PACKAGE_NAME (the packaged package.json name regardless of
    # installer mode) — APP_FILENAME would silently switch to the product
    # name if nsis.oneClick/perMachine ever change, compiling the guard into
    # the stable installer.
    !if "${APP_PACKAGE_NAME}" != "cairnly-desktop-client"
      ReadRegStr $cairnlyStaleInstallDir HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
      ${if} $cairnlyStaleInstallDir != ""
        # Match the legacy folder by its LEAF name: the per-user Programs
        # root comes from FOLDERID_UserProgramFiles and can be redirected
        # (multiUser.nsh's own comment says so), so an exact $LOCALAPPDATA
        # compare would miss exactly the installs this guard exists to fix.
        ${GetFileName} "$cairnlyStaleInstallDir" $R0
        ${if} $R0 == "cairnly-desktop-client"
          DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
          DeleteRegKey HKCU "${UNINSTALL_REGISTRY_KEY}"
          WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" CairnlyStaleMigrationDir "$cairnlyStaleInstallDir"
        ${endif}
      ${endif}
    !endif
  !endif
!macroend

!macro customInstall
  !ifndef BUILD_UNINSTALLER
  # Runs in the install section, after the installer has terminated running
  # instances (CHECK_APP_RUNNING) — preInit is too early: a still-running old
  # build would hold its exe locked and the Delete would silently fail.
  ReadRegStr $cairnlyStaleInstallDir HKCU "${INSTALL_REGISTRY_KEY}" CairnlyStaleMigrationDir
  ${if} $cairnlyStaleInstallDir != ""
    DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" CairnlyStaleMigrationDir
    ${if} ${FileExists} "$cairnlyStaleInstallDir\Cairnly.exe"
      # Stable lives in the folder: remove only this channel's orphaned
      # files. Both names are channel-specific (e.g. CairnlyBeta.exe), so
      # stable's own files can never match.
      Delete "$cairnlyStaleInstallDir\${APP_EXECUTABLE_FILENAME}"
      Delete "$cairnlyStaleInstallDir\${UNINSTALL_FILENAME}"
    ${else}
      # No stable executable: reclaim the folder wholesale ONLY when it
      # contains this channel's own exe, proving it is nothing but the
      # orphaned pre-fix payload (its old uninstaller no longer runs, so
      # nothing else would ever reclaim the ~150MB+). A folder with
      # neither exe is unknown territory — leave it alone.
      ${if} ${FileExists} "$cairnlyStaleInstallDir\${APP_EXECUTABLE_FILENAME}"
        RMDir /r "$cairnlyStaleInstallDir"
      ${endif}
    ${endif}
    # A pre-fix desktop shortcut points at the deleted exe in the legacy
    # folder, and updates preserve existing desktop shortcuts rather than
    # recreating them — retarget it at this install. Only when one exists:
    # a user who removed their shortcut keeps it removed.
    ${if} ${FileExists} "$DESKTOP\${SHORTCUT_NAME}.lnk"
      CreateShortCut "$DESKTOP\${SHORTCUT_NAME}.lnk" "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    ${endif}
    StrCpy $cairnlyStaleInstallDir ""
  ${endif}
  !endif
  ; Register a direct folder context-menu verb for Windows Explorer.
  WriteRegStr HKCU "Software\Classes\Directory\shell\${APP_ID}" "" "Open in ${PRODUCT_NAME}"
  WriteRegStr HKCU "Software\Classes\Directory\shell\${APP_ID}" "Icon" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr HKCU "Software\Classes\Directory\shell\${APP_ID}\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --open-workspace "%1"'

  ; Also expose the verb when the user right-clicks a directory background.
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\${APP_ID}" "" "Open in ${PRODUCT_NAME}"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\${APP_ID}" "Icon" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\${APP_ID}\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --open-workspace "%V"'

  ; Register the same app-id URL protocol used by the Cairnly CLI.
  WriteRegStr HKCU "Software\Classes\${APP_ID}" "" "URL:${PRODUCT_NAME} Workspace"
  WriteRegStr HKCU "Software\Classes\${APP_ID}" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\${APP_ID}\DefaultIcon" "" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr HKCU "Software\Classes\${APP_ID}\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
!macroend

!macro customUnInstall
  DeleteRegKey HKCU "Software\Classes\Directory\shell\${APP_ID}"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\${APP_ID}"
  DeleteRegKey HKCU "Software\Classes\${APP_ID}"
!macroend
