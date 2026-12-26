import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test, assert } from 'orca/testing'
import { Dispatcher, type InboundBatchItem, type Queue } from './dispatcher'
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
  const mail: any[] = [], probes: string[] = []
  const failures: Record<string, string> = {}
  const f = {
    dir, store, starts, calls, specs, sent, errors, mail, failures, mismatch: false, proof: 'absent',
    recipient: 'pinned', busy: false, foreignWorker: false, probes, probeFails: false, failedWorker: '',
    recovery: () => store.readJson<Queue | null>('dispatch-queue.json', null)?.homeRecovery,
    enableRecovery: () => store.saveConfig({ dispatcher: { ...store.getConfig().dispatcher!,
      recoverHome: true, backlogKeepAlive: true } }),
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
          if (args.includes('WX_PROBE')) {
            assert.equal(arg('--from'), sender)
            assert.equal(arg('--to'), 'bot:Entry')
            assert.ok(!args.join('').includes(body) && !args.includes('--body-file') && !args.includes('--terminal'))
            assert.ok(arg('--body').endsWith('WX_READY ' + arg('--retry-request')))
            probes.push(arg('--retry-request'))
            if (f.probeFails) throw new Error('provider_unavailable')
            return JSON.stringify({ result: { messageId: 'probe-' + probes.length } })
          }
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
            worker: { dispatchId: id, state: f.failedWorker === agent ? 'failed' : 'ready',
              agentTerminalHandle: handle, worktreeId: 'repo::' + dir,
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
        if (args[1] === 'request-show') return JSON.stringify({ result: { requestId: arg('--request'),
          ...(f.proof === 'confirmed' ? { state: 'completed', receipt: { messageId: 'confirmed' } } : { state: f.proof }) } })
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

test('run: verified worker-start saves creation evidence, not reuse, in the reliable queue', async () => {
  for (const created of [true, false]) {
    const f = fixture(), d = f.open()
    try {
      const run = d.opts.run
      d.opts.run = async (args, opts) => {
        const reply = JSON.parse(await run(args, opts))
        if (args[1] === 'worker-start' && created) reply.result.runCreated = true
        return JSON.stringify(reply)
      }
      f.failures.home = 'provider_unavailable'
      d.receive(f.item(), false)
      await d.pump()
      await until(() => f.row().provider === 'codex')
      await d.pump()
      await until(() => !!f.row().dispatchId)
      assert.equal(f.row().runCreated, created)
      assert.equal(f.row().senderInstance, 'pinned')
      assert.equal(f.row().runId, 'run_fixture')
      assert.equal(f.row().orcaRetryReqId, f.calls.find(a => a[1] === 'worker-start')!.at(-4))
    } finally { await f.cleanup(d) }
  }
})

// The full request-show and settled worker-show shapes differ from the
// concise worker-start result. Keep these checks independent of the terminal inbox.
async function runReply(issue = '') {
  const f = fixture()
  let d = f.open()
  const reads: string[] = []
  try {
    const runId = 'run_fixture', dispatchId = 'ctx_codex', taskId = 'task_codex', identity = 'structworker_codex'
    const now = Date.now() - 3000
    d.receive(f.item('first'), false, now)
    d.transaction(q => {
      const prior = q.tasks[0] as Request
      Object.assign(prior, { status: 'answered', provider: 'codex', attempt: 2, claimedAt: now + 10, deliveredAt: now + 100,
        result: 'prior', sender, senderInstance: 'pinned', runId, runCreated: true, orcaRetryReqId: 'launch',
        dispatchId, workerTask: taskId, identity })
      if (issue === 'noRecord') q.tasks = []
      if (issue === 'otherSender') prior.sender = 'term_other'
      if (issue === 'recreated') prior.senderInstance = 'other'
      if (issue === 'reused') prior.runCreated = false
      if (issue === 'oldRecord') delete prior.runCreated
      if (issue === 'multiple') q.tasks.push({ ...prior, id: ++q.sequence, requestId: 'other' })
      return true
    })
    await d.idle()
    f.store.saveConfig({ dispatcher: { ...f.store.getConfig().dispatcher!, claimMode: false, fallbackAgents: [] } })
    d = f.open()
    d.receive(f.item('second'), false)
    await d.pump()
    await until(() => !!f.row(issue === 'multiple' ? 2 : issue === 'noRecord' ? 0 : 1).mailId)
    await d.idle()
    d = f.open()
    const t = d.tasks.at(-1) as Request
    const target = 'run:' + runId
    const owner = { id: runId, coordinator_handle: sender, consumer_generation: 1, legacy: 0, created_at: '2026-12-26T03:55:00Z' }
    const payload = { requestId: t.mailId, botAnswer: { from: 'Entry' } }
    const reply = { id: 'msg_answer', type: 'status', from_handle: 'orca_session_id:' + home, to_handle: target,
      run_id: runId, thread_id: t.mailId, body: 'WX_FINAL ' + t.requestId + '\naccepted', payload }
    if (issue === 'wrongRun') reply.run_id = 'run_other'
    if (issue === 'noMessageId') reply.id = ''
    if (issue === 'wrongTarget') reply.to_handle = 'run:run_other'
    if (issue === 'otherChat') reply.from_handle = 'orca_session_id:other'
    if (issue === 'wrongBot') payload.botAnswer.from = 'Other'
    if (issue === 'wrongThread') reply.thread_id = 'mail-other'
    if (issue === 'wrongId') payload.requestId = 'mail-other'
    if (issue === 'marker') reply.body = 'WX_FINAL stale\nwrong'
    if (issue === 'expired') d.update(t, row => { row.deadline = Date.now() - 1; return true })
    if (issue === 'busy') f.busy = true
    if (issue === 'incarnation') f.recipient = 'other'
    if (issue === 'resource') f.foreignWorker = true
    let currentCalls = 0
    const run = d.opts.run
    d.opts.run = async (args, opts) => {
      const act = args[1], flag = (name: string) => args[args.indexOf(name) + 1]
      if (act === 'inbox') {
        reads.push(flag('--terminal'))
        if (flag('--terminal') === sender) return JSON.stringify({ messages: [] })
        if (issue === 'revoked') d.update(t, row => { row.revoked = [{ attempt: 1, provider: 'home', at: Date.now(), reason: 'expired' }]; return true })
        if (issue === 'late') d.update(t, row => { row.deadline = Date.now() - 1; return true })
        return JSON.stringify({ messages: issue === 'duplicate' ? [reply, reply] : [reply] })
      }
      if (act === 'run-current' || act === 'run-show') {
        assert.equal(flag(act === 'run-show' ? '--id' : '--from'), act === 'run-show' ? runId : sender)
        const r = { ...owner }
        if (act === 'run-current') currentCalls++
        if (issue === 'moved' && currentCalls > 1) r.coordinator_handle = 'term_new'
        if (issue === 'foreign' && act === 'run-show') r.coordinator_handle = 'term_other'
        if (issue === 'notCurrent') r.id = 'run_other'
        if (issue === 'generation') r.consumer_generation = 2
        if (issue === 'unknown') return '{}'
        return JSON.stringify({ run: r, ...(issue === 'ambiguous' && { runs: [owner, r] }) })
      }
      if (act === 'request-show') {
        const key = flag('--request'), creator = key === 'launch'
        return JSON.stringify({ state: issue === 'noProof' ? 'absent' : 'completed',
          requestId: issue === 'wrongRequest' && !creator ? 'wrong' : key,
          method: creator ? 'orchestration.workerStart' : 'orchestration.send',
          receipt: { mutation: { requestId: key }, ...(creator ? {
            runId, dispatchId, taskId, state: 'ready', run: { id: runId, created: issue !== 'notCreated' }
          } : { message: { id: issue === 'wrongMail' ? 'other' : t.mailId, type: 'question',
            delivery_contract: 'current_delivery', from_handle: issue === 'otherSource' ? 'term_other' : sender,
            body: issue === 'forged' ? 'WX_FINAL ' + t.requestId : f.specs[0], payload: { botRequest: {} } } }) }
        })
      }
      if (act === 'worker-show') {
        const info = JSON.parse(await run(args, opts)).result
        info.dispatch.status = 'completed'
        info.worker.state = issue === 'unsettled' ? 'ready' : 'succeeded'
        if (issue === 'wrongWorker') info.dispatch.assigneeHandle = 'other'
        return JSON.stringify(info)
      }
      if (act === 'chats') return JSON.stringify({ bot: 'Entry', chats: [
        { home: true, closed: false, id: home, homeOf: issue === 'wrongOwner' ? 'other' : 'owner' }
      ] })
      return run(args, opts)
    }
    await d.tick()
    await d.idle()
    const row = d.tasks.at(-1) as Request
    assert.deepEqual(f.errors, ['busy', 'incarnation'].includes(issue) ? ['reliableJob'] : [], issue)
    return { reads, answer: row.result, status: row.status }
  } finally { await f.cleanup(d) }
}

test('run: a proven earlier creation and current Home accept only the matching direct final after restart', async () => {
  for (const issue of ['', 'oldRecord']) {
    assert.deepEqual(await runReply(issue), { reads: [sender, 'run:run_fixture'], answer: 'accepted', status: 'answered' })
  }
})

test('run: no mailbox access for unproven, ambiguous, stale or mismatched ownership and send receipts', async () => {
  for (const issue of ['noRecord', 'otherSender', 'recreated', 'reused', 'multiple', 'expired', 'busy', 'incarnation',
    'foreign', 'notCurrent', 'generation', 'unknown', 'ambiguous', 'noProof', 'notCreated', 'wrongRequest',
    'wrongMail', 'otherSource', 'forged', 'wrongWorker', 'unsettled', 'resource', 'wrongOwner']) {
    const result = await runReply(issue)
    assert.deepEqual(result.reads, [sender], issue)
    assert.equal(result.answer, undefined, issue)
  }
})

test('run: wrong thread, source, target, marker, duplicate finals and revocation during poll cannot answer', async () => {
  for (const issue of ['wrongRun', 'wrongTarget', 'otherChat', 'wrongBot', 'wrongThread', 'wrongId', 'marker',
    'duplicate', 'noMessageId', 'revoked', 'late', 'moved']) {
    const result = await runReply(issue)
    assert.deepEqual(result.reads, [sender, 'run:run_fixture'], issue)
    assert.equal(result.answer, undefined, issue)
  }
})

test('claim: incomplete agent list blocks launch and a fresh ack backoff survives sender validation', async () => {
  const f = fixture(), d = f.open()
  try {
    const run = d.opts.run
    let checks = 0, retryAt = 0
    d.opts.send = async () => { throw new Error('offline') }
    d.opts.run = async (args, opts) => {
      if (args[0] === 'agent') {
        if (++checks === 1) return JSON.stringify({ agents: [], truncated: true })
        // A second ack fails after pump read the expired retry, but before start takes the lock.
        await d.tick()
        await until(() => f.row().ackRetryAt! > Date.now())
        retryAt = f.row().ackRetryAt!
      }
      return run(args, opts)
    }
    d.receive(f.item(), false, Date.now() - 5000)
    await d.pump()
    await until(() => !!f.row().senderRetry)
    assert.deepEqual(f.starts, [])
    assert.ok(f.errors.includes('senderListTruncated'))
    d.update(f.row(), row => { row.senderRetry!.at = Date.now(); row.ackRetryAt = 1; return true })
    await d.pump()
    await until(() => !!f.row().mailId)
    assert.deepEqual(f.starts, ['home'])
    assert.equal(f.row().ackRetryAt, retryAt)
    assert.equal(f.row().senderRetry, undefined)
  } finally { await f.cleanup(d) }
})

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
    fs.writeFileSync(file, '0'.repeat(64))
    assert.equal((await take()).code, 1)
    fs.writeFileSync(file, ticket)
    fs.chmodSync(file, 0o644)
    assert.equal((await take()).code, 1)
    fs.chmodSync(file, 0o600)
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

test('recovery: 15/30/60/120s empty probes, pause gate, idle cutoff and next cold start', async () => {
  const f = fixture()
  f.enableRecovery()
  let d = f.open()
  try {
    f.failures.home = 'provider-open-failed'
    f.probeFails = true
    d.receive(f.item('1', '未授权备用'), false)
    await d.pump()
    await until(() => !!f.recovery())
    const schedule: number[] = []
    for (const delay of [15, 30, 60, 120]) {
      const remaining = f.recovery()!.due - Date.now()
      assert.ok(remaining <= delay * 1000 && remaining > delay * 1000 - 1500)
      schedule.push(delay)
      await d.tick()
      assert.equal(f.probes.length, schedule.length - 1)
      d.transaction(q => { q.homeRecovery!.due = Date.now() - 1; return true })
      if (delay === 30) {
        await d.idle()
        d = f.open()
        const file = f.store.filePath('dispatcher-paused')
        fs.writeFileSync(file, '')
        await d.tick()
        assert.equal(f.probes.length, 1)
        fs.unlinkSync(file)
      }
      await d.tick()
      await until(() => f.probes.length === schedule.length && !f.recovery()?.probe)
    }
    console.log('recovery scheduled_s=' + schedule.join('/') + ' unique_probes=' + new Set(f.probes).size)
    assert.equal(new Set(f.probes).size, 4)
    assert.ok(!f.recovery())
    assert.equal(f.starts.length, 1)
    await d.tick()
    assert.equal(f.probes.length, 4)
    delete f.failures.home
    d.receive(f.item('2'), false)
    await d.pump()
    await until(() => !!f.row(1).mailId)
    assert.equal((await command(f.dir, claimArgs(f.dir, f.row(1)))).code, 0)
    assert.deepEqual(f.starts, ['home', 'home'])
  } finally { await f.cleanup(d) }
})

test('recovery: valid correlated empty reply only, no takeover reversal, next request returns to Home', async () => {
  const f = fixture()
  f.enableRecovery()
  let d = f.open()
  try {
    f.failures.home = 'provider-open-failed'
    d.receive(f.item(), false)
    await d.pump()
    await until(() => !!f.recovery())
    await d.pump()
    await until(() => !!f.row().dispatchId)
    const t = f.row()
    assert.equal((await command(f.dir, claimArgs(f.dir, t), t.identity)).code, 0)
    d.receive(f.item('next'), false)
    d.transaction(q => { q.homeRecovery!.due = Date.now() - 1; return true })
    await d.tick()
    await until(() => !!f.recovery()?.probe?.mailId)
    const probe = f.recovery()!.probe!
    const ok = { from_handle: 'bot:Entry', thread_id: probe.mailId, body: 'WX_READY ' + probe.nonce,
      payload: { botAnswer: { from: 'Entry' } } }
    f.mail.push({ ...ok, body: 'WX_READY stale' }, { ...ok, from_handle: 'bot:Other' },
      { ...ok, type: 'status', payload: null })
    await d.tick()
    await d.idle()
    assert.ok(f.recovery()?.down)
    d = f.open()
    f.mail.push(ok)
    await d.tick()
    await until(() => !f.recovery())
    assert.deepEqual(f.starts, ['home', 'codex'])
    assert.equal(f.row().status, 'fallback_started')
    assert.equal(f.row().identity, t.identity)
    assert.ok(!f.sent.length && f.probes.length === 1)
    delete f.failures.home
    const file = path.join(f.dir, 'answer')
    fs.writeFileSync(file, 'done', { mode: 0o600 })
    assert.equal((await command(f.dir, ['submit', ...argsFor(t), '--complete', '--text-file', file], t.identity)).code, 0)
    f.mail.push({ type: 'worker_done', from_handle: t.identity,
      payload: { dispatchId: t.dispatchId, taskId: t.workerTask, outcome: 'succeeded' } })
    await pause(1010)
    await d.tick()
    await until(() => f.row().status === 'answered')
    await d.pump()
    await until(() => !!f.row(1).mailId)
    assert.deepEqual(f.starts, ['home', 'codex', 'home'])
  } finally { await f.cleanup(d) }
})

async function probeInRun(issue = '') {
  const f = fixture()
  f.enableRecovery()
  const d = f.open()
  try {
    const now = Date.now() - 3000
    d.receive(f.item('origin'), false, now)
    d.transaction(q => {
      Object.assign(q.tasks[0], { status: 'answered', provider: 'codex', attempt: 2,
        sender, senderInstance: 'pinned', result: 'prior', claimedAt: now + 10, deliveredAt: now + 100,
        identity: 'structworker_codex', workerTask: 'task_codex', dispatchId: 'ctx_codex',
        runCreated: true, runId: 'run_fixture', orcaRetryReqId: 'launch' })
      q.homeRecovery = { down: true, due: Date.now() - 2, failures: 0 }
      return true
    })
    d.receive(f.item('next'), false)
    await d.tick()
    await until(() => !!f.recovery()?.probe?.mailId)
    const probe = f.recovery()!.probe!
    const before = JSON.stringify(d.tasks)
    const reads: string[] = []
    const run = d.opts.run
    const original = f.calls.find(a => a.includes('WX_PROBE'))!
    const runId = 'run_fixture'
    const reply = { id: 'msg_probe', type: 'status', from_handle: 'orca_session_id:' + home,
      to_handle: 'run:' + runId, run_id: runId, thread_id: probe.mailId, body: 'WX_READY ' + probe.nonce,
      payload: { requestId: probe.mailId, botAnswer: { from: 'Entry' } } }
    if (issue === 'stale') reply.body = 'WX_READY stale'
    if (issue === 'foreign') reply.from_handle = 'orca_session_id:other'
    if (issue === 'oldBinding') d.transaction(q => { q.homeRecovery!.probe!.senderInstance = 'other'; return true })
    d.opts.run = async (args, opts) => {
      const arg = (s: string) => args[args.indexOf(s) + 1]
      if (args[1] === 'inbox') {
        const address = arg('--terminal')
        reads.push(address)
        if (address === sender) return JSON.stringify({ messages: [] })
        if (issue === 'paused') fs.writeFileSync(f.store.filePath('dispatcher-paused'), '')
        if (issue === 'replaced') d.transaction(q => { q.homeRecovery!.probe!.nonce = 'new'; return true })
        if (issue === 'expired') d.transaction(q => { q.homeRecovery!.probe!.sentAt -= 13000; return true })
        return JSON.stringify({ messages: issue === 'duplicate' ? [reply, reply] : [reply] })
      }
      if (args[1] === 'run-current' || args[1] === 'run-show') return JSON.stringify({ run: {
        id: runId, coordinator_handle: sender, consumer_generation: 1, legacy: 0, created_at: '2026-12-26T03:55:00Z' } })
      if (args[1] === 'request-show') {
        const key = arg('--request'), creator = key === 'launch'
        return JSON.stringify({ state: 'completed', requestId: key,
          method: creator ? 'orchestration.workerStart' : 'orchestration.send',
          receipt: { mutation: { requestId: key }, ...(creator ? {
            runId, dispatchId: 'ctx_codex', taskId: 'task_codex', state: 'ready', run: { id: runId, created: issue !== 'unproven' }
          } : { message: { id: probe.mailId, type: 'question', delivery_contract: 'current_delivery',
            from_handle: sender, body: issue === 'forged' ? 'other' : original[original.indexOf('--body') + 1], payload: { botRequest: {} } } }) } })
      }
      if (args[1] === 'worker-show') {
        const info = JSON.parse(await run(args, opts)).result
        info.dispatch.status = 'completed'
        info.worker.state = 'succeeded'
        return JSON.stringify(info)
      }
      if (args[1] === 'chats') return JSON.stringify({ bot: 'Entry', chats: [
        { home: true, closed: false, id: home, homeOf: 'owner' }
      ] })
      return run(args, opts)
    }
    await d.tick()
    await d.idle()
    assert.equal(JSON.stringify(d.tasks), before, 'a probe must not change order state')
    assert.equal(f.sent.length, 0)
    assert.equal(f.starts.length, 0)
    assert.deepEqual(f.errors, [])
    return { reads, down: !!f.recovery()?.down }
  } finally { await f.cleanup(d) }
}

test('recovery: only a verified Run and current Home can confirm a live empty probe without changing orders', async () => {
  assert.deepEqual(await probeInRun(), { reads: [sender, 'run:run_fixture'], down: false })
  for (const issue of ['oldBinding', 'unproven', 'forged']) {
    assert.deepEqual(await probeInRun(issue), { reads: [sender], down: true }, issue)
  }
  for (const issue of ['stale', 'foreign', 'paused', 'replaced', 'expired', 'duplicate']) {
    assert.deepEqual(await probeInRun(issue), { reads: [sender, 'run:run_fixture'], down: true }, issue)
  }
})

test('recovery: warming is bounded to backup backlog, expired probe never reuses a nonce or credentials', async () => {
  const f = fixture()
  f.enableRecovery()
  const d = f.open()
  try {
    await d.tick()
    assert.equal(f.probes.length, 0)
    f.failures.home = 'provider_unavailable'
    d.receive(f.item(), false)
    await d.pump()
    await until(() => !!f.recovery())
    await d.pump()
    await until(() => !!f.row().dispatchId)
    const t = f.row()
    assert.equal((await command(f.dir, claimArgs(f.dir, t), t.identity)).code, 0)
    d.transaction(q => { delete q.homeRecovery; return true })
    await d.tick()
    assert.equal(f.probes.length, 0)
    d.receive(f.item('waiting'), false)
    d.update(f.row(1), row => { row.readyAt = Date.now() - 61000; return true })
    await d.tick()
    await until(() => !!f.recovery()?.probe?.mailId)
    assert.ok(!f.recovery()!.down)
    d.transaction(q => { q.homeRecovery!.probe!.sentAt -= 13000; return true })
    await d.tick()
    assert.ok(!f.recovery())
    await d.tick()
    assert.equal(f.probes.length, 1)
    assert.equal(f.row().identity, t.identity)
    assert.equal(f.row(1).status, 'received')
    assert.deepEqual(f.starts, ['home', 'codex'])
  } finally { await f.cleanup(d) }
})

const network = fileURLToPath(new URL('../scripts/network-read.mjs', import.meta.url))
const fakeNetwork = fileURLToPath(new URL('./fixtures/network.cjs', import.meta.url))

function networkFixture(dir: string, mode: string, target: string) {
  const folder = path.join(dir, '.config/orca-weixin')
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  const argv = [process.execPath, fakeNetwork]
  fs.writeFileSync(path.join(folder, 'network-read.json'), JSON.stringify({ netbird: argv, ikuai: argv }), { mode: 0o600 })
  fs.writeFileSync(path.join(dir, 'mode'), mode)
  return new Promise<{ code: number | null; status: string; elapsedMs: number; records?: number }>((resolve, reject) => {
    const child = spawn(process.execPath, [network, target], {
      env: { ...env(dir), TEST_SHOULD_NOT_PASS: 'fixture-private' }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    child.stdout.on('data', buf => { out += buf })
    child.stderr.on('data', buf => { err += buf })
    child.once('error', reject)
    child.once('close', code => {
      try {
        assert.ok(!err && !/fixture-private|disconnected|ENOTFOUND/.test(out))
        resolve({ code, ...JSON.parse(out) })
      } catch (error) { reject(error) }
    })
  })
}

test('isolation: DDNS failure, NetBird offline, successful filtered reads, rejected tool and unsafe config', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-network-'))
  try {
    for (const mode of ['ddns', 'offline', 'peers', 'wan']) {
      const target = mode === 'wan' ? 'ikuai' : 'netbird'
      const result = await networkFixture(root, mode, target)
      assert.equal(fs.readFileSync(path.join(root, 'called'), 'utf8'),
        target === 'ikuai' ? 'get_wan_status' : 'list_accessible_peers')
      fs.unlinkSync(path.join(root, 'called'))
      if (mode === 'ddns' || mode === 'offline') {
        assert.equal(result.code, 1)
        assert.equal(result.status, 'unavailable')
      } else {
        assert.equal(result.code, 0)
        assert.equal(result.records, 1)
      }
      console.log('network fixture=' + mode + ' status=' + result.status)
    }
    assert.equal((await networkFixture(root, 'wan', 'write')).status, 'invalid_request')
    fs.chmodSync(path.join(root, '.config/orca-weixin/network-read.json'), 0o644)
    assert.equal((await networkFixture(root, 'wan', 'ikuai')).status, 'config_rejected')
    assert.ok(!fs.existsSync(path.join(root, 'called')))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('isolation: hanging MCP killed at 8s while a cold Home claims and answers through the bridge', async () => {
  const f = fixture()
  f.enableRecovery()
  const d = f.open()
  try {
    const hung = networkFixture(f.dir, 'hang', 'ikuai')
    const pid = path.join(f.dir, 'pid')
    await until(() => fs.existsSync(pid))
    const started = Date.now()
    d.receive(f.item(), false)
    await d.pump()
    await until(() => !!f.row().mailId)
    const t = f.row()
    assert.equal((await command(f.dir, claimArgs(f.dir, t))).code, 0)
    const file = path.join(f.dir, 'reply')
    fs.writeFileSync(file, 'cold reply', { mode: 0o600 })
    assert.equal((await command(f.dir, ['submit', ...argsFor(t), '--complete', '--text-file', file])).code, 0)
    await d.tick()
    await until(() => !!f.row().deliveredAt)
    const elapsed = Date.now() - started
    assert.ok(elapsed < 5000)
    assert.deepEqual(f.sent, ['【#1】\ncold reply'])
    const result = await hung
    assert.equal(result.code, 1)
    assert.equal(result.status, 'timeout')
    assert.ok(result.elapsedMs >= 7900 && result.elapsedMs < 9500)
    assert.throws(() => process.kill(Number(fs.readFileSync(pid, 'utf8')), 0), /ESRCH/)
    console.log('network hang_timeout_ms=' + result.elapsedMs + ' isolated_home_reply_ms=' + elapsed)
    assert.equal(f.probes.length, 0)
  } finally { await f.cleanup(d) }
})

test('claim: confirmed receipt only repairs mailbox correlation, late launch rejection after pickup holds ownership', async () => {
  const f = fixture(), d = f.open()
  try {
    f.failures.home = 'unknown'
    f.proof = 'confirmed'
    d.receive(f.item(), false)
    await d.pump()
    await until(() => f.row().mailId === 'confirmed')
    const t = f.row()
    assert.ok(!t.uncertain)
    assert.equal((await command(f.dir, claimArgs(f.dir, t))).code, 0)
    f.mail.push({ type: 'status', from_handle: 'bot:Entry', thread_id: t.mailId, payload: { errorCode: 'provider-open-failed' } })
    await d.tick()
    await until(() => f.row().status === 'verify')
    await d.pump()
    assert.deepEqual(f.starts, ['home'])
    assert.equal(f.row().identity, home)
    assert.ok(!f.row().revoked)
  } finally { await f.cleanup(d) }
})

test('claim: failed worker-show before claim, degraded Home bypass only with explicit fallback authorization', async () => {
  const f = fixture()
  f.enableRecovery()
  const d = f.open()
  try {
    f.failures.home = 'provider_unavailable'
    f.failedWorker = 'codex'
    d.receive({ ...f.item('quote'), hasQuote: true }, false)
    await d.pump()
    await until(() => !!f.recovery())
    assert.equal(f.row().status, 'failed')
    d.receive(f.item('1', '普通消息'), false)
    d.receive(f.item('2'), false)
    await d.pump()
    await until(() => f.row(1).status === 'failed')
    await d.pump()
    await until(() => f.row(2).provider === 'codex')
    await d.pump()
    await until(() => f.row(2).provider === 'antigravity')
    await d.pump()
    await until(() => !!f.row(2).dispatchId)
    const t = f.row(2)
    assert.deepEqual(f.starts, ['home', 'codex', 'antigravity'])
    assert.equal(t.revoked?.length, 1)
    assert.equal(t.revoked?.[0].provider, 'codex')
    assert.equal((await command(f.dir, claimArgs(f.dir, t), t.identity)).code, 0)
  } finally { await f.cleanup(d) }
})
