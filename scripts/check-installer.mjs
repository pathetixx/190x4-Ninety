#!/usr/bin/env node

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = process.cwd();
const configPath = resolve(root, "src-tauri/tauri.conf.json");
const configDir = dirname(configPath);
const config = JSON.parse(readFileSync(configPath, "utf8"));
const bundle = config.bundle ?? {};
const windows = bundle.windows ?? {};
const nsis = windows.nsis ?? {};

function fail(message) {
  console.error(`installer check: ${message}`);
  process.exitCode = 1;
}

function configFile(label, value) {
  if (typeof value !== "string" || !value) {
    fail(`${label} не задан`);
    return null;
  }
  const path = resolve(configDir, value);
  if (!existsSync(path)) fail(`${label}: файл не найден (${value})`);
  return path;
}

function checkBmp(path, width, height) {
  if (!existsSync(path)) {
    fail(`BMP не найден (${path})`);
    return;
  }
  const bmp = readFileSync(path);
  if (
    bmp.length < 54 ||
    bmp.subarray(0, 2).toString("ascii") !== "BM" ||
    bmp.readInt32LE(18) !== width ||
    Math.abs(bmp.readInt32LE(22)) !== height ||
    bmp.readUInt16LE(28) !== 24
  ) {
    fail(`BMP ${path} должен быть ${width}x${height}, 24-bit`);
  }
}

if (!Array.isArray(bundle.targets) || !bundle.targets.includes("nsis")) {
  fail("NSIS отсутствует в bundle.targets");
}
if (windows.allowDowngrades !== false) {
  fail("bundle.windows.allowDowngrades должен быть false");
}
if (nsis.installMode !== "both") {
  fail("NSIS installMode должен сохранять поддержку per-user и per-machine");
}
if (nsis.displayLanguageSelector !== true) {
  fail("production NSIS должен открывать кастомный pre-init выбор языка");
}

configFile("licenseFile", bundle.licenseFile);
configFile("installerIcon", nsis.installerIcon);
configFile("uninstallerIcon", nsis.uninstallerIcon);
const templatePath = configFile("template", nsis.template);
const entryPath = configFile("installerHooks", nsis.installerHooks);
const hooksPath = resolve(configDir, "./windows/hooks.nsh");
const kuroganeDir = resolve(configDir, "./windows/kurogane");
const conceptCapturePath = resolve(root, "./scripts/capture-installer-concepts.ps1");
const languageCapturePath = resolve(root, "./scripts/capture-installer-language.ps1");

for (const name of [
  "kurogane-ui.nsh",
  "kurogane-ui.rc",
  "kurogane-ui.exe",
  "left-panel.bmp",
  "title-brand.bmp",
  "progress-frame.bmp",
  "chrome-minimize.bmp",
  "chrome-close.bmp",
  "nav-back-en.bmp",
  "nav-back-ru.bmp",
  "nav-next-en.bmp",
  "nav-next-ru.bmp",
  "nav-install-en.bmp",
  "nav-install-ru.bmp",
  "nav-remove-en.bmp",
  "nav-remove-ru.bmp",
  "nav-finish-en.bmp",
  "nav-finish-ru.bmp",
  "nav-cancel-en.bmp",
  "nav-cancel-ru.bmp",
  "action-change-en.bmp",
  "action-change-ru.bmp",
  "signal-off.bmp",
  "signal-on.bmp",
  "concept-gallery.nsi",
  "concept-gallery.nsh",
  "language-selector.nsi",
]) {
  if (!existsSync(resolve(kuroganeDir, name))) fail(`Kurogane: файл не найден (${name})`);
}

if (!existsSync(conceptCapturePath)) {
  fail("Kurogane: скрипт захвата концептов не найден");
}
if (!existsSync(languageCapturePath)) {
  fail("Kurogane: скрипт проверки выбора языка не найден");
}

const resourceExe = resolve(kuroganeDir, "kurogane-ui.exe");
if (existsSync(resourceExe)) {
  const magic = readFileSync(resourceExe).subarray(0, 2).toString("ascii");
  if (magic !== "MZ") fail("Kurogane resource UI не является Windows PE-файлом");
}

const conceptGalleryPath = resolve(kuroganeDir, "concept-gallery.nsh");
if (existsSync(conceptGalleryPath)) {
  const conceptGallery = readFileSync(conceptGalleryPath, "utf8");
  for (const marker of [
    "CONCEPT A  /  CORE CARDS",
    "CONCEPT B  /  TERMINAL MANIFEST",
    "CONCEPT C  /  SIGNAL MATRIX",
    "ConceptCMatrixLanguage",
    "ConceptApplyRussian",
    "BS_PUSHLIKE",
    'STEP ${INDEX} / 05',
  ]) {
    if (!conceptGallery.includes(marker)) fail(`Kurogane concept gallery не содержит ${marker}`);
  }
}

const conceptInstallerPath = resolve(kuroganeDir, "concept-gallery.nsi");
if (existsSync(conceptInstallerPath)) {
  const conceptInstaller = readFileSync(conceptInstallerPath, "utf8");
  if (!conceptInstaller.includes("GetUserDefaultUILanguage")) {
    fail("Kurogane concept gallery не автоопределяет язык Windows");
  }
}

const kuroganeUiPath = resolve(kuroganeDir, "kurogane-ui.nsh");
if (existsSync(kuroganeUiPath)) {
  const kuroganeUi = readFileSync(kuroganeUiPath, "utf8");
  for (const marker of [
    "KuroganeEnableManagedOtaWindowImpl",
    "DwmSetWindowAttribute",
    "EnableMenuItem",
    "KuroganeRunLanguageSelector",
    "KuroganeClaimForeground",
    "KuroganeDirectoryPageImpl",
    "KMaintenanceSignal",
    "KUninstallSignal",
    "KuroganeMatrixPageHeader",
    "EM_GETFIRSTVISIBLELINE",
    '"190X4 / 05"',
  ]) {
    if (!kuroganeUi.includes(marker)) fail(`Kurogane OTA chrome не содержит ${marker}`);
  }
}

const languageSelectorSourcePath = resolve(kuroganeDir, "language-selector.nsi");
if (existsSync(languageSelectorSourcePath)) {
  const languageSelectorSource = readFileSync(languageSelectorSourcePath, "utf8");
  for (const marker of ["/HOSTPID=", "AllowSetForegroundWindow", "LanguageGrantForeground"]) {
    if (!languageSelectorSource.includes(marker)) fail(`Kurogane language selector не содержит ${marker}`);
  }
  for (const leakedLabel of ["KLanguageEnglishDescription", "KLanguageRussianDescription", "default fallback", "Дополнительный язык"]) {
    const kuroganeUiSource = existsSync(kuroganeUiPath) ? readFileSync(kuroganeUiPath, "utf8") : "";
    if (languageSelectorSource.includes(leakedLabel) || kuroganeUiSource.includes(leakedLabel)) {
      fail(`Kurogane language selector показывает внутренний приоритет языка: ${leakedLabel}`);
    }
  }
}

for (const [path, width, height] of [
  [resolve(configDir, "./windows/header.bmp"), 150, 57],
  [resolve(configDir, "./windows/sidebar.bmp"), 164, 314],
  [resolve(kuroganeDir, "left-panel.bmp"), 384, 538],
  [resolve(kuroganeDir, "title-brand.bmp"), 264, 66],
  [resolve(kuroganeDir, "progress-frame.bmp"), 460, 53],
  [resolve(kuroganeDir, "chrome-minimize.bmp"), 44, 35],
  [resolve(kuroganeDir, "chrome-close.bmp"), 44, 35],
  [resolve(kuroganeDir, "nav-back-en.bmp"), 104, 35],
  [resolve(kuroganeDir, "nav-back-ru.bmp"), 104, 35],
  [resolve(kuroganeDir, "nav-next-en.bmp"), 118, 35],
  [resolve(kuroganeDir, "nav-next-ru.bmp"), 118, 35],
  [resolve(kuroganeDir, "nav-install-en.bmp"), 118, 35],
  [resolve(kuroganeDir, "nav-install-ru.bmp"), 118, 35],
  [resolve(kuroganeDir, "nav-remove-en.bmp"), 118, 35],
  [resolve(kuroganeDir, "nav-remove-ru.bmp"), 118, 35],
  [resolve(kuroganeDir, "nav-finish-en.bmp"), 118, 35],
  [resolve(kuroganeDir, "nav-finish-ru.bmp"), 118, 35],
  [resolve(kuroganeDir, "nav-cancel-en.bmp"), 110, 35],
  [resolve(kuroganeDir, "nav-cancel-ru.bmp"), 110, 35],
  [resolve(kuroganeDir, "action-change-en.bmp"), 132, 35],
  [resolve(kuroganeDir, "action-change-ru.bmp"), 132, 35],
  [resolve(kuroganeDir, "signal-off.bmp"), 24, 24],
  [resolve(kuroganeDir, "signal-on.bmp"), 24, 24],
]) {
  checkBmp(path, width, height);
}

if (entryPath && existsSync(entryPath)) {
  const entry = readFileSync(entryPath, "utf8");
  for (const include of ["hooks.nsh", "kurogane\\kurogane-ui.nsh"]) {
    if (!entry.includes(include)) fail(`installer-entry.nsh не подключает ${include}`);
  }
}

if (templatePath && existsSync(templatePath)) {
  const template = readFileSync(templatePath, "utf8");
  for (const marker of [
    "ManifestDPIAwareness PerMonitorV2",
    "NinetyPrevPerUser",
    "NinetyPrevPerMachine",
    "NSIS_HOOK_PREINSTALL",
    "NSIS_HOOK_PREUNINSTALL",
    "MULTIUSER_PAGE_INSTALLMODE",
    "KuroganeInstallModeShow",
    "KuroganeLicenseShow",
    "KuroganeDirectoryShow",
    "KuroganeRunLanguageSelector",
    "NinetySetProgramFilesInstallDir",
    "NinetyValidateInstallTarget",
    "NinetyProbeWritableFile",
    "un.NinetyValidateRemovalTarget",
    "un.NinetyProbeWritableFile",
    "CreateMutexW",
    "WaitForSingleObject",
    "CloseHandle",
    "AllowSkipFiles off",
    'StrCpy $INSTDIR "$PROGRAMFILES64\\${PRODUCTNAME}"',
    'ReadRegStr $0 HKCU "${MANUPRODUCTKEY}" "Installer Language"',
    "KuroganeStartMenuShow",
    "KuroganeUninstallConfirmPageImpl $mui.UnConfirmPage",
    "un.NinetyFinishShow",
    "KuroganeInstFilesShow",
    "un.KuroganeInstFilesShow",
    "Call KuroganeProgressTick",
    "Call un.KuroganeProgressTick",
  ]) {
    if (!template.includes(marker)) fail(`в installer.nsi отсутствует ${marker}`);
  }
  if (template.includes("MUI_LANGDLL_DISPLAY")) {
    fail("installer.nsi не должен возвращаться к системному LangDLL диалогу");
  }
  // An update that aborts on a locked file (exit code 5) must leave the installation
  // untouched, so stale files go only after the locked-file check and before extraction.
  // The release smoke catches the opposite only on a tag build.
  const validateAt = template.indexOf("Call NinetyValidateInstallTarget");
  const staleAt = template.indexOf("!insertmacro NinetyRemoveStaleEnginePayload");
  const extractAt = template.indexOf('File "${MAINBINARYSRCPATH}"');
  if (staleAt === -1 || !(validateAt < staleAt && staleAt < extractAt)) {
    fail("installer.nsi: NinetyRemoveStaleEnginePayload должен стоять после NinetyValidateInstallTarget и до распаковки");
  }
  if (template.includes('StrCpy $INSTDIR "$LOCALAPPDATA\\${PRODUCTNAME}"')) {
    fail("стандартный путь установки не должен возвращаться в AppData");
  }
  if (!template.includes('!define NINETY_INSTALLER_MUTEX "pw.x190x4.ninety.installer"')) {
    fail("installer.nsi должен использовать единое валидное имя operation mutex");
  }
  if (template.includes("Local\\\\pw.x190x4.ninety.installer")) {
    fail("installer.nsi содержит невалидный двойной разделитель namespace в имени mutex");
  }
  // A running uninstaller is locked by construction. Without this exception the path
  // "maintenance page → replace/remove" (also the default choice on
  // upgrade) runs into its own image and cancels the operation.
  if (!template.includes('$R9 == "$INSTDIR\\uninstall.exe"')) {
    fail("un.NinetyProbeWritableFile должен пропускать запущенный uninstall.exe");
  }
  const mutexAcquisitions = template.match(/!insertmacro NinetyAcquireInstallerMutex/g) ?? [];
  if (mutexAcquisitions.length !== 3) {
    fail(`operation mutex должен захватываться в setup, maintenance и uninstall (получено ${mutexAcquisitions.length})`);
  }
  for (const forbiddenMigration of [
    '$4 == "$LOCALAPPDATA\\${PRODUCTNAME}"',
    '$4 == "$LOCALAPPDATA\\Programs\\${PRODUCTNAME}"',
    'GetKnownFolderPath $5 {5CD7AEE2-2219-4A67-B85D-6C9CE15660CB}',
  ]) {
    if (template.includes(forbiddenMigration)) {
      fail(`installer.nsi не должен автоматически переносить существующую установку: ${forbiddenMigration}`);
    }
  }
  if (!template.includes('StrCpy $INSTDIR $NinetyPrevPerUser') ||
      !template.includes('StrCpy $INSTDIR $NinetyPrevPerMachine')) {
    fail("installer.nsi должен сохранять зарегистрированный путь существующей установки");
  }
  const pageOrder = [
    "KuroganeInstallModeShow",
    "KuroganeDirectoryShow",
    "KuroganeLicenseShow",
    "Page custom PageReinstall",
  ].map((marker) => template.indexOf(marker));
  if (pageOrder.some((index) => index < 0) || pageOrder.some((index, i) => i > 0 && index <= pageOrder[i - 1])) {
    fail("Signal Matrix production pages must follow 02 access → 03 target → 04 manifest → 05 operation");
  }
}

// The body of `!macro NAME` … `!macroend` (without nested macros).
function macroBody(source, name) {
  const start = source.indexOf(`!macro ${name}`);
  if (start < 0) return null;
  const end = source.indexOf("!macroend", start);
  return end < 0 ? null : source.slice(start, end);
}

// The value of `const NAME: &str = "…"` / `r"…"` from a Rust source.
function rustStrConst(source, name) {
  return source.match(new RegExp(`const ${name}: &str = r?"([^"]*)";`))?.[1] ?? null;
}

if (hooksPath && existsSync(hooksPath)) {
  // Comments don't count: only the hooks' executable code is checked.
  const hooks = readFileSync(hooksPath, "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith(";"))
    .join("\n");
  // The PREINSTALL hook runs before the locked-file check: removing files there
  // broke an aborted update (v0.20.0 smoke: "partially changed the installation").
  const preinstall = hooks.match(/!macro NSIS_HOOK_PREINSTALL\n([\s\S]*?)!macroend/)?.[1] ?? "";
  if (/^\s*(Delete|RMDir|Rename)\b/im.test(preinstall)) {
    fail("hooks.nsh: NSIS_HOOK_PREINSTALL не должен удалять файлы — он идёт до проверки заблокированных файлов");
  }
  const proxySource = readFileSync(resolve(root, "src-tauri/src/proxy_win.rs"), "utf8");
  const urlSource = readFileSync(resolve(root, "src-tauri/src/url_handler.rs"), "utf8");

  // Terminating by name killed same-named processes of other programs (xray.exe and
  // sing-box.exe of v2rayN, winws/winws2.exe of zapret). Only our names AND an image path
  // inside $INSTDIR.
  if (/taskkill/i.test(hooks) || /\/IM\s/.test(hooks)) {
    fail("hooks.nsh не должен завершать процессы по имени (taskkill /IM)");
  }
  for (const marker of ["QueryFullProcessImageNameW", 'StrCpy $R8 "$INSTDIR\\"', "TerminateProcess"]) {
    if (!hooks.includes(marker)) fail(`hooks.nsh: завершение процессов не фильтрует путь образа (${marker})`);
  }
  const ownedImages = [
    "${MAINBINARYNAME}.exe",
    ...(bundle.externalBin ?? []).map((bin) => `${bin.split("/").pop()}.exe`),
    "winws2.exe",
    "winws.exe",
  ];
  for (const image of ownedImages) {
    if (!hooks.includes(`$4 == "${image}"`)) fail(`hooks.nsh не завершает ${image} из каталога установки`);
  }

  // Driver services are removed only with an ImagePath inside $INSTDIR; WinDivert
  // is registered by other programs too.
  if (!hooks.includes("query NinetyTunnelService")) fail("hooks.nsh не проверяет legacy-службу NinetyTunnelService");
  if (!hooks.includes('"SYSTEM\\CurrentControlSet\\Services\\$R1" "ImagePath"')) {
    fail("hooks.nsh не сверяет ImagePath службы драйвера с каталогом установки");
  }
  for (const service of ["WinDivert", "WinDivert14", "Monkey"]) {
    if (!hooks.includes(`NinetyQueueOwnedDriver "\${PREFIX}" "${service}"`)) {
      fail(`hooks.nsh не проверяет службу ${service}`);
    }
    if (new RegExp(`(stop|delete) ${service}\\b`).test(hooks)) {
      fail(`hooks.nsh снимает службу ${service} без проверки владельца`);
    }
  }

  // Proxy restoration repeats proxy_win.rs: the constants must match.
  for (const [rust, nsis] of [
    ["INET_SETTINGS_KEY", "NINETY_INET_SETTINGS_KEY"],
    ["NINETY_KEY", "NINETY_STATE_KEY"],
    ["PROXY_OVERRIDE", "NINETY_PROXY_OVERRIDE"],
    ["PROXY_OVERRIDE_LOOPBACK_ONLY", "NINETY_PROXY_OVERRIDE_LOOPBACK"],
    ["LEGACY_PROXY_SERVER", "NINETY_LEGACY_PROXY_SERVER"],
    ["INSTALLED_TASK_NAME", "NINETY_AUTOSTART_TASK"],
  ]) {
    const value = rustStrConst(proxySource, rust);
    if (value === null) fail(`proxy_win.rs: не найдена константа ${rust}`);
    else if (!hooks.includes(`!define ${nsis} "${value}"`)) fail(`hooks.nsh: ${nsis} расходится с proxy_win.rs::${rust}`);
  }
  for (const marker of [
    "ActiveProxyServer",
    "SavedProxyValid",
    "SavedProxyServerPresent",
    "SavedProxyOverridePresent",
    "InternetSetOptionW(p 0, i 39, p 0, i 0)",
    "InternetSetOptionW(p 0, i 37, p 0, i 0)",
  ]) {
    if (!hooks.includes(marker)) fail(`hooks.nsh: восстановление системного прокси не содержит ${marker}`);
  }
  const runtimeStop = macroBody(hooks, "NinetyStopRuntime");
  const restoreAt = runtimeStop?.indexOf("NinetyRestoreSystemProxy") ?? -1;
  const stopAt = runtimeStop?.indexOf("NinetyStopInstalledProcesses") ?? -1;
  if (restoreAt < 0 || stopAt < 0 || restoreAt > stopAt) {
    fail("hooks.nsh должен возвращать системный прокси ДО завершения процессов");
  }
  for (const [hook, prefix] of [["NSIS_HOOK_PREINSTALL", '""'], ["NSIS_HOOK_PREUNINSTALL", '"un."']]) {
    if (!macroBody(hooks, hook)?.includes(`!insertmacro NinetyStopRuntime ${prefix}`)) {
      fail(`${hook} не останавливает Ninety через NinetyStopRuntime`);
    }
  }

  // The installed copy's uninstaller doesn't touch the portable copy's task.
  const portableTask = rustStrConst(proxySource, "PORTABLE_TASK_NAME");
  if (portableTask && hooks.includes(`"${portableTask}"`)) fail("hooks.nsh не должен трогать задачу portable-копии");
  if (!hooks.includes('/Delete /TN "${NINETY_AUTOSTART_TASK}" /F')) fail("hooks.nsh не снимает задачу автозапуска");

  // Link handlers: exactly SUPPORTED_SCHEMES plus ninety (it's added to HKCU
  // by the deep-link plugin).
  const supportedMatch = urlSource.match(/pub const SUPPORTED_SCHEMES: &\[&str\] = &\[([^\]]*)\]/);
  const supported = [...(supportedMatch?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  if (!supported.length) fail("url_handler.rs: не найден SUPPORTED_SCHEMES");
  const removed = [...hooks.matchAll(/!insertmacro NinetyRemoveLinkHandler "([^"]+)" "([^"]+)"/g)];
  for (const [, scheme, upper] of removed) {
    if (upper !== scheme.toUpperCase()) fail(`hooks.nsh: ${scheme} восстанавливается с неверным именем ${upper}`);
  }
  const expected = [...supported, "ninety"].sort().join(",");
  if (removed.map((m) => m[1]).sort().join(",") !== expected) {
    fail("hooks.nsh: схемы ссылок в деинсталляторе расходятся с url_handler.rs::SUPPORTED_SCHEMES");
  }
}

if (templatePath && existsSync(templatePath)) {
  const template = readFileSync(templatePath, "utf8");
  // The hook terminates processes and removes the driver — only after checking that
  // the directory can be written to at all.
  const directoryCheck = template.indexOf("Call NinetyValidateInstallDirectory");
  const preinstallHook = template.indexOf("!insertmacro NSIS_HOOK_PREINSTALL");
  if (directoryCheck < 0 || preinstallHook < 0 || directoryCheck > preinstallHook) {
    fail("installer.nsi должен проверять каталог установки до хука PREINSTALL");
  }
  // Arguments of the old process after OTA: --autostarted hid the window and
  // connected the VPN by itself, --wait-parent waited for a dead PID.
  if (template.includes('"/ARGS"')) fail("installer.nsi не должен передавать новой версии аргументы старого процесса");
  for (const marker of [
    "Call un.NinetyRemoveAutostartTask",
    "Call un.NinetyRemoveLinkHandlers",
    '${GetOptions} $CMDLINE "/NINETYREINSTALL" $NinetyReinstallMode',
    '${IfThen} $R0 <> 0 ${|} StrCpy $R1 "$R1 /NINETYREINSTALL" ${|}',
  ]) {
    if (!template.includes(marker)) fail(`в installer.nsi отсутствует ${marker}`);
  }
}

if (!process.exitCode) {
  const python = ["python3", "python"].find((command) =>
    spawnSync(command, ["--version"], { stdio: "ignore" }).status === 0
  );
  if (!python) {
    fail("Python не найден — невозможно проверить сгенерированный RTF");
  } else {
    const scripts = ["src-tauri/windows/make_license_rtf.py"];
    const pillowAvailable =
      spawnSync(python, ["-c", "import PIL"], { stdio: "ignore" }).status === 0;
    if (pillowAvailable) {
      scripts.push(
        "src-tauri/windows/make_installer_bitmaps.py",
        "src-tauri/windows/kurogane/make_kurogane_assets.py"
      );
    } else {
      console.log("Pillow unavailable: BMP headers validated without regeneration");
    }
    for (const script of scripts) {
      const result = spawnSync(python, [script, "--check"], { stdio: "inherit" });
      if (result.status !== 0) {
        fail(`${script} --check завершился с кодом ${result.status ?? "unknown"}`);
        break;
      }
    }
  }
}

if (!process.exitCode) console.log("✓ конфигурация и lifecycle EXE-установщика проверены");
