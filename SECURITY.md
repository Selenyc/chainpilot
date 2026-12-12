# Security policy

## Supported releases

Security fixes are issued for the latest 1.x release. The controls below describe v1.2.0.

## Reporting a vulnerability

Use [GitHub private vulnerability reporting](https://github.com/Selenyc/chainpilot/security/advisories/new) if enabled. If private reporting is unavailable, contact the repository owner privately to arrange a disclosure channel. Share the affected version, a minimal reproduction, and the impact. Remove API tokens, personal paths, and private logs before sharing.

## Trust boundaries

- Review `setup.ps1` and the deployment module before use. Start from a trusted release or a matching source tag. Verify the ZIP against its release checksum. A matching digest checks file integrity, not the safety of the upstream code.
- Optional assistant downloads use pinned release hashes. Explicit update checks use GitHub release metadata. Review each upstream release and any self-updater before first use. Installation does not launch the assistant. Use the default per-user installation directory or another private local directory.
- Never submit passwords, tokens, full reports or unredacted configuration to an agent. The `setup-backups` directory can contain previous Webhook secrets.
- Single-step trials of supported entry points requiring elevation ask Windows for one-time consent. Check the exact executable before allowing it. An elevated program is outside the normal Job Object. Abort and timeout stop waiting for it and the user must close it manually.
- Ordinary steps and hooks execute with the permissions of the application process. Run the tray app with ordinary permissions and review every command, hook, and cleanup entry in shared configurations. Cleanup entries can match other applications in the same user's session.
- Windows requests administrator confirmation when registering or removing the wake task. The task definition uses the logged-in user's interactive token with `LeastPrivilege`. An elevated ChainPilot process skips scheduled execution, including legacy wake launches. Re-register legacy wake tasks in Settings to apply the new policy.
- The WebView avatar reader checks the requested path and the opened file handle against the configuration directory's `icons` subdirectory. Supported images are PNG, JPEG, WebP, and ICO up to 2 MB. The native picker validates and imports selected files before the WebView reads them. Older external avatar paths need to be imported again.
- Per-step log and screenshot previews are scoped to their designated directories. Failure screenshots require global and per-step opt-in. They capture only the primary display, are stored locally under `%LOCALAPPDATA%\chainpilot\screenshots`, and are kept for 14 days by default. Screenshot pixels can contain sensitive information.
- Keep Webhook credentials, configuration, logs, and screenshots private. Configured notifications send JSON summaries to the selected endpoint.

Verify release checksums against the matching release before running the executable.
