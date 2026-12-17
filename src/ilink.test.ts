import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import {
  MessageItemType,
  STALE_TOKEN_ERRCODE,
  WeixinSendError,
  decryptAesEcb,
  detectUploadMediaType,
  downloadInboundMedia,
  encryptAesEcb,
  extractMessageContent,
  getUpdates,
  parseAesKey,
  parseWeixinApiJson,
  pollQRStatus,
  sendMediaFile,
  sendText,
  splitLongText,
  UploadMediaType,
  type FetchLike
} from './ilink'

test('parseWeixinApiJson preserves 64-bit unsigned IDs without precision loss', () => {
  const raw = `{
    "ret": 0,
    "message_id": 18446744073709551615,
    "msgs": [
      {
        "message_id": 9007199254740993123,
        "seq": 42,
        "item_list": [
          {
            "type": 1,
            "msg_id": 12345678901234567890,
            "svr_id": 9876543210987654321,
            "text_item": { "text": "value with \\"message_id\\": 999 inside string" }
          }
        ]
      }
    ]
  }`

  const parsed = parseWeixinApiJson<{
    ret: number
    message_id: string
    msgs: Array<{
      message_id: string
      seq: number
      item_list: Array<{ msg_id: string; svr_id: string; text_item: { text: string } }>
    }>
  }>(raw)

  assert.equal(parsed.ret, 0)
  assert.equal(parsed.message_id, '18446744073709551615')
  assert.equal(parsed.msgs[0].message_id, '9007199254740993123')
  assert.equal(parsed.msgs[0].seq, 42)
  assert.equal(parsed.msgs[0].item_list[0].msg_id, '12345678901234567890')
  assert.equal(parsed.msgs[0].item_list[0].svr_id, '9876543210987654321')
  assert.equal(
    parsed.msgs[0].item_list[0].text_item.text,
    'value with "message_id": 999 inside string'
  )
})

test('splitLongText chunks long replies cleanly along paragraph/line boundaries', () => {
  const short = 'hello wechat'
  assert.deepEqual(splitLongText(short, 100), ['hello wechat'])

  const para1 = 'A'.repeat(60)
  const para2 = 'B'.repeat(60)
  const chunks = splitLongText(`${para1}\n\n${para2}`, 80)
  assert.equal(chunks.length, 2)
  assert.equal(chunks[0], para1)
  assert.equal(chunks[1], para2)
})

test('extractMessageContent extracts text, voice STT, ref_msg quote, and media items', () => {
  const extracted = extractMessageContent({
    item_list: [
      {
        type: MessageItemType.TEXT,
        text_item: { text: '看下这个截图' },
        ref_msg: {
          title: '历史消息',
          message_item: { text_item: { text: '之前的报错日志' } }
        }
      },
      {
        type: MessageItemType.VOICE,
        voice_item: { text: '请帮我总结一下' }
      },
      {
        type: MessageItemType.IMAGE,
        image_item: { media: { encrypt_query_param: 'enc123' } }
      }
    ]
  })

  assert.equal(extracted.text, '看下这个截图\n[语音转文字] 请帮我总结一下')
  assert.equal(extracted.quoteSummary, '历史消息 | 之前的报错日志')
  assert.equal(extracted.mediaItems.length, 1)
  assert.equal(extracted.mediaItems[0].type, MessageItemType.IMAGE)
})

test('AES-128-ECB encryption, key parsing, media upload & inbound download roundtrip', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-weixin-ilink-'))
  try {
    const key = crypto.randomBytes(16)
    const rawKeyB64 = key.toString('base64')
    const hexKeyB64 = Buffer.from(key.toString('hex'), 'utf-8').toString('base64')
    assert.deepEqual(parseAesKey(rawKeyB64), key)
    assert.deepEqual(parseAesKey(hexKeyB64), key)

    const samplePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
    const encrypted = encryptAesEcb(samplePng, key)
    assert.deepEqual(decryptAesEcb(encrypted, key), samplePng)

    assert.equal(detectUploadMediaType('photo.png'), UploadMediaType.IMAGE)
    assert.equal(detectUploadMediaType('clip.mp4'), UploadMediaType.VIDEO)
    assert.equal(detectUploadMediaType('report.pdf'), UploadMediaType.FILE)

    // Mock CDN upload + sendmessage flow
    const srcImgPath = path.join(tmpDir, 'test.png')
    fs.writeFileSync(srcImgPath, samplePng)
    let uploadedCiphertext: Buffer | null = null
    let uploadedAesKeyHex = ''

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input)
      if (url.includes('ilink/bot/getuploadurl')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { aeskey: string }
        uploadedAesKeyHex = body.aeskey
        return new Response(
          JSON.stringify({ upload_full_url: 'https://mock-cdn.local/upload/1' }),
          { status: 200 }
        )
      }
      if (url === 'https://mock-cdn.local/upload/1') {
        uploadedCiphertext = Buffer.from(init?.body as Uint8Array)
        return new Response('', {
          status: 200,
          headers: { 'x-encrypted-param': 'dl_param_abc' }
        })
      }
      if (url.includes('ilink/bot/sendmessage')) {
        return new Response('{"ret":0,"message_id":9007199254740993999}', { status: 200 })
      }
      if (url.includes('download?encrypted_query_param=dl_param_abc')) {
        return new Response(uploadedCiphertext ? new Uint8Array(uploadedCiphertext) : new Uint8Array(), {
          status: 200
        })
      }
      return new Response('not found', { status: 404 })
    }

    const sendRes = await sendMediaFile({
      token: 'tok-1',
      to: 'wx_user_1',
      filePath: srcImgPath,
      fetchFn: mockFetch
    })
    assert.equal(sendRes.serverMessageId, '9007199254740993999')
    assert.ok(uploadedCiphertext)

    // Download & decrypt inbound image using the uploaded ciphertext + key
    const inboundDir = path.join(tmpDir, 'inbound')
    const downloaded = await downloadInboundMedia(
      {
        type: MessageItemType.IMAGE,
        image_item: {
          media: {
            encrypt_query_param: 'dl_param_abc',
            aes_key: Buffer.from(uploadedAesKeyHex, 'utf-8').toString('base64')
          }
        }
      },
      inboundDir,
      'https://mock-cdn.local',
      mockFetch
    )
    assert.ok(downloaded)
    assert.equal(downloaded.kind, 'image')
    assert.ok(downloaded.path.endsWith('.png'))
    assert.deepEqual(fs.readFileSync(downloaded.path), samplePng)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('pollQRStatus & getUpdates handle redirect, verify_code, and -14 stale token', async () => {
  const seenUrls: string[] = []
  const mockFetch: FetchLike = async (input) => {
    const url = String(input)
    seenUrls.push(url)
    if (url.includes('verify_code=8842')) {
      return new Response(
        JSON.stringify({
          status: 'confirmed',
          ilink_bot_id: 'bot_42',
          bot_token: 'secret_tok',
          ilink_user_id: 'wx_owner@im.wechat'
        }),
        { status: 200 }
      )
    }
    if (url.includes('get_qrcode_status')) {
      return new Response(
        JSON.stringify({ status: 'scaned_but_redirect', redirect_host: 'idc2.weixin.qq.com' }),
        { status: 200 }
      )
    }
    if (url.includes('ilink/bot/getupdates')) {
      return new Response(
        JSON.stringify({ ret: STALE_TOKEN_ERRCODE, errcode: STALE_TOKEN_ERRCODE, errmsg: 'expired' }),
        { status: 200 }
      )
    }
    return new Response('{}', { status: 200 })
  }

  const redir = await pollQRStatus({ qrcode: 'qr-1', fetchFn: mockFetch })
  assert.equal(redir.status, 'scaned_but_redirect')
  assert.equal(redir.redirect_host, 'idc2.weixin.qq.com')

  const confirmed = await pollQRStatus({
    baseUrl: `https://${redir.redirect_host}`,
    qrcode: 'qr-1',
    verifyCode: '8842',
    fetchFn: mockFetch
  })
  assert.equal(confirmed.status, 'confirmed')
  assert.equal(confirmed.ilink_bot_id, 'bot_42')
  assert.ok(seenUrls[1].startsWith('https://idc2.weixin.qq.com/'))

  const updates = await getUpdates({ token: 'old-tok', fetchFn: mockFetch })
  assert.equal(updates.errcode, STALE_TOKEN_ERRCODE)
})

test('downloadInboundMedia resumes with HTTP Range after a truncated body and verifies completeness', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-weixin-media-resume-'))
  try {
    const key = crypto.randomBytes(16)
    const plaintext = crypto.randomBytes(4096)
    const ciphertext = encryptAesEcb(plaintext, key)
    const keyB64 = Buffer.from(key.toString('hex'), 'utf-8').toString('base64')
    const cut = Math.floor(ciphertext.length / 2)
    const item = {
      type: MessageItemType.IMAGE,
      image_item: { media: { full_url: 'https://cdn.test/resume', aes_key: keyB64 } }
    }

    const ranges: Array<string | null> = []
    const mockFetch: FetchLike = async (_input, init) => {
      const headers = new Headers(init?.headers as HeadersInit | undefined)
      const range = headers.get('range')
      ranges.push(range)
      if (!range) {
        return new Response(new Uint8Array(ciphertext.subarray(0, cut)), {
          status: 200,
          headers: { 'Content-Length': String(ciphertext.length) }
        })
      }
      const start = Number(String(range).replace(/^bytes=/, '').replace(/-$/, ''))
      const rest = ciphertext.subarray(start)
      return new Response(new Uint8Array(rest), {
        status: 206,
        headers: {
          'Content-Length': String(rest.length),
          'Content-Range': `bytes ${start}-${ciphertext.length - 1}/${ciphertext.length}`
        }
      })
    }
    const sleeps: number[] = []
    const dl = await downloadInboundMedia(item, path.join(tmpDir, 'inbound'), 'https://cdn.test', mockFetch, {
      retryBaseDelayMs: 10,
      sleep: async (ms) => {
        sleeps.push(ms)
      }
    })
    assert.ok(dl)
    assert.deepEqual(fs.readFileSync(dl!.path), plaintext)
    assert.deepEqual(ranges, [null, `bytes=${cut}-`])
    assert.deepEqual(sleeps, [10])

    // Server ignoring Range (200 full body on retry) still completes cleanly.
    let attempt = 0
    const ignoreRangeFetch: FetchLike = async () => {
      attempt += 1
      if (attempt === 1) {
        return new Response(new Uint8Array(ciphertext.subarray(0, cut)), {
          status: 200,
          headers: { 'Content-Length': String(ciphertext.length) }
        })
      }
      return new Response(new Uint8Array(ciphertext), {
        status: 200,
        headers: { 'Content-Length': String(ciphertext.length) }
      })
    }
    const dl2 = await downloadInboundMedia(item, path.join(tmpDir, 'inbound2'), 'https://cdn.test', ignoreRangeFetch, {
      retryBaseDelayMs: 0,
      sleep: async () => {}
    })
    assert.ok(dl2)
    assert.deepEqual(fs.readFileSync(dl2!.path), plaintext)
    assert.equal(attempt, 2)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('downloadInboundMedia backs off exponentially and rejects permanently truncated media without writing a file', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-weixin-media-fail-'))
  try {
    const key = crypto.randomBytes(16)
    const ciphertext = encryptAesEcb(crypto.randomBytes(2048), key)
    const keyB64 = Buffer.from(key.toString('hex'), 'utf-8').toString('base64')
    const cut = Math.floor(ciphertext.length / 3)
    const item = {
      type: MessageItemType.FILE,
      file_item: {
        file_name: 'report.pdf',
        media: { full_url: 'https://cdn.test/truncated', aes_key: keyB64 }
      }
    }
    const mockFetch: FetchLike = async () =>
      new Response(new Uint8Array(ciphertext.subarray(0, cut)), {
        status: 200,
        headers: { 'Content-Length': String(ciphertext.length) }
      })
    const sleeps: number[] = []
    let failed = false
    try {
      await downloadInboundMedia(item, path.join(tmpDir, 'inbound'), 'https://cdn.test', mockFetch, {
        maxAttempts: 4,
        retryBaseDelayMs: 10,
        sleep: async (ms) => {
          sleeps.push(ms)
        }
      })
    } catch (err) {
      failed = true
      assert.match(String((err as Error).message), /incomplete download after 4 attempts/)
    }
    assert.equal(failed, true)
    assert.deepEqual(sleeps, [10, 20, 40])
    const inboundDir = path.join(tmpDir, 'inbound')
    assert.deepEqual(fs.existsSync(inboundDir) ? fs.readdirSync(inboundDir) : [], [])
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('sendText retries once without context_token on stale-token responses, reusing the same client_id', async () => {
  const calls: Array<{ url: string; body: Record<string, any> }> = []
  let step = 0
  const mockFetch: FetchLike = async (input, init) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) })
    step += 1
    if (step === 1) return Response.json({ ret: -2, errmsg: 'prepare failed' })
    return Response.json({ ret: 0, message_id: 'msg-ok-1' })
  }
  const results = await sendText({
    baseUrl: 'https://example.invalid',
    token: 'tok',
    to: 'owner',
    text: 'hello',
    contextToken: 'ctx-stale',
    fetchFn: mockFetch
  })
  assert.equal(calls.length, 2)
  assert.equal(calls[0].body.msg.context_token, 'ctx-stale')
  assert.equal(calls[1].body.msg.context_token, undefined)
  assert.equal(calls[0].body.msg.client_id, calls[1].body.msg.client_id)
  assert.equal(results[0].clientId, calls[0].body.msg.client_id)
  assert.equal(results[0].serverMessageId, 'msg-ok-1')

  // code=0 but "prepare failed" is still the stale-token signature.
  const calls2: Array<Record<string, any>> = []
  let step2 = 0
  const mockFetch2: FetchLike = async (_input, init) => {
    calls2.push(JSON.parse(String(init?.body ?? '{}')))
    step2 += 1
    if (step2 === 1) return Response.json({ ret: 0, code: 0, errmsg: 'prepare failed' })
    return Response.json({ ret: 0, message_id: 'msg-ok-2' })
  }
  const res2 = await sendText({
    baseUrl: 'https://example.invalid',
    token: 'tok',
    to: 'owner',
    text: 'hello again',
    contextToken: 'ctx-stale',
    fetchFn: mockFetch2
  })
  assert.equal(calls2.length, 2)
  assert.equal(calls2[0].msg.client_id, calls2[1].msg.client_id)
  assert.equal(calls2[1].msg.context_token, undefined)
  assert.equal(res2[0].serverMessageId, 'msg-ok-2')
})

test('sendText does not retry token_expired (-14) and surfaces the failure', async () => {
  let count = 0
  const mockFetch: FetchLike = async () => {
    count += 1
    return Response.json({ ret: -14, errmsg: 'expired' })
  }
  let error: unknown = null
  try {
    await sendText({
      baseUrl: 'https://example.invalid',
      token: 'tok',
      to: 'owner',
      text: 'hi',
      contextToken: 'ctx',
      fetchFn: mockFetch
    })
  } catch (err) {
    error = err
  }
  assert.ok(error instanceof WeixinSendError)
  assert.equal((error as WeixinSendError).outcome, 'token_expired')
  assert.equal(count, 1)
})
