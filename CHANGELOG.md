# Changelog

## [0.3.0] - 2026-12-31
- Upgraded upstream Rakazo from `v0.41.0` to `v0.50.0` (9 upstream releases including bot email recipient approvals enabled by default, editable `To`/`Cc`/`Bcc` email approval cards, SMTP OAuth 2.0 support, full shell-parser approval hardening, MCP sign-in revocation, Space events, unified routine triggers, Claude Opus/Sonnet 5.6 & GPT-6.3 Astra model support, 250 MiB default upload limit, DB deadlock fixes, and faster startup/shutdown).
- Ensured `/run/ingress` is initialized on Cloudron's tmpfs `/run` alongside `/run/rakazo`.

## [0.2.0] - 2026-12-31
- Added native Cloudron bot email support via built-in `bridge/bot-email-bridge.mjs` (IMAP `IDLE` + fallback polling) and Cloudron `recvmail` addon integration in `CloudronManifest.json`.
- Supports both zero-config Cloudron `recvmail` (`BOT_EMAIL_ENABLED=true`) and dedicated Cloudron Catch-All bot domains/subdomains (`BOT_EMAIL_DOMAIN`, `BOT_EMAIL_IMAP_USER`, `BOT_EMAIL_IMAP_PASSWORD`) with automatic internal Cloudron IMAP (`mail:9993`) discovery, raw RFC 5322 DKIM preservation, multi-bot `To`/`Cc`/BCC/`Received-for` extraction, optional subaddress routing, and configurable processed actions (`seen`, `archive`, `delete`).
- Added native Cloudron outbound bot SMTPS configuration (`BOT_EMAIL_SMTP_RELAY_TOKEN`, `BOT_EMAIL_SMTP_USE_IMAP_CREDENTIALS=true`, `BOT_EMAIL_USE_CLOUDRON_SENDMAIL=true`, or custom `BOT_EMAIL_SMTP_URL`) with automatic SMTPS certificate and SAN pinning.
- Hardened secret isolation across `@rakazo/api`, `@rakazo/worker`, `@rakazo/web`, and `bot-email-bridge.mjs` (including scrubbing `INBOUND_EMAIL_SECRET` and mail passwords from unprivileged processes).

## [0.1.0] - 2026-12-23
- Initial Cloudron 10+ Community App release packaging upstream Rakazo `v0.41.0`.
- Added zero-touch Cloudron OIDC SSO integration with graceful `optionalSso` first-account password fallback.
- Added unprivileged `--read-only` root filesystem support and Cloudron PostgreSQL (`NOCREATEROLE`) migration compatibility.
- Added automatic Cloudron `SMTPS` certificate & SAN discovery so outbound mail satisfies Rakazo's strict TLS verification without disabling certificate checks.
- Added built-in `supervisor-bridge.mjs` (`127.0.0.1:7091`) and `seed-integrations.mjs` connecting Rakazo's `DockerSandboxProvider` and organization-wide MCP tools directly to **KernDesk** (Omarchy 4.6 Wayland desktops on Cloudron) and **Kernbox** (isolated QEMU/KVM Linux VMs).
