Target {{installer_target}}
Unicode {{unicode}}
ManifestDPIAware true
; Add in `dpiAwareness` `PerMonitorV2` to manifest for Windows 10 1607+ (note this should not affect lower versions since they should be able to ignore this and pick up `dpiAware` `true` set by `ManifestDPIAware true`)
; Currently undocumented on NSIS's website but is in the Docs folder of source tree, see
; https://github.com/kichik/nsis/blob/5fc0b87b819a9eec006df4967d08e522ddd651c9/Docs/src/attributes.but#L286-L300
; https://github.com/tauri-apps/tauri/pull/10106
ManifestDPIAwareness PerMonitorV2

!if "{{compression}}" == "none"
  SetCompress off
!else
  ; Set the compression algorithm. We default to LZMA.
  SetCompressor /SOLID "{{compression}}"
!endif

; Keep above !include to stay ahead of any plugin command
; see https://github.com/tauri-apps/tauri/pull/15422#discussion_r3289239624
{{#if signed_plugins_path}}
!addplugindir "{{signed_plugins_path}}"
{{else}}
{{#each additional_plugins_paths}}
!addplugindir "{{this}}"
{{/each}}
{{/if}}

!include MUI2.nsh
!include FileFunc.nsh
!include x64.nsh
!include WordFunc.nsh
!include "FileAssociation.nsh"
!include "Win\COM.nsh"
!include "Win\Propkey.nsh"
!include "Win\RestartManager.nsh"
!include "StrFunc.nsh"
${StrCase}
${StrLoc}

; The tauri directory, i.e. the one holding `tauri.conf.json`, so that a hook
; can point at a file kept next to the config.
{{#if tauri_dir}}
!define TAURIDIR "{{tauri_dir}}"
{{/if}}

!define MANUFACTURER "{{manufacturer}}"
!define PRODUCTNAME "{{product_name}}"
!define VERSION "{{version}}"
!define VERSIONWITHBUILD "{{version_with_build}}"
!define HOMEPAGE "{{homepage}}"
!define INSTALLMODE "{{install_mode}}"
!define LICENSE "{{license}}"
!define INSTALLERICON "{{installer_icon}}"
!define SIDEBARIMAGE "{{sidebar_image}}"
!define HEADERIMAGE "{{header_image}}"
!define UNINSTALLERICON "{{uninstaller_icon}}"
!define UNINSTALLERHEADERIMAGE "{{uninstaller_header_image}}"
!define MAINBINARYNAME "{{main_binary_name}}"
!define MAINBINARYSRCPATH "{{main_binary_path}}"
!define BUNDLEID "{{bundle_id}}"
!define COPYRIGHT "{{copyright}}"
!define OUTFILE "{{out_file}}"
!define ARCH "{{arch}}"
!define ALLOWDOWNGRADES "{{allow_downgrades}}"
!define DISPLAYLANGUAGESELECTOR "{{display_language_selector}}"
!define INSTALLWEBVIEW2MODE "{{install_webview2_mode}}"
!define WEBVIEW2INSTALLERARGS "{{webview2_installer_args}}"
!define WEBVIEW2BOOTSTRAPPERPATH "{{webview2_bootstrapper_path}}"
!define WEBVIEW2INSTALLERPATH "{{webview2_installer_path}}"
!define MINIMUMWEBVIEW2VERSION "{{minimum_webview2_version}}"
!define WINDOWSUNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall"
!define UNINSTKEY "${WINDOWSUNINSTKEY}\${PRODUCTNAME}"
!define MANUKEY "Software\${MANUFACTURER}"
!define MANUPRODUCTKEY "${MANUKEY}\${PRODUCTNAME}"
!define UNINSTALLERSIGNCOMMAND "{{uninstaller_sign_cmd}}"
!define ESTIMATEDSIZE "{{estimated_size}}"
!define STARTMENUFOLDER "{{start_menu_folder}}"

; Command line flags, set to 1 when the flag was passed to the installer
Var PassiveMode    ; /P
Var UpdateMode     ; /UPDATE
Var NoShortcutMode ; /NS

; Start menu folder picked in the start menu page,
; also used by the uninstaller to find the shortcut to delete
Var AppStartMenuFolder

; Uninstall registry key of a previous WiX installation,
; empty when we are not migrating away from WiX
Var WixUninstallKey

; Install directory of a previous installation, read from the registry
Var PreviousInstallDir

; Main binary name of a previous installation, read from the registry.
; We used to use the product name as main binary name,
; so this is not necessarily `${MAINBINARYNAME}.exe`
Var OldMainBinaryName

; Existing installs must stay in their registered directory. A fresh install
; defaults to Program Files when the current token can write there.
Var NinetyPrevPerUser
Var NinetyPrevPerMachine
Var NinetyInstallerMutex
Var NinetyLockedPath
Var NinetyWriteProbeAttempts
; Version comparison (1 = upgrade, 0 = same, -1 = downgrade), computed in
; .onInit. A silent install doesn't run pages, so $R0 from PageReinstall
; stays empty there forever — and the downgrade ban check would compare
; an empty string, i.e. never fire.
Var NinetyVersionCompare
; 1 — the uninstaller was launched by the maintenance page as the first half
; of an update/rollback ("uninstall before installing"), not to remove Ninety.
; Then the user's autostart and link handlers are kept.
Var NinetyReinstallMode

; Macros and variables only, with no instructions and no dependency on installer
; state, so that they stay safe to include from anywhere in a template
!include "console.nsh"
!include "context.nsh"
!include "dpi.nsh"
!include "process.nsh"
!include "shell.nsh"

; Functions built on top of the macros above. They read `$AppStartMenuFolder`,
; `$WixUninstallKey`, `$UpdateMode`, `$NoShortcutMode` and `$OldMainBinaryName`,
; so this stays below those declarations.
!include "shortcuts.nsh"

; A flat kernel-object name avoids accidental namespace separators in NSIS
; strings. Keep creation in one macro so setup, maintenance and uninstall all
; fail closed when the operation lock cannot be acquired.
!define NINETY_INSTALLER_MUTEX "pw.x190x4.ninety.installer"
!macro NinetyAcquireInstallerMutex ERROR_VAR UNIQ
  System::Call 'kernel32::CreateMutexW(p 0, i 1, w "${NINETY_INSTALLER_MUTEX}") p .r0 ?e'
  StrCpy $NinetyInstallerMutex $0
  Pop ${ERROR_VAR}
  ${If} $NinetyInstallerMutex == 0
    Goto ninety_mutex_unavailable_${UNIQ}
  ${EndIf}
  ${If} ${ERROR_VAR} == 183
    ; The real uninstaller finishes from a temporary child after its original
    ; process and install directory disappear. Allow that short sequential tail
    ; to drain, but keep a genuinely overlapping operation rejected.
    System::Call 'kernel32::WaitForSingleObject(p $NinetyInstallerMutex, i 2000) i .r0'
    ${If} $0 == 0
      Goto ninety_mutex_acquired_${UNIQ}
    ${ElseIf} $0 == 128
      ; WAIT_ABANDONED: the previous process exited without releasing ownership;
      ; this process now owns the mutex and can safely continue.
      Goto ninety_mutex_acquired_${UNIQ}
    ${EndIf}
    Goto ninety_mutex_unavailable_${UNIQ}
  ${EndIf}
  Goto ninety_mutex_acquired_${UNIQ}

  ninety_mutex_unavailable_${UNIQ}:
    ${If} $NinetyInstallerMutex != 0
      System::Call 'kernel32::CloseHandle(p $NinetyInstallerMutex)'
      StrCpy $NinetyInstallerMutex 0
    ${EndIf}
    SetErrorLevel 4
    IfSilent 0 +2
      Abort
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(KInstallerAlreadyRunning)"
    Abort

  ninety_mutex_acquired_${UNIQ}:
!macroend

; The hook entry is loaded after VERSION and the other product constants so the
; Kurogane UI can render live build metadata in the custom title bar.
{{#if installer_hooks}}
!include "{{installer_hooks}}"
{{/if}}

Name "${PRODUCTNAME}"
BrandingText "${COPYRIGHT}"
OutFile "${OUTFILE}"
; A missing file is safer than a partially updated client. Never offer the
; stock NSIS "Ignore" action when a destination file cannot be replaced.
AllowSkipFiles off

; We don't actually use this value as default install path,
; it's just for nsis to append the product name folder in the directory selector
; https://nsis.sourceforge.io/Reference/InstallDir
!define PLACEHOLDER_INSTALL_DIR "placeholder\${PRODUCTNAME}"
InstallDir "${PLACEHOLDER_INSTALL_DIR}"

VIProductVersion "${VERSIONWITHBUILD}"
VIAddVersionKey "ProductName" "${PRODUCTNAME}"
VIAddVersionKey "FileDescription" "${PRODUCTNAME}"
VIAddVersionKey "LegalCopyright" "${COPYRIGHT}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"

; Uninstaller signing command
!if "${UNINSTALLERSIGNCOMMAND}" != ""
  !uninstfinalize '${UNINSTALLERSIGNCOMMAND}'
!endif

; Handle install mode, `perUser`, `perMachine` or `both`
!if "${INSTALLMODE}" == "perMachine"
  RequestExecutionLevel admin
!endif

!if "${INSTALLMODE}" == "currentUser"
  RequestExecutionLevel user
!endif

!if "${INSTALLMODE}" == "both"
  !define MULTIUSER_MUI
  !define MULTIUSER_INSTALLMODE_INSTDIR "${PRODUCTNAME}"
  !define MULTIUSER_INSTALLMODE_COMMANDLINE
  !if "${ARCH}" == "x64"
    !define MULTIUSER_USE_PROGRAMFILES64
  !else if "${ARCH}" == "arm64"
    !define MULTIUSER_USE_PROGRAMFILES64
  !endif
  !define MULTIUSER_INSTALLMODE_DEFAULT_REGISTRY_KEY "${UNINSTKEY}"
  !define MULTIUSER_INSTALLMODE_DEFAULT_REGISTRY_VALUENAME "CurrentUser"
  !define MULTIUSER_INSTALLMODEPAGE_SHOWUSERNAME
  !define MULTIUSER_INSTALLMODE_FUNCTION SetMultiUserInstallLocation
  !define MULTIUSER_EXECUTIONLEVEL Highest
  !include MultiUser.nsh
!endif

; Installer icon, unless an installer hook already defined one
!if "${INSTALLERICON}" != ""
  !ifndef MUI_ICON
    !define MUI_ICON "${INSTALLERICON}"
  !endif
!endif

; Installer sidebar image
!if "${SIDEBARIMAGE}" != ""
  !define MUI_WELCOMEFINISHPAGE_BITMAP "${SIDEBARIMAGE}"
!endif

; Enable header images for installer and uninstaller pages when either image is configured.
!if "${HEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE
!else if "${UNINSTALLERHEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE
!endif

; Installer header image
!if "${HEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE_BITMAP "${HEADERIMAGE}"
!endif

; Uninstaller header image
!if "${UNINSTALLERHEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE_UNBITMAP "${UNINSTALLERHEADERIMAGE}"
!endif

; Uninstaller icon, unless an installer hook already defined one
!if "${UNINSTALLERICON}" != ""
  !ifndef MUI_UNICON
    !define MUI_UNICON "${UNINSTALLERICON}"
  !endif
!endif

; Define registry key to store installer language
!define MUI_LANGDLL_REGISTRY_ROOT "HKCU"
!define MUI_LANGDLL_REGISTRY_KEY "${MANUPRODUCTKEY}"
!define MUI_LANGDLL_REGISTRY_VALUENAME "Installer Language"

; Installer pages, must be ordered as they appear
; 1. Welcome Page
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive
!define MUI_PAGE_CUSTOMFUNCTION_SHOW NinetyWelcomeShow
!insertmacro MUI_PAGE_WELCOME
Function NinetyWelcomeShow
  !insertmacro KuroganeKnownFullWindowPageShowImpl "" $mui.WelcomePage $mui.WelcomePage.Image $mui.WelcomePage.Title $mui.WelcomePage.Text Next
FunctionEnd

; 2. Install mode (if it is set to `both`)
!if "${INSTALLMODE}" == "both"
  !define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive
  !define MULTIUSER_PAGE_CUSTOMFUNCTION_SHOW KuroganeInstallModeShow
  !insertmacro MULTIUSER_PAGE_INSTALLMODE
  Function KuroganeInstallModeShow
    !insertmacro KuroganeInstallModePageImpl
  FunctionEnd
!endif

; 3. Choose install directory page
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive
!define MUI_PAGE_CUSTOMFUNCTION_SHOW KuroganeDirectoryShow
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE KuroganeDirectoryLeave
!insertmacro MUI_PAGE_DIRECTORY
Function KuroganeDirectoryShow
  !insertmacro KuroganeDirectoryPageImpl $mui.DirectoryPage
FunctionEnd

; 4. License Page (if defined)
!if "${LICENSE}" != ""
  Var KuroganeLicenseDialog
  Page custom KuroganeLicenseShow KuroganeLicenseLeave
  Function KuroganeLicenseShow
    ${If} $PassiveMode == 1
      Abort
    ${EndIf}
    nsDialogs::Create 1018
    Pop $KuroganeLicenseDialog
    ${IfThen} $(^RTL) = 1 ${|} nsDialogs::SetRTL $(^RTL) ${|}
    !insertmacro KuroganeLicensePageImpl "" $KuroganeLicenseDialog
    nsDialogs::Show
  FunctionEnd
!endif

; 5. Custom page to ask user if he wants to reinstall/uninstall
;    only if a previous installation was detected.
;
;    The stock `pages\reinstall.nsh` is not included: this page is drawn by
;    Kurogane and carries the operation-mutex handoff and the reinstall flag.
Var ReinstallPageCheck
Var ReinstallPageDialog
; Header subtext shown when upgrading or downgrading
Var ChooseHowToInstallText
; Whether the previous installation is an `$(older)` or an `$(unknown)` version,
; interpolated into the `olderOrUnknownVersionInstalled` language string
Var ExistingVersionKind
Page custom PageReinstall PageLeaveReinstall
Function PageReinstall
  ; Uninstall previous WiX installation if exists.
  ;
  ; A WiX installer stores the installation info in registry
  ; using a UUID and so we have to loop through all keys under
  ; `HKLM\${WINDOWSUNINSTKEY}`
  ; and check if `DisplayName` and `Publisher` keys match ${PRODUCTNAME} and ${MANUFACTURER}
  ;
  ; This has a potential issue that there maybe another installation that matches
  ; our ${PRODUCTNAME} and ${MANUFACTURER} but wasn't installed by our WiX installer,
  ; however, this should be fine since the user will have to confirm the uninstallation
  ; and they can chose to abort it if doesn't make sense.
  StrCpy $0 0
  wix_loop:
    EnumRegKey $1 HKLM "${WINDOWSUNINSTKEY}" $0
    StrCmp $1 "" wix_loop_done ; Exit loop if there is no more keys to loop on
    IntOp $0 $0 + 1
    ReadRegStr $R0 HKLM "${WINDOWSUNINSTKEY}\$1" "DisplayName"
    ReadRegStr $R1 HKLM "${WINDOWSUNINSTKEY}\$1" "Publisher"
    StrCmp "$R0$R1" "${PRODUCTNAME}${MANUFACTURER}" 0 wix_loop
    ReadRegStr $R0 HKLM "${WINDOWSUNINSTKEY}\$1" "UninstallString"
    ${StrCase} $R1 $R0 "L"
    ${StrLoc} $R0 $R1 "msiexec" ">"
    StrCmp $R0 0 0 wix_loop_done
    StrCpy $WixUninstallKey "${WINDOWSUNINSTKEY}\$1"
    Goto compare_version
  wix_loop_done:

  ; Check if there is an existing installation, if not, abort the reinstall page
  ReadRegStr $R0 SHCTX "${UNINSTKEY}" ""
  ReadRegStr $R1 SHCTX "${UNINSTKEY}" "UninstallString"
  ${IfThen} "$R0$R1" == "" ${|} Abort ${|}

  ; Compare this installar version with the existing installation
  ; and modify the messages presented to the user accordingly
  compare_version:
  StrCpy $ExistingVersionKind "$(older)"
  ${If} $WixUninstallKey != ""
    ReadRegStr $R0 HKLM "$WixUninstallKey" "DisplayVersion"
  ${Else}
    ReadRegStr $R0 SHCTX "${UNINSTKEY}" "DisplayVersion"
  ${EndIf}
  ${IfThen} $R0 == "" ${|} StrCpy $ExistingVersionKind "$(unknown)" ${|}
  ; Language files older than Tauri CLI 2.13 interpolate `$R4` instead
  StrCpy $R4 "$ExistingVersionKind"

  nsis_tauri_utils::SemverCompare "${VERSION}" $R0
  Pop $R0

  ; Read the install choice header through `$ChooseHowToInstallText` so a custom language
  ; file that only defines the misspelled `choowHowToInstall` still shows its own text
  StrCpy $ChooseHowToInstallText "$(chooseHowToInstall)"
  ${IfThen} $ChooseHowToInstallText == "" ${|} StrCpy $ChooseHowToInstallText "$(choowHowToInstall)" ${|}

  ; Reinstalling the same version
  ${If} $R0 = 0
    StrCpy $R1 "$(alreadyInstalledLong)"
    StrCpy $R2 "$(addOrReinstall)"
    StrCpy $R3 "$(uninstallApp)"
    StrCpy $R7 "$(KMaintenanceRepairDescription)"
    StrCpy $R8 "$(KMaintenanceRemoveDescription)"
    !insertmacro MUI_HEADER_TEXT "$(alreadyInstalled)" "$(chooseMaintenanceOption)"
  ; Upgrading
  ${ElseIf} $R0 = 1
    StrCpy $R1 "$(olderOrUnknownVersionInstalled)"
    StrCpy $R2 "$(uninstallBeforeInstalling)"
    StrCpy $R3 "$(dontUninstall)"
    StrCpy $R7 "$(KMaintenanceReplaceDescription)"
    StrCpy $R8 "$(KMaintenanceKeepDescription)"
    !insertmacro MUI_HEADER_TEXT "$(alreadyInstalled)" "$ChooseHowToInstallText"
  ; Downgrading
  ${ElseIf} $R0 = -1
    StrCpy $R1 "$(newerVersionInstalled)"
    StrCpy $R2 "$(uninstallBeforeInstalling)"
    StrCpy $R7 "$(KMaintenanceReplaceDescription)"
    StrCpy $R8 "$(KMaintenanceKeepDescription)"
    !if "${ALLOWDOWNGRADES}" == "true"
      StrCpy $R3 "$(dontUninstall)"
    !else
      StrCpy $R3 "$(dontUninstallDowngrade)"
    !endif
    !insertmacro MUI_HEADER_TEXT "$(alreadyInstalled)" "$ChooseHowToInstallText"
  ${Else}
    Abort
  ${EndIf}

  ; Skip showing the page if passive
  ;
  ; Note that we don't call this earlier at the beginning
  ; of this function because we need to populate some variables
  ; related to current installed version if detected and whether
  ; we are downgrading or not.
  ${If} $PassiveMode = 1
    Call PageLeaveReinstall
  ${Else}
    nsDialogs::Create 1018
    Pop $ReinstallPageDialog
    ${IfThen} $(^RTL) = 1 ${|} nsDialogs::SetRTL $(^RTL) ${|}

    !insertmacro KuroganeMaintenancePageImpl $ReinstallPageDialog $R2 $R3 $R1 $R2 $R3 $R7 $R8
    ${NSD_OnClick} $R2 PageReinstallUpdateSelection
    ; Disable this radio button if downgrading and downgrades are disabled
    !if "${ALLOWDOWNGRADES}" == "false"
      ${IfThen} $R0 = -1 ${|} EnableWindow $R3 0 ${|}
    !endif
    ${NSD_OnClick} $R3 PageReinstallUpdateSelection

    ; Check the first radio button if this the first time
    ; we enter this page or if the second button wasn't
    ; selected the last time we were on this page
    ${If} $ReinstallPageCheck <> 2
      SendMessage $R2 ${BM_SETCHECK} ${BST_CHECKED} 0
    ${Else}
      SendMessage $R3 ${BM_SETCHECK} ${BST_CHECKED} 0
    ${EndIf}
    Call KuroganeApplySignalStates

    ${NSD_SetFocus} $R2
    nsDialogs::Show
  ${EndIf}
FunctionEnd
Function PageReinstallUpdateSelection
  Pop $0
  ${NSD_GetState} $R2 $R1
  ${If} $R1 == ${BST_CHECKED}
    StrCpy $ReinstallPageCheck 1
  ${Else}
    StrCpy $ReinstallPageCheck 2
  ${EndIf}
  Call KuroganeApplySignalStates
FunctionEnd
Function PageLeaveReinstall
  ${NSD_GetState} $R2 $R1

  ; If migrating from Wix, always uninstall
  ${If} $WixUninstallKey != ""
    Goto reinst_uninstall
  ${EndIf}

  ; In update mode, always proceeds without uninstalling
  ${If} $UpdateMode = 1
    Goto reinst_done
  ${EndIf}

  ; $R0 holds whether same(0)/upgrading(1)/downgrading(-1) version
  ; $R1 holds the radio buttons state:
  ;   1 => first choice was selected
  ;   0 => second choice was selected
  ${If} $R0 = 0 ; Same version, proceed
    ${If} $R1 = 1              ; User chose to add/reinstall
      Goto reinst_done
    ${Else}                    ; User chose to uninstall
      Goto reinst_uninstall
    ${EndIf}
  ${ElseIf} $R0 = 1 ; Upgrading
    ${If} $R1 = 1              ; User chose to uninstall
      Goto reinst_uninstall
    ${Else}
      Goto reinst_done         ; User chose NOT to uninstall
    ${EndIf}
  ${ElseIf} $R0 = -1 ; Downgrading
    ${If} $R1 = 1              ; User chose to uninstall
      Goto reinst_uninstall
    ${Else}
      Goto reinst_done         ; User chose NOT to uninstall
    ${EndIf}
  ${EndIf}

  reinst_uninstall:
    HideWindow
    ClearErrors

    ; The maintenance wizard intentionally launches the registered uninstaller.
    ; Hand the operation lock to that child, then reclaim it before continuing;
    ; unrelated setup processes remain rejected at every stable stage.
    ${If} $NinetyInstallerMutex != 0
      System::Call 'kernel32::CloseHandle(p $NinetyInstallerMutex)'
      StrCpy $NinetyInstallerMutex 0
    ${EndIf}

    ${If} $WixUninstallKey != ""
      ReadRegStr $R1 HKLM "$WixUninstallKey" "UninstallString"
      ExecWait '$R1' $0
    ${Else}
      ReadRegStr $PreviousInstallDir SHCTX "${MANUPRODUCTKEY}" ""
      ReadRegStr $R1 SHCTX "${UNINSTKEY}" "UninstallString"
      ${IfThen} $UpdateMode = 1 ${|} StrCpy $R1 "$R1 /UPDATE" ${|} ; append /UPDATE
      ${IfThen} $PassiveMode = 1 ${|} StrCpy $R1 "$R1 /P" ${|} ; append /P
      ; An update/rollback via "uninstall before installing" is a reinstall, not
      ; a removal: otherwise every manual update would turn off autostart and
      ; link handling. Removing the same version ($R0 = 0) doesn't get the flag.
      ${IfThen} $R0 <> 0 ${|} StrCpy $R1 "$R1 /NINETYREINSTALL" ${|}
      StrCpy $R1 "$R1 _?=$PreviousInstallDir" ; append uninstall directory
      ExecWait '$R1' $0
    ${EndIf}
    ${If} ${Errors}
      StrCpy $5 1
    ${Else}
      StrCpy $5 0
    ${EndIf}

    ; The macro leaves the mutex handle in $0, which is where ExecWait put the
    ; uninstaller's exit code. Without saving it every successful removal was
    ; read as a failure: "unable to uninstall" after the old version was gone.
    Push $0
    !insertmacro NinetyAcquireInstallerMutex $6 maintenance
    Pop $0

    BringToFront

    ${IfThen} $5 == 1 ${|} StrCpy $0 2 ${|} ; ExecWait failed, set fake exit code

    ${If} $0 <> 0
    ${OrIf} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      ; User cancelled wix uninstaller? return to select un/reinstall page
      ${If} $WixUninstallKey != ""
      ${AndIf} $0 = 1602
        Abort
      ${EndIf}

      ; User cancelled NSIS uninstaller? return to select un/reinstall page
      ${If} $0 = 1
        Abort
      ${EndIf}

      ; Other errors? show generic error message and return to select un/reinstall page
      MessageBox MB_ICONEXCLAMATION "$(unableToUninstall)"
      Abort
    ${EndIf}

    ; The NSIS uninstaller was run in place (`_?=`), so it cannot delete itself
    ; and the install directory, clean them up here once the uninstall succeeded
    ; https://nsis.sourceforge.io/Docs/Chapter3.html#:~:text=path%20contains%20spaces.-,3.2.3%20Examples,-installer.exe%20/NCRC
    ${If} $WixUninstallKey == ""
    ${AndIf} $PreviousInstallDir != ""
      Delete "$PreviousInstallDir\uninstall.exe"
      RMDir "$PreviousInstallDir"
    ${EndIf}

    ; "Remove Ninety" chosen for the installed version is a removal, not the
    ; first half of a reinstall: the wizard used to carry on and install the
    ; application that had just been removed.
    ${If} $WixUninstallKey == ""
    ${AndIf} $R0 = 0
      Quit
    ${EndIf}
  reinst_done:
FunctionEnd

; 6. Start menu shortcut page
!if "${STARTMENUFOLDER}" != ""
  !define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive
  !define MUI_STARTMENUPAGE_DEFAULTFOLDER "${STARTMENUFOLDER}"
!else
  !define MUI_PAGE_CUSTOMFUNCTION_PRE Skip
!endif
!define MUI_PAGE_CUSTOMFUNCTION_SHOW KuroganeStartMenuShow
!insertmacro MUI_PAGE_STARTMENU Application $AppStartMenuFolder
Function KuroganeStartMenuShow
  !insertmacro KuroganeStartMenuPageImpl $mui.StartMenuPage
FunctionEnd

; 7. Installation page
!define MUI_PAGE_CUSTOMFUNCTION_SHOW KuroganeInstFilesShow
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE KuroganeInstFilesLeave
!insertmacro MUI_PAGE_INSTFILES

; 8. Finish page
;
; Don't auto jump to finish page after installation page,
; because the installation page has useful info that can be used debug any issues with the installer.
!define MUI_FINISHPAGE_NOAUTOCLOSE
; Use show readme button in the finish page as a button create a desktop shortcut
!define MUI_FINISHPAGE_SHOWREADME
!define MUI_FINISHPAGE_SHOWREADME_TEXT "$(createDesktop)"
!define MUI_FINISHPAGE_SHOWREADME_FUNCTION CreateOrUpdateDesktopShortcut
; Show run app after installation.
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_FUNCTION RunMainBinary
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive
!define MUI_PAGE_CUSTOMFUNCTION_SHOW NinetyFinishShow
; Allow hooks to `!undef` or redefine the finish page defines above
!ifmacrodef NSIS_HOOK_PREFINISHPAGE
  !insertmacro NSIS_HOOK_PREFINISHPAGE
!endif
!insertmacro MUI_PAGE_FINISH
Function NinetyFinishShow
  !insertmacro KuroganeKnownFullWindowPageShowImpl "" $mui.FinishPage $mui.FinishPage.Image $mui.FinishPage.Title $mui.FinishPage.Text Finish
  !insertmacro KuroganeFinishOptionImpl $mui.FinishPage.Run 214 $KuroganeFinishRunControl
  !insertmacro KuroganeFinishOptionImpl $mui.FinishPage.ShowReadme 236 $KuroganeFinishReadmeControl
FunctionEnd

Function RunMainBinary
  nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
FunctionEnd

; Uninstaller Pages
; 1. Confirm uninstall page
;
;    The stock `pages\uninstall-confirm.nsh` is not included: Kurogane draws
;    the `Delete app data` checkbox itself.
Var DeleteAppDataCheckbox
Var DeleteAppDataCheckboxState
!define MUI_PAGE_CUSTOMFUNCTION_SHOW un.ConfirmShow
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE un.ConfirmLeave
!define MUI_PAGE_CUSTOMFUNCTION_PRE un.SkipIfPassive
!insertmacro MUI_UNPAGE_CONFIRM
Function un.ConfirmShow ; Add a `Delete app data` check box
  !insertmacro KuroganeUninstallConfirmPageImpl $mui.UnConfirmPage $DeleteAppDataCheckbox "$(deleteAppData)"
FunctionEnd
Function un.ConfirmLeave
  SendMessage $DeleteAppDataCheckbox ${BM_GETCHECK} 0 0 $DeleteAppDataCheckboxState
FunctionEnd

; 2. Uninstalling Page
!define MUI_PAGE_CUSTOMFUNCTION_SHOW un.KuroganeInstFilesShow
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE un.KuroganeInstFilesLeave
!insertmacro MUI_UNPAGE_INSTFILES

; 3. Uninstall completion page
!define MUI_PAGE_CUSTOMFUNCTION_PRE un.SkipIfPassive
!define MUI_PAGE_CUSTOMFUNCTION_SHOW un.NinetyFinishShow
!insertmacro MUI_UNPAGE_FINISH
Function un.NinetyFinishShow
  !insertmacro KuroganeKnownFullWindowPageShowImpl "un." $mui.FinishPage $mui.FinishPage.Image $mui.FinishPage.Title $mui.FinishPage.Text Finish
FunctionEnd

;Languages
; PageReinstall reads the misspelled `choowHowToInstall` as a fallback, and makensis warns
; about a language string that is read but never set, so default it to an empty string for
; every language. This runs before the language files are included, so a custom language
; file that only defines the old spelling overrides the default and the fallback shows its
; text. `0` as the language id means the language inserted right above.
{{#each languages}}
!insertmacro MUI_LANGUAGE "{{this}}"
LangString choowHowToInstall 0 ""
{{/each}}
!insertmacro MUI_RESERVEFILE_LANGDLL
{{#each language_files}}
  !include "{{this}}"
{{/each}}

Function .onInit
  ; One setup operation at a time. Apart from preventing duplicate writes this
  ; also stops a second interactive installer from racing the OTA installer.
  !insertmacro NinetyAcquireInstallerMutex $1 setup

  ${GetOptions} $CMDLINE "/P" $PassiveMode
  ${IfNot} ${Errors}
    StrCpy $PassiveMode 1
  ${EndIf}

  ${GetOptions} $CMDLINE "/NS" $NoShortcutMode
  ${IfNot} ${Errors}
    StrCpy $NoShortcutMode 1
  ${EndIf}

  ${GetOptions} $CMDLINE "/UPDATE" $UpdateMode
  ${IfNot} ${Errors}
    StrCpy $UpdateMode 1
  ${EndIf}

  ; Restore the previously chosen locale for passive/silent updates, then let
  ; the dedicated Signal Matrix pre-init window override it for interactive
  ; setup. $LANGUAGE may only be changed during .onInit in NSIS.
  ReadRegStr $0 HKCU "${MANUPRODUCTKEY}" "Installer Language"
  ${If} $0 == "1033"
    StrCpy $LANGUAGE 1033
  ${ElseIf} $0 == "1049"
    StrCpy $LANGUAGE 1049
  ${EndIf}

  !if "${DISPLAYLANGUAGESELECTOR}" == "true"
    ${If} $PassiveMode != 1
      ${IfNot} ${Silent}
        !insertmacro KuroganeRunLanguageSelector $0
        ${If} $0 == 10
          StrCpy $LANGUAGE 1033
        ${ElseIf} $0 == 11
          StrCpy $LANGUAGE 1049
        ${Else}
          Abort
        ${EndIf}
      ${EndIf}
    ${EndIf}
  !endif

  !insertmacro SetContext

  ${If} $INSTDIR == "${PLACEHOLDER_INSTALL_DIR}"
    ; Set default install location
    !if "${INSTALLMODE}" == "perMachine"
      Call NinetySetProgramFilesInstallDir
    !else if "${INSTALLMODE}" == "currentUser"
      Call NinetySetProgramFilesInstallDir
    !endif

    Call RestorePreviousInstallLocation
  ${EndIf}


  !if "${INSTALLMODE}" == "both"
    !insertmacro MULTIUSER_INIT

    ; Never migrate an installed client as a side effect of update/reinstall.
    ; Prefer the current user's registered copy when both scopes exist: the OTA
    ; request normally originates from that copy. Otherwise use the machine
    ; registration. Either way this can only select an existing location.
    ReadRegStr $NinetyPrevPerMachine HKLM "${MANUPRODUCTKEY}" ""
    ReadRegStr $NinetyPrevPerUser    HKCU "${MANUPRODUCTKEY}" ""
    ${If} $NinetyPrevPerUser != ""
    ${AndIf} ${FileExists} "$NinetyPrevPerUser\${MAINBINARYNAME}.exe"
      StrCpy $MultiUser.InstallMode "CurrentUser"
      SetShellVarContext current
      StrCpy $INSTDIR $NinetyPrevPerUser
    ${ElseIf} $NinetyPrevPerMachine != ""
    ${AndIf} ${FileExists} "$NinetyPrevPerMachine\${MAINBINARYNAME}.exe"
      StrCpy $MultiUser.InstallMode "AllUsers"
      SetShellVarContext all
      StrCpy $INSTDIR $NinetyPrevPerMachine
    ${ElseIf} $NinetyPrevPerUser != ""
      ; An uninstall that keeps application data also keeps the user's chosen
      ; destination. Reinstall there unless a live machine install exists.
      StrCpy $MultiUser.InstallMode "CurrentUser"
      SetShellVarContext current
      StrCpy $INSTDIR $NinetyPrevPerUser
    ${ElseIf} $NinetyPrevPerMachine != ""
      StrCpy $MultiUser.InstallMode "AllUsers"
      SetShellVarContext all
      StrCpy $INSTDIR $NinetyPrevPerMachine
    ${EndIf}
  !endif

  ; The version comparison is computed here, not on the maintenance page: pages in
  ; silent mode don't run at all, and the downgrade check below would compare
  ; an empty variable. The context (SHCTX) is already final by this point.
  ReadRegStr $0 SHCTX "${UNINSTKEY}" "DisplayVersion"
  ${If} $0 == ""
    StrCpy $NinetyVersionCompare 1   ; no installed version: a regular install
  ${Else}
    nsis_tauri_utils::SemverCompare "${VERSION}" $0
    Pop $NinetyVersionCompare
  ${EndIf}

  ; Abort downgrades if they are disabled, in the modes that skip the reinstall page choice:
  ; silent, passive and update
  !if "${ALLOWDOWNGRADES}" == "false"
  ${If} ${Silent}
  ${OrIf} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    ; If downgrading
    ${If} $NinetyVersionCompare = -1
      ${If} ${Silent}
        !insertmacro WriteErrorToConsole "$(silentDowngrades)"
      ${Else}
        MessageBox MB_ICONSTOP "$(silentDowngrades)"
      ${EndIf}
      Abort
    ${EndIf}
  ${EndIf}
  !endif
FunctionEnd

; Installs or updates the WebView2 runtime. The stock `webview2.nsh` is not
; included: this copy of its section also advances the Kurogane progress bar and
; leaves a passive (OTA) run instead of stranding a window nothing can dismiss.
; Sections run in the order they are declared, so this stays above `Section Install`.
!define WEBVIEW2APPGUID "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"

; Version of the installed runtime, empty if it is not installed
Var Webview2Version

; Values interpolated into the `webview2DownloadError` and `webview2InstallError`
; language strings, declared whatever the install mode because NSIS prints the
; variable name instead of its value when a language string interpolates a
; variable that the build never declares
Var Webview2DownloadResult
Var Webview2InstallExitCode

; An empty install mode means the runtime is shipped next to the app or skipped,
; so there is no installer to run
!if "${INSTALLWEBVIEW2MODE}" != ""
  ; Path of the bootstrapper or offline installer to run
  Var Webview2InstallerPath
!endif

!if "${MINIMUMWEBVIEW2VERSION}" != ""
  ; Whether the installed runtime is older than ${MINIMUMWEBVIEW2VERSION}
  Var Webview2VersionCompare

  ; Path of the Edge updater, used to update an outdated runtime
  Var EdgeUpdatePath
!endif

Section WebView2
  Call KuroganeProgressTick
  ; The `webview2DownloadError` and `webview2InstallError` language strings
  ; interpolate the variables below, but only some install modes set them.
  ; NSIS does not count language string interpolation as a reference, so without
  ; a value it warns about them never being written (warning 6001)
  StrCpy $Webview2DownloadResult ""
  StrCpy $Webview2InstallExitCode ""

  ; Check if Webview2 is already installed and skip this section
  ${If} ${RunningX64}
    ReadRegStr $Webview2Version HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${Else}
    ReadRegStr $Webview2Version HKLM "SOFTWARE\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${EndIf}
  ${If} $Webview2Version == ""
    ReadRegStr $Webview2Version HKCU "SOFTWARE\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${EndIf}

  ${If} $Webview2Version == ""
    ; Webview2 installation
    ;
    ; Skip if updating
    ${If} $UpdateMode <> 1
      !if "${INSTALLWEBVIEW2MODE}" == "downloadBootstrapper"
        Delete "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        DetailPrint "$(webview2Downloading)"
        NSISdl::download "https://go.microsoft.com/fwlink/p/?LinkId=2124703" "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        Pop $Webview2DownloadResult
        ; Language files older than Tauri CLI 2.13 interpolate `$0` instead
        StrCpy $0 "$Webview2DownloadResult"
        ${If} $Webview2DownloadResult == "success"
          DetailPrint "$(webview2DownloadSuccess)"
        ${Else}
          DetailPrint "$(webview2DownloadError)"
          ${IfThen} $PassiveMode = 1 ${|} Quit ${|}
          Abort "$(webview2AbortError)"
        ${EndIf}
        StrCpy $Webview2InstallerPath "$TEMP\MicrosoftEdgeWebview2Setup.exe"
      !else if "${INSTALLWEBVIEW2MODE}" == "embedBootstrapper"
        Delete "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        File "/oname=$TEMP\MicrosoftEdgeWebview2Setup.exe" "${WEBVIEW2BOOTSTRAPPERPATH}"
        StrCpy $Webview2InstallerPath "$TEMP\MicrosoftEdgeWebview2Setup.exe"
      !else if "${INSTALLWEBVIEW2MODE}" == "offlineInstaller"
        Delete "$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe"
        File "/oname=$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe" "${WEBVIEW2INSTALLERPATH}"
        StrCpy $Webview2InstallerPath "$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe"
      !endif

      ; Run the installer the branch above prepared
      !if "${INSTALLWEBVIEW2MODE}" != ""
        DetailPrint "$(installingWebview2)"
        ExecWait "$Webview2InstallerPath ${WEBVIEW2INSTALLERARGS} /install" $Webview2InstallExitCode
        ; Language files older than Tauri CLI 2.13 interpolate `$1` instead
        StrCpy $1 "$Webview2InstallExitCode"
        ${If} $Webview2InstallExitCode = 0
          DetailPrint "$(webview2InstallSuccess)"
        ${Else}
          DetailPrint "$(webview2InstallError)"
          ${IfThen} $PassiveMode = 1 ${|} Quit ${|}
          Abort "$(webview2AbortError)"
        ${EndIf}
      !endif
    ${EndIf}
  ${Else}
    ; Webview2 update
    ;
    ; The runtime is installed, but it may be older than the version the app
    ; needs, so bring it up to ${MINIMUMWEBVIEW2VERSION} through the Edge updater
    !if "${MINIMUMWEBVIEW2VERSION}" != ""
      ${VersionCompare} "${MINIMUMWEBVIEW2VERSION}" "$Webview2Version" $Webview2VersionCompare
      ${If} $Webview2VersionCompare = 1
        update_webview:
          DetailPrint "$(installingWebview2)"
          ${If} ${RunningX64}
            ReadRegStr $EdgeUpdatePath HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate" "path"
          ${Else}
            ReadRegStr $EdgeUpdatePath HKLM "SOFTWARE\Microsoft\EdgeUpdate" "path"
          ${EndIf}
          ${If} $EdgeUpdatePath == ""
            ReadRegStr $EdgeUpdatePath HKCU "SOFTWARE\Microsoft\EdgeUpdate" "path"
          ${EndIf}
          ${If} $EdgeUpdatePath != ""
            ; Chromium updater docs: https://source.chromium.org/chromium/chromium/src/+/main:docs/updater/user_manual.md
            ; Modified from "HKEY_LOCAL_MACHINE\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\Microsoft EdgeWebView\ModifyPath"
            ExecWait `"$EdgeUpdatePath" /install appguid=${WEBVIEW2APPGUID}&needsadmin=true` $Webview2InstallExitCode
            ; Language files older than Tauri CLI 2.13 interpolate `$1` instead
            StrCpy $1 "$Webview2InstallExitCode"
            ${If} $Webview2InstallExitCode = 0
              DetailPrint "$(webview2InstallSuccess)"
            ${Else}
              MessageBox MB_ICONEXCLAMATION|MB_ABORTRETRYIGNORE "$(webview2InstallError)" IDIGNORE ignore IDRETRY update_webview
              Quit
              ignore:
            ${EndIf}
          ${EndIf}
      ${EndIf}
    !endif
  ${EndIf}
  Call KuroganeProgressTick
SectionEnd

; Size of the installation in KB and the amount of files and directories
; it contains, only the size is used but `${GetSize}` needs all three
Var InstalledSize
Var InstalledFileCount
Var InstalledDirCount

Section Install
  Call KuroganeProgressTick
  SetOutPath $INSTDIR

  ; The directory must be writable BEFORE the hook: it terminates Ninety and its
  ; engines, removes the driver and the proxy — there's no point doing that for an installation
  ; that will fail on access rights anyway. This check doesn't depend on running
  ; processes (the probe file is new); locked files of the previous version
  ; are checked by NinetyValidateInstallTarget after the hook.
  Call NinetyValidateInstallDirectory

  !ifmacrodef NSIS_HOOK_PREINSTALL
    !insertmacro NSIS_HOOK_PREINSTALL
  !endif

  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  Call NinetyValidateInstallTarget
  ; Only past the locked-file check: an aborted update must not lose files.
  !insertmacro NinetyRemoveStaleEnginePayload

  ; Copy main executable
  File "${MAINBINARYSRCPATH}"
  Call KuroganeProgressTick

  ; Copy resources
  {{#each resources_dirs}}
    CreateDirectory "$INSTDIR\\{{this}}"
  {{/each}}
  {{#each resources}}
    File /a "/oname={{this.[1]}}" "{{no-escape @key}}"
  {{/each}}
  Call KuroganeProgressTick

  ; Copy external binaries
  {{#each binaries}}
    File /a "/oname={{this}}" "{{no-escape @key}}"
  {{/each}}
  Call KuroganeProgressTick

  ; Create file associations
  {{#each file_associations as |association| ~}}
    {{#each association.ext as |ext| ~}}
       !insertmacro APP_ASSOCIATE "{{ext}}" "{{or association.name ext}}" "{{association-description association.description ext}}" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0" "Open with ${PRODUCTNAME}" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
    {{/each}}
  {{/each}}

  ; Register deep links
  {{#each deep_link_protocols as |protocol| ~}}
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}" "URL Protocol" ""
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}" "" "URL:${BUNDLEID} protocol"
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
  {{/each}}

  ; Create uninstaller
  WriteUninstaller "$INSTDIR\uninstall.exe"
  Call KuroganeProgressTick

  ; Save $INSTDIR in registry for future installations
  WriteRegStr SHCTX "${MANUPRODUCTKEY}" "" $INSTDIR

  !if "${INSTALLMODE}" == "both"
    ; Save install mode to be selected by default for the next installation such as updating
    ; or when uninstalling
    WriteRegStr SHCTX "${UNINSTKEY}" $MultiUser.InstallMode 1
  !endif

  ; Remove old main binary if it doesn't match new main binary name
  ReadRegStr $OldMainBinaryName SHCTX "${UNINSTKEY}" "MainBinaryName"
  ${If} $OldMainBinaryName != ""
  ${AndIf} $OldMainBinaryName != "${MAINBINARYNAME}.exe"
    Delete "$INSTDIR\$OldMainBinaryName"
  ${EndIf}

  ; Save current MAINBINARYNAME for future updates
  WriteRegStr SHCTX "${UNINSTKEY}" "MainBinaryName" "${MAINBINARYNAME}.exe"

  ; Registry information for add/remove programs
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayName" "${PRODUCTNAME}"
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayIcon" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr SHCTX "${UNINSTKEY}" "Publisher" "${MANUFACTURER}"
  WriteRegStr SHCTX "${UNINSTKEY}" "InstallLocation" "$\"$INSTDIR$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "UninstallString" "$\"$INSTDIR\uninstall.exe$\""
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoModify" "1"
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoRepair" "1"

  ${GetSize} "$INSTDIR" "/M=uninstall.exe /S=0K /G=0" $InstalledSize $InstalledFileCount $InstalledDirCount
  IntOp $InstalledSize $InstalledSize + ${ESTIMATEDSIZE}
  IntFmt $InstalledSize "0x%08X" $InstalledSize
  WriteRegDWORD SHCTX "${UNINSTKEY}" "EstimatedSize" "$InstalledSize"

  !if "${HOMEPAGE}" != ""
    WriteRegStr SHCTX "${UNINSTKEY}" "URLInfoAbout" "${HOMEPAGE}"
    WriteRegStr SHCTX "${UNINSTKEY}" "URLUpdateInfo" "${HOMEPAGE}"
    WriteRegStr SHCTX "${UNINSTKEY}" "HelpLink" "${HOMEPAGE}"
  !endif

  ; Create start menu shortcut
  !insertmacro MUI_STARTMENU_WRITE_BEGIN Application
    Call CreateOrUpdateStartMenuShortcut
  !insertmacro MUI_STARTMENU_WRITE_END

  ; Create desktop shortcut for silent and passive installers
  ; because finish page will be skipped
  ${If} $PassiveMode = 1
  ${OrIf} ${Silent}
    Call CreateOrUpdateDesktopShortcut
  ${EndIf}

  !ifmacrodef NSIS_HOOK_POSTINSTALL
    !insertmacro NSIS_HOOK_POSTINSTALL
  !endif

  ; Auto close this page for passive mode
  ${If} $PassiveMode = 1
    SetAutoClose true
  ${EndIf}
  ; Last instruction of the section: restores the navigation the progress page
  ; hid and states the completed percentage. A plain progress tick here would
  ; report NSIS' own final position, which stops one step short of the range.
  Call KuroganeFinishProgress
SectionEnd

Function .onInstSuccess
  ; Check for `/R` flag only in silent and passive installers because
  ; GUI installer has a toggle for the user to (re)start the app
  ${If} $PassiveMode = 1
  ${OrIf} ${Silent}
    ${GetOptions} $CMDLINE "/R" $R0
    ${IfNot} ${Errors}
      ; The old process's arguments (/ARGS from the updater) are deliberately not passed:
      ; --autostarted would hide the window and bring up the VPN by itself, --elevated would cancel
      ; the rights request, --wait-parent would wait for an already dead PID, and old links
      ; would open again. The session after OTA is restored by the
      ; ninety.update.resume journal in the frontend.
      nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
    ${EndIf}
  ${EndIf}
FunctionEnd

Function un.onInit
  !insertmacro NinetyAcquireInstallerMutex $1 uninstall

  !insertmacro SetContext

  !if "${INSTALLMODE}" == "both"
    !insertmacro MULTIUSER_UNINIT
  !endif

  !insertmacro MUI_UNGETLANGUAGE

  ${GetOptions} $CMDLINE "/P" $PassiveMode
  ${IfNot} ${Errors}
    StrCpy $PassiveMode 1
  ${EndIf}

  ${GetOptions} $CMDLINE "/UPDATE" $UpdateMode
  ${IfNot} ${Errors}
    StrCpy $UpdateMode 1
  ${EndIf}

  ${GetOptions} $CMDLINE "/NINETYREINSTALL" $NinetyReinstallMode
  ${IfNot} ${Errors}
    StrCpy $NinetyReinstallMode 1
  ${EndIf}
FunctionEnd

{{#if deep_link_protocols}}
; Command a deep link protocol is registered to open,
; used to check whether the protocol belongs to this app
Var DeepLinkCommand
{{/if}}

Section Uninstall
  Call un.KuroganeProgressTick

  !ifmacrodef NSIS_HOOK_PREUNINSTALL
    !insertmacro NSIS_HOOK_PREUNINSTALL
  !endif

  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  Call un.NinetyValidateRemovalTarget

  ; Delete the app directory and its content from disk
  ; Copy main executable
  Delete "$INSTDIR\${MAINBINARYNAME}.exe"

  ; Delete resources
  {{#each resources}}
    Delete "$INSTDIR\\{{this.[1]}}"
  {{/each}}

  ; Delete external binaries
  {{#each binaries}}
    Delete "$INSTDIR\\{{this}}"
  {{/each}}
  Call un.KuroganeProgressTick

  ; Delete app associations
  {{#each file_associations as |association| ~}}
    {{#each association.ext as |ext| ~}}
      !insertmacro APP_UNASSOCIATE "{{ext}}" "{{or association.name ext}}"
    {{/each}}
  {{/each}}

  ; Delete deep links
  {{#each deep_link_protocols as |protocol| ~}}
    ReadRegStr $DeepLinkCommand SHCTX "Software\Classes\\{{protocol}}\shell\open\command" ""
    ${If} $DeepLinkCommand == "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
      DeleteRegKey SHCTX "Software\Classes\\{{protocol}}"
    ${EndIf}
  {{/each}}


  ; Delete uninstaller
  Delete "$INSTDIR\uninstall.exe"

  {{#each resources_ancestors}}
  RMDir /REBOOTOK "$INSTDIR\\{{this}}"
  {{/each}}
  RMDir "$INSTDIR"
  Call un.KuroganeProgressTick

  ; Remove shortcuts if not updating
  ${If} $UpdateMode <> 1
    !insertmacro DeleteAppUserModelId

    ; Remove start menu shortcut
    !insertmacro MUI_STARTMENU_GETFOLDER Application $AppStartMenuFolder
    !insertmacro IsShortcutTarget "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      !insertmacro UnpinShortcut "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
      Delete "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
      RMDir "$SMPROGRAMS\$AppStartMenuFolder"
    ${EndIf}
    !insertmacro IsShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      !insertmacro UnpinShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    ${EndIf}

    ; Remove desktop shortcuts
    !insertmacro IsShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      !insertmacro UnpinShortcut "$DESKTOP\${PRODUCTNAME}.lnk"
      Delete "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}
  ${EndIf}

  ; Remove registry information for add/remove programs
  !if "${INSTALLMODE}" == "both"
    DeleteRegKey SHCTX "${UNINSTKEY}"
  !else if "${INSTALLMODE}" == "perMachine"
    DeleteRegKey HKLM "${UNINSTKEY}"
  !else
    DeleteRegKey HKCU "${UNINSTKEY}"
  !endif

  ; Removes the Autostart entry for ${PRODUCTNAME} from the HKCU Run key if it exists.
  ; This ensures the program does not launch automatically after uninstallation if it exists.
  ; If it doesn't exist, it does nothing.
  ; We do this when not updating (to preserve the registry value on updates)
  ; A reinstall from the maintenance page also keeps autostart.
  ${If} $UpdateMode <> 1
  ${AndIf} $NinetyReinstallMode <> 1
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
    ; The Task Scheduler autostart task and the VPN link handlers that
    ; Ninety creates itself after installation (hooks.nsh).
    Call un.NinetyRemoveAutostartTask
    Call un.NinetyRemoveLinkHandlers
  ${EndIf}

  ; Delete app data if the checkbox is selected
  ; and if not updating
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    ; Clear the install location $INSTDIR from registry
    DeleteRegKey SHCTX "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty SHCTX "${MANUKEY}"

    ; Clear the install language from registry
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"
    DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"

    SetShellVarContext current
    RmDir /r "$APPDATA\${BUNDLEID}"
    RmDir /r "$LOCALAPPDATA\${BUNDLEID}"
  ${EndIf}

  !ifmacrodef NSIS_HOOK_POSTUNINSTALL
    !insertmacro NSIS_HOOK_POSTUNINSTALL
  !endif

  ; Auto close if passive mode or updating
  ${If} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    SetAutoClose true
  ${EndIf}
  Call un.KuroganeFinishProgress
SectionEnd

!if "${INSTALLMODE}" == "both"
Function SetMultiUserInstallLocation
  ; MultiUser defaults to the installer's Program Files folder. Use the app's
  ; architecture when a native x64 installer contains a 32-bit application.
  !if "${ARCH}" == "x86"
    ${If} $MultiUser.InstallMode == "AllUsers"
      StrCpy $INSTDIR "$PROGRAMFILES32\${PRODUCTNAME}"
    ${EndIf}
  !endif

  Call RestorePreviousInstallLocation
FunctionEnd
!endif

Function RestorePreviousInstallLocation
  ReadRegStr $PreviousInstallDir SHCTX "${MANUPRODUCTKEY}" ""
  ${If} $PreviousInstallDir != ""
    ; Existing AppData, Program Files and custom installations all remain in
    ; place. Moving binaries is an explicit future migration, never an OTA side
    ; effect.
    StrCpy $INSTDIR $PreviousInstallDir
  ${ElseIf} $MultiUser.Privileges == "Admin"
    ; MultiUser already supplies a writable per-user fallback for standard
    ; accounts. Only an elevated fresh install defaults to Program Files.
    Call NinetySetProgramFilesInstallDir
  ${ElseIf} $MultiUser.Privileges == "Power"
    Call NinetySetProgramFilesInstallDir
  ${EndIf}
FunctionEnd

Function NinetyProbeWritableFile
  ClearErrors
  FileOpen $0 "$R9" a
  ${If} ${Errors}
    StrCpy $NinetyLockedPath "$R9"
    Push "StopLocate"
    Return
  ${EndIf}
  FileClose $0
  Push ""
FunctionEnd

; The install directory exists and is writable. Called before the
; PREINSTALL hook, so it must not depend on whether Ninety is running.
Function NinetyValidateInstallDirectory
  StrCpy $NinetyLockedPath ""
  ClearErrors
  CreateDirectory "$INSTDIR"
  ${If} ${Errors}
    StrCpy $NinetyLockedPath "$INSTDIR"
    Goto directory_not_writable
  ${EndIf}

  FileOpen $0 "$INSTDIR\.ninety-install-write-test" w
  ${If} ${Errors}
    StrCpy $NinetyLockedPath "$INSTDIR"
    Goto directory_not_writable
  ${EndIf}
  ClearErrors
  FileWrite $0 "Ninety installer write probe"
  ${If} ${Errors}
    FileClose $0
    Delete "$INSTDIR\.ninety-install-write-test"
    StrCpy $NinetyLockedPath "$INSTDIR"
    Goto directory_not_writable
  ${EndIf}
  FileClose $0
  Delete "$INSTDIR\.ninety-install-write-test"
  Return

  directory_not_writable:
    Call NinetyInstallTargetUnavailable
FunctionEnd

Function NinetyValidateInstallTarget
  StrCpy $NinetyLockedPath ""
  StrCpy $NinetyWriteProbeAttempts 0

  ; Detect any existing locked/unwritable payload before the first extraction.
  ; This converts hundreds of native per-file prompts into one controlled abort.
  ; Runs after the pre-install hook: files of a running client are locked.
  IfFileExists "$INSTDIR\*.*" 0 target_writable
  target_probe_existing:
  StrCpy $NinetyLockedPath ""
  ${Locate} "$INSTDIR" "/L=F /G=1" "NinetyProbeWritableFile"
  ${If} $NinetyLockedPath != ""
    IntOp $NinetyWriteProbeAttempts $NinetyWriteProbeAttempts + 1
    ${If} $NinetyWriteProbeAttempts < 20
      ; Tauri starts NSIS and then exits the old app. Give Windows a bounded
      ; grace period to release image/resource handles before failing safely.
      Sleep 250
      Goto target_probe_existing
    ${EndIf}
    Goto target_not_writable
  ${EndIf}
  target_writable:
    Return

  target_not_writable:
    Call NinetyInstallTargetUnavailable
FunctionEnd

; A shared failure of both directory checks. Abort from a nested Call interrupts
; the section the same way as from its own body.
Function NinetyInstallTargetUnavailable
  SetErrorLevel 5
  IfSilent 0 +2
    Abort
  MessageBox MB_OK|MB_ICONSTOP "$(KInstallTargetUnavailable)$\r$\n$NinetyLockedPath"
  ; The passive (OTA) window has no Cancel and a disabled Close: an aborted
  ; run would leave a window nothing can dismiss, still holding the setup
  ; mutex. Leave the process instead.
  ${IfThen} $PassiveMode = 1 ${|} Quit ${|}
  Abort
FunctionEnd

Function un.NinetyProbeWritableFile
  ; Loaded kernel drivers are intentionally handled with Delete /REBOOTOK in
  ; the pre-uninstall hook. Every other payload must be writable before the
  ; first destructive uninstall action.
  ${If} $R9 == "$INSTDIR\dpi\bin\WinDivert64.sys"
  ${OrIf} $R9 == "$INSTDIR\dpi\bin-monkey\Monkey64.sys"
    Push ""
    Return
  ${EndIf}
  ; The running uninstaller is locked by definition and says nothing about the
  ; directory being ready. Started from Add/Remove Programs NSIS re-runs itself
  ; from a temporary copy, so uninstall.exe here is idle and opens fine — but the
  ; maintenance page launches it in place (`_?=$INSTDIR`), and then this probe
  ; would find its own image locked and abort the whole operation, which is the
  ; default choice when replacing an existing install.
  ${If} $R9 == "$INSTDIR\uninstall.exe"
  ${OrIf} $R9 == "$INSTDIR\Au_.exe"
    Push ""
    Return
  ${EndIf}
  ClearErrors
  FileOpen $0 "$R9" a
  ${If} ${Errors}
    StrCpy $NinetyLockedPath "$R9"
    Push "StopLocate"
    Return
  ${EndIf}
  FileClose $0
  Push ""
FunctionEnd

Function un.NinetyValidateRemovalTarget
  StrCpy $NinetyLockedPath ""
  StrCpy $NinetyWriteProbeAttempts 0
  IfFileExists "$INSTDIR\*.*" 0 removal_target_ready
  removal_probe_existing:
  StrCpy $NinetyLockedPath ""
  ${un.Locate} "$INSTDIR" "/L=F /G=1" "un.NinetyProbeWritableFile"
  ${If} $NinetyLockedPath == ""
    Goto removal_target_ready
  ${EndIf}
  IntOp $NinetyWriteProbeAttempts $NinetyWriteProbeAttempts + 1
  ${If} $NinetyWriteProbeAttempts < 20
    Sleep 250
    Goto removal_probe_existing
  ${EndIf}
  SetErrorLevel 5
  IfSilent 0 +2
    Abort
  MessageBox MB_OK|MB_ICONSTOP "$(KInstallTargetUnavailable)$\r$\n$NinetyLockedPath"
  Abort
  removal_target_ready:
FunctionEnd

Function NinetySetProgramFilesInstallDir
  ${If} ${RunningX64}
    !if "${ARCH}" == "x64"
      StrCpy $INSTDIR "$PROGRAMFILES64\${PRODUCTNAME}"
    !else if "${ARCH}" == "arm64"
      StrCpy $INSTDIR "$PROGRAMFILES64\${PRODUCTNAME}"
    !else
      StrCpy $INSTDIR "$PROGRAMFILES\${PRODUCTNAME}"
    !endif
  ${Else}
    StrCpy $INSTDIR "$PROGRAMFILES\${PRODUCTNAME}"
  ${EndIf}
FunctionEnd

Function Skip
  Abort
FunctionEnd

Function SkipIfPassive
  ${IfThen} $PassiveMode = 1  ${|} Abort ${|}
FunctionEnd
Function un.SkipIfPassive
  ${IfThen} $PassiveMode = 1  ${|} Abort ${|}
FunctionEnd
