Rakazo is a self-hosted workspace for AI agents, collaborative team spaces, scheduled automations, MCP tools, and interactive Linux computers.

### Cloudron Packaging Highlights

- **Native Cloudron SSO (OIDC)**: Sign in seamlessly with your Cloudron account (or install without SSO and complete first-account password setup).
- **Managed PostgreSQL & Native Bot Email**: Pre-wired to Cloudron's PostgreSQL 16 addon (compatible with unprivileged `NOCREATEROLE` app roles), outbound SMTPS with automatic certificate verification, and a built-in Cloudron IMAP/Catch-All bot email bridge (`recvmail` or dedicated Cloudron bot domain) so every bot can receive and send emails natively on Cloudron.
- **Hardened Read-Only Container**: Runs unprivileged (`node`) on a `--read-only` root filesystem with all persistent workspace state, encrypted secrets, and user configuration stored cleanly under `/app/data` for automatic Cloudron backups.
- **Built-in KernDesk & Kernbox Computer Bridge**: Connect Rakazo agents directly to a Cloudron **KernDesk** desktop (`KERNDESK_URL` + `KERNDESK_API_TOKEN`) or a **Kernbox** VM host (`KERNBOX_URL` + `KERNBOX_API_TOKEN`) in `/app/data/config.env` for full GUI desktop automation, live screen takeover, interactive terminal access, and auto-registered organization-wide MCP tools—with zero privileged Docker-in-Docker inside Cloudron.
