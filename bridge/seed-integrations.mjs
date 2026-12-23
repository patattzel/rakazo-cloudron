import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION_PREFIX = "v2:";
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const SCRYPT_OPTIONS = { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function deriveKey(secret, salt) {
  return new Promise((resolveKey, rejectKey) => {
    scrypt(secret, salt, 32, SCRYPT_OPTIONS, (err, key) => {
      if (err) rejectKey(err);
      else resolveKey(key);
    });
  });
}

export async function sealSecretV2(plaintext, recordId, encryptionKey) {
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = await deriveKey(encryptionKey, salt);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(recordId));
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${VERSION_PREFIX}${Buffer.concat([salt, iv, tag, enc]).toString("base64")}`;
}

export async function openSecretV2(ciphertext, recordId, encryptionKey) {
  if (!ciphertext || !ciphertext.startsWith(VERSION_PREFIX)) {
    throw new Error("Unsupported secret ciphertext version");
  }
  const buf = Buffer.from(ciphertext.slice(VERSION_PREFIX.length), "base64");
  if (buf.length < SALT_BYTES + IV_BYTES + TAG_BYTES) {
    throw new Error("Encrypted secret is malformed");
  }
  const salt = buf.subarray(0, SALT_BYTES);
  const iv = buf.subarray(SALT_BYTES, SALT_BYTES + IV_BYTES);
  const tag = buf.subarray(SALT_BYTES + IV_BYTES, SALT_BYTES + IV_BYTES + TAG_BYTES);
  const enc = buf.subarray(SALT_BYTES + IV_BYTES + TAG_BYTES);
  const key = await deriveKey(encryptionKey, salt);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(recordId));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
}

function loadPg() {
  for (const anchor of ["/app/packages/db/package.json", import.meta.url]) {
    try {
      const req = createRequire(anchor);
      return req("pg");
    } catch {
      // Try next resolution anchor
    }
  }
  throw new Error("Unable to resolve 'pg' module");
}

export function configuredMcpIntegrations(env = process.env) {
  const list = [];
  const kerndeskUrl = env.KERNDESK_URL?.trim();
  const kerndeskToken = env.KERNDESK_API_TOKEN?.trim();
  if (kerndeskUrl && kerndeskToken) {
    list.push({
      slug: "kerndesk",
      name: "KernDesk",
      description: "Cloudron Omarchy 4.6 Wayland desktop workspace & browser automation",
      endpoint: `${kerndeskUrl.replace(/\/+$/, "")}/mcp`,
      token: kerndeskToken,
    });
  }

  const kernboxUrl = env.KERNBOX_URL?.trim();
  const kernboxToken = env.KERNBOX_API_TOKEN?.trim();
  if (kernboxUrl && kernboxToken) {
    list.push({
      slug: "kernbox",
      name: "Kernbox",
      description: "Isolated QEMU/KVM Linux VM desktop & shell orchestration",
      endpoint: `${kernboxUrl.replace(/\/+$/, "")}/mcp`,
      token: kernboxToken,
    });
  }

  return list;
}

export function buildMcpCredentialPayload(token) {
  return JSON.stringify({
    env: {},
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
}

export async function reconcileOrganizationMcpServers({
  client,
  encryptionKey,
  integrations,
}) {
  if (!integrations.length) return { organizations: 0, created: 0, updated: 0 };

  const orgRes = await client.query('SELECT "id" FROM "organization"');
  let created = 0;
  let updated = 0;

  for (const org of orgRes.rows) {
    const orgId = org.id;
    for (const item of integrations) {
      const expectedPayload = buildMcpCredentialPayload(item.token);
      const existingRes = await client.query(
        'SELECT m."id", m."endpoint", m."secretId", s."ciphertext" FROM "mcp_servers" m LEFT JOIN "secrets" s ON s."id" = m."secretId" WHERE m."organizationId" = $1 AND m."slug" = $2 LIMIT 1',
        [orgId, item.slug],
      );

      if (existingRes.rowCount === 0) {
        const secretId = randomBytes(12).toString("hex");
        const serverId = randomBytes(12).toString("hex");
        const ciphertext = await sealSecretV2(expectedPayload, secretId, encryptionKey);

        await client.query("BEGIN");
        try {
          await client.query(
            'INSERT INTO "secrets" ("id", "userId", "organizationId", "spaceId", "kind", "ciphertext", "createdAt") VALUES ($1, NULL, $2, NULL, \'mcp\', $3, NOW())',
            [secretId, orgId, ciphertext],
          );
          await client.query(
            `INSERT INTO "mcp_servers" (
              "id", "spaceId", "userId", "inventoryOrganizationId", "organizationId",
              "slug", "name", "description", "transport", "endpoint",
              "args", "hasArgs", "env", "files", "headers", "secretId",
              "enabled", "verbatimResults", "revision", "healthStatus",
              "createdAt", "updatedAt", "organizationWide", "allSpaces", "allBots"
            ) VALUES (
              $1, NULL, NULL, $2, $2,
              $3, $4, $5, 'streamable_http', $6,
              '[]'::jsonb, false, '{}'::jsonb, '{}'::jsonb, '{"Authorization":true}'::jsonb, $7,
              true, false, 1, 'unknown',
              NOW(), NOW(), true, false, true
            )`,
            [serverId, orgId, item.slug, item.name, item.description, item.endpoint, secretId],
          );
          await client.query("COMMIT");
          created += 1;
        } catch (err) {
          await client.query("ROLLBACK").catch(() => undefined);
          throw err;
        }
        continue;
      }

      const row = existingRes.rows[0];
      let tokenMatches = false;
      if (row.secretId && row.ciphertext) {
        try {
          const currentPlaintext = await openSecretV2(row.ciphertext, row.secretId, encryptionKey);
          tokenMatches = currentPlaintext === expectedPayload;
        } catch {
          tokenMatches = false;
        }
      }

      if (row.endpoint === item.endpoint && tokenMatches) {
        continue;
      }

      await client.query("BEGIN");
      try {
        let secretId = row.secretId;
        if (secretId && row.ciphertext) {
          const ciphertext = await sealSecretV2(expectedPayload, secretId, encryptionKey);
          await client.query('UPDATE "secrets" SET "ciphertext" = $1 WHERE "id" = $2', [
            ciphertext,
            secretId,
          ]);
        } else {
          secretId = randomBytes(12).toString("hex");
          const ciphertext = await sealSecretV2(expectedPayload, secretId, encryptionKey);
          await client.query(
            'INSERT INTO "secrets" ("id", "userId", "organizationId", "spaceId", "kind", "ciphertext", "createdAt") VALUES ($1, NULL, $2, NULL, \'mcp\', $3, NOW())',
            [secretId, orgId, ciphertext],
          );
        }

        await client.query(
          'UPDATE "mcp_servers" SET "endpoint" = $1, "secretId" = $2, "headers" = \'{"Authorization":true}\'::jsonb, "transport" = \'streamable_http\', "revision" = "revision" + 1, "updatedAt" = NOW() WHERE "id" = $3',
          [item.endpoint, secretId, row.id],
        );
        await client.query("COMMIT");
        updated += 1;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      }
    }
  }

  return { organizations: orgRes.rowCount ?? 0, created, updated };
}

async function runOnce(pool, encryptionKey, integrations) {
  const client = await pool.connect();
  try {
    return await reconcileOrganizationMcpServers({ client, encryptionKey, integrations });
  } finally {
    client.release();
  }
}

async function main() {
  const integrations = configuredMcpIntegrations(process.env);
  if (integrations.length === 0) {
    return;
  }
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const encryptionKey = process.env.ENCRYPTION_KEY?.trim();
  if (!databaseUrl || !encryptionKey) {
    console.warn("[seed-integrations] DATABASE_URL or ENCRYPTION_KEY missing; skipping MCP auto-registration.");
    return;
  }

  const watchMode = process.argv.includes("--watch");
  const intervalMs = Math.max(15_000, Number(process.env.RAKAZO_MCP_SEED_INTERVAL_MS || 60_000));
  const { Pool } = loadPg();
  const pool = new Pool({ connectionString: databaseUrl, max: 2, idleTimeoutMillis: 10_000 });

  const shutdown = async () => {
    await pool.end().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  const sync = async () => {
    try {
      const res = await runOnce(pool, encryptionKey, integrations);
      if (res.created > 0 || res.updated > 0) {
        console.log(
          `[seed-integrations] Reconciled MCP servers across ${res.organizations} org(s): created=${res.created}, updated=${res.updated}.`,
        );
      }
    } catch (err) {
      console.warn(
        `[seed-integrations] MCP reconciliation warning: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  await sync();
  if (!watchMode) {
    await pool.end();
    return;
  }

  const timer = setInterval(sync, intervalMs);
  timer.unref();
  // Keep alive while watching for new first-login OIDC organizations
  setInterval(() => {}, 1 << 30);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.stack || err.message : String(err));
    process.exit(1);
  });
}
