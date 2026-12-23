import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

import { patchApiProxySource, patchMigrationSql } from "../bridge/patch-image.mjs";
import {
  buildMcpCredentialPayload,
  configuredMcpIntegrations,
  openSecretV2,
  reconcileOrganizationMcpServers,
  sealSecretV2,
} from "../bridge/seed-integrations.mjs";
import {
  createSupervisorBridge,
  parseTerminalClientFrames,
  rebaseRakazoPath,
  resolveBackendConfig,
  TERMINAL_INPUT,
  TERMINAL_RESIZE,
} from "../bridge/supervisor-bridge.mjs";
import {
  buildCatalogEntry,
  mergeCatalog,
  validateCatalog,
  verifyProject,
} from "../scripts/cloudron-versions.mjs";

const ROOT_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));

function encodeTerminalFrame(kind, payload) {
  const buf = Buffer.alloc(5 + payload.length);
  buf.writeUInt8(kind, 0);
  buf.writeUInt32BE(payload.length, 1);
  payload.copy(buf, 5);
  return buf;
}

function encodeResizeFrame(cols, rows) {
  const payload = Buffer.alloc(4);
  payload.writeUInt16BE(cols, 0);
  payload.writeUInt16BE(rows, 2);
  return encodeTerminalFrame(TERMINAL_RESIZE, payload);
}

test("patch-image: wraps unguarded GRANT/REVOKE rakazo_app statements without touching DO blocks", () => {
  const sampleSql = [
    'CREATE TABLE "foo" ("id" text PRIMARY KEY);',
    'GRANT SELECT, INSERT ON "foo" TO rakazo_app;',
    "DO $$ BEGIN",
    "  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN",
    '    GRANT UPDATE ON "foo" TO rakazo_app;',
    "  END IF;",
    "END $$;",
    'REVOKE DELETE ON "foo" FROM "rakazo_app";',
  ].join("\n");

  const { sql, patchedCount } = patchMigrationSql(sampleSql);
  assert.equal(patchedCount, 2);
  assert.match(sql, /IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app'\)/);

  // Idempotent on second pass
  const second = patchMigrationSql(sql);
  assert.equal(second.patchedCount, 0);
  assert.equal(second.sql, sql);
});

test("patch-image: adds /health to Vite preview API_ROUTES idempotently", () => {
  const raw = 'const API_ROUTES = {\n  "/api": false,\n  "/rpc": false,\n};\n';
  const first = patchApiProxySource(raw);
  assert.equal(first.changed, true);
  assert.match(first.source, /"\/health": false,/);

  const second = patchApiProxySource(first.source);
  assert.equal(second.changed, false);
  assert.equal(second.source, first.source);
});

test("seed-integrations: seals v2 AES-256-GCM secrets with AAD and reconciles org MCP servers", async () => {
  const key = "a".repeat(64);
  const recordId = "sec_1234567890ab";
  const payload = buildMcpCredentialPayload("kdk_secret_token");

  const sealed = await sealSecretV2(payload, recordId, key);
  assert.ok(sealed.startsWith("v2:"));
  const opened = await openSecretV2(sealed, recordId, key);
  assert.equal(opened, payload);

  await assert.rejects(() => openSecretV2(sealed, "sec_wrong_aad", key));

  const integrations = configuredMcpIntegrations({
    KERNDESK_URL: "https://desk.example.com/",
    KERNDESK_API_TOKEN: "kdk_token_1",
    KERNBOX_URL: "https://box.example.com",
    KERNBOX_API_TOKEN: "kbx_token_1",
  });
  assert.equal(integrations.length, 2);
  assert.equal(integrations[0].endpoint, "https://desk.example.com/mcp");
  assert.equal(integrations[1].endpoint, "https://box.example.com/mcp");

  // Minimal in-memory pg client mock
  const secretsTable = new Map();
  const mcpTable = new Map();
  const mockClient = {
    async query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      if (normalized === "BEGIN" || normalized === "COMMIT" || normalized === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith('SELECT "id" FROM "organization"')) {
        return { rows: [{ id: "org_1" }], rowCount: 1 };
      }
      if (normalized.startsWith('SELECT m."id", m."endpoint"')) {
        const [orgId, slug] = params;
        for (const row of mcpTable.values()) {
          if (row.organizationId === orgId && row.slug === slug) {
            const sec = secretsTable.get(row.secretId);
            return {
              rows: [
                {
                  id: row.id,
                  endpoint: row.endpoint,
                  secretId: row.secretId,
                  ciphertext: sec?.ciphertext ?? null,
                },
              ],
              rowCount: 1,
            };
          }
        }
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith('INSERT INTO "secrets"')) {
        const [id, organizationId, ciphertext] = params;
        secretsTable.set(id, { id, organizationId, ciphertext });
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith('INSERT INTO "mcp_servers"')) {
        const [id, organizationId, slug, name, description, endpoint, secretId] = params;
        mcpTable.set(id, {
          id,
          organizationId,
          slug,
          name,
          description,
          endpoint,
          secretId,
          revision: 1,
        });
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith('UPDATE "secrets"')) {
        const [ciphertext, id] = params;
        secretsTable.get(id).ciphertext = ciphertext;
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith('UPDATE "mcp_servers"')) {
        const [endpoint, secretId, id] = params;
        const row = mcpTable.get(id);
        row.endpoint = endpoint;
        row.secretId = secretId;
        row.revision += 1;
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`Unexpected SQL in test: ${normalized}`);
    },
  };

  const firstRun = await reconcileOrganizationMcpServers({
    client: mockClient,
    encryptionKey: key,
    integrations,
  });
  assert.deepEqual(firstRun, { organizations: 1, created: 2, updated: 0 });

  const noopRun = await reconcileOrganizationMcpServers({
    client: mockClient,
    encryptionKey: key,
    integrations,
  });
  assert.deepEqual(noopRun, { organizations: 1, created: 0, updated: 0 });

  const rotatedIntegrations = configuredMcpIntegrations({
    KERNDESK_URL: "https://desk.example.com",
    KERNDESK_API_TOKEN: "kdk_token_rotated",
    KERNBOX_URL: "https://box.example.com",
    KERNBOX_API_TOKEN: "kbx_token_1",
  });
  const rotatedRun = await reconcileOrganizationMcpServers({
    client: mockClient,
    encryptionKey: key,
    integrations: rotatedIntegrations,
  });
  assert.deepEqual(rotatedRun, { organizations: 1, created: 0, updated: 1 });
});

test("supervisor-bridge: path rebasing, backend config resolution, and binary terminal framing", () => {
  assert.equal(rebaseRakazoPath("/home/rakazo/project/app.py"), "project/app.py");
  assert.equal(rebaseRakazoPath("/home/rakazo"), ".");
  assert.equal(rebaseRakazoPath("~/notes.md"), "notes.md");

  const cfg = resolveBackendConfig({
    KERNDESK_URL: "https://desk.example.com/",
    KERNDESK_API_TOKEN: "kdk_abc",
    KERNBOX_URL: "https://box.example.com",
    KERNBOX_API_TOKEN: "kbx_abc",
  });
  assert.equal(cfg.backend, "kerndesk");

  const frameStream = Buffer.concat([
    encodeResizeFrame(120, 40),
    encodeTerminalFrame(TERMINAL_INPUT, Buffer.from("uname -a\n", "utf8")),
  ]);
  const parsed = parseTerminalClientFrames(frameStream);
  assert.equal(parsed.rest.length, 0);
  assert.equal(parsed.events.length, 2);
  assert.deepEqual(parsed.events[0], { type: "resize", cols: 120, rows: 40 });
  assert.equal(parsed.events[1].data.toString("utf8"), "uname -a\n");
});

test("supervisor-bridge: end-to-end KernDesk computer lifecycle, files, exec, viewer WS, and PTY WS", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "rakazo-bridge-kdk-"));
  const pngBase64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const recordedActions = [];
  const recordedResizes = [];
  const virtualFiles = new Map();
  let desktopState = "stopped";

  const mockKerndesk = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    assert.equal(req.headers.authorization, "Bearer kdk_test_token");
    assert.equal(req.headers["x-kerndesk-workspace"], "bot-alpha");

    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

    if (req.method === "GET" && url.pathname === "/api/desktop/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ state: desktopState }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/desktop/start") {
      desktopState = "running";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ state: "running" }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/desktop/screenshot") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          image: pngBase64,
          mimeType: "image/png",
          width: 1280,
          height: 800,
          activeWindow: "Chromium",
        }),
      );
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/desktop/actions") {
      recordedActions.push(...(body.actions || []));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          completed: (body.actions || []).length,
          observation: body.observe
            ? { image: pngBase64, mimeType: "image/png", width: 1280, height: 800 }
            : undefined,
        }),
      );
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/desktop/exec") {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write(`${JSON.stringify({ type: "stdout", data: `cwd=${body.cwd}\n` })}\n`);
      res.end(`${JSON.stringify({ type: "exit", code: 0 })}\n`);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/desktop/files") {
      virtualFiles.set(body.path, {
        content: body.content,
        executable: Boolean(body.executable),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/desktop/files") {
      const mode = url.searchParams.get("mode");
      const p = url.searchParams.get("path") || "";
      if (mode === "read") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ content: virtualFiles.get(p)?.content || "" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          entries: Array.from(virtualFiles.entries()).map(([filePath, entry]) => ({
            path: filePath,
            kind: "file",
            size: Buffer.from(entry.content, "base64").length,
            executable: entry.executable,
          })),
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });

  const ptyWss = new WebSocketServer({ noServer: true });
  mockKerndesk.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/api/desktop/pty") {
      assert.equal(req.headers.authorization, "Bearer kdk_test_token");
      assert.equal(req.headers["x-kerndesk-workspace"], "bot-alpha");
      ptyWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("message", (data, isBinary) => {
          if (!isBinary) {
            const msg = JSON.parse(data.toString("utf8"));
            if (msg.type === "resize") recordedResizes.push(msg);
            return;
          }
          ws.send(Buffer.from(`ECHO:${data.toString("utf8")}`, "utf8"), { binary: true });
        });
      });
      return;
    }
    socket.destroy();
  });

  await new Promise((r) => mockKerndesk.listen(0, "127.0.0.1", r));
  const kerndeskPort = mockKerndesk.address().port;

  const supToken = "s".repeat(64);
  const bridge = await createSupervisorBridge({
    host: "127.0.0.1",
    port: 0,
    supervisorToken: supToken,
    dataDir: tempDir,
    env: {
      KERNDESK_URL: `http://127.0.0.1:${kerndeskPort}`,
      KERNDESK_API_TOKEN: "kdk_test_token",
      RAKAZO_COMPUTER_BACKEND: "kerndesk",
    },
  });

  try {
    const baseUrl = `http://127.0.0.1:${bridge.port}`;
    const authHeaders = {
      Authorization: `Bearer ${supToken}`,
      "Content-Type": "application/json",
    };

    // Unauthenticated /health works, /computers requires bearer token
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.backend, "kerndesk");

    const unauth = await fetch(`${baseUrl}/computers`, { method: "POST", body: "{}" });
    assert.equal(unauth.status, 401);

    // Provision computer
    const createRes = await fetch(`${baseUrl}/computers`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ botId: "bot-alpha" }),
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.equal(created.id, "kdk-bot-alpha");
    assert.equal(created.started, true);

    // Check status recognizes KernDesk state === "running"
    const statusRes = await fetch(`${baseUrl}/computers/${created.id}`, {
      headers: { Authorization: `Bearer ${supToken}` },
    });
    const statusJson = await statusRes.json();
    assert.equal(statusJson.running, true);

    // Exec NDJSON with /home/rakazo path rebasing
    const execRes = await fetch(`${baseUrl}/computers/${created.id}/exec`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ command: "pwd", cwd: "/home/rakazo/src" }),
    });
    const ndjsonLines = (await execRes.text()).trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(ndjsonLines, [
      { type: "stdout", data: "cwd=src\n" },
      { type: "exit", code: 0 },
    ]);

    // Write + list + read files
    const helloB64 = Buffer.from("hello cloudron\n", "utf8").toString("base64");
    const writeRes = await fetch(`${baseUrl}/computers/${created.id}/files`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        path: "/home/rakazo/hello.sh",
        content: helloB64,
        executable: true,
      }),
    });
    assert.equal(writeRes.status, 200);

    const listRes = await fetch(`${baseUrl}/computers/${created.id}/files?mode=list`, {
      headers: { Authorization: `Bearer ${supToken}` },
    });
    const listJson = await listRes.json();
    assert.equal(listJson.length, 1);
    assert.equal(listJson[0].path, "hello.sh");
    assert.equal(listJson[0].executable, true);

    const readRes = await fetch(
      `${baseUrl}/computers/${created.id}/files?mode=read&path=/home/rakazo/hello.sh`,
      { headers: { Authorization: `Bearer ${supToken}` } },
    );
    assert.deepEqual(await readRes.json(), { content: helloB64 });

    // Observe + GUI actions
    const obsRes = await fetch(`${baseUrl}/computers/${created.id}/observe`, {
      method: "POST",
      headers: authHeaders,
      body: "{}",
    });
    const obs = await obsRes.json();
    assert.equal(obs.width, 1280);
    assert.deepEqual(obs.activeWindow, { id: "active", title: "Chromium" });

    // Interactive screen takeover + HTML viewer + WebSocket frame/action stream
    const screenModeRes = await fetch(`${baseUrl}/computers/${created.id}/screen-mode`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ interactive: true, controlToken: "ctrl_123" }),
    });
    const { screenUrl } = await screenModeRes.json();
    assert.ok(screenUrl.endsWith("/screen.html"), `Expected screen.html URL, got ${screenUrl}`);

    const htmlRes = await fetch(screenUrl);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /SERVER_INTERACTIVE = true/);

    const viewerWsUrl = screenUrl.replace(/^http/, "ws").replace(/\/screen\.html$/, "/ws");
    const viewerWs = new WebSocket(viewerWsUrl);
    const firstFrame = await new Promise((resolveFrame, rejectFrame) => {
      viewerWs.once("error", rejectFrame);
      viewerWs.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8"));
        if (msg.type === "frame") resolveFrame(msg);
      });
    });
    assert.equal(firstFrame.image, pngBase64);
    viewerWs.send(
      JSON.stringify({
        type: "action",
        action: { kind: "pointer", type: "move", x: 100, y: 200 },
      }),
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(recordedActions.some((a) => a.kind === "pointer" && a.x === 100 && a.y === 200));
    viewerWs.close();

    // Interactive PTY terminal session with Rakazo binary framing
    const termRes = await fetch(`${baseUrl}/computers/${created.id}/terminal`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ controlToken: "ctrl_123", cwd: "/home/rakazo" }),
    });
    assert.equal(termRes.status, 200);
    const { terminalUrl } = await termRes.json();
    const termWs = new WebSocket(terminalUrl.replace(/^http/, "ws"));
    const echoed = await new Promise((resolveEcho, rejectEcho) => {
      termWs.once("error", rejectEcho);
      termWs.on("open", () => {
        termWs.send(encodeResizeFrame(132, 42));
        termWs.send(encodeTerminalFrame(TERMINAL_INPUT, Buffer.from("ping-pty", "utf8")));
      });
      termWs.on("message", (data) => {
        resolveEcho(Buffer.from(data).toString("utf8"));
      });
    });
    assert.equal(echoed, "ECHO:ping-pty");
    assert.deepEqual(recordedResizes[0], { type: "resize", cols: 132, rows: 42 });
    termWs.close();

    // Revoking control rejects subsequent terminal session requests with 409
    await fetch(`${baseUrl}/computers/${created.id}/screen-mode`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ revokeControl: true }),
    });
    const rejectedTerm = await fetch(`${baseUrl}/computers/${created.id}/terminal`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ controlToken: "ctrl_123" }),
    });
    assert.equal(rejectedTerm.status, 409);
  } finally {
    await bridge.close();
    for (const c of ptyWss.clients) c.terminate();
    await new Promise((r) => mockKerndesk.close(r));
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("supervisor-bridge: end-to-end Kernbox VM provisioning, observe, and teardown", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "rakazo-bridge-kbx-"));
  const instances = new Map();

  const mockKernbox = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    assert.equal(req.headers.authorization, "Bearer kbx_test_token");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

    if (req.method === "GET" && url.pathname === "/api/instances") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ instances: Array.from(instances.values()) }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/instances") {
      const inst = {
        id: `${body.name}-1234`,
        name: body.name,
        distro: body.distro,
        status: "running",
      };
      instances.set(inst.id, inst);
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ instance: inst }));
      return;
    }
    const instMatch = /^\/api\/instances\/([^/]+)(?:\/(.+))?$/.exec(url.pathname);
    if (instMatch) {
      const id = decodeURIComponent(instMatch[1]);
      const sub = instMatch[2] || "";
      const inst = instances.get(id);
      if (!inst) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      if (!sub && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ instance: inst }));
        return;
      }
      if (!sub && req.method === "DELETE") {
        instances.delete(id);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (sub === "screenshot" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            image: "YWJj",
            mimeType: "image/png",
            width: 1280,
            height: 720,
          }),
        );
        return;
      }
    }
    res.writeHead(404).end();
  });

  await new Promise((r) => mockKernbox.listen(0, "127.0.0.1", r));
  const kernboxPort = mockKernbox.address().port;
  const supToken = "t".repeat(64);
  const bridge = await createSupervisorBridge({
    host: "127.0.0.1",
    port: 0,
    supervisorToken: supToken,
    dataDir: tempDir,
    env: {
      KERNBOX_URL: `http://127.0.0.1:${kernboxPort}`,
      KERNBOX_API_TOKEN: "kbx_test_token",
      RAKAZO_COMPUTER_BACKEND: "kernbox",
    },
  });

  try {
    const baseUrl = `http://127.0.0.1:${bridge.port}`;
    const authHeaders = {
      Authorization: `Bearer ${supToken}`,
      "Content-Type": "application/json",
    };

    const createRes = await fetch(`${baseUrl}/computers`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ botId: "vm-bot" }),
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.equal(created.id, "rakazo-vm-bot-1234");
    assert.equal(created.started, true);

    const obsRes = await fetch(`${baseUrl}/computers/${created.id}/observe`, {
      method: "POST",
      headers: authHeaders,
      body: "{}",
    });
    const obs = await obsRes.json();
    assert.equal(obs.height, 720);

    const delRes = await fetch(`${baseUrl}/computers/${created.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${supToken}` },
    });
    assert.equal(delRes.status, 200);
    assert.equal(instances.size, 0);
  } finally {
    await bridge.close();
    await new Promise((r) => mockKernbox.close(r));
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("cloudron-versions: verifies manifest and builds digest-pinned CloudronVersions.json entry", async () => {
  const verified = await verifyProject({ rootDir: ROOT_DIR, tag: "v0.1.0" });
  assert.equal(verified.version, "0.1.0");

  const digest = `ghcr.io/patattzel/rakazo-cloudron@sha256:${"e".repeat(64)}`;
  const sha = "a".repeat(40);
  const { version, entry } = await buildCatalogEntry({
    rootDir: ROOT_DIR,
    image: digest,
    revision: sha,
    repo: "patattzel/rakazo-cloudron",
  });
  assert.equal(version, "0.1.0");
  assert.equal(entry.manifest.dockerImage, digest);
  assert.equal(
    entry.manifest.iconUrl,
    `https://raw.githubusercontent.com/patattzel/rakazo-cloudron/${sha}/logo.png`,
  );
  assert.ok(!entry.manifest.description.startsWith("file://"));

  const catalog = mergeCatalog({ existingCatalog: undefined, version, entry, stable: true });
  validateCatalog(catalog);
  assert.equal(catalog.stable, true);
});
