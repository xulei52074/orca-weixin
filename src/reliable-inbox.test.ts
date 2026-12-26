import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, assert } from 'orca/testing'
import { WeixinBridgeService } from './bridge'
import { Dispatcher } from './dispatcher'
import { ReliableInbox, type Request } from './reliable-inbox'
import { sendTextWithLedger } from './send'
import { StateStore } from './state'

const owner = 'fixture-owner'
const account = { accountId: 'fixture', ownerUserId: owner, botToken: 'fixture', baseUrl: 'https://example.invalid',
  cdnBaseUrl: '', savedAt: '' }
const config = { entryBot: 'Entry', terminalHandle: 'term_bridge',
  dispatcher: { enabled: true, reliableInbox: true, ownerUserId: owner, senderIncarnationId: 'pinned' } }
const terminal = { title: 'WeChat Bridge', connected: true, handle: config.terminalHandle,
  incarnationId: 'pinned', verdict: 'live', worktreeId: 'fixture' }

async function until(ok: () => boolean, timeout = 3000) {
  const end = Date.now() + timeout
  while (!ok()) {
    if (Date.now() > end) throw new Error('fixture timeout')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
function msg(id: string, text: string, from = owner) {
  return { message_id: id, message_type: 1, from_user_id: from, context_token: 'private-context',
    item_list: [{ type: 1, text_item: { text } }] }
}

function senderFixture(probe: (n: number) => object, send = async (_text: string, _key: string) => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-sender-'))
  const store = new StateStore(dir)
  store.saveAccount(account)
  store.saveConfig(config)
  const checks: string[][] = [], launches: string[][] = [], logs: string[] = []
  const open = () => Dispatcher.open(store, account, {
    check: () => '', log: event => logs.push(event), send,
    async run(args) {
      if (args[0] === 'terminal') return JSON.stringify({ result: probe(checks.push(args)) })
      if (args[0] === 'agent') return JSON.stringify({ agents: [] })
      if (args[1] === 'inbox') return JSON.stringify({ messages: [] })
      launches.push(args)
      return JSON.stringify({ messageId: 'mail' })
    }
  }) as ReliableInbox
  let d = open()
  d.receive({ msgId: 'msg', createdAt: 1, text: 'test', downloaded: [], failedMedia: [], quoteSummary: '' },
    false, Date.now() - 5000)
  return {
    store, checks, launches, logs, get inbox() { return d }, row: () => d.tasks[0] as Request,
    async restart() { await d.idle(); d = open() },
    async cleanup() { await d.idle(); fs.rmSync(dir, { recursive: true, force: true }) }
  }
}

const sessionMail = {
  id: 'answer', type: 'status', from_handle: 'orca_session_id:stage-home', to_handle: terminal.handle,
  thread_id: 'mail', payload: { requestId: 'mail', botAnswer: { from: 'Entry' } }
}
const openHome = { id: 'stage-home', home: true, closed: false, homeOf: 'owner' }

test('reliable: real session-addressed Home answer needs the current owner, exact envelope and WX_FINAL marker', async () => {
  const delivered: string[] = []
  const f = senderFixture(() => ({ terminals: [terminal] }), async text => { delivered.push(text) })
  const mail: any[] = []
  let reads = 0
  const bind = () => {
    f.inbox.opts.run = async args => {
      if (args[1] === 'inbox') return JSON.stringify({ messages: mail })
      assert.deepEqual(args, ['bot', 'chats', '--bot', 'Entry', '--environment', 'local', '--json'])
      reads++
      return JSON.stringify({ result: { bot: 'Entry', chats: [openHome] } })
    }
  }
  try {
    await f.inbox.pump()
    await until(() => f.row().status === 'started')
    f.inbox.update(f.row(), row => { row.receivedAt = Date.now(); return true })
    const body = 'WX_FINAL ' + f.row().requestId + '\naccepted'
    mail.push({ ...sessionMail, body: 'WX_FINAL wrong\nforged' },
      { ...sessionMail, from_handle: 'orca_session_id:other', body })
    bind()
    await f.inbox.tick()
    await f.restart()
    assert.equal(f.row().status, 'started')
    assert.equal(f.row().result, undefined)
    assert.deepEqual(delivered, [])
    mail.push({ ...sessionMail, payload: JSON.stringify(sessionMail.payload), body })
    bind()
    await f.inbox.tick()
    await until(() => f.row().status === 'answered')
    await f.inbox.tick()
    await until(() => !!f.row().deliveredAt)
    assert.deepEqual(delivered, ['【#1】\naccepted'])
    assert.equal(reads, 2)
  } finally { await f.cleanup() }
})

test('reliable: session format rejects stale, ambiguous, unowned or unverified Home data on every poll', async () => {
  const f = senderFixture(() => ({ terminals: [terminal] }))
  try {
    const reply = () => f.inbox.homeReplies([sessionMail], 'mail')
    let data: any = { bot: 'Entry', chats: [openHome] }
    f.inbox.opts.run = async () => JSON.stringify(data)
    assert.deepEqual(await reply(), [sessionMail])
    for (const chats of [[], [openHome, { ...openHome, id: 'other' }], [openHome, openHome],
      [{ ...openHome, closed: true }], [{ ...openHome, closed: undefined }], [{ ...openHome, home: false }],
      [{ ...openHome, homeOf: 'other' }], [{ ...openHome, homeOf: undefined }], [{ ...openHome, id: '' }],
      [{ ...openHome, id: 'new-home' }]]) {
      data = { bot: 'Entry', chats }
      assert.deepEqual(await reply(), [])
    }
    for (const extra of [{ bot: 'Other' }, { bot: undefined }, { truncated: true }]) {
      data = { bot: 'Entry', chats: [openHome], ...extra }
      assert.deepEqual(await reply(), [])
    }
    f.inbox.opts.run = async () => { throw new Error('timeout') }
    assert.deepEqual(await reply(), [])
    assert.ok(f.logs.includes('homeIdentity'))
    f.store.saveConfig({ ...config, dispatcher: { ...config.dispatcher, homeSessionId: 'pinned' } })
    await f.restart()
    f.inbox.opts.run = async () => JSON.stringify({ bot: 'Entry', chats: [openHome] })
    assert.deepEqual(await reply(), [])
    f.store.saveConfig({ ...config, dispatcher: { ...config.dispatcher, homeSessionId: 'stage-home' } })
    assert.deepEqual(await reply(), [])
    await f.restart()
    f.inbox.opts.run = async () => JSON.stringify({ bot: 'Entry', chats: [openHome] })
    assert.deepEqual(await reply(), [sessionMail])
  } finally { await f.cleanup() }
})

test('reliable: session replies require both IDs, botAnswer and recipient, legacy bot and omitted sources remain valid', async () => {
  const f = senderFixture(() => ({ terminals: [terminal] }))
  try {
    const p = sessionMail.payload
    f.inbox.opts.run = async () => JSON.stringify({ bot: 'Entry', chats: [openHome] })
    const forged = [
      { from_handle: 'orca_session_id:' }, { from_handle: 'orca_session_id:stage-home-extra' }, { from_handle: 'bot:Other' },
      { to_handle: undefined }, { to_handle: 'term_other' }, { thread_id: 'other' }, { thread_id: undefined },
      { id: 'mail' }, { payload: null }, { payload: '{' }, { payload: { ...p, botRequest: {} } },
      { payload: { ...p, requestId: 'other' } }, { payload: { botAnswer: p.botAnswer } },
      { payload: { requestId: 'mail' } }, { payload: { ...p, botAnswer: { from: 'Other' } } }
    ].map(patch => ({ ...sessionMail, ...patch }))
    assert.deepEqual(await f.inbox.homeReplies(forged, 'mail'), [])
    const legacy = [{ ...sessionMail, from_handle: 'bot:Entry' }, { ...sessionMail, from_handle: undefined }]
    let reads = 0
    f.inbox.opts.run = async () => { reads++; throw new Error('legacy') }
    assert.deepEqual(await f.inbox.homeReplies(legacy, 'mail'), legacy)
    assert.equal(reads, 0)
  } finally { await f.cleanup() }
})

test('reliable: sender timeout backs off across restart, rechecks the pinned shell and launches only once', async () => {
  const f = senderFixture(n => {
    if (n === 1) throw new Error('orca_unknown')
    return { terminals: [terminal] }
  })
  try {
    await f.inbox.pump()
    await f.restart()
    assert.equal(f.row().status, 'received')
    assert.equal(f.row().attempt, 0)
    await f.inbox.pump()
    assert.equal(f.checks.length, 1)
    await until(() => Date.now() >= f.row().senderRetry!.at)
    await Promise.all([f.inbox.pump(), f.inbox.pump()])
    await until(() => f.row().status === 'started')
    assert.equal(f.checks.length, 2)
    assert.equal(f.launches.length, 1)
    assert.equal(f.launches[0][f.launches[0].indexOf('--from') + 1], terminal.handle)
    assert.equal(f.row().attempt, 1)
    assert.equal(f.row().senderRetry, undefined)
  } finally { await f.cleanup() }
})

test('reliable: repeated sender timeouts exhaust the persisted budget without dispatching', async () => {
  const f = senderFixture(() => { throw new Error('timeout') })
  try {
    for (const delay of [500, 1500]) {
      const start = Date.now()
      await f.inbox.pump()
      await f.restart()
      assert.equal(f.row().status, 'received')
      assert.ok(f.row().senderRetry!.at >= start + delay)
      f.inbox.update(f.row(), row => { row.senderRetry!.at = Date.now(); return true })
    }
    await f.inbox.pump()
    await until(() => f.row().status === 'failed')
    await f.inbox.pump()
    assert.equal(f.checks.length, 3)
    assert.equal(f.launches.length, 0)
    assert.equal(f.row().attempt, 0)
  } finally { await f.cleanup() }
})

test('reliable: truncated terminal list cannot authorize a visible match, retries a complete list', async () => {
  const f = senderFixture(n => ({ terminals: [terminal], truncated: n === 1 }))
  try {
    await f.inbox.pump()
    await f.restart()
    assert.equal(f.row().status, 'received')
    assert.equal(f.launches.length, 0)
    assert.ok(f.logs.includes('senderListTruncated'))
    assert.ok(f.checks[0].includes('--limit') && Number(f.checks[0][f.checks[0].indexOf('--limit') + 1]) >= 500)
    f.inbox.update(f.row(), row => { row.senderRetry!.at = Date.now(); return true })
    await f.inbox.pump()
    await until(() => f.row().status === 'started')
    assert.equal(f.checks.length, 2)
    assert.equal(f.launches.length, 1)
  } finally { await f.cleanup() }
})

test('reliable: missing, reused or occupied sender fails immediately, no alternate shell', async () => {
  for (const bad of [[], [{ ...terminal, incarnationId: 'changed' }], [{ ...terminal, taskId: 'active' }]]) {
    const f = senderFixture(() => ({ terminals: [...bad, { ...terminal, handle: 'term_other' }] }))
    try {
      await f.inbox.pump()
      await f.restart()
      assert.equal(f.row().status, 'failed')
      assert.equal(f.row().senderRetry, undefined)
      assert.equal(f.checks.length, 1)
      assert.equal(f.launches.length, 0)
    } finally { await f.cleanup() }
  }
})

test('reliable: ack fails across attempt 0 to 1, persists backoff and reuses a single ledger intent', async () => {
  let fail!: () => void
  const pending = new Promise<void>(resolve => { fail = resolve })
  const ids: string[] = []
  const keys: string[] = []
  const f = senderFixture(() => ({ terminals: [terminal] }), async (text, key) => {
    keys.push(key)
    await sendTextWithLedger({
      store: f.store, baseUrl: account.baseUrl, token: account.botToken, to: owner, text, key,
      async fetchFn(_url, init) {
        ids.push(JSON.parse(String(init?.body)).msg.client_id)
        if (ids.length === 1) { await pending; throw new Error('offline') }
        return Response.json({ ret: 0 })
      }
    })
  })
  try {
    const key = 'ack:' + f.row().requestId
    await f.inbox.tick()
    await until(() => ids.length === 1)
    assert.equal(f.row().attempt, 0)
    await f.inbox.pump()
    await until(() => f.row().attempt === 1 && f.row().status === 'started')
    const failedAt = Date.now()
    fail()
    await f.restart()
    assert.ok(f.row().ackRetryAt! >= failedAt + 3000)
    assert.equal(f.store.loadSendLedger()[key].status, 'intent')
    await f.inbox.tick()
    await f.restart()
    assert.deepEqual(keys, [key])
    f.inbox.update(f.row(), row => { row.ackRetryAt = 0; return true })
    await f.inbox.tick()
    await f.restart()
    assert.ok(f.row().ackAt)
    assert.equal(f.store.loadSendLedger()[key].status, 'sent')
    // A restart after recording 'sent' but before saving ackAt cannot resend.
    f.inbox.update(f.row(), row => { delete row.ackAt; return true })
    await f.inbox.tick()
    await f.restart()
    assert.ok(f.row().ackAt)
    assert.deepEqual(keys, [key, key, key])
    assert.equal(ids.length, 2)
    assert.ok(ids[0] && ids[0] === ids[1])
  } finally { fail(); await f.cleanup() }
})

test('reliable: persisted before cursor, deduped, real 5s budget despite stalled Home, restart, status then verified final', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-reliable-'))
  const store = new StateStore(root)
  store.saveAccount(account)
  store.saveConfig(config)
  const tasks = (): Request[] => store.readJson<any>('dispatch-queue.json', {}).tasks ?? []
  let release!: () => void
  const stalled = new Promise<void>(resolve => { release = resolve })
  const messages = [msg('one', 'private-body'), msg('one', 'private-body'), msg('two', '/状态 1', 'stranger')]
  const sent: { text: string; at: number }[] = []
  const mail: any[] = []
  let issued = 0, cursorAfterQueue = false
  function create() {
    const bridge = new WeixinBridgeService({ stateDir: root, resourceCheck: () => '',
      async runOrcaAsync(args) {
        if (args[0] === 'agent') return JSON.stringify({ agents: [] })
        if (args[1] === 'list' && args[0] === 'terminal') return JSON.stringify({ terminals: [terminal] })
        if (args[1] === 'send') {
          assert.ok(!args.includes('--chat') && args.includes('term_bridge'))
          assert.ok(!fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8').includes(' send --req'))
          issued++
          await stalled
          return JSON.stringify({ result: { messageId: 'mail-1' } })
        }
        if (args[1] === 'inbox') {
          assert.equal(args[args.indexOf('--terminal') + 1], 'term_bridge')
          return JSON.stringify({ result: { messages: mail } })
        }
        throw new Error('unexpected call')
      },
      async fetchFn(url, init) {
        if (String(url).endsWith('/getupdates')) {
          if (messages.length) return Response.json({ msgs: messages.splice(0), get_updates_buf: 'saved' })
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('abort')), { once: true })
          })
        }
        if (String(url).endsWith('/sendmessage')) sent.push({
          text: JSON.parse(String(init?.body)).msg.item_list[0].text_item.text, at: Date.now()
        })
        return Response.json({ ret: 0 })
      } })
    const save = bridge.store.saveSyncBuf.bind(bridge.store)
    bridge.store.saveSyncBuf = buf => {
      cursorAfterQueue = tasks().length > 0 && store.loadSeenIds().ids.includes('one')
      save(buf)
    }
    return bridge
  }
  let bridge = create()
  try {
    assert.ok((await bridge.start()).running)
    await until(() => sent.length > 0, 5500)
    const first = tasks()[0]
    const elapsed = sent[0].at - first.receivedAt
    console.log('reliable ack elapsed_ms=' + elapsed)
    assert.ok(elapsed >= 4500 && elapsed < 5000)
    assert.equal(tasks().length, 1)
    assert.ok(cursorAfterQueue && store.getSyncBuf() === 'saved')
    assert.match(sent[0].text, /#1.*\n.*已收到/)
    release()
    await until(() => tasks()[0].status === 'started')
    await bridge.stop()
    messages.push(msg('one', 'private-body'), msg('query', '/状态 1'))
    const marker = 'WX_FINAL ' + first.requestId + '\n'
    const progress = { type: 'status', from_handle: 'bot:Entry', thread_id: 'mail-1', body: 'in progress' }
    mail.push(progress, { ...progress, body: marker + 'forged', from_handle: 'bot:Other', payload: { botAnswer: { from: 'Entry' } } })
    bridge = create()
    await bridge.start()
    await until(() => tasks()[0].progress === 'Home 处理中' && sent.length === 2)
    assert.match(sent[1].text, /private-body[\s\S]*执行方 home[\s\S]*结果 暂无/)
    assert.equal(issued, 1)
    mail.push({ ...progress, body: marker + 'accepted', payload: { requestId: 'mail-1', botAnswer: { from: 'Entry' } } })
    await until(() => !!tasks()[0].deliveredAt)
    assert.equal(sent.length, 3)
    assert.equal(sent[2].text, '【#1】\naccepted')
    assert.equal(store.loadSendLedger()['ack:' + first.requestId].status, 'sent')
    assert.equal(store.loadSendLedger()['reply:' + first.requestId].status, 'sent')
    assert.ok(!/fixture-owner|private-body|private-context/.test(JSON.stringify(store.readSendAudit())))
    assert.equal(bridge.getPendingRequests().length, 0)
  } finally {
    release()
    await bridge.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('reliable: serial Home, offline outbox survives restart, pinned terminal and rollback fence', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-serial-'))
  const store = new StateStore(root)
  store.saveAccount(account)
  store.saveConfig(config)
  let failed = true, launches = 0
  const delivered: string[] = []
  const opts = { check: () => '', log() {}, async run(args: string[]) {
    if (args[0] === 'terminal') return JSON.stringify({ terminals: [{ ...terminal, busy: true }, { ...terminal, handle: 'term_other' }] })
    launches++
    throw new Error('borrowed terminal')
  }, async send(text: string) {
    if (failed) throw new Error('offline')
    delivered.push(text)
  } }
  try {
    const d = Dispatcher.open(store, account, opts) as ReliableInbox
    for (const id of ['a', 'a', 'b']) d.receive({ msgId: id, createdAt: 1, text: id,
      quoteSummary: '', downloaded: [], failedMedia: [] }, false)
    await d.pump()
    await until(() => d.tasks[0].status === 'failed')
    await d.tick()
    await d.idle()
    assert.equal(d.tasks[1].status, 'received')
    assert.equal(d.tasks.length, 2)
    assert.ok(d.tasks[0].retryAt)
    store.saveConfig({ dispatcher: { enabled: false } })
    assert.throws(() => Dispatcher.open(store, account, opts), /未排空/)
    store.saveConfig(config)
    failed = false
    const reopened = Dispatcher.open(store, account, opts) as ReliableInbox
    reopened.transaction(q => { q.tasks[0].retryAt = 0; return true })
    await reopened.tick()
    await reopened.idle()
    assert.equal(delivered.length, 1)
    assert.equal(launches, 0)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('reliable: completed legacy queue migrates in place, pending/corrupt legacy state blocks, replay survives history pruning', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-migration-'))
  const store = new StateStore(dir)
  const opts = { check: () => '', log() {}, async run() { throw new Error('no launch') }, async send() {} }
  const make = (id: string) => ({ msgId: id, text: '/状态 9', downloaded: [], failedMedia: [], quoteSummary: '', createdAt: 1 })
  try {
    store.saveAccount(account)
    store.saveConfig(config)
    const legacy = { version: 1, account: account.accountId, owner, revision: 7, sequence: 9,
      pauseUntil: 0, pauseReason: '', quotaErrors: 0, tasks: [{ id: 9, bot: 'Entry', status: 'running',
        readyAt: 1, prefix: '#9', items: [make('legacy')], requestId: 'old' }] }
    const open = () => Dispatcher.open(store, account, opts) as ReliableInbox
    store.writeJsonSecure('dispatch-queue.json', legacy)
    assert.throws(open, /旧调度队列/)
    Object.assign(legacy.tasks[0], { status: 'answered', deliveredAt: 2 })
    store.writeJsonSecure('dispatch-queue.json', legacy)
    fs.writeFileSync(store.filePath('pending-reqs.json'), '{')
    assert.throws(open, err => err instanceof SyntaxError)
    store.writeJsonSecure('pending-reqs.json', { old: { createdAt: 1 } })
    assert.throws(open, /旧 pending/)
    store.writeJsonSecure('pending-reqs.json', {})
    const d = open()
    for (let i = 0; i < 52; i++) d.receive(make('local' + i), false)
    assert.equal(d.tasks[1].id, 10)
    await d.tick()
    await d.idle()
    assert.equal(d.tasks.length, 50)
    const restored = open()
    restored.receive(make('local0'), false)
    assert.equal(restored.tasks.length, 50)
    assert.equal(restored.activeCount, 0)
    assert.equal(restored.tasks.at(-1)!.id, 61)
    await restored.idle()
    store.saveConfig({ dispatcher: { enabled: false } })
    assert.equal(Dispatcher.open(store, account, opts), null)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('reliable: failed queue write and failed seen write both retain cursor, replay creates one order', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-cursor-'))
  const store = new StateStore(dir)
  store.saveConfig(config)
  store.saveAccount(account)
  store.saveSyncBuf('old')
  const cursors: string[] = []
  const replies: string[] = []
  let failQueue = true, failSeen = true
  const bridge = new WeixinBridgeService({ stateDir: dir, resourceCheck: () => '',
    pollRetryBaseDelayMs: 10, pollRetryMaxDelayMs: 10,
    async runOrcaAsync() { throw new Error('local only') },
    async fetchFn(url, init) {
      if (String(url).endsWith('/getupdates')) {
        if (cursors.length < 3) {
          cursors.push(JSON.parse(String(init?.body)).get_updates_buf)
          return Response.json({ msgs: [msg('one', '/状态 7')], get_updates_buf: 'new' })
        }
        return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('abort'))))
      }
      if (String(url).endsWith('/sendmessage')) replies.push(JSON.parse(String(init?.body)).msg.client_id)
      return Response.json({ ret: 0 })
    } })
  const write = bridge.store.writeJsonSecure.bind(bridge.store)
  bridge.store.writeJsonSecure = (file, value) => {
    if (failQueue && file === 'dispatch-queue.json' && cursors.length) {
      failQueue = false
      throw new Error('fixture queue failure')
    }
    if (failSeen && file === 'seen-ids.json') {
      failSeen = false
      throw new Error('fixture seen failure')
    }
    write(file, value)
  }
  try {
    await bridge.start()
    await until(() => store.getSyncBuf() === 'new' && replies.length > 0)
    assert.ok(!failQueue && !failSeen)
    assert.deepEqual(cursors, ['old', 'old', 'old'])
    assert.deepEqual(store.loadSeenIds().ids, ['one'])
    assert.equal(store.readJson<any>('dispatch-queue.json', {}).sequence, 1)
    assert.equal(replies.length, 1)
  } finally {
    await bridge.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
