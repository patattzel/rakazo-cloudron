import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_POLL_INTERVAL_MS = 15_000;
const MIN_POLL_INTERVAL_MS = 3_000;
const DEFAULT_MAX_MESSAGE_BYTES = 25 * 1024 * 1024; // Rakazo's 25 MiB inbound limit
const INITIAL_RECONNECT_MS = 2_000;
const MAX_RECONNECT_MS = 60_000;

function loadImapFlow() {
  const anchors = [import.meta.url, "/app/cloudron/package.json"];
  for (const anchor of anchors) {
    try {
      const req = createRequire(anchor);
      return req("imapflow").ImapFlow;
    } catch {
      // Try next resolution anchor
    }
  }
  throw new Error("Unable to resolve 'imapflow' module");
}

function parseBool(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return fallback;
  }
  const norm = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(norm)) return true;
  if (["0", "false", "no", "off"].includes(norm)) return false;
  return fallback;
}

function normalizeDomain(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^@+/, "")
    .replace(/\.+$/, "");
}

function domainOfEmail(address) {
  const str = String(address || "").trim().toLowerCase();
  const at = str.lastIndexOf("@");
  if (at <= 0 || at === str.length - 1) return "";
  return normalizeDomain(str.slice(at + 1));
}

function isInternalCloudronMailHost(host, env) {
  const h = String(host || "").trim().toLowerCase();
  if (!h) return false;
  const known = [
    env.CLOUDRON_MAIL_IMAP_SERVER,
    env.CLOUDRON_MAIL_SMTP_SERVER,
    "mail",
  ]
    .map((v) => String(v || "").trim().toLowerCase())
    .filter(Boolean);
  return known.includes(h);
}

/**
 * Resolves Cloudron native + config.env settings for inbound and outbound bot email.
 * Safe by default: remains "off" unless explicitly enabled or configured with credentials.
 */
export function resolveBotEmailConfig(env = process.env) {
  const rawMode = String(env.BOT_EMAIL_MODE || "auto").trim().toLowerCase();
  const enabledFlag = parseBool(env.BOT_EMAIL_ENABLED, false);

  const explicitImapUser = String(env.BOT_EMAIL_IMAP_USER || "").trim();
  const explicitImapPass = String(env.BOT_EMAIL_IMAP_PASSWORD || "").trim();
  const hasExplicitImapCreds = Boolean(explicitImapUser && explicitImapPass);

  const cloudronImapHost = String(env.CLOUDRON_MAIL_IMAP_SERVER || "").trim();
  const cloudronSmtpHost = String(env.CLOUDRON_MAIL_SMTP_SERVER || "").trim();
  const cloudronImapUser = String(env.CLOUDRON_MAIL_IMAP_USERNAME || "").trim();
  const cloudronImapPass = String(env.CLOUDRON_MAIL_IMAP_PASSWORD || "").trim();
  const hasCloudronRecvmail = Boolean(cloudronImapHost && cloudronImapUser && cloudronImapPass);

  const explicitDomain = normalizeDomain(env.BOT_EMAIL_DOMAIN || env.INBOUND_EMAIL_DOMAIN || "");
  const cloudronToDomain = normalizeDomain(env.CLOUDRON_MAIL_TO_DOMAIN || "");
  const explicitSecret = String(env.INBOUND_EMAIL_SECRET || "").trim();
  const fallbackSecret = String(env.RAKAZO_DEFAULT_INBOUND_EMAIL_SECRET || "").trim();

  const resolvedImapUser = explicitImapUser || (enabledFlag || rawMode === "imap" || rawMode === "cloudron" ? cloudronImapUser : "");
  const resolvedImapPass = explicitImapPass || (enabledFlag || rawMode === "imap" || rawMode === "cloudron" ? cloudronImapPass : "");
  const resolvedImapHost =
    String(env.BOT_EMAIL_IMAP_HOST || "").trim() ||
    cloudronImapHost ||
    cloudronSmtpHost ||
    "";

  let mode = "off";
  if (["off", "none", "disabled"].includes(rawMode)) {
    mode = "off";
  } else if (rawMode === "webhook") {
    mode = "webhook";
  } else if (rawMode === "imap" || rawMode === "cloudron") {
    mode = "imap";
  } else if (rawMode === "auto") {
    if (hasExplicitImapCreds || (enabledFlag && hasCloudronRecvmail)) {
      mode = "imap";
    } else if (enabledFlag && resolvedImapHost && resolvedImapUser && resolvedImapPass) {
      mode = "imap";
    } else if (explicitDomain && explicitSecret) {
      mode = "webhook";
    } else {
      mode = "off";
    }
  } else {
    throw new Error(`Invalid BOT_EMAIL_MODE "${env.BOT_EMAIL_MODE}". Expected auto, imap, cloudron, webhook, or off.`);
  }

  let domain = "";
  let inboundSecret = "";
  let imap = null;

  if (mode === "webhook") {
    domain = explicitDomain;
    inboundSecret = explicitSecret || fallbackSecret;
    if (!domain) {
      throw new Error("BOT_EMAIL_MODE=webhook requires INBOUND_EMAIL_DOMAIN (or BOT_EMAIL_DOMAIN).");
    }
    if (!inboundSecret) {
      throw new Error("BOT_EMAIL_MODE=webhook requires INBOUND_EMAIL_SECRET.");
    }
  } else if (mode === "imap") {
    domain = explicitDomain || cloudronToDomain || domainOfEmail(resolvedImapUser);
    inboundSecret = explicitSecret || fallbackSecret;

    if (!domain) {
      throw new Error(
        "Cloudron bot email IMAP mode requires BOT_EMAIL_DOMAIN (or INBOUND_EMAIL_DOMAIN / CLOUDRON_MAIL_TO_DOMAIN).",
      );
    }
    if (!resolvedImapHost) {
      throw new Error(
        "Cloudron bot email IMAP mode requires BOT_EMAIL_IMAP_HOST (or Cloudron recvmail/sendmail addon).",
      );
    }
    if (!resolvedImapUser || !resolvedImapPass) {
      throw new Error(
        "Cloudron bot email IMAP mode requires BOT_EMAIL_IMAP_USER and BOT_EMAIL_IMAP_PASSWORD (or Cloudron recvmail addon).",
      );
    }
    if (!inboundSecret) {
      throw new Error("Cloudron bot email IMAP mode requires INBOUND_EMAIL_SECRET.");
    }

    const internalHost = isInternalCloudronMailHost(resolvedImapHost, env);
    const explicitPort = String(env.BOT_EMAIL_IMAP_PORT || "").trim();
    const explicitTls = env.BOT_EMAIL_IMAP_TLS;
    const cloudronImapsPort = Number(env.CLOUDRON_MAIL_IMAPS_PORT || 0);
    const cloudronPlainPort = Number(env.CLOUDRON_MAIL_IMAP_PORT || 0);

    let port;
    let secure;
    if (explicitPort) {
      port = Number(explicitPort);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        throw new Error(`Invalid BOT_EMAIL_IMAP_PORT "${explicitPort}".`);
      }
      const defaultSecure = port !== 143 && (cloudronPlainPort === 0 || port !== cloudronPlainPort);
      secure = parseBool(explicitTls, defaultSecure);
    } else if (internalHost) {
      const wantTls = parseBool(explicitTls, true);
      if (wantTls) {
        port = cloudronImapsPort > 0 ? cloudronImapsPort : 9993;
        secure = true;
      } else {
        port = cloudronPlainPort > 0 ? cloudronPlainPort : 143;
        secure = false;
      }
    } else {
      secure = parseBool(explicitTls, true);
      port = secure ? 993 : 143;
    }

    const rejectUnauthorized = parseBool(
      env.BOT_EMAIL_IMAP_TLS_REJECT_UNAUTHORIZED,
      !internalHost,
    );

    const processedAction = String(env.BOT_EMAIL_IMAP_PROCESSED_ACTION || "seen")
      .trim()
      .toLowerCase();
    if (!["seen", "archive", "delete"].includes(processedAction)) {
      throw new Error(
        `Invalid BOT_EMAIL_IMAP_PROCESSED_ACTION "${env.BOT_EMAIL_IMAP_PROCESSED_ACTION}". Expected seen, archive, or delete.`,
      );
    }

    const rawPollMs = Number(env.BOT_EMAIL_IMAP_POLL_INTERVAL_MS || DEFAULT_POLL_INTERVAL_MS);
    const pollIntervalMs = Number.isFinite(rawPollMs)
      ? Math.max(MIN_POLL_INTERVAL_MS, Math.round(rawPollMs))
      : DEFAULT_POLL_INTERVAL_MS;

    const ignoreAddresses = String(env.BOT_EMAIL_IMAP_IGNORE_ADDRESSES || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    const mailboxAddress = resolvedImapUser.includes("@")
      ? resolvedImapUser.toLowerCase()
      : String(env.CLOUDRON_MAIL_TO || "").trim().toLowerCase();

    const subaddressPrefix = String(env.BOT_EMAIL_SUBADDRESS_PREFIX || "")
      .trim()
      .toLowerCase();

    imap = {
      host: resolvedImapHost,
      port,
      secure,
      rejectUnauthorized,
      user: resolvedImapUser,
      pass: resolvedImapPass,
      mailbox: String(env.BOT_EMAIL_IMAP_MAILBOX || "INBOX").trim() || "INBOX",
      pollIntervalMs,
      processedAction,
      archiveMailbox: String(env.BOT_EMAIL_IMAP_ARCHIVE_MAILBOX || "Processed").trim() || "Processed",
      skipUnmatched: parseBool(env.BOT_EMAIL_IMAP_SKIP_UNMATCHED, true),
      ignoreAddresses,
      mailboxAddress,
      subaddressPrefix,
      maxMessageBytes: Math.max(
        1024,
        Number(env.BOT_EMAIL_MAX_MESSAGE_BYTES || DEFAULT_MAX_MESSAGE_BYTES) || DEFAULT_MAX_MESSAGE_BYTES,
      ),
    };
  }

  // Outbound bot SMTP resolution
  const explicitSmtpUrl = String(env.BOT_EMAIL_SMTP_URL || "").trim();
  const useCloudronSendmail = parseBool(env.BOT_EMAIL_USE_CLOUDRON_SENDMAIL, false);
  const relayToken = String(env.BOT_EMAIL_SMTP_RELAY_TOKEN || "").trim();
  const smtpUser = String(env.BOT_EMAIL_SMTP_USER || "").trim();
  const smtpPass = String(env.BOT_EMAIL_SMTP_PASSWORD || "").trim();
  const reuseImapCreds = parseBool(env.BOT_EMAIL_SMTP_USE_IMAP_CREDENTIALS, false);
  const smtpHostOverride = String(env.BOT_EMAIL_SMTP_HOST || "").trim();
  const smtpPortOverride = String(env.BOT_EMAIL_SMTP_PORT || "").trim();

  let smtp = {
    mode: "off",
    host: "",
    port: 0,
    user: "",
    pass: "",
    url: "",
    internalCloudron: false,
  };

  if (explicitSmtpUrl) {
    smtp = {
      mode: "url",
      host: "",
      port: 0,
      user: "",
      pass: "",
      url: explicitSmtpUrl,
      internalCloudron: false,
    };
  } else if (useCloudronSendmail) {
    smtp = {
      mode: "cloudron-sendmail",
      host: cloudronSmtpHost,
      port: Number(env.CLOUDRON_MAIL_SMTPS_PORT || 2465),
      user: String(env.CLOUDRON_MAIL_SMTP_USERNAME || "").trim(),
      pass: String(env.CLOUDRON_MAIL_SMTP_PASSWORD || "").trim(),
      url: "",
      internalCloudron: true,
    };
  } else if (relayToken || (smtpUser && smtpPass) || (reuseImapCreds && imap?.user && imap?.pass)) {
    const resolvedHost = smtpHostOverride || cloudronSmtpHost || "";
    const internalCloudron = isInternalCloudronMailHost(resolvedHost, env);
    const defaultPort = internalCloudron
      ? Number(env.CLOUDRON_MAIL_SMTPS_PORT || 2465)
      : 465;
    const resolvedPort = smtpPortOverride ? Number(smtpPortOverride) : defaultPort;

    let resolvedUser = smtpUser;
    let resolvedPass = smtpPass;
    let smtpMode = "credentials";

    if (relayToken) {
      smtpMode = "relay-token";
      resolvedUser = smtpUser || (domain ? `relay@${domain}` : "");
      resolvedPass = relayToken;
    } else if (!resolvedUser && !resolvedPass && reuseImapCreds && imap) {
      resolvedUser = imap.user;
      resolvedPass = imap.pass;
    }

    if (!resolvedHost) {
      throw new Error(
        "Bot outbound SMTP requires BOT_EMAIL_SMTP_HOST (or Cloudron sendmail addon).",
      );
    }
    if (!resolvedUser || !resolvedPass) {
      throw new Error(
        "Bot outbound SMTP requires BOT_EMAIL_SMTP_USER/BOT_EMAIL_SMTP_PASSWORD or BOT_EMAIL_SMTP_RELAY_TOKEN (with BOT_EMAIL_DOMAIN).",
      );
    }
    if (!Number.isInteger(resolvedPort) || resolvedPort <= 0 || resolvedPort > 65535) {
      throw new Error(`Invalid BOT_EMAIL_SMTP_PORT "${smtpPortOverride}".`);
    }

    smtp = {
      mode: smtpMode,
      host: resolvedHost,
      port: resolvedPort,
      user: resolvedUser,
      pass: resolvedPass,
      url: "",
      internalCloudron,
    };
  }

  return {
    mode,
    domain,
    inboundSecret,
    imap,
    smtp,
  };
}

/**
 * Parses RFC 5322 headers from a raw message Buffer without modifying the raw message.
 * Returns a Map<lowercaseHeaderName, string[]>.
 */
export function parseRfc5322Headers(rawMessage) {
  const buf = Buffer.isBuffer(rawMessage) ? rawMessage : Buffer.from(rawMessage);
  let headerEnd = buf.indexOf("\r\n\r\n");
  if (headerEnd === -1) {
    headerEnd = buf.indexOf("\n\n");
  }
  const headerText = (headerEnd === -1 ? buf : buf.subarray(0, headerEnd)).toString("latin1");
  const lines = headerText.split(/\r?\n/);

  const headers = new Map();
  let currentName = null;
  let currentValue = "";

  const flush = () => {
    if (!currentName) return;
    const list = headers.get(currentName) || [];
    list.push(currentValue.trim());
    headers.set(currentName, list);
    currentName = null;
    currentValue = "";
  };

  for (const line of lines) {
    if (!line) continue;
    if ((line[0] === " " || line[0] === "\t") && currentName) {
      currentValue += ` ${line.trim()}`;
      continue;
    }
    flush();
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    currentName = line.slice(0, colon).trim().toLowerCase();
    currentValue = line.slice(colon + 1).trim();
  }
  flush();
  return headers;
}

function stripCommentsAndQuoted(value) {
  let out = "";
  let inQuotes = false;
  let commentDepth = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "\\" && (inQuotes || commentDepth > 0)) {
      i += 1;
      continue;
    }
    if (!inQuotes && ch === "(") {
      commentDepth += 1;
      out += " ";
      continue;
    }
    if (!inQuotes && ch === ")" && commentDepth > 0) {
      commentDepth -= 1;
      out += " ";
      continue;
    }
    if (commentDepth > 0) continue;
    if (ch === '"') {
      inQuotes = !inQuotes;
      out += " ";
      continue;
    }
    if (inQuotes) continue;
    out += ch;
  }
  return out;
}

const EMAIL_TOKEN_RE = /([a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)/g;

/**
 * Extracts normalized lowercase email addresses from an RFC 5322 header value.
 */
export function extractEmailAddresses(headerValue) {
  if (!headerValue) return [];
  const cleaned = stripCommentsAndQuoted(String(headerValue));
  const results = [];
  const seen = new Set();

  // Prefer angle-bracket addresses when present alongside bare text, then capture bare addresses
  const angleMatches = cleaned.matchAll(/<\s*([^<>\s]+@[^<>\s]+)\s*>/g);
  for (const m of angleMatches) {
    const addr = m[1].trim().toLowerCase().replace(/^mailto:/, "");
    if (!seen.has(addr) && EMAIL_TOKEN_RE.test(addr)) {
      EMAIL_TOKEN_RE.lastIndex = 0;
      seen.add(addr);
      results.push(addr);
    }
    EMAIL_TOKEN_RE.lastIndex = 0;
  }

  for (const m of cleaned.matchAll(EMAIL_TOKEN_RE)) {
    const addr = m[1].trim().toLowerCase();
    if (!seen.has(addr)) {
      seen.add(addr);
      results.push(addr);
    }
  }
  return results;
}

/**
 * Extracts envelope recipients recorded in Received: ... for <addr> headers (e.g. BCC catch-all).
 */
export function extractReceivedForAddresses(receivedValue) {
  if (!receivedValue) return [];
  const cleaned = stripCommentsAndQuoted(String(receivedValue));
  const results = [];
  const seen = new Set();
  const re = /\bfor\s+(?:<\s*([^<>\s;]+@[^<>\s;]+)\s*>|([a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+))/gi;
  for (const m of cleaned.matchAll(re)) {
    const addr = (m[1] || m[2] || "").trim().toLowerCase();
    if (addr && !seen.has(addr)) {
      seen.add(addr);
      results.push(addr);
    }
  }
  return results;
}

function mapSubaddress(address, domain, subaddressPrefix) {
  if (!subaddressPrefix) return address;
  const at = address.lastIndexOf("@");
  if (at <= 0) return address;
  const local = address.slice(0, at);
  const addrDomain = address.slice(at + 1);
  if (addrDomain !== domain) return address;
  const prefix = `${subaddressPrefix.toLowerCase()}+`;
  if (local.startsWith(prefix) && local.length > prefix.length) {
    const botLocal = local.slice(prefix.length).trim();
    if (botLocal) return `${botLocal}@${domain}`;
  }
  return address;
}

function canonicalBotKey(address) {
  const at = address.lastIndexOf("@");
  if (at <= 0) return address;
  const baseLocal = address.slice(0, at).split("+")[0];
  return `${baseLocal}@${address.slice(at + 1)}`;
}

/**
 * Extracts all unique Rakazo bot recipients matching `domain` from a raw RFC 5322 email.
 * Inspects envelope/catch-all headers, To/Cc headers, and Received-for clauses.
 */
export function extractInboundRecipients(rawMessage, options) {
  const domain = normalizeDomain(options?.domain || "");
  if (!domain) return [];

  const ignoreSet = new Set(
    (options?.ignoreAddresses || []).map((a) => String(a).trim().toLowerCase()).filter(Boolean),
  );
  const mailboxAddress = String(options?.mailboxAddress || "").trim().toLowerCase();
  const subaddressPrefix = String(options?.subaddressPrefix || "").trim().toLowerCase();

  const headers = parseRfc5322Headers(rawMessage);
  const orderedCandidates = [];

  // 1. Envelope / catch-all headers
  for (const name of ["x-original-to", "envelope-to", "x-envelope-to", "original-recipient", "delivered-to"]) {
    for (const val of headers.get(name) || []) {
      orderedCandidates.push(...extractEmailAddresses(val));
    }
  }

  // 2. Standard recipient headers (handles multi-bot To/Cc)
  for (const name of ["to", "cc", "resent-to", "resent-cc"]) {
    for (const val of headers.get(name) || []) {
      orderedCandidates.push(...extractEmailAddresses(val));
    }
  }

  // 3. Received "for <recipient>" trace headers (catches BCC when Delivered-To was rewritten to catch-all)
  for (const val of headers.get("received") || []) {
    orderedCandidates.push(...extractReceivedForAddresses(val));
  }

  const byBotKey = new Map();
  for (const rawAddr of orderedCandidates) {
    const mapped = mapSubaddress(rawAddr, domain, subaddressPrefix);
    if (domainOfEmail(mapped) !== domain) continue;
    if (ignoreSet.has(rawAddr) || ignoreSet.has(mapped)) continue;
    const key = canonicalBotKey(mapped);
    if (!byBotKey.has(key)) {
      byBotKey.set(key, mapped);
    }
  }

  let recipients = Array.from(byBotKey.values());
  // If the catch-all mailbox address itself appeared in Delivered-To alongside real bot recipients,
  // drop the catch-all mailbox address to avoid redundant deliveries.
  if (mailboxAddress && recipients.length > 1) {
    const filtered = recipients.filter((addr) => addr !== mailboxAddress);
    if (filtered.length > 0) {
      recipients = filtered;
    }
  }

  return recipients;
}

/**
 * Posts one untouched raw RFC 5322 message to Rakazo's local inbound email endpoint.
 */
export async function deliverRawEmailToRakazo({
  rawMessage,
  recipient,
  apiBaseUrl,
  inboundSecret,
  fetchImpl = globalThis.fetch,
}) {
  const url = new URL("/api/v1/email/inbound", apiBaseUrl);
  url.searchParams.set("to", recipient);

  try {
    const res = await fetchImpl(url.toString(), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${inboundSecret}`,
        "Content-Type": "message/rfc822",
      },
      body: rawMessage,
    });
    const text = await res.text().catch(() => "");
    if (res.status >= 200 && res.status < 300) {
      return { outcome: "delivered", status: res.status, body: text };
    }
    if (res.status === 413) {
      return { outcome: "too_large", status: res.status, body: text };
    }
    if (res.status === 401 || res.status === 403) {
      return { outcome: "unauthorized", status: res.status, body: text };
    }
    return { outcome: "retry", status: res.status, body: text };
  } catch (err) {
    return {
      outcome: "retry",
      status: 0,
      body: err instanceof Error ? err.message : String(err),
    };
  }
}

async function finalizeImapMessage(client, uid, imapCfg, logger) {
  if (imapCfg.processedAction === "delete") {
    await client.messageFlagsAdd(uid, ["\\Seen"], { uid: true });
    await client.messageDelete(uid, { uid: true });
    return;
  }
  if (imapCfg.processedAction === "archive") {
    await client.messageFlagsAdd(uid, ["\\Seen"], { uid: true });
    try {
      await client.messageMove(uid, imapCfg.archiveMailbox, { uid: true });
    } catch {
      // Auto-create archive mailbox on first move
      try {
        await client.mailboxCreate(imapCfg.archiveMailbox);
        await client.messageMove(uid, imapCfg.archiveMailbox, { uid: true });
      } catch (err) {
        logger.warn(
          `[bot-email-bridge] Could not move UID ${uid} to "${imapCfg.archiveMailbox}"; left marked Seen: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    return;
  }
  await client.messageFlagsAdd(uid, ["\\Seen"], { uid: true });
}

/**
 * Fetches all UNSEEN messages from the configured mailbox, posts each raw message to Rakazo
 * once per matching bot recipient, and marks/archives/deletes only when all deliveries settle.
 */
export async function processUnseenMessages({
  client,
  config,
  apiBaseUrl,
  fetchImpl = globalThis.fetch,
  logger = console,
}) {
  const imapCfg = config.imap;
  const stats = { checked: 0, delivered: 0, skipped: 0, deferred: 0, tooLarge: 0 };

  const lock = await client.getMailboxLock(imapCfg.mailbox);
  try {
    const uids = await client.search({ seen: false }, { uid: true });
    if (!Array.isArray(uids) || uids.length === 0) {
      return stats;
    }

    for (const uid of uids) {
      stats.checked += 1;
      const msg = await client.fetchOne(uid, { uid: true, source: true }, { uid: true });
      if (!msg || !msg.source) {
        continue;
      }

      const rawMessage = Buffer.isBuffer(msg.source) ? msg.source : Buffer.from(msg.source);
      if (rawMessage.byteLength > imapCfg.maxMessageBytes) {
        logger.warn(
          `[bot-email-bridge] Skipping UID ${uid}: message size (${rawMessage.byteLength} bytes) exceeds limit (${imapCfg.maxMessageBytes} bytes).`,
        );
        await finalizeImapMessage(client, uid, imapCfg, logger);
        stats.tooLarge += 1;
        continue;
      }

      const recipients = extractInboundRecipients(rawMessage, {
        domain: config.domain,
        ignoreAddresses: imapCfg.ignoreAddresses,
        mailboxAddress: imapCfg.mailboxAddress,
        subaddressPrefix: imapCfg.subaddressPrefix,
      });

      if (recipients.length === 0) {
        stats.skipped += 1;
        if (imapCfg.skipUnmatched) {
          await finalizeImapMessage(client, uid, imapCfg, logger);
        }
        continue;
      }

      let shouldDefer = false;
      let anyDelivered = false;
      let allTooLarge = true;

      for (const recipient of recipients) {
        const result = await deliverRawEmailToRakazo({
          rawMessage,
          recipient,
          apiBaseUrl,
          inboundSecret: config.inboundSecret,
          fetchImpl,
        });
        if (result.outcome === "delivered") {
          anyDelivered = true;
          allTooLarge = false;
        } else if (result.outcome === "too_large") {
          logger.warn(`[bot-email-bridge] Rakazo rejected UID ${uid} with 413 Payload Too Large.`);
        } else {
          allTooLarge = false;
          shouldDefer = true;
          logger.warn(
            `[bot-email-bridge] Deferred UID ${uid} (${result.outcome}, status=${result.status}); will retry on next cycle.`,
          );
          break;
        }
      }

      if (shouldDefer) {
        stats.deferred += 1;
        continue;
      }

      await finalizeImapMessage(client, uid, imapCfg, logger);
      if (allTooLarge && !anyDelivered) {
        stats.tooLarge += 1;
      } else {
        stats.delivered += 1;
      }
    }
  } finally {
    lock.release();
  }

  return stats;
}

/**
 * Starts a resilient IMAP-to-Rakazo inbound email bridge with IDLE + fallback polling.
 */
export function createBotEmailBridge(options = {}) {
  const env = options.env || process.env;
  const config = options.config || resolveBotEmailConfig(env);
  if (config.mode !== "imap" || !config.imap) {
    throw new Error(`createBotEmailBridge requires mode="imap", got "${config.mode}"`);
  }

  const apiBaseUrl =
    options.apiBaseUrl ||
    env.API_PROXY_TARGET ||
    `http://127.0.0.1:${env.API_PORT || 3100}`;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const logger = options.logger || console;

  const createImapClient =
    options.createImapClient ||
    (() => {
      const ImapFlow = loadImapFlow();
      return new ImapFlow({
        host: config.imap.host,
        port: config.imap.port,
        secure: config.imap.secure,
        auth: {
          user: config.imap.user,
          pass: config.imap.pass,
        },
        tls: {
          rejectUnauthorized: config.imap.rejectUnauthorized,
        },
        logger: false,
      });
    });

  let stopped = false;
  let activeClient = null;
  let pollTimer = null;
  let reconnectTimer = null;
  let syncing = false;
  let syncRequested = false;
  let backoffMs = INITIAL_RECONNECT_MS;

  const clearTimers = () => {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  async function syncNow() {
    if (stopped || !activeClient) return null;
    if (syncing) {
      syncRequested = true;
      return null;
    }
    syncing = true;
    try {
      let lastStats = null;
      do {
        syncRequested = false;
        if (stopped || !activeClient) break;
        lastStats = await processUnseenMessages({
          client: activeClient,
          config,
          apiBaseUrl,
          fetchImpl,
          logger,
        });
        if (lastStats.delivered > 0 || lastStats.deferred > 0 || lastStats.tooLarge > 0) {
          logger.log(
            `[bot-email-bridge] Synced mailbox=${config.imap.mailbox}: delivered=${lastStats.delivered}, deferred=${lastStats.deferred}, skipped=${lastStats.skipped}, tooLarge=${lastStats.tooLarge}.`,
          );
        }
      } while (syncRequested && !stopped && activeClient);
      return lastStats;
    } catch (err) {
      if (!stopped) {
        logger.warn(
          `[bot-email-bridge] Mailbox sync warning: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return null;
    } finally {
      syncing = false;
    }
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    const delay = backoffMs;
    backoffMs = Math.min(MAX_RECONNECT_MS, backoffMs * 2);
    logger.warn(`[bot-email-bridge] Reconnecting to IMAP in ${Math.round(delay / 1000)}s...`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connectLoop();
    }, delay);
    reconnectTimer.unref?.();
  }

  async function connectLoop() {
    if (stopped) return;
    clearTimers();

    const client = createImapClient();
    activeClient = client;

    client.on("error", (err) => {
      if (!stopped) {
        logger.warn(
          `[bot-email-bridge] IMAP connection error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });

    client.on("close", () => {
      if (activeClient === client) {
        activeClient = null;
      }
      clearTimers();
      if (!stopped) {
        scheduleReconnect();
      }
    });

    client.on("exists", () => {
      void syncNow();
    });

    try {
      await client.connect();
      backoffMs = INITIAL_RECONNECT_MS;
      logger.log(
        `[bot-email-bridge] Connected to IMAP ${config.imap.host}:${config.imap.port} (tls=${config.imap.secure}, mailbox=${config.imap.mailbox}, domain=${config.domain}, action=${config.imap.processedAction}).`,
      );
      await syncNow();

      if (!stopped && activeClient === client) {
        pollTimer = setInterval(() => {
          void syncNow();
        }, config.imap.pollIntervalMs);
        pollTimer.unref?.();
      }
    } catch (err) {
      if (activeClient === client) {
        activeClient = null;
      }
      try {
        client.close();
      } catch {
        // Ignore close error
      }
      if (!stopped) {
        logger.warn(
          `[bot-email-bridge] Failed to connect to IMAP ${config.imap.host}:${config.imap.port}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        scheduleReconnect();
      }
    }
  }

  return {
    config,
    start() {
      stopped = false;
      return connectLoop();
    },
    syncNow,
    async stop() {
      stopped = true;
      clearTimers();
      const client = activeClient;
      activeClient = null;
      if (client) {
        try {
          await client.logout();
        } catch {
          try {
            client.close();
          } catch {
            // Ignore shutdown errors
          }
        }
      }
    },
  };
}

async function main() {
  const bridge = createBotEmailBridge();
  const shutdown = async () => {
    await bridge.stop();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  await bridge.start();
  // Keep process alive across IMAP reconnect timers
  setInterval(() => {}, 1 << 30);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.stack || err.message : String(err));
    process.exit(1);
  });
}
