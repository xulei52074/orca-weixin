import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import { Dispatcher } from './dispatcher'
import { StateStore } from './state'
import { sendTextWithLedger } from './send'
import { retryDeadline } from './ilink-limit.mjs'

const CLI_PATH = fileURLToPath(new URL('../bin/orca-weixin.mjs', import.meta.url))

interface CliResult {
  status: number | null
  stdout: string
  stderr: string
}

function runCli(args: string[], stateDir: string): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: { ...process.env, ORCA_WEIXIN_STATE_DIR: stateDir },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', reject)
    child.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function fileMode(p: string): number {
  return fs.statSync(p).mode & 0o777
}

test('CLI send uses the intent ledger, tokenless context_token fallback, audit log, and quote cache', async () => {
  const stateDir = tempDir('weixin-cli-send-')
  const requests: Array<Record<string, any>> = []
  let sendStep = 0
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(Buffer.from(c)))
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf-8')
      if (req.url?.includes('ilink/bot/sendmessage')) {
        const body = JSON.parse(bodyText)
        requests.push(body)
        sendStep += 1
        res.writeHead(200, { 'Content-Type': 'application/json' })
        if (sendStep === 1) {
          res.end(JSON.stringify({ ret: -2, errmsg: 'prepare failed' }))
        } else {
          res.end(JSON.stringify({ ret: 0, message_id: 'm-cli-1' }))
        }
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ret: 0 }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  try {
    const baseUrl = `http://127.0.0.1:${port}`
    fs.writeFileSync(
      path.join(stateDir, 'account.json'),
      JSON.stringify({
        accountId: 'acc-cli',
        botToken: 'tok-cli',
        baseUrl,
        cdnBaseUrl: baseUrl,
        ownerUserId: 'owner',
        savedAt: new Date().toISOString()
      }),
      { mode: 0o600 }
    )
    fs.writeFileSync(
      path.join(stateDir, 'context-tokens.json'),
      JSON.stringify({ owner: 'ctx-cli' }),
      { mode: 0o600 }
    )

    const first = await runCli(['send', '--text', 'hello cli', '--key', 'cli-key-1', '--to', 'owner'], stateDir)
    assert.equal(first.status, 0, first.stderr)
    assert.match(first.stdout, /OK sent to owner/)
    assert.equal(requests.length, 2)
    assert.equal(requests[0].msg.context_token, 'ctx-cli')
    assert.equal(requests[0].msg.client_id, requests[1].msg.client_id)
    assert.equal(requests[1].msg.context_token, undefined)

    const ledgerPath = path.join(stateDir, 'send-ledger.json')
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf-8'))
    assert.equal(ledger['cli-key-1'].status, 'sent')
    assert.equal(fileMode(ledgerPath), 0o600)
    const auditPath = path.join(stateDir, 'send-audit.jsonl')
    assert.equal(fileMode(auditPath), 0o600)
    const audit = fs
      .readFileSync(auditPath, 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    assert.equal(audit.at(-1).result, 'ok')
    assert.equal(audit.at(-1).attempt, 2)
    const quoteCache = JSON.parse(fs.readFileSync(path.join(stateDir, 'quote-cache.json'), 'utf-8'))
    assert.equal(quoteCache.by_id['m-cli-1'].text, 'hello cli')
    assert.equal(quoteCache.by_id['m-cli-1'].from, 'bot')

    // Same key -> no second send.
    const repeat = await runCli(
      ['send', '--text', 'hello cli', '--key', 'cli-key-1', '--to', 'owner'],
      stateDir
    )
    assert.equal(repeat.status, 0, repeat.stderr)
    assert.match(repeat.stdout, /SEND_ALREADY_SENT/)
    assert.equal(requests.length, 2)
    const auditAfterRepeat = fs
      .readFileSync(auditPath, 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    assert.equal(auditAfterRepeat.at(-1).result, 'deduped')

    // Flag-like text is refused before any network call and audited.
    const refused = await runCli(['send', '--text', '--key leaked'], stateDir)
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /SEND_TEXT_LOOKS_LIKE_FLAG/)
    assert.equal(requests.length, 2)
    const auditAfterRefused = fs
      .readFileSync(auditPath, 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    assert.equal(auditAfterRefused.at(-1).result, 'refused')
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    fs.rmSync(stateDir, { recursive: true, force: true })
  }
})

test('CLI send --req maps to reply:<reqId> ledger key, reuses client_id after network ambiguity, and dedupes retries', async () => {
  const stateDir = tempDir('weixin-cli-req-')
  const requests: Array<Record<string, any>> = []
  let failFirst = true
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(Buffer.from(c)))
    req.on('end', () => {
      if (req.url?.includes('ilink/bot/sendmessage')) {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'))
        requests.push(body)
        if (failFirst) {
          failFirst = false
          // Simulate an ambiguous network failure after the request was sent.
          req.socket.destroy()
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ret: 0, message_id: `m-req-${requests.length}` }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ret: 0 }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  try {
    const baseUrl = `http://127.0.0.1:${port}`
    fs.writeFileSync(
      path.join(stateDir, 'account.json'),
      JSON.stringify({
        accountId: 'acc-req',
        botToken: 'tok-req',
        baseUrl,
        cdnBaseUrl: baseUrl,
        ownerUserId: 'owner',
        savedAt: new Date().toISOString()
      }),
      { mode: 0o600 }
    )
    fs.writeFileSync(path.join(stateDir, 'context-tokens.json'), JSON.stringify({ owner: 'ctx' }), {
      mode: 0o600
    })
    fs.writeFileSync(
      path.join(stateDir, 'pending-reqs.json'),
      JSON.stringify({
        req_cli_1: { botName: 'Entry', explicit: false, fromUserId: 'owner', createdAt: Date.now() }
      }),
      { mode: 0o600 }
    )

    const args = ['send', '--req', 'req_cli_1', '--to', 'owner', '--text', 'hello req']
    const first = await runCli(args, stateDir)
    assert.equal(first.status, 1)
    assert.match(first.stderr, /SEND_ERROR/)
    assert.equal(requests.length, 1)
    const firstClientId = requests[0].msg.client_id

    const ledgerPath = path.join(stateDir, 'send-ledger.json')
    const ledgerAfterFail = JSON.parse(fs.readFileSync(ledgerPath, 'utf-8'))
    assert.equal(ledgerAfterFail['reply:req_cli_1'].status, 'intent')
    assert.equal(ledgerAfterFail['reply:req_cli_1'].client_id, firstClientId)
    assert.equal('req_cli_1' in ledgerAfterFail, false, 'ledger key must be reply:<reqId>')

    const second = await runCli(args, stateDir)
    assert.equal(second.status, 0, second.stderr)
    assert.match(second.stdout, /OK sent to owner/)
    assert.equal(requests.length, 2)
    assert.equal(requests[1].msg.client_id, firstClientId, 'retry must reuse the same client_id')
    const ledgerAfterOk = JSON.parse(fs.readFileSync(ledgerPath, 'utf-8'))
    assert.equal(ledgerAfterOk['reply:req_cli_1'].status, 'sent')
    const delivered = JSON.parse(fs.readFileSync(path.join(stateDir, 'delivered-reqs.json'), 'utf-8'))
    assert.ok(delivered.req_cli_1)
    const pending = JSON.parse(fs.readFileSync(path.join(stateDir, 'pending-reqs.json'), 'utf-8'))
    assert.equal('req_cli_1' in pending, false)

    const third = await runCli(args, stateDir)
    assert.equal(third.status, 0, third.stderr)
    assert.match(third.stdout, /SEND_ALREADY_SENT/)
    assert.equal(requests.length, 2, 'deduped retry must not hit the network again')
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    fs.rmSync(stateDir, { recursive: true, force: true })
  }
})

test('CLI send exits 0 and reports OK when post-send local state writes fail', async () => {
  const stateDir = tempDir('weixin-cli-statefail-')
  let requests = 0
  let chmodDir: string | null = null
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(Buffer.from(c)))
    req.on('end', () => {
      if (req.url?.includes('ilink/bot/sendmessage')) {
        requests += 1
        if (chmodDir) {
          try {
            fs.chmodSync(chmodDir, 0o500)
          } catch {}
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ret: 0, message_id: `m-state-${requests}` }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ret: 0 }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  const baseUrl = `http://127.0.0.1:${port}`
  const writeAccount = (): void => {
    fs.writeFileSync(
      path.join(stateDir, 'account.json'),
      JSON.stringify({
        accountId: 'acc-state',
        botToken: 'tok-state',
        baseUrl,
        cdnBaseUrl: baseUrl,
        ownerUserId: 'owner',
        savedAt: new Date().toISOString()
      }),
      { mode: 0o600 }
    )
    fs.writeFileSync(path.join(stateDir, 'context-tokens.json'), JSON.stringify({ owner: 'ctx' }), {
      mode: 0o600
    })
  }
  try {
    writeAccount()
    // Make every post-send side file unwritable (directories reject file writes),
    // while the pre-send ledger write still succeeds.
    fs.mkdirSync(path.join(stateDir, 'activity.json'))
    fs.mkdirSync(path.join(stateDir, 'send-audit.jsonl'))
    fs.mkdirSync(path.join(stateDir, 'delivered-reqs.json'))
    const result = await runCli(
      ['send', '--req', 'req_state_1', '--to', 'owner', '--text', 'state fail', '--bot', 'Entry'],
      stateDir
    )
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /OK sent to owner/)
    assert.match(result.stderr, /warning: activity write failed/)
    assert.match(result.stderr, /warning: send-audit write failed/)
    assert.match(result.stderr, /warning: delivered-reqs write failed/)
    assert.equal(requests, 1)
    const ledger = JSON.parse(fs.readFileSync(path.join(stateDir, 'send-ledger.json'), 'utf-8'))
    assert.equal(ledger['reply:req_state_1'].status, 'sent')

    if (process.platform !== 'win32') {
      const stateDir2 = tempDir('weixin-cli-ledgerfail-')
      try {
        fs.writeFileSync(
          path.join(stateDir2, 'account.json'),
          JSON.stringify({
            accountId: 'acc-state2',
            botToken: 'tok-state2',
            baseUrl,
            cdnBaseUrl: baseUrl,
            ownerUserId: 'owner',
            savedAt: new Date().toISOString()
          }),
          { mode: 0o600 }
        )
        fs.writeFileSync(path.join(stateDir2, 'context-tokens.json'), JSON.stringify({ owner: 'ctx' }), {
          mode: 0o600
        })
        chmodDir = stateDir2
        const result2 = await runCli(
          ['send', '--req', 'req_state_2', '--to', 'owner', '--text', 'ledger fail'],
          stateDir2
        )
        assert.equal(result2.status, 0, result2.stderr)
        assert.match(result2.stdout, /OK sent to owner/)
        assert.match(result2.stderr, /warning: send-ledger \(mark sent\) write failed/)
        assert.match(result2.stderr, /warning: quote-cache write failed/)
        assert.equal(requests, 2)
      } finally {
        chmodDir = null
        try {
          fs.chmodSync(stateDir2, 0o700)
        } catch {}
        for (const name of fs.readdirSync(stateDir2)) {
          const p = path.join(stateDir2, name)
          try {
            fs.chmodSync(p, 0o700)
          } catch {}
        }
        fs.rmSync(stateDir2, { recursive: true, force: true })
      }
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    fs.rmSync(stateDir, { recursive: true, force: true })
  }
})

test('CLI health, stats, preflight, prune-media, and watchdog report expected exit codes and outputs', async () => {
  const stateDir = tempDir('weixin-cli-ops-')
  try {
    // Unbound state: health exits 2, stats still works, preflight offline passes.
    const noAuth = await runCli(['health', '--offline'], stateDir)
    assert.equal(noAuth.status, 2)
    assert.match(noAuth.stdout, /BAD: not logged in/)
    assert.match(noAuth.stdout, /verdict: BAD/)

    const preflight = await runCli(['preflight', '--offline'], stateDir)
    assert.equal(preflight.status, 0, preflight.stderr)
    assert.match(preflight.stdout, /PREFLIGHT_OK/)

    fs.writeFileSync(
      path.join(stateDir, 'account.json'),
      JSON.stringify({
        accountId: 'acc-ops',
        botToken: 'tok-ops',
        baseUrl: 'http://127.0.0.1:1',
        cdnBaseUrl: 'http://127.0.0.1:1',
        ownerUserId: 'owner',
        savedAt: new Date().toISOString()
      }),
      { mode: 0o600 }
    )
    const freshPoll = {
      updatedAt: Date.now(),
      lastPollAt: Date.now(),
      lastOkAt: Date.now(),
      lastError: null,
      consecutiveFailures: 0,
      failingSince: null,
      running: true
    }
    fs.writeFileSync(path.join(stateDir, 'poll-state.json'), JSON.stringify(freshPoll), { mode: 0o600 })

    const healthy = await runCli(['health', '--offline'], stateDir)
    assert.equal(healthy.status, 0, healthy.stdout + healthy.stderr)
    assert.match(healthy.stdout, /verdict: OK/)

    const stats = await runCli(['stats'], stateDir)
    assert.equal(stats.status, 0, stats.stderr)
    const parsed = JSON.parse(stats.stdout)
    assert.equal(parsed.bound, true)
    assert.equal(parsed.ledger.corrupt, false)
    assert.equal(parsed.poll.consecutiveFailures, 0)

    // Failing poll -> warning (exit 1); corrupt ledger -> warning; token expired marker -> bad (exit 2).
    fs.writeFileSync(
      path.join(stateDir, 'poll-state.json'),
      JSON.stringify({
        ...freshPoll,
        lastError: 'ECONNRESET',
        consecutiveFailures: 4,
        failingSince: Date.now() - 60_000
      }),
      { mode: 0o600 }
    )
    const warnHealth = await runCli(['health', '--offline'], stateDir)
    assert.equal(warnHealth.status, 1, warnHealth.stdout)
    assert.match(warnHealth.stdout, /WARN: poll is failing/)

    fs.writeFileSync(path.join(stateDir, 'send-ledger.json'), '{bad', { mode: 0o600 })
    const corruptLedgerHealth = await runCli(['health', '--offline'], stateDir)
    assert.equal(corruptLedgerHealth.status, 1)
    assert.match(corruptLedgerHealth.stdout, /send ledger is corrupt/)
    const corruptStats = await runCli(['stats'], stateDir)
    assert.equal(JSON.parse(corruptStats.stdout).ledger.corrupt, true)

    fs.writeFileSync(
      path.join(stateDir, 'alert-state.json'),
      JSON.stringify({ tokenExpiredNotified: true }),
      { mode: 0o600 }
    )
    const expiredHealth = await runCli(['health', '--offline'], stateDir)
    assert.equal(expiredHealth.status, 2)
    assert.match(expiredHealth.stdout, /BAD: token expired/)

    // Watchdog state machine: alert -> stale -> recovered -> ok, disabled flag.
    fs.unlinkSync(path.join(stateDir, 'alert-state.json'))
    fs.writeFileSync(
      path.join(stateDir, 'poll-state.json'),
      JSON.stringify({ ...freshPoll, updatedAt: Date.now() - 2 * 3600_000 }),
      { mode: 0o600 }
    )
    const alert = await runCli(['watchdog', '--max-age-mins', '30'], stateDir)
    assert.equal(alert.status, 1)
    assert.match(alert.stdout, /WATCHDOG_ALERT/)
    const stale = await runCli(['watchdog', '--max-age-mins', '30'], stateDir)
    assert.equal(stale.status, 1)
    assert.match(stale.stdout, /WATCHDOG_STALE/)
    fs.writeFileSync(path.join(stateDir, 'poll-state.json'), JSON.stringify(freshPoll), { mode: 0o600 })
    const recovered = await runCli(['watchdog', '--max-age-mins', '30'], stateDir)
    assert.equal(recovered.status, 0)
    assert.match(recovered.stdout, /WATCHDOG_RECOVERED/)
    const ok = await runCli(['watchdog', '--max-age-mins', '30'], stateDir)
    assert.equal(ok.status, 0)
    assert.match(ok.stdout, /WATCHDOG_OK/)
    fs.writeFileSync(path.join(stateDir, 'poll-state.json'), JSON.stringify({ ...freshPoll, updatedAt: Date.now() - 2 * 3600_000 }))
    fs.writeFileSync(path.join(stateDir, 'watchdog-off'), 'maintenance')
    const disabled = await runCli(['watchdog'], stateDir)
    assert.equal(disabled.status, 0)
    assert.match(disabled.stdout, /WATCHDOG_DISABLED/)
    fs.unlinkSync(path.join(stateDir, 'watchdog-off'))

    // prune-media deletes old unreferenced media, keeps quoted media, supports dry-run.
    const inbound = path.join(stateDir, 'inbound')
    fs.mkdirSync(inbound, { recursive: true, mode: 0o700 })
    const oldUnref = path.join(inbound, 'old-unref.bin')
    const oldRef = path.join(inbound, 'old-ref.png')
    const fresh = path.join(inbound, 'fresh.bin')
    fs.writeFileSync(oldUnref, Buffer.alloc(1000))
    fs.writeFileSync(oldRef, Buffer.alloc(1000))
    fs.writeFileSync(fresh, Buffer.alloc(2000))
    const oldTime = new Date(Date.now() - 40 * 86400_000)
    fs.utimesSync(oldUnref, oldTime, oldTime)
    fs.utimesSync(oldRef, oldTime, oldTime)
    fs.writeFileSync(
      path.join(stateDir, 'quote-cache.json'),
      JSON.stringify({
        by_id: {
          q1: { text: '[图片]', kind: 'image', from: 'user', at: Date.now(), media_path: oldRef }
        },
        by_svr: {}
      }),
      { mode: 0o600 }
    )
    const dry = await runCli(['prune-media', '--max-age-days', '30', '--dry-run'], stateDir)
    assert.equal(dry.status, 0)
    assert.match(dry.stdout, /PRUNE_DRY_RUN deleted=1 freed=1000/)
    assert.equal(fs.existsSync(oldUnref), true)
    const pruned = await runCli(['prune-media', '--max-age-days', '30'], stateDir)
    assert.equal(pruned.status, 0)
    assert.match(pruned.stdout, /PRUNE_OK deleted=1 freed=1000/)
    assert.equal(fs.existsSync(oldUnref), false)
    assert.equal(fs.existsSync(oldRef), true)
    assert.equal(fs.existsSync(fresh), true)
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true })
  }
})

test('dispatcher and CLI share prefixed 3600 boundary keys and suppress timeout after CLI delivery', async () => {
  const dir = tempDir('weixin-cli-dispatch-')
  const store = new StateStore(dir)
  const bubbles: string[] = []
  const server = http.createServer((req, res) => {
    let data = ''
    req.setEncoding('utf8')
    req.on('data', part => { data += part })
    req.on('end', () => {
      bubbles.push(JSON.parse(data).msg.item_list[0].text_item.text)
      res.end('{"ret":0}')
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('test server not listening')
    const baseUrl = 'http://127.0.0.1:' + addr.port
    const account = { ownerUserId: 'owner', accountId: 'wx', botToken: 'local', baseUrl,
      cdnBaseUrl: baseUrl, savedAt: new Date().toISOString() }
    store.saveAccount(account)
    store.saveConfig({ dispatcher: { enabled: true, ownerUserId: 'owner' }, routingMode: 'unified' })
    const body = 'z'.repeat(3600)
    let seq = 0
    const d = Dispatcher.open(store, account, {
      check: () => '', log: (_, error) => { throw error },
      run: async args => {
        if (args[1] === 'list') return JSON.stringify({ terminals: [{ handle: 'term_wx', title: 'WeChat' }] })
        if (args[1] === 'chats') return '{"chats":[]}'
        if (args[1] === 'send') return JSON.stringify({ messageId: 'req_' + ++seq, chatId: 'chat_' + seq })
        return JSON.stringify({ messages: [{
          id: 'a', type: 'status', thread_id: 'req_' + seq, from_handle: 'bot:Entry', body
        }] })
      },
      send: async (text, key) => {
        await sendTextWithLedger({ store, baseUrl, token: 'local', to: 'owner', text, key })
      }
    })!
    for (const n of [1, 2]) {
      d.enqueue('Entry', false, { msgId: String(n), createdAt: Date.now(), text: '查询',
        quoteSummary: '', downloaded: [], failedMedia: [] }, 0)
      await d.pump()
      if (n === 2) await d.tick()
      const result = await runCli(['send', '--req', 'req_' + n, '--text', body], dir)
      assert.equal(result.status, 0, result.stderr)
      if (n === 1) d.tasks[0].deadline = 1 // even an overdue request is already delivered
      await d.tick()
      assert.equal(bubbles.length, n * 2)
      assert.equal(bubbles.slice(-2).join(''), '【#' + n + ' 查询】\n' + body)
      const ledger = store.loadSendLedger()
      assert.equal(ledger['reply:req_' + n + '-1'].status, 'sent')
      assert.equal(ledger['reply:req_' + n + '-2'].status, 'sent')
      assert.equal(ledger['reply:req_' + n], undefined)
    }
    assert.equal(d.activeCount, 0)
    assert.deepEqual(store.getPendingReqs(), {})
    assert.equal(fs.existsSync(store.filePath('reply-state.lock')), false)
    assert.equal(fs.existsSync(store.filePath('dispatch-queue.lock')), false)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

type LimitReply = { status?: number; retryAfter?: string; ret?: number; errcode?: number }

test('iLink deadlines handle malformed, stale and excessive values with bounded backoff', () => {
  const now = Date.UTC(2026, 11, 20)
  assert.equal(retryDeadline(null, 1, now), now + 60_000)
  assert.equal(retryDeadline('-1', 2, now), now + 120_000)
  assert.equal(retryDeadline(new Date(now - 1000).toUTCString(), 3, now), now + 240_000)
  assert.equal(retryDeadline('invalid date', 7, now), now + 3600_000)
  assert.equal(retryDeadline('99999999999', 1, now), now + 86400_000)
})

async function withSendServer(
  replies: LimitReply[],
  check: (args: {
    store: StateStore; baseUrl: string; calls: { id: string; withToken: boolean }[]
  }) => Promise<void>
) {
  const dir = tempDir('weixin-cooldown-')
  const store = new StateStore(dir)
  const calls: { id: string; withToken: boolean }[] = []
  const server = http.createServer((req, res) => {
    let data = ''
    req.on('data', part => { data += part })
    req.on('end', () => {
      const { msg } = JSON.parse(data)
      calls.push({ id: msg.client_id, withToken: !!msg.context_token })
      const reply = replies.shift() ?? {}
      if (reply.retryAfter) res.setHeader('Retry-After', reply.retryAfter)
      res.statusCode = reply.status ?? 200
      res.end(JSON.stringify({ ret: reply.ret ?? 0, errcode: reply.errcode }))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing loopback address')
    const baseUrl = 'http://127.0.0.1:' + address.port
    store.saveAccount({ accountId: 'private-account', ownerUserId: 'owner', botToken: 'local-secret',
      baseUrl, cdnBaseUrl: baseUrl, savedAt: new Date().toISOString() })
    store.setContextToken('owner', 'private-context')
    await check({ store, baseUrl, calls })
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('HTTP 429 schedules the dispatcher at Retry-After and fences CLI, other keys and restart', async () => {
  await withSendServer([{ status: 429, retryAfter: '90' }], async ({ store, baseUrl, calls }) => {
    const account = store.getAccount()!
    store.writeJsonSecure('dispatch-queue.json', {
      version: 1, revision: 0, owner: 'owner', account: account.accountId, sequence: 1,
      pauseUntil: 0, pauseReason: '', quotaErrors: 0,
      tasks: [{ id: 1, items: [{ msgId: 'm1' }], bot: 'Entry', requestId: 'r1',
        readOnly: true, status: 'answered', reply: 'answer', prefix: '【#1 test】',
        readyAt: Date.now(), startedAt: Date.now(), deadline: Date.now() + 120000 }]
    })
    const send = async (text: string, key: string) => {
      await sendTextWithLedger({ store, baseUrl, token: account.botToken, to: 'owner',
        contextToken: 'private-context', text, key })
    }
    const opts = { run: async () => { throw new Error('unexpected CLI') }, log: () => {}, send }
    const start = Date.now()
    const d = Dispatcher.open(store, account, opts)!
    await d.tick()
    assert.equal(calls.length, 1)
    assert.ok(d.tasks[0].retryAt! >= start + 90000, 'dispatcher must honor Retry-After')
    const restarted = Dispatcher.open(store, account, opts)!
    await restarted.tick()
    assert.equal(restarted.tasks[0].retryAt, d.tasks[0].retryAt)
    const fallback = await runCli(['send', '--req', 'r1', '--text', 'answer'], store.dir)
    assert.equal(fallback.status, 1)
    assert.match(fallback.stderr, /ILINK_RATE_LIMITED/)
    const proactive = await runCli(['send', '--text', 'other'], store.dir)
    assert.equal(proactive.status, 1)
    const blocked = await send('another', 'other-key').catch(err => err)
    assert.equal(blocked.retryAt, d.tasks[0].retryAt)
    assert.equal(calls.length, 1)
    assert.equal(store.getDeliveredReqs().r1, undefined)
    assert.equal(store.loadSendLedger()['reply:r1'].status, 'intent')
    const fp = store.filePath('ilink-cooldown.json')
    assert.equal(fileMode(fp), 0o600)
    const raw = fs.readFileSync(fp, 'utf8')
    assert.ok(!/private-account|local-secret|private-context|owner|answer/.test(raw))
    // Expire the isolated clock records without waiting 90 seconds.
    const aged = store.loadSendLedger()
    assert.equal(aged['reply:r1'].cooldownUntil, d.tasks[0].retryAt)
    aged['reply:r1'].at -= 86400_000
    aged['reply:r1'].cooldownUntil = Date.now() - 1
    store.writeSendLedger(aged)
    const book = JSON.parse(raw)
    for (const key of Object.keys(book)) book[key].retryAt = Date.now() - 1
    store.writeJsonSecure('ilink-cooldown.json', book)
    const retry = await runCli(['send', '--req', 'r1', '--text', 'answer'], store.dir)
    assert.equal(retry.status, 0, retry.stderr)
    await restarted.tick()
    assert.ok(restarted.tasks[0].deliveredAt)
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[1], calls[0])
    assert.equal(store.loadSendLedger()['reply:r1'].status, 'sent')
    assert.ok(!fs.readdirSync(store.dir).some(f => f.endsWith('.lock')))
  })
})

test('CLI business 429 does not retry without token and blocks unkeyed bridge sends', async () => {
  await withSendServer([{ ret: 429 }, { errcode: 429 }], async ({ store, baseUrl, calls }) => {
    const start = Date.now()
    const cli = await runCli(['send', '--text', 'a', '--key', 'limit'], store.dir)
    assert.equal(calls.length, 1)
    assert.ok(calls[0].withToken)
    assert.equal(cli.status, 1)
    assert.match(cli.stderr, /ILINK_RATE_LIMITED/)
    const opts = { store, baseUrl, token: 'local-secret', to: 'owner', contextToken: 'ctx', text: 'a' }
    const blocked = await sendTextWithLedger(opts).catch(e => e)
    assert.ok(blocked.retryAt >= start + 60000)
    assert.equal(calls.length, 1)
    const book = JSON.parse(fs.readFileSync(store.filePath('ilink-cooldown.json'), 'utf8'))
    for (const key of Object.keys(book)) book[key].retryAt = Date.now() - 1
    store.writeJsonSecure('ilink-cooldown.json', book)
    const again = Date.now()
    const err = await sendTextWithLedger({ ...opts, key: 'limit' }).catch(e => e)
    assert.ok(err.retryAt >= again + 120000)
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[1], calls[0])
    assert.equal(store.loadSendLedger().limit.status, 'intent')
  })
})

test('HTTP date survives tokenless fallback 429 and -14 never triggers a second send', async () => {
  const deadline = Math.floor(Date.now() / 1000) * 1000 + 180000
  await withSendServer([{ ret: -14 }, { ret: -2 },
    { status: 429, retryAfter: new Date(deadline).toUTCString() }], async ({ store, baseUrl, calls }) => {
    const cli = await runCli(['send', '--text', 'a'], store.dir)
    assert.match(cli.stderr, /TOKEN_EXPIRED/)
    assert.equal(calls.length, 1)
    const err = await sendTextWithLedger({ store, baseUrl, token: 'local-secret',
      to: 'owner', contextToken: 'ctx', text: 'a', key: 'key' }).catch(e => e)
    assert.equal(err.retryAt, deadline)
    assert.deepEqual(calls.map(c => c.withToken), [true, true, false])
    assert.equal(calls[1].id, calls[2].id)
    assert.equal(store.loadSendLedger().key.status, 'intent')
  })
})

test('cooldown serializes concurrent unkeyed sends and only affects the bound account', async () => {
  await withSendServer([{ status: 429, retryAfter: '90' }], async ({ store, baseUrl, calls }) => {
    const opts = { store, baseUrl, token: 'local-secret', to: 'owner', text: 'hello' }
    const blocked = await Promise.all([sendTextWithLedger(opts).catch(e => e),
      sendTextWithLedger({ ...opts, to: 'second' }).catch(e => e)])
    assert.equal(calls.length, 1)
    assert.ok(blocked[0].retryAt > Date.now())
    assert.equal(blocked[0].retryAt, blocked[1].retryAt)
    const original = store.getAccount()!
    store.saveAccount({ ...original, accountId: 'another-account', botToken: 'different' })
    await sendTextWithLedger({ ...opts, token: 'different' })
    store.saveAccount({ ...original, botToken: 'rotated' })
    const stillBlocked = await sendTextWithLedger({ ...opts, token: 'rotated' }).catch(e => e)
    assert.equal(stillBlocked.retryAt, blocked[0].retryAt)
    assert.equal(calls.length, 2)
  })
})

test('long reply resumes at the rate-limited chunk, preserving both client IDs', async () => {
  await withSendServer([{}, { status: 429, retryAfter: '86400' }], async ({ store, baseUrl, calls }) => {
    const send = () => sendTextWithLedger({ store, baseUrl, token: 'local-secret', to: 'owner',
      key: 'long', text: 'x'.repeat(3700), contextToken: 'ctx' })
    const err = await send().catch(e => e)
    assert.equal(err.outcome, 'rate_limited')
    assert.equal(store.loadSendLedger()['long-1'].status, 'sent')
    assert.equal(store.loadSendLedger()['long-2'].status, 'intent')
    const again = await send().catch(e => e)
    assert.equal(again.retryAt, err.retryAt)
    assert.equal(calls.length, 2)
    const aged = store.loadSendLedger()
    for (const key of ['long-1', 'long-2']) {
      assert.equal(aged[key].cooldownUntil, err.retryAt)
      aged[key].at -= 86400_000
      aged[key].cooldownUntil = Date.now() - 1
    }
    store.writeSendLedger(aged)
    const book = JSON.parse(fs.readFileSync(store.filePath('ilink-cooldown.json'), 'utf8'))
    for (const key of Object.keys(book)) book[key].retryAt = Date.now() - 1
    store.writeJsonSecure('ilink-cooldown.json', book)
    const done = await send()
    assert.deepEqual(done.results.map(r => r.skipped), [true, false])
    assert.equal(calls.length, 3)
    assert.equal(calls[1].id, calls[2].id)
    assert.ok(calls[0].id !== calls[1].id)
    assert.deepEqual(store.readJson('ilink-cooldown.json', null), {})
  })
})
