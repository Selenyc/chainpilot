# ChainPilot

[![CI](https://github.com/Selenyc/chainpilot/actions/workflows/ci.yml/badge.svg)](https://github.com/Selenyc/chainpilot/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Selenyc/chainpilot?label=release)](https://github.com/Selenyc/chainpilot/releases)
[![MIT](https://img.shields.io/badge/license-MIT-176557.svg)](LICENSE)

[简体中文](README.zh-CN.md)

ChainPilot runs Windows desktop tasks in order. Build a pipeline from executables and scripts, run it manually or on a local schedule, and review progress from the tray.

## Download

When v1.1.0 is available in [Releases](https://github.com/Selenyc/chainpilot/releases), download `chainpilot-v1.1.0-windows-x64-portable.zip` and `SHA256SUMS.txt` from the same release. In PowerShell, compare the hash with the line for that ZIP.

```powershell
Get-FileHash .\chainpilot-v1.1.0-windows-x64-portable.zip -Algorithm SHA256
Get-Content .\SHA256SUMS.txt
```

Extract the archive and double-click `chainpilot.exe`. ChainPilot requires Windows 10 or 11 x64 and the Microsoft Edge WebView2 Evergreen Runtime. Unsigned builds may show a SmartScreen prompt. Verify the download source and SHA-256 before deciding whether to allow the launch.

## Configure game dailies with an agent

Give this repository link and a request like the one below to an agent that can run commands on the target Windows PC.

> Follow the ChainPilot agent setup guide. Set up Genshin Impact, Honkai: Star Rail, and Wuthering Waves. Reuse installed tools, download anything missing, and tell me which games still need a manual sign-in.

The setup also covers Zenless Zone Zero, Neverness to Everness, and Honkai Impact 3rd. New steps are disabled initially and can be tested individually. [Agent setup guide (Simplified Chinese)](AGENTS.md)

## First run

1. Open **任务链** and select **新增步骤** or **从模板新增**. Use an executable name from PATH or its full path. For PowerShell scripts, enter `powershell.exe` and pass `["-NoProfile","-File","C:\\Scripts\\task.ps1"]` as the JSON argument array.
2. Select **试跑** to try one step or **一键运行全部** to run all enabled steps in order. **继续未完成** starts at the first enabled step without a successful result today and then runs the remaining enabled steps in order. **从此续跑** starts at the selected position. Use **实时日志** and **历史战报** to inspect individual steps and run history.
3. In **设置**, configure local schedule, sign-in startup, notifications, and the completion action. Closing the window hides it to the tray. Use **退出** from the tray menu to end the app.

To try the shipped example, open the configuration directory from Settings, quit ChainPilot, then copy `config.example.json` there as `config.json` after backing up any existing configuration. Start ChainPilot and try the sample step. It prints one line of text.

| Location | Default | Override |
| --- | --- | --- |
| Configuration and history | `%APPDATA%\chainpilot\config.json` and `history.json` | `CHAINPILOT_CONFIG_DIR` |
| Imported avatars | `%APPDATA%\chainpilot\icons` | Follows the configuration directory |
| Run logs | `%LOCALAPPDATA%\chainpilot\logs` | `CHAINPILOT_LOG_DIR` |
| Failure screenshots | `%LOCALAPPDATA%\chainpilot\screenshots` | Uses `LOCALAPPDATA` |

Use absolute paths for overrides. If the work directory is empty, child commands start in the configuration directory. Invalid JSON or values are backed up as `*.broken`. ChainPilot retains the latest 200 runs plus any runs still within the 366-day history window. Logs remain on disk until you remove them. Choose an avatar through the native picker or extract an icon from an executable. If an older configuration points to an external avatar, select that image again to import it.

## Execution rules

- Each step can run a `cmd.exe` pre-hook, a main executable, and a `cmd.exe` post-hook. The timeout applies independently to each invocation. A pre-hook failure skips the main executable. The post-hook still runs unless the run was aborted. The main executable is the only invocation retried.
- After an exhausted failure, the chain proceeds to the next enabled step. Normally it waits for processes assigned to the Job Object and stops them on timeout or abort. Enable `detached_children` to continue when the main program exits without waiting for descendants that have detached into the background.
- Enter an exact `.exe` basename for optional cleanup. Cleanup is limited to your user and session. An unrelated application in the same session can have the same name.
- The tray scheduler matches the local minute while you are logged in. You can also register the optional Windows wake task in Settings. Windows requests administrator confirmation to register or remove it. The task starts or forwards to ChainPilot in the logged-in account at ordinary privilege. Sleep wake-up depends on Windows and hardware wake timers. Empty weekdays means every day.
- A trigger received while busy waits until the chain and countdown are idle on the same day. A successful worker launch consumes the day's slot. Missed triggers are not backfilled. Re-register any old wake task in Settings to apply the new privilege and instance policy.
- Failure screenshots are off by default. With both the global and step switches enabled, failed or timed-out steps capture the primary display and write a local PNG beside the default logs directory. The default retention is 14 days. Mute, HDR, and Bluetooth are restored on a best-effort basis. A forced exit or device change can prevent restoration.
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

Use Node.js 22.18+ (or a newer LTS), Rust stable x86_64 MSVC, Visual Studio C++ Build Tools, and the Windows SDK. Install the matching Rust notices with `rustup component add rust-docs`.

```powershell
npm ci
npm test
npm run build
Push-Location src-tauri
cargo test --locked
Pop-Location
node scripts/build-release.mjs
node scripts/pack-release.mjs --tag v1.1.0
```

The build script runs `cargo build --release --locked --features custom-protocol` with Rust path remapping. Packaging checks the manifest and lockfile versions, the x64 executable format, and build-machine strings. It writes the portable ZIP and checksum file to `dist-release`. The release workflow verifies the tag, build commit, and checksum before creating a draft. [Release workflow](.github/workflows/release.yml)

ChainPilot source and original artwork are MIT licensed. The portable ZIP includes the upstream notices and Rust Standard Library copyright information. [LICENSE](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Security policy](SECURITY.md)
