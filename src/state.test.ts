import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import {
  DEFAULT_COALESCE_WINDOW_MS,
  DEFAULT_LONG_TASK_NOTICE_MS,
  DEFAULT_POLL_FAILURE_ALERT_MS,
  QUOTE_CACHE_CAP,
  QUOTE_CACHE_TTL_MS,
  SEEN_CAP,
  SEEN_HARD_CAP,
  StateFileCorruptError,
  StateStore,
  resolveQuoteRefFromCache,
  trimQuoteCache,
  type QuoteCache
} from './state'

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function fileMode(p: string): number {
  return fs.statSync(p).mode & 0o777
}

test('StateStore persists seen message ids with 0600, caps history, and never overwrites a corrupt file', () => {
  const dir = tempDir('weixin-state-seen-')
  try {
    const store = new StateStore(dir)
    const first = store.markSeenIds(['a', 'b', 'a'])
    assert.equal(first.ok, true)
    assert.deepEqual(store.loadSeenIds(), { ids: ['a', 'b'], corrupt: false })
    assert.equal(fileMode(path.join(dir, 'seen-ids.json')), 0o600)
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700)

    const many = Array.from({ length: SEEN_CAP + 20 }, (_, i) => `id-${i}`)
    const res = store.markSeenIds(many)
    assert.equal(res.ok, true)
    // A single batch larger than the cap is kept whole so a crash before the
    // cursor write cannot redeliver ids rolled off mid-batch (muse semantics).
    assert.equal(store.loadSeenIds().ids.length, SEEN_CAP + 20)
    assert.equal(store.loadSeenIds().ids.at(-1), `id-${SEEN_CAP + 19}`)
    assert.equal(store.loadSeenIds().ids.includes('id-0'), true)
    // The next small batch rolls the store back down to the cap, dropping oldest first.
    store.markSeenIds(['after-big'])
    const capped = store.loadSeenIds().ids
    assert.equal(capped.length, SEEN_CAP)
    assert.equal(capped.at(-1), 'after-big')
    assert.equal(capped.includes('id-0'), false)
    assert.equal(capped.includes('id-20'), false)

    // Even a huge single batch stays within the hard upper bound.
    store.markSeenIds(Array.from({ length: SEEN_HARD_CAP + 400 }, (_, i) => `h-${i}`))
    const huge = store.loadSeenIds().ids
    assert.equal(huge.length, SEEN_HARD_CAP)
    assert.equal(huge.at(-1), `h-${SEEN_HARD_CAP + 399}`)

    // A corrupt seen file must stay untouched (wiping history would double-reply).
    const seenPath = path.join(dir, 'seen-ids.json')
    fs.writeFileSync(seenPath, '{not json', { mode: 0o600 })
    assert.deepEqual(store.loadSeenIds(), { ids: [], corrupt: true })
    const corruptRes = store.markSeenIds(['new-id'])
    assert.equal(corruptRes.ok, false)
    assert.equal(corruptRes.corrupt, true)
    assert.equal(fs.readFileSync(seenPath, 'utf-8'), '{not json')
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.tmp-')), [])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('StateStore send ledger fails closed on corrupt data and audit log appends 0600 JSON lines', () => {
  const dir = tempDir('weixin-state-ledger-')
  try {
    const store = new StateStore(dir)
    assert.deepEqual(store.loadSendLedger(), {})
    store.writeSendLedger({ k1: { client_id: 'c1', status: 'intent', at: Date.now() } })
    assert.equal(fileMode(path.join(dir, 'send-ledger.json')), 0o600)
    assert.equal(store.loadSendLedger().k1.status, 'intent')

    const ledgerPath = path.join(dir, 'send-ledger.json')
    fs.writeFileSync(ledgerPath, 'not-json', { mode: 0o600 })
    let threw = false
    try {
      store.loadSendLedger()
    } catch (err) {
      threw = err instanceof StateFileCorruptError
    }
    assert.equal(threw, true)
    assert.equal(fs.readFileSync(ledgerPath, 'utf-8'), 'not-json')

    store.appendSendAudit({ ts: Date.now(), direction: 'send', to: 'u1', client_id: 'c1', result: 'ok' })
    store.appendSendAudit({ ts: Date.now(), direction: 'send', to: 'u1', client_id: null, result: 'refused', error: 'SEND_TEXT_EMPTY' })
    const auditPath = path.join(dir, 'send-audit.jsonl')
    assert.equal(fileMode(auditPath), 0o600)
    const read = store.readSendAudit()
    assert.equal(read.entries.length, 2)
    assert.equal(read.entries[0].result, 'ok')
    assert.equal(read.entries[1].error, 'SEND_TEXT_EMPTY')
    assert.equal(read.corruptLines, 0)
    fs.appendFileSync(auditPath, 'garbage\n')
    assert.equal(store.readSendAudit().corruptLines, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('quote cache trims TTL/cap, resolves by id/svr, quarantines corrupt files, and sets 0600', () => {
  const dir = tempDir('weixin-state-quote-')
  try {
    const store = new StateStore(dir)
    assert.equal(store.loadQuoteCache().cache.by_id['none'], undefined)
    const now = Date.now()
    const res = store.upsertQuoteEntries(
      {
        'm1': { text: 'hello', kind: 'text', from: 'user', at: now },
        'm2': { text: '[图片]', kind: 'image', from: 'bot', at: now, media_path: '/tmp/x.png' }
      },
      { 'svr-1': 'm1', 'svr-2': 'missing' }
    )
    assert.equal(res.ok, true)
    const loaded = store.loadQuoteCache()
    assert.equal(loaded.corrupt, false)
    assert.equal(loaded.cache.by_id.m1.text, 'hello')
    assert.equal(loaded.cache.by_svr['svr-1'], 'm1')
    assert.equal(loaded.cache.by_svr['svr-2'], undefined)
    assert.equal(resolveQuoteRefFromCache(loaded.cache, { svrId: 'svr-1' })?.text, 'hello')
    assert.equal(fileMode(path.join(dir, 'quote-cache.json')), 0o600)

    // TTL + cap trimming
    const cache: QuoteCache = {
      by_id: {
        old: { text: 'old', kind: 'text', from: 'user', at: now - QUOTE_CACHE_TTL_MS - 10 },
        fresh: { text: 'fresh', kind: 'text', from: 'user', at: now }
      },
      by_svr: { 's-old': 'old', 's-fresh': 'fresh' }
    }
    const trimmed = trimQuoteCache(cache, now)
    assert.equal(trimmed.by_id.old, undefined)
    assert.equal(trimmed.by_id.fresh?.text, 'fresh')
    assert.equal(trimmed.by_svr['s-old'], undefined)
    assert.equal(trimmed.by_svr['s-fresh'], 'fresh')

    const huge: QuoteCache = { by_id: {}, by_svr: {} }
    for (let i = 0; i < QUOTE_CACHE_CAP + 5; i++) {
      huge.by_id[`id-${i}`] = { text: `${i}`, kind: 'text', from: 'user', at: now + i }
    }
    const capped = trimQuoteCache(huge, now)
    assert.equal(Object.keys(capped.by_id).length, QUOTE_CACHE_CAP)
    assert.equal(capped.by_id['id-0'], undefined)
    assert.ok(capped.by_id[`id-${QUOTE_CACHE_CAP + 4}`])

    // Corrupt cache is quarantined (not silently lost) before rebuilding.
    const cachePath = path.join(dir, 'quote-cache.json')
    fs.writeFileSync(cachePath, '{broken', { mode: 0o600 })
    assert.equal(store.loadQuoteCache().corrupt, true)
    const repaired = store.upsertQuoteEntries({
      m3: { text: 'rebuilt', kind: 'text', from: 'user', at: Date.now() }
    })
    assert.equal(repaired.ok, true)
    assert.ok(repaired.quarantined && fs.existsSync(repaired.quarantined))
    assert.equal(fs.readFileSync(repaired.quarantined!, 'utf-8'), '{broken')
    assert.equal(store.loadQuoteCache().cache.by_id.m3?.text, 'rebuilt')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('config defaults keep upstream fields and add new hardening defaults', () => {
  const dir = tempDir('weixin-state-config-')
  try {
    const store = new StateStore(dir)
    const cfg = store.getConfig()
    assert.equal(cfg.routingMode, 'unified')
    assert.equal(cfg.coalesceWindowMs, DEFAULT_COALESCE_WINDOW_MS)
    assert.equal(cfg.coalesceWindowMs, 2000)
    assert.equal(cfg.pollFailureAlertMs, DEFAULT_POLL_FAILURE_ALERT_MS)
    assert.equal(cfg.longTaskNoticeMs, DEFAULT_LONG_TASK_NOTICE_MS)
    const saved = store.saveConfig({ coalesceWindowMs: 500 })
    assert.equal(saved.coalesceWindowMs, 500)
    assert.equal(store.getConfig().coalesceWindowMs, 500)
    const configured = store.saveConfig({
      longTaskNoticeMs: 12345,
      quoteCacheDirs: ['/tmp/weixin-mirror-state']
    })
    assert.equal(configured.longTaskNoticeMs, 12345)
    assert.deepEqual(configured.quoteCacheDirs, ['/tmp/weixin-mirror-state'])
    assert.equal(store.getConfig().longTaskNoticeMs, 12345)
    assert.deepEqual(store.getConfig().quoteCacheDirs, ['/tmp/weixin-mirror-state'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('quote cache merges configured extra dirs so outbox mirror pushes restore quotes', () => {
  const dir = tempDir('weixin-state-quote-extras-')
  const mirror = tempDir('weixin-state-quote-mirror-')
  try {
    const store = new StateStore(dir)
    store.saveConfig({ quoteCacheDirs: [mirror] })
    const now = Date.now()
    fs.writeFileSync(
      path.join(mirror, 'quote-cache.json'),
      JSON.stringify({
        by_id: {
          '7541018530064272008': {
            text: '收到一条内部项目 Webhook 审批提醒',
            kind: 'text',
            from: 'bot',
            at: now
          }
        },
        by_svr: { 'svr-mirror-1': '7541018530064272008' }
      }),
      { mode: 0o600 }
    )
    const loaded = store.loadQuoteCache()
    assert.equal(loaded.corrupt, false)
    assert.equal(loaded.cache.by_id['7541018530064272008']?.text, '收到一条内部项目 Webhook 审批提醒')
    assert.equal(loaded.cache.by_svr['svr-mirror-1'], '7541018530064272008')
    assert.equal(
      resolveQuoteRefFromCache(loaded.cache, { msgId: '7541018530064272008' })?.text,
      '收到一条内部项目 Webhook 审批提醒'
    )
    // A later primary upsert also persists the merged extra entry.
    store.upsertQuoteEntries({ primary: { text: 'primary', kind: 'text', from: 'user', at: now + 1 } })
    const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'quote-cache.json'), 'utf-8')) as QuoteCache
    assert.equal(persisted.by_id['7541018530064272008']?.text, '收到一条内部项目 Webhook 审批提醒')
    assert.equal(persisted.by_id.primary?.text, 'primary')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(mirror, { recursive: true, force: true })
  }
})

test('alert/poll state round-trips and quarantines corrupt files on rewrite', () => {
  const dir = tempDir('weixin-state-alert-')
  try {
    const store = new StateStore(dir)
    store.saveAlertState({ pollFailingSince: 100, pollFailureAlertedAt: 200 })
    assert.equal(store.loadAlertState().state.pollFailureAlertedAt, 200)
    store.savePollState({
      updatedAt: 1,
      lastPollAt: 1,
      lastOkAt: 1,
      lastError: null,
      consecutiveFailures: 0,
      failingSince: null,
      running: true
    })
    assert.equal(store.loadPollState().state?.running, true)

    const alertPath = path.join(dir, 'alert-state.json')
    fs.writeFileSync(alertPath, 'bad', { mode: 0o600 })
    assert.equal(store.loadAlertState().corrupt, true)
    const saved = store.saveAlertState({ tokenExpiredNotified: true })
    assert.ok(saved.quarantined && fs.existsSync(saved.quarantined))
    assert.equal(store.loadAlertState().state.tokenExpiredNotified, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
