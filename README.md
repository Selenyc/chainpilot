# ChainPilot

[![CI](https://github.com/Selenyc/chainpilot/actions/workflows/ci.yml/badge.svg)](https://github.com/Selenyc/chainpilot/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Selenyc/chainpilot?label=release)](https://github.com/Selenyc/chainpilot/releases)
[![MIT](https://img.shields.io/badge/license-MIT-176557.svg)](LICENSE)

[简体中文](README.zh-CN.md)

ChainPilot runs Windows desktop tasks in order. Build a pipeline from executables and scripts, run it manually or on a local schedule, and review progress from the tray.

## Download

From [Releases](https://github.com/Selenyc/chainpilot/releases), download `chainpilot-v1.0.0-windows-x64-portable.zip` and `SHA256SUMS.txt` from the same release. In PowerShell, compare the hash with the line for that ZIP.

```powershell
Get-FileHash .\chainpilot-v1.0.0-windows-x64-portable.zip -Algorithm SHA256
Get-Content .\SHA256SUMS.txt
```

Extract the archive and double-click `chainpilot.exe`. ChainPilot requires Windows 10 or 11 x64 and the Microsoft Edge WebView2 Evergreen Runtime. Unsigned builds may show a SmartScreen prompt. Verify the download source and SHA-256 before deciding whether to allow the launch.

## First run

1. Open **任务链** and select **新增步骤**. Use an executable name from PATH or its full path. For PowerShell scripts, enter `powershell.exe` and pass `["-NoProfile","-File","C:\\Scripts\\task.ps1"]` as the JSON argument array.
2. Select **试跑** to try just that step, or **运行全部** to run the enabled steps in order. **从此续跑** starts at the selected position and skips disabled steps. Use **实时日志** and **历史战报** to inspect results.
3. In **设置**, configure local schedule, sign-in startup, notifications, and the completion action. Closing the window hides it to the tray. Use **退出** from the tray menu to end the app.

To try the shipped example, open the configuration directory from Settings, quit ChainPilot, then copy `config.example.json` there as `config.json` after backing up any existing configuration. Start ChainPilot and try the sample step. It prints one line of text.

| Location | Default | Override |
| --- | --- | --- |
| Configuration and history | `%APPDATA%\chainpilot\config.json` and `history.json` | `CHAINPILOT_CONFIG_DIR` |
| Run logs | `%LOCALAPPDATA%\chainpilot\logs` | `CHAINPILOT_LOG_DIR` |

Use absolute paths for overrides. If the work directory is empty, child commands start in the configuration directory. Invalid JSON or values are backed up as `*.broken`. History retains the most recent 200 runs. Logs remain in the logs directory until you remove them.

## Execution rules

- Each step can run a `cmd.exe` pre-hook, a main executable, and a `cmd.exe` post-hook. The timeout applies independently to each invocation. A pre-hook failure skips the main executable. The post-hook still runs unless the run was aborted. The main executable is the only invocation retried.
- After an exhausted failure, the chain proceeds to the next enabled step. ChainPilot cancels the full Job Object at timeout or abort. It waits for assigned descendants on normal completion. Avoid tasks that start an intentionally long-lived process.
- Enter an exact `.exe` basename for optional cleanup. Cleanup is limited to your user and session. An unrelated application in the same session can have the same name.
- Scheduled runs need ChainPilot in the tray and the user logged in. The current local minute must match. A busy or missed slot is skipped, and a date is consumed at most once. Empty weekdays means every day.
- Completion actions run after a successful chain and a cancellable countdown of 5–3600 seconds. The `sleep` action requests Windows hibernation. Availability depends on Windows power settings. Single-step tests record their results without sending completion notifications or launching completion actions.

## Webhook

Enter an HTTP(S) endpoint under **设置 → 通知**. ChainPilot sends JSON by HTTP POST. Enter optional headers as a JSON object and use **发送测试通知** to test the current fields before saving them.

Headers:

```json
{"Authorization":"Bearer REPLACE_ME"}
```

Body template:

```json
{"text":"{{summary}}","status":"{{status}}","elapsed":"{{duration}}","ok":{{succeeded}},"failed":{{failed}},"failed_steps":"{{failed_steps}}"}
```

Fields inside strings are JSON-escaped. Outside strings, string fields are quoted automatically and counters are numbers. Leave the template blank for the default report. Configuration, including any Webhook secrets, is stored in your local configuration directory.

## Build and test

Use Node.js 22.18+ (or a newer LTS), Rust stable x86_64 MSVC, Visual Studio C++ Build Tools, and the Windows SDK.

```powershell
npm ci
npm test
npm run build
Push-Location src-tauri
cargo test --locked
cargo build --release --locked --features custom-protocol
Pop-Location
node scripts/pack-release.mjs --tag v1.0.0
```

The packaging script validates the three version manifests and the x64 executable format. It writes the portable ZIP and checksum file to `dist-release`. [Release CI](.github/workflows/release.yml) verifies the tag, build commit, and checksum before creating a draft release.

ChainPilot source and original artwork are MIT licensed. Upstream dependencies keep their own licenses and notices. See [LICENSE](LICENSE) and the locked dependency manifests.
