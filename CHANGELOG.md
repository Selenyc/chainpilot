# Changelog

## [1.5.2] — 2026-12-27

- Fix the window close button (missing `core:window:allow-hide` capability) and prompt users to hide to the tray or quit, with an optional "don't ask again" choice that can be changed in Settings. Require a second confirmation before quitting while tasks are running or in the completion countdown.
- Polish desktop design and naming, and go straight to Windows approval when manual elevation is needed.
- Harden wake-progress persistence, UAC/process cleanup, retry diagnostics, and opt-in launch-failure recovery checks.
- Make the Windows retry unit test independent of the console code page.

## [1.5.1] — 2026-12-19

- Save switches and selections immediately in Settings. Text, numbers and times save after a short pause or when you leave the field.
- Finish pending saves before switching pages. Warn about invalid input or failed writes and let users retry without retyping. Updating the Windows wake task still requires separate approval.

## [1.5.0] — 2026-12-17

- Guide first-time users through connecting a game, installing a verified helper, testing it and choosing a schedule in the same window.
- Check the Windows task before saving an automatic schedule. Offer targeted repair on the dashboard.
- Run manual selections through a one-time UAC prompt when required, with progress and stop controls in the ordinary window. Preserve manual, resume and unfinished selections.

## [1.4.0] — 2026-12-13

- Added opt-in administrator scheduling through Windows Task Scheduler. The guide flags the five games that need elevation and recognizes existing manually configured steps.
- Added a Star Rail disclaimer check using `m7a.exe --status` during preflight checks.
- Capture the primary display before forced termination and warn when process cleanup fails. Run diagnostics now distinguish partial task failures from warnings even when an assistant exits successfully.
- Resume only unfinished steps. Dashboard cards show run and schedule status, with times displayed consistently in Beijing time (UTC+8).

## [1.3.0] — 2026-12-13

- Added a resumable eight-item game setup checklist, per-game trial verification and links to optional settings.
- Added app-only scheduling and a final review of all enabled steps before a manual run. Existing schedules remain unchanged.

## [1.2.1] — 2026-12-13

- Start with manual runs and no preselected time. The guide lets each user pick daily or weekly execution and a time before requesting Windows wake permission.
- Require an explicit time and frequency for setup with `-EnableWake`. Keep existing schedules on upgrade.

## [1.2.0] — 2026-12-12

- Added a documented agent setup flow, a PowerShell installer for the matching portable release and a desktop guide for path review, single-step trials and Windows approval.
- Added optional discovery and checksum-verified downloads for six assistant projects. New steps start disabled. Entry points requiring per-launch elevation support interactive trials only.
- Added local diagnostics, on-demand update checks, side-by-side assistant updates, managed path repair, file backups and configuration rollback. Existing custom pipelines are preserved by default.
- Aligned schedules and daily status with Beijing time (UTC+8). Windows can start ChainPilot silently one minute early. The scheduled instance exits after completion unless in use. Re-register older wake tasks from Settings to apply this behavior.
- Added portable-package tests for both Windows PowerShell 5.1 and PowerShell 7.

## [1.1.0] — 2026-12-11

- Added a daily dashboard with separate counts for waiting, running, skipped, and aborted steps. Resume starts at the first enabled step without a successful result today and proceeds in chain order.
- Added task groups, drag-to-reorder, program and script templates, editable labels and colors, and selectable or extracted step avatars. Templates leave process cleanup empty.
- Added the history matrix, per-step logs, screenshot previews, and controls for following or clearing the current live log display.
- Added optional resolution checks, runtime mute, HDR and Bluetooth controls, and local failure screenshots. Screenshots are off by default, capture the primary display, and retain 14 days by default. Device state restoration is best effort.
- Added optional Windows sleep wake-up under `LeastPrivilege`. Scheduled starts forward to a running instance or start in the tray. Busy triggers can wait on the same date, and failed launches leave the daily slot available. Existing wake tasks can be re-registered in Settings to apply the new policy.
- Confined avatar reads to verified files in the application's `icons` directory. External images must be selected through the native picker and are copied into that directory.
- Added a per-step option to continue after the main program exits without waiting for detached background processes.
- Added build-path remapping, executable privacy checks, and third-party license notices to the Windows x64 portable release.

## [1.0.0] — 2026-12-10

- Windows x64 portable desktop app with serial pipelines, single-step testing, resume, and cancellation.
- Windows Job Object guards, per-attempt timeouts and retries, UTF-8 and GBK console capture, and live logs.
- Local daily or weekly scheduling, per-run log files, and an expandable history list.
- Tray controls, optional sign-in startup, desktop alerts, JSON Webhooks, and cancellable completion actions.
- Windows CI and draft releases with a SHA-256 checksum.
