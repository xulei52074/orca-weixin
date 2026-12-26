#!/usr/bin/env node
/**
 * Standalone CLI helper for orca-weixin (zero third-party dependencies).
 * Lets Orca bots send text, images, videos, and files directly back to WeChat
 * using the shared ~/.orca-weixin/ state directory.
 *
 * Usage:
 *   node bin/orca-weixin.mjs send --text-file /tmp/reply.txt [--file /path/to/img.png] [--to <userId>] [--req <reqId>] [--bot <label>]
 *   node bin/orca-weixin.mjs send --text "Hello from Orca" [--file /path/to/doc.pdf]
 *   node bin/orca-weixin.mjs status
 *   node bin/orca-weixin.mjs logout
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { IlinkRateLimitError, isRateLimited, readIlinkSendBody, withIlinkCooldown } from "../src/ilink-limit.mjs";

const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
const DEFAULT_CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
const CHANNEL_VERSION = "2.4.10";
const ILINK_APP_ID = "bot";
const ILINK_APP_CLIENT_VERSION = ((2 & 0xff) << 16) | ((4 & 0xff) << 8) | (10 & 0xff);
const DEFAULT_BOT_AGENT = "OpenClaw";

const STATE_DIR = process.env.ORCA_WEIXIN_STATE_DIR?.trim()
  ? path.resolve(process.env.ORCA_WEIXIN_STATE_DIR.trim())
  : path.join(os.homedir(), ".orca-weixin");

const ACCOUNT_FILE = path.join(STATE_DIR, "account.json");
const CONFIG_FILE = path.join(STATE_DIR, "config.json");
const SYNC_BUF_FILE = path.join(STATE_DIR, "sync-buf.json");
const CONTEXT_TOKENS_FILE = path.join(STATE_DIR, "context-tokens.json");
const TYPING_TICKETS_FILE = path.join(STATE_DIR, "typing-tickets.json");
const DELIVERED_REQS_FILE = path.join(STATE_DIR, "delivered-reqs.json");
const PENDING_REQS_FILE = path.join(STATE_DIR, "pending-reqs.json");
const QUEUE_FILE = path.join(STATE_DIR, "dispatch-queue.json");
const ACTIVITY_FILE = path.join(STATE_DIR, "activity.json");
const SEEN_IDS_FILE = path.join(STATE_DIR, "seen-ids.json");
const SEND_LEDGER_FILE = path.join(STATE_DIR, "send-ledger.json");
const SEND_LEDGER_LOCK_FILE = path.join(STATE_DIR, "send-ledger.lock");
const SEND_AUDIT_FILE = path.join(STATE_DIR, "send-audit.jsonl");
const QUOTE_CACHE_FILE = path.join(STATE_DIR, "quote-cache.json");
const QUOTE_CACHE_LOCK_FILE = path.join(STATE_DIR, "quote-cache.lock");
const ALERT_STATE_FILE = path.join(STATE_DIR, "alert-state.json");
const POLL_STATE_FILE = path.join(STATE_DIR, "poll-state.json");
const WATCHDOG_STATE_FILE = path.join(STATE_DIR, "watchdog-state.json");
const INBOUND_DIR = path.join(STATE_DIR, "inbound");

const SEEN_CAP = 500;
const QUOTE_CACHE_TTL_MS = 30 * 24 * 3600_000;
const QUOTE_CACHE_CAP = 10000;
const SEND_LEDGER_TTL_MS = 24 * 3600_000;
const SEND_AUDIT_CAP = 1000;
const MEDIA_PRUNE_MAX_AGE_DAYS = 30;
const MEDIA_PRUNE_MAX_TOTAL_BYTES = 500 * 1024 * 1024;
const WATCHDOG_MAX_AGE_MINS = 30;

const UploadMediaType = { IMAGE: 1, VIDEO: 2, FILE: 3 };
const MessageType = { BOT: 2 };
const MessageItemType = { TEXT: 1, IMAGE: 2, FILE: 4, VIDEO: 5 };
const MessageState = { FINISH: 2 };
const TypingStatus = { CANCEL: 2 };

const LOSSLESS_ID_FIELDS = new Set(["message_id", "msg_id", "svr_id"]);

function parseWeixinApiJson(rawText) {
  let output = "";
  let index = 0;
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index++];
      continue;
    }
    const stringStart = index;
    index++;
    let escaped = false;
    while (index < rawText.length) {
      const ch = rawText[index++];
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') break;
    }
    const stringToken = rawText.slice(stringStart, index);
    output += stringToken;

    let cursor = index;
    while (/\s/.test(rawText[cursor] ?? "")) cursor++;
    if (rawText[cursor] !== ":") continue;

    let key;
    try {
      key = JSON.parse(stringToken);
    } catch {
      continue;
    }
    if (typeof key !== "string" || !LOSSLESS_ID_FIELDS.has(key)) continue;

    output += rawText.slice(index, cursor + 1);
    cursor++;
    while (/\s/.test(rawText[cursor] ?? "")) output += rawText[cursor++];
    const numberStart = cursor;
    if (rawText[cursor] === "-") cursor++;
    while (/\d/.test(rawText[cursor] ?? "")) cursor++;
    if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === "-")) {
      output += `"${rawText.slice(numberStart, cursor)}"`;
      index = cursor;
    } else {
      index = numberStart;
    }
  }
  return JSON.parse(output);
}

function readJson(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch {
    return fallback;
  }
}

function writeJsonSecure(filePath, data) {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2));
    if (filePath === QUEUE_FILE) fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {}
}

function readJsonStrict(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf-8");
  } catch (err) {
    if (err?.code === "ENOENT") return { exists: false, ok: true };
    return { exists: true, ok: false, error: String(err) };
  }
  try {
    return { exists: true, ok: true, value: JSON.parse(text) };
  } catch (err) {
    return { exists: true, ok: false, error: String(err) };
  }
}

function quarantineFile(filePath) {
  const target = `${filePath}.corrupt-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`;
  try {
    fs.renameSync(filePath, target);
    return target;
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tryAcquireLock(lockFile) {
  try {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(lockFile, "wx", 0o600);
    try {
      fs.writeFileSync(fd, `${process.pid} ${Date.now()}`);
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch (err) {
    if (err?.code === "EEXIST") return false;
    throw err;
  }
}

function releaseLock(lockFile) {
  try {
    fs.unlinkSync(lockFile);
  } catch {}
}

async function withFileLock(lockFile, fn, { timeoutMs = 30000, staleMs = 120000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!tryAcquireLock(lockFile)) {
    try {
      const st = fs.statSync(lockFile);
      if (Date.now() - st.mtimeMs > staleMs) releaseLock(lockFile);
    } catch {}
    if (Date.now() >= deadline) throw new Error(`timed out waiting for lock ${lockFile}`);
    await sleep(25);
  }
  try {
    return await fn();
  } finally {
    releaseLock(lockFile);
  }
}

function generateClientId() {
  return `orca-weixin-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
}

function classifySendResponse(resp) {
  if (resp?.code === -14 || resp?.ret === -14 || resp?.errcode === -14) return "token_expired";
  const hasError =
    (resp?.code !== undefined && resp.code !== 0) ||
    (resp?.ret !== undefined && resp.ret !== 0) ||
    (resp?.errcode !== undefined && resp.errcode !== 0);
  return hasError ? "app_error" : "ok";
}

function sendNeedsTokenlessRetry(resp) {
  if (isRateLimited(resp) || classifySendResponse(resp) === "token_expired") return false;
  if ([resp?.ret, resp?.code, resp?.errcode].includes(-2)) return true;
  return /prepare failed/i.test(String(resp?.errmsg ?? ""));
}

function appendSendAudit(entry) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    const line = { ts: Date.now(), ...entry };
    if (line.error && !/^SEND_TEXT_(EMPTY|LOOKS_LIKE_FLAG)$/.test(line.error)) line.error = "send_failed";
    fs.appendFileSync(SEND_AUDIT_FILE, `${JSON.stringify(line)}\n`, { encoding: "utf-8", mode: 0o600 });
    try {
      fs.chmodSync(SEND_AUDIT_FILE, 0o600);
    } catch {}
    let lines = null;
    try {
      lines = fs
        .readFileSync(SEND_AUDIT_FILE, "utf-8")
        .split("\n")
        .filter((l) => l.trim().length > 0);
    } catch {}
    if (lines && lines.length > SEND_AUDIT_CAP) {
      const tmp = `${SEND_AUDIT_FILE}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, `${lines.slice(-SEND_AUDIT_CAP).join("\n")}\n`, {
        encoding: "utf-8",
        mode: 0o600
      });
      fs.renameSync(tmp, SEND_AUDIT_FILE);
      try {
        fs.chmodSync(SEND_AUDIT_FILE, 0o600);
      } catch {}
    }
  } catch (err) {
    warnStateWrite("send-audit", err);
  }
}

function warnStateWrite(what, err) {
  try {
    process.stderr.write(`[orca-weixin] warning: ${what} write failed: ${err?.message || String(err)}\n`);
  } catch {}
}

function ledgerEntryFresh(entry, now = Date.now()) {
  if (!entry || typeof entry !== "object") return false;
  const at = Number(entry.at || 0);
  return at > 0 && now - Math.max(at, entry.cooldownUntil ?? 0) < SEND_LEDGER_TTL_MS;
}

function ledgerEntrySent(entry) {
  if (!entry) return false;
  if (entry.status === "sent") return true;
  return entry.status === undefined && entry.result === "ok";
}

function pruneSendLedger(book, now = Date.now()) {
  const out = {};
  for (const [key, entry] of Object.entries(book || {})) {
    if (ledgerEntryFresh(entry, now)) out[key] = entry;
  }
  return out;
}

function loadSendLedgerStrict() {
  const res = readJsonStrict(SEND_LEDGER_FILE);
  if (!res.exists) return {};
  if (!res.ok) throw new Error(`LEDGER_CORRUPT: send ledger unreadable: ${res.error || "invalid JSON"}`);
  if (!res.value || typeof res.value !== "object" || Array.isArray(res.value)) {
    throw new Error("LEDGER_CORRUPT: send ledger is not an object");
  }
  return res.value;
}

function resolveSendIntent(key) {
  const now = Date.now();
  const book = loadSendLedgerStrict();
  const existing = book[key];
  if (ledgerEntryFresh(existing, now) && existing) {
    if (ledgerEntrySent(existing)) {
      return { clientId: String(existing.client_id || ""), alreadySent: true };
    }
    if (existing.status === "intent" && existing.client_id) {
      return { clientId: existing.client_id, alreadySent: false };
    }
  }
  const clientId = generateClientId();
  const pruned = pruneSendLedger(book, now);
  pruned[key] = { client_id: clientId, status: "intent", at: now };
  writeJsonSecure(SEND_LEDGER_FILE, pruned);
  return { clientId, alreadySent: false };
}

function markSendLedgerSent(key, clientId) {
  const now = Date.now();
  const book = pruneSendLedger(loadSendLedgerStrict(), now);
  book[key] = { client_id: clientId, status: "sent", at: now, result: "ok" };
  writeJsonSecure(SEND_LEDGER_FILE, book);
}

function emptyQuoteCache() {
  return { by_id: {}, by_svr: {} };
}

function loadQuoteCache() {
  const res = readJsonStrict(QUOTE_CACHE_FILE);
  if (!res.exists) return { cache: emptyQuoteCache(), corrupt: false };
  if (!res.ok || !res.value || typeof res.value !== "object" || Array.isArray(res.value)) {
    return { cache: emptyQuoteCache(), corrupt: true };
  }
  const byId = res.value.by_id;
  if (!byId || typeof byId !== "object" || Array.isArray(byId)) {
    return { cache: emptyQuoteCache(), corrupt: true };
  }
  const bySvr =
    res.value.by_svr && typeof res.value.by_svr === "object" && !Array.isArray(res.value.by_svr)
      ? res.value.by_svr
      : {};
  return { cache: { by_id: byId, by_svr: bySvr }, corrupt: false };
}

function trimQuoteCache(cache, now = Date.now()) {
  const byId = cache.by_id;
  for (const [mid, entry] of Object.entries(byId)) {
    const at = Number(entry?.at || 0);
    if (!entry || typeof entry !== "object" || now - at > QUOTE_CACHE_TTL_MS) delete byId[mid];
  }
  const ids = Object.keys(byId);
  if (ids.length > QUOTE_CACHE_CAP) {
    ids.sort((a, b) => Number(byId[a]?.at || 0) - Number(byId[b]?.at || 0));
    for (const mid of ids.slice(0, ids.length - QUOTE_CACHE_CAP)) delete byId[mid];
  }
  const bySvr = {};
  for (const [svr, mid] of Object.entries(cache.by_svr || {})) {
    if (mid && byId[mid]) bySvr[svr] = mid;
  }
  return { by_id: byId, by_svr: bySvr };
}

async function upsertQuoteEntries(entries, svrMap) {
  if (Object.keys(entries || {}).length === 0 && (!svrMap || Object.keys(svrMap).length === 0)) return;
  try {
    await withFileLock(QUOTE_CACHE_LOCK_FILE, () => {
      let loaded = loadQuoteCache();
      if (loaded.corrupt) {
        quarantineFile(QUOTE_CACHE_FILE);
        loaded = { cache: emptyQuoteCache(), corrupt: false };
      }
      const cache = {
        by_id: { ...loaded.cache.by_id },
        by_svr: { ...loaded.cache.by_svr }
      };
      for (const [mid, ent] of Object.entries(entries || {})) cache.by_id[mid] = ent;
      if (svrMap) {
        for (const [svr, mid] of Object.entries(svrMap)) {
          if (svr && mid) cache.by_svr[svr] = mid;
        }
      }
      writeJsonSecure(QUOTE_CACHE_FILE, trimQuoteCache(cache));
    });
  } catch (err) {
    warnStateWrite("quote-cache", err);
  }
}

function buildBaseInfo() {
  return { channel_version: CHANNEL_VERSION, bot_agent: DEFAULT_BOT_AGENT };
}

function buildPostHeaders(token) {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0);
  const headers = {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": Buffer.from(String(uint32), "utf-8").toString("base64"),
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": String(ILINK_APP_CLIENT_VERSION),
  };
  if (token?.trim()) headers.Authorization = `Bearer ${token.trim()}`;
  return headers;
}

async function apiPost(baseUrl, endpoint, body, token) {
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const url = new URL(endpoint, base);
  const res = await fetch(url.toString(), {
    method: "POST",
    headers: buildPostHeaders(token),
    body: JSON.stringify(body),
  });
  const raw = endpoint === "ilink/bot/sendmessage" || endpoint === "ilink/bot/getuploadurl"
    ? await readIlinkSendBody(res)
    : await res.text();
  if (!res.ok) throw new Error(`POST ${endpoint} HTTP ${res.status}: ${raw}`);
  return raw;
}

function splitLongText(text, maxChars = 3600) {
  if (text.length <= maxChars) return [text];
  const chunks = [];
  let rest = text;
  while (rest.length > maxChars) {
    let idx = rest.lastIndexOf("\n\n", maxChars);
    if (idx < maxChars * 0.4) idx = rest.lastIndexOf("\n", maxChars);
    if (idx < maxChars * 0.4) idx = maxChars;
    chunks.push(rest.slice(0, idx).trimEnd());
    rest = rest.slice(idx).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

async function sendItem(
  baseUrl,
  token,
  to,
  item,
  contextToken,
  clientId = generateClientId(),
  fallbackWithoutToken = true,
) {
  const postOnce = async (ctxToken) => {
    const raw = await apiPost(
      baseUrl,
      "ilink/bot/sendmessage",
      {
        msg: {
          from_user_id: "",
          to_user_id: to,
          client_id: clientId,
          message_type: MessageType.BOT,
          message_state: MessageState.FINISH,
          item_list: [item],
          context_token: ctxToken || undefined,
        },
        base_info: buildBaseInfo(),
      },
      token,
    );
    return parseWeixinApiJson(raw);
  };

  let attempts = 1;
  let resp;
  try {
    resp = await postOnce(contextToken);
  } catch (err) {
    if (err instanceof IlinkRateLimitError) throw err;
    throw Object.assign(new Error(`SEND_ERROR: ${err?.message || String(err)}`), {
      outcome: "network",
      attempts,
    });
  }
  let outcome = classifySendResponse(resp);
  if (outcome === "token_expired") {
    throw Object.assign(new Error("TOKEN_EXPIRED: sendMessage returned -14"), {
      outcome: "token_expired",
      response: resp,
      attempts,
    });
  }
  if (fallbackWithoutToken && contextToken && sendNeedsTokenlessRetry(resp)) {
    attempts = 2;
    try {
      resp = await postOnce(undefined);
    } catch (err) {
      if (err instanceof IlinkRateLimitError) {
        err.attempts = attempts;
        throw err;
      }
      throw Object.assign(new Error(`SEND_ERROR: ${err?.message || String(err)}`), {
        outcome: "network",
        attempts,
      });
    }
    outcome = classifySendResponse(resp);
    if (outcome === "token_expired") {
      throw Object.assign(new Error("TOKEN_EXPIRED: sendMessage returned -14"), {
        outcome: "token_expired",
        response: resp,
        attempts,
      });
    }
  }
  if (outcome !== "ok") {
    throw Object.assign(
      new Error(
        `sendMessage ret=${resp.ret ?? 0} code=${resp.code ?? 0} errmsg=${resp.errmsg ?? "(none)"}`,
      ),
      { outcome: "app_error", response: resp, attempts },
    );
  }
  return { clientId, serverMessageId: resp.message_id, attempts };
}

async function sendMedia(
  baseUrl,
  cdnBaseUrl,
  token,
  to,
  filePath,
  contextToken,
  clientId = generateClientId(),
  fallbackWithoutToken = true,
) {
  const plaintext = await fsp.readFile(filePath);
  const rawsize = plaintext.length;
  const rawfilemd5 = crypto.createHash("md5").update(plaintext).digest("hex");
  const filesize = Math.ceil((rawsize + 1) / 16) * 16;
  const filekey = crypto.randomBytes(16).toString("hex");
  const aeskey = crypto.randomBytes(16);
  const aeskeyHex = aeskey.toString("hex");

  const ext = path.extname(filePath).toLowerCase();
  const mediaType = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"].includes(ext)
    ? UploadMediaType.IMAGE
    : [".mp4", ".mov", ".m4v"].includes(ext)
      ? UploadMediaType.VIDEO
      : UploadMediaType.FILE;

  const uploadResp = JSON.parse(
    await apiPost(
      baseUrl,
      "ilink/bot/getuploadurl",
      {
        filekey,
        media_type: mediaType,
        to_user_id: to,
        rawsize,
        rawfilemd5,
        filesize,
        no_need_thumb: true,
        aeskey: aeskeyHex,
        base_info: buildBaseInfo(),
      },
      token,
    ),
  );

  const cdnUrl = uploadResp.upload_full_url?.trim()
    ? uploadResp.upload_full_url.trim()
    : uploadResp.upload_param
      ? `${cdnBaseUrl}/upload?encrypted_query_param=${encodeURIComponent(uploadResp.upload_param)}&filekey=${encodeURIComponent(filekey)}`
      : null;
  if (!cdnUrl) throw new Error(`getUploadUrl returned no URL: ${JSON.stringify(uploadResp)}`);

  const cipher = crypto.createCipheriv("aes-128-ecb", aeskey, null);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);

  const cdnRes = await fetch(cdnUrl, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: new Uint8Array(ciphertext),
  });
  if (!cdnRes.ok) throw new Error(`CDN upload HTTP ${cdnRes.status}`);
  const downloadParam = cdnRes.headers.get("x-encrypted-param");
  if (!downloadParam) throw new Error("CDN upload response missing x-encrypted-param");

  const mediaRef = {
    encrypt_query_param: downloadParam,
    aes_key: Buffer.from(aeskeyHex, "utf-8").toString("base64"),
    encrypt_type: 1,
  };

  let item;
  if (mediaType === UploadMediaType.IMAGE) {
    item = { type: MessageItemType.IMAGE, image_item: { media: mediaRef, mid_size: filesize } };
  } else if (mediaType === UploadMediaType.VIDEO) {
    item = { type: MessageItemType.VIDEO, video_item: { media: mediaRef, video_size: filesize } };
  } else {
    item = {
      type: MessageItemType.FILE,
      file_item: { media: mediaRef, file_name: path.basename(filePath), len: String(rawsize) },
    };
  }
  return sendItem(baseUrl, token, to, item, contextToken, clientId, fallbackWithoutToken);
}

function appendActivity(entry) {
  try {
    const list = readJson(ACTIVITY_FILE, []);
    const item = {
      id: `act-${Date.now()}-${Math.random().toString(16).slice(2, 7)}`,
      ...entry,
    };
    writeJsonSecure(ACTIVITY_FILE, [item, ...(Array.isArray(list) ? list : [])].slice(0, 50));
  } catch (err) {
    warnStateWrite("activity", err);
  }
}

function mediaKindForPath(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"].includes(ext)) return "image";
  if ([".mp4", ".mov", ".m4v"].includes(ext)) return "video";
  return "file";
}

function mediaDescriptorForPath(filePath) {
  const kind = mediaKindForPath(filePath);
  if (kind === "image") return "[图片]";
  if (kind === "video") return "[视频]";
  return `[文件：${path.basename(filePath)}]`;
}

async function cmdSend(args) {
  const policy = readJsonStrict(CONFIG_FILE);
  if ((policy.exists && !policy.ok) || policy.value?.dispatcher?.reliableInbox) {
    throw new Error("BRIDGE_ONLY: direct sends disabled");
  }
  // Serialize an entire response, not just individual chunks, with the bridge.
  if (!args.includes("--req")) return sendArgs(args);
  return withFileLock(path.join(STATE_DIR, "dispatch-reply.lock"), () => sendArgs(args));
}

async function sendArgs(args) {
  const account = readJson(ACCOUNT_FILE, null);
  if (!account?.botToken) {
    throw new Error(`WeChat ClawBot not logged in (missing ${ACCOUNT_FILE}). Open the WeChat ClawBot panel in Orca to scan QR first.`);
  }

  let to = "";
  let text = "";
  let textFile = "";
  let reqId = "";
  let botLabel = "CLI";
  let explicitKey = "";
  const files = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--to") to = args[++i] || "";
    else if (a === "--text") text = args[++i] || "";
    else if (a === "--text-file") textFile = args[++i] || "";
    else if (a === "--req") reqId = args[++i] || "";
    else if (a === "--bot") botLabel = args[++i] || "CLI";
    else if (a === "--key") explicitKey = args[++i] || "";
    else if (a === "--file") files.push(args[++i] || "");
  }

  if (textFile) text = fs.readFileSync(textFile, "utf-8");

  const contextTokens = readJson(CONTEXT_TOKENS_FILE, {});
  if (!to) to = account.ownerUserId || Object.keys(contextTokens)[0] || "";
  if (!to) throw new Error("Recipient --to missing and no ownerUserId stored yet.");

  const baseUrl = account.baseUrl || DEFAULT_BASE_URL;
  const cdnBaseUrl = account.cdnBaseUrl || DEFAULT_CDN_BASE_URL;
  const contextToken = contextTokens[to];
  const queueFile = path.join(STATE_DIR, "dispatch-queue.json");
  const queue = fs.existsSync(queueFile) ? JSON.parse(fs.readFileSync(queueFile, "utf8")) : null;
  const task = reqId && queue?.tasks.find(t => t.requestId === reqId);
  if (reqId && !task && readJson(CONFIG_FILE, {}).dispatcher?.enabled) {
    throw new Error("Unknown dispatcher request, refusing unprefixed fallback");
  }
  if (task?.reliable) throw new Error("BRIDGE_ONLY");
  if (task) {
    if (queue.owner !== account.ownerUserId || queue.account !== account.accountId || to !== queue.owner ||
        explicitKey || files.length || !task.prefix || !text.trim()) {
      throw new Error("Dispatcher fallback requires an owner-only text reply with --req");
    }
    if (task.deliveredAt || readJson(DELIVERED_REQS_FILE, {})[reqId]) {
      console.log("SEND_ALREADY_SENT");
      return;
    }
    const late = task.lateUntil || (task.status === "running" && Date.now() >= task.deadline);
    if (late && Date.now() >= task.deadline + 86400000) throw new Error("Dispatcher reply expired");
    const label = late ? `【#${task.id} 迟到回复】` : task.prefix;
    const body = (task.reply || text).trim();
    text = body.startsWith(label + "\n") ? body : label + "\n" + body;
  }
  const trimmedText = text.trim();
  const chunks = trimmedText ? splitLongText(trimmedText) : [];
  const filePaths = files.filter(Boolean);
  const items = [
    ...chunks.map((chunk) => ({ kind: "text", chunk })),
    ...filePaths.map((filePath) => ({ kind: "file", filePath })),
  ];

  if (items.length === 0) {
    appendSendAudit({ direction: "send", to: to || "", client_id: null, result: "refused", error: "SEND_TEXT_EMPTY" });
    throw new Error("SEND_TEXT_EMPTY: refusing to send empty message");
  }
  if (trimmedText.startsWith("--")) {
    appendSendAudit({
      direction: "send",
      to,
      client_id: null,
      result: "refused",
      error: "SEND_TEXT_LOOKS_LIKE_FLAG",
    });
    throw new Error("SEND_TEXT_LOOKS_LIKE_FLAG: refusing to send flag-like text");
  }

  // Local state writes after a successful network send are best-effort, so fail
  // fast here (before any message can reach WeChat) if the state dir is unusable.
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    fs.accessSync(STATE_DIR, fs.constants.W_OK);
  } catch (err) {
    throw new Error(`STATE_DIR_NOT_WRITABLE: cannot write ${STATE_DIR}: ${err?.message || err}`);
  }

  // `--req` replies share the bridge forwarder's ledger key (`reply:<reqId>`), so
  // CLI fallback and the bridge never double-send the same reply.
  const ledgerKey = explicitKey || (reqId ? `reply:${reqId}` : "");

  let sentCount = 0;
  let skippedCount = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const itemKey = ledgerKey ? (items.length === 1 ? ledgerKey : `${ledgerKey}-${i + 1}`) : "";
    const direction = item.kind === "file" ? "media" : "send";
    const doSend = (clientId) => withIlinkCooldown(STATE_DIR, account.accountId, account.botToken, async () => {
      if (item.kind === "text") {
        return sendItem(
          baseUrl,
          account.botToken,
          to,
          { type: MessageItemType.TEXT, text_item: { text: item.chunk } },
          contextToken,
          clientId,
          true,
        );
      }
      return sendMedia(
        baseUrl,
        cdnBaseUrl,
        account.botToken,
        to,
        item.filePath,
        contextToken,
        clientId,
        true,
      );
    }, ledgerKey, items.length);
    const cacheQuote = async (res) => {
      if (!res?.serverMessageId) return;
      const id = String(res.serverMessageId);
      if (item.kind === "text") {
        await upsertQuoteEntries({
          [id]: { text: item.chunk, kind: "text", from: "bot", at: Date.now() },
        });
      } else {
        await upsertQuoteEntries({
          [id]: {
            text: mediaDescriptorForPath(item.filePath),
            kind: mediaKindForPath(item.filePath),
            from: "bot",
            at: Date.now(),
            media_path: path.resolve(item.filePath),
          },
        });
      }
    };

    if (itemKey) {
      await withFileLock(SEND_LEDGER_LOCK_FILE, async () => {
        let intent;
        try {
          intent = resolveSendIntent(itemKey);
        } catch (err) {
          appendSendAudit({
            direction,
            to,
            client_id: null,
            result: "ledger_error",
            error: String(err?.message || err),
          });
          throw err;
        }
        if (intent.alreadySent) {
          appendSendAudit({
            direction,
            to,
            client_id: intent.clientId || null,
            result: "deduped",
          });
          skippedCount += 1;
          return;
        }
        const startedAt = Date.now();
        let res;
        try {
          res = await doSend(intent.clientId);
        } catch (err) {
          appendSendAudit({
            direction,
            to,
            client_id: intent.clientId,
            result: "failed",
            error: String(err?.message || err),
            ...(err?.attempts ? { attempt: err.attempts } : {}),
            elapsed_ms: Date.now() - startedAt,
          });
          throw err;
        }
        try {
          markSendLedgerSent(itemKey, intent.clientId);
        } catch (err) {
          warnStateWrite("send-ledger (mark sent)", err);
        }
        appendSendAudit({
          direction,
          to,
          client_id: intent.clientId,
          result: "ok",
          ...(res?.attempts ? { attempt: res.attempts } : {}),
          elapsed_ms: Date.now() - startedAt,
        });
        sentCount += 1;
        await cacheQuote(res);
      });
    } else {
      const clientId = generateClientId();
      const startedAt = Date.now();
      let res;
      try {
        res = await withFileLock(SEND_LEDGER_LOCK_FILE, () => doSend(clientId));
      } catch (err) {
        appendSendAudit({
          direction,
          to,
          client_id: clientId,
          result: "failed",
          error: String(err?.message || err),
          ...(err?.attempts ? { attempt: err.attempts } : {}),
          elapsed_ms: Date.now() - startedAt,
        });
        throw err;
      }
      appendSendAudit({
        direction,
        to,
        client_id: clientId,
        result: "ok",
        ...(res?.attempts ? { attempt: res.attempts } : {}),
        elapsed_ms: Date.now() - startedAt,
      });
      sentCount += 1;
      await cacheQuote(res);
    }
  }

  if (reqId) {
    try {
      await withFileLock(path.join(STATE_DIR, "reply-state.lock"), () => {
        try {
          const delivered = readJson(DELIVERED_REQS_FILE, {});
          delivered[reqId] = Date.now();
          writeJsonSecure(DELIVERED_REQS_FILE, delivered);
        } catch (err) {
          warnStateWrite("delivered-reqs", err);
        }
        try {
          const pending = readJson(PENDING_REQS_FILE, {});
          if (pending && reqId in pending) {
            delete pending[reqId];
            writeJsonSecure(PENDING_REQS_FILE, pending);
          }
        } catch (err) {
          warnStateWrite("pending-reqs", err);
        }
      });
    } catch (err) {
      warnStateWrite("reply-state", err);
    }
  }

  try {
    const typingTickets = readJson(TYPING_TICKETS_FILE, {});
    if (typingTickets[to] && !queue?.tasks.some(t => !t.deliveredAt && t.requestId !== reqId &&
          (["running", "queued", "dispatching"].includes(t.status) || t.reply))) {
      await apiPost(
        baseUrl,
        "ilink/bot/sendtyping",
        {
          ilink_user_id: to,
          typing_ticket: typingTickets[to],
          status: TypingStatus.CANCEL,
          base_info: buildBaseInfo(),
        },
        account.botToken,
      ).catch(() => {});
    }
  } catch (err) {
    warnStateWrite("typing-cancel", err);
  }

  appendActivity({
    timestamp: Date.now(),
    direction: "outbound",
    botName: botLabel,
    snippet: (trimmedText || `[发送 ${filePaths.length} 个文件]`).slice(0, 80),
    status: "ok",
  });

  if (sentCount === 0 && skippedCount > 0) {
    console.log("SEND_ALREADY_SENT");
    return;
  }
  console.log(`OK sent to ${to} (text=${Boolean(trimmedText)}, files=${filePaths.length})`);
}

function readActivePendingReqs() {
  if (readJson(CONFIG_FILE, {}).dispatcher?.reliableInbox) {
    const tasks = readJson(QUEUE_FILE, {}).tasks;
    if (!Array.isArray(tasks)) return [];
    return tasks.filter(t => t.reliable && !t.deliveredAt).map(t => ({
      id: t.id, status: t.status, provider: t.provider, attempt: t.attempt, createdAt: t.receivedAt,
    }));
  }
  const raw = readJson(PENDING_REQS_FILE, {});
  const delivered = readJson(DELIVERED_REQS_FILE, {});
  const cutoff = Date.now() - 24 * 3600_000;
  if (!raw || typeof raw !== "object") return [];
  return Object.entries(raw)
    .filter(([reqId, meta]) => {
      if (!reqId || !meta || typeof meta !== "object") return false;
      if (delivered?.[reqId]) return false;
      if (typeof meta.createdAt === "number" && meta.createdAt < cutoff) return false;
      return true;
    })
    .map(([requestId, meta]) => ({
      requestId,
      botName: String(meta.botName || ""),
      explicit: Boolean(meta.explicit),
      fromUserId: String(meta.fromUserId || ""),
      createdAt: typeof meta.createdAt === "number" ? meta.createdAt : 0,
    }))
    .sort((a, b) => a.createdAt - b.createdAt);
}

// The process environment supplied by the local Orca runtime, never a claimed
// bot name or a caller-supplied --from, must match the pinned recipient. This
// protocol coordinates trusted processes under one OS user, not hostile users.
async function requestCommand(command, args) {
  const flags = new Map();
  const allowed = command === "status" ? ["--id"] : ["--id", "--request", "--attempt", "--provider",
    ...(command === "claim" ? ["--ticket-file"] : ["--complete", "--text-file"])];
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (!allowed.includes(key) || flags.has(key)) throw new Error("invalid");
    const value = key === "--complete" ? true : args[++i];
    if (!value || (typeof value === "string" && value.startsWith("--"))) throw new Error("invalid");
    flags.set(key, value);
  }
  const id = Number(flags.get("--id"));
  const attempt = Number(flags.get("--attempt"));
  const request = flags.get("--request");
  const provider = flags.get("--provider");
  const caller = provider === "home" ? process.env.ORCA_AGENT_SESSION_ID : process.env.ORCA_TERMINAL_HANDLE;
  const submit = command === "submit";
  const status = command === "status";
  if (!Number.isSafeInteger(id) || id < 1 || (!status &&
      (!Number.isSafeInteger(attempt) || attempt < 1 || !caller || !request ||
       !["home", "codex", "antigravity"].includes(provider)))) throw new Error("invalid");
  let text = "";
  if (submit && flags.get("--complete") && flags.get("--text-file")) {
    const file = flags.get("--text-file");
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 400000 || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
      throw new Error("unsafe_result");
    }
    text = fs.readFileSync(file, "utf8").trim();
  }
  if (submit && (!text || text.length > 100000 || text === "NO_REPLY")) throw new Error("not_complete");
  const ticket = !submit && !status ? path.join(STATE_DIR, "pickup-" + request + "-" + attempt) : "";
  if (ticket && flags.get("--ticket-file") !== ticket) throw new Error("invalid");
  const until = Date.now() + 60000;
  // A new worker may run the claim command before worker-show has independently
  // confirmed its assignee. Never release the body until that check has landed.
  while (ticket && provider !== "home" && Date.now() < until) {
    const row = readJsonStrict(QUEUE_FILE).value?.tasks?.find(t => t.requestId === request);
    if (!row || row.id !== id || row.provider !== provider || row.status !== "dispatching" ||
        row.attempt !== attempt || row.identity || row.uncertain || !row.offeredAt ||
        Date.now() - row.offeredAt >= 60000 || fs.existsSync(path.join(STATE_DIR, "dispatcher-paused"))) break;
    await sleep(100);
  }
  const result = await withFileLock(path.join(STATE_DIR, "dispatch-queue.lock"), () => {
    const q = readJsonStrict(QUEUE_FILE).value;
    const account = readJsonStrict(ACCOUNT_FILE).value;
    const config = readJsonStrict(CONFIG_FILE).value;
    const policy = config?.dispatcher;
    if (!q || q.version !== 1 || !Number.isSafeInteger(q.revision) || !account?.ownerUserId ||
        !account.botToken || q.owner !== account.ownerUserId || q.account !== account.accountId ||
        policy?.ownerUserId !== q.owner || policy.enabled !== true || policy.reliableInbox !== true ||
        config.routingMode !== "unified") throw new Error("binding");
    const rows = q.tasks.filter(t => t.reliable && t.id === id);
    const t = rows[0];
    if (rows.length !== 1 || t.bot !== config.entryBot || q.tasks.filter(x => x.requestId === t.requestId).length !== 1) {
      throw new Error("unknown");
    }
    if (status) return { id, status: t.status, provider: t.provider, attempt: t.attempt,
      ack: !!t.ackAt, delivered: !!t.deliveredAt, held: !!t.hold };
    if (policy.claimMode !== true || !t.claimMode || t.provider !== provider || t.attempt !== attempt ||
        t.requestId !== request || t.identity !== caller || t.sender !== config.terminalHandle || t.deliveredAt ||
        (provider === "home" ? caller !== policy.homeSessionId : !t.dispatchId || !t.runId || !t.workerTask)) {
      throw new Error("identity");
    }
    if (submit) {
      if (![provider === "home" ? "started" : "fallback_started", "verify"].includes(t.status) || !t.claimedAt || t.ticketHash ||
          t.submission || t.result || t.reply) throw new Error("not_owned");
      if (provider === "home") {
        t.result = t.reply = text;
        t.status = "answered";
        t.hold = false;
        t.retryAt = 0;
        t.progress = "已完成";
      } else {
        t.submission = text;
        t.progress = "已交卷，等待核对 worker_done";
      }
      q.revision++;
      writeJsonSecure(QUEUE_FILE, q);
      return { id, status: "submitted" };
    }
    const timeout = policy.timeoutMs ?? 1800000;
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 86400000 ||
        !t.senderInstance || t.senderInstance !== policy.senderIncarnationId ||
        t.status !== "dispatching" || t.claimedAt || !t.ticketHash || !t.offeredAt || t.offeredAt > Date.now() ||
        Date.now() - t.offeredAt >= 60000 || fs.existsSync(path.join(STATE_DIR, "dispatcher-paused")) ||
        t.items.length !== 1 || q.tasks.some(x => x !== t && (x.hold || ["dispatching", "started", "fallback_started", "verify"].includes(x.status)))) {
      throw new Error("revoked");
    }
    const item = t.items[0];
    if (provider !== "home" && (!Array.isArray(t.authorized) || !t.authorized.includes(provider) ||
        !Array.isArray(policy.fallbackAgents) || !policy.fallbackAgents.includes(provider) ||
        !t.fallbackWorktree || t.fallbackWorktree !== policy.fallbackWorktree ||
        fs.realpathSync(t.fallbackWorktree) !== fs.realpathSync(process.cwd()) ||
        (t.scope !== "read-only" && !(t.scope === "authorized" && policy.fallbackScope === "authorized")) ||
        item.downloaded.length || item.failedMedia.length || item.quoteSummary || item.hasQuote)) throw new Error("not_authorized");
    const meta = fs.lstatSync(ticket);
    if (!meta.isFile() || meta.size !== 64 || (process.getuid && (meta.uid !== process.getuid() || (meta.mode & 0o077)))) {
      throw new Error("unsafe_ticket");
    }
    const digest = crypto.createHash("sha256").update(fs.readFileSync(ticket)).digest();
    const expected = Buffer.from(t.ticketHash, "hex");
    if (digest.length !== expected.length || !crypto.timingSafeEqual(digest, expected)) throw new Error("invalid");
    t.claimedAt = Date.now();
    t.deadline = t.claimedAt + timeout;
    t.status = provider === "home" ? "started" : "fallback_started";
    t.progress = "已领取";
    delete t.ticketHash;
    q.revision++;
    writeJsonSecure(QUEUE_FILE, q);
    try { fs.unlinkSync(ticket); } catch {}
    // Construct the *only* body-bearing response after committing ownership.
    return { id, scope: t.scope === "read-only" ? "严格只读，禁止写操作或转交" : "按原权限和审批执行，不得扩大授权",
      text: item.text, quote: item.quoteSummary, attachments: item.downloaded.map(d => ({ kind: d.kind, path: d.path })),
      failed: item.failedMedia.map(m => m.label) };
  }, { timeoutMs: 2000, staleMs: Infinity });
  console.log(JSON.stringify(result));
}

function dispatcherStatus() {
  const file = readJsonStrict(path.join(STATE_DIR, "dispatch-queue.json"));
  const enabled = readJson(CONFIG_FILE, {}).dispatcher?.enabled === true;
  if (file.exists && !Array.isArray(file.value?.tasks)) return { enabled, corrupt: true };
  const tasks = file.value?.tasks ?? [];
  return {
    enabled,
    queued: tasks.filter(t => ["queued", "received"].includes(t.status)).length,
    active: tasks.filter(t => ["running", "dispatching", "started", "fallback_started"].includes(t.status)).length,
    late: tasks.filter(t => t.status === "late_watch").length,
    held: tasks.filter(t => t.hold).map(t => t.id),
    outbox: tasks.filter(t => t.reply).length,
    paused: fs.existsSync(path.join(STATE_DIR, "dispatcher-paused")) ? "manual" : file.value?.pauseReason || "",
  };
}

function cmdStatus() {
  const account = readJson(ACCOUNT_FILE, null);
  const config = readJson(CONFIG_FILE, {});
  const syncBuf = readJson(SYNC_BUF_FILE, {});
  const pending = readActivePendingReqs();
  console.log(
    JSON.stringify(
      {
        stateDir: STATE_DIR,
        bound: Boolean(account?.botToken),
        accountId: account?.accountId || null,
        ownerUserId: account?.ownerUserId || null,
        baseUrl: account?.baseUrl || DEFAULT_BASE_URL,
        savedAt: account?.savedAt || null,
        syncBufPresent: Boolean(syncBuf?.get_updates_buf),
        dispatcher: dispatcherStatus(),
        pendingCount: pending.length,
        pendingReqsFile: config.dispatcher?.reliableInbox ? QUEUE_FILE : PENDING_REQS_FILE,
        config,
      },
      null,
      2,
    ),
  );
}

function cmdPending() {
  const syncBuf = readJson(SYNC_BUF_FILE, {});
  const pending = readActivePendingReqs();
  console.log(
    JSON.stringify(
      {
        stateDir: STATE_DIR,
        pendingReqsFile: readJson(CONFIG_FILE, {}).dispatcher?.reliableInbox ? QUEUE_FILE : PENDING_REQS_FILE,
        syncBufPresent: Boolean(syncBuf?.get_updates_buf),
        count: pending.length,
        dispatcher: dispatcherStatus(),
        pending,
      },
      null,
      2,
    ),
  );
}

function fmtAge(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 90) return `${s}s`;
  if (s < 5400) return `${Math.floor(s / 60)}m`;
  if (s < 172800) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

function flagValue(args, flag, fallback) {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
  return fallback;
}

async function cmdHealth(args) {
  const offline = args.includes("--offline");
  const now = Date.now();
  const lines = [];
  const warnings = [];
  const problems = [];

  const account = readJson(ACCOUNT_FILE, null);
  if (!account?.botToken) {
    problems.push("not logged in: missing account.json bot_token, QR login needed");
  } else {
    const savedMs = account.savedAt ? Date.parse(account.savedAt) : NaN;
    if (Number.isFinite(savedMs)) {
      lines.push(`auth: logged in (saved ${fmtAge((now - savedMs) / 1000)} ago)`);
    } else {
      lines.push("auth: logged in (save time unknown)");
    }
  }

  const alertRes = readJsonStrict(ALERT_STATE_FILE);
  if (
    alertRes.exists &&
    (!alertRes.ok || !alertRes.value || typeof alertRes.value !== "object" || Array.isArray(alertRes.value))
  ) {
    warnings.push(`alert-state.json is corrupt: ${ALERT_STATE_FILE}`);
  } else if (alertRes.ok && alertRes.value?.tokenExpiredNotified) {
    problems.push("token expired (-14) recorded in alert-state.json; re-scan needed");
  }

  const pollRes = readJsonStrict(POLL_STATE_FILE);
  if (pollRes.exists) {
    if (!pollRes.ok || !pollRes.value || typeof pollRes.value !== "object" || Array.isArray(pollRes.value)) {
      warnings.push(`poll-state.json is corrupt: ${POLL_STATE_FILE}`);
    } else {
      const ps = pollRes.value;
      const lastOkText = ps.lastOkAt
        ? `last ok ${fmtAge((now - Number(ps.lastOkAt)) / 1000)} ago`
        : "no successful poll recorded";
      if (Number(ps.consecutiveFailures || 0) > 0) {
        const failingSecs = ps.failingSince ? (now - Number(ps.failingSince)) / 1000 : 0;
        lines.push(
          `poll: ${ps.consecutiveFailures} consecutive failure(s) over ${fmtAge(failingSecs)}` +
            `${ps.lastError ? ` (${String(ps.lastError).slice(0, 90)})` : ""}; ${lastOkText}`,
        );
        warnings.push(`poll is failing (${ps.consecutiveFailures} consecutive failure(s))`);
      } else if (ps.lastError) {
        lines.push(`poll: ${lastOkText}; last error ${String(ps.lastError).slice(0, 90)}`);
        warnings.push(`last poll error: ${String(ps.lastError).slice(0, 90)}`);
      } else {
        const hb = ps.updatedAt ? `; heartbeat ${fmtAge((now - Number(ps.updatedAt)) / 1000)} ago` : "";
        lines.push(`poll: ${lastOkText}${hb}`);
      }
      if (ps.running === false) {
        lines.push("listener: not running (stopped or waiting for restart)");
      } else if (ps.running && ps.updatedAt && now - Number(ps.updatedAt) > 5 * 60_000) {
        warnings.push(`poll heartbeat is stale (${fmtAge((now - Number(ps.updatedAt)) / 1000)} old)`);
      }
    }
  } else {
    lines.push("poll: no poll-state.json yet (listener has not run)");
  }

  const dispatcher = dispatcherStatus();
  if (dispatcher.corrupt) warnings.push("dispatch-queue.json is corrupt");
  if (dispatcher.enabled) lines.push("dispatcher: " + JSON.stringify(dispatcher));
  const pendingRes = readJsonStrict(PENDING_REQS_FILE);
  if (
    pendingRes.exists &&
    (!pendingRes.ok || !pendingRes.value || typeof pendingRes.value !== "object" || Array.isArray(pendingRes.value))
  ) {
    warnings.push(`pending queue is corrupt: ${PENDING_REQS_FILE}`);
  } else {
    const pending = readActivePendingReqs();
    lines.push(pending.length > 0 ? `queue: ${pending.length} message(s) pending` : "queue: nothing pending");
  }

  const seenRes = readJsonStrict(SEEN_IDS_FILE);
  if (seenRes.exists && (!seenRes.ok || !Array.isArray(seenRes.value))) {
    warnings.push(`seen-ids.json is corrupt: ${SEEN_IDS_FILE}`);
  } else if (seenRes.ok) {
    lines.push(`dedupe: ${Array.isArray(seenRes.value) ? seenRes.value.length : 0} message ids recorded`);
  }

  try {
    const ledger = loadSendLedgerStrict();
    lines.push(`send ledger: ${Object.keys(ledger).length} entries`);
  } catch {
    warnings.push(`send ledger is corrupt (keyed sends abort until inspected): ${SEND_LEDGER_FILE}`);
  }

  const qc = loadQuoteCache();
  if (qc.corrupt) {
    warnings.push(`quote cache is corrupt: ${QUOTE_CACHE_FILE}`);
  } else {
    lines.push(`quote cache: ${Object.keys(qc.cache.by_id).length} entries`);
  }

  if (account?.botToken && !offline) {
    const contacts = readJson(CONTEXT_TOKENS_FILE, {});
    const owner = account.ownerUserId || Object.keys(contacts)[0] || "";
    const ctx = contacts[owner];
    if (!owner || !ctx) {
      lines.push("probe: skipped (no cached owner context_token)");
    } else {
      try {
        const base = (account.baseUrl || DEFAULT_BASE_URL).endsWith("/")
          ? account.baseUrl || DEFAULT_BASE_URL
          : `${account.baseUrl || DEFAULT_BASE_URL}/`;
        const url = new URL("ilink/bot/getconfig", base).toString();
        const res = await fetch(url, {
          method: "POST",
          headers: buildPostHeaders(account.botToken),
          body: JSON.stringify({
            ilink_user_id: owner,
            context_token: ctx,
            base_info: buildBaseInfo(),
          }),
          signal: AbortSignal.timeout(12000),
        });
        const raw = await res.text();
        let data = {};
        try {
          data = parseWeixinApiJson(raw);
        } catch {}
        if (data?.typing_ticket) {
          lines.push("probe: token valid (getconfig OK)");
        } else if (data?.code === -14 || data?.ret === -14 || data?.errcode === -14) {
          problems.push("token expired (getconfig code -14), re-scan needed");
        } else {
          warnings.push(`probe result unclear: ${raw.slice(0, 80)}`);
        }
      } catch (err) {
        warnings.push(`probe failed (network?): ${err?.name || "Error"}`);
      }
    }
  } else if (account?.botToken) {
    lines.push("probe: skipped (--offline)");
  }

  for (const w of warnings) lines.push(`WARN: ${w}`);
  for (const p of problems) lines.push(`BAD: ${p}`);
  let code = 0;
  if (problems.length > 0) {
    lines.push("verdict: BAD");
    code = 2;
  } else if (warnings.length > 0) {
    lines.push("verdict: WARNINGS");
    code = 1;
  } else {
    lines.push("verdict: OK");
  }
  console.log(lines.join("\n"));
  process.exitCode = code;
  return code;
}

function cmdStats() {
  const now = Date.now();
  const localMidnight = new Date();
  localMidnight.setHours(0, 0, 0, 0);
  const todayStart = localMidnight.getTime();
  const account = readJson(ACCOUNT_FILE, null);
  const config = readJson(CONFIG_FILE, {});
  const syncBuf = readJson(SYNC_BUF_FILE, {});

  const activity = readJson(ACTIVITY_FILE, []);
  const activityList = Array.isArray(activity) ? activity : [];
  const activityToday = activityList.filter((a) => Number(a?.timestamp || 0) >= todayStart).length;

  let okToday = 0;
  let failedToday = 0;
  let okTotal = 0;
  let failedTotal = 0;
  let corruptAuditLines = 0;
  try {
    const raw = fs.readFileSync(SEND_AUDIT_FILE, "utf-8");
    for (const line of raw.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      try {
        const entry = JSON.parse(t);
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          corruptAuditLines += 1;
          continue;
        }
        const isOk = entry.result === "ok";
        if (isOk) okTotal += 1;
        else failedTotal += 1;
        if (Number(entry.ts || 0) >= todayStart) {
          if (isOk) okToday += 1;
          else failedToday += 1;
        }
      } catch {
        corruptAuditLines += 1;
      }
    }
  } catch {}

  let ledger = { entries: 0, corrupt: false };
  try {
    ledger = { entries: Object.keys(loadSendLedgerStrict()).length, corrupt: false };
  } catch {
    ledger = { entries: 0, corrupt: true };
  }

  const qc = loadQuoteCache();
  const seenRes = readJsonStrict(SEEN_IDS_FILE);
  const seenCorrupt = seenRes.exists && (!seenRes.ok || !Array.isArray(seenRes.value));
  const pendingRes = readJsonStrict(PENDING_REQS_FILE);
  const pendingCorrupt =
    pendingRes.exists &&
    (!pendingRes.ok || !pendingRes.value || typeof pendingRes.value !== "object" || Array.isArray(pendingRes.value));
  const pending = pendingCorrupt ? [] : readActivePendingReqs();

  let media = { files: 0, bytes: 0 };
  try {
    for (const name of fs.readdirSync(INBOUND_DIR)) {
      try {
        const st = fs.statSync(path.join(INBOUND_DIR, name));
        if (st.isFile()) {
          media.files += 1;
          media.bytes += st.size;
        }
      } catch {}
    }
  } catch {}

  const pollRes = readJsonStrict(POLL_STATE_FILE);
  const pollState =
    pollRes.exists && pollRes.ok && pollRes.value && typeof pollRes.value === "object" ? pollRes.value : null;
  const alertRes = readJsonStrict(ALERT_STATE_FILE);
  const alertState =
    alertRes.exists && alertRes.ok && alertRes.value && typeof alertRes.value === "object"
      ? alertRes.value
      : null;

  console.log(
    JSON.stringify(
      {
        stateDir: STATE_DIR,
        bound: Boolean(account?.botToken),
        accountId: account?.accountId || null,
        savedAt: account?.savedAt || null,
        syncBufPresent: Boolean(syncBuf?.get_updates_buf),
        activity: {
          total: activityList.length,
          today: activityToday,
        },
        sends: {
          today: { ok: okToday, failed: failedToday },
          total: { ok: okTotal, failed: failedTotal },
          corruptLines: corruptAuditLines,
        },
        ledger,
        quoteCache: {
          entries: Object.keys(qc.cache.by_id).length,
          svrMappings: Object.keys(qc.cache.by_svr).length,
          corrupt: qc.corrupt,
        },
        seen: {
          count: seenRes.ok && Array.isArray(seenRes.value) ? seenRes.value.length : 0,
          corrupt: seenCorrupt,
        },
        dispatcher: dispatcherStatus(),
        pending: {
          count: pending.length,
          corrupt: pendingCorrupt,
        },
        media,
        poll: pollState
          ? {
              running: Boolean(pollState.running),
              lastPollAt: pollState.lastPollAt ?? null,
              lastOkAt: pollState.lastOkAt ?? null,
              lastError: pollState.lastError ?? null,
              consecutiveFailures: Number(pollState.consecutiveFailures || 0),
            }
          : null,
        alert: {
          tokenExpired: Boolean(alertState?.tokenExpiredNotified),
          pollFailing: Boolean(alertState?.pollFailureAlertedAt),
        },
        config,
      },
      null,
      2,
    ),
  );
}

async function cmdPreflight(args) {
  const offline = args.includes("--offline");
  const results = [];
  const nodeVersion = process.versions.node.split(".").map(Number);
  const nodeOk = nodeVersion[0] > 20 || (nodeVersion[0] === 20 && nodeVersion[1] >= 6);
  results.push({
    name: "node",
    ok: nodeOk,
    detail: nodeOk ? process.versions.node : `${process.versions.node} < 20.6`,
  });
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    fs.accessSync(STATE_DIR, fs.constants.W_OK);
    const probe = path.join(STATE_DIR, `.preflight-${process.pid}`);
    fs.writeFileSync(probe, "ok", { mode: 0o600 });
    fs.unlinkSync(probe);
    results.push({ name: "state dir", ok: true, detail: STATE_DIR });
  } catch (err) {
    results.push({ name: "state dir", ok: false, detail: `${STATE_DIR} not writable: ${err?.message || err}` });
  }
  if (offline) {
    results.push({ name: "network", ok: true, detail: "skipped (--offline)" });
  } else {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        await fetch(DEFAULT_BASE_URL, { method: "GET", signal: controller.signal });
        results.push({ name: "network", ok: true, detail: "ilinkai reachable" });
      } finally {
        clearTimeout(timer);
      }
    } catch {
      results.push({ name: "network", ok: false, detail: "ilinkai unreachable" });
    }
  }
  for (const r of results) console.log(`PREFLIGHT ${r.name}: ${r.ok ? "PASS" : "FAIL"} (${r.detail})`);
  const failed = results.filter((r) => !r.ok).map((r) => r.name);
  if (failed.length > 0) {
    console.log(`PREFLIGHT_FAILED: ${failed.join(", ")}`);
    process.exitCode = 1;
    return 1;
  }
  console.log("PREFLIGHT_OK");
  return 0;
}

function cmdPruneMedia(args) {
  const parsedAgeDays = Number(flagValue(args, "--max-age-days", MEDIA_PRUNE_MAX_AGE_DAYS));
  const parsedMaxBytes = Number(flagValue(args, "--max-bytes", MEDIA_PRUNE_MAX_TOTAL_BYTES));
  const maxAgeDays = Number.isFinite(parsedAgeDays) ? parsedAgeDays : MEDIA_PRUNE_MAX_AGE_DAYS;
  const maxTotalBytes = Number.isFinite(parsedMaxBytes)
    ? parsedMaxBytes
    : MEDIA_PRUNE_MAX_TOTAL_BYTES;
  const dryRun = args.includes("--dry-run");
  const qc = loadQuoteCache();
  if (qc.corrupt) {
    console.log(`PRUNE_FAILED: quote cache is corrupt (${QUOTE_CACHE_FILE}); refusing to prune media`);
    process.exitCode = 1;
    return 1;
  }
  const refPaths = new Set();
  const refNames = new Set();
  for (const ent of Object.values(qc.cache.by_id)) {
    const paths = [];
    if (typeof ent?.media_path === "string" && ent.media_path) paths.push(ent.media_path);
    if (Array.isArray(ent?.media_paths)) paths.push(...ent.media_paths.filter((p) => typeof p === "string"));
    for (const p of paths) {
      const abs = path.resolve(p);
      refPaths.add(abs);
      refNames.add(path.basename(abs));
    }
  }
  let names;
  try {
    names = fs.readdirSync(INBOUND_DIR);
  } catch (err) {
    if (err?.code === "ENOENT") {
      console.log("PRUNE_OK deleted=0 freed=0 skipped=0");
      return 0;
    }
    console.log(`PRUNE_FAILED: ${err?.message || err}`);
    process.exitCode = 1;
    return 1;
  }
  const now = Date.now();
  const cutoff = now - Math.max(0, maxAgeDays) * 86400_000;
  let skipped = 0;
  const files = [];
  for (const name of names) {
    const fp = path.join(INBOUND_DIR, name);
    try {
      const st = fs.statSync(fp);
      if (!st.isFile()) continue;
      files.push({ path: fp, mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      skipped += 1;
    }
  }
  const exempt = (f) => refPaths.has(path.resolve(f.path)) || refNames.has(path.basename(f.path));
  const remove = (f) => {
    if (dryRun) return true;
    try {
      fs.unlinkSync(f.path);
      return true;
    } catch {
      return false;
    }
  };
  let deleted = 0;
  let freed = 0;
  let kept = [];
  for (const f of files) {
    if (f.mtimeMs < cutoff && !exempt(f)) {
      if (remove(f)) {
        deleted += 1;
        freed += f.size;
      } else {
        skipped += 1;
        kept.push(f);
      }
    } else {
      kept.push(f);
    }
  }
  let total = kept.reduce((sum, f) => sum + f.size, 0);
  if (total > maxTotalBytes) {
    for (const f of [...kept].sort((a, b) => a.mtimeMs - b.mtimeMs)) {
      if (total <= maxTotalBytes) break;
      if (exempt(f)) continue;
      if (remove(f)) {
        deleted += 1;
        freed += f.size;
        total -= f.size;
        kept = kept.filter((k) => k !== f);
      }
    }
  }
  console.log(
    `${dryRun ? "PRUNE_DRY_RUN" : "PRUNE_OK"} deleted=${deleted} freed=${freed} skipped=${skipped}`,
  );
  return 0;
}

function cmdWatchdog(args) {
  const maxAgeMins = Number(flagValue(args, "--max-age-mins", WATCHDOG_MAX_AGE_MINS));
  if (fs.existsSync(path.join(STATE_DIR, "watchdog-off"))) {
    console.log("WATCHDOG_DISABLED");
    return 0;
  }
  const now = Date.now();
  const pollRes = readJsonStrict(POLL_STATE_FILE);
  let heartbeat = null;
  if (pollRes.exists && pollRes.ok && pollRes.value && typeof pollRes.value === "object") {
    const u = Number(pollRes.value.updatedAt || 0);
    if (u > 0) heartbeat = u;
  }
  const stateRes = readJsonStrict(WATCHDOG_STATE_FILE);
  const alerted = Boolean(stateRes.exists && stateRes.ok && stateRes.value?.alerted);
  const setAlerted = (value) => {
    try {
      writeJsonSecure(WATCHDOG_STATE_FILE, { alerted: value });
    } catch {}
  };
  const ageMs = heartbeat === null ? null : now - heartbeat;
  if (ageMs === null || ageMs > maxAgeMins * 60_000) {
    const detail =
      ageMs === null ? "no poll heartbeat yet" : `heartbeat ${fmtAge(ageMs / 1000)} old`;
    if (!alerted) {
      setAlerted(true);
      console.log(`WATCHDOG_ALERT:${detail}`);
    } else {
      console.log(`WATCHDOG_STALE:${detail}`);
    }
    process.exitCode = 1;
    return 1;
  }
  if (alerted) {
    setAlerted(false);
    console.log("WATCHDOG_RECOVERED");
    return 0;
  }
  console.log(`WATCHDOG_OK:heartbeat ${fmtAge(ageMs / 1000)} old`);
  return 0;
}

function cmdLogout() {
  for (const f of [
    ACCOUNT_FILE,
    SYNC_BUF_FILE,
    CONTEXT_TOKENS_FILE,
    TYPING_TICKETS_FILE,
    PENDING_REQS_FILE,
    ALERT_STATE_FILE,
  ]) {
    try {
      fs.unlinkSync(f);
    } catch {}
  }
  console.log(`Cleared local WeChat ClawBot credentials in ${STATE_DIR}.`);
}

function printHelp() {
  console.log(`orca-weixin CLI helper (state dir: ${STATE_DIR})

Usage:
  node bin/orca-weixin.mjs send --text-file <file> [--file <attachment>]... [--to <userId>] [--req <reqId>] [--key <id>] [--bot <label>]
  node bin/orca-weixin.mjs send --text "<message>" [--file <attachment>]...
  node bin/orca-weixin.mjs status [--id <number>]
  node bin/orca-weixin.mjs claim --id N --request ID --attempt N --provider NAME --ticket-file PATH
  node bin/orca-weixin.mjs submit --id N --request ID --attempt N --provider NAME --complete --text-file PATH
  node bin/orca-weixin.mjs pending
  node bin/orca-weixin.mjs health [--offline]
  node bin/orca-weixin.mjs stats
  node bin/orca-weixin.mjs preflight [--offline]
  node bin/orca-weixin.mjs prune-media [--max-age-days N] [--max-bytes N] [--dry-run]
  node bin/orca-weixin.mjs watchdog [--max-age-mins N]
  node bin/orca-weixin.mjs logout
`);
}

async function main() {
  const [sub, ...rest] = process.argv.slice(2);
  if (sub === "claim" || sub === "submit" || (sub === "status" && rest.length)) {
    try { await requestCommand(sub, rest); }
    catch { throw new Error("REQUEST_REFUSED"); }
  } else if (sub === "send") {
    await cmdSend(rest);
  } else if (sub === "status") {
    cmdStatus();
  } else if (sub === "pending") {
    cmdPending();
  } else if (sub === "logout") {
    cmdLogout();
  } else if (sub === "health") {
    await cmdHealth(rest);
  } else if (sub === "stats") {
    cmdStats();
  } else if (sub === "preflight") {
    await cmdPreflight(rest);
  } else if (sub === "prune-media") {
    cmdPruneMedia(rest);
  } else if (sub === "watchdog") {
    cmdWatchdog(rest);
  } else {
    printHelp();
  }
}

main().catch((err) => {
  console.error(`[orca-weixin] error: ${err?.message || String(err)}`);
  process.exit(1);
});
