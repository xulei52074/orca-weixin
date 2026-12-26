import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ActivityEntry, BridgeConfigView } from './protocol'
import { withFileLockSync } from './filelock'

export interface AccountRecord {
  accountId: string
  botToken: string
  baseUrl: string
  cdnBaseUrl: string
  ownerUserId: string
  savedAt: string
}

export interface PersistedBridgeConfig extends BridgeConfigView {
  terminalHandle?: string
  dispatcher?: {
    enabled: boolean
    ownerUserId?: string
    timeoutMs?: number
    releaseTaskId?: number
    reliableInbox?: boolean
    senderIncarnationId?: string
    claimMode?: boolean
    homeSessionId?: string
    fallbackAgents?: ('codex' | 'antigravity')[]
    fallbackScope?: 'read-only' | 'authorized'
    fallbackWorktree?: string
    recoverHome?: boolean
    backlogKeepAlive?: boolean
  }
  /** Quiet window (ms) used to merge a burst of owner messages. */
  coalesceWindowMs?: number
  /** How long poll failures must persist before alerting the owner. */
  pollFailureAlertMs?: number
  /** How long an unanswered request may run before the bridge sends one WeChat timeout notice. */
  longTaskNoticeMs?: number
  /** Extra state dirs whose quote-cache.json is merged for quote restoration (e.g. outbox mirror). */
  quoteCacheDirs?: string[]
}

export interface PendingReqMeta {
  botName: string
  explicit: boolean
  fromUserId: string
  createdAt: number
  summary?: string
  noticeSentAt?: number
}

export interface PendingReqEntry extends PendingReqMeta {
  requestId: string
}

export interface QuoteCacheEntry {
  text: string
  kind: string
  from: 'user' | 'bot'
  at: number
  media_path?: string
  media_paths?: string[]
}

export interface QuoteCache {
  by_id: Record<string, QuoteCacheEntry>
  by_svr: Record<string, string>
}

export interface QuoteCacheLoadResult {
  cache: QuoteCache
  corrupt: boolean
  error?: string
}

export interface SendLedgerEntry {
  client_id: string
  status: 'intent' | 'sent'
  at: number
  cooldownUntil?: number
  result?: string
}

export interface SendAuditEntry {
  ts: number
  direction: string
  to: string
  client_id: string | null
  result: string
  error?: string
  attempt?: number
  elapsed_ms?: number
}

export interface AlertState {
  pollFailingSince?: number | null
  pollFailureAlertedAt?: number | null
  tokenExpiredSince?: number | null
  tokenExpiredNotifiedAt?: number | null
  tokenExpiredNotified?: boolean
}

export interface PollState {
  updatedAt: number
  lastPollAt: number | null
  lastOkAt: number | null
  lastError: string | null
  consecutiveFailures: number
  failingSince: number | null
  running: boolean
}

export class StateFileCorruptError extends Error {
  readonly file: string
  constructor(file: string, message: string) {
    super(message)
    this.name = 'StateFileCorruptError'
    this.file = file
  }
}

const REQ_TTL_MS = 24 * 3600_000
export const SEEN_CAP = 500
export const SEEN_HARD_CAP = 1000
export const QUOTE_CACHE_TTL_MS = 30 * 24 * 3600_000
export const QUOTE_CACHE_CAP = 10_000
export const SEND_LEDGER_TTL_MS = 24 * 3600_000
export const SEND_AUDIT_CAP = 1000
export const DEFAULT_COALESCE_WINDOW_MS = 2000
export const DEFAULT_POLL_FAILURE_ALERT_MS = 10 * 60_000
export const DEFAULT_LONG_TASK_NOTICE_MS = 10 * 60_000

export function emptyQuoteCache(): QuoteCache {
  return { by_id: {}, by_svr: {} }
}

export function trimQuoteCache(cache: QuoteCache, now = Date.now()): QuoteCache {
  const byId = cache.by_id
  for (const [mid, entry] of Object.entries(byId)) {
    const at = Number(entry?.at ?? 0)
    if (!entry || typeof entry !== 'object' || now - at > QUOTE_CACHE_TTL_MS) {
      delete byId[mid]
    }
  }
  const ids = Object.keys(byId)
  if (ids.length > QUOTE_CACHE_CAP) {
    ids.sort((a, b) => Number(byId[a]?.at ?? 0) - Number(byId[b]?.at ?? 0))
    for (const mid of ids.slice(0, ids.length - QUOTE_CACHE_CAP)) delete byId[mid]
  }
  const bySvr: Record<string, string> = {}
  for (const [svr, mid] of Object.entries(cache.by_svr)) {
    if (mid && byId[mid]) bySvr[svr] = mid
  }
  return { by_id: byId, by_svr: bySvr }
}

export function resolveQuoteRefFromCache(
  cache: QuoteCache,
  ref: { msgId?: string; svrId?: string }
): QuoteCacheEntry | null {
  let target = ref.msgId ? String(ref.msgId) : ''
  if (!target && ref.svrId) target = cache.by_svr[String(ref.svrId)] ?? ''
  if (!target) return null
  return cache.by_id[target] ?? null
}

export function resolveDefaultStateDir(): string {
  if (process.env.ORCA_WEIXIN_STATE_DIR?.trim()) {
    return path.resolve(process.env.ORCA_WEIXIN_STATE_DIR.trim())
  }
  return path.join(os.homedir(), '.orca-weixin')
}

export class StateStore {
  readonly dir: string
  readonly inboundDir: string

  constructor(stateDir?: string) {
    this.dir = stateDir ? path.resolve(stateDir) : resolveDefaultStateDir()
    this.inboundDir = path.join(this.dir, 'inbound')
  }

  ensureDirs(): void {
    fs.mkdirSync(this.inboundDir, { recursive: true, mode: 0o700 })
    try {
      fs.chmodSync(this.dir, 0o700)
      fs.chmodSync(this.inboundDir, 0o700)
    } catch {}
  }

  filePath(name: string): string {
    return path.join(this.dir, name)
  }

  readJson<T>(name: string, fallback: T): T {
    const fp = this.filePath(name)
    try {
      if (!fs.existsSync(fp)) return fallback
      return JSON.parse(fs.readFileSync(fp, 'utf-8')) as T
    } catch {
      return fallback
    }
  }

  writeJsonSecure(name: string, data: unknown): void {
    this.ensureDirs()
    const fp = this.filePath(name)
    const tmp = `${fp}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`
    try {
      const fd = fs.openSync(tmp, 'wx', 0o600)
      try {
        fs.writeFileSync(fd, JSON.stringify(data, null, 2))
        if (['dispatch-queue.json', 'sync-buf.json', 'seen-ids.json', 'send-ledger.json'].includes(name)) fs.fsyncSync(fd)
      } finally { fs.closeSync(fd) }
      fs.renameSync(tmp, fp)
    } catch (err) {
      try { fs.unlinkSync(tmp) } catch {}
      throw err
    }
    try {
      fs.chmodSync(fp, 0o600)
    } catch {}
  }

  deleteFile(name: string): void {
    try {
      fs.unlinkSync(this.filePath(name))
    } catch {}
  }

  getAccount(): AccountRecord | null {
    return this.readJson<AccountRecord | null>('account.json', null)
  }

  saveAccount(account: AccountRecord): void {
    this.writeJsonSecure('account.json', account)
  }

  clearAccount(): void {
    this.deleteFile('account.json')
    this.deleteFile('sync-buf.json')
    this.deleteFile('context-tokens.json')
    this.deleteFile('typing-tickets.json')
    this.deleteFile('typing-active.json')
    this.clearPendingReqs()
    withFileLockSync(this.filePath('dispatch-queue.lock'), () => this.deleteFile('dispatch-queue.json'))
    this.deleteFile('alert-state.json')
  }

  getConfig(): PersistedBridgeConfig {
    const raw = this.readJson<Partial<PersistedBridgeConfig>>('config.json', {})
    const coalesceWindowMs =
      typeof raw.coalesceWindowMs === 'number' &&
      Number.isFinite(raw.coalesceWindowMs) &&
      raw.coalesceWindowMs >= 0
        ? raw.coalesceWindowMs
        : DEFAULT_COALESCE_WINDOW_MS
    const pollFailureAlertMs =
      typeof raw.pollFailureAlertMs === 'number' &&
      Number.isFinite(raw.pollFailureAlertMs) &&
      raw.pollFailureAlertMs > 0
        ? raw.pollFailureAlertMs
        : DEFAULT_POLL_FAILURE_ALERT_MS
    const longTaskNoticeMs =
      typeof raw.longTaskNoticeMs === 'number' &&
      Number.isFinite(raw.longTaskNoticeMs) &&
      raw.longTaskNoticeMs >= 0
        ? raw.longTaskNoticeMs
        : DEFAULT_LONG_TASK_NOTICE_MS
    const quoteCacheDirs = Array.isArray(raw.quoteCacheDirs)
      ? raw.quoteCacheDirs
          .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          .map((p) => p.trim())
      : []
    return {
      routingMode: raw.routingMode === 'direct' ? 'direct' : 'unified',
      entryBot: typeof raw.entryBot === 'string' ? raw.entryBot : '',
      defaultBot: typeof raw.defaultBot === 'string' ? raw.defaultBot : '',
      autoStart: Boolean(raw.autoStart),
      coalesceWindowMs,
      pollFailureAlertMs,
      longTaskNoticeMs,
      ...(quoteCacheDirs.length > 0 ? { quoteCacheDirs } : {}),
      ...(raw.dispatcher !== undefined ? { dispatcher: raw.dispatcher } : {}),
      ...(raw.terminalHandle ? { terminalHandle: raw.terminalHandle } : {})
    }
  }

  saveConfig(patch: Partial<PersistedBridgeConfig>): PersistedBridgeConfig {
    // A settings refresh must not silently replace unreadable local dispatcher policy.
    const current = this.readJsonStrict('config.json')
    if (current.exists && (!current.ok || !current.value || typeof current.value !== 'object' || Array.isArray(current.value))) {
      throw new StateFileCorruptError('config.json', 'invalid config.json')
    }
    const next: PersistedBridgeConfig = {
      ...this.getConfig(),
      ...patch
    }
    this.writeJsonSecure('config.json', next)
    return next
  }

  getSyncBuf(): string {
    return this.readJson<{ get_updates_buf?: string }>('sync-buf.json', {}).get_updates_buf ?? ''
  }

  saveSyncBuf(buf: string): void {
    this.writeJsonSecure('sync-buf.json', { get_updates_buf: buf })
  }

  getContextTokens(): Record<string, string> {
    return this.readJson<Record<string, string>>('context-tokens.json', {})
  }

  setContextToken(userId: string, token: string): void {
    const tokens = this.getContextTokens()
    tokens[userId] = token
    this.writeJsonSecure('context-tokens.json', tokens)
  }

  getTypingTickets(): Record<string, string> {
    return this.readJson<Record<string, string>>('typing-tickets.json', {})
  }

  setTypingTicket(userId: string, ticket: string): void {
    const tickets = this.getTypingTickets()
    tickets[userId] = ticket
    this.writeJsonSecure('typing-tickets.json', tickets)
  }

  getDeliveredReqs(): Record<string, number> {
    return this.readJson<Record<string, number>>('delivered-reqs.json', {})
  }

  markDeliveredReq(reqId: string): void {
    withFileLockSync(this.filePath('reply-state.lock'), () => {
      const delivered = this.getDeliveredReqs()
      delivered[reqId] = Date.now()
      const cutoff = Date.now() - REQ_TTL_MS
      for (const k of Object.keys(delivered)) {
        if (delivered[k] < cutoff) delete delivered[k]
      }
      this.writeJsonSecure('delivered-reqs.json', delivered)
      this.deletePending(reqId)
    })
  }

  getPendingReqs(): Record<string, PendingReqMeta> {
    const raw = this.readJson<Record<string, PendingReqMeta>>('pending-reqs.json', {})
    if (!raw || typeof raw !== 'object') return {}
    const delivered = this.getDeliveredReqs()
    const cutoff = Date.now() - REQ_TTL_MS
    const active: Record<string, PendingReqMeta> = {}
    for (const [reqId, meta] of Object.entries(raw)) {
      if (!reqId || !meta || typeof meta !== 'object') continue
      if (delivered[reqId]) continue
      if (typeof meta.createdAt === 'number' && meta.createdAt < cutoff) continue
      active[reqId] = {
        botName: String(meta.botName || ''),
        explicit: Boolean(meta.explicit),
        fromUserId: String(meta.fromUserId || ''),
        createdAt: typeof meta.createdAt === 'number' ? meta.createdAt : Date.now(),
        ...(typeof meta.summary === 'string' && meta.summary
          ? { summary: meta.summary.slice(0, 200) }
          : {}),
        ...(typeof meta.noticeSentAt === 'number' && meta.noticeSentAt > 0
          ? { noticeSentAt: meta.noticeSentAt }
          : {})
      }
    }
    return active
  }

  setPendingReq(reqId: string, meta: PendingReqMeta): void {
    if (!reqId) return
    withFileLockSync(this.filePath('reply-state.lock'), () => {
      if (this.getDeliveredReqs()[reqId]) return
      const pending = this.getPendingReqs()
      pending[reqId] = meta
      this.writeJsonSecure('pending-reqs.json', pending)
    })
  }

  removePendingReq(reqId: string): void {
    if (reqId) withFileLockSync(this.filePath('reply-state.lock'), () => this.deletePending(reqId))
  }

  private deletePending(reqId: string): void {
    const raw = this.readJson<Record<string, PendingReqMeta>>('pending-reqs.json', {})
    if (!raw || !(reqId in raw)) return
    delete raw[reqId]
    this.writeJsonSecure('pending-reqs.json', raw)
  }

  clearPendingReqs(): void {
    withFileLockSync(this.filePath('reply-state.lock'), () => this.deleteFile('pending-reqs.json'))
  }

  getActivity(limit = 20): ActivityEntry[] {
    const list = this.readJson<ActivityEntry[]>('activity.json', [])
    if (!Array.isArray(list)) return []
    return list.slice(0, limit)
  }

  appendActivity(entry: Omit<ActivityEntry, 'id'>): ActivityEntry {
    const list = this.readJson<ActivityEntry[]>('activity.json', [])
    const item: ActivityEntry = {
      id: `act-${Date.now()}-${Math.random().toString(16).slice(2, 7)}`,
      ...entry
    }
    const next = [item, ...(Array.isArray(list) ? list : [])].slice(0, 50)
    this.writeJsonSecure('activity.json', next)
    return item
  }

  clearActivity(): void {
    this.writeJsonSecure('activity.json', [])
  }

  private readJsonStrict(name: string): {
    exists: boolean
    ok: boolean
    value?: unknown
    error?: string
  } {
    const fp = this.filePath(name)
    let text: string
    try {
      text = fs.readFileSync(fp, 'utf-8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { exists: false, ok: true }
      return { exists: true, ok: false, error: String(err) }
    }
    try {
      return { exists: true, ok: true, value: JSON.parse(text) }
    } catch (err) {
      return { exists: true, ok: false, error: String(err) }
    }
  }

  private quarantineFile(name: string): string | null {
    const fp = this.filePath(name)
    const target = `${fp}.corrupt-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`
    try {
      fs.renameSync(fp, target)
      return target
    } catch {
      return null
    }
  }

  // -------------------------------------------------------------------------
  // Persistent inbound dedupe (seen-ids.json)
  // -------------------------------------------------------------------------

  loadSeenIds(): { ids: string[]; corrupt: boolean } {
    const res = this.readJsonStrict('seen-ids.json')
    if (!res.exists) return { ids: [], corrupt: false }
    if (!res.ok || !Array.isArray(res.value)) return { ids: [], corrupt: true }
    const ids = res.value.filter((v): v is string => typeof v === 'string' && v.length > 0)
    return { ids, corrupt: false }
  }

  /**
   * Merge newly delivered message ids into seen-ids.json. A corrupt file is
   * left untouched (never overwritten with just the latest batch), because
   * wiping the dedupe history could double-reply a server redelivery.
   */
  markSeenIds(ids: string[], opts: { cap?: number } = {}): { ok: boolean; corrupt: boolean; count: number } {
    const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))]
    if (unique.length === 0) {
      const current = this.loadSeenIds()
      return { ok: !current.corrupt, corrupt: current.corrupt, count: current.ids.length }
    }
    // Keep a batch larger than the soft cap whole (so a crash before the
    // cursor write cannot roll off in-batch ids), but never exceed the hard cap.
    const cap = Math.min(SEEN_HARD_CAP, Math.max(opts.cap ?? SEEN_CAP, unique.length))
    try {
      return withFileLockSync(this.filePath('seen-ids.lock'), () => {
        const current = this.loadSeenIds()
        if (current.corrupt) {
          return { ok: false, corrupt: true, count: 0 }
        }
        const merged = [...current.ids]
        const have = new Set(merged)
        for (const id of unique) {
          if (!have.has(id)) {
            have.add(id)
            merged.push(id)
          }
        }
        const trimmed = merged.slice(-cap)
        this.writeJsonSecure('seen-ids.json', trimmed)
        return { ok: true, corrupt: false, count: trimmed.length }
      })
    } catch {
      return { ok: false, corrupt: false, count: 0 }
    }
  }

  // -------------------------------------------------------------------------
  // Send ledger + audit log
  // -------------------------------------------------------------------------

  loadSendLedger(): Record<string, SendLedgerEntry> {
    const res = this.readJsonStrict('send-ledger.json')
    if (!res.exists) return {}
    if (!res.ok) {
      throw new StateFileCorruptError('send-ledger.json', `send ledger unreadable: ${res.error ?? 'invalid JSON'}`)
    }
    const value = res.value
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new StateFileCorruptError('send-ledger.json', 'send ledger is not an object')
    }
    return value as Record<string, SendLedgerEntry>
  }

  writeSendLedger(book: Record<string, SendLedgerEntry>): void {
    this.writeJsonSecure('send-ledger.json', book)
  }

  appendSendAudit(entry: SendAuditEntry): void {
    try {
      this.ensureDirs()
      const fp = this.filePath('send-audit.jsonl')
      if (entry.error && !/^SEND_TEXT_(EMPTY|LOOKS_LIKE_FLAG)$/.test(entry.error)) {
        entry = { ...entry, error: 'send_failed' }
      }
      const audit = this.getConfig().dispatcher?.reliableInbox
        ? { ts: entry.ts, direction: entry.direction, result: entry.result, elapsed_ms: entry.elapsed_ms, error: entry.error }
        : entry
      fs.appendFileSync(fp, `${JSON.stringify(audit)}\n`, { encoding: 'utf-8', mode: 0o600 })
      try {
        fs.chmodSync(fp, 0o600)
      } catch {}
      let lines: string[] | null = null
      try {
        lines = fs.readFileSync(fp, 'utf-8').split('\n').filter((l) => l.trim().length > 0)
      } catch {}
      if (lines && lines.length > SEND_AUDIT_CAP) {
        const kept = lines.slice(-SEND_AUDIT_CAP)
        const tmp = `${fp}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`
        fs.writeFileSync(tmp, `${kept.join('\n')}\n`, { encoding: 'utf-8', mode: 0o600 })
        fs.renameSync(tmp, fp)
        try {
          fs.chmodSync(fp, 0o600)
        } catch {}
      }
    } catch {}
  }

  readSendAudit(): { entries: SendAuditEntry[]; corruptLines: number } {
    const fp = this.filePath('send-audit.jsonl')
    let raw: string
    try {
      raw = fs.readFileSync(fp, 'utf-8')
    } catch {
      return { entries: [], corruptLines: 0 }
    }
    const entries: SendAuditEntry[] = []
    let corruptLines = 0
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          corruptLines += 1
          continue
        }
        entries.push(parsed as SendAuditEntry)
      } catch {
        corruptLines += 1
      }
    }
    return { entries, corruptLines }
  }

  // -------------------------------------------------------------------------
  // Quote cache (quote-cache.json)
  // -------------------------------------------------------------------------

  loadQuoteCache(): QuoteCacheLoadResult {
    const res = this.readJsonStrict('quote-cache.json')
    if (!res.exists) return { cache: this.mergeExtraQuoteCaches(emptyQuoteCache()), corrupt: false }
    if (!res.ok) {
      return { cache: emptyQuoteCache(), corrupt: true, error: res.error }
    }
    const raw = res.value
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { cache: emptyQuoteCache(), corrupt: true, error: 'quote cache is not an object' }
    }
    const obj = raw as { by_id?: unknown; by_svr?: unknown }
    if (obj.by_id === undefined) {
      return { cache: emptyQuoteCache(), corrupt: true, error: 'quote cache missing by_id' }
    }
    if (!obj.by_id || typeof obj.by_id !== 'object' || Array.isArray(obj.by_id)) {
      return { cache: emptyQuoteCache(), corrupt: true, error: 'quote cache by_id is not an object' }
    }
    const byId: Record<string, QuoteCacheEntry> = {}
    for (const [mid, value] of Object.entries(obj.by_id as Record<string, unknown>)) {
      if (!mid || !value || typeof value !== 'object' || Array.isArray(value)) continue
      const ent = value as Partial<QuoteCacheEntry>
      byId[mid] = {
        text: typeof ent.text === 'string' ? ent.text : '',
        kind: typeof ent.kind === 'string' ? ent.kind : 'text',
        from: ent.from === 'bot' ? 'bot' : 'user',
        at: typeof ent.at === 'number' ? ent.at : 0,
        ...(typeof ent.media_path === 'string' && ent.media_path
          ? { media_path: ent.media_path }
          : {}),
        ...(Array.isArray(ent.media_paths)
          ? { media_paths: ent.media_paths.filter((p): p is string => typeof p === 'string') }
          : {})
      }
    }
    const bySvr: Record<string, string> = {}
    if (obj.by_svr && typeof obj.by_svr === 'object' && !Array.isArray(obj.by_svr)) {
      for (const [svr, mid] of Object.entries(obj.by_svr as Record<string, unknown>)) {
        if (typeof mid === 'string' && mid) bySvr[svr] = mid
      }
    }
    return { cache: this.mergeExtraQuoteCaches({ by_id: byId, by_svr: bySvr }), corrupt: false }
  }

  /**
   * Merge quote caches written by other state dirs (for example the outbox
   * mirror used by sandboxed automations). Best-effort: missing or corrupt
   * extra caches never affect the primary cache.
   */
  private mergeExtraQuoteCaches(cache: QuoteCache): QuoteCache {
    let dirs: string[] = []
    try {
      dirs = this.getConfig().quoteCacheDirs ?? []
    } catch {
      dirs = []
    }
    if (dirs.length === 0) return cache
    const byId: Record<string, QuoteCacheEntry> = { ...cache.by_id }
    const bySvr: Record<string, string> = { ...cache.by_svr }
    for (const dir of dirs) {
      try {
        if (path.resolve(dir) === this.dir) continue
        const raw = JSON.parse(fs.readFileSync(path.join(dir, 'quote-cache.json'), 'utf-8')) as {
          by_id?: unknown
          by_svr?: unknown
        }
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
        if (raw.by_id && typeof raw.by_id === 'object' && !Array.isArray(raw.by_id)) {
          for (const [mid, value] of Object.entries(raw.by_id as Record<string, unknown>)) {
            if (!mid || !value || typeof value !== 'object' || Array.isArray(value)) continue
            const ent = value as Partial<QuoteCacheEntry>
            const at = typeof ent.at === 'number' ? ent.at : 0
            if (byId[mid] && (byId[mid].at ?? 0) >= at) continue
            byId[mid] = {
              text: typeof ent.text === 'string' ? ent.text : '',
              kind: typeof ent.kind === 'string' ? ent.kind : 'text',
              from: ent.from === 'bot' ? 'bot' : 'user',
              at,
              ...(typeof ent.media_path === 'string' && ent.media_path
                ? { media_path: ent.media_path }
                : {}),
              ...(Array.isArray(ent.media_paths)
                ? { media_paths: ent.media_paths.filter((p): p is string => typeof p === 'string') }
                : {})
            }
          }
        }
        if (raw.by_svr && typeof raw.by_svr === 'object' && !Array.isArray(raw.by_svr)) {
          for (const [svr, mid] of Object.entries(raw.by_svr as Record<string, unknown>)) {
            if (typeof mid === 'string' && mid && !bySvr[svr]) bySvr[svr] = mid
          }
        }
      } catch {
        // Best-effort merge only.
      }
    }
    return { by_id: byId, by_svr: bySvr }
  }

  /**
   * Best-effort merge into the quote cache. A corrupt cache is moved aside to
   * quote-cache.json.corrupt-* (never silently discarded) before rebuilding.
   */
  upsertQuoteEntries(
    entries: Record<string, QuoteCacheEntry>,
    svrMap?: Record<string, string>
  ): { ok: boolean; quarantined?: string; error?: string } {
    if (Object.keys(entries).length === 0 && (!svrMap || Object.keys(svrMap).length === 0)) {
      return { ok: true }
    }
    try {
      return withFileLockSync(this.filePath('quote-cache.lock'), () => {
        let quarantined: string | undefined
        let loaded = this.loadQuoteCache()
        if (loaded.corrupt) {
          const target = this.quarantineFile('quote-cache.json')
          if (target) quarantined = target
          loaded = { cache: emptyQuoteCache(), corrupt: false }
        }
        const cache: QuoteCache = {
          by_id: { ...loaded.cache.by_id },
          by_svr: { ...loaded.cache.by_svr }
        }
        for (const [mid, ent] of Object.entries(entries)) {
          cache.by_id[mid] = ent
        }
        if (svrMap) {
          for (const [svr, mid] of Object.entries(svrMap)) {
            if (svr && mid) cache.by_svr[svr] = mid
          }
        }
        const trimmed = trimQuoteCache(cache)
        this.writeJsonSecure('quote-cache.json', trimmed)
        return { ok: true, ...(quarantined ? { quarantined } : {}) }
      })
    } catch (err) {
      return { ok: false, error: String(err) }
    }
  }

  // -------------------------------------------------------------------------
  // Alert + poll health state
  // -------------------------------------------------------------------------

  loadAlertState(): { state: AlertState; corrupt: boolean } {
    const res = this.readJsonStrict('alert-state.json')
    if (!res.exists) return { state: {}, corrupt: false }
    if (!res.ok || !res.value || typeof res.value !== 'object' || Array.isArray(res.value)) {
      return { state: {}, corrupt: true }
    }
    return { state: res.value as AlertState, corrupt: false }
  }

  saveAlertState(patch: Partial<AlertState>): { quarantined?: string } {
    const loaded = this.loadAlertState()
    let quarantined: string | undefined
    if (loaded.corrupt) {
      const target = this.quarantineFile('alert-state.json')
      if (target) quarantined = target
    }
    const next: AlertState = {
      ...(loaded.corrupt ? {} : loaded.state),
      ...patch
    }
    this.writeJsonSecure('alert-state.json', next)
    return quarantined ? { quarantined } : {}
  }

  loadPollState(): { state: PollState | null; corrupt: boolean } {
    const res = this.readJsonStrict('poll-state.json')
    if (!res.exists) return { state: null, corrupt: false }
    if (!res.ok || !res.value || typeof res.value !== 'object' || Array.isArray(res.value)) {
      return { state: null, corrupt: true }
    }
    const raw = res.value as Partial<PollState>
    const state: PollState = {
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
      lastPollAt: typeof raw.lastPollAt === 'number' ? raw.lastPollAt : null,
      lastOkAt: typeof raw.lastOkAt === 'number' ? raw.lastOkAt : null,
      lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
      consecutiveFailures:
        typeof raw.consecutiveFailures === 'number' && raw.consecutiveFailures >= 0
          ? raw.consecutiveFailures
          : 0,
      failingSince: typeof raw.failingSince === 'number' ? raw.failingSince : null,
      running: Boolean(raw.running)
    }
    return { state, corrupt: false }
  }

  savePollState(state: PollState): void {
    const loaded = this.loadPollState()
    if (loaded.corrupt) this.quarantineFile('poll-state.json')
    this.writeJsonSecure('poll-state.json', state)
  }
}
