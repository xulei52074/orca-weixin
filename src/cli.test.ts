import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'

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
