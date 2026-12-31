import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

import {
  createBotEmailBridge,
  extractInboundRecipients,
  processUnseenMessages,
  resolveBotEmailConfig,
} from "../bridge/bot-email-bridge.mjs";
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

test("bot-email-bridge: resolves Cloudron recvmail, dedicated Catch-All, external IMAP, webhook, and outbound SMTP configs", () => {
  // Safe by default: does not auto-enable even if Cloudron recvmail env vars are injected
  const defaultOff = resolveBotEmailConfig({
    CLOUDRON_MAIL_IMAP_SERVER: "mail",
    CLOUDRON_MAIL_IMAPS_PORT: "9993",
    CLOUDRON_MAIL_IMAP_USERNAME: "rakazo.app@example.com",
    CLOUDRON_MAIL_IMAP_PASSWORD: "pw",
    CLOUDRON_MAIL_TO_DOMAIN: "example.com",
    RAKAZO_DEFAULT_INBOUND_EMAIL_SECRET: "default_secret_123",
  });
  assert.equal(defaultOff.mode, "off");
  assert.equal(defaultOff.imap, null);
  assert.equal(defaultOff.smtp.mode, "off");

  // Native Cloudron recvmail zero-config opt-in
  const recvmailCfg = resolveBotEmailConfig({
    BOT_EMAIL_ENABLED: "true",
    CLOUDRON_MAIL_IMAP_SERVER: "mail",
    CLOUDRON_MAIL_IMAPS_PORT: "9993",
    CLOUDRON_MAIL_IMAP_USERNAME: "rakazo.app@bots.example.com",
    CLOUDRON_MAIL_IMAP_PASSWORD: "recvmail_pw",
    CLOUDRON_MAIL_TO_DOMAIN: "bots.example.com",
    RAKAZO_DEFAULT_INBOUND_EMAIL_SECRET: "default_secret_123",
  });
  assert.equal(recvmailCfg.mode, "imap");
  assert.equal(recvmailCfg.domain, "bots.example.com");
  assert.equal(recvmailCfg.inboundSecret, "default_secret_123");
  assert.equal(recvmailCfg.imap.host, "mail");
  assert.equal(recvmailCfg.imap.port, 9993);
  assert.equal(recvmailCfg.imap.secure, true);
  assert.equal(recvmailCfg.imap.rejectUnauthorized, false);
  assert.equal(recvmailCfg.imap.user, "rakazo.app@bots.example.com");

  // Dedicated Cloudron Catch-All subdomain + Cloudron SMTP Relay Token
  const catchAllCfg = resolveBotEmailConfig({
    BOT_EMAIL_DOMAIN: "bots.example.com",
    BOT_EMAIL_IMAP_USER: "catchall@bots.example.com",
    BOT_EMAIL_IMAP_PASSWORD: "catchall_pw",
    BOT_EMAIL_SMTP_RELAY_TOKEN: "relay_tok_xyz",
    CLOUDRON_MAIL_SMTP_SERVER: "mail",
    CLOUDRON_MAIL_SMTPS_PORT: "2465",
    RAKAZO_DEFAULT_INBOUND_EMAIL_SECRET: "default_secret_456",
  });
  assert.equal(catchAllCfg.mode, "imap");
  assert.equal(catchAllCfg.imap.host, "mail");
  assert.equal(catchAllCfg.imap.port, 9993);
  assert.equal(catchAllCfg.imap.rejectUnauthorized, false);
  assert.equal(catchAllCfg.smtp.mode, "relay-token");
  assert.equal(catchAllCfg.smtp.user, "relay@bots.example.com");
  assert.equal(catchAllCfg.smtp.pass, "relay_tok_xyz");
  assert.equal(catchAllCfg.smtp.host, "mail");
  assert.equal(catchAllCfg.smtp.port, 2465);

  // External IMAP host enforces strict TLS + reuses IMAP creds for SMTP when configured
  const extCfg = resolveBotEmailConfig({
    BOT_EMAIL_DOMAIN: "bots.external.test",
    BOT_EMAIL_IMAP_HOST: "imap.external.test",
    BOT_EMAIL_IMAP_USER: "catchall@bots.external.test",
    BOT_EMAIL_IMAP_PASSWORD: "ext_pw",
    BOT_EMAIL_IMAP_PROCESSED_ACTION: "archive",
    BOT_EMAIL_IMAP_ARCHIVE_MAILBOX: "Handled",
    BOT_EMAIL_SMTP_HOST: "smtp.external.test",
    BOT_EMAIL_SMTP_USE_IMAP_CREDENTIALS: "true",
    INBOUND_EMAIL_SECRET: "custom_secret",
  });
  assert.equal(extCfg.mode, "imap");
  assert.equal(extCfg.imap.port, 993);
  assert.equal(extCfg.imap.rejectUnauthorized, true);
  assert.equal(extCfg.imap.processedAction, "archive");
  assert.equal(extCfg.imap.archiveMailbox, "Handled");
  assert.equal(extCfg.smtp.mode, "credentials");
  assert.equal(extCfg.smtp.user, "catchall@bots.external.test");
  assert.equal(extCfg.smtp.pass, "ext_pw");
  assert.equal(extCfg.smtp.port, 465);

  // Webhook-only mode (Cloudflare / Postfix) stays compatible
  const webhookCfg = resolveBotEmailConfig({
    INBOUND_EMAIL_DOMAIN: "bots.cloudflare.test",
    INBOUND_EMAIL_SECRET: "cf_secret",
    BOT_EMAIL_USE_CLOUDRON_SENDMAIL: "true",
  });
  assert.equal(webhookCfg.mode, "webhook");
  assert.equal(webhookCfg.imap, null);
  assert.equal(webhookCfg.smtp.mode, "cloudron-sendmail");
});

test("bot-email-bridge: extracts RFC 5322 catch-all, multi-bot To/Cc, BCC Received-for, and subaddress recipients", () => {
  const multiBotRaw = Buffer.from(
    [
      "Delivered-To: catchall@bots.example.com",
      'To: "Scout, Bot" <scout@bots.example.com>, human@external.org',
      "Cc: researcher@bots.example.com, scout+alerts@bots.example.com",
      "From: Alice <alice@example.org>",
      "Subject: Team task",
      "",
      "Hello bots!",
    ].join("\r\n"),
    "utf8",
  );
  const recipients = extractInboundRecipients(multiBotRaw, {
    domain: "bots.example.com",
    mailboxAddress: "catchall@bots.example.com",
  });
  assert.deepEqual(recipients, ["scout@bots.example.com", "researcher@bots.example.com"]);

  // BCC delivered via Catch-All where only Received: ... for <...> preserves the envelope recipient
  const bccRaw = Buffer.from(
    [
      "Delivered-To: catchall@bots.example.com",
      "Received: from mail.sender.org by my.example.com",
      "  with ESMTPS id abc123 for <secret-bot@bots.example.com>; Thu, 31 Dec 2026 12:00:00 +0000",
      "To: undisclosed-recipients:;",
      "From: Sender <sender@sender.org>",
      "Subject: BCC check",
      "",
      "Secret code: 123456",
    ].join("\r\n"),
    "utf8",
  );
  assert.deepEqual(
    extractInboundRecipients(bccRaw, {
      domain: "bots.example.com",
      mailboxAddress: "catchall@bots.example.com",
    }),
    ["secret-bot@bots.example.com"],
  );

  // Single-domain Cloudron subaddressing (rakazo.app+scout@example.com -> scout@example.com)
  const subaddrRaw = Buffer.from(
    [
      "Delivered-To: rakazo.app+scout@example.com",
      "To: rakazo.app+scout@example.com",
      "From: Alice <alice@example.org>",
      "Subject: Subaddress test",
      "",
      "Hi!",
    ].join("\r\n"),
    "utf8",
  );
  assert.deepEqual(
    extractInboundRecipients(subaddrRaw, {
      domain: "example.com",
      mailboxAddress: "rakazo.app@example.com",
      subaddressPrefix: "rakazo.app",
    }),
    ["scout@example.com"],
  );
});

test("bot-email-bridge: delivers raw RFC822 messages, preserves DKIM bytes, handles archive/delete, and defers on 503", async () => {
  const secret = "inbound_test_secret_999";
  const deliveries = [];
  let failRecipient = null;
  let return413For = null;

  const mockRakazoApi = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    assert.equal(req.method, "POST");
    assert.equal(url.pathname, "/api/v1/email/inbound");
    assert.equal(req.headers.authorization, `Bearer ${secret}`);
    assert.equal(req.headers["content-type"], "message/rfc822");

    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const to = url.searchParams.get("to");

    if (to === failRecipient) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Try again later" }));
      return;
    }
    if (to === return413For) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Payload too large" }));
      return;
    }

    deliveries.push({ to, raw });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise((r) => mockRakazoApi.listen(0, "127.0.0.1", r));
  const apiBaseUrl = `http://127.0.0.1:${mockRakazoApi.address().port}`;

  const rawMsg1 = Buffer.from(
    [
      "DKIM-Signature: v=1; a=rsa-sha256; d=sender.test; s=sel; b=abc==",
      "Delivered-To: catchall@bots.example.com",
      "To: scout@bots.example.com, writer@bots.example.com",
      "From: Alice <alice@sender.test>",
      "Subject: Dual bot test",
      "",
      "Exact body bytes\r\n",
    ].join("\r\n"),
    "utf8",
  );
  const rawMsg2 = Buffer.from(
    [
      "To: paused-bot@bots.example.com",
      "From: Alice <alice@sender.test>",
      "Subject: Paused space test",
      "",
      "Retry me later",
    ].join("\r\n"),
    "utf8",
  );
  const rawMsg3 = Buffer.from(
    [
      "To: huge-bot@bots.example.com",
      "From: Alice <alice@sender.test>",
      "Subject: Oversized",
      "",
      "413 test",
    ].join("\r\n"),
    "utf8",
  );

  function createFakeImapClient(initialMessages) {
    const messages = new Map(initialMessages.map((m) => [m.uid, { ...m }]));
    const createdMailboxes = new Set(["INBOX"]);
    const moved = [];
    const deleted = [];
    const emitter = new EventEmitter();

    return Object.assign(emitter, {
      messages,
      createdMailboxes,
      moved,
      deleted,
      async connect() {},
      async logout() {},
      close() {},
      async getMailboxLock() {
        return { release() {} };
      },
      async search(query) {
        assert.deepEqual(query, { seen: false });
        return Array.from(messages.values())
          .filter((m) => !m.seen)
          .map((m) => m.uid);
      },
      async fetchOne(uid) {
        const m = messages.get(uid);
        return m ? { uid: m.uid, source: m.source } : null;
      },
      async messageFlagsAdd(uid, flags) {
        const m = messages.get(uid);
        if (m && flags.includes("\\Seen")) m.seen = true;
      },
      async mailboxCreate(name) {
        createdMailboxes.add(name);
      },
      async messageMove(uid, dest) {
        if (!createdMailboxes.has(dest)) throw new Error("TRYCREATE");
        moved.push({ uid, dest });
        messages.delete(uid);
      },
      async messageDelete(uid) {
        deleted.push(uid);
        messages.delete(uid);
      },
    });
  }

  try {
    failRecipient = "paused-bot@bots.example.com";
    return413For = "huge-bot@bots.example.com";

    const fakeClient = createFakeImapClient([
      { uid: 101, seen: false, source: rawMsg1 },
      { uid: 102, seen: false, source: rawMsg2 },
      { uid: 103, seen: false, source: rawMsg3 },
    ]);

    const config = resolveBotEmailConfig({
      BOT_EMAIL_DOMAIN: "bots.example.com",
      BOT_EMAIL_IMAP_HOST: "mail",
      BOT_EMAIL_IMAP_USER: "catchall@bots.example.com",
      BOT_EMAIL_IMAP_PASSWORD: "pw",
      BOT_EMAIL_IMAP_PROCESSED_ACTION: "archive",
      BOT_EMAIL_IMAP_ARCHIVE_MAILBOX: "Processed",
      INBOUND_EMAIL_SECRET: secret,
    });

    const stats1 = await processUnseenMessages({
      client: fakeClient,
      config,
      apiBaseUrl,
      logger: { log() {}, warn() {} },
    });
    assert.deepEqual(stats1, { checked: 3, delivered: 1, skipped: 0, deferred: 1, tooLarge: 1 });
    assert.equal(deliveries.length, 2);
    assert.equal(deliveries[0].to, "scout@bots.example.com");
    assert.equal(deliveries[1].to, "writer@bots.example.com");
    assert.ok(deliveries[0].raw.equals(rawMsg1), "Raw RFC822 bytes must remain untouched for DKIM");
    assert.ok(fakeClient.createdMailboxes.has("Processed"));
    assert.deepEqual(fakeClient.moved, [
      { uid: 101, dest: "Processed" },
      { uid: 103, dest: "Processed" },
    ]);
    // UID 102 returned 503 so it must stay UNSEEN in INBOX for retry
    assert.equal(fakeClient.messages.get(102)?.seen, false);

    // Resume Space and trigger real-time delivery via createBotEmailBridge + exists event
    failRecipient = null;
    const bridge = createBotEmailBridge({
      config: { ...config, imap: { ...config.imap, processedAction: "delete", pollIntervalMs: 60_000 } },
      apiBaseUrl,
      createImapClient: () => fakeClient,
      logger: { log() {}, warn() {} },
    });
    await bridge.start();
    assert.equal(deliveries.length, 3);
    assert.equal(deliveries[2].to, "paused-bot@bots.example.com");
    assert.deepEqual(fakeClient.deleted, [102]);
    await bridge.stop();
  } finally {
    await new Promise((r) => mockRakazoApi.close(r));
  }
});

test("cloudron-versions: verifies manifest and builds digest-pinned CloudronVersions.json entry", async () => {
  const manifest = JSON.parse(await readFile(join(ROOT_DIR, "CloudronManifest.json"), "utf8"));
  const verified = await verifyProject({ rootDir: ROOT_DIR, tag: `v${manifest.version}` });
  assert.equal(verified.version, manifest.version);

  const digest = `ghcr.io/patattzel/rakazo-cloudron@sha256:${"e".repeat(64)}`;
  const sha = "a".repeat(40);
  const { version, entry } = await buildCatalogEntry({
    rootDir: ROOT_DIR,
    image: digest,
    revision: sha,
    repo: "patattzel/rakazo-cloudron",
  });
  assert.equal(version, manifest.version);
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
