Rakazo is ready!

### Signing In

- **With Cloudron SSO (default)**: Click **Continue with Cloudron** on the sign-in screen. To grant deployment-owner/admin privileges to specific users, add their email addresses to `RAKAZO_ADMIN_EMAILS` in `/app/data/config.env` using Cloudron's File Manager and restart the app.
- **Without Cloudron SSO**: Open the app URL to complete first-account setup with your email and password.

### Connecting AI Models & Linux Computers (`/app/data/config.env`)

Open the Cloudron **File Manager** and edit `/app/data/config.env`, then restart the app:

1. **AI Providers**: Configure model API keys directly in Rakazo's web UI (**Settings → Models**) or set `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, or `ANTHROPIC_API_KEY` in `/app/data/config.env`.
2. **KernDesk Desktop Computers (Cloudron-to-Cloudron)**:
   ```ini
   KERNDESK_URL=https://desk.example.com
   KERNDESK_API_TOKEN=kdk_your_personal_api_token
   ```
3. **Kernbox Isolated VM Computers (Proxmox / Linux KVM host)**:
   ```ini
   KERNBOX_URL=https://kernbox.example.com
   KERNBOX_API_TOKEN=kbx_your_api_token
   ```
4. **Native Cloudron Bot Email Addresses (Inbound & Outbound)**:
   - Create a Catch-All mailbox on a dedicated Cloudron bot domain/subdomain (e.g. `bots.example.com`), then add:
     ```ini
     BOT_EMAIL_DOMAIN=bots.example.com
     BOT_EMAIL_IMAP_USER=catchall@bots.example.com
     BOT_EMAIL_IMAP_PASSWORD=your-mailbox-password
     # Optional outbound sending (Cloudron Email -> bots.example.com -> SMTP Relay):
     BOT_EMAIL_SMTP_RELAY_TOKEN=your_cloudron_relay_token
     ```
   - Or assign a Catch-All mailbox via **Cloudron App → Email → Incoming** (`recvmail`) and simply set `BOT_EMAIL_ENABLED=true`.

When `KERNDESK_URL` or `KERNBOX_URL` is configured, Rakazo automatically enables its built-in computer supervisor bridge (live screen viewer, GUI actions, shell & file tools, and interactive terminal takeover) and registers the corresponding MCP server across your organization.
