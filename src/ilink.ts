import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { IlinkRateLimitError, isRateLimited, readIlinkSendBody } from './ilink-limit.mjs'

export const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com'
export const DEFAULT_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'
export const DEFAULT_BOT_TYPE = '3'
export const STALE_TOKEN_ERRCODE = -14

const CHANNEL_VERSION = '2.4.10'
const ILINK_APP_ID = 'bot'
const ILINK_APP_CLIENT_VERSION = ((2 & 0xff) << 16) | ((4 & 0xff) << 8) | (10 & 0xff)
const DEFAULT_BOT_AGENT = 'OpenClaw'

const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000
const DEFAULT_API_TIMEOUT_MS = 15_000
const DEFAULT_CONFIG_TIMEOUT_MS = 10_000

export const UploadMediaType = {
  IMAGE: 1,
  VIDEO: 2,
  FILE: 3,
  VOICE: 4
} as const

export const MessageType = {
  NONE: 0,
  USER: 1,
  BOT: 2
} as const

export const MessageItemType = {
  NONE: 0,
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5
} as const

export const MessageState = {
  NEW: 0,
  GENERATING: 1,
  FINISH: 2
} as const

export const TypingStatus = {
  TYPING: 1,
  CANCEL: 2
} as const

export type FetchLike = typeof fetch

export interface MediaRef {
  encrypt_query_param?: string
  full_url?: string
  aes_key?: string
  encrypt_type?: number
}

export interface RefMessage {
  title?: string
  msg_id?: string
  svr_id?: string
  message_item?: {
    msg_id?: string
    type?: number
    text_item?: { text?: string }
  }
  partial_text?: {
    start?: string
    end?: string
    startindex?: number
    endindex?: number
  }
}

export interface WeixinMessageItem {
  type: number
  msg_id?: string
  text_item?: { text?: string }
  voice_item?: { text?: string }
  image_item?: { media?: MediaRef; aeskey?: string; mid_size?: number }
  file_item?: { media?: MediaRef; file_name?: string; len?: string }
  video_item?: { media?: MediaRef; video_size?: number }
  ref_msg?: RefMessage
}

export interface WeixinMessage {
  message_id?: string
  svr_id?: string
  seq?: number
  create_time_ms?: number
  from_user_id?: string
  to_user_id?: string
  message_type?: number
  context_token?: string
  item_list?: WeixinMessageItem[]
}

export interface QRCodeResponse {
  qrcode: string
  qrcode_img_content: string
  ret?: number
  errmsg?: string
}

export interface QRStatusResponse {
  status:
    | 'wait'
    | 'scaned'
    | 'scaned_but_redirect'
    | 'need_verifycode'
    | 'expired'
    | 'verify_code_blocked'
    | 'binded_redirect'
    | 'confirmed'
  redirect_host?: string
  ilink_bot_id?: string
  bot_token?: string
  baseurl?: string
  ilink_user_id?: string
  _transientError?: string
}

export interface GetUpdatesResponse {
  ret?: number
  errcode?: number
  errmsg?: string
  msgs?: WeixinMessage[]
  get_updates_buf?: string
  longpolling_timeout_ms?: number
}

export interface DownloadedMedia {
  kind: 'image' | 'file' | 'video'
  path: string
  fileName?: string
}

export interface ExtractedQuoteRef {
  msgId?: string
  svrId?: string
  title?: string
  text?: string
  fragment?: { start?: string; end?: string }
}

export interface ExtractedMessageContent {
  text: string
  quoteSummary: string
  mediaItems: WeixinMessageItem[]
  quoteRef?: ExtractedQuoteRef
}

export function buildBaseInfo(): { channel_version: string; bot_agent: string } {
  return {
    channel_version: CHANNEL_VERSION,
    bot_agent: DEFAULT_BOT_AGENT
  }
}

function ensureTrailingSlash(url: string): string {
  return url.endsWith('/') ? url : `${url}/`
}

function randomWechatUin(): string {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0)
  return Buffer.from(String(uint32), 'utf-8').toString('base64')
}

function buildCommonHeaders(): Record<string, string> {
  return {
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': String(ILINK_APP_CLIENT_VERSION)
  }
}

function buildPostHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': randomWechatUin(),
    ...buildCommonHeaders()
  }
  if (token?.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`
  }
  return headers
}

const LOSSLESS_ID_FIELDS = new Set(['message_id', 'msg_id', 'svr_id'])

/**
 * Lossless uint64 JSON parser for WeChat iLink API responses.
 * Converts raw integer values of `message_id`, `msg_id`, and `svr_id` into decimal strings
 * before `JSON.parse` so 64-bit unsigned IDs never lose precision in IEEE 754 floats.
 */
export function parseWeixinApiJson<T = Record<string, unknown>>(rawText: string): T {
  let output = ''
  let index = 0
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index++]
      continue
    }
    const stringStart = index
    index++
    let escaped = false
    while (index < rawText.length) {
      const ch = rawText[index++]
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') break
    }
    const stringToken = rawText.slice(stringStart, index)
    output += stringToken

    let cursor = index
    while (/\s/.test(rawText[cursor] ?? '')) cursor++
    if (rawText[cursor] !== ':') continue

    let key: unknown
    try {
      key = JSON.parse(stringToken)
    } catch {
      continue
    }
    if (typeof key !== 'string' || !LOSSLESS_ID_FIELDS.has(key)) continue

    output += rawText.slice(index, cursor + 1)
    cursor++
    while (/\s/.test(rawText[cursor] ?? '')) {
      output += rawText[cursor++]
    }
    const numberStart = cursor
    if (rawText[cursor] === '-') cursor++
    while (/\d/.test(rawText[cursor] ?? '')) cursor++
    if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === '-')) {
      output += `"${rawText.slice(numberStart, cursor)}"`
      index = cursor
    } else {
      index = numberStart
    }
  }
  return JSON.parse(output) as T
}

export async function apiGetFetch(opts: {
  baseUrl: string
  endpoint: string
  timeoutMs?: number
  abortSignal?: AbortSignal
  fetchFn?: FetchLike
}): Promise<string> {
  const { baseUrl, endpoint, timeoutMs, abortSignal, fetchFn = fetch } = opts
  const url = new URL(endpoint, ensureTrailingSlash(baseUrl))
  const controller = new AbortController()
  const timer = timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : undefined
  const onAbort = () => controller.abort()
  if (abortSignal) {
    if (abortSignal.aborted) controller.abort()
    else abortSignal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    const res = await fetchFn(url.toString(), {
      method: 'GET',
      headers: buildCommonHeaders(),
      signal: controller.signal
    })
    const rawText = await res.text()
    if (!res.ok) {
      throw new Error(`GET ${endpoint} HTTP ${res.status}: ${rawText}`)
    }
    return rawText
  } finally {
    if (timer) clearTimeout(timer)
    if (abortSignal) abortSignal.removeEventListener('abort', onAbort)
  }
}

export async function apiPostFetch(opts: {
  baseUrl: string
  endpoint: string
  body: string
  token?: string
  timeoutMs?: number
  abortSignal?: AbortSignal
  fetchFn?: FetchLike
}): Promise<string> {
  const { baseUrl, endpoint, body, token, timeoutMs, abortSignal, fetchFn = fetch } = opts
  const url = new URL(endpoint, ensureTrailingSlash(baseUrl))
  const controller = new AbortController()
  const timer = timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : undefined
  const onAbort = () => controller.abort()
  if (abortSignal) {
    if (abortSignal.aborted) controller.abort()
    else abortSignal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    const res = await fetchFn(url.toString(), {
      method: 'POST',
      headers: buildPostHeaders(token),
      body,
      signal: controller.signal
    })
    const rawText = endpoint === 'ilink/bot/sendmessage' || endpoint === 'ilink/bot/getuploadurl'
      ? await readIlinkSendBody(res)
      : await res.text()
    if (!res.ok) {
      throw new Error(`POST ${endpoint} HTTP ${res.status}: ${rawText}`)
    }
    return rawText
  } finally {
    if (timer) clearTimeout(timer)
    if (abortSignal) abortSignal.removeEventListener('abort', onAbort)
  }
}

export async function fetchQRCode(
  opts: {
    baseUrl?: string
    botType?: string
    localTokens?: string[]
    fetchFn?: FetchLike
  } = {}
): Promise<QRCodeResponse> {
  const {
    baseUrl = DEFAULT_BASE_URL,
    botType = DEFAULT_BOT_TYPE,
    localTokens = [],
    fetchFn = fetch
  } = opts
  const rawText = await apiPostFetch({
    baseUrl,
    endpoint: `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
    body: JSON.stringify({ local_token_list: localTokens }),
    timeoutMs: DEFAULT_API_TIMEOUT_MS,
    fetchFn
  })
  return JSON.parse(rawText) as QRCodeResponse
}

export async function pollQRStatus(opts: {
  baseUrl?: string
  qrcode: string
  verifyCode?: string
  abortSignal?: AbortSignal
  fetchFn?: FetchLike
}): Promise<QRStatusResponse> {
  const {
    baseUrl = DEFAULT_BASE_URL,
    qrcode,
    verifyCode,
    abortSignal,
    fetchFn = fetch
  } = opts
  try {
    let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`
    if (verifyCode) {
      endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`
    }
    const rawText = await apiGetFetch({
      baseUrl,
      endpoint,
      timeoutMs: DEFAULT_LONG_POLL_TIMEOUT_MS,
      abortSignal,
      fetchFn
    })
    return JSON.parse(rawText) as QRStatusResponse
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { status: 'wait' }
    }
    return { status: 'wait', _transientError: String(err) }
  }
}

export async function getUpdates(opts: {
  baseUrl?: string
  token: string
  getUpdatesBuf?: string
  timeoutMs?: number
  abortSignal?: AbortSignal
  fetchFn?: FetchLike
}): Promise<GetUpdatesResponse> {
  const {
    baseUrl = DEFAULT_BASE_URL,
    token,
    getUpdatesBuf = '',
    timeoutMs = DEFAULT_LONG_POLL_TIMEOUT_MS,
    abortSignal,
    fetchFn = fetch
  } = opts
  try {
    const rawText = await apiPostFetch({
      baseUrl,
      endpoint: 'ilink/bot/getupdates',
      body: JSON.stringify({
        get_updates_buf: getUpdatesBuf ?? '',
        base_info: buildBaseInfo()
      }),
      token,
      timeoutMs,
      abortSignal,
      fetchFn
    })
    return parseWeixinApiJson<GetUpdatesResponse>(rawText)
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { ret: 0, msgs: [], get_updates_buf: getUpdatesBuf }
    }
    throw err
  }
}

export async function notifyStart(opts: {
  baseUrl?: string
  token: string
  fetchFn?: FetchLike
}): Promise<Record<string, unknown>> {
  const { baseUrl = DEFAULT_BASE_URL, token, fetchFn = fetch } = opts
  const rawText = await apiPostFetch({
    baseUrl,
    endpoint: 'ilink/bot/msg/notifystart',
    body: JSON.stringify({ base_info: buildBaseInfo() }),
    token,
    timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS,
    fetchFn
  })
  return JSON.parse(rawText) as Record<string, unknown>
}

export async function notifyStop(opts: {
  baseUrl?: string
  token: string
  fetchFn?: FetchLike
}): Promise<Record<string, unknown>> {
  const { baseUrl = DEFAULT_BASE_URL, token, fetchFn = fetch } = opts
  const rawText = await apiPostFetch({
    baseUrl,
    endpoint: 'ilink/bot/msg/notifystop',
    body: JSON.stringify({ base_info: buildBaseInfo() }),
    token,
    timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS,
    fetchFn
  })
  return JSON.parse(rawText) as Record<string, unknown>
}

export async function getConfig(opts: {
  baseUrl?: string
  token: string
  ilinkUserId: string
  contextToken?: string
  fetchFn?: FetchLike
}): Promise<{ typing_ticket?: string; [key: string]: unknown }> {
  const { baseUrl = DEFAULT_BASE_URL, token, ilinkUserId, contextToken, fetchFn = fetch } = opts
  const rawText = await apiPostFetch({
    baseUrl,
    endpoint: 'ilink/bot/getconfig',
    body: JSON.stringify({
      ilink_user_id: ilinkUserId,
      context_token: contextToken,
      base_info: buildBaseInfo()
    }),
    token,
    timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS,
    fetchFn
  })
  return JSON.parse(rawText) as { typing_ticket?: string; [key: string]: unknown }
}

export async function sendTyping(opts: {
  baseUrl?: string
  token: string
  ilinkUserId: string
  typingTicket: string
  status?: number
  fetchFn?: FetchLike
}): Promise<void> {
  const {
    baseUrl = DEFAULT_BASE_URL,
    token,
    ilinkUserId,
    typingTicket,
    status = TypingStatus.TYPING,
    fetchFn = fetch
  } = opts
  if (!typingTicket || !ilinkUserId) return
  await apiPostFetch({
    baseUrl,
    endpoint: 'ilink/bot/sendtyping',
    body: JSON.stringify({
      ilink_user_id: ilinkUserId,
      typing_ticket: typingTicket,
      status,
      base_info: buildBaseInfo()
    }),
    token,
    timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS,
    fetchFn
  })
}

export function generateClientId(): string {
  return `orca-weixin-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
}

export interface SendResponse {
  code?: number
  ret?: number
  errcode?: number
  errmsg?: string
  message_id?: string
  [key: string]: unknown
}

export type SendOutcome = 'ok' | 'token_expired' | 'app_error' | 'rate_limited'

export class WeixinSendError extends Error {
  readonly outcome: 'token_expired' | 'app_error' | 'network'
  readonly response?: SendResponse
  readonly attempts: number

  constructor(
    message: string,
    outcome: 'token_expired' | 'app_error' | 'network',
    response?: SendResponse,
    attempts = 1
  ) {
    super(message)
    this.name = 'WeixinSendError'
    this.outcome = outcome
    this.response = response
    this.attempts = attempts
  }
}

export function classifySendResponse(resp: SendResponse): SendOutcome {
  if (isRateLimited(resp)) return 'rate_limited'
  if (
    resp.code === STALE_TOKEN_ERRCODE ||
    resp.ret === STALE_TOKEN_ERRCODE ||
    resp.errcode === STALE_TOKEN_ERRCODE
  ) {
    return 'token_expired'
  }
  const hasError =
    (resp.code !== undefined && resp.code !== 0) ||
    (resp.ret !== undefined && resp.ret !== 0) ||
    (resp.errcode !== undefined && resp.errcode !== 0)
  return hasError ? 'app_error' : 'ok'
}

/** Only retry a stale context. A quota refusal applies with or without it. */
export function sendNeedsTokenlessRetry(resp: SendResponse): boolean {
  const outcome = classifySendResponse(resp)
  if (outcome === 'rate_limited' || outcome === 'token_expired') return false
  if ([resp.ret, resp.code, resp.errcode].includes(-2)) return true
  return /prepare failed/i.test(String(resp.errmsg ?? ''))
}

function describeSendFailure(resp: SendResponse): string {
  return `sendMessage ret=${resp.ret ?? 0} code=${resp.code ?? 0} errcode=${resp.errcode ?? 0} errmsg=${resp.errmsg ?? '(none)'}`
}

export function splitLongText(text: string, maxChars = 3600): string[] {
  if (text.length <= maxChars) return [text]
  const chunks: string[] = []
  let rest = text
  while (rest.length > maxChars) {
    let idx = rest.lastIndexOf('\n\n', maxChars)
    if (idx < maxChars * 0.4) idx = rest.lastIndexOf('\n', maxChars)
    if (idx < maxChars * 0.4) idx = maxChars
    chunks.push(rest.slice(0, idx).trimEnd())
    rest = rest.slice(idx).trimStart()
  }
  if (rest) chunks.push(rest)
  return chunks
}

export async function sendMessageItem(opts: {
  baseUrl?: string
  token: string
  to: string
  item: WeixinMessageItem
  contextToken?: string
  fetchFn?: FetchLike
  clientId?: string
  /** Retry once without context_token when the server reports a stale token. */
  fallbackWithoutToken?: boolean
}): Promise<{ clientId: string; serverMessageId?: string; attempts: number }> {
  const {
    baseUrl = DEFAULT_BASE_URL,
    token,
    to,
    item,
    contextToken,
    fetchFn = fetch,
    clientId: providedClientId,
    fallbackWithoutToken = false
  } = opts
  const clientId = providedClientId ?? generateClientId()
  const postOnce = async (ctxToken?: string): Promise<SendResponse> => {
    const rawText = await apiPostFetch({
      baseUrl,
      endpoint: 'ilink/bot/sendmessage',
      body: JSON.stringify({
        msg: {
          from_user_id: '',
          to_user_id: to,
          client_id: clientId,
          message_type: MessageType.BOT,
          message_state: MessageState.FINISH,
          item_list: [item],
          context_token: ctxToken || undefined
        },
        base_info: buildBaseInfo()
      }),
      token,
      timeoutMs: DEFAULT_API_TIMEOUT_MS,
      fetchFn
    })
    return parseWeixinApiJson<SendResponse>(rawText)
  }

  let attempts = 1
  let resp: SendResponse
  try {
    resp = await postOnce(contextToken)
  } catch (err) {
    if (err instanceof IlinkRateLimitError) throw err
    throw new WeixinSendError(`sendMessage network error: ${String(err)}`, 'network', undefined, attempts)
  }
  let outcome = classifySendResponse(resp)
  if (outcome === 'token_expired') {
    throw new WeixinSendError('sendMessage token expired (-14)', 'token_expired', resp, attempts)
  }
  if (fallbackWithoutToken && contextToken && sendNeedsTokenlessRetry(resp)) {
    attempts = 2
    try {
      resp = await postOnce(undefined)
    } catch (err) {
      if (err instanceof IlinkRateLimitError) {
        err.attempts = attempts
        throw err
      }
      throw new WeixinSendError(`sendMessage network error: ${String(err)}`, 'network', undefined, attempts)
    }
    outcome = classifySendResponse(resp)
    if (outcome === 'token_expired') {
      throw new WeixinSendError('sendMessage token expired (-14)', 'token_expired', resp, attempts)
    }
  }
  if (outcome !== 'ok') {
    throw new WeixinSendError(describeSendFailure(resp), 'app_error', resp, attempts)
  }
  return { clientId, serverMessageId: resp.message_id, attempts }
}

export async function sendText(opts: {
  baseUrl?: string
  token: string
  to: string
  text: string
  contextToken?: string
  fetchFn?: FetchLike
  fallbackWithoutToken?: boolean
}): Promise<{ clientId: string; serverMessageId?: string; attempts?: number }[]> {
  const {
    baseUrl = DEFAULT_BASE_URL,
    token,
    to,
    text,
    contextToken,
    fetchFn = fetch,
    fallbackWithoutToken = true
  } = opts
  const chunks = splitLongText(String(text ?? '').trim())
  const results: { clientId: string; serverMessageId?: string; attempts?: number }[] = []
  for (const chunk of chunks) {
    if (!chunk) continue
    const r = await sendMessageItem({
      baseUrl,
      token,
      to,
      item: { type: MessageItemType.TEXT, text_item: { text: chunk } },
      contextToken,
      fetchFn,
      fallbackWithoutToken
    })
    results.push(r)
  }
  return results
}

// ---------------------------------------------------------------------------
// AES-128-ECB Media Upload & Download
// ---------------------------------------------------------------------------

export function encryptAesEcb(plaintext: Buffer, key: Buffer): Buffer {
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(plaintext), cipher.final()])
}

export function decryptAesEcb(ciphertext: Buffer, key: Buffer): Buffer {
  const decipher = crypto.createDecipheriv('aes-128-ecb', key, null)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

function aesEcbPaddedSize(plaintextSize: number): number {
  return Math.ceil((plaintextSize + 1) / 16) * 16
}

export function parseAesKey(aesKeyBase64: string): Buffer {
  const decoded = Buffer.from(aesKeyBase64, 'base64')
  if (decoded.length === 16) return decoded
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString('ascii'))) {
    return Buffer.from(decoded.toString('ascii'), 'hex')
  }
  throw new Error(`Unsupported aes_key format (decoded length=${decoded.length})`)
}

export function detectUploadMediaType(filePath: string): number {
  const ext = path.extname(filePath).toLowerCase()
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(ext)) {
    return UploadMediaType.IMAGE
  }
  if (['.mp4', '.mov', '.m4v'].includes(ext)) {
    return UploadMediaType.VIDEO
  }
  return UploadMediaType.FILE
}

export async function sendMediaFile(opts: {
  baseUrl?: string
  cdnBaseUrl?: string
  token: string
  to: string
  filePath: string
  contextToken?: string
  fetchFn?: FetchLike
  clientId?: string
  fallbackWithoutToken?: boolean
}): Promise<{ clientId: string; serverMessageId?: string; attempts?: number }> {
  const {
    baseUrl = DEFAULT_BASE_URL,
    cdnBaseUrl = DEFAULT_CDN_BASE_URL,
    token,
    to,
    filePath,
    contextToken,
    fetchFn = fetch,
    clientId,
    fallbackWithoutToken = true
  } = opts
  const plaintext = await fsp.readFile(filePath)
  const rawsize = plaintext.length
  const rawfilemd5 = crypto.createHash('md5').update(plaintext).digest('hex')
  const filesize = aesEcbPaddedSize(rawsize)
  const filekey = crypto.randomBytes(16).toString('hex')
  const aeskey = crypto.randomBytes(16)
  const aeskeyHex = aeskey.toString('hex')
  const mediaType = detectUploadMediaType(filePath)

  const rawUploadResp = await apiPostFetch({
    baseUrl,
    endpoint: 'ilink/bot/getuploadurl',
    body: JSON.stringify({
      filekey,
      media_type: mediaType,
      to_user_id: to,
      rawsize,
      rawfilemd5,
      filesize,
      no_need_thumb: true,
      aeskey: aeskeyHex,
      base_info: buildBaseInfo()
    }),
    token,
    timeoutMs: DEFAULT_API_TIMEOUT_MS,
    fetchFn
  })
  const uploadResp = JSON.parse(rawUploadResp) as {
    upload_full_url?: string
    upload_param?: string
  }
  const cdnUrl = uploadResp.upload_full_url?.trim()
    ? uploadResp.upload_full_url.trim()
    : uploadResp.upload_param
      ? `${cdnBaseUrl}/upload?encrypted_query_param=${encodeURIComponent(uploadResp.upload_param)}&filekey=${encodeURIComponent(filekey)}`
      : null

  if (!cdnUrl) {
    throw new Error(`getUploadUrl returned no upload URL: ${rawUploadResp}`)
  }

  const ciphertext = encryptAesEcb(plaintext, aeskey)
  const cdnRes = await fetchFn(cdnUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: new Uint8Array(ciphertext)
  })
  if (!cdnRes.ok) {
    const errText = await cdnRes.text().catch(() => '')
    throw new Error(`CDN upload failed (${cdnRes.status}): ${errText}`)
  }
  const downloadEncryptedQueryParam = cdnRes.headers.get('x-encrypted-param')
  if (!downloadEncryptedQueryParam) {
    throw new Error('CDN upload response missing x-encrypted-param header')
  }

  const mediaRef: MediaRef = {
    encrypt_query_param: downloadEncryptedQueryParam,
    aes_key: Buffer.from(aeskeyHex, 'utf-8').toString('base64'),
    encrypt_type: 1
  }

  let item: WeixinMessageItem
  if (mediaType === UploadMediaType.IMAGE) {
    item = {
      type: MessageItemType.IMAGE,
      image_item: { media: mediaRef, mid_size: filesize }
    }
  } else if (mediaType === UploadMediaType.VIDEO) {
    item = {
      type: MessageItemType.VIDEO,
      video_item: { media: mediaRef, video_size: filesize }
    }
  } else {
    item = {
      type: MessageItemType.FILE,
      file_item: {
        media: mediaRef,
        file_name: path.basename(filePath),
        len: String(rawsize)
      }
    }
  }

  return sendMessageItem({
    baseUrl,
    token,
    to,
    item,
    contextToken,
    fetchFn,
    clientId,
    fallbackWithoutToken
  })
}

function guessImageExt(buf: Buffer): string {
  if (buf[0] === 0x89 && buf[1] === 0x50) return '.png'
  if (buf[0] === 0xff && buf[1] === 0xd8) return '.jpg'
  if (buf[0] === 0x47 && buf[1] === 0x49) return '.gif'
  if (buf.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp'
  return '.jpg'
}

export const MEDIA_MAX_BYTES = 100 * 1024 * 1024
export const DEFAULT_DOWNLOAD_MAX_ATTEMPTS = 4

export interface MediaDownloadOptions {
  maxAttempts?: number
  retryBaseDelayMs?: number
  maxBytes?: number
  /** Injectable sleep so unit tests do not wait on real backoff delays. */
  sleep?: (ms: number) => Promise<void>
}

class MediaDownloadFatalError extends Error {}

export function describeMediaItem(item: WeixinMessageItem): string {
  if (item.type === MessageItemType.IMAGE) return '[图片]'
  if (item.type === MessageItemType.FILE) {
    const name = item.file_item?.file_name?.trim()
    return name ? `[文件：${name}]` : '[文件]'
  }
  if (item.type === MessageItemType.VIDEO) return '[视频]'
  if (item.type === MessageItemType.VOICE) return '[语音]'
  return `[消息类型 ${item.type}]`
}

interface ResolvedInboundMedia {
  kind: 'image' | 'file' | 'video'
  url: string
  keyBase64?: string
  fileName?: string
}

function resolveInboundMedia(item: WeixinMessageItem, cdnBaseUrl: string): ResolvedInboundMedia | null {
  const buildUrl = (media: MediaRef | undefined): string | null => {
    if (!media) return null
    if (media.full_url?.trim()) return media.full_url.trim()
    if (media.encrypt_query_param) {
      return `${cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param)}`
    }
    return null
  }

  if (item.type === MessageItemType.IMAGE) {
    const img = item.image_item
    const url = buildUrl(img?.media)
    if (!url) return null
    const keyBase64 = img?.aeskey
      ? Buffer.from(img.aeskey, 'hex').toString('base64')
      : img?.media?.aes_key
    return { kind: 'image', url, ...(keyBase64 ? { keyBase64 } : {}) }
  }

  if (item.type === MessageItemType.FILE) {
    const f = item.file_item
    const url = buildUrl(f?.media)
    if (!url || !f?.media?.aes_key) return null
    return { kind: 'file', url, keyBase64: f.media.aes_key, ...(f.file_name ? { fileName: f.file_name } : {}) }
  }

  if (item.type === MessageItemType.VIDEO) {
    const v = item.video_item
    const url = buildUrl(v?.media)
    if (!url || !v?.media?.aes_key) return null
    return { kind: 'video', url, keyBase64: v.media.aes_key }
  }

  return null
}

function parseContentRangeTotal(header: string | null): number | null {
  if (!header) return null
  const m = header.match(/\/(\d+)\s*$/)
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) && n >= 0 ? n : null
}

function parseContentLength(header: string | null): number | null {
  if (!header || !/^\d+$/.test(header.trim())) return null
  const n = Number(header.trim())
  return Number.isFinite(n) && n >= 0 ? n : null
}

async function readResponseBody(res: Response): Promise<{ data: Buffer; complete: boolean }> {
  const expected = parseContentLength(res.headers.get('content-length'))
  if (!res.body) {
    let data = Buffer.alloc(0)
    try {
      data = Buffer.from(await res.arrayBuffer())
    } catch {}
    return { data, complete: expected === null || data.length >= expected }
  }
  const reader = res.body.getReader()
  const chunks: Buffer[] = []
  let complete = true
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value && value.length > 0) chunks.push(Buffer.from(value))
    }
  } catch {
    // A dropped connection mid-body still leaves us the bytes already read;
    // the retry loop resumes from this prefix with HTTP Range.
    complete = false
  } finally {
    try {
      await reader.cancel()
    } catch {}
  }
  const data = Buffer.concat(chunks)
  if (expected !== null && data.length < expected) complete = false
  return { data, complete }
}

function writeMediaFileSecure(outPath: string, data: Buffer): void {
  const tmp = `${outPath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
  fs.writeFileSync(tmp, data, { mode: 0o600 })
  fs.renameSync(tmp, outPath)
  try {
    fs.chmodSync(outPath, 0o600)
  } catch {}
}

export async function downloadInboundMedia(
  item: WeixinMessageItem,
  inboundDir: string,
  cdnBaseUrl = DEFAULT_CDN_BASE_URL,
  fetchFn: FetchLike = fetch,
  opts: MediaDownloadOptions = {}
): Promise<DownloadedMedia | null> {
  const target = resolveInboundMedia(item, cdnBaseUrl)
  if (!target) return null

  await fsp.mkdir(inboundDir, { recursive: true, mode: 0o700 })
  try {
    fs.chmodSync(inboundDir, 0o700)
  } catch {}
  const stamp = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
  const maxAttempts = Math.max(1, opts.maxAttempts ?? DEFAULT_DOWNLOAD_MAX_ATTEMPTS)
  const baseDelay = Math.max(0, opts.retryBaseDelayMs ?? 500)
  const maxBytes = opts.maxBytes ?? MEDIA_MAX_BYTES
  const sleepFn = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  let ciphertext: Buffer = Buffer.alloc(0)
  let total: number | null = null
  let lastErr = 'no attempt'
  let completeOk = false

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const headers: Record<string, string> = {}
      if (ciphertext.length > 0) headers.Range = `bytes=${ciphertext.length}-`
      const res = await fetchFn(
        target.url,
        Object.keys(headers).length > 0 ? { headers } : undefined
      )
      if (res.status === 416 && ciphertext.length > 0) {
        completeOk = true
        lastErr = 'ok'
        break
      }
      if (!res.ok) {
        lastErr = `HTTP ${res.status}`
        try {
          await res.arrayBuffer()
        } catch {}
        throw new Error(lastErr)
      }
      const crTotal = parseContentRangeTotal(res.headers.get('content-range'))
      const cl = parseContentLength(res.headers.get('content-length'))
      if (crTotal !== null) total = crTotal
      else if (cl !== null) total = res.status === 206 ? ciphertext.length + cl : cl
      if (total !== null && total > maxBytes) {
        throw new MediaDownloadFatalError(`media too large: ${total} > ${maxBytes}`)
      }
      const body = await readResponseBody(res)
      if (res.status === 206 && ciphertext.length > 0) {
        ciphertext = Buffer.concat([ciphertext, body.data])
      } else {
        ciphertext = body.data
      }
      if (ciphertext.length > maxBytes) {
        throw new MediaDownloadFatalError(`media too large: ${ciphertext.length} > ${maxBytes}`)
      }
      lastErr = body.complete ? 'ok' : `short read ${ciphertext.length}/${total ?? '?'}`
      if (total !== null && ciphertext.length >= total) {
        completeOk = true
        break
      }
      if (body.complete && ciphertext.length > 0 && total === null) {
        completeOk = true
        break
      }
      if (body.complete && ciphertext.length === 0) {
        lastErr = 'empty response'
      }
    } catch (err) {
      if (err instanceof MediaDownloadFatalError) throw err
      if (err instanceof Error) {
        lastErr = `${err.name}: ${err.message}`
      } else {
        lastErr = String(err)
      }
    }
    if (attempt < maxAttempts) {
      await sleepFn(baseDelay * 2 ** (attempt - 1))
    }
  }

  if (total !== null && ciphertext.length < total) {
    throw new Error(
      `incomplete download after ${maxAttempts} attempts: ${ciphertext.length}/${total} (${lastErr})`
    )
  }
  if (ciphertext.length === 0) {
    throw new Error(`empty download after ${maxAttempts} attempts (${lastErr})`)
  }
  if (!completeOk && total === null) {
    throw new Error(`incomplete download after ${maxAttempts} attempts (${lastErr})`)
  }

  let plaintext: Buffer = ciphertext
  if (target.keyBase64) {
    try {
      plaintext = decryptAesEcb(ciphertext, parseAesKey(target.keyBase64))
    } catch (err) {
      throw new Error(`media decrypt failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (target.kind === 'image') {
    const outPath = path.join(inboundDir, `img-${stamp}${guessImageExt(plaintext)}`)
    writeMediaFileSecure(outPath, plaintext)
    return { kind: 'image', path: outPath }
  }
  if (target.kind === 'file') {
    const safeName = (target.fileName || 'attachment.bin').replace(/[\\/]/g, '_')
    const outPath = path.join(inboundDir, `${stamp}-${safeName}`)
    writeMediaFileSecure(outPath, plaintext)
    return { kind: 'file', path: outPath, ...(target.fileName ? { fileName: target.fileName } : {}) }
  }
  const outPath = path.join(inboundDir, `vid-${stamp}.mp4`)
  writeMediaFileSecure(outPath, plaintext)
  return { kind: 'video', path: outPath }
}

export function extractMessageContent(msg: WeixinMessage): ExtractedMessageContent {
  const texts: string[] = []
  let quoteSummary = ''
  const mediaItems: WeixinMessageItem[] = []
  let quoteRef: ExtractedQuoteRef | undefined

  for (const item of msg.item_list ?? []) {
    if (item.ref_msg) {
      const ref = item.ref_msg
      const parts: string[] = []
      if (ref.title?.trim()) parts.push(ref.title.trim())
      const refText = ref.message_item?.text_item?.text
      if (refText) parts.push(refText)
      const refMsgId = ref.message_item?.msg_id ?? ref.msg_id
      const refSvrId = ref.svr_id
      const fragment =
        ref.partial_text && (ref.partial_text.start || ref.partial_text.end)
          ? { start: ref.partial_text.start, end: ref.partial_text.end }
          : undefined
      if (parts.length === 0 && fragment) {
        const fragmentText = [fragment.start, fragment.end].filter(Boolean).join(' … ')
        if (fragmentText) parts.push(`[选段] ${fragmentText}`)
      }
      if (parts.length) quoteSummary = parts.join(' | ')
      quoteRef = {
        ...(refMsgId !== undefined && refMsgId !== null ? { msgId: String(refMsgId) } : {}),
        ...(refSvrId !== undefined && refSvrId !== null ? { svrId: String(refSvrId) } : {}),
        ...(ref.title?.trim() ? { title: ref.title.trim() } : {}),
        ...(refText ? { text: refText } : {}),
        ...(fragment ? { fragment } : {})
      }
    }
    if (item.type === MessageItemType.TEXT && item.text_item?.text != null) {
      texts.push(String(item.text_item.text))
    } else if (item.type === MessageItemType.VOICE) {
      if (item.voice_item?.text) {
        texts.push(`[语音转文字] ${item.voice_item.text}`)
      } else {
        texts.push('[收到一条语音消息，微信未附带转写文本]')
      }
    } else if (
      item.type === MessageItemType.IMAGE ||
      item.type === MessageItemType.FILE ||
      item.type === MessageItemType.VIDEO
    ) {
      mediaItems.push(item)
    }
  }

  return {
    text: texts.join('\n').trim(),
    quoteSummary,
    mediaItems,
    ...(quoteRef ? { quoteRef } : {})
  }
}
