#!/usr/bin/env bash
set -euo pipefail

# ---------------------------------------------------------------------------
# Phase 1 (root): create writable dirs, initialize persistent secrets & config,
# fix ownership, and drop privileges permanently to unprivileged node:node.
# ---------------------------------------------------------------------------
if [[ "${1:-}" != "--unprivileged" && "$(id -u)" -eq 0 ]]; then
  mkdir -p \
    /app/data/homes \
    /app/data/asset-archive \
    /app/data/email-copy \
    /run/rakazo/vite-temp \
    /tmp/rakazo-home \
    /tmp/rakazo-cache

  SECRETS_FILE="/app/data/.secrets"
  if [[ ! -f "${SECRETS_FILE}" ]]; then
    umask 077
    cat > "${SECRETS_FILE}" <<EOF
# Auto-generated persistent cryptographic secrets for Rakazo on Cloudron.
# Do NOT delete or rotate ENCRYPTION_KEY once secrets are stored in PostgreSQL.
ENCRYPTION_KEY=$(openssl rand -hex 32)
BETTER_AUTH_SECRET=$(openssl rand -hex 32)
SCREEN_PROXY_SECRET=$(openssl rand -hex 32)
SANDBOX_SUPERVISOR_TOKEN=$(openssl rand -hex 32)
MEETING_SIGNING_KEY=$(openssl rand -hex 32)
EOF
  else
    umask 077
    for key in ENCRYPTION_KEY BETTER_AUTH_SECRET SCREEN_PROXY_SECRET SANDBOX_SUPERVISOR_TOKEN MEETING_SIGNING_KEY; do
      if ! grep -qE "^${key}=" "${SECRETS_FILE}"; then
        echo "${key}=$(openssl rand -hex 32)" >> "${SECRETS_FILE}"
      fi
    done
  fi
  chmod 0600 "${SECRETS_FILE}"

  CONFIG_FILE="/app/data/config.env"
  if [[ ! -f "${CONFIG_FILE}" ]]; then
    umask 077
    cat > "${CONFIG_FILE}" <<'EOF'
# Rakazo Cloudron persistent configuration (/app/data/config.env)
# Edit via Cloudron File Manager and restart the app to apply changes.

# Comma-separated emails granted deployment-owner / admin access:
# RAKAZO_ADMIN_EMAILS=admin@example.com

# Optional AI model provider keys (can also be configured in Rakazo Web UI):
# OPENROUTER_API_KEY=
# OPENAI_API_KEY=
# ANTHROPIC_API_KEY=

# Companion Cloudron KernDesk desktop integration (shared Omarchy 4.6 Wayland desktop
# with per-bot ~/Workspaces/<bot-slug> isolation, live screen/terminal takeover, and MCP):
# KERNDESK_URL=https://desk.example.com
# KERNDESK_API_TOKEN=kdk_...

# Companion Kernbox isolated Linux VM integration (per-bot QEMU/KVM desktop VMs + MCP):
# KERNBOX_URL=https://kernbox.example.com
# KERNBOX_API_TOKEN=kbx_...
# KERNBOX_DISTRO=debian
# KERNBOX_MEMORY_MIB=2048
# KERNBOX_CPUS=2

# Computer backend selector: auto | kerndesk | kernbox | none
# RAKAZO_COMPUTER_BACKEND=auto
EOF
    chmod 0600 "${CONFIG_FILE}"
  fi

  chown -R node:node /app/data /run/rakazo /tmp/rakazo-home /tmp/rakazo-cache
  exec gosu node:node "$0" --unprivileged "$@"
fi

if [[ "${1:-}" == "--unprivileged" ]]; then
  shift
fi

# ---------------------------------------------------------------------------
# Phase 2 (unprivileged node:node): map Cloudron environment, start companion
# computer bridge + MCP reconciler, migrate PostgreSQL, and supervise Rakazo.
# ---------------------------------------------------------------------------
mkdir -p \
  /app/data/homes \
  /app/data/asset-archive \
  /app/data/email-copy \
  /run/rakazo/vite-temp \
  /tmp/rakazo-home \
  /tmp/rakazo-cache

export NODE_ENV=production
export DATA_DIR=/app/data
export EMAIL_COPY_DIR=/app/data/email-copy
export HOME=/tmp/rakazo-home
export XDG_CACHE_HOME=/tmp/rakazo-cache
export npm_config_cache=/tmp/rakazo-cache/npm

if [[ -f /app/data/.secrets ]]; then
  set -a
  # shellcheck disable=SC1091
  source /app/data/.secrets
  set +a
fi

if [[ -f /app/data/config.env ]]; then
  set -a
  # shellcheck disable=SC1091
  source /app/data/config.env
  set +a
fi

# 1. PostgreSQL addon mapping
if [[ -z "${DATABASE_URL:-}" ]]; then
  if [[ -n "${CLOUDRON_POSTGRESQL_URL:-}" ]]; then
    export DATABASE_URL="${CLOUDRON_POSTGRESQL_URL}"
  elif [[ -n "${CLOUDRON_POSTGRESQL_HOST:-}" ]]; then
    DATABASE_URL="$(node -e '
      const u = new URL("postgresql://localhost");
      u.username = process.env.CLOUDRON_POSTGRESQL_USERNAME || "";
      u.password = process.env.CLOUDRON_POSTGRESQL_PASSWORD || "";
      u.hostname = process.env.CLOUDRON_POSTGRESQL_HOST || "postgresql";
      u.port = process.env.CLOUDRON_POSTGRESQL_PORT || "5432";
      u.pathname = "/" + (process.env.CLOUDRON_POSTGRESQL_DATABASE || "postgres");
      process.stdout.write(u.toString());
    ')"
    export DATABASE_URL
  fi
fi

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "[rakazo-cloudron] ERROR: DATABASE_URL / CLOUDRON_POSTGRESQL_URL is required." >&2
  exit 1
fi

# 2. Origin, ports, and Vite allowedHosts mapping (including container IP for Cloudron health checks)
export WEB_PORT="${WEB_PORT:-3000}"
export API_PORT="${API_PORT:-3100}"
export API_PROXY_TARGET="${API_PROXY_TARGET:-http://127.0.0.1:${API_PORT}}"

if [[ -n "${CLOUDRON_APP_ORIGIN:-}" ]]; then
  export WEB_ORIGIN="${WEB_ORIGIN:-${CLOUDRON_APP_ORIGIN%/}}"
  export BETTER_AUTH_URL="${BETTER_AUTH_URL:-${WEB_ORIGIN}}"
  export RAKAZO_HOST="${RAKAZO_HOST:-${CLOUDRON_APP_DOMAIN:-localhost}}"
else
  export WEB_ORIGIN="${WEB_ORIGIN:-http://127.0.0.1:${WEB_PORT}}"
  export BETTER_AUTH_URL="${BETTER_AUTH_URL:-${WEB_ORIGIN}}"
  export RAKAZO_HOST="${RAKAZO_HOST:-127.0.0.1}"
fi

CONTAINER_IPS="$(hostname -I 2>/dev/null | tr ' ' ',' | sed 's/,$//' || true)"
CONTAINER_HOST="$(hostname 2>/dev/null || true)"
EXTRA_HOSTS="localhost,127.0.0.1"
[[ -n "${CLOUDRON_APP_DOMAIN:-}" ]] && EXTRA_HOSTS="${EXTRA_HOSTS},${CLOUDRON_APP_DOMAIN}"
[[ -n "${CLOUDRON_ALIAS_DOMAINS:-}" ]] && EXTRA_HOSTS="${EXTRA_HOSTS},${CLOUDRON_ALIAS_DOMAINS}"
[[ -n "${CONTAINER_HOST}" ]] && EXTRA_HOSTS="${EXTRA_HOSTS},${CONTAINER_HOST}"
[[ -n "${CONTAINER_IPS}" ]] && EXTRA_HOSTS="${EXTRA_HOSTS},${CONTAINER_IPS}"
if [[ -n "${RAKAZO_ALLOWED_HOSTS:-}" ]]; then
  export RAKAZO_ALLOWED_HOSTS="${RAKAZO_ALLOWED_HOSTS},${EXTRA_HOSTS}"
else
  export RAKAZO_ALLOWED_HOSTS="${EXTRA_HOSTS}"
fi

# 3. Cloudron OIDC SSO vs standalone password first-account mode (optionalSso: true)
if [[ -z "${OIDC_ISSUER:-}" && -n "${CLOUDRON_OIDC_ISSUER:-}" && -n "${CLOUDRON_OIDC_CLIENT_ID:-}" && -n "${CLOUDRON_OIDC_CLIENT_SECRET:-}" ]]; then
  export OIDC_ISSUER="${CLOUDRON_OIDC_ISSUER}"
  export OIDC_CLIENT_ID="${CLOUDRON_OIDC_CLIENT_ID}"
  export OIDC_CLIENT_SECRET="${CLOUDRON_OIDC_CLIENT_SECRET}"
  export OIDC_NAME="${OIDC_NAME:-${CLOUDRON_OIDC_PROVIDER_NAME:-Cloudron}}"
  export OIDC_ALLOW_SIGNUP_BYPASS="${OIDC_ALLOW_SIGNUP_BYPASS:-true}"
  export SIGNUPS_ENABLED="${SIGNUPS_ENABLED:-true}"
  export AUTH_PASSWORD_ENABLED="${AUTH_PASSWORD_ENABLED:-false}"
  export RAKAZO_FIRST_ACCOUNT_SETUP="false"
elif [[ -z "${OIDC_ISSUER:-}" ]]; then
  export AUTH_PASSWORD_ENABLED="${AUTH_PASSWORD_ENABLED:-true}"
  export SIGNUPS_ENABLED="${SIGNUPS_ENABLED:-false}"
  if [[ "${AUTH_PASSWORD_ENABLED}" == "true" && "${SIGNUPS_ENABLED}" == "false" ]]; then
    export RAKAZO_FIRST_ACCOUNT_SETUP="${RAKAZO_FIRST_ACCOUNT_SETUP:-true}"
  else
    export RAKAZO_FIRST_ACCOUNT_SETUP="false"
  fi
fi

# 4. Cloudron outbound SMTPS (port 2465) certificate & SAN pinning
if [[ -z "${SMTP_URL:-}" && -n "${CLOUDRON_MAIL_SMTP_SERVER:-}" && -n "${CLOUDRON_MAIL_SMTPS_PORT:-}" ]]; then
  SMTP_CERT_FILE="/run/rakazo/smtp-cert.pem"
  if timeout 5 openssl s_client \
    -connect "${CLOUDRON_MAIL_SMTP_SERVER}:${CLOUDRON_MAIL_SMTPS_PORT}" \
    -showcerts </dev/null 2>/dev/null \
    | awk '/-----BEGIN CERTIFICATE-----/,/-----END CERTIFICATE-----/' > "${SMTP_CERT_FILE}" \
    && [[ -s "${SMTP_CERT_FILE}" ]]; then
    SMTP_URL="$(node -e '
      const fs = require("node:fs");
      const { X509Certificate } = require("node:crypto");
      const pem = fs.readFileSync(process.argv[1], "utf8");
      const firstCert = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/)?.[0];
      let servername = "";
      if (firstCert) {
        const x509 = new X509Certificate(firstCert);
        const san = x509.subjectAltName || "";
        const dnsMatch = san.match(/DNS:([^,\s]+)/);
        if (dnsMatch) {
          servername = dnsMatch[1];
        } else {
          const cnMatch = (x509.subject || "").match(/CN=([^\n/]+)/);
          if (cnMatch) servername = cnMatch[1].trim();
        }
      }
      if (servername.startsWith("*.")) {
        servername = "mail." + servername.slice(2);
      }
      const u = new URL("smtps://localhost");
      u.username = process.env.CLOUDRON_MAIL_SMTP_USERNAME || "";
      u.password = process.env.CLOUDRON_MAIL_SMTP_PASSWORD || "";
      u.hostname = process.env.CLOUDRON_MAIL_SMTP_SERVER;
      u.port = process.env.CLOUDRON_MAIL_SMTPS_PORT;
      if (servername) {
        u.searchParams.set("tls.servername", servername);
      }
      process.stdout.write(u.toString());
    ' "${SMTP_CERT_FILE}")"
    export SMTP_URL
    export EMAIL_PROVIDER="${EMAIL_PROVIDER:-smtp}"
    if [[ -z "${EMAIL_FROM:-}" && -n "${CLOUDRON_MAIL_FROM:-}" ]]; then
      if [[ -n "${CLOUDRON_MAIL_FROM_DISPLAY_NAME:-}" ]]; then
        export EMAIL_FROM="${CLOUDRON_MAIL_FROM_DISPLAY_NAME} <${CLOUDRON_MAIL_FROM}>"
      else
        export EMAIL_FROM="${CLOUDRON_MAIL_FROM}"
      fi
    fi
    if [[ -n "${NODE_EXTRA_CA_CERTS:-}" ]]; then
      cat "${NODE_EXTRA_CA_CERTS}" >> "${SMTP_CERT_FILE}" || true
    fi
    export NODE_EXTRA_CA_CERTS="${SMTP_CERT_FILE}"
    echo "[rakazo-cloudron] Configured outbound Cloudron SMTPS (${CLOUDRON_MAIL_SMTP_SERVER}:${CLOUDRON_MAIL_SMTPS_PORT})."
  else
    echo "[rakazo-cloudron] WARNING: Could not extract TLS certificate from ${CLOUDRON_MAIL_SMTP_SERVER}:${CLOUDRON_MAIL_SMTPS_PORT}; outbound email disabled." >&2
  fi
fi

# 5. Companion KernDesk / Kernbox computer bridge & private MCP allowance
HAS_COMPANION_INTEGRATION="false"
if { [[ -n "${KERNDESK_URL:-}" && -n "${KERNDESK_API_TOKEN:-}" ]] || [[ -n "${KERNBOX_URL:-}" && -n "${KERNBOX_API_TOKEN:-}" ]]; }; then
  HAS_COMPANION_INTEGRATION="true"
  export MCP_ALLOW_PRIVATE_ENDPOINT="${MCP_ALLOW_PRIVATE_ENDPOINT:-true}"
fi

RESOLVED_BRIDGE_BACKEND="$(node --input-type=module -e '
  import { resolveBackendConfig } from "/app/cloudron/bridge/supervisor-bridge.mjs";
  try {
    console.log(resolveBackendConfig(process.env).backend);
  } catch (err) {
    console.error("[rakazo-cloudron] ERROR:", err.message);
    process.exit(1);
  }
')"

PIDS=()
cleanup() {
  trap - SIGTERM SIGINT
  echo "[rakazo-cloudron] Shutting down services..."
  for pid in "${PIDS[@]}"; do
    if kill -0 "${pid}" 2>/dev/null; then
      kill -TERM "${pid}" 2>/dev/null || true
    fi
  done
  wait || true
}
trap cleanup SIGTERM SIGINT

if [[ "${RESOLVED_BRIDGE_BACKEND}" != "none" && ( -z "${SANDBOX_PROVIDER:-}" || "${SANDBOX_PROVIDER}" == "docker" ) ]]; then
  export SANDBOX_PROVIDER="docker"
  export SANDBOX_SUPERVISOR_HOST="127.0.0.1"
  export SANDBOX_SUPERVISOR_PORT="${SANDBOX_SUPERVISOR_PORT:-7091}"
  export SANDBOX_SUPERVISOR_URL="http://127.0.0.1:${SANDBOX_SUPERVISOR_PORT}"

  echo "[rakazo-cloudron] Starting KernDesk/Kernbox supervisor bridge (backend=${RESOLVED_BRIDGE_BACKEND}) on ${SANDBOX_SUPERVISOR_URL}..."
  node /app/cloudron/bridge/supervisor-bridge.mjs &
  BRIDGE_PID=$!
  PIDS+=("${BRIDGE_PID}")

  BRIDGE_READY=0
  for _ in $(seq 1 30); do
    if ! kill -0 "${BRIDGE_PID}" 2>/dev/null; then
      echo "[rakazo-cloudron] ERROR: supervisor-bridge exited unexpectedly." >&2
      exit 1
    fi
    if curl -fsS "${SANDBOX_SUPERVISOR_URL}/health" >/dev/null 2>&1; then
      BRIDGE_READY=1
      break
    fi
    sleep 0.5
  done
  if [[ "${BRIDGE_READY}" -ne 1 ]]; then
    echo "[rakazo-cloudron] ERROR: supervisor-bridge failed readiness check on ${SANDBOX_SUPERVISOR_URL}/health." >&2
    exit 1
  fi
else
  export SANDBOX_PROVIDER="${SANDBOX_PROVIDER:-none}"
fi

# 6. Run PostgreSQL migrations
echo "[rakazo-cloudron] Running database migrations..."
(
  cd /app/apps/api
  node --enable-source-maps dist/cli/migrate-database.js
)

# 7. Start organization-wide MCP auto-registrar if KernDesk or Kernbox is configured
if [[ "${HAS_COMPANION_INTEGRATION}" == "true" ]]; then
  node /app/cloudron/bridge/seed-integrations.mjs --watch &
  SEED_PID=$!
  PIDS+=("${SEED_PID}")
fi

# 8. Start Rakazo API and background Worker (scrubbing companion tokens that only bridge/seeder need)
echo "[rakazo-cloudron] Starting @rakazo/api on 127.0.0.1:${API_PORT}..."
(
  cd /app/apps/api
  exec env \
    -u KERNDESK_API_TOKEN \
    -u KERNBOX_API_TOKEN \
    -u CLOUDRON_POSTGRESQL_PASSWORD \
    -u CLOUDRON_OIDC_CLIENT_SECRET \
    -u CLOUDRON_MAIL_SMTP_PASSWORD \
    node --enable-source-maps dist/index.js
) &
API_PID=$!
PIDS+=("${API_PID}")

echo "[rakazo-cloudron] Starting @rakazo/worker..."
(
  cd /app/apps/worker
  exec env \
    -u KERNDESK_API_TOKEN \
    -u KERNBOX_API_TOKEN \
    -u CLOUDRON_POSTGRESQL_PASSWORD \
    -u CLOUDRON_OIDC_CLIENT_SECRET \
    -u CLOUDRON_MAIL_SMTP_PASSWORD \
    node --enable-source-maps --max-semi-space-size=64 dist/index.js
) &
WORKER_PID=$!
PIDS+=("${WORKER_PID}")

# Wait for @rakazo/api /health before exposing web listener on :3000
API_READY=0
for _ in $(seq 1 60); do
  if ! kill -0 "${API_PID}" 2>/dev/null; then
    echo "[rakazo-cloudron] ERROR: @rakazo/api exited during startup." >&2
    wait "${API_PID}" || exit 1
  fi
  if curl -fsS "http://127.0.0.1:${API_PORT}/health" >/dev/null 2>&1; then
    API_READY=1
    break
  fi
  sleep 1
done

if [[ "${API_READY}" -ne 1 ]]; then
  echo "[rakazo-cloudron] ERROR: @rakazo/api did not become healthy on 127.0.0.1:${API_PORT}/health within 60s." >&2
  exit 1
fi

# 9. Start @rakazo/web preview server on 0.0.0.0:3000 with sensitive secrets scrubbed
echo "[rakazo-cloudron] Starting @rakazo/web on 0.0.0.0:${WEB_PORT}..."
(
  cd /app/apps/web
  exec env \
    -u DATABASE_URL \
    -u REALTIME_DATABASE_URL \
    -u ENCRYPTION_KEY \
    -u ENCRYPTION_MASTER_KEYS \
    -u BETTER_AUTH_SECRET \
    -u SANDBOX_SUPERVISOR_TOKEN \
    -u MEETING_SIGNING_KEY \
    -u OIDC_CLIENT_SECRET \
    -u SMTP_URL \
    -u BOT_EMAIL_SMTP_URL \
    -u KERNDESK_API_TOKEN \
    -u KERNBOX_API_TOKEN \
    -u OPENROUTER_API_KEY \
    -u OPENAI_API_KEY \
    -u ANTHROPIC_API_KEY \
    -u CLOUDRON_POSTGRESQL_URL \
    -u CLOUDRON_POSTGRESQL_PASSWORD \
    -u CLOUDRON_OIDC_CLIENT_SECRET \
    -u CLOUDRON_MAIL_SMTP_PASSWORD \
    RAYON_NUM_THREADS=4 \
    ./node_modules/.bin/vite preview --host 0.0.0.0 --port "${WEB_PORT}"
) &
WEB_PID=$!
PIDS+=("${WEB_PID}")

# Exit immediately if any supervised process terminates so Cloudron restarts cleanly
wait -n "${PIDS[@]}"
EXIT_CODE=$?
echo "[rakazo-cloudron] A supervised service exited with status ${EXIT_CODE}; terminating container." >&2
cleanup
exit "${EXIT_CODE}"
