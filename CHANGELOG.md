# Changelog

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

