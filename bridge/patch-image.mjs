import { readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const UNGUARDED_ROLE_STMT_RE = /^\s*(?:GRANT|REVOKE)\b[^;]*\b(?:TO|FROM)\s+"?rakazo_app"?\s*;\s*$/i;

export function patchMigrationSql(sql) {
  const lines = sql.split("\n");
  let inDollarBlock = false;
  let patchedCount = 0;
  const out = [];

  for (const line of lines) {
    const dollarMatches = line.match(/\$\$|\$[A-Za-z_][A-Za-z0-9_]*\$/g);
    if (!inDollarBlock && UNGUARDED_ROLE_STMT_RE.test(line)) {
      patchedCount += 1;
      out.push(
        "DO $$ BEGIN",
        "  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN",
        `    ${line.trim()}`,
        "  END IF;",
        "END $$;",
      );
      continue;
    }
    out.push(line);
    if (dollarMatches && dollarMatches.length % 2 === 1) {
      inDollarBlock = !inDollarBlock;
    }
  }

  return { sql: out.join("\n"), patchedCount };
}

export function patchApiProxySource(source) {
  if (source.includes('"/health":')) {
    return { source, changed: false };
  }
  const needle = '  "/api": false,';
  if (!source.includes(needle)) {
    throw new Error('Could not locate API_ROUTES "/api": false entry in apps/web/server/api-proxy.ts');
  }
  const updated = source.replace(needle, `${needle}\n  "/health": false,`);
  return { source: updated, changed: true };
}

export async function applyImagePatches(appRoot = "/app") {
  // 1. Symlink writable directories for --read-only container execution
  const viteTempPath = join(appRoot, "apps/web/node_modules/.vite-temp");
  const assetArchivePath = join(appRoot, "apps/web/asset-archive");

  await rm(viteTempPath, { recursive: true, force: true });
  await symlink("/run/rakazo/vite-temp", viteTempPath);

  await rm(assetArchivePath, { recursive: true, force: true });
  await symlink("/app/data/asset-archive", assetArchivePath);

  // 2. Expose /health through Vite preview's API proxy so Cloudron's /health probe verifies live API readiness
  const apiProxyPath = join(appRoot, "apps/web/server/api-proxy.ts");
  const apiProxyRaw = await readFile(apiProxyPath, "utf8");
  const apiProxyPatched = patchApiProxySource(apiProxyRaw);
  if (apiProxyPatched.changed) {
    await writeFile(apiProxyPath, apiProxyPatched.source, "utf8");
  }

  // 3. Guard unguarded GRANT/REVOKE ... rakazo_app statements for Cloudron NOCREATEROLE DB owners
  const migrationsRoot = join(appRoot, "packages/db/prisma/migrations");
  const entries = await readdir(migrationsRoot, { withFileTypes: true });
  let filesPatched = 0;
  let statementsPatched = 0;

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const sqlPath = join(migrationsRoot, entry.name, "migration.sql");
    const raw = await readFile(sqlPath, "utf8").catch(() => null);
    if (raw === null || !raw.includes("rakazo_app")) continue;
    const { sql, patchedCount } = patchMigrationSql(raw);
    if (patchedCount > 0) {
      await writeFile(sqlPath, sql, "utf8");
      filesPatched += 1;
      statementsPatched += patchedCount;
    }
  }

  return {
    apiProxyPatched: apiProxyPatched.changed,
    filesPatched,
    statementsPatched,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const targetRoot = process.argv[2] || "/app";
  applyImagePatches(targetRoot)
    .then((summary) => {
      console.log(
        `Applied Cloudron image patches under ${targetRoot}: apiProxy=${summary.apiProxyPatched}, migrations=${summary.filesPatched} files (${summary.statementsPatched} statements).`,
      );
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.stack || err.message : String(err));
      process.exit(1);
    });
}
