# Security policy

## Supported releases

Security fixes are issued for the latest 1.x release. The controls below describe v1.5.1.

## Reporting a vulnerability

Use [GitHub private vulnerability reporting](https://github.com/Selenyc/chainpilot/security/advisories/new) if enabled. If private reporting is unavailable, contact the repository owner privately to arrange a disclosure channel. Share the affected version, a minimal reproduction, and the impact. Remove API tokens, personal paths, and private logs before sharing.

## Trust boundaries

- Review `setup.ps1` and the deployment module before use. Start from a trusted release or a matching source tag. Verify the ZIP against its release checksum. A matching digest checks file integrity, not the safety of the upstream code.
- Optional assistant downloads use pinned release hashes. Explicit update checks use GitHub release metadata. Review each upstream release and any self-updater before first use. Installation does not launch the assistant. Doctor may execute an already configured local `m7a.exe --status` as a standard user with a five-second timeout. This query runs third-party code. Verify the configured program before checking it. Use the default per-user installation directory or another private local directory.
- Never submit passwords, tokens, full reports or unredacted configuration to an agent. The `setup-backups` directory can contain previous Webhook secrets.
- Single-step trials of supported entry points requiring elevation ask Windows for one-time consent. Check the exact executable before allowing it. An elevated program is outside the normal Job Object. Abort and timeout stop waiting for it and the user must close it manually.
- A manual run that needs elevation opens the Windows UAC prompt directly. The desktop stays at ordinary privilege. The elevated worker runs the selected steps, including their hooks and cleanup. Even a single enabled game with retries can include the enabled pair `01-prepare` and `09-finish`. Review both scripts before approving. The worker checks the account, configuration, selected steps and most recent run against a digest. The digest detects changes and is not an authentication credential. It does not verify the contents of executable files or scripts. Each launch still requires Windows approval from a standard window.
- Ordinary steps and hooks execute with the permissions of the application process. Run the tray app with ordinary permissions and review every command, hook, and cleanup entry in shared configurations. Cleanup entries can match other applications in the same user's session.
- Registration and removal require Windows approval. The logged-in user's interactive token and `LeastPrivilege` are the defaults. Missing `schedule.allow_elevated` defaults to false. Only opt in via Settings, the guide or `-AllowElevatedWake` with `-EnableWake` or `-Mode Wake` after reviewing the entire chain. Registration then uses `HighestAvailable` for that user. Windows determines the effective rights. The switch cannot grant administrator membership.
- Elevated unattended execution is a persistent trust decision. The executable, helper updates, configuration, scripts, hooks and cleanup entries can change after registration. Anyone able to replace those files may cause code to run with your highest available privileges without another prompt. Use private local directories and restrict writes. Do not enable this mode on shared or untrusted installations.
- Turning the switch off blocks subsequent elevated scheduling, including legacy launches. It does not stop running processes or delete the Windows task. Re-register at ordinary privilege or remove the task and verify the effective level. A normal tray and an elevated wake worker share an execution lock. The tray can signal cancellation for the current run but cannot supply commands through that signal.
- The WebView avatar reader checks the requested path and the opened file handle against the configuration directory's `icons` subdirectory. Supported images are PNG, JPEG, WebP, and ICO up to 2 MB. The native picker validates and imports selected files before the WebView reads them. Older external avatar paths need to be imported again.
- Per-step log and screenshot previews are scoped to their designated directories. Failure screenshots require global and per-step opt-in. They capture only the primary display before forced termination (including abort), are stored locally under `%LOCALAPPDATA%\chainpilot\screenshots`, and are kept for 14 days by default. Screenshot pixels can contain sensitive information.
- Keep Webhook credentials, configuration, logs, and screenshots private. Configured notifications send JSON summaries to the selected endpoint.

Verify release checksums against the matching release before running the executable.
