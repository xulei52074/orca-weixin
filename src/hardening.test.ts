import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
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
