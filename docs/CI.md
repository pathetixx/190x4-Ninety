# CI и security-gates

## Обязательные проверки для PR и `main`

Перед слиянием должны быть зелёными следующие статус-проверки:

- `Checks / js-tests` — JS-тесты, coverage-gate, синхронизация версий, pinning Actions и IPC-контракт Rust ↔ фронт;
- `Checks / js-lint` — ESLint;
- `Checks / rust-tests` — `cargo test`, `cargo fmt --check`, `cargo clippy -D warnings` на Windows;
- `Checks / installer-shell` — компиляция боевого `installer.nsi` и оболочек Kurogane через makensis, проверка конфигурации установщика и запечённых BMP;
- `Security / npm audit` — npm advisory audit с порогом `high`;
- `Security / RustSec and cargo-deny` — RustSec и `deny.toml`;
- `Security / CodeQL JavaScript` — SAST для frontend;
- `Security / Go sidecar dependency audit` — govulncheck для pinned sing-box и Xray.

`Checks` запускается для pull request и push в `main`. `Security` дополнительно
запускается по понедельникам по расписанию и вручную. Результат scheduled-run
нельзя оставлять без внимания: изменения advisory database должны приводить к
отдельному исправлению или явно оформленному исключению в policy.

## Release permissions and signing

`Checks`, `Security` and the Windows build use `contents: read`.
A manual `Build Ninety` run builds and tests unsigned packages. Signing and
publication require a protected `vX.Y.Z` tag pushed on a commit in `main`'s
history. The `Protect Ninety release tags` ruleset reserves tag creation,
updates and deletion for repository administrators.

`build-windows` smoke-tests the application and records SHA-256 hashes for
the installer and Portable ZIP. The separate `sign-windows` job runs in
`release-signing` and checks both hashes before using the OTA key. It checks
out only the npm manifest, lockfile and Node version from `main`, installs
the CLI with lifecycle scripts disabled and uploads only the signatures.

Keep all seven credentials in GitHub environments. Configure each branch
and tag rule separately. Do not define fallback secrets at repository or
organization scope. Each job maps credentials to process variables only
in the step that consumes them.

| Environment | Allowed refs | Secrets | Jobs |
| --- | --- | --- | --- |
| `release-signing` | Tags `v*` | `OTA_SIGNING_PRIVATE_KEY` | `sign-windows` |
| `dpi-signing` | Branch `main` | `DPI_SIGNING_PRIVATE_KEY`, `DPI_SIGNING_PRIVATE_KEY_PASSWORD` | `sign-dpi` |
| `r2-publish` | Tags `v*` | `R2_PUBLISH_ACCESS_KEY_ID`, `R2_PUBLISH_SECRET_ACCESS_KEY`, `R2_PUBLISH_ACCOUNT_ID` | `mirror-r2` |
| `gitlab-ota` | Branch `main` and tags `v*` | `GITLAB_OTA_TOKEN` | `mirror-gitlab`, `rollback-gitlab` |

`prepare-release` verifies the signed metadata and records the file hashes.
Each publisher checks the same files on a fresh runner. R2 serves older
clients, then GitLab promotes and verifies the stable metadata. Only then
can `release-on-tag` use `contents: write` to publish GitHub Latest. Manual
rollback runs on protected `main` and restores an existing GitLab version.

DPI sync runs daily and on manual requests from protected `main`. Keep
`dpi-signing` free of manual approval gates so scheduled updates can finish.
Only a changed or incomplete channel needs a signature. The signer checks
the bundle hash and verifies its signature with the dedicated public key.
Only `publish-dpi` has write access to the channel release.

When moving the key, sign a disposable file using the destination secret
and verify it against the updater public key from the latest released client.
Confirm that changing the file invalidates its signature before removing
the source secret. Changing the signing key requires a client migration.

SBOM CycloneDX генерируется на build-run и прикладывается к релизу как
`sbom-ninety.cdx.json`. Coverage-gate для выбранного security-critical модуля
(`src/lib/deeplink.js`) задаёт минимумы: lines 80%, functions 80%, branches 70%.
`Checks / js-tests` также сохраняет `coverage/lcov.info` как artifact на 14 дней.

## Ручные Windows-сценарии перед выпуском

Автоматические Rust-тесты проверяют чистые функции, а проверка реального
Authenticode-цепочки требует Windows. Перед первым релизом с Protected Browser
нужно вручную пройти следующие сценарии на тестовой машине:

- неподписанный `mullvadbrowser.exe` в пользовательской папке не появляется как
  доступный и не запускается;
- копия EXE в junction/reparse-пути не проходит проверку;
- штатно установленный Mullvad Browser с действующей цепочкой и publisher
  `Mullvad VPN AB` определяется и запускается только после активного TUN;
- подмена файла после проверки статуса блокируется повторной проверкой прямо
  перед запуском;
- отключение сети/отозванный сертификат даёт общее сообщение «защищённый
  браузер не найден или не прошёл проверку подписи», без пути и внутренних
  ошибок в UI.

Для profile-store перед первым выпуском также проверить на тестовом профиле:

- первый запуск переносит профиль, подписку, active source и remembered node в
  `profile-store.v1`, после успешного read-back legacy-ключи WebView исчезают;
- повреждение primary загружает валидный `.bak`, а stale `expectedRevision`
  отклоняется без перезаписи;
- Portable без пароля сохраняет подписку открытым текстом в
  `NinetyData/config/profile-store.v1`, и она остаётся после перезапуска; после
  задания пароля файл становится envelope, при запуске спрашивается пароль и
  профили читаются после перезапуска/переноса папки на другой тестовый ПК;
  «Убрать пароль» возвращает файлы в открытый текст;
- кнопка очистки удаляет `profile-store.v1`, `.bak`, legacy backup и recovery
  snapshot, после чего старые профили не возвращаются при следующем запуске.
