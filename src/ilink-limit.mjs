// This module is used verbatim by the TypeScript worker and the Node CLI.
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

export class IlinkRateLimitError extends Error {
  constructor(retryAt, attempts = 1) {
    super('ILINK_RATE_LIMITED: retry at ' + new Date(retryAt).toISOString())
    this.name = 'IlinkRateLimitError'
    this.outcome = 'rate_limited'
    this.retryAt = retryAt
    this.attempts = attempts
  }
}

export function retryDeadline(header, strikes, now = Date.now()) {
  const value = header?.trim() ?? ''
  const requested = /^\d+$/.test(value) ? now + Number(value) * 1000
    : /^[A-Za-z]{3,9},? /.test(value) ? Date.parse(value) : NaN
  const backoff = Math.min(60, 2 ** (strikes - 1)) * MINUTE
  return Math.min(now + DAY, Math.max(now + backoff, requested || 0))
}

export function isRateLimited(body) {
  return [body?.ret, body?.code, body?.errcode].some(code => code === 429 || code === '429')
}

export async function readIlinkSendBody(response) {
  // Respect 429 even if its body is empty, hangs or gets truncated.
  if (response.status === 429) {
    void response.body?.cancel().catch(() => {})
    throw new IlinkRateLimitError(retryDeadline(response.headers.get('retry-after'), 1))
  }
  const raw = await response.text()
  if (!response.ok) return raw
  // Only inspect status fields. The caller still does lossless ID parsing.
  let body
  try { body = JSON.parse(raw) } catch { return raw }
  if (isRateLimited(body)) {
    throw new IlinkRateLimitError(retryDeadline(response.headers.get('retry-after'), 1))
  }
  return raw
}

function loadBook(file) {
  let book
  try {
    book = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    if (err.code === 'ENOENT') return {}
    throw new Error('ILINK_COOLDOWN_UNREADABLE')
  }
  if (!book || typeof book !== 'object' || Array.isArray(book) ||
      Object.values(book).some(v => !Number.isSafeInteger(v?.retryAt) ||
        !Number.isInteger(v?.strikes) || v.strikes < 1 || v.strikes > 7)) {
    throw new Error('ILINK_COOLDOWN_INVALID')
  }
  return book
}

function saveBook(file, book) {
  const tmp = file + '.tmp-' + randomUUID()
  try {
    fs.writeFileSync(tmp, JSON.stringify(book), { flag: 'wx', mode: 0o600 })
    fs.renameSync(tmp, file)
  } finally {
    try { fs.unlinkSync(tmp) } catch {}
  }
}

// Keep the original intent and already-sent parts alive across a long wait.
// The ledger lock is still held here. Do not extend unrelated keys.
function deferLedger(dir, key, parts, retryAt) {
  if (!key) return
  const file = path.join(dir, 'send-ledger.json')
  const ledger = JSON.parse(fs.readFileSync(file, 'utf8'))
  let changed = false
  for (let i = 1; i <= parts; i++) {
    const entry = ledger[parts === 1 ? key : key + '-' + i]
    if (entry && (entry.cooldownUntil ?? 0) < retryAt) {
      entry.cooldownUntil = retryAt
      changed = true
    }
  }
  if (changed) saveBook(file, ledger)
}

// Caller holds send-ledger.lock through check, send and update, even for
// unkeyed pushes. A local refusal must not count as another server strike.
export async function withIlinkCooldown(dir, accountId, token, send, ledgerKey, parts) {
  const file = path.join(dir, 'ilink-cooldown.json')
  const key = createHash('sha256').update(accountId ? 'account:' + accountId : 'token:' + token).digest('hex')
  const book = loadBook(file)
  const now = Date.now()
  for (const [id, entry] of Object.entries(book)) {
    if (entry.retryAt < now - DAY) delete book[id]
  }
  const refuse = (retryAt, attempts) => {
    try { deferLedger(dir, ledgerKey, parts, retryAt) } catch {
      process.stderr.write('[orca-weixin] warning: could not extend send ledger retention\n')
    }
    throw new IlinkRateLimitError(retryAt, attempts)
  }
  const previous = book[key]
  if (previous?.retryAt > now) return refuse(previous.retryAt, 0)
  let result
  try {
    result = await send()
  } catch (err) {
    if (!(err instanceof IlinkRateLimitError)) throw err
    const strikes = Math.min(7, (previous?.strikes ?? 0) + 1)
    const retryAt = Math.max(err.retryAt, retryDeadline(null, strikes))
    book[key] = { strikes, retryAt }
    try { saveBook(file, book) } catch {
      // Preserve the server deadline for the dispatcher's durable outbox.
      process.stderr.write('[orca-weixin] warning: iLink cooldown persistence failed\n')
    }
    return refuse(retryAt, err.attempts)
  }
  if (previous) {
    delete book[key]
    // A completed network send must still be committed to the ledger.
    try { saveBook(file, book) } catch {
      process.stderr.write('[orca-weixin] warning: expired iLink cooldown cleanup failed\n')
    }
  }
  return result
}
