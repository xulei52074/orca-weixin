import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { Dispatcher } from './dispatcher'
import { WeixinBridgeService, type WeixinBridgeOptions } from './bridge'
import { MessageItemType, encryptAesEcb, type FetchLike } from './ilink'
import type { AccountRecord } from './state'

function withUnsetTerminalHandle<T>(fn: () => Promise<T> | T): Promise<T> | T {
  const prev = process.env.ORCA_TERMINAL_HANDLE
  delete process.env.ORCA_TERMINAL_HANDLE
  const restore = () => {
    if (prev !== undefined) process.env.ORCA_TERMINAL_HANDLE = prev
    else delete process.env.ORCA_TERMINAL_HANDLE
  }
  try {
    const result = fn()
    if (result && typeof (result as Promise<T>).finally === 'function') {
      return (result as Promise<T>).finally(restore)
    }
    restore()
    return result
  } catch (err) {
    restore()
    throw err
  }
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

async function waitUntil(cond: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!cond()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function hangUntilAbort(init?: RequestInit): Promise<Response> {
  return new Promise<Response>((_, reject) => {
    const sig = init?.signal
    if (sig?.aborted) {
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      return
    }
    sig?.addEventListener(
      'abort',
      () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
      { once: true }
    )
  })
}

interface OrcaMockOptions {
  prompts: string[]
  sendSeq: { n: number }
  inbox?: () => Record<string, unknown>[]
  calls?: string[][]
  bots?: Array<{ id: string; name: string; agent: string }>
}

function makeRunOrca(opts: OrcaMockOptions): WeixinBridgeOptions['runOrca'] {
  return (args: string[]) => {
    opts.calls?.push(args)
    if (args[0] === 'bot' && args[1] === 'list') {
      return JSON.stringify({
        result: {
          bots: opts.bots ?? [
            { id: 'b1', name: 'Entry', agent: 'antigravity' },
            { id: 'b2', name: 'Codex', agent: 'codex' }
          ]
        }
      })
    }
    if (args[0] === 'terminal' && args[1] === 'list') {
      return JSON.stringify({
        result: { terminals: [{ handle: 'term_bridge', title: 'WeChat Bridge', connected: true }] }
      })
    }
    if (args[0] === 'bot' && args[1] === 'chats') {
      return JSON.stringify({ result: { chats: [] } })
    }
    if (args[0] === 'orchestration' && args[1] === 'send') {
      const idx = args.indexOf('--body-file')
      if (idx !== -1 && args[idx + 1]) {
        opts.prompts.push(fs.readFileSync(args[idx + 1], 'utf-8'))
      }
      opts.sendSeq.n += 1
      return JSON.stringify({ result: { messageId: `msg_req_${opts.sendSeq.n}` } })
    }
    if (args[0] === 'orchestration' && args[1] === 'inbox') {
      return JSON.stringify({ result: { messages: opts.inbox?.() ?? [] } })
    }
    throw new Error(`Unexpected orca command: ${args.join(' ')}`)
  }
}

function saveBoundAccount(bridge: WeixinBridgeService): AccountRecord {
  const account: AccountRecord = {
    accountId: 'acc-hardening',
    botToken: 'tok-hardening',
    ownerUserId: 'owner',
    baseUrl: 'https://example.invalid',
    cdnBaseUrl: 'https://cdn.test',
    savedAt: new Date().toISOString()
  }
  bridge.store.saveAccount(account)
  bridge.store.saveConfig({ routingMode: 'unified', entryBot: 'Entry', defaultBot: 'Entry' })
  return account
}

test('persistent seen-ids dedupe prevents redispatched messages after restart', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = tempDir('weixin-hardening-dedupe-')
    const prompts: string[] = []
    const sendSeq = { n: 0 }
    const msg = {
      message_id: 'dup-1',
      from_user_id: 'owner',
      message_type: 1,
      context_token: 'ctx',
      item_list: [{ type: MessageItemType.TEXT, text_item: { text: '只派发一次' } }]
    }
    let bridge1Polls = 0
    const bridge1 = new WeixinBridgeService({
      stateDir: root,
      coalesceWindowMs: 0,
      runOrca: makeRunOrca({ prompts, sendSeq }),
      async fetchFn(url) {
        if (String(url).endsWith('/getupdates')) {
          bridge1Polls += 1
          return Response.json({ msgs: bridge1Polls === 1 ? [msg] : [] })
        }
        return Response.json({ ret: 0, message_id: 'srv-1' })
      }
    })
    let bridge2: WeixinBridgeService | null = null
    try {
      saveBoundAccount(bridge1)
      await bridge1.start()
      await waitUntil(() => prompts.length === 1, 1500, 'first dispatch')
      await waitUntil(() => bridge1.store.loadSeenIds().ids.includes('dup-1'), 1000, 'seen id persisted')
      await bridge1.dispose()

      const seenPath = path.join(root, 'seen-ids.json')
      assert.equal(fs.statSync(seenPath).mode & 0o777, 0o600)
      assert.deepEqual(JSON.parse(fs.readFileSync(seenPath, 'utf-8')), ['dup-1'])

      // Restart against the same state dir; the server redelivers dup-1.
      bridge2 = new WeixinBridgeService({
        stateDir: root,
        coalesceWindowMs: 0,
        runOrca: makeRunOrca({ prompts, sendSeq }),
        async fetchFn(url) {
          if (String(url).endsWith('/getupdates')) {
            return Response.json({ msgs: [msg] })
          }
          return Response.json({ ret: 0, message_id: 'srv-2' })
        }
      })
      await bridge2.start()
      await new Promise((resolve) => setTimeout(resolve, 180))
      assert.equal(prompts.length, 1, 'redelivered message after restart must not be dispatched again')
    } finally {
      await bridge1.dispose()
      if (bridge2) await bridge2.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('burst coalescing merges mixed messages and attachments into one dispatch, preserves quotes, and keeps typing alive', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = tempDir('weixin-hardening-coalesce-')
    const prompts: string[] = []
    const sendSeq = { n: 0 }
    const typingCalls: Array<{ ts: number; body: Record<string, any> }> = []
    const key = crypto.randomBytes(16)
    const keyHex = key.toString('hex')
    const keyB64 = Buffer.from(keyHex, 'utf-8').toString('base64')
    const imgPlain = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
    const filePlain = Buffer.from('pdf-content')
    const imgCipher = encryptAesEcb(imgPlain, key)
    const fileCipher = encryptAesEcb(filePlain, key)
    let polls = 0
    const bridge = new WeixinBridgeService({
      stateDir: root,
      coalesceWindowMs: 80,
      runOrca: makeRunOrca({ prompts, sendSeq }),
      async fetchFn(url, init) {
        const u = String(url)
        if (u.endsWith('/getupdates')) {
          if (polls++ === 0) {
            return Response.json({
              msgs: [
                {
                  message_id: 'c1',
                  from_user_id: 'owner',
                  message_type: 1,
                  context_token: 'ctx-c1',
                  create_time_ms: Date.now(),
                  item_list: [{ type: MessageItemType.TEXT, text_item: { text: '第一条' } }]
                },
                {
                  message_id: 'c2',
                  from_user_id: 'owner',
                  message_type: 1,
                  context_token: 'ctx-c2',
                  create_time_ms: Date.now(),
                  item_list: [
                    {
                      type: MessageItemType.TEXT,
                      text_item: { text: '第二条' },
                      ref_msg: {
                        title: '老标题',
                        message_item: { text_item: { text: '被引用的内容' } }
                      }
                    }
                  ]
                },
                {
                  message_id: 'c3',
                  from_user_id: 'owner',
                  message_type: 1,
                  context_token: 'ctx-c3',
                  item_list: [
                    {
                      type: MessageItemType.IMAGE,
                      image_item: { media: { full_url: 'https://cdn.test/coalesce-img', aes_key: keyB64 } }
                    }
                  ]
                },
                {
                  message_id: 'c4',
                  from_user_id: 'owner',
                  message_type: 1,
                  context_token: 'ctx-c4',
                  item_list: [
                    {
                      type: MessageItemType.FILE,
                      file_item: {
                        file_name: '报告.pdf',
                        media: { full_url: 'https://cdn.test/coalesce-file', aes_key: keyB64 }
                      }
                    }
                  ]
                }
              ]
            })
          }
          return await hangUntilAbort(init)
        }
        if (u.endsWith('/getconfig')) return Response.json({ typing_ticket: 'ticket-1' })
        if (u.endsWith('/sendtyping')) {
          typingCalls.push({ ts: Date.now(), body: JSON.parse(String(init?.body ?? '{}')) })
          return Response.json({ ret: 0 })
        }
        if (u === 'https://cdn.test/coalesce-img') {
          return new Response(new Uint8Array(imgCipher), { status: 200 })
        }
        if (u === 'https://cdn.test/coalesce-file') {
          return new Response(new Uint8Array(fileCipher), { status: 200 })
        }
        if (u.endsWith('/sendmessage')) {
          return Response.json({ ret: 0, message_id: 'srv-reply' })
        }
        return Response.json({ ret: 0 })
      }
    })
    try {
      saveBoundAccount(bridge)
      await bridge.start()
      await waitUntil(() => prompts.length === 1, 1500, 'coalesced dispatch')
      const dispatchAt = Date.now()
      await new Promise((resolve) => setTimeout(resolve, 150))
      assert.equal(prompts.length, 1, 'burst must collapse into exactly one Orca dispatch')
      const prompt = prompts[0]
      assert.ok(prompt.includes('第一条\n第二条'))
      assert.ok(prompt.includes('> 引用：老标题 | 被引用的内容'))
      assert.ok(prompt.includes('[image]'))
      assert.ok(prompt.includes('[file]'))
      assert.ok(prompt.includes('报告.pdf'))
      const inboundFiles = fs.readdirSync(path.join(root, 'inbound'))
      assert.equal(inboundFiles.length, 2)
      for (const name of inboundFiles) {
        assert.ok(prompt.includes(path.join(root, 'inbound', name)))
        assert.equal(
          fs.statSync(path.join(root, 'inbound', name)).mode & 0o777,
          0o600
        )
      }
      const cachedMedia = bridge.store.loadQuoteCache().cache.by_id['c3']
      assert.ok(cachedMedia?.media_path?.startsWith(path.join(root, 'inbound')))
      assert.ok(typingCalls.length >= 1, 'typing indicator should start during the quiet window')
      assert.ok(typingCalls[0].ts <= dispatchAt)
      assert.equal(typingCalls[0].body.status, 1)
      await waitUntil(() => bridge.store.loadSeenIds().ids.length >= 4, 1000, 'batch ids persisted')
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('routing directives (/use, @bot) bypass coalescing and take effect immediately', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = tempDir('weixin-hardening-routing-')
    const prompts: string[] = []
    const sendSeq = { n: 0 }
    const sendCalls: string[][] = []
    const sentTexts: string[] = []
    const sentMessages: Array<{ text: string; body: Record<string, any> }> = []
    let polls = 0
    const bridge = new WeixinBridgeService({
      stateDir: root,
      coalesceWindowMs: 5000,
      runOrca: makeRunOrca({ prompts, sendSeq, calls: sendCalls }),
      async fetchFn(url, init) {
        const u = String(url)
        if (u.endsWith('/getupdates')) {
          if (polls++ === 0) {
            return Response.json({
              msgs: [
                {
                  message_id: 'r0',
                  from_user_id: 'owner',
                  message_type: 1,
                  context_token: 'ctx-r0',
                  item_list: [{ type: MessageItemType.TEXT, text_item: { text: '/agents' } }]
                },
                {
                  message_id: 'r1',
                  from_user_id: 'owner',
                  message_type: 1,
                  context_token: 'ctx-r1',
                  item_list: [{ type: MessageItemType.TEXT, text_item: { text: '/use Codex' } }]
                },
                {
                  message_id: 'r2',
                  from_user_id: 'owner',
                  message_type: 1,
                  context_token: 'ctx-r2',
                  item_list: [{ type: MessageItemType.TEXT, text_item: { text: '@Codex 立即处理' } }]
                }
              ]
            })
          }
          return await hangUntilAbort(init)
        }
        if (u.endsWith('/getconfig')) return Response.json({ typing_ticket: 'ticket-1' })
        if (u.endsWith('/sendtyping')) return Response.json({ ret: 0 })
        if (u.endsWith('/sendmessage')) {
          const body = JSON.parse(String(init?.body ?? '{}'))
          sentTexts.push(String(body.msg?.item_list?.[0]?.text_item?.text ?? ''))
          sentMessages.push({ text: String(body.msg?.item_list?.[0]?.text_item?.text ?? ''), body })
          return Response.json({ ret: 0, message_id: `srv-cmd-${sentMessages.length}` })
        }
        return Response.json({ ret: 0 })
      }
    })
    try {
      saveBoundAccount(bridge)
      bridge.store.saveConfig({ routingMode: 'direct', entryBot: 'Entry', defaultBot: 'Entry' })
      const startedAt = Date.now()
      await bridge.start()
      await waitUntil(
        () =>
          sentTexts.some((t) => t.includes('本机可用 Orca Bot')) &&
          sentTexts.some((t) => t.includes('已将默认回答切换为：Codex')) &&
          prompts.length === 1,
        1500,
        'immediate routing directives'
      )
      const elapsed = Date.now() - startedAt
      assert.ok(elapsed < 2500, `directives should not wait for the 5s quiet window (took ${elapsed}ms)`)
      assert.equal(bridge.store.getConfig().defaultBot, 'Codex')
      assert.match(sentTexts.join('\n'), /已将默认回答切换为：Codex/)
      assert.ok(prompts[0].includes('立即处理'))
      const orchSend = sendCalls.find((a) => a[0] === 'orchestration' && a[1] === 'send')
      assert.ok(orchSend)
      assert.equal(orchSend[orchSend.indexOf('--to') + 1], 'bot:Codex')
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('attachment-only messages dispatch normally and permanently failed downloads are named in the prompt', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = tempDir('weixin-hardening-mediafail-')
    const prompts: string[] = []
    const sendSeq = { n: 0 }
    let polls = 0
    const bridge = new WeixinBridgeService({
      stateDir: root,
      coalesceWindowMs: 0,
      mediaDownloadOptions: { maxAttempts: 1, retryBaseDelayMs: 0, sleep: async () => {} },
      runOrca: makeRunOrca({ prompts, sendSeq }),
      async fetchFn(url, init) {
        const u = String(url)
        if (u.endsWith('/getupdates')) {
          if (polls++ === 0) {
            return Response.json({
              msgs: [
                {
                  message_id: 'f1',
                  from_user_id: 'owner',
                  message_type: 1,
                  context_token: 'ctx-f1',
                  item_list: [
                    {
                      type: MessageItemType.FILE,
                      file_item: {
                        file_name: '坏文件.pdf',
                        media: { full_url: 'https://cdn.test/fail-download', aes_key: 'AAAAAAAAAAAAAAAAAAAAAA==' }
                      }
                    }
                  ]
                }
              ]
            })
          }
          return await hangUntilAbort(init)
        }
        if (u === 'https://cdn.test/fail-download') {
          return new Response('nope', { status: 500 })
        }
        if (u.endsWith('/getconfig')) return Response.json({ typing_ticket: 'ticket-1' })
        if (u.endsWith('/sendtyping')) return Response.json({ ret: 0 })
        return Response.json({ ret: 0, message_id: 'srv-1' })
      }
    })
    try {
      saveBoundAccount(bridge)
      await bridge.start()
      await waitUntil(() => prompts.length === 1, 1500, 'failed-media prompt')
      const prompt = prompts[0]
      assert.ok(prompt.includes('附件下载失败'))
      assert.ok(prompt.includes('[文件：坏文件.pdf]'))
      assert.ok(prompt.includes('HTTP 500'))
      assert.deepEqual(
        fs.existsSync(path.join(root, 'inbound')) ? fs.readdirSync(path.join(root, 'inbound')) : [],
        []
      )
      const activity = bridge.store.getActivity(10)
      assert.ok(activity.some((a) => a.status === 'error' && a.snippet.includes('附件')))
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('poll failure alerts once after the threshold, logs activity/errors, and reports recovery once', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = tempDir('weixin-hardening-alert-')
    const prompts: string[] = []
    const sendSeq = { n: 0 }
    const notifications: Array<{ title: string; body: string }> = []
    let polls = 0
    const bridge = new WeixinBridgeService({
      stateDir: root,
      coalesceWindowMs: 0,
      pollFailureAlertMs: 25,
      pollRetryBaseDelayMs: 4,
      pollRetryMaxDelayMs: 8,
      runOrca: makeRunOrca({ prompts, sendSeq }),
      onNotify: (title, body) => notifications.push({ title, body }),
      async fetchFn(url, init) {
        const u = String(url)
        if (u.endsWith('/getupdates')) {
          polls += 1
          if (polls <= 12) throw new Error('ECONNRESET')
          if (polls === 13) return Response.json({ msgs: [] })
          return await hangUntilAbort(init)
        }
        return Response.json({ ret: 0 })
      }
    })
    try {
      saveBoundAccount(bridge)
      await bridge.start()
      await waitUntil(
        () => notifications.length >= 2,
        3000,
        'failure alert + recovery alert'
      )
      assert.equal(notifications.filter((n) => n.title.includes('异常')).length, 1)
      assert.equal(notifications.filter((n) => n.title.includes('恢复')).length, 1)
      assert.match(notifications[0].body, /连续失败/)
      assert.match(notifications[1].body, /恢复正常/)
      const activity = bridge.store.getActivity(20)
      assert.ok(activity.some((a) => a.status === 'error' && a.snippet.includes('长轮询连续失败')))
      assert.ok(activity.some((a) => a.status === 'ok' && a.snippet.includes('恢复正常')))
      const errorLog = path.join(root, 'errors.log')
      assert.ok(fs.existsSync(errorLog))
      assert.match(fs.readFileSync(errorLog, 'utf-8'), /\[pollFailure\]/)
      const pollPath = path.join(root, 'poll-state.json')
      assert.equal(fs.statSync(pollPath).mode & 0o777, 0o600)
      const pollState = bridge.store.loadPollState().state
      assert.ok(pollState?.lastOkAt)
      assert.equal(pollState?.consecutiveFailures, 0)
      assert.equal(pollState?.failingSince, null)
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('short poll failure blips below the threshold recover silently without notifying', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = tempDir('weixin-hardening-blip-')
    const prompts: string[] = []
    const sendSeq = { n: 0 }
    const notifications: Array<{ title: string; body: string }> = []
    let polls = 0
    const bridge = new WeixinBridgeService({
      stateDir: root,
      coalesceWindowMs: 0,
      pollFailureAlertMs: 5000,
      pollRetryBaseDelayMs: 3,
      pollRetryMaxDelayMs: 3,
      runOrca: makeRunOrca({ prompts, sendSeq }),
      onNotify: (title, body) => notifications.push({ title, body }),
      async fetchFn(url, init) {
        const u = String(url)
        if (u.endsWith('/getupdates')) {
          polls += 1
          if (polls <= 3) throw new Error('temporary blip')
          if (polls === 4) return Response.json({ msgs: [] })
          return await hangUntilAbort(init)
        }
        return Response.json({ ret: 0 })
      }
    })
    try {
      saveBoundAccount(bridge)
      await bridge.start()
      await waitUntil(() => {
        const ps = bridge.store.loadPollState().state
        return Boolean(ps?.lastOkAt)
      }, 1500, 'poll recovery')
      await new Promise((resolve) => setTimeout(resolve, 80))
      assert.equal(notifications.length, 0)
      const activity = bridge.store.getActivity(20)
      assert.equal(activity.some((a) => a.snippet.includes('长轮询连续失败')), false)
      const alertState = bridge.store.loadAlertState().state
      assert.equal(alertState.pollFailureAlertedAt ?? null, null)
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('-14 token expiry alerts only once across restarts via a persisted marker, clears after recovery, and never resets failure counting at 3', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = tempDir('weixin-hardening-token-')
    const prompts: string[] = []
    const sendSeq = { n: 0 }
    const makeExpiredBridge = (notifications: Array<{ title: string; body: string }>) =>
      new WeixinBridgeService({
        stateDir: root,
        coalesceWindowMs: 0,
        runOrca: makeRunOrca({ prompts, sendSeq }),
        onNotify: (title, body) => notifications.push({ title, body }),
        async fetchFn(url) {
          if (String(url).endsWith('/getupdates')) {
            return Response.json({ ret: -14, errcode: -14, errmsg: 'expired' })
          }
          return Response.json({ ret: 0 })
        }
      })
    let bridge1: WeixinBridgeService | null = null
    let bridge2: WeixinBridgeService | null = null
    let bridge3: WeixinBridgeService | null = null
    try {
      const n1: Array<{ title: string; body: string }> = []
      bridge1 = makeExpiredBridge(n1)
      saveBoundAccount(bridge1)
      await bridge1.start()
      await waitUntil(() => n1.length === 1, 1500, 'first token expiry notice')
      assert.equal(n1.length, 1)
      assert.match(n1[0].title, /登录已过期/)
      assert.equal(bridge1.store.loadAlertState().state.tokenExpiredNotified, true)
      assert.match(
        fs.readFileSync(path.join(root, 'errors.log'), 'utf-8'),
        /\[tokenExpired\]/
      )
      await bridge1.dispose()

      // Same state dir, same expired token: no repeated reminder.
      const n2: Array<{ title: string; body: string }> = []
      bridge2 = makeExpiredBridge(n2)
      await bridge2.start()
      await new Promise((resolve) => setTimeout(resolve, 150))
      assert.equal(n2.length, 0, 'persisted marker must suppress duplicate -14 alerts across restarts')
      await bridge2.dispose()

      // A successful poll clears the marker; a later -14 notifies once again.
      const n3: Array<{ title: string; body: string }> = []
      let seq = 0
      bridge3 = new WeixinBridgeService({
        stateDir: root,
        coalesceWindowMs: 0,
        runOrca: makeRunOrca({ prompts, sendSeq }),
        onNotify: (title, body) => n3.push({ title, body }),
        async fetchFn(url) {
          if (String(url).endsWith('/getupdates')) {
            seq += 1
            if (seq === 1) return Response.json({ msgs: [] })
            return Response.json({ ret: -14, errcode: -14, errmsg: 'expired' })
          }
          return Response.json({ ret: 0 })
        }
      })
      await bridge3.start()
      await waitUntil(() => n3.length === 1, 2000, 'expiry notice after recovery')
      assert.equal(n3.length, 1)
      assert.match(n3[0].title, /登录已过期/)
    } finally {
      if (bridge1) await bridge1.dispose()
      if (bridge2) await bridge2.dispose()
      if (bridge3) await bridge3.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('quote cache restores quoted messages for inbound, bot echoes, and outbound replies', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = tempDir('weixin-hardening-quote-')
    const prompts: string[] = []
    const sendSeq = { n: 0 }
    const batches: Array<Record<string, unknown>[]> = []
    let sendmessageCount = 0
    const inbox = () => [
      {
        id: 'ans_1',
        type: 'status',
        thread_id: 'msg_req_1',
        from_handle: 'bot:Entry',
        body: '机器人回复原文',
        payload: JSON.stringify({ requestId: 'msg_req_1', botAnswer: { from: 'Entry' } })
      }
    ]
    const bridge = new WeixinBridgeService({
      stateDir: root,
      coalesceWindowMs: 0,
      runOrca: makeRunOrca({ prompts, sendSeq, inbox }),
      async fetchFn(url, init) {
        const u = String(url)
        if (u.endsWith('/getupdates')) {
          const batch = batches.shift()
          if (batch && batch.length > 0) {
            return Response.json({ msgs: batch })
          }
          await new Promise((resolve) => setTimeout(resolve, 20))
          return Response.json({ msgs: [] })
        }
        if (u.endsWith('/getconfig')) return Response.json({ typing_ticket: 'ticket-1' })
        if (u.endsWith('/sendtyping')) return Response.json({ ret: 0 })
        if (u.endsWith('/sendmessage')) {
          sendmessageCount += 1
          return Response.json({ ret: 0, message_id: `bot-srv-${sendmessageCount}` })
        }
        return Response.json({ ret: 0 })
      }
    })
    try {
      saveBoundAccount(bridge)
      batches.push([
        {
          message_id: 'orig-1',
          from_user_id: 'owner',
          message_type: 1,
          context_token: 'ctx',
          item_list: [{ type: MessageItemType.TEXT, text_item: { text: '原始消息内容' } }]
        }
      ])
      await bridge.start()
      await waitUntil(() => prompts.length === 1, 1500, 'original dispatch')
      assert.equal(bridge.store.loadQuoteCache().cache.by_id['orig-1']?.text, '原始消息内容')

      batches.push([
        {
          message_id: 'quote-1',
          from_user_id: 'owner',
          message_type: 1,
          context_token: 'ctx',
          item_list: [
            {
              type: MessageItemType.TEXT,
              text_item: { text: '这是什么' },
              ref_msg: { message_item: { msg_id: 'orig-1' } }
            }
          ]
        }
      ])
      await waitUntil(() => prompts.length === 2, 1500, 'quoted inbound dispatch')
      assert.match(prompts[1], /> 引用：原始消息内容/)

      // Forwarder replies to msg_req_1 (server message id bot-srv-1) and caches it.
      await waitUntil(
        () => bridge.store.loadQuoteCache().cache.by_id['bot-srv-1']?.from === 'bot',
        3000,
        'outbound reply cached'
      )
      assert.equal(bridge.store.loadQuoteCache().cache.by_id['bot-srv-1']?.text, '机器人回复原文')

      batches.push([
        {
          message_id: 'bot-echo-1',
          from_user_id: 'bot',
          message_type: 2,
          item_list: [{ type: MessageItemType.TEXT, text_item: { text: '回声文本' } }]
        },
        {
          message_id: 'quote-echo',
          from_user_id: 'owner',
          message_type: 1,
          context_token: 'ctx',
          item_list: [
            {
              type: MessageItemType.TEXT,
              text_item: { text: '引用回声' },
              ref_msg: { message_item: { msg_id: 'bot-echo-1' } }
            }
          ]
        },
        {
          message_id: 'quote-bot',
          from_user_id: 'owner',
          message_type: 1,
          context_token: 'ctx',
          item_list: [
            {
              type: MessageItemType.TEXT,
              text_item: { text: '引用回复' },
              ref_msg: { message_item: { msg_id: 'bot-srv-1' } }
            }
          ]
        }
      ])
      await waitUntil(() => prompts.length >= 4, 2000, 'echo/bot quote dispatches')
      assert.equal(bridge.store.loadQuoteCache().cache.by_id['bot-echo-1']?.from, 'bot')
      const laterPrompts = prompts.slice(2).join('\n---\n')
      assert.match(laterPrompts, /> 引用：回声文本/)
      assert.match(laterPrompts, /> 引用：机器人回复原文/)
      assert.equal(prompts.length, 4, 'bot echo itself must not be dispatched as an inbound user message')
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

function ownerMessage(id: string, text: string, from = 'owner') {
  return {
    message_id: id, from_user_id: from, message_type: 1, context_token: 'ctx',
    item_list: [{ type: MessageItemType.TEXT, text_item: { text } }]
  }
}

function answer(n: number) {
  return {
    id: 'ans_' + n, type: 'status', from_handle: 'bot:Entry', body: '答案' + n,
    ...(n === 1 ? { thread_id: 'msg_req_1' } : { payload: { requestId: 'msg_req_' + n, botAnswer: { from: 'Entry' } } })
  }
}

test('Phase 0: two mocked --chat new questions outstanding, reverse inbox replies matched once', async () => {
  const root = tempDir('weixin-phase0-')
  const calls: string[][] = []
  const sent: string[] = []
  const inbox: Record<string, unknown>[] = []
  const msgs = [ownerMessage('p1', '问题1'), ownerMessage('p2', '问题2')]
  const bridge = new WeixinBridgeService({
    stateDir: root, coalesceWindowMs: 0,
    runOrca: makeRunOrca({ calls, prompts: [], sendSeq: { n: 0 }, inbox: () => inbox }),
    async fetchFn(url, init) {
      if (String(url).endsWith('/getupdates')) {
        return msgs.length ? Response.json({ msgs: msgs.splice(0) }) : hangUntilAbort(init)
      }
      if (String(url).endsWith('/sendmessage')) {
        sent.push(JSON.parse(String(init?.body)).msg.item_list[0].text_item.text)
      }
      return Response.json({ ret: 0 })
    }
  })
  try {
    saveBoundAccount(bridge)
    bridge.store.saveConfig({ routingMode: 'direct' })
    await bridge.start()
    await waitUntil(() => bridge.getPendingRequests().length === 2, 1500, 'two outstanding requests')
    const sends = calls.filter(a => a[1] === 'send')
    assert.equal(sends.length, 2)
    for (const args of sends) {
      assert.equal(args[args.indexOf('--chat') + 1], 'new')
      assert.equal(args[args.indexOf('--type') + 1], 'question')
    }
    inbox.push(answer(2), answer(1), answer(2))
    await bridge.stop()
    assert.deepEqual(sent, ['答案2', '答案1'])
    assert.equal(bridge.getPendingRequests().length, 0)
  } finally {
    await bridge.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

function dispatcherFixture(root: string) {
  const calls: string[][] = []
  const sent: string[] = []
  const prompts: string[] = []
  const inbox: Record<string, unknown>[] = []
  const msgs: ReturnType<typeof ownerMessage>[] = []
  const chats: { title: string; id: string }[] = []
  const seq = { n: 0 }
  const mock = makeRunOrca({ prompts, sendSeq: seq, inbox: () => inbox })
  const fixture = {
    calls, sent, prompts, inbox, msgs, chats,
    typing: [] as number[],
    error: '', pressure: '', rejectReply: false, state: 'absent', checks: [] as string[], inboxArgs: [] as string[][],
    titlePrefix: '',
    bridge(windowMs = 0) {
      return new WeixinBridgeService({
        stateDir: root, coalesceWindowMs: windowMs,
        resourceCheck: () => fixture.pressure,
        runOrca(args) {
          if (args[1] === 'request-show') {
            fixture.checks.push(args[args.indexOf('--request') + 1])
            return JSON.stringify({ result: { state: fixture.state } })
          }
          if (args[1] === 'inbox') fixture.inboxArgs.push(args)
          if (args[1] === 'chats') return JSON.stringify({ result: { chats } })
          if (args[1] !== 'send') return mock!(args)
          calls.push(args)
          if (fixture.error) throw new Error(fixture.error)
          if (args[args.indexOf('--chat') + 1] === 'new') {
            chats.push({ title: fixture.titlePrefix + args[args.indexOf('--subject') + 1], id: 'chat-' + (chats.length + 1) })
          }
          return mock!(args)
        },
        async fetchFn(url, init) {
          if (String(url).endsWith('/getupdates')) {
            return msgs.length ? Response.json({ msgs: msgs.splice(0) }) : hangUntilAbort(init)
          }
          if (String(url).endsWith('/getconfig')) return Response.json({ typing_ticket: 'ticket' })
          if (String(url).endsWith('/sendtyping')) fixture.typing.push(JSON.parse(String(init?.body)).status)
          if (String(url).endsWith('/sendmessage')) {
            if (fixture.rejectReply) throw new Error('offline')
            sent.push(JSON.parse(String(init?.body)).msg.item_list[0].text_item.text)
          }
          return Response.json({ ret: 0 })
        }
      })
    }
  }
  return fixture
}

test('dispatcher: two slots, write serialization, chat reuse, restart, out-of-order delivery and rollback', async () => {
  const root = tempDir('weixin-slots-')
  const f = dispatcherFixture(root)
  // Orca 1.4.315 returns result.messageId only and qualifies chat titles with the sender.
  f.titlePrefix = "your owner's agent: "
  let bridge = f.bridge()
  try {
    saveBoundAccount(bridge)
    bridge.store.saveConfig({ dispatcher: { enabled: true, ownerUserId: 'owner' } })
    f.msgs.push(ownerMessage('bad', '非主人', 'other'), ownerMessage('a', '修改代码'),
      ownerMessage('b', '更新记忆'), ownerMessage('c', '只读 查询天气'), ownerMessage('d', '只读 当前时间'))
    await bridge.start()
    await waitUntil(() => bridge.store.loadSeenIds().ids.includes('d'), 1600, 'queue persisted')
    await waitUntil(() => f.calls.length === 2, 2000, 'two parallel calls')
    assert.equal(f.calls.length, 2)
    assert.match(f.prompts[1], /禁止写文件、修改记忆、调用写工具/)
    assert.ok(!bridge.store.loadSeenIds().ids.includes('bad'))
    assert.match(f.prompts[0], /修改代码/)
    assert.match(f.prompts[1], /查询天气/)
    assert.equal(f.chats.length, 2)
    assert.ok(f.chats[0].title !== f.chats[1].title)
    const state = JSON.parse(fs.readFileSync(bridge.store.filePath('dispatch-queue.json'), 'utf8'))
    assert.equal(state.tasks[0].chatId, 'chat-1')
    assert.equal(state.tasks[2].chatId, 'chat-2')
    await bridge.stop()
    bridge.store.clearPendingReqs() // crash between the queue receipt and pending projection
    bridge = f.bridge()
    f.inbox.push(answer(2), answer(2), answer(1))
    f.msgs.push(ownerMessage('a', '修改代码'))
    await bridge.start()
    await waitUntil(() => f.calls.length >= 4, 3500, 'queue resumed')
    assert.equal(f.calls.length, 4)
    assert.equal(f.chats.length, 2)
    assert.ok(f.calls.slice(2).every(a => a.includes('chat-1') || a.includes('chat-2')))
    assert.deepEqual(f.sent, ['【#3 只读 查询天气】\n答案2', '【#1 修改代码】\n答案1'])
    assert.ok(f.prompts.slice(2).some(p => p.includes('更新记忆')))
    f.inbox.push(answer(3), answer(4))
    await bridge.stop()
    assert.ok(f.inboxArgs.every(a => a.includes('--terminal')))
    assert.equal(f.sent.length, 4)
    assert.equal(bridge.getPendingRequests().length, 0)
    bridge.store.saveConfig({ dispatcher: { enabled: false } })
    bridge = f.bridge()
    f.msgs.push(ownerMessage('e', '单通道'))
    await bridge.start()
    await waitUntil(() => f.calls.length === 5, 1500, 'legacy send')
    assert.ok(!f.calls[4].includes('--chat'))
    f.inbox.push(answer(5))
    await bridge.stop()
    assert.equal(f.sent[4], '答案5')
  } finally {
    await bridge.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('dispatcher: duplicate sender-qualified slot titles cannot bind an unrelated chat', async () => {
  const root = tempDir('weixin-ambiguous-chat-')
  const f = dispatcherFixture(root)
  const bridge = f.bridge()
  try {
    const account = saveBoundAccount(bridge)
    bridge.store.saveConfig({ dispatcher: { enabled: true, ownerUserId: 'owner' } })
    const subjects: string[] = []
    const targets: string[] = []
    const d = Dispatcher.open(bridge.store, account, {
      check: () => '', log: (_event, error) => { throw error }, send: async () => {},
      run: async args => {
        if (args[1] === 'list') return JSON.stringify({ terminals: [{ handle: 'term_test', title: 'WeChat' }] })
        if (args[1] === 'chats') return JSON.stringify({ chats: subjects.flatMap(subject => [
          { id: 'one', title: subject }, { id: 'two', title: "your owner's agent: " + subject }
        ]) })
        if (args[1] === 'inbox') return JSON.stringify({ messages: [answer(1)] })
        subjects.push(args[args.indexOf('--subject') + 1])
        targets.push(args[args.indexOf('--chat') + 1])
        return JSON.stringify({ result: { messageId: 'msg_req_' + subjects.length } })
      }
    })!
    for (const msgId of ['first', 'next']) {
      d.enqueue('Entry', false, { msgId, createdAt: Date.now(), text: 'test', quoteSummary: '',
        downloaded: [], failedMedia: [] }, 0)
      await d.pump()
      await d.tick()
    }
    assert.equal(d.tasks[0].chatId, undefined)
    assert.deepEqual(targets, ['new', 'new'])
  } finally {
    await bridge.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('dispatcher: refuse missing or mismatched owner and corrupt queue before polling', async () => {
  const root = tempDir('weixin-owner-')
  const f = dispatcherFixture(root)
  const bridge = f.bridge()
  try {
    const account = saveBoundAccount(bridge)
    bridge.store.saveConfig({ dispatcher: { enabled: true, ownerUserId: 'other' } })
    assert.match((await bridge.start()).lastError ?? '', /ownerUserId/)
    bridge.store.saveConfig({ dispatcher: { enabled: true, ownerUserId: 'owner' } })
    bridge.store.saveAccount({ ...account, ownerUserId: '' })
    assert.equal((await bridge.start()).running, false)
    bridge.store.saveAccount(account)
    fs.writeFileSync(bridge.store.filePath('dispatch-queue.json'), '{broken')
    assert.equal((await bridge.start()).running, false)
    assert.equal(fs.readFileSync(bridge.store.filePath('dispatch-queue.json'), 'utf8'), '{broken')
    assert.equal(f.calls.length, 0)
  } finally {
    await bridge.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('dispatcher: restart preserves a coalescing batch, duplicate IDs and resource pause', async () => {
  const root = tempDir('weixin-burst-')
  const f = dispatcherFixture(root)
  let bridge = f.bridge(200)
  try {
    saveBoundAccount(bridge)
    bridge.store.saveConfig({ dispatcher: { enabled: true, ownerUserId: 'owner' } })
    f.msgs.push(ownerMessage('a', '问题'), ownerMessage('b', '补充'))
    await bridge.start()
    await waitUntil(() => bridge.store.loadSeenIds().ids.includes('b'), 1200, 'seen after enqueue')
    await bridge.stop()
    const path = bridge.store.filePath('dispatch-queue.json')
    assert.equal(fs.statSync(path).mode & 0o777, 0o600)
    const queue = JSON.parse(fs.readFileSync(path, 'utf8'))
    assert.equal(queue.tasks.length, 1)
    assert.equal(queue.tasks[0].question, '问题\n补充')
    assert.equal(queue.tasks[0].status, 'queued')
    // Simulate a crash after enqueue and before seen-ids / cursor commit.
    bridge.store.deleteFile('seen-ids.json')
    f.msgs.push(ownerMessage('a', '问题'))
    f.pressure = '内存不足'
    await new Promise(resolve => setTimeout(resolve, 220))
    bridge = f.bridge()
    await bridge.start()
    await waitUntil(() => bridge.store.loadSeenIds().ids.includes('a'), 1200, 'redelivery')
    assert.equal(f.calls.length, 0)
    assert.equal(JSON.parse(fs.readFileSync(path, 'utf8')).pauseReason, '内存不足')
    f.pressure = ''
    await waitUntil(() => f.calls.length > 0, 3000, 'pressure cleared')
    assert.equal(f.calls.length, 1)
    assert.match(f.prompts[0], /问题\n补充/)
    assert.equal(JSON.parse(fs.readFileSync(path, 'utf8')).tasks[0].chatId, 'chat-1')
  } finally {
    await bridge.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('dispatcher: timeout notifies once, late answer releases writer without duplicate delivery', async () => {
  const root = tempDir('weixin-timeout-')
  const f = dispatcherFixture(root)
  let bridge = f.bridge()
  try {
    saveBoundAccount(bridge)
    bridge.store.saveConfig({ dispatcher: { enabled: true, ownerUserId: 'owner', timeoutMs: 40 } })
    f.msgs.push(ownerMessage('a', '更新记忆'), ownerMessage('b', '修改代码'))
    await bridge.start()
    await waitUntil(() => f.calls.length === 1, 1200, 'writer')
    await new Promise(resolve => setTimeout(resolve, 60))
    await bridge.stop()
    assert.equal(f.sent.length, 1)
    assert.match(f.sent[0], /【#1 更新记忆】\n.*超时/)
    assert.equal(f.calls.length, 1)
    assert.equal(bridge.getPendingRequests().length, 1)
    const watch = JSON.parse(fs.readFileSync(bridge.store.filePath('dispatch-queue.json'), 'utf8')).tasks[0]
    assert.equal(watch.status, 'late_watch')
    assert.equal(watch.dirty, true)
    bridge = f.bridge()
    f.inbox.push(answer(1))
    await bridge.start()
    await waitUntil(() => f.calls.length === 2, 1200, 'late answer releases held slot')
    assert.deepEqual(f.sent.slice(1), ['【#1 迟到回复】\n答案1'])
    assert.ok(f.calls[1].includes('new'))
    assert.ok(!f.calls[1].includes('chat-1'))
  } finally {
    await bridge.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('dispatcher: uncertain quota failure pauses sends and survives restart without replay', async () => {
  const root = tempDir('weixin-quota-')
  const f = dispatcherFixture(root)
  let bridge = f.bridge()
  try {
    saveBoundAccount(bridge)
    bridge.store.saveConfig({ dispatcher: { enabled: true, ownerUserId: 'owner' } })
    f.error = '429 quota exceeded secret-body'
    f.msgs.push(ownerMessage('a', '改代码'), ownerMessage('b', '同步到待办'))
    await bridge.start()
    await waitUntil(() => f.checks.length > 0, 3000, 'request checked')
    assert.ok(!fs.readFileSync(bridge.store.filePath('errors.log'), 'utf8').includes('secret-body'))
    const state = JSON.parse(fs.readFileSync(bridge.store.filePath('dispatch-queue.json'), 'utf8'))
    assert.equal(state.pauseReason, '额度限制')
    assert.ok(state.pauseUntil > Date.now())
    assert.equal(state.tasks[0].status, 'dispatching')
    assert.equal(f.checks[0], state.tasks[0].orcaRetryReqId)
    await bridge.stop()
    f.error = ''
    bridge = f.bridge()
    await bridge.start()
    await bridge.stop()
    assert.equal(f.calls.length, 1)
    assert.equal(f.sent.length, 0)
  } finally {
    await bridge.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('dispatcher: pending waits across restart and completed replays only the original UUID', async () => {
  const root = tempDir('weixin-claim-')
  const f = dispatcherFixture(root)
  let bridge = f.bridge()
  try {
    saveBoundAccount(bridge)
    bridge.store.saveConfig({ dispatcher: { enabled: true, ownerUserId: 'owner' } })
    f.error = 'ETIMEDOUT'
    f.state = 'pending'
    f.msgs.push(ownerMessage('lost', '重构代码'))
    await bridge.start()
    await waitUntil(() => f.checks.length > 0, 2000, 'lookup')
    await bridge.stop()
    assert.equal(f.calls.length, 1)
    assert.ok(f.calls[0].includes(f.checks[0]))
    assert.match(f.checks[0], /^[a-f0-9-]{36}$/)
    f.error = ''
    f.state = 'completed'
    bridge = f.bridge()
    await bridge.start()
    await waitUntil(() => bridge.getPendingRequests().length === 1, 2000, 'receipt recovered')
    assert.deepEqual(f.calls[1], f.calls[0])
    assert.equal(f.checks[1], f.checks[0])
    f.inbox.push(answer(1))
    await bridge.stop()
    assert.deepEqual(f.sent, ['【#1 重构代码】\n答案1'])
  } finally {
    await bridge.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('dispatcher: durably retries failed WeChat delivery without a second inbox result', async () => {
  const root = tempDir('weixin-outbox-')
  const f = dispatcherFixture(root)
  let bridge = f.bridge()
  try {
    saveBoundAccount(bridge)
    bridge.store.saveConfig({ dispatcher: { enabled: true, ownerUserId: 'owner' } })
    f.msgs.push(ownerMessage('a', '/read time'))
    await bridge.start()
    await waitUntil(() => f.calls.length === 1, 1200, 'request')
    f.rejectReply = true
    f.inbox.push(answer(1))
    await bridge.stop()
    const file = bridge.store.filePath('dispatch-queue.json')
    const state = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(state.tasks[0].reply, '答案1')
    assert.ok(state.tasks[0].retryAt)
    const intent = bridge.store.loadSendLedger()['reply:msg_req_1']
    assert.equal(intent.status, 'intent')
    state.tasks[0].retryAt = 0
    bridge.store.writeJsonSecure('dispatch-queue.json', state)
    f.inbox.length = 0
    f.rejectReply = false
    bridge = f.bridge()
    await bridge.start()
    await waitUntil(() => f.sent.length > 0, 1500, 'persisted reply')
    await bridge.stop()
    assert.equal(f.calls.length, 1)
    assert.deepEqual(f.sent, ['【#1 /read time】\n答案1'])
    assert.equal(bridge.store.loadSendLedger()['reply:msg_req_1'].client_id, intent.client_id)
    assert.equal(bridge.getPendingRequests().length, 0)
  } finally {
    await bridge.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('dispatcher: pause, 10 waiting jobs, closed chat replacement and history bound', async () => {
  const root = tempDir('weixin-bounds-')
  const bridge = dispatcherFixture(root).bridge()
  try {
    const account = saveBoundAccount(bridge)
    const store = bridge.store
    store.saveConfig({ dispatcher: { enabled: true, ownerUserId: 'owner' } })
    let sent = 0
    const args: string[][] = []
    const opts = {
      check: () => '', log: (_event: string, err: unknown) => { throw err },
      send: async () => {},
      run: async (a: string[]) => {
        if (a[1] === 'list') return JSON.stringify({ terminals: [{ handle: 'term_bridge', title: 'WeChat' }] })
        if (a[1] === 'chats') return JSON.stringify({ chats: [{ id: 'closed', closed: true }] })
        if (a[1] === 'inbox') return JSON.stringify({ messages: [answer(sent)] })
        args.push(a)
        return JSON.stringify({ messageId: 'msg_req_' + ++sent, chatId: 'closed' })
      }
    }
    const d = Dispatcher.open(store, account, opts)!
    const add = (id: number) => d.enqueue('Entry', false, {
      msgId: String(id), createdAt: Date.now(), text: '/p 查询 ' + id,
      quoteSummary: '', downloaded: [], failedMedia: []
    }, 2000)
    for (let i = 1; i <= 10; i++) add(i)
    assert.throws(() => add(11), /队列已满/)
    fs.writeFileSync(store.filePath('dispatcher-paused'), '')
    await d.pump()
    assert.match(d.summary(), /排队 10，运行 0.*手动暂停/)
    store.deleteFile('dispatcher-paused')
    for (let i = 1; i <= 52; i++) {
      await d.pump()
      assert.equal(d.tasks.filter(t => t.status === 'running').length, 1)
      await d.tick()
      if (i <= 42) add(10 + i)
    }
    assert.ok(args.every(a => a.includes('new')))
    const recovered = Dispatcher.open(store, account, opts)!
    assert.equal(recovered.tasks.length, 50)
    assert.equal(recovered.tasks.at(-1)?.id, 52)
  } finally {
    await bridge.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('dispatcher: two active tasks keep typing until the last answer, ignore wrong bot', async () => {
  const root = tempDir('weixin-typing-')
  const f = dispatcherFixture(root)
  const bridge = f.bridge()
  try {
    saveBoundAccount(bridge)
    bridge.store.saveConfig({ dispatcher: { enabled: true, ownerUserId: 'owner' } })
    f.msgs.push(ownerMessage('a', '/p 顺手同步到待办'), ownerMessage('b', '/p 独立查询'))
    await bridge.start()
    await waitUntil(() => f.calls.length === 2, 2200, 'parallel pair')
    assert.ok(f.calls[0].some(a => a.startsWith('[WX-Slot-0]')))
    assert.ok(f.calls[1].some(a => a.startsWith('[WX-Slot-1]')))
    f.inbox.push({ ...answer(1), from_handle: 'bot:Other' }, answer(2))
    await waitUntil(() => f.sent.length === 1, 3000, 'first reply')
    assert.deepEqual(f.typing, [1])
    f.inbox.push(answer(1))
    await bridge.stop()
    assert.deepEqual(f.typing, [1, 2])
    assert.equal(f.sent.length, 2)
  } finally {
    await bridge.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('dispatcher: stuck asynchronous send does not block inbound commits, seen failure retains cursor', async () => {
  const root = tempDir('weixin-async-')
  let release!: () => void
  const hung = new Promise<void>(resolve => { release = resolve })
  let inFlight = false
  let polls = 0
  let syncCalls = 0
  const mock = makeRunOrca({ prompts: [], sendSeq: { n: 0 } })!
  const bridge = new WeixinBridgeService({
    stateDir: root, coalesceWindowMs: 0, resourceCheck: () => '',
    runOrca() { syncCalls++; throw new Error('no synchronous CLI') },
    async runOrcaAsync(args) {
      if (args[1] === 'send') {
        inFlight = true
        await hung
      }
      return mock(args)
    },
    async fetchFn(url, init) {
      if (!String(url).endsWith('/getupdates')) return Response.json({ ret: 0 })
      polls++
      if (polls === 1) return Response.json({ msgs: [ownerMessage('a', 'first')], get_updates_buf: 'one' })
      if (polls === 2) {
        await waitUntil(() => inFlight, 1000, 'send started')
        return Response.json({ msgs: [ownerMessage('b', 'second')], get_updates_buf: 'two' })
      }
      return hangUntilAbort(init)
    }
  })
  try {
    saveBoundAccount(bridge)
    const store = bridge.store
    store.saveConfig({ dispatcher: { enabled: true, ownerUserId: 'owner' } })
    store.saveConfig({ autoStart: false })
    const mark = store.markSeenIds.bind(store)
    store.markSeenIds = ids => {
      const q = JSON.parse(fs.readFileSync(store.filePath('dispatch-queue.json'), 'utf8'))
      assert.ok(q.tasks.some((t: any) => t.items[0].msgId === ids[0]))
      return ids.includes('b') ? { ok: false, corrupt: true, count: 1 } : mark(ids)
    }
    await bridge.start()
    await waitUntil(() => fs.existsSync(store.filePath('errors.log')), 1800, 'second seen failure')
    assert.equal(store.getSyncBuf(), 'one')
    assert.deepEqual(store.loadSeenIds().ids, ['a'])
    const queue = JSON.parse(fs.readFileSync(store.filePath('dispatch-queue.json'), 'utf8'))
    assert.equal(queue.tasks.length, 2)
    assert.equal(queue.tasks[0].status, 'dispatching')
    assert.ok(queue.tasks[0].orcaRetryReqId)
    assert.equal(syncCalls, 0)
  } finally {
    release()
    await bridge.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('dispatcher: rollback while watching a late read routes new questions to Home', async () => {
  const root = tempDir('weixin-late-read-')
  const f = dispatcherFixture(root)
  let bridge = f.bridge()
  try {
    saveBoundAccount(bridge)
    bridge.store.saveConfig({ dispatcher: { enabled: true, ownerUserId: 'owner', timeoutMs: 50 } })
    f.msgs.push(ownerMessage('read', '/p 当前天气'))
    await bridge.start()
    await waitUntil(() => f.calls.length === 1, 1500, 'read dispatched')
    await new Promise(resolve => setTimeout(resolve, 65))
    await bridge.stop()
    assert.equal(f.sent.length, 1)
    bridge.store.saveConfig({ dispatcher: { enabled: false } })
    f.msgs.push(ownerMessage('legacy', '主窗口'))
    bridge = f.bridge()
    await bridge.start()
    await waitUntil(() => f.calls.length === 2, 1800, 'old Home routing')
    assert.ok(!f.calls[1].includes('--chat'))
    f.inbox.push(answer(1), answer(2))
    await bridge.stop()
    assert.deepEqual(f.sent.slice(1), ['【#1 迟到回复】\n答案1', '答案2'])
  } finally {
    await bridge.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('dispatcher: expiring a 24h watch drops old mail and never routes the replacement to a dirty chat', async () => {
  const root = tempDir('weixin-expired-watch-')
  const f = dispatcherFixture(root)
  let bridge = f.bridge()
  try {
    saveBoundAccount(bridge)
    const store = bridge.store
    store.saveConfig({ dispatcher: { enabled: true, ownerUserId: 'owner' } })
    f.msgs.push(ownerMessage('a', '/p 独立问题'))
    await bridge.start()
    await waitUntil(() => bridge.getPendingRequests().length === 1, 2000, 'first request')
    await bridge.stop()
    const queue = JSON.parse(fs.readFileSync(store.filePath('dispatch-queue.json'), 'utf8'))
    queue.tasks[0].deadline = Date.now() - 86_400_001
    store.writeJsonSecure('dispatch-queue.json', queue)
    f.msgs.push(ownerMessage('b', '只读 新问题'))
    f.inbox.push(answer(1))
    bridge = f.bridge()
    await bridge.start()
    await waitUntil(() => f.calls.length === 2, 2200, 'replacement')
    assert.ok(f.calls[1].includes('new'))
    assert.ok(!f.calls[1].includes('chat-1'))
    f.inbox.push(answer(2))
    await bridge.stop()
    assert.deepEqual(f.sent, ['【#2 只读 新问题】\n答案2'])
    assert.equal(bridge.getPendingRequests().length, 0)
  } finally {
    await bridge.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
