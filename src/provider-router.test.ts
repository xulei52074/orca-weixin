import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test, assert } from 'orca/testing'
import { Dispatcher, type InboundBatchItem } from './dispatcher'
import { ReliableInbox, type Request } from './reliable-inbox'
import { StateStore } from './state'
import { WeixinBridgeService, launchErrorCode } from './bridge'

const cli = fileURLToPath(new URL('../bin/orca-weixin.mjs', import.meta.url))
const sender = 'term_isolated'
const home = 'home-fixture'
const body = '只读 测试专有正文'
const acct = { accountId: 'a', ownerUserId: 'owner', botToken: 'mock', baseUrl: 'https://example.invalid', cdnBaseUrl: '', savedAt: '' }
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function until(predicate: () => boolean, timeout = 3200) {
  const end = Date.now() + timeout
  while (!predicate()) {
    if (Date.now() >= end) throw new Error('condition timeout')
    await pause(10)
  }
}
function argsFor(t: Request) {
  return ['--id', String(t.id), '--request', t.requestId, '--provider', t.provider, '--attempt', String(t.attempt)]
}
function ticketFile(dir: string, t: Request) { return path.join(dir, 'pickup-' + t.requestId + '-' + t.attempt) }
function claimArgs(dir: string, t: Request) {
  return ['claim', ...argsFor(t), '--ticket-file', ticketFile(dir, t)]
}
function env(dir: string, identity = home) {
  // No inherited terminal, provider, pairing or live account configuration.
  return { HOME: dir, PATH: process.env.PATH, ORCA_WEIXIN_STATE_DIR: dir,
    ORCA_AGENT_SESSION_ID: identity, ORCA_TERMINAL_HANDLE: identity }
}
function command(dir: string, args: string[], identity?: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: dir, env: env(dir, identity), stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { err += chunk })
    child.on('error', reject)
    child.on('close', code => resolve({ code, out, err }))
  })
}

// A disposable fake provider process really dies. Do not target a runtime PID.
async function killDsh(dir: string, t: Request, take: boolean) {
  const script = [
    'const args = JSON.parse(process.argv[1])',
    'if (args.length && require("node:child_process").spawnSync(process.execPath, args).status !== 0) process.exit(2)',
    'process.stdout.write("ready")',
    'setInterval(() => {}, 1000)'
  ].join('\n')
  const child = spawn(process.execPath, ['-e', script, JSON.stringify(take ? [cli, ...claimArgs(dir, t)] : [])],
    { env: env(dir), stdio: ['ignore', 'pipe', 'ignore'] })
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('fixture timeout')) }, 4000)
    child.once('error', reject)
    child.stdout.once('data', () => child.kill('SIGKILL'))
    child.once('close', (_, signal) => {
      clearTimeout(timer)
      if (signal !== 'SIGKILL') reject(new Error('fixture did not reach kill point'))
      else resolve()
    })
  })
}

function fixture() {
  // Node resolves __dirname in the stub through macOS /var -> /private/var.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wx-router-')))
  const store = new StateStore(dir)
  store.saveAccount(acct)
  store.saveConfig({ entryBot: 'Entry', terminalHandle: sender, dispatcher: {
    enabled: true, ownerUserId: acct.ownerUserId, reliableInbox: true, claimMode: true, homeSessionId: home,
    fallbackAgents: ['codex', 'antigravity'], fallbackWorktree: dir, senderIncarnationId: 'pinned'
  } })
  const starts: string[] = [], specs: string[] = [], calls: string[][] = [], sent: string[] = [], errors: string[] = []
  const mail: any[] = []
  const failures: Record<string, string> = {}
  const f = {
    dir, store, starts, calls, specs, sent, errors, mail, failures, mismatch: false, proof: 'absent',
    recipient: 'pinned', busy: false, foreignWorker: false,
    row: (i = 0): Request => store.readJson<any>('dispatch-queue.json', {}).tasks[i],
    open: () => Dispatcher.open(store, acct, {
      cliPath: cli, check: () => '', log: e => errors.push(e), send: async text => { sent.push(text) },
      async run(args) {
        calls.push(args)
        const arg = (key: string) => args[args.indexOf(key) + 1]
        assert.equal(arg('--environment'), 'local')
        if (args[0] === 'terminal') return JSON.stringify({ terminals: [
          { handle: 'term_active', title: 'WeChat Bridge', connected: true, taskId: 'busy' },
          { handle: sender, title: 'WeChat Bridge', connected: true, incarnationId: f.recipient, verdict: 'live', worktreeId: 'sender' }
        ] })
        if (args[0] === 'agent') {
          assert.equal(arg('--worktree'), 'id:sender')
          return JSON.stringify({ agents: f.busy ? [{ kind: 'terminal', state: 'working' }] : [] })
        }
        if (args[1] === 'send' || args[1] === 'worker-start') {
          const agent = args[1] === 'send' ? 'home' : arg('--agent')
          starts.push(agent)
          assert.equal(arg('--from'), sender)
          assert.ok(!args.includes('--terminal') && !args.includes('--on') && !args.includes('--chat'))
          assert.match(arg('--retry-request'), /^[a-f0-9-]{36}$/)
          if (agent !== 'home') assert.equal(arg('--worktree'), 'path:' + dir)
          const spec = fs.readFileSync(arg(agent === 'home' ? '--body-file' : '--spec-file'), 'utf8')
          specs.push(spec)
          if (failures[agent]) throw new Error(failures[agent])
          return JSON.stringify({ result: agent === 'home' ? { messageId: 'mail-' + starts.length }
            : { dispatchId: 'ctx_' + agent, taskId: 'task_' + agent, runId: 'run_fixture' } })
        }
        if (args[1] === 'worker-show') {
          const id = arg('--dispatch'), agent = id.slice(4), handle = 'structworker_' + agent
          return JSON.stringify({ result: {
            dispatch: { id: f.mismatch ? 'ctx_other' : id, taskId: 'task_' + agent,
              assigneeHandle: handle, runId: 'run_fixture', hostScope: { kind: 'local' } },
            worker: { dispatchId: id, state: 'ready', agentTerminalHandle: handle, worktreeId: 'repo::' + dir,
              startOptions: { agent, terminal: null } },
            observation: { exactWorker: true },
            terminalResource: { ownerDispatchId: id, originDispatchId: f.foreignWorker ? 'other' : id, terminalHandle: handle },
            projection: { provider: { id: agent } }
          } })
        }
        if (args[1] === 'inbox') {
          assert.ok([sender, 'run:run_fixture'].includes(arg('--terminal')))
          return JSON.stringify({ result: { messages: mail } })
        }
        if (args[1] === 'request-show') return JSON.stringify({ result: { requestId: arg('--request'), state: f.proof } })
        if (args[1] === 'chats') return JSON.stringify({ chats: [{ home: true }] })
        throw new Error('unexpected')
      }
    }) as ReliableInbox,
    item: (id = 'm1', text = body): InboundBatchItem => ({
      msgId: id, text, createdAt: Date.now(), downloaded: [], failedMedia: [], quoteSummary: ''
    }),
    age: (d: ReliableInbox, ms: number) => d.update(f.row(), t => { t.offeredAt = Date.now() - ms; return true }),
    cleanup: async (d: ReliableInbox) => {
      await d.idle()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
  return f
}

test('claim: 8 competing CLI processes, one body, identity and one-shot submit with explicit completion', async () => {
  const f = fixture(), d = f.open()
  try {
    d.receive(f.item(), false)
    d.receive(f.item('second'), false)
    await d.pump()
    await until(() => !!f.row().mailId)
    const t = f.row(), args = claimArgs(f.dir, t)
    const ticket = fs.readFileSync(ticketFile(f.dir, t), 'utf8')
    assert.ok(!f.specs.join('').includes(body) && !f.specs.join('').includes(ticket))
    assert.equal((await command(f.dir, args, 'other')).code, 1)
    assert.equal((await command(f.dir, ['send', '--text', 'forbidden'])).code, 1)
    const results = await Promise.all(Array.from({ length: 8 }, () => command(f.dir, args)))
    assert.equal(results.filter(r => r.code === 0 && r.out.includes(body)).length, 1)
    assert.ok(results.every(r => !r.err.includes(ticket) && !r.err.includes(body) && (!r.code || !r.out)))
    assert.equal(f.row().status, 'started')
    assert.ok(!f.row().ticketHash && !fs.existsSync(ticketFile(f.dir, t)))
    await d.pump()
    assert.equal(f.starts.length, 1)
    const status = await command(f.dir, ['status', '--id', '1'])
    assert.equal(JSON.parse(status.out).status, 'started')
    assert.ok(!status.out.includes(body))
    const file = path.join(f.dir, 'answer')
    fs.writeFileSync(file, 'approved', { mode: 0o600 })
    const submit = ['submit', ...argsFor(t), '--text-file', file]
    assert.equal((await command(f.dir, submit)).code, 1)
    assert.equal((await command(f.dir, [...submit, '--complete'], 'other')).code, 1)
    assert.equal((await command(f.dir, [...submit, '--complete'])).code, 0)
    assert.equal((await command(f.dir, [...submit, '--complete'])).code, 1)
    await d.tick()
    await until(() => !!f.row().deliveredAt)
    assert.deepEqual(f.sent, ['【#1】\napproved'])
    await d.pump()
    await until(() => !!f.row(1).mailId)
    assert.deepEqual(f.starts, ['home', 'home'])
  } finally { await f.cleanup(d) }
})

test('claim: DSH provider-open-failed, Codex quota, Antigravity worker_done must match dispatch, task and owner', async () => {
  const f = fixture(), d = f.open()
  try {
    f.failures.home = 'provider-open-failed'
    f.failures.codex = 'quota'
    d.receive(f.item(), false)
    for (let i = 1; i <= 3; i++) {
      await d.pump()
      await until(() => i < 3 ? f.row().revoked?.length === i : !!f.row().dispatchId)
    }
    const t = f.row()
    assert.deepEqual(f.starts, ['home', 'codex', 'antigravity'])
    assert.equal(new Set(f.calls.filter(a => a.includes('--retry-request')).map(a => a[a.indexOf('--retry-request') + 1])).size, 3)
    assert.ok(!f.specs.join('').includes(body) && !f.calls.flat().join('').includes(body))
    assert.equal(t.attempt, 3)
    assert.equal((await command(f.dir, claimArgs(f.dir, t), t.identity)).code, 0)
    const file = path.join(f.dir, 'answer')
    fs.writeFileSync(file, 'worker answer', { mode: 0o600 })
    assert.equal((await command(f.dir, ['submit', ...argsFor(t), '--complete', '--text-file', file], t.identity)).code, 0)
    const done = { type: 'worker_done', from_handle: t.identity, to_handle: 'run:run_fixture',
      payload: { dispatchId: t.dispatchId, taskId: t.workerTask, outcome: 'succeeded' } }
    f.mail.push({ ...done, type: 'status', body: 'progress' }, { ...done, from_handle: 'other' },
      { ...done, payload: { ...done.payload, dispatchId: 'wrong' } },
      { ...done, payload: { ...done.payload, taskId: 'other' } })
    await d.tick()
    await until(() => f.row().progress === '执行中')
    assert.equal(f.sent.length, 0)
    f.mail.push(done)
    await pause(1010)
    await d.tick()
    await until(() => f.row().status === 'answered')
    await d.tick()
    await until(() => !!f.row().deliveredAt)
    assert.deepEqual(f.sent, ['【#1】\nworker answer'])
    assert.ok(f.calls.some(a => a.includes('run:run_fixture') && a.includes('--full')))
  } finally { await f.cleanup(d) }
})

test('claim: kill disposable DSH before pickup, 45s health, locked revocation, 60s takeover, late DSH fenced', async () => {
  const f = fixture()
  let d = f.open()
  try {
    d.receive(f.item(), false)
    await d.pump()
    await until(() => !!f.row().mailId)
    const old = f.row()
    const staleFile = ticketFile(f.dir, old)
    const stale = fs.readFileSync(staleFile)
    await killDsh(f.dir, old, false)
    await d.idle()
    d = f.open()
    f.age(d, 45_001)
    await d.tick()
    await until(() => f.calls.some(a => a[1] === 'chats'))
    assert.deepEqual(f.starts, ['home'])
    f.age(d, 60_001)
    const lock = f.store.filePath('dispatch-queue.lock')
    fs.writeFileSync(lock, 'held')
    await assert.rejects(d.tick(), /lock/)
    fs.unlinkSync(lock)
    assert.equal(f.row().provider, 'home')
    await d.tick()
    await d.pump()
    await until(() => !!f.row().dispatchId)
    fs.writeFileSync(staleFile, stale)
    assert.equal((await command(f.dir, claimArgs(f.dir, old))).code, 1)
    const next = f.row()
    assert.equal((await command(f.dir, claimArgs(f.dir, next), next.identity)).code, 0)
    assert.equal(f.row().status, 'fallback_started')
    assert.deepEqual(f.starts, ['home', 'codex'])
  } finally { await f.cleanup(d) }
})

test('claim: kill disposable DSH after pickup, unknown execution held across restart, no automatic redelivery', async () => {
  const f = fixture()
  let d = f.open()
  try {
    d.receive(f.item(), false)
    await d.pump()
    await until(() => !!f.row().mailId)
    await killDsh(f.dir, f.row(), true)
    assert.equal(f.row().status, 'started')
    d.update(f.row(), t => { t.deadline = Date.now() - 1; return true })
    await d.tick()
    await d.idle()
    d = f.open()
    d.receive(f.item('new'), false)
    await d.tick()
    await d.pump()
    assert.equal(f.row().status, 'verify')
    assert.ok(f.row().hold)
    assert.deepEqual(f.starts, ['home'])
    assert.equal((await command(f.dir, claimArgs(f.dir, f.row()))).code, 1)
  } finally { await f.cleanup(d) }
})

test('claim: completed/absent request-show without proof never reissues; both backup failures are explicit', async () => {
  for (const proof of ['completed', 'absent', 'failed']) {
    const f = fixture()
    let d = f.open()
    try {
      f.proof = proof
      f.failures.home = proof === 'failed' ? 'provider_unavailable' : 'unknown'
      f.failures.codex = 'quota'
      f.failures.antigravity = 'provider_unavailable'
      d.receive(f.item(), false)
      await d.pump()
      if (proof === 'failed') {
        await until(() => f.row().provider === 'codex')
        await d.pump()
        await until(() => f.row().provider === 'antigravity')
        await d.pump()
        await until(() => f.row().status === 'failed')
        await d.tick()
        await until(() => !!f.row().deliveredAt)
        assert.match(f.sent[0], /所有获准执行者均不可用/)
        assert.deepEqual(f.starts, ['home', 'codex', 'antigravity'])
      } else {
        await until(() => !!f.row().uncertain)
        await d.idle()
        d = f.open()
        await d.tick()
        await until(() => f.calls.filter(a => a[1] === 'request-show').length === 2)
        f.age(d, 60_001)
        await d.tick()
        await d.pump()
        assert.equal(f.row().status, 'verify')
        assert.deepEqual(f.starts, ['home'])
        assert.ok(f.calls.filter(a => a[1] === 'request-show').every(a => a.includes(f.row().orcaRetryReqId!)))
      }
    } finally { await f.cleanup(d) }
  }
})

test('claim: unauthorized text, quotes, media and changed settings cannot reach fallback', async () => {
  const f = fixture(), d = f.open()
  try {
    f.failures.home = 'provider_unavailable'
    for (const item of [f.item('no', '普通消息'), { ...f.item('quote'), quoteSummary: 'quoted' },
      { ...f.item('media'), failedMedia: [{ label: 'file', error: 'failed' }] }, f.item('write', '/授权备用 修改')]) {
      const i = f.starts.length
      d.receive(item, false)
      await d.pump()
      await until(() => f.row(i).status === 'failed')
    }
    assert.deepEqual(f.starts, ['home', 'home', 'home', 'home'])
    d.receive(f.item('permitted'), false)
    await d.pump()
    await until(() => f.row(4).provider === 'codex')
    await d.pump()
    await until(() => !!f.row(4).dispatchId)
    const t = f.row(4)
    f.store.saveConfig({ dispatcher: { ...f.store.getConfig().dispatcher!, fallbackAgents: [] } })
    assert.equal((await command(f.dir, claimArgs(f.dir, t), t.identity)).code, 1)
    assert.ok(!f.row(4).claimedAt)
  } finally { await f.cleanup(d) }
})

test('claim: mismatched worker-show never authorizes body, opaque launch becomes verification-only', async () => {
  const f = fixture(), d = f.open()
  try {
    f.failures.home = 'quota'
    f.mismatch = true
    d.receive(f.item(), false)
    await d.pump()
    await until(() => f.row().provider === 'codex')
    await d.pump()
    await until(() => !!f.row().uncertain)
    assert.ok(!f.row().identity)
    f.age(d, 60_001)
    await d.tick()
    assert.equal(f.row().status, 'verify')
    await d.pump()
    assert.deepEqual(f.starts, ['home', 'codex'])
  } finally { await f.cleanup(d) }
})

test('claim: refuse busy or reincarnated sender, unrelated worker resource, unsafe read request and changed worktree', async () => {
  for (const issue of ['busy', 'incarnation', 'worker', 'write', 'worktree']) {
    const f = fixture(), d = f.open()
    try {
      f.busy = issue === 'busy'
      f.foreignWorker = issue === 'worker'
      if (issue === 'incarnation') f.recipient = 'different'
      f.failures.home = 'provider_unavailable'
      d.receive(f.item('1', issue === 'write' ? '/read 删除文件' : body), false)
      await d.pump()
      await until(() => f.row().status === 'failed' || f.row().provider === 'codex')
      if (issue === 'busy' || issue === 'incarnation') {
        assert.equal(f.starts.length, 0)
      } else if (issue === 'write') {
        assert.equal(f.row().status, 'failed')
        assert.deepEqual(f.starts, ['home'])
      } else {
        await d.pump()
        await until(() => !!f.row().dispatchId || !!f.row().uncertain)
        if (issue === 'worker') {
          assert.ok(f.row().uncertain && !f.row().identity)
        } else {
          f.store.saveConfig({ dispatcher: { ...f.store.getConfig().dispatcher!, fallbackWorktree: path.dirname(f.dir) } })
          assert.equal((await command(f.dir, claimArgs(f.dir, f.row()), f.row().identity)).code, 1)
          assert.ok(!f.row().claimedAt)
        }
      }
    } finally { await f.cleanup(d) }
  }
})

test('claim: positive rejection only, expired or incorrect ticket, paused queue, verified pending and explicit authorization', async () => {
  assert.equal(launchErrorCode('{"error":{"code":"insufficient_quota"}}', ''), 'quota')
  assert.equal(launchErrorCode('{"result":{"failedStage":"agent_readiness"}}', ''), 'provider_unavailable')
  assert.equal(launchErrorCode('{"result":{"state":"outcome_unknown","failedStage":"agent_readiness"}}', 'quota'), 'orca_unknown')
  assert.equal(launchErrorCode('request id: 4290000, check quota', ''), 'orca_unknown')
  const f = fixture()
  f.store.saveConfig({ dispatcher: { ...f.store.getConfig().dispatcher!, fallbackScope: 'authorized' } })
  const d = f.open()
  try {
    f.failures.home = 'provider_unavailable'
    d.receive(f.item('1', '/授权备用 测试'), false)
    await d.pump()
    await until(() => f.row().provider === 'codex')
    await d.pump()
    await until(() => !!f.row().dispatchId)
    const t = f.row(), file = ticketFile(f.dir, t), ticket = fs.readFileSync(file)
    const take = () => command(f.dir, claimArgs(f.dir, t), t.identity)
    assert.equal(t.scope, 'authorized')
    fs.writeFileSync(file, 'incorrect')
    assert.equal((await take()).code, 1)
    fs.writeFileSync(file, ticket)
    const pauseFile = f.store.filePath('dispatcher-paused')
    fs.writeFileSync(pauseFile, '')
    assert.equal((await take()).code, 1)
    fs.unlinkSync(pauseFile)
    f.age(d, 60001)
    assert.equal((await take()).code, 1)
    assert.ok(!f.row().claimedAt)
    const pending = await command(f.dir, ['pending'])
    assert.equal(JSON.parse(pending.out).count, 1)
    assert.ok(!pending.out.includes('测试') && !pending.out.includes(ticket.toString()))
    f.age(d, 1000)
    assert.equal((await take()).code, 0)
    f.mail.push({ type: 'worker_done', from_handle: 'dispatch:' + t.dispatchId,
      payload: { taskId: t.workerTask, dispatchId: t.dispatchId, outcome: 'failed' } })
    await d.tick()
    await until(() => f.row().status === 'verify')
    await d.pump()
    assert.deepEqual(f.starts, ['home', 'codex'])
  } finally { await f.cleanup(d) }
})

test('claim integration: real execFile with isolated CLI and sender, worker_done, offline iLink retry with same client ID', async () => {
  const f = fixture()
  const variables = ['ORCA_CLI_COMMAND', 'ORCA_TERMINAL_HANDLE', 'ORCA_AGENT_SESSION_ID', 'ORCA_RUN_ID']
  const old = variables.map(k => process.env[k])
  const stub = path.join(f.dir, 'orca.cjs')
  fs.copyFileSync(fileURLToPath(new URL('./fixtures/orca.cjs', import.meta.url)), stub)
  fs.chmodSync(stub, 0o700)
  process.env.ORCA_CLI_COMMAND = stub
  for (const k of variables.slice(1)) process.env[k] = 'must-not-inherit'
  const receipts: string[] = [], logs: string[] = []
  let delivered = false
  const bridge = new WeixinBridgeService({ stateDir: f.dir, cliPath: cli, resourceCheck: () => '', onLog: msg => logs.push(msg),
    async fetchFn(url, init) {
      if (String(url).endsWith('/getupdates')) {
        if (!delivered) {
          delivered = true
          return Response.json({ msgs: [{ message_type: 1, from_user_id: 'owner', message_id: 'one',
            item_list: [{ type: 1, text_item: { text: '只读 fixture-private' } }] }], get_updates_buf: 'done' })
        }
        return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('abort'))))
      }
      if (String(url).endsWith('/sendmessage')) {
        const msg = JSON.parse(String(init?.body)).msg
        if (msg.item_list[0].text_item.text.includes('fixture-answer')) {
          receipts.push(msg.client_id)
          if (receipts.length === 1) throw new Error('fixture-private transport down')
        }
      }
      return Response.json({ ret: 0 })
    } })
  try {
    assert.ok((await bridge.start()).running)
    await until(() => !!f.row()?.dispatchId)
    const t = f.row()
    assert.equal(fs.readFileSync(path.join(f.dir, 'attempts'), 'utf8'), 'home\ncodex\nantigravity\n')
    assert.equal((await command(f.dir, claimArgs(f.dir, t), t.identity)).code, 0)
    const file = path.join(f.dir, 'answer')
    fs.writeFileSync(file, 'fixture-answer', { mode: 0o600 })
    assert.equal((await command(f.dir, ['submit', ...argsFor(t), '--complete', '--text-file', file], t.identity)).code, 0)
    await pause(1200)
    assert.equal(f.row().status, 'fallback_started')
    assert.equal(receipts.length, 0)
    fs.writeFileSync(path.join(f.dir, 'done'), '')
    await until(() => !!f.row().retryAt)
    assert.equal(receipts.length, 1)
    await bridge.stop()
    await bridge.start()
    await until(() => !!f.row().deliveredAt, 5000)
    assert.equal(receipts.length, 2)
    assert.ok(receipts[0] && receipts[0] === receipts[1])
    assert.equal(f.store.loadSendLedger()['reply:' + t.requestId].status, 'sent')
    assert.equal(fs.readFileSync(path.join(f.dir, 'attempts'), 'utf8').trim().split('\n').length, 3)
    const audits = ['errors.log', 'send-audit.jsonl', 'activity.json'].map(file => fs.readFileSync(f.store.filePath(file), 'utf8'))
    assert.ok(!/fixture-private|fixture-answer|must-not-inherit|pickup-/.test([...audits, ...logs].join('')))
  } finally {
    await bridge.dispose()
    variables.forEach((k, i) => { if (old[i] === undefined) delete process.env[k]; else process.env[k] = old[i] })
    fs.rmSync(f.dir, { recursive: true, force: true })
  }
})
