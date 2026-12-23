# Rakazo for Cloudron

Cloudron 10+ Community App package for [Rakazo](https://github.com/elie222/rakazo) (`v0.41.0`), pre-wired for Cloudron OIDC SSO, PostgreSQL 16, outbound SMTPS mail, `--read-only` unprivileged execution, and a built-in **KernDesk / Kernbox** Linux computer & MCP bridge.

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
  - `@rakazo/api` (`127.0.0.1:3100`)
  - `@rakazo/worker` (background job runner & reconciler)
  - `@rakazo/web` (`0.0.0.0:3000`, Vite preview reverse-proxying `/api`, `/rpc`, `/health`, WebSockets, and `/novnc/session/*` with database/encryption secrets scrubbed from its environment)

## Local Verification

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run cloudron:verify
docker build -t rakazo-cloudron:test .
```
