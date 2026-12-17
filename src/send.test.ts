import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import type { FetchLike } from './ilink'
import { SendLedgerError, SendRefusedError, sendTextWithLedger } from './send'
import { StateStore } from './state'

function tempStore(prefix: string): { dir: string; store: StateStore } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  return { dir, store: new StateStore(dir) }
}

test('keyed send persists an intent before the API call, reuses client_id on retry, dedupes on repeat, and audits outcomes', async () => {
  const { dir, store } = tempStore('weixin-send-ledger-')
  try {
    const calls: Array<{ body: Record<string, any> }> = []
    let attempt = 0
    const fetchFn: FetchLike = async (_input, init) => {
      calls.push({ body: JSON.parse(String(init?.body ?? '{}')) })
      attempt += 1
      if (attempt === 1) throw new Error('ECONNRESET')
      return Response.json({ ret: 0, message_id: 'srv-1' })
    }
    const base = {
      store,
      baseUrl: 'https://example.invalid',
      token: 'tok',
      to: 'owner',
      text: 'hello',
      contextToken: 'ctx-1',
      key: 'batch-1',
      direction: 'reply',
      fetchFn
    }

    let firstErr: unknown = null
    try {
      await sendTextWithLedger(base)
    } catch (err) {
      firstErr = err
    }
    assert.ok(firstErr instanceof Error)
    assert.equal(calls.length, 1)
    const intentLedger = store.loadSendLedger()
    assert.equal(intentLedger['batch-1'].status, 'intent')
    const stableClientId = intentLedger['batch-1'].client_id
    assert.ok(stableClientId)
    let audit = store.readSendAudit().entries
    assert.equal(audit.length, 1)
    assert.equal(audit[0].result, 'failed')

    const second = await sendTextWithLedger(base)
    assert.equal(second.results[0].skipped, false)
    assert.equal(second.results[0].serverMessageId, 'srv-1')
    assert.equal(calls.length, 2)
    assert.equal(calls[0].body.msg.client_id, stableClientId)
    assert.equal(calls[1].body.msg.client_id, stableClientId)
    assert.equal(store.loadSendLedger()['batch-1'].status, 'sent')

    // Confirmed success is cached for quote restoration.
    const cached = store.loadQuoteCache().cache.by_id['srv-1']
    assert.equal(cached?.text, 'hello')
    assert.equal(cached?.from, 'bot')

    audit = store.readSendAudit().entries
    assert.deepEqual(
      audit.map((e) => e.result),
      ['failed', 'ok']
    )
    assert.equal(audit[1].attempt, 1)
    assert.equal(audit[1].elapsed_ms !== undefined, true)

    // Repeating the same key is a no-op: no third API call, only a deduped audit row.
    const third = await sendTextWithLedger(base)
    assert.equal(third.results[0].skipped, true)
    assert.equal(calls.length, 2)
    assert.equal(store.readSendAudit().entries.at(-1)?.result, 'deduped')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('keyed send falls back without context_token using the same client_id and records attempt=2', async () => {
  const { dir, store } = tempStore('weixin-send-tokenless-')
  try {
    const calls: Array<Record<string, any>> = []
    let attempt = 0
    const fetchFn: FetchLike = async (_input, init) => {
      calls.push(JSON.parse(String(init?.body ?? '{}')))
      attempt += 1
      if (attempt === 1) return Response.json({ ret: -2, errmsg: 'prepare failed' })
      return Response.json({ ret: 0, message_id: 'srv-tokenless' })
    }
    const res = await sendTextWithLedger({
      store,
      baseUrl: 'https://example.invalid',
      token: 'tok',
      to: 'owner',
      text: 'push',
      contextToken: 'ctx-stale',
      key: 'push-1',
      direction: 'proactive',
      fetchFn
    })
    assert.equal(calls.length, 2)
    assert.equal(calls[0].msg.client_id, calls[1].msg.client_id)
    assert.equal(calls[1].msg.context_token, undefined)
    assert.equal(res.results[0].attempts, 2)
    const audit = store.readSendAudit().entries
    assert.equal(audit[0].result, 'ok')
    assert.equal(audit[0].attempt, 2)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('keyed send fails closed on a corrupt ledger before any API call and never overwrites it', async () => {
  const { dir, store } = tempStore('weixin-send-corrupt-')
  try {
    const ledgerPath = path.join(dir, 'send-ledger.json')
    fs.writeFileSync(ledgerPath, '{broken ledger', { mode: 0o600 })
    let fetchCalled = 0
    const fetchFn: FetchLike = async () => {
      fetchCalled += 1
      return Response.json({ ret: 0, message_id: 'should-not-send' })
    }
    let error: unknown = null
    try {
      await sendTextWithLedger({
        store,
        baseUrl: 'https://example.invalid',
        token: 'tok',
        to: 'owner',
        text: 'hello',
        key: 'k-corrupt',
        fetchFn
      })
    } catch (err) {
      error = err
    }
    assert.ok(error instanceof SendLedgerError)
    assert.match(String((error as Error).message), /LEDGER_CORRUPT/)
    assert.equal(fetchCalled, 0)
    assert.equal(fs.readFileSync(ledgerPath, 'utf-8'), '{broken ledger')
    const audit = store.readSendAudit().entries
    assert.equal(audit.length, 1)
    assert.equal(audit[0].result, 'ledger_error')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('send refuses empty or flag-like text with a refused audit row and no network call', async () => {
  const { dir, store } = tempStore('weixin-send-refused-')
  try {
    let fetchCalled = 0
    const fetchFn: FetchLike = async () => {
      fetchCalled += 1
      return Response.json({ ret: 0 })
    }
    for (const [text, expected] of [
      ['   ', 'SEND_TEXT_EMPTY'],
      ['--key leaked', 'SEND_TEXT_LOOKS_LIKE_FLAG']
    ] as const) {
      let error: unknown = null
      try {
        await sendTextWithLedger({
          store,
          baseUrl: 'https://example.invalid',
          token: 'tok',
          to: 'owner',
          text,
          key: 'k-refused',
          fetchFn
        })
      } catch (err) {
        error = err
      }
      assert.ok(error instanceof SendRefusedError)
      assert.equal((error as SendRefusedError).reason, expected)
    }
    assert.equal(fetchCalled, 0)
    assert.equal(store.loadSendLedger()['k-refused'], undefined)
    const audit = store.readSendAudit().entries
    assert.deepEqual(
      audit.map((e) => e.result),
      ['refused', 'refused']
    )
    assert.deepEqual(
      audit.map((e) => e.error),
      ['SEND_TEXT_EMPTY', 'SEND_TEXT_LOOKS_LIKE_FLAG']
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('long keyed replies suffix chunk keys and a repeat invocation skips every already-sent bubble', async () => {
  const { dir, store } = tempStore('weixin-send-chunks-')
  try {
    const calls: Array<Record<string, any>> = []
    const fetchFn: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'))
      calls.push(body)
      return Response.json({ ret: 0, message_id: `srv-chunk-${calls.length}` })
    }
    const text = `${'A'.repeat(50)}\n\n${'B'.repeat(50)}`
    // Use a small artificial chunk boundary via many characters? splitLongText
    // default is 3600 chars, so build two paragraphs over that boundary.
    const longText = `${'A'.repeat(3000)}\n\n${'B'.repeat(3000)}`
    const res = await sendTextWithLedger({
      store,
      baseUrl: 'https://example.invalid',
      token: 'tok',
      to: 'owner',
      text: longText,
      key: 'long-1',
      fetchFn
    })
    assert.equal(res.chunks.length, 2)
    assert.deepEqual(res.results.map((r) => r.skipped), [false, false])
    assert.equal(calls.length, 2)
    assert.notEqual(calls[0].msg.client_id, calls[1].msg.client_id)
    const ledger = store.loadSendLedger()
    assert.equal(ledger['long-1-1'].status, 'sent')
    assert.equal(ledger['long-1-2'].status, 'sent')
    assert.equal(ledger['long-1'], undefined)

    const again = await sendTextWithLedger({
      store,
      baseUrl: 'https://example.invalid',
      token: 'tok',
      to: 'owner',
      text: longText,
      key: 'long-1',
      fetchFn
    })
    assert.deepEqual(again.results.map((r) => r.skipped), [true, true])
    assert.equal(calls.length, 2)
    assert.ok(text.length > 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
