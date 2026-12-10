# Security policy

## Supported releases

Security fixes are issued for the latest 1.x release.

## Reporting a vulnerability

Use [GitHub private vulnerability reporting](https://github.com/Selenyc/chainpilot/security/advisories/new) if enabled. If private reporting is unavailable, contact the repository owner privately to arrange a disclosure channel. Share the affected version, a minimal reproduction, and the impact. Remove API tokens, personal paths, and private logs before sharing.

## Trust boundaries

Steps and hooks execute with your Windows account's normal permissions. Review shared configurations before importing them. Treat the configuration directory as sensitive when it contains Webhook credentials. Process names in a cleanup list can match other applications in your Windows session.

Verify release checksums against the matching release before running the executable.
