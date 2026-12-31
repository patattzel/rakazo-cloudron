# Rakazo for Cloudron

Cloudron 10+ Community App package for [Rakazo](https://github.com/elie222/rakazo) (`v0.50.0`), pre-wired for Cloudron OIDC SSO, PostgreSQL 16, outbound SMTPS mail, native Cloudron bot email addresses, `--read-only` unprivileged execution, and a built-in **KernDesk / Kernbox** Linux computer & MCP bridge.

## Install on Cloudron 10+

Paste the version catalog URL in **Cloudron Dashboard → App Store → Add Community App**:

```text
https://raw.githubusercontent.com/patattzel/rakazo-cloudron/main/CloudronVersions.json
```

Or install with the Cloudron CLI:

```sh
cloudron install --versions-url https://raw.githubusercontent.com/patattzel/rakazo-cloudron/main/CloudronVersions.json
```

## Configuration (`/app/data/config.env`)

All persistent configuration lives in `/app/data/config.env` (editable via Cloudron's File Manager; backed up automatically with the app). Restart the app after saving changes.

### Admin / Deployment Owner Access

```ini
RAKAZO_ADMIN_EMAILS=alice@example.com,bob@example.com
```

### Native Cloudron Bot Email Addresses (Inbound & Outbound)

Give each Rakazo bot its own address (for example `scout@bots.example.com`) using Cloudron's built-in mail server—no external relay required. The container ships a built-in IMAP-to-Rakazo bridge (`bridge/bot-email-bridge.mjs`) supporting real-time IMAP `IDLE` + fallback polling while preserving raw RFC 5322 bytes for Rakazo's DKIM verification.

1. **Dedicated Cloudron Bot Domain / Subdomain with Catch-All (recommended):**
   - In **Cloudron Dashboard → Email**, enable incoming mail for a dedicated domain or subdomain (e.g. `bots.example.com`), create a mailbox (e.g. `catchall@bots.example.com`), and set it as the domain's **Catch-all address**.
   - Add to `/app/data/config.env` and restart the app:
     ```ini
     BOT_EMAIL_DOMAIN=bots.example.com
     BOT_EMAIL_IMAP_USER=catchall@bots.example.com
     BOT_EMAIL_IMAP_PASSWORD=your-mailbox-password
     ```
   - IMAP host/port and `INBOUND_EMAIL_SECRET` resolve automatically against Cloudron's internal mail container (`mail:9993`).

2. **Zero-Config Cloudron `recvmail` Addon:**
   - Assign a Catch-All mailbox to Rakazo under **Cloudron App → Email → Incoming**, then enable it in `/app/data/config.env`:
     ```ini
     BOT_EMAIL_ENABLED=true
     ```
   - Optional: for single-domain setups without a Catch-All, set `BOT_EMAIL_SUBADDRESS_PREFIX=rakazo.app` so Cloudron subaddresses (`rakazo.app+<bot>@example.com`) route directly to `<bot>`.

3. **Optional Outbound Bot Mail (lets bots send & reply from `<bot>@bots.example.com`):**
   - **Recommended:** Create a Cloudron **SMTP Relay Token** under **Email → `bots.example.com` → SMTP Relay** and add:
     ```ini
     BOT_EMAIL_SMTP_RELAY_TOKEN=your_cloudron_relay_token
     ```
   - Or enable **Skip FROM address validation** on the Catch-All mailbox and set `BOT_EMAIL_SMTP_USE_IMAP_CREDENTIALS=true` (or `BOT_EMAIL_USE_CLOUDRON_SENDMAIL=true` for the app's `sendmail` mailbox).
   - Outbound SMTPS certificate & SAN pinning is handled automatically.

4. **Optional Tuning (`config.env`):**
   - `BOT_EMAIL_MODE=auto|imap|webhook|off` (default `auto`; set `webhook` or provide `INBOUND_EMAIL_DOMAIN` + `INBOUND_EMAIL_SECRET` without IMAP credentials to use Cloudflare Email Routing or external Postfix instead)
   - `BOT_EMAIL_IMAP_PROCESSED_ACTION=seen|archive|delete` (default `seen`; `archive` auto-creates and moves to `BOT_EMAIL_IMAP_ARCHIVE_MAILBOX`, default `Processed`)
   - `BOT_EMAIL_IMAP_POLL_INTERVAL_MS=15000`, `BOT_EMAIL_IMAP_MAILBOX=INBOX`, `BOT_EMAIL_IMAP_IGNORE_ADDRESSES=...`

### Connecting Linux Computers (`KernDesk` or `Kernbox`)

Cloudron restricts nested Docker-in-Docker inside app containers. Instead, `rakazo-cloudron` ships a built-in local `DockerSandboxProvider` bridge (`127.0.0.1:7091`) and organization-wide MCP auto-registrar supporting two companion backends:

1. **[KernDesk](https://github.com/patattzel/kerndesk)** — shared, workspace-isolated Omarchy 4.6 Wayland desktop running right alongside Rakazo on the same Cloudron:
   ```ini
   KERNDESK_URL=https://desk.example.com
   KERNDESK_API_TOKEN=kdk_...
   RAKAZO_COMPUTER_BACKEND=auto
   ```
   Each Rakazo bot receives an isolated `~/Workspaces/<bot-slug>` directory via `X-Kerndesk-Workspace` plus live GUI observation, mouse/keyboard control, interactive HTML5 screen takeover, PTY terminal takeover, and auto-registered `KernDesk` MCP tools.

2. **Kernbox** — per-bot isolated QEMU/KVM Linux desktop VMs running on a dedicated Linux/Proxmox host:
   ```ini
   KERNBOX_URL=https://kernbox.example.com
   KERNBOX_API_TOKEN=kbx_...
   KERNBOX_DISTRO=debian
   KERNBOX_MEMORY_MIB=2048
   KERNBOX_CPUS=2
   ```

Set `RAKAZO_COMPUTER_BACKEND=kerndesk`, `kernbox`, `none`, or `auto` (default: `auto`, preferring `kerndesk` when both are set). You may also leave both unset to run Rakazo in pure chat/API/MCP mode (`SANDBOX_PROVIDER=none`) or configure any upstream remote provider (`SANDBOX_PROVIDER=e2b|daytona|incus|boat`).

## Architecture inside the Container

- **Root filesystem**: Read-only (`--read-only`), `/run` and `/tmp` mounted on `tmpfs`, persistent state in `/app/data`.
- **Processes** (supervised under `tini` as unprivileged `node`):
  - `supervisor-bridge.mjs` (`127.0.0.1:7091`, started automatically when `KERNDESK_URL` or `KERNBOX_URL` is configured)
  - `seed-integrations.mjs` (idempotently seals & registers organization-wide `KernDesk` / `Kernbox` MCP servers in PostgreSQL)
  - `bot-email-bridge.mjs` (started automatically when Cloudron/IMAP bot email is enabled; watches IMAP via `IDLE` + polling and relays raw RFC 5322 messages locally to `@rakazo/api`)
  - `@rakazo/api` (`127.0.0.1:3100`)
  - `@rakazo/worker` (background job runner & reconciler)
  - `@rakazo/web` (`0.0.0.0:3000`, Vite preview reverse-proxying `/api`, `/rpc`, `/health`, WebSockets, and `/novnc/session/*` with database/encryption/mail secrets scrubbed from its environment)

## Local Verification

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run cloudron:verify
docker build -t rakazo-cloudron:test .
```
