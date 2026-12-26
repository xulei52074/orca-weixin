import {
  MessageItemType,
  WeixinSendError,
  generateClientId,
  sendMessageItem,
  splitLongText,
  type FetchLike
} from './ilink'
import { withFileLock } from './filelock'
import { IlinkRateLimitError, withIlinkCooldown } from './ilink-limit.mjs'
import {
  SEND_LEDGER_TTL_MS,
  StateFileCorruptError,
  type SendLedgerEntry,
  type StateStore
} from './state'

/** A logical request keeps the same id across provider attempts and chunk retries. */
export function reliableSendKey(kind: 'ack' | 'reply' | 'verify', requestId: string): string {
  return kind + ':' + requestId
}

export class SendRefusedError extends Error {
  readonly reason: string
  constructor(reason: string, message = reason) {
    super(message)
    this.name = 'SendRefusedError'
    this.reason = reason
  }
}

export class SendLedgerError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SendLedgerError'
  }
}

export interface SendTextResult {
  clientId: string
  serverMessageId?: string
  text: string
  skipped: boolean
  attempts?: number
}

export interface SendTextWithLedgerOptions {
  store: StateStore
  baseUrl: string
  token: string
  to: string
  text: string
  contextToken?: string
  fetchFn?: FetchLike
  /** Idempotency key; retries reuse the same client_id. */
  key?: string
  direction?: string
  fallbackWithoutToken?: boolean
  refuseFlagLike?: boolean
}

export function validateOutgoingText(text: string, refuseFlagLike = true): string | null {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return 'SEND_TEXT_EMPTY'
  if (refuseFlagLike && trimmed.startsWith('--')) return 'SEND_TEXT_LOOKS_LIKE_FLAG'
  return null
}

export function isLedgerEntryFresh(entry: SendLedgerEntry | undefined, now = Date.now()): boolean {
  if (!entry || typeof entry !== 'object') return false
  const at = Number(entry.at ?? 0)
  return at > 0 && now - Math.max(at, entry.cooldownUntil ?? 0) < SEND_LEDGER_TTL_MS
}

export function ledgerEntryIsSent(entry: SendLedgerEntry | undefined): boolean {
  if (!entry) return false
  if (entry.status === 'sent') return true
  return (entry.status as unknown) === undefined && entry.result === 'ok'
}

export function pruneSendLedger(
  book: Record<string, SendLedgerEntry>,
  now = Date.now()
): Record<string, SendLedgerEntry> {
  const out: Record<string, SendLedgerEntry> = {}
  for (const [key, entry] of Object.entries(book)) {
    if (isLedgerEntryFresh(entry, now)) out[key] = entry
  }
  return out
}

export function resolveSendIntent(
  store: StateStore,
  key: string
): { clientId: string; alreadySent: boolean } {
  const now = Date.now()
  const book = store.loadSendLedger()
  const existing = book[key]
  if (isLedgerEntryFresh(existing, now) && existing) {
    if (ledgerEntryIsSent(existing)) {
      return { clientId: String(existing.client_id || ''), alreadySent: true }
    }
    if (existing.status === 'intent' && existing.client_id) {
      return { clientId: existing.client_id, alreadySent: false }
    }
  }
  const clientId = generateClientId()
  const pruned = pruneSendLedger(book, now)
  pruned[key] = { client_id: clientId, status: 'intent', at: now }
  store.writeSendLedger(pruned)
  return { clientId, alreadySent: false }
}

export function markSendLedgerSent(store: StateStore, key: string, clientId: string): void {
  const now = Date.now()
  const book = pruneSendLedger(store.loadSendLedger(), now)
  book[key] = { client_id: clientId, status: 'sent', at: now, result: 'ok' }
  store.writeSendLedger(book)
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function sendOneTextChunk(
  opts: SendTextWithLedgerOptions,
  chunk: string,
  key: string | undefined,
  parts: number,
  direction: string
): Promise<SendTextResult> {
  const { store } = opts
  const doSend = (clientId: string): Promise<{ clientId: string; serverMessageId?: string; attempts: number }> =>
    withIlinkCooldown(store.dir, store.getAccount()?.accountId, opts.token, () => sendMessageItem({
      baseUrl: opts.baseUrl,
      token: opts.token,
      to: opts.to,
      item: { type: MessageItemType.TEXT, text_item: { text: chunk } },
      contextToken: opts.contextToken,
      fetchFn: opts.fetchFn,
      clientId,
      fallbackWithoutToken: opts.fallbackWithoutToken ?? true
    }), opts.key, parts)

  if (!key) {
    const clientId = generateClientId()
    const startedAt = Date.now()
    try {
      const r = await withFileLock(store.filePath('send-ledger.lock'), () => doSend(clientId))
      store.appendSendAudit({
        ts: Date.now(),
        direction,
        to: opts.to,
        client_id: clientId,
        result: 'ok',
        attempt: r.attempts,
        elapsed_ms: Date.now() - startedAt
      })
      return { clientId, ...(r.serverMessageId ? { serverMessageId: r.serverMessageId } : {}), text: chunk, skipped: false, attempts: r.attempts }
    } catch (err) {
      store.appendSendAudit({
        ts: Date.now(),
        direction,
        to: opts.to,
        client_id: clientId,
        result: 'failed',
        error: errorText(err),
        attempt: err instanceof WeixinSendError || err instanceof IlinkRateLimitError ? err.attempts : undefined,
        elapsed_ms: Date.now() - startedAt
      })
      throw err
    }
  }

  return withFileLock(store.filePath('send-ledger.lock'), async () => {
    let intent: { clientId: string; alreadySent: boolean }
    try {
      intent = resolveSendIntent(store, key)
    } catch (err) {
      store.appendSendAudit({
        ts: Date.now(),
        direction,
        to: opts.to,
        client_id: null,
        result: 'ledger_error',
        error: errorText(err)
      })
      if (err instanceof StateFileCorruptError) throw new SendLedgerError(`LEDGER_CORRUPT: ${err.message}`)
      throw new SendLedgerError(`LEDGER_ERROR: ${errorText(err)}`)
    }
    if (intent.alreadySent) {
      store.appendSendAudit({
        ts: Date.now(),
        direction,
        to: opts.to,
        client_id: intent.clientId || null,
        result: 'deduped'
      })
      return { clientId: intent.clientId, text: chunk, skipped: true }
    }
    const startedAt = Date.now()
    let sent: { clientId: string; serverMessageId?: string; attempts: number }
    try {
      sent = await doSend(intent.clientId)
    } catch (err) {
      store.appendSendAudit({
        ts: Date.now(),
        direction,
        to: opts.to,
        client_id: intent.clientId,
        result: 'failed',
        error: errorText(err),
        attempt: err instanceof WeixinSendError || err instanceof IlinkRateLimitError ? err.attempts : undefined,
        elapsed_ms: Date.now() - startedAt
      })
      throw err
    }
    try {
      markSendLedgerSent(store, key, intent.clientId)
    } catch (err) {
      store.appendSendAudit({
        ts: Date.now(),
        direction,
        to: opts.to,
        client_id: intent.clientId,
        result: 'ledger_error',
        error: errorText(err),
        elapsed_ms: Date.now() - startedAt
      })
      // The message already reached WeChat; never fail the send because a local
      // ledger write failed (the next retry reuses this client_id via the intent).
      process.stderr.write('[orca-weixin] warning: send-ledger mark sent failed\n')
    }
    store.appendSendAudit({
      ts: Date.now(),
      direction,
      to: opts.to,
      client_id: intent.clientId,
      result: 'ok',
      attempt: sent.attempts,
      elapsed_ms: Date.now() - startedAt
    })
    return {
      clientId: intent.clientId,
      ...(sent.serverMessageId ? { serverMessageId: sent.serverMessageId } : {}),
      text: chunk,
      skipped: false,
      attempts: sent.attempts
    }
  })
}

/**
 * Shared bridge/CLI send path: validates text, writes send-audit rows, and
 * routes keyed sends through the persistent send ledger so retries reuse one
 * client_id. Successful sends are also cached for quote restoration.
 */
export async function sendTextWithLedger(
  opts: SendTextWithLedgerOptions
): Promise<{ results: SendTextResult[]; chunks: string[] }> {
  const direction = opts.direction ?? 'send'
  const refusal = validateOutgoingText(opts.text, opts.refuseFlagLike ?? true)
  if (refusal) {
    opts.store.appendSendAudit({
      ts: Date.now(),
      direction,
      to: opts.to,
      client_id: null,
      result: 'refused',
      error: refusal
    })
    throw new SendRefusedError(refusal, `${refusal}: refusing to send empty or flag-like text`)
  }
  const chunks = splitLongText(String(opts.text).trim())
  const results: SendTextResult[] = []
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]
    if (!chunk) continue
    const key = opts.key ? (chunks.length === 1 ? opts.key : `${opts.key}-${i + 1}`) : undefined
    const result = await sendOneTextChunk(opts, chunk, key, chunks.length, direction)
    if (!result.skipped && result.serverMessageId) {
      opts.store.upsertQuoteEntries({
        [result.serverMessageId]: {
          text: chunk,
          kind: 'text',
          from: 'bot',
          at: Date.now()
        }
      })
    }
    results.push(result)
  }
  return { results, chunks }
}
