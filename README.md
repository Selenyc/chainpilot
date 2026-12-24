# ChainPilot

[![CI](https://github.com/Selenyc/chainpilot/actions/workflows/ci.yml/badge.svg)](https://github.com/Selenyc/chainpilot/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Selenyc/chainpilot?label=release)](https://github.com/Selenyc/chainpilot/releases)
[![MIT](https://img.shields.io/badge/license-MIT-176557.svg)](LICENSE)

[简体中文](README.zh-CN.md)

ChainPilot runs Windows desktop tasks in order. Build a pipeline from executables and scripts, run it manually or on a Beijing-time schedule, and review progress from the tray.

## Set up from a GitHub link

Give the following request to an agent with shell and file access on the target Windows PC.

> Follow AGENTS.md at https://github.com/Selenyc/chainpilot to install the latest stable release. Inspect my existing games and assistants first. Explain any downloads and permissions, preserve my pipeline, and open the guide for login, trials and Windows approval. Ask whether I prefer manual or scheduled runs. For scheduled runs, ask for the days, Beijing time and permission to start automatically. Verify the result.

The [agent guide](AGENTS.md) covers setup, approval, updates and rollback. Run the following in an ordinary 64-bit PowerShell 7 or Windows PowerShell 5.1 session inside the verified portable package or the matching release checkout. The first command inspects only. After approval, the second installs for two selected games.

```powershell
.\setup.ps1 -Mode Plan -Json
.\setup.ps1 -Mode Apply -Games starrail,ww -InstallDependencies -InstallTools -OpenGuide
```

The default destination is `%LOCALAPPDATA%\Programs\ChainPilot`. Only detected games are eligible for assistant installation. New steps start disabled. Use **新手指引** to sign in, try each step and confirm that it runs independently. Games requiring elevation start in trial-only mode until you opt in. Scheduled desktop automation needs a logged-in user and usually an unlocked desktop.

Open chainpilot.exe in its permanent folder. First launch opens the guide. Choose a game, connect or download the verified assistant, sign in and select tasks in its own window. Run a test and confirm the in-game result before enabling it. Choose manual operation or a time. The dashboard offers a repair action for an outdated Windows registration.

## Download

From [Releases](https://github.com/Selenyc/chainpilot/releases), download `chainpilot-v1.5.1-windows-x64-portable.zip` and `SHA256SUMS.txt` from the same release. In PowerShell, compare the hash with the line for that ZIP.

```powershell
Get-FileHash .\chainpilot-v1.5.1-windows-x64-portable.zip -Algorithm SHA256
Get-Content .\SHA256SUMS.txt
```

Extract the archive and double-click `chainpilot.exe`. ChainPilot requires Windows 10 or 11 x64 and the Microsoft Edge WebView2 Evergreen Runtime. Unsigned builds may show a SmartScreen prompt. Verify the download source and SHA-256 before deciding whether to allow the launch.

## First run

1. Open **任务链** and select **新增步骤** or **从模板新增**. Use an executable name from PATH or its full path. For PowerShell scripts, enter `powershell.exe` and pass `["-NoProfile","-File","C:\\Scripts\\task.ps1"]` as the JSON argument array.
2. Select **试跑** to try one step or **一键运行全部** to run all enabled steps in order. **继续未完成** selects enabled steps whose latest result today (Beijing time) is missing, unsuccessful or a warning. **从此续跑** starts at the selected position. Games with retries may also run preparation and cleanup as described below. Use **实时日志** and **历史战报** to inspect individual steps and run history.
3. In **设置**, configure the Beijing-time schedule, sign-in startup, notifications, and the completion action. Closing the window hides it to the tray. Use **退出** from the tray menu to end the app.

To try the shipped example, open the configuration directory from Settings, quit ChainPilot, then copy `config.example.json` there as `config.json` after backing up any existing configuration. Start ChainPilot and try the sample step. It prints one line of text.

| Location | Default | Override |
| --- | --- | --- |
| Configuration and history | `%APPDATA%\chainpilot\config.json` and `history.json` | `CHAINPILOT_CONFIG_DIR` |
| Imported avatars | `%APPDATA%\chainpilot\icons` | Follows the configuration directory |
| Run logs | `%LOCALAPPDATA%\chainpilot\logs` | `CHAINPILOT_LOG_DIR` |
| Failure screenshots | `%LOCALAPPDATA%\chainpilot\screenshots` | Uses `LOCALAPPDATA` |

Use absolute paths for overrides. If the work directory is empty, child commands start in the configuration directory. Invalid JSON or values are backed up as `*.broken`. ChainPilot retains the latest 200 runs plus any runs still within the 366-day history window. Logs remain on disk until you remove them. Choose an avatar through the native picker or extract an icon from an executable. If an older configuration points to an external avatar, select that image again to import it.

## Execution rules

- Set a game's retry count to 1 to rerun its entire main command once after the configured delay if it fails. Other games do not repeat. For recognized game assistants, a known failure in the step log can trigger a retry even with exit code 0. A full retry may spend in-game resources again.
- When **试跑**, **继续未完成** or **从此续跑** selects an enabled game with retries, ChainPilot runs `01-prepare` before the group and `09-finish` after it if both steps are enabled. Each runs once for the group. If you stop the run after preparation starts, ChainPilot still attempts cleanup.
- Each step can run a `cmd.exe` pre-hook, a main executable, and a `cmd.exe` post-hook. The timeout applies independently to each invocation. A pre-hook failure skips the main executable. The post-hook still runs unless the run was aborted. The main executable is the only invocation retried.
- After an exhausted failure, the chain proceeds to the next enabled step. Normally it waits for processes assigned to the Job Object and stops them on timeout or abort. Enable `detached_children` to continue when the main program exits without waiting for descendants that have detached into the background.
- Enter an exact `.exe` basename for optional cleanup. Cleanup is limited to your user and session. An unrelated application in the same session can have the same name.
- **环境与设置** saves switches and selections immediately. Text and number fields save when you pause typing or leave the field. If input is invalid or a write fails, ChainPilot warns you before leaving the page.
- Schedules use Beijing time (UTC+8). Register or update the optional Windows wake task separately in Settings to start silently one minute early. ChainPilot exits after the scheduled chain and countdown finish unless its window is visible. Windows requests administrator confirmation to register or remove it. The default uses ordinary privileges in the logged-in account. Sleep wake-up depends on Windows and hardware wake timers. Empty weekdays means every day.
- A trigger received while busy waits until the chain and countdown are idle on the same day. A successful worker launch consumes the day's slot. Missed triggers are not backfilled. The app-managed Windows wake task is `\\ChainPilot\\DailyWake`. Re-register it in Settings after changing privilege or instance policy. Legacy disabled tasks use the names `ChainPilot停止`, `ChainPilot单独运行` and `ChainPilot启动`.
- Failure screenshots are off by default. With both the global and step switches enabled, failures capture the primary display before forced termination or cleanup and write a local PNG beside the default logs directory. The default retention is 14 days. Mute, HDR, and Bluetooth are restored on a best-effort basis. A forced exit or device change can prevent restoration.
- Completion actions run after a successful chain and a cancellable countdown of 5–3600 seconds. The `sleep` action requests Windows hibernation. Availability depends on Windows power settings. Single-step tests record their results without sending completion notifications or launching completion actions.

## Supported game assistants

ChainPilot can run your own programs and scripts. The optional assistants come from their respective GitHub Releases. The portable ZIP contains neither games nor assistants. Check the upstream licenses, game terms and account risks before use.

| ID | Game | Upstream project | Typical entry point |
| --- | --- | --- | --- |
| `zzz` | Zenless Zone Zero | [OneDragon](https://github.com/OneDragon-Anything/ZenlessZoneZero-OneDragon) | `OneDragon-RuntimeLauncher.exe --onedragon --close-game` |
| `genshin` | Genshin Impact | [BetterGI](https://github.com/babalae/better-genshin-impact) | `BetterGI.exe startOneDragon` |
| `starrail` | Honkai: Star Rail | [March7thAssistant](https://github.com/moesnow/March7thAssistant) | `m7a.exe main --after-finish None` |
| `ww` | Wuthering Waves | [ok-wuthering-waves](https://github.com/ok-oldking/ok-wuthering-waves) | `python.exe main.py -t DailyTask -e` |
| `nte` | Neverness to Everness | [ok-nte](https://github.com/BnanZ0/ok-nte) | `ok-nte.exe -t DailyRoutineTask -e` |
| `bh3` | Honkai Impact 3rd | [Maa_bbb](https://github.com/miaojiuqing/Maa_bbb) | `mab.exe --direct-run` |

See the [catalog](setup/catalog.json) for pinned versions, checksums, working directories and alternate entry points. Wuthering Waves and some NTE builds use the Python runtime included by the assistant. On a fresh installation, OneDragon and BetterGI get an initial game path if no configuration exists. Finish each assistant’s setup and select an account, tasks and exit behavior.

### Unattended elevation

Genshin Impact, Star Rail, Wuthering Waves, NTE and Honkai Impact 3rd require elevation. ZZZ defaults to ordinary privilege. Test each game first. A one-time Windows approval for a supported trial does not authorize future runs. Close an elevated trial manually if it times out or is aborted.

The guide chooses the required run level, asks for consent and verifies the Windows task before saving the new schedule. Declining leaves the previous schedule intact. Advanced Settings also supports app-only timers. An ordinary tray cannot schedule an administrator chain alone.

Manual runs that require elevation go directly to Windows for one-time approval. Approval starts the run immediately, including any preparation and cleanup steps. Review those scripts beforehand. If you cancel, nothing runs. The desktop window keeps its ordinary permissions and the schedule stays unchanged.

**Risk** — Every enabled program, script, hook and cleanup action may run with administrator rights without another prompt. Keep the installation, helpers and configuration private and trusted. Turning the switch off blocks future elevated scheduling. Re-register or remove the old Windows task. In advanced Settings the app schedule is saved separately.

Use the same `-InstallDir D:\Apps\ChainPilot` for every command on a custom installation. For a reviewed chain with an existing schedule, quit the tray and use `.\setup.ps1 -Mode Wake -InstallDir D:\Apps\ChainPilot -AllowElevatedWake`. With Apply, pair the switch with `-EnableWake`, a time and a day selection.

Doctor queries the configured local March7th CLI with `m7a.exe --status` for up to five seconds. Review the disclaimer yourself in March7th Launcher. Diagnostics retain the latest result for each step across runs. Explicit internal failures in the last 64 KiB of a step log yield a warning even on exit code zero and suppress completion actions. Verify rewards in the game.

Custom pipelines can put preparation and updates first, then run each game and restore the environment. Test each part independently. Avoid duplicating device changes or cleaning up unrelated processes by name. Existing custom steps are kept by default. No other repository is required.

For on-demand maintenance, quit the tray app and run `.\setup.ps1 -Mode CheckUpdates` in the installation directory. Use `-Mode Update -Games ww` for a side-by-side update of a selected managed assistant or `-Mode Repair` to fix stale paths. Review changed steps before re-enabling them.

## Webhook

Enter an HTTP(S) endpoint under **环境与设置 → 通知**. ChainPilot sends JSON by HTTP POST. Enter optional headers as a JSON object. Only clicking **发送测试通知** sends a test notification.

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
npm run test:scroll
npm run test:focus
npm run build
Push-Location src-tauri
cargo test --locked
Pop-Location
node scripts/build-release.mjs
node scripts/pack-release.mjs --tag v1.5.1
.\tests\setup.test.ps1
```

`npm run test:scroll` and `npm run test:focus` use the installed Microsoft Edge in headless mode. They build the frontend in memory and simulate Tauri calls using example data. Neither test launches tasks or reads your configuration.

The build script runs `cargo build --release --locked --features custom-protocol` with Rust path remapping. Packaging checks the manifest and lockfile versions, the x64 executable format, and build-machine strings. It writes the portable ZIP and checksum file to `dist-release`. The release workflow verifies the tag, build commit, and checksum before creating a draft. [Release workflow](.github/workflows/release.yml)

ChainPilot source and original artwork are MIT licensed. The portable ZIP includes the upstream notices and Rust Standard Library copyright information. [LICENSE](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Security policy](SECURITY.md)
