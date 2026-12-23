# Changelog

## [0.1.0] - 2026-12-23
- Initial Cloudron 10+ Community App release packaging upstream Rakazo `v0.41.0`.
- Added zero-touch Cloudron OIDC SSO integration with graceful `optionalSso` first-account password fallback.
- Added unprivileged `--read-only` root filesystem support and Cloudron PostgreSQL (`NOCREATEROLE`) migration compatibility.
- Added automatic Cloudron `SMTPS` certificate & SAN discovery so outbound mail satisfies Rakazo's strict TLS verification without disabling certificate checks.
- Added built-in `supervisor-bridge.mjs` (`127.0.0.1:7091`) and `seed-integrations.mjs` connecting Rakazo's `DockerSandboxProvider` and organization-wide MCP tools directly to **KernDesk** (Omarchy 4.6 Wayland desktops on Cloudron) and **Kernbox** (isolated QEMU/KVM Linux VMs).
