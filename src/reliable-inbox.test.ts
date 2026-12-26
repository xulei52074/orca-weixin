import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, assert } from 'orca/testing'
import { WeixinBridgeService } from './bridge'
import { Dispatcher } from './dispatcher'
import { ReliableInbox, type Request } from './reliable-inbox'
import { StateStore } from './state'

const owner = 'fixture-owner'
const account = { accountId: 'fixture', ownerUserId: owner, botToken: 'fixture', baseUrl: 'https://example.invalid',
  cdnBaseUrl: '', savedAt: '' }
const config = { entryBot: 'Entry', terminalHandle: 'term_bridge',
  dispatcher: { enabled: true, reliableInbox: true, ownerUserId: owner } }
const terminal = { title: 'WeChat Bridge', connected: true, handle: config.terminalHandle }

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
