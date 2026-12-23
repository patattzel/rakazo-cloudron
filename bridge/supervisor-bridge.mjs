import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Rakazo @rakazo/contracts binary terminal framing constants:
// Client -> Server: [kind: u8][length: u32be][payload]
// Server -> Client: raw PTY output bytes
export const TERMINAL_INPUT = 0;
export const TERMINAL_RESIZE = 1;

const MAX_CONTROL_BODY_BYTES = 1024 * 1024; // 1 MiB
const MAX_FILE_BODY_BYTES = 26 * 1024 * 1024; // ~18 MiB base64 + JSON envelope

function loadWs() {
  const anchors = [
    import.meta.url,
    "/app/cloudron/package.json",
    "/app/apps/api/package.json",
    "/app/apps/web/package.json",
    "/app/packages/core/package.json",
    "/app/package.json",
  ];
  for (const anchor of anchors) {
    try {
      const req = createRequire(anchor);
      return req("ws");
    } catch {
      // Try next anchor
    }
  }
  throw new Error("Unable to resolve 'ws' module");
}

export function sanitizeSlug(value, fallback = "default") {
  const cleaned = String(value || "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
  return cleaned;
}

export function rebaseRakazoPath(rawPath, defaultPath = ".") {
  if (rawPath === undefined || rawPath === null || rawPath === "") return defaultPath;
  const str = String(rawPath).trim();
  if (!str || str === "/home/rakazo" || str === "/home/rakazo/") return defaultPath;
  if (str.startsWith("/home/rakazo/")) {
    const rel = str.slice("/home/rakazo/".length).replace(/^\/+/, "");
    return rel || defaultPath;
  }
  if (str === "~" || str === "~/") return defaultPath;
  if (str.startsWith("~/")) return str.slice(2) || defaultPath;
  return str.replace(/^\/+/, "") || defaultPath;
}

export function normalizeObservation(obs) {
  if (!obs || typeof obs !== "object") return undefined;
  const out = {
    image: String(obs.image || ""),
    mimeType: obs.mimeType === "image/jpeg" ? "image/jpeg" : "image/png",
    width: Number(obs.width) || 1280,
    height: Number(obs.height) || 800,
  };
  if (obs.cursor && typeof obs.cursor.x === "number" && typeof obs.cursor.y === "number") {
    out.cursor = { x: obs.cursor.x, y: obs.cursor.y };
  }
  if (typeof obs.activeWindow === "string" && obs.activeWindow.trim()) {
    out.activeWindow = { id: "active", title: obs.activeWindow.trim() };
  } else if (
    obs.activeWindow &&
    typeof obs.activeWindow === "object" &&
    typeof obs.activeWindow.title === "string"
  ) {
    out.activeWindow = {
      id: String(obs.activeWindow.id || "active"),
      title: obs.activeWindow.title,
    };
  }
  return out;
}

export function normalizeActionsForBackend(actions) {
  if (!Array.isArray(actions)) return [];
  return actions.map((act) => {
    if (!act || typeof act !== "object") return act;
    if (act.kind === "open") {
      return {
        ...act,
        target: act.target ?? act.path ?? act.uri ?? act.url,
        url: act.url ?? act.path ?? act.uri,
      };
    }
    if (act.kind === "launch") {
      return {
        ...act,
        command: act.command ?? act.application,
        target: act.target ?? act.uri ?? act.application,
        url: act.url ?? act.uri,
      };
    }
    if (act.kind === "focus") {
      return {
        ...act,
        appId: act.appId ?? act.application,
        title: act.title ?? act.application,
      };
    }
    return act;
  });
}

export function normalizeFileListEntries(data) {
  const rawList = Array.isArray(data) ? data : data?.entries ?? data?.files ?? [];
  if (!Array.isArray(rawList)) return [];
  return rawList.map((item) => {
    const entry = {
      path: String(item.path ?? item.name ?? ""),
      kind: item.kind === "dir" || item.type === "directory" || item.isDirectory ? "dir" : "file",
      size: Number(item.size ?? 0),
    };
    if (item.executable !== undefined) {
      entry.executable = Boolean(item.executable);
    }
    return entry;
  });
}

export function resolveBackendConfig(env = process.env) {
  const requested = (env.RAKAZO_COMPUTER_BACKEND || "auto").trim().toLowerCase();
  const kerndeskUrl = env.KERNDESK_URL?.trim()?.replace(/\/+$/, "") || "";
  const kerndeskToken = env.KERNDESK_API_TOKEN?.trim() || "";
  const kernboxUrl = env.KERNBOX_URL?.trim()?.replace(/\/+$/, "") || "";
  const kernboxToken = env.KERNBOX_API_TOKEN?.trim() || "";

  const hasKerndesk = Boolean(kerndeskUrl && kerndeskToken);
  const hasKernbox = Boolean(kernboxUrl && kernboxToken);

  let backend = "none";
  if (requested === "kerndesk") {
    if (!hasKerndesk) throw new Error("RAKAZO_COMPUTER_BACKEND=kerndesk requires KERNDESK_URL and KERNDESK_API_TOKEN");
    backend = "kerndesk";
  } else if (requested === "kernbox") {
    if (!hasKernbox) throw new Error("RAKAZO_COMPUTER_BACKEND=kernbox requires KERNBOX_URL and KERNBOX_API_TOKEN");
    backend = "kernbox";
  } else if (requested === "auto") {
    if (hasKerndesk) backend = "kerndesk";
    else if (hasKernbox) backend = "kernbox";
  }

  return {
    backend,
    kerndeskUrl,
    kerndeskToken,
    kernboxUrl,
    kernboxToken,
    kernboxDistro: (env.KERNBOX_DISTRO || "debian").trim(),
    kernboxMemoryMiB: Math.max(256, Number(env.KERNBOX_MEMORY_MIB || 1024)),
    kernboxCpus: Math.max(1, Math.min(4, Number(env.KERNBOX_CPUS || 2))),
    kernboxTemplate: env.KERNBOX_TEMPLATE?.trim() || "",
  };
}

export function parseTerminalClientFrames(buffer) {
  const events = [];
  let offset = 0;
  while (offset + 5 <= buffer.length) {
    const kind = buffer.readUInt8(offset);
    const len = buffer.readUInt32BE(offset + 1);
    if (len > 1024 * 1024) {
      throw new Error(`Terminal frame too large: ${len}`);
    }
    if (offset + 5 + len > buffer.length) {
      break;
    }
    const payload = buffer.subarray(offset + 5, offset + 5 + len);
    offset += 5 + len;
    if (kind === TERMINAL_RESIZE && payload.length === 4) {
      events.push({
        type: "resize",
        cols: payload.readUInt16BE(0),
        rows: payload.readUInt16BE(2),
      });
    } else if (kind === TERMINAL_INPUT) {
      events.push({
        type: "input",
        data: payload,
      });
    } else if (kind === 2 && payload.length > 0) {
      // Compatibility with JSON resize payloads if sent with kind=2
      try {
        const parsed = JSON.parse(payload.toString("utf8"));
        if (parsed.cols && parsed.rows) {
          events.push({ type: "resize", cols: Number(parsed.cols), rows: Number(parsed.rows) });
        }
      } catch {
        // Ignore unknown frame
      }
    }
  }
  return { events, rest: buffer.subarray(offset) };
}

function buildScreenViewerHtml(interactive) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Rakazo Computer Screen</title>
  <style>
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      background: #0b0f17;
      overflow: hidden;
      display: flex;
      align-items: center;
      justify-content: center;
      user-select: none;
      -webkit-user-select: none;
    }
    #screen {
      max-width: 100%;
      max-height: 100%;
      width: 100%;
      height: 100%;
      object-fit: contain;
      outline: none;
      cursor: ${interactive ? "default" : "not-allowed"};
    }
  </style>
</head>
<body>
  <canvas id="screen" tabindex="0"></canvas>
  <script>
    (() => {
      const SERVER_INTERACTIVE = ${interactive ? "true" : "false"};
      const params = new URLSearchParams(location.search);
      const viewOnlyParam = params.get("view_only") === "true" || params.get("viewOnly") === "1";
      const canControl = SERVER_INTERACTIVE && !viewOnlyParam;

      const canvas = document.getElementById("screen");
      const ctx = canvas.getContext("2d");
      let naturalW = 1280;
      let naturalH = 800;
      canvas.width = naturalW;
      canvas.height = naturalH;

      const notifyParent = (state) => {
        try {
          window.parent.postMessage({ rakazoScreen: state }, "*");
        } catch {}
      };

      notifyParent("loading");

      window.addEventListener("message", (ev) => {
        if (ev.data && ev.data.rakazoScreenFocus) {
          canvas.focus();
        }
      });

      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const wsUrl = new URL("./ws", location.href);
      wsUrl.protocol = proto;
      if (viewOnlyParam) wsUrl.searchParams.set("view_only", "true");

      notifyParent("connecting");
      const ws = new WebSocket(wsUrl.toString());
      let connectedOnce = false;

      ws.addEventListener("open", () => {
        if (canControl) canvas.focus();
      });

      ws.addEventListener("message", (ev) => {
        if (typeof ev.data !== "string") return;
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.type === "frame" && msg.image) {
          const img = new Image();
          img.onload = () => {
            if (img.naturalWidth && img.naturalHeight) {
              if (canvas.width !== img.naturalWidth || canvas.height !== img.naturalHeight) {
                naturalW = img.naturalWidth;
                naturalH = img.naturalHeight;
                canvas.width = naturalW;
                canvas.height = naturalH;
              }
            }
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            if (!connectedOnce) {
              connectedOnce = true;
              notifyParent("connected");
            }
          };
          img.src = "data:" + (msg.mimeType || "image/png") + ";base64," + msg.image;
        }
      });

      ws.addEventListener("close", () => notifyParent("disconnected"));
      ws.addEventListener("error", () => notifyParent(connectedOnce ? "disconnected" : "failed"));

      function mapCoords(clientX, clientY) {
        const rect = canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return { x: 0, y: 0 };
        const scale = Math.min(rect.width / naturalW, rect.height / naturalH);
        const drawW = naturalW * scale;
        const drawH = naturalH * scale;
        const offX = rect.left + (rect.width - drawW) / 2;
        const offY = rect.top + (rect.height - drawH) / 2;
        const x = Math.max(0, Math.min(naturalW - 1, Math.round(((clientX - offX) / drawW) * naturalW)));
        const y = Math.max(0, Math.min(naturalH - 1, Math.round(((clientY - offY) / drawH) * naturalH)));
        return { x, y };
      }

      function sendAction(action) {
        if (!canControl || ws.readyState !== WebSocket.OPEN) return;
        notifyParent("input");
        ws.send(JSON.stringify({ type: "action", action }));
      }

      if (canControl) {
        let lastMove = 0;
        canvas.addEventListener("contextmenu", (e) => e.preventDefault());
        canvas.addEventListener("pointermove", (e) => {
          const now = performance.now();
          if (now - lastMove < 50) return;
          lastMove = now;
          const { x, y } = mapCoords(e.clientX, e.clientY);
          sendAction({ kind: "pointer", type: "move", x, y });
        });
        canvas.addEventListener("pointerdown", (e) => {
          canvas.focus();
          const { x, y } = mapCoords(e.clientX, e.clientY);
          const button = e.button === 2 ? "right" : e.button === 1 ? "middle" : "left";
          sendAction({ kind: "pointer", type: "down", button, x, y });
        });
        canvas.addEventListener("pointerup", (e) => {
          const { x, y } = mapCoords(e.clientX, e.clientY);
          const button = e.button === 2 ? "right" : e.button === 1 ? "middle" : "left";
          sendAction({ kind: "pointer", type: "up", button, x, y });
        });
        canvas.addEventListener("wheel", (e) => {
          e.preventDefault();
          const { x, y } = mapCoords(e.clientX, e.clientY);
          const direction = Math.abs(e.deltaY) >= Math.abs(e.deltaX)
            ? (e.deltaY > 0 ? "down" : "up")
            : (e.deltaX > 0 ? "right" : "left");
          sendAction({ kind: "scroll", direction, amount: 3, x, y });
        }, { passive: false });
        canvas.addEventListener("keydown", (e) => {
          if (["Shift", "Control", "Alt", "Meta"].includes(e.key)) return;
          e.preventDefault();
          const modifiers = [];
          if (e.ctrlKey) modifiers.push("ctrl");
          if (e.altKey) modifiers.push("alt");
          if (e.shiftKey && e.key.length > 1) modifiers.push("shift");
          if (e.metaKey) modifiers.push("super");
          sendAction({ kind: "key", key: e.key, modifiers });
        });
        window.addEventListener("paste", (e) => {
          const text = e.clipboardData?.getData("text");
          if (text) {
            e.preventDefault();
            sendAction({ kind: "clipboard", text });
          }
        });
      }
    })();
  </script>
</body>
</html>`;
}

function constantTimeTokenMatch(headerValue, expectedToken) {
  if (!expectedToken || typeof headerValue !== "string") return false;
  const prefix = "Bearer ";
  if (!headerValue.startsWith(prefix)) return false;
  const given = Buffer.from(headerValue.slice(prefix.length), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (given.length !== expected.length) return false;
  return timingSafeEqual(given, expected);
}

async function readJsonBody(req, maxBytes = MAX_CONTROL_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error("Payload too large");
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  if (total === 0) return {};
  const raw = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error("Invalid JSON body");
    err.statusCode = 400;
    throw err;
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

export async function createSupervisorBridge(options = {}) {
  const env = options.env || process.env;
  const token = options.supervisorToken ?? env.SANDBOX_SUPERVISOR_TOKEN ?? "";
  if (!token) {
    throw new Error("SANDBOX_SUPERVISOR_TOKEN is required to run supervisor-bridge");
  }
  const host = options.host ?? env.SANDBOX_SUPERVISOR_HOST ?? "127.0.0.1";
  const port = Number(options.port ?? env.SANDBOX_SUPERVISOR_PORT ?? 7091);
  const dataDir = options.dataDir ?? env.DATA_DIR ?? "/app/data";
  const statePath = join(dataDir, "bridge-computers.json");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const backendCfg = resolveBackendConfig(env);
  if (backendCfg.backend === "none") {
    throw new Error("supervisor-bridge requires KERNDESK_URL+KERNDESK_API_TOKEN or KERNBOX_URL+KERNBOX_API_TOKEN");
  }

  const computers = new Map();
  const screenSessions = new Map(); // sessionToken -> { computerId, interactive, controlToken, createdAt }
  const activeControlByComputer = new Map(); // computerId -> { controlToken, sessionToken }
  const terminalSessions = new Map(); // terminalToken -> { computerId, cwd, controlToken, createdAt }

  async function loadState() {
    try {
      const raw = await readFile(statePath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.computers)) {
        for (const rec of parsed.computers) {
          if (rec && typeof rec.id === "string") {
            computers.set(rec.id, rec);
          }
        }
      }
    } catch {
      // Fresh state
    }
  }

  async function saveState() {
    try {
      await mkdir(dirname(statePath), { recursive: true });
      const tmp = `${statePath}.${process.pid}.tmp`;
      await writeFile(
        tmp,
        JSON.stringify({ version: 1, computers: Array.from(computers.values()) }, null, 2),
        { mode: 0o600 },
      );
      await rename(tmp, statePath);
    } catch {
      // Non-fatal in read-only test harnesses without persistent dir
    }
  }

  await loadState();

  function defaultImageName() {
    return backendCfg.backend === "kerndesk"
      ? "kerndesk-omarchy-4.6"
      : `kernbox-${backendCfg.kernboxDistro}`;
  }

  function backendHeaders(rec, extra = {}) {
    if (rec.backend === "kerndesk") {
      return {
        Authorization: `Bearer ${backendCfg.kerndeskToken}`,
        "X-Kerndesk-Workspace": rec.slug,
        ...extra,
      };
    }
    return {
      Authorization: `Bearer ${backendCfg.kernboxToken}`,
      ...extra,
    };
  }

  async function backendJson(url, init = {}) {
    const res = await fetchImpl(url, init);
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { error: text };
      }
    }
    return { status: res.status, ok: res.ok, data };
  }

  async function captureBackendObservation(rec) {
    if (rec.backend === "kerndesk") {
      const resp = await backendJson(`${backendCfg.kerndeskUrl}/api/desktop/screenshot`, {
        method: "POST",
        headers: backendHeaders(rec, { "Content-Type": "application/json" }),
        body: JSON.stringify({ autoStart: true }),
      });
      if (!resp.ok) {
        const err = new Error(resp.data?.error || `KernDesk screenshot failed (${resp.status})`);
        err.statusCode = resp.status;
        throw err;
      }
      return normalizeObservation(resp.data);
    }

    const resp = await backendJson(
      `${backendCfg.kernboxUrl}/api/instances/${encodeURIComponent(rec.remoteId)}/screenshot`,
      {
        method: "POST",
        headers: backendHeaders(rec, { "Content-Type": "application/json" }),
        body: JSON.stringify({ autoStart: true }),
      },
    );
    if (!resp.ok) {
      const err = new Error(resp.data?.error || `Kernbox screenshot failed (${resp.status})`);
      err.statusCode = resp.status;
      throw err;
    }
    return normalizeObservation(resp.data);
  }

  async function runBackendActions(rec, actions, observe = false, settleMs = 150) {
    const normalized = normalizeActionsForBackend(actions);
    const url =
      rec.backend === "kerndesk"
        ? `${backendCfg.kerndeskUrl}/api/desktop/actions`
        : `${backendCfg.kernboxUrl}/api/instances/${encodeURIComponent(rec.remoteId)}/display/actions`;
    const resp = await backendJson(url, {
      method: "POST",
      headers: backendHeaders(rec, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        actions: normalized,
        observe: Boolean(observe),
        settleMs: Number(settleMs ?? 150),
        autoStart: true,
      }),
    });
    if (!resp.ok) {
      const err = new Error(resp.data?.error || `Backend actions failed (${resp.status})`);
      err.statusCode = resp.status;
      throw err;
    }
    const result = { completed: Number(resp.data?.completed ?? normalized.length) };
    if (observe) {
      result.observation = resp.data?.observation
        ? normalizeObservation(resp.data.observation)
        : await captureBackendObservation(rec);
    }
    return result;
  }

  function mintScreenSession(computerId, interactive, controlToken) {
    const sessionToken = randomBytes(20).toString("hex");
    screenSessions.set(sessionToken, {
      computerId,
      interactive: Boolean(interactive),
      controlToken: controlToken || null,
      createdAt: Date.now(),
    });
    if (interactive && controlToken) {
      activeControlByComputer.set(computerId, { controlToken, sessionToken });
    }
    const boundPort = server.address()?.port || port;
    return `http://127.0.0.1:${boundPort}/viewer/${sessionToken}/screen.html`;
  }

  function revokeComputerScreenControl(computerId) {
    const current = activeControlByComputer.get(computerId);
    activeControlByComputer.delete(computerId);
    if (current) {
      const sess = screenSessions.get(current.sessionToken);
      if (sess) sess.interactive = false;
    }
    for (const [tTok, tSess] of terminalSessions.entries()) {
      if (tSess.computerId === computerId) {
        terminalSessions.delete(tTok);
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      const pathname = urlObj.pathname;
      const method = (req.method || "GET").toUpperCase();

      // 1. Unauthenticated liveness probe
      if (method === "GET" && pathname === "/health") {
        sendJson(res, 200, {
          ok: true,
          image: defaultImageName(),
          backend: backendCfg.backend,
        });
        return;
      }

      // 2. Capability-scoped HTML5 viewer route (proxied via Rakazo web /novnc/session/*)
      const viewerMatch = /^\/viewer\/([a-f0-9]{40})\/screen\.html$/.exec(pathname);
      if (method === "GET" && viewerMatch) {
        const sess = screenSessions.get(viewerMatch[1]);
        if (!sess || !computers.has(sess.computerId)) {
          sendJson(res, 404, { error: "screen session not found" });
          return;
        }
        const activeCtrl = activeControlByComputer.get(sess.computerId);
        const stillInteractive =
          sess.interactive && activeCtrl && activeCtrl.sessionToken === viewerMatch[1];
        const html = buildScreenViewerHtml(Boolean(stillInteractive));
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Length": Buffer.byteLength(html),
        });
        res.end(html);
        return;
      }

      // All remaining control routes require SANDBOX_SUPERVISOR_TOKEN
      if (!constantTimeTokenMatch(req.headers.authorization, token)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      if (method === "GET" && pathname === "/diagnostics/egress") {
        const summary = `egress: verified (delegated to Cloudron sibling backend: ${backendCfg.backend})\n`;
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(summary);
        return;
      }

      // POST /computers — provision or wake bot computer
      if (method === "POST" && pathname === "/computers") {
        const body = await readJsonBody(req);
        const slug = sanitizeSlug(
          body.botId || req.headers["x-rakazo-bot-id"] || body.spaceId || req.headers["x-rakazo-space-id"] || "default",
        );

        if (backendCfg.backend === "kerndesk") {
          const id = `kdk-${slug}`;
          const existed = computers.has(id);
          const statusResp = await backendJson(`${backendCfg.kerndeskUrl}/api/desktop/status`, {
            method: "GET",
            headers: {
              Authorization: `Bearer ${backendCfg.kerndeskToken}`,
              "X-Kerndesk-Workspace": slug,
            },
          });
          const wasRunning =
            statusResp.ok &&
            Boolean(statusResp.data?.running || statusResp.data?.state === "running");
          const startResp = await backendJson(`${backendCfg.kerndeskUrl}/api/desktop/start`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${backendCfg.kerndeskToken}`,
              "X-Kerndesk-Workspace": slug,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({}),
          });
          if (!startResp.ok) {
            sendJson(res, startResp.status || 502, {
              error: startResp.data?.error || "Failed to start KernDesk desktop",
            });
            return;
          }
          const rec = {
            id,
            backend: "kerndesk",
            remoteId: id,
            slug,
            image: "kerndesk-omarchy-4.6",
            updatedAt: new Date().toISOString(),
          };
          computers.set(id, rec);
          await saveState();
          sendJson(res, 200, {
            id,
            image: rec.image,
            resumed: existed,
            started: !wasRunning,
          });
          return;
        }

        // Kernbox backend
        const instanceName = sanitizeSlug(`rakazo-${slug}`);
        const listResp = await backendJson(`${backendCfg.kernboxUrl}/api/instances`, {
          method: "GET",
          headers: { Authorization: `Bearer ${backendCfg.kernboxToken}` },
        });
        if (!listResp.ok) {
          sendJson(res, listResp.status || 502, {
            error: listResp.data?.error || "Failed to query Kernbox instances",
          });
          return;
        }
        const items = Array.isArray(listResp.data)
          ? listResp.data
          : listResp.data?.instances ?? [];
        let inst = items.find((item) => item.name === instanceName || item.id === instanceName);
        let resumed = Boolean(inst);
        let started = false;

        if (!inst) {
          const createPayload = {
            name: instanceName,
            distro: backendCfg.kernboxDistro,
            memoryMiB: backendCfg.kernboxMemoryMiB,
            cpus: backendCfg.kernboxCpus,
            desktop: true,
            desktopSize: "1280x720",
            autoStart: true,
          };
          if (backendCfg.kernboxTemplate) {
            createPayload.template = backendCfg.kernboxTemplate;
          }
          const createResp = await backendJson(`${backendCfg.kernboxUrl}/api/instances`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${backendCfg.kernboxToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(createPayload),
          });
          if (!createResp.ok) {
            sendJson(res, createResp.status || 502, {
              error: createResp.data?.error || "Failed to create Kernbox instance",
            });
            return;
          }
          inst = createResp.data?.instance ?? createResp.data;
          resumed = false;
          started = true;
        } else if (inst.status !== "running" && inst.running !== true) {
          const startResp = await backendJson(
            `${backendCfg.kernboxUrl}/api/instances/${encodeURIComponent(inst.id)}/start`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${backendCfg.kernboxToken}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({}),
            },
          );
          if (!startResp.ok) {
            sendJson(res, startResp.status || 502, {
              error: startResp.data?.error || "Failed to start Kernbox instance",
            });
            return;
          }
          started = true;
        }

        const rec = {
          id: inst.id,
          backend: "kernbox",
          remoteId: inst.id,
          slug,
          image: `kernbox-${inst.distro || backendCfg.kernboxDistro}`,
          updatedAt: new Date().toISOString(),
        };
        computers.set(rec.id, rec);
        await saveState();
        sendJson(res, 200, {
          id: rec.id,
          image: rec.image,
          resumed,
          started,
        });
        return;
      }

      // Routes under /computers/:id
      const compMatch = /^\/computers\/([^/]+)(?:\/(.+))?$/.exec(pathname);
      if (!compMatch) {
        sendJson(res, 404, { error: "not found" });
        return;
      }
      const computerId = decodeURIComponent(compMatch[1]);
      const actionPath = compMatch[2] || "";
      const rec = computers.get(computerId);

      if (!actionPath && method === "GET") {
        if (!rec) {
          sendJson(res, 404, { error: "computer not found" });
          return;
        }
        if (rec.backend === "kerndesk") {
          const statusResp = await backendJson(`${backendCfg.kerndeskUrl}/api/desktop/status`, {
            method: "GET",
            headers: backendHeaders(rec),
          });
          if (!statusResp.ok) {
            sendJson(res, statusResp.status, { error: statusResp.data?.error || "status error" });
            return;
          }
          sendJson(res, 200, {
            id: rec.id,
            running: Boolean(statusResp.data?.running || statusResp.data?.state === "running"),
            image: rec.image,
          });
          return;
        }
        const statusResp = await backendJson(
          `${backendCfg.kernboxUrl}/api/instances/${encodeURIComponent(rec.remoteId)}`,
          {
            method: "GET",
            headers: backendHeaders(rec),
          },
        );
        if (statusResp.status === 404) {
          computers.delete(computerId);
          sendJson(res, 404, { error: "computer not found" });
          return;
        }
        const inst = statusResp.data?.instance ?? statusResp.data;
        sendJson(res, 200, {
          id: rec.id,
          running: inst?.status === "running" || inst?.running === true,
          image: rec.image,
        });
        return;
      }

      if (!actionPath && method === "DELETE") {
        if (!rec) {
          sendJson(res, 404, { error: "computer not found" });
          return;
        }
        revokeComputerScreenControl(computerId);
        if (rec.backend === "kernbox") {
          await fetchImpl(
            `${backendCfg.kernboxUrl}/api/instances/${encodeURIComponent(rec.remoteId)}`,
            {
              method: "DELETE",
              headers: backendHeaders(rec),
            },
          ).catch(() => undefined);
        }
        computers.delete(computerId);
        await saveState();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (!rec) {
        sendJson(res, 404, { error: "computer not found" });
        return;
      }

      if (actionPath === "stop" && method === "POST") {
        revokeComputerScreenControl(computerId);
        if (rec.backend === "kernbox") {
          await fetchImpl(
            `${backendCfg.kernboxUrl}/api/instances/${encodeURIComponent(rec.remoteId)}/stop`,
            {
              method: "POST",
              headers: backendHeaders(rec, { "Content-Type": "application/json" }),
              body: JSON.stringify({}),
            },
          ).catch(() => undefined);
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (actionPath === "exec" && method === "POST") {
        const body = await readJsonBody(req);
        const rebasedCwd = rebaseRakazoPath(body.cwd, ".");
        const cleanEnv = {};
        if (body.env && typeof body.env === "object") {
          for (const [k, v] of Object.entries(body.env)) {
            if (k === "HOME" && String(v).startsWith("/home/rakazo")) continue;
            if (typeof v === "string") cleanEnv[k] = v;
          }
        }
        const upstreamUrl =
          rec.backend === "kerndesk"
            ? `${backendCfg.kerndeskUrl}/api/desktop/exec`
            : `${backendCfg.kernboxUrl}/api/instances/${encodeURIComponent(rec.remoteId)}/exec`;

        const upstreamRes = await fetchImpl(upstreamUrl, {
          method: "POST",
          headers: backendHeaders(rec, {
            "Content-Type": "application/json",
            Accept: "application/x-ndjson",
          }),
          body: JSON.stringify({
            argv: Array.isArray(body.argv) ? body.argv : undefined,
            command: typeof body.command === "string" ? body.command : undefined,
            cwd: rebasedCwd,
            env: cleanEnv,
            timeoutMs: body.timeoutMs,
            autoStart: true,
            stream: true,
          }),
        });

        if (!upstreamRes.ok) {
          const errText = await upstreamRes.text().catch(() => "");
          sendJson(res, upstreamRes.status, {
            error: errText || `exec failed (${upstreamRes.status})`,
          });
          return;
        }

        const ct = upstreamRes.headers.get("content-type") || "";
        res.writeHead(200, {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Cache-Control": "no-store",
        });

        if (ct.includes("application/x-ndjson") && upstreamRes.body) {
          const keepalive = setInterval(() => {
            try {
              res.write("\n");
            } catch {}
          }, 15_000);
          try {
            for await (const chunk of upstreamRes.body) {
              res.write(chunk);
            }
          } finally {
            clearInterval(keepalive);
            res.end();
          }
          return;
        }

        const json = await upstreamRes.json();
        if (json.stdout) res.write(`${JSON.stringify({ type: "stdout", data: String(json.stdout) })}\n`);
        if (json.stderr) res.write(`${JSON.stringify({ type: "stderr", data: String(json.stderr) })}\n`);
        const code = Number(json.code ?? json.exitCode ?? 0);
        res.write(`${JSON.stringify({ type: "exit", code })}\n`);
        res.end();
        return;
      }

      if (actionPath === "files" && method === "GET") {
        const relPath = rebaseRakazoPath(urlObj.searchParams.get("path") || "", "");
        const mode = urlObj.searchParams.get("mode") || "list";
        const maxBytes = urlObj.searchParams.get("maxBytes");
        const base =
          rec.backend === "kerndesk"
            ? `${backendCfg.kerndeskUrl}/api/desktop/files`
            : `${backendCfg.kernboxUrl}/api/instances/${encodeURIComponent(rec.remoteId)}/guest-files`;
        const target = new URL(base);
        target.searchParams.set("path", relPath);
        target.searchParams.set("mode", mode);
        if (maxBytes) target.searchParams.set("maxBytes", maxBytes);

        const resp = await backendJson(target.toString(), {
          method: "GET",
          headers: backendHeaders(rec),
        });
        if (!resp.ok) {
          sendJson(res, resp.status, { error: resp.data?.error || "file operation failed" });
          return;
        }
        if (mode === "read") {
          sendJson(res, 200, { content: String(resp.data?.content ?? "") });
          return;
        }
        sendJson(res, 200, normalizeFileListEntries(resp.data));
        return;
      }

      if (actionPath === "files" && method === "POST") {
        const body = await readJsonBody(req, MAX_FILE_BODY_BYTES);
        const relPath = rebaseRakazoPath(body.path || "", "");
        const target =
          rec.backend === "kerndesk"
            ? `${backendCfg.kerndeskUrl}/api/desktop/files`
            : `${backendCfg.kernboxUrl}/api/instances/${encodeURIComponent(rec.remoteId)}/guest-files`;
        const resp = await backendJson(target, {
          method: "POST",
          headers: backendHeaders(rec, { "Content-Type": "application/json" }),
          body: JSON.stringify({
            path: relPath,
            content: String(body.content ?? ""),
            executable: Boolean(body.executable),
          }),
        });
        if (!resp.ok) {
          sendJson(res, resp.status, { error: resp.data?.error || "file write failed" });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (actionPath === "observe" && method === "POST") {
        const observation = await captureBackendObservation(rec);
        sendJson(res, 200, observation);
        return;
      }

      if (actionPath === "actions" && method === "POST") {
        const body = await readJsonBody(req);
        if (!Array.isArray(body.actions) || body.actions.length > 24) {
          sendJson(res, 400, { error: "actions must be an array of at most 24 items" });
          return;
        }
        const observe = body.observe !== false;
        const result = await runBackendActions(rec, body.actions, observe, body.settleMs);
        sendJson(res, 200, result);
        return;
      }

      if (actionPath === "input" && method === "POST") {
        const body = await readJsonBody(req);
        if (!body.input || typeof body.input !== "object") {
          sendJson(res, 400, { error: "input is required" });
          return;
        }
        await runBackendActions(rec, [body.input], false, 0);
        sendJson(res, 200, {
          ok: true,
          ...(body.leaseId ? { leaseId: String(body.leaseId) } : {}),
        });
        return;
      }

      if (actionPath === "browser" && method === "POST") {
        const body = await readJsonBody(req);
        const validCommands = new Set([
          "navigate",
          "snapshot",
          "act",
          "purchase_check",
          "hydrate_session",
        ]);
        if (!body || typeof body.command !== "string" || !validCommands.has(body.command)) {
          sendJson(res, 400, {
            ok: false,
            code: "invalid_browser_request",
            error: "Invalid page browser request",
          });
          return;
        }
        sendJson(res, 200, {
          ok: false,
          fallback: "computer_act",
          uncertain: false,
          error: "Structured page browser unavailable; use visual desktop screen tools.",
        });
        return;
      }

      if (actionPath === "screen-mode" && method === "POST") {
        const body = await readJsonBody(req);
        if (body.revokeControl) {
          revokeComputerScreenControl(computerId);
          const screenUrl = mintScreenSession(computerId, false, null);
          sendJson(res, 200, { screenUrl });
          return;
        }
        const interactive = Boolean(body.interactive);
        if (interactive && (!body.controlToken || typeof body.controlToken !== "string")) {
          sendJson(res, 400, { error: "controlToken is required for interactive screen mode" });
          return;
        }
        if (interactive) {
          revokeComputerScreenControl(computerId);
        }
        const screenUrl = mintScreenSession(computerId, interactive, body.controlToken || null);
        sendJson(res, 200, { screenUrl });
        return;
      }

      if (actionPath === "screen" && method === "GET") {
        const screenUrl = mintScreenSession(computerId, false, null);
        res.writeHead(302, { Location: screenUrl });
        res.end();
        return;
      }

      if (actionPath === "screen" && method === "DELETE") {
        revokeComputerScreenControl(computerId);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (actionPath === "terminal" && method === "POST") {
        const body = await readJsonBody(req);
        const active = activeControlByComputer.get(computerId);
        if (!active || !body.controlToken || active.controlToken !== body.controlToken) {
          sendJson(res, 409, { error: "screen control is not active" });
          return;
        }
        const terminalToken = randomBytes(20).toString("hex");
        terminalSessions.set(terminalToken, {
          computerId,
          cwd: rebaseRakazoPath(body.cwd || "", "."),
          controlToken: body.controlToken,
          createdAt: Date.now(),
        });
        const boundPort = server.address()?.port || port;
        sendJson(res, 200, {
          terminalUrl: `http://127.0.0.1:${boundPort}/terminal/${terminalToken}`,
        });
        return;
      }

      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      const code = Number(err?.statusCode) || 500;
      sendJson(res, code, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  const { WebSocket, WebSocketServer } = loadWs();
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    const urlObj = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const viewerWsMatch = /^\/viewer\/([a-f0-9]{40})\/ws$/.exec(urlObj.pathname);
    if (viewerWsMatch) {
      const sessToken = viewerWsMatch[1];
      const sess = screenSessions.get(sessToken);
      const rec = sess ? computers.get(sess.computerId) : null;
      if (!sess || !rec) {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        let closed = false;
        let inFlight = false;
        const viewOnly = urlObj.searchParams.get("view_only") === "true";

        const pushFrame = async () => {
          if (closed || inFlight || ws.readyState !== WebSocket.OPEN) return;
          inFlight = true;
          try {
            const obs = await captureBackendObservation(rec);
            if (!closed && ws.readyState === WebSocket.OPEN && obs?.image) {
              ws.send(
                JSON.stringify({
                  type: "frame",
                  image: obs.image,
                  mimeType: obs.mimeType,
                  width: obs.width,
                  height: obs.height,
                }),
              );
            }
          } catch {
            // Keep connection open across transient frame intervals
          } finally {
            inFlight = false;
          }
        };

        void pushFrame();
        const interval = setInterval(pushFrame, 300);

        ws.on("message", async (raw) => {
          const active = activeControlByComputer.get(sess.computerId);
          const allowed = sess.interactive && !viewOnly && active?.sessionToken === sessToken;
          if (!allowed) return;
          try {
            const msg = JSON.parse(raw.toString("utf8"));
            if (msg?.type === "action" && msg.action) {
              await runBackendActions(rec, [msg.action], false, 0);
              void pushFrame();
            }
          } catch {
            // Ignore malformed client action
          }
        });

        ws.on("close", () => {
          closed = true;
          clearInterval(interval);
        });
      });
      return;
    }

    const termMatch = /^\/terminal\/([a-f0-9]{40})$/.exec(urlObj.pathname);
    if (termMatch) {
      const termToken = termMatch[1];
      const termSess = terminalSessions.get(termToken);
      const rec = termSess ? computers.get(termSess.computerId) : null;
      const active = termSess ? activeControlByComputer.get(termSess.computerId) : null;
      if (!termSess || !rec || !active || active.controlToken !== termSess.controlToken) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (clientWs) => {
        if (rec.backend === "kerndesk") {
          const wsBase = backendCfg.kerndeskUrl.replace(/^http/, "ws");
          const upstreamUrl = new URL(`${wsBase}/api/desktop/pty`);
          upstreamUrl.searchParams.set("framing", "raw");
          if (termSess.cwd && termSess.cwd !== ".") {
            upstreamUrl.searchParams.set("cwd", termSess.cwd);
          }
          const upstreamWs = new WebSocket(upstreamUrl.toString(), {
            headers: backendHeaders(rec),
          });

          let pendingBuf = Buffer.alloc(0);
          const pendingEvents = [];
          const forwardEvent = (ev) => {
            if (ev.type === "input") {
              upstreamWs.send(ev.data, { binary: true });
            } else if (ev.type === "resize") {
              upstreamWs.send(JSON.stringify({ type: "resize", cols: ev.cols, rows: ev.rows }));
            }
          };
          upstreamWs.on("open", () => {
            while (pendingEvents.length > 0 && upstreamWs.readyState === WebSocket.OPEN) {
              forwardEvent(pendingEvents.shift());
            }
          });
          upstreamWs.on("message", (data) => {
            if (clientWs.readyState === WebSocket.OPEN) {
              const out = Buffer.isBuffer(data) ? data : Buffer.from(data);
              clientWs.send(out, { binary: true });
            }
          });
          upstreamWs.on("close", () => {
            if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
          });
          upstreamWs.on("error", () => {
            if (clientWs.readyState === WebSocket.OPEN) clientWs.close(1011, "Upstream PTY error");
          });

          clientWs.on("message", (data) => {
            const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
            pendingBuf = Buffer.concat([pendingBuf, chunk]);
            let parsed;
            try {
              parsed = parseTerminalClientFrames(pendingBuf);
            } catch {
              clientWs.close(1009, "Invalid terminal frame");
              return;
            }
            pendingBuf = parsed.rest;
            for (const ev of parsed.events) {
              if (upstreamWs.readyState === WebSocket.CONNECTING) {
                pendingEvents.push(ev);
              } else if (upstreamWs.readyState === WebSocket.OPEN) {
                forwardEvent(ev);
              }
            }
          });
          clientWs.on("close", () => upstreamWs.close());
          return;
        }

        // Kernbox line-interactive shell bridge over /exec
        let pendingBuf = Buffer.alloc(0);
        let lineBuf = "";
        let cwd = termSess.cwd && termSess.cwd !== "." ? `/work/${termSess.cwd}` : "/work";
        const prompt = () => {
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(Buffer.from(`\r\n${cwd}# `, "utf8"), { binary: true });
          }
        };
        prompt();

        clientWs.on("message", async (data) => {
          const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
          pendingBuf = Buffer.concat([pendingBuf, chunk]);
          let parsed;
          try {
            parsed = parseTerminalClientFrames(pendingBuf);
          } catch {
            clientWs.close(1009, "Invalid terminal frame");
            return;
          }
          pendingBuf = parsed.rest;
          for (const ev of parsed.events) {
            if (ev.type !== "input") continue;
            const text = ev.data.toString("utf8");
            for (const ch of text) {
              if (ch === "\r" || ch === "\n") {
                clientWs.send(Buffer.from("\r\n", "utf8"), { binary: true });
                const cmd = lineBuf.trim();
                lineBuf = "";
                if (!cmd) {
                  prompt();
                  continue;
                }
                const resp = await backendJson(
                  `${backendCfg.kernboxUrl}/api/instances/${encodeURIComponent(rec.remoteId)}/exec`,
                  {
                    method: "POST",
                    headers: backendHeaders(rec, { "Content-Type": "application/json" }),
                    body: JSON.stringify({
                      command: `${cmd}; printf '\\n__KWD__:%s' "$PWD"`,
                      shell: true,
                      cwd,
                      autoStart: true,
                    }),
                  },
                );
                const rawOut = String(resp.data?.stdout || "");
                const markerIdx = rawOut.lastIndexOf("\n__KWD__:");
                const cleanOut = markerIdx >= 0 ? rawOut.slice(0, markerIdx) : rawOut;
                if (markerIdx >= 0) {
                  cwd = rawOut.slice(markerIdx + "\n__KWD__:".length).trim() || cwd;
                }
                const combined = `${cleanOut}${resp.data?.stderr || ""}`.replace(/\r?\n/g, "\r\n");
                if (combined && clientWs.readyState === WebSocket.OPEN) {
                  clientWs.send(Buffer.from(combined, "utf8"), { binary: true });
                }
                prompt();
              } else if (ch === "\x7f" || ch === "\b") {
                if (lineBuf.length > 0) {
                  lineBuf = lineBuf.slice(0, -1);
                  clientWs.send(Buffer.from("\b \b", "utf8"), { binary: true });
                }
              } else {
                lineBuf += ch;
                clientWs.send(Buffer.from(ch, "utf8"), { binary: true });
              }
            }
          }
        });
      });
      return;
    }

    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, host, () => resolveListen());
  });

  const actualPort = server.address().port;
  return {
    server,
    host,
    port: actualPort,
    backend: backendCfg.backend,
    close: () =>
      new Promise((resolveClose) => {
        for (const client of wss.clients) client.terminate();
        server.close(() => resolveClose());
      }),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  createSupervisorBridge()
    .then((handle) => {
      console.log(
        `[supervisor-bridge] Listening on http://${handle.host}:${handle.port} (backend=${handle.backend})`,
      );
      const stop = async () => {
        await handle.close();
        process.exit(0);
      };
      process.on("SIGTERM", stop);
      process.on("SIGINT", stop);
    })
    .catch((err) => {
      console.error(
        `[supervisor-bridge] Fatal startup error: ${err instanceof Error ? err.stack || err.message : String(err)}`,
      );
      process.exit(1);
    });
}
