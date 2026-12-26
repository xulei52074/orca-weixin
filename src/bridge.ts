import { Dispatcher, type AsyncOrca, type InboundBatchItem } from './dispatcher'
import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_BASE_URL,
  DEFAULT_CDN_BASE_URL,
  MessageItemType,
  MessageType,
  STALE_TOKEN_ERRCODE,
  TypingStatus,
  describeMediaItem,
  downloadInboundMedia,
  extractMessageContent,
  fetchQRCode,
  getConfig,
  getUpdates,
  notifyStart,
  notifyStop,
  pollQRStatus,
  sendTyping,
  type DownloadedMedia,
  type ExtractedQuoteRef,
  type FetchLike,
  type MediaDownloadOptions,
  type WeixinMessage,
  type WeixinMessageItem
} from './ilink'
import type {
  ConfigUpdateInput,
  ConnectionState,
  OrcaBotInfo,
  QrViewState,
  WeixinSnapshot
} from './protocol'
import { encodeQrMatrix, renderQrPng, renderQrSvg, renderQrUnicode } from './qrcode'
import {
  formatAgentsListReply,
  maskUserId,
  parseAgentRouting,
  resolveBotName,
  resolveDefaultBotName,
  resolveEntryBotName
} from './routing'
import {
  DEFAULT_COALESCE_WINDOW_MS,
  DEFAULT_POLL_FAILURE_ALERT_MS,
  resolveQuoteRefFromCache,
  StateStore,
  type AccountRecord,
  type AlertState,
  type PendingReqEntry,
  type PendingReqMeta,
  type PollState,
  type QuoteCacheEntry
} from './state'
import { sendTextWithLedger, type SendTextResult } from './send'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const DEFAULT_ASSETS_DIR = path.join(PLUGIN_ROOT, 'assets')
const DEFAULT_CLI_PATH = path.join(PLUGIN_ROOT, 'bin', 'orca-weixin.mjs')

const DIRECT_SUBCHAT_TITLE = '微信 ClawBot'
const BRIDGE_TERMINAL_TITLE = 'WeChat Bridge'
// The bridge terminal only has to stay alive; it runs no bridge logic. Windows
// terminals start in PowerShell, where the bash form below is a ParserError and
// leaves the terminal looking connected while running nothing.
export function resolveBridgeTerminalCommand(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32'
    ? 'while ($true) { Start-Sleep -Seconds 3600 }'
    : 'while :; do sleep 3600; done'
}

const BRIDGE_TERMINAL_COMMAND = resolveBridgeTerminalCommand()

export interface ResolveOrcaBinOptions {
  platform?: NodeJS.Platform
  execPath?: string
  env?: NodeJS.ProcessEnv
  existsSync?: (p: string) => boolean
}

export function resolveOrcaBin(opts: ResolveOrcaBinOptions = {}): string {
  const platform = opts.platform ?? process.platform
  const execPath = opts.execPath ?? process.execPath
  const env = opts.env ?? process.env
  const exists = opts.existsSync ?? fs.existsSync
  const pathMod = platform === 'win32' ? path.win32 : path.posix

  // Honor an explicit absolute override first; bare names (like 'orca') are skipped
  // here so Windows cannot accidentally hit Orca.exe in the install root.
  const configured = env.ORCA_CLI_COMMAND?.trim()
  if (configured && pathMod.isAbsolute(configured) && exists(configured)) {
    return configured
  }

  // On Windows the Orca install root holds Orca.exe, which answers to the bare
  // name 'orca' (case-insensitive). Spawning it resolves the subcommand as a
  // module path and dies with MODULE_NOT_FOUND, so always resolve the real CLI.
  if (platform === 'win32') {
    const winCandidates: string[] = []
    for (const root of [execPath, env.ORCA_APP_EXECUTABLE || '']) {
      if (root) {
        winCandidates.push(pathMod.join(pathMod.dirname(root), 'resources', 'bin', 'orca.exe'))
      }
    }
    if (env.LOCALAPPDATA?.trim()) {
      winCandidates.push(
        pathMod.join(env.LOCALAPPDATA.trim(), 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
      )
    }
    if (env.ProgramFiles?.trim()) {
      winCandidates.push(pathMod.join(env.ProgramFiles.trim(), 'Orca', 'resources', 'bin', 'orca.exe'))
    }
    for (const p of winCandidates) {
      if (p && exists(p)) return p
    }
    return configured || 'orca'
  }

  const posixCandidates = [
    '/Applications/Orca.app/Contents/Resources/bin/orca',
    ...(env.HOME?.trim() ? [pathMod.join(env.HOME.trim(), '.local', 'bin', 'orca')] : []),
    '/opt/homebrew/bin/orca',
    '/usr/local/bin/orca'
  ]
  for (const p of posixCandidates) {
    if (p && exists(p)) return p
  }
  return configured || 'orca'
}

export interface BuildOrcaEnvOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  orcaBin?: string
}

export function buildOrcaEnv(opts: BuildOrcaEnvOptions = {}): NodeJS.ProcessEnv {
  const platform = opts.platform ?? process.platform
  const baseEnv = opts.env ?? process.env
  const pathMod = platform === 'win32' ? path.win32 : path.posix
  const delimiter = platform === 'win32' ? ';' : ':'

  const extraPaths: string[] = []
  if (opts.orcaBin && pathMod.isAbsolute(opts.orcaBin)) {
    extraPaths.push(pathMod.dirname(opts.orcaBin))
  }
  if (platform !== 'win32') {
    extraPaths.push(
      '/Applications/Orca.app/Contents/Resources/bin',
      ...(baseEnv.HOME?.trim() ? [pathMod.join(baseEnv.HOME.trim(), '.local', 'bin')] : []),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin'
    )
  }

  const uniqueExtra = [...new Set(extraPaths.filter(Boolean))]
  const pathKey =
    platform === 'win32'
      ? (Object.keys(baseEnv).find((k) => k.toLowerCase() === 'path') ?? 'Path')
      : 'PATH'
  const existingPath = baseEnv[pathKey] || ''
  const nextPath = [...uniqueExtra, ...(existingPath ? [existingPath] : [])].join(delimiter)

  return {
    ...baseEnv,
    [pathKey]: nextPath
  }
}

export type RunOrcaFn = (args: string[], opts?: { timeoutMs?: number }) => string

export interface WeixinBridgeOptions {
  stateDir?: string
  assetsDir?: string
  cliPath?: string
  fetchFn?: FetchLike
  runOrca?: RunOrcaFn
  runOrcaAsync?: AsyncOrca
  onStateChange?: (snapshot: WeixinSnapshot) => void
  onNotify?: (title: string, body: string) => void
  onLog?: (message: string) => void
  /** Quiet window (ms) used to coalesce a burst of owner messages; 0 disables. */
  coalesceWindowMs?: number
  resourceCheck?: (dir: string) => string
  /** Continuous poll failure duration (ms) before alerting the owner. */
  pollFailureAlertMs?: number
  pollRetryBaseDelayMs?: number
  pollRetryMaxDelayMs?: number
  mediaDownloadOptions?: MediaDownloadOptions
}

export interface StopBridgeOptions {
  drainTimeoutMs?: number
  pollIntervalMs?: number
}

export interface DrainBridgeResult {
  snapshot: WeixinSnapshot
  remainingPending: PendingReqEntry[]
  pendingReqsFile: string
}

interface FailedMedia {
  label: string
  error: string
}

interface InboundBatch {
  fromUserId: string
  targetBot: string
  entryBot: string
  explicit: boolean
  routingMode: 'unified' | 'direct'
  contextToken: string
  items: InboundBatchItem[]
  timer: ReturnType<typeof setTimeout> | null
}

const defaultAsyncOrca: AsyncOrca = (args, opts) => new Promise((resolve, reject) => {
  const orcaBin = resolveOrcaBin()
  const env = buildOrcaEnv({ orcaBin })
  if (args.includes('--environment')) {
    // Never inherit an agent's current run, terminal or remote pairing.
    for (const k of ['ORCA_TERMINAL_HANDLE', 'ORCA_AGENT_SESSION_ID', 'ORCA_AGENT_SESSION_SPAWN_TOKEN',
      'ORCA_PAIRING_CODE', 'ORCA_ENVIRONMENT', 'ORCA_REMOTE_PAIRING', 'ORCA_STRUCTURED_SESSION',
      'ORCA_CHAT_SCRATCH_DIR', 'ORCA_PROVIDER_TREE', 'ORCA_RUN_ID', 'ORCA_DISPATCH_ID', 'ORCA_TASK_ID']) delete env[k]
  }
  execFile(orcaBin, args, {
    env, encoding: 'utf8', timeout: opts?.timeoutMs ?? 8_000,
    maxBuffer: 8 * 1024 * 1024
  }, (error, stdout, stderr) => {
    if (!error) return resolve(stdout)
    // Only a positive provider rejection is an early switch signal. Never
    // classify a timeout or an unknown receipt as a failed launch.
    const code = args.includes('--environment') ? launchErrorCode(stdout, stderr)
      : /quota|rate.?limit|429|额度|配额/i.test(stderr + stdout) ? 'quota' : 'Orca CLI error'
    reject(new Error(error.killed ? 'orca_unknown' : code))
  })
})

export function launchErrorCode(stdout: string, stderr: string): string {
  // Neither a UUID containing "429" nor a quota hint in a recovery command
  // constitutes proof. Prefer a structured outcome over stderr diagnostics.
  const raw = stdout.trim() || stderr.trim()
  let code: string = raw
  try {
    const json = JSON.parse(raw)
    const r = json.result ?? json.error ?? json
    if ([r.state, r.outcome, r.code, json.error?.code].includes('outcome_unknown')) return 'orca_unknown'
    if (r.state === 'failed' || r.outcome === 'failed') return 'provider_unavailable'
    code = r.code ?? r.errorCode ?? r.failedStage ?? json.error?.code ?? ''
  } catch {}
  if (/^(quota|quota_exceeded|insufficient_quota|rate_limit(?:_exceeded)?|429|usage_limit_reached)$/i.test(code)) return 'quota'
  if (/^(provider[-_]open[-_]failed|agent_readiness|provider_unavailable|model_unavailable)$/i.test(code)) return 'provider_unavailable'
  return 'orca_unknown'
}

function defaultRunOrca(args: string[], opts: { timeoutMs?: number } = {}): string {
  const orcaBin = resolveOrcaBin()
  const env = buildOrcaEnv({ orcaBin })
  try {
    return execFileSync(orcaBin, args, {
      encoding: 'utf-8',
      env,
      timeout: opts.timeoutMs ?? 15_000,
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch (err) {
    throw toOrcaCliError(err, args)
  }
}

function toText(v: unknown): string {
  if (typeof v === 'string') return v
  if (v && typeof v === 'object' && 'toString' in v) return String(v)
  return ''
}

/**
 * `execFileSync` throws a bare `Command failed: <argv>` error and keeps the real
 * diagnosis in `stderr`, which the bridge used to drop on the floor. Wrap it so the
 * full CLI output (argv, exit status, stderr) survives and can be logged / reported.
 */
function toOrcaCliError(err: unknown, args: string[]): Error {
  const e = err as {
    status?: number | null
    signal?: string | null
    stdout?: unknown
    stderr?: unknown
    message?: string
    code?: string
  }
  const stderrText = toText(e?.stderr).trim()
  const stdoutText = toText(e?.stdout).trim()
  const detail = stderrText || stdoutText || e?.message || String(err)
  const reason = detail.split('\n').map((l) => l.trim()).find(Boolean) ?? detail
  const wrapped = new Error(`orca ${args.slice(0, 3).join(' ')} 失败: ${reason}`) as Error & {
    orcaArgv?: string[]
    orcaStderr?: string
    orcaStdout?: string
    orcaStatus?: number | null
    orcaSignal?: string | null
    orcaCode?: string
  }
  wrapped.orcaArgv = [resolveOrcaBin(), ...args]
  wrapped.orcaStderr = stderrText
  wrapped.orcaStdout = stdoutText
  wrapped.orcaStatus = e?.status ?? null
  wrapped.orcaSignal = e?.signal ?? null
  wrapped.orcaCode = e?.code
  return wrapped
}

/** Turn a failed `orca` CLI call into a sentence a WeChat user can act on. */
export function describeOrcaFailure(err: unknown, ctx: { bot?: string } = {}): string {
  const e = err as { orcaStderr?: string; message?: string }
  const text = `${e?.orcaStderr || ''}\n${e?.message || String(err)}`
  const bot = ctx.bot ? `“${ctx.bot}”` : '目标 Bot'
  if (/terminal_not_found|no live pane|durable Run\/Dispatch mailbox/i.test(text)) {
    return `Bot ${bot} 当前没有可用会话（Home Chat 还没打开）。先在 Orca 里点开它、让它的窗口跑起来，再发一次。`
  }
  if (/no_active_sender_terminal|could not determine the calling terminal/i.test(text)) {
    return '插件进程拿不到 Orca 终端身份（no_active_sender_terminal）：需要一个长期在线的 Orca 终端做发送方。请在 Orca 里开一个终端（标题含 wechat/bridge 可自动识别），并把它的 handle 填到 ~/.orca-weixin/config.json 的 terminalHandle。'
  }
  if (/no bot named|bot_not_found|unknown bot|bot not found/i.test(text)) {
    return `本机 Orca 里没有名为 ${bot} 的 Bot。请先在 Orca 里建一个，或把插件设置里的入口 Bot 改成已存在的名字。`
  }
  if (/ENOENT/i.test(text)) {
    return '找不到 orca 命令行（Orca 可能没装在这个路径，或版本过旧）。'
  }
  if (/ECONNREFUSED|ETIMEDOUT|socket hang up|EPIPE/i.test(text)) {
    return '连不上 Orca 主进程，确认 Orca 正在运行、没被挂起或重启中。'
  }
  const firstLine = text.split('\n').map((l) => l.trim()).find((l) => l && !/^Error: Command failed/.test(l))
  return (firstLine || '未知错误').slice(0, 200)
}

export interface OrcaTerminalInfo {
  handle: string
  title: string
  connected: boolean
}

export type SenderHandleSource = 'env' | 'config' | 'auto' | 'none'

export interface SenderHandleResolution {
  handle: string | null
  source: SenderHandleSource
  terminals: OrcaTerminalInfo[]
}

function emptyQrState(): QrViewState {
  return {
    active: false,
    status: 'idle',
    message: '',
    qrcodeUrl: '',
    imagePath: '',
    unicodeQr: '',
    svgQr: '',
    startedAt: 0,
    needsVerifyCode: false,
    verifyError: null
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export class WeixinBridgeService {
  readonly store: StateStore
  private readonly assetsDir: string
  private readonly cliPath: string
  private readonly fetchFn: FetchLike
  private readonly runOrca: RunOrcaFn
  private readonly asyncOrca: AsyncOrca
  private readonly onStateChange?: (snapshot: WeixinSnapshot) => void
  private readonly onNotify?: (title: string, body: string) => void
  private readonly onLog?: (message: string) => void
  private readonly coalesceWindowOverride?: number
  private readonly pollFailureAlertOverride?: number
  private readonly pollRetryBaseDelayMs: number
  private readonly pollRetryMaxDelayMs: number
  private readonly mediaDownloadOptions?: MediaDownloadOptions

  private bots: OrcaBotInfo[] = []
  private qr: QrViewState = emptyQrState()
  private qrAbort: AbortController | null = null
  private qrSeq = 0
  private pendingVerifyResolver: ((code: string) => void) | null = null
  private queuedVerifyCode: string | null = null

  private running = false
  private tokenExpired = false
  private lastError: string | null = null
  private updatesAbort: AbortController | null = null
  private forwarderAbort: AbortController | null = null
  private updatesTask: Promise<void> | null = null
  private forwarderTask: Promise<void> | null = null
  private stopPromise: Promise<WeixinSnapshot> | null = null
  private dispatcher: ReturnType<typeof Dispatcher.open> = null
  private readonly resourceCheck?: (dir: string) => string
  private pendingReqs = new Map<string, PendingReqMeta>()
  private lastLongTaskCheckAt = 0
  private terminals: OrcaTerminalInfo[] = []
  private terminalsAt = 0
  private terminalsLoaded = false
  private lastSenderCreateAt = 0
  private typingTimers = new Map<string, ReturnType<typeof setInterval>>()
  private inboundBatches = new Map<string, InboundBatch>()

  constructor(opts: WeixinBridgeOptions = {}) {
    this.store = new StateStore(opts.stateDir)
    this.resourceCheck = opts.resourceCheck
    this.assetsDir = opts.assetsDir ?? DEFAULT_ASSETS_DIR
    this.cliPath = opts.cliPath ?? DEFAULT_CLI_PATH
    this.fetchFn = opts.fetchFn ?? fetch
    this.runOrca = opts.runOrca ?? defaultRunOrca
    this.asyncOrca = opts.runOrcaAsync ?? (opts.runOrca ? async (...args) => opts.runOrca!(...args) : defaultAsyncOrca)
    this.onStateChange = opts.onStateChange
    this.onNotify = opts.onNotify
    this.onLog = opts.onLog
    this.coalesceWindowOverride = opts.coalesceWindowMs
    this.pollFailureAlertOverride = opts.pollFailureAlertMs
    this.pollRetryBaseDelayMs = Math.max(1, opts.pollRetryBaseDelayMs ?? 2_000)
    this.pollRetryMaxDelayMs = Math.max(this.pollRetryBaseDelayMs, opts.pollRetryMaxDelayMs ?? 30_000)
    this.mediaDownloadOptions = opts.mediaDownloadOptions
  }

  private log(msg: string): void {
    this.onLog?.(`[weixin] ${msg}`)
  }

  // Whitelist metadata only: argv, stderr, stacks and media errors can contain
  // message bodies, local paths and tokens.
  private writeErrorLog(kind: string, err: unknown, _extra: Record<string, unknown> = {}): string {
    const file = this.store.filePath('errors.log')
    const code = String((err as NodeJS.ErrnoException)?.code ?? '')
    const block = `=== ${new Date().toISOString()} [${kind}] ${/^E[A-Z_]{2,25}$/.test(code) ? code : 'failed'}`
    try {
      this.store.ensureDirs()
      try {
        if (fs.statSync(file).size > 512 * 1024) {
          const tail = fs.readFileSync(file, 'utf-8').slice(-200 * 1024)
          fs.writeFileSync(file, tail, { encoding: 'utf-8', mode: 0o600 })
        }
      } catch {}
      fs.appendFileSync(file, `${block}\n`, { encoding: 'utf-8', mode: 0o600 })
    } catch (logErr) {
      this.log(`write error log failed: ${String(logErr)}`)
    }
    return file
  }

  private emit(): WeixinSnapshot {
    const snap = this.getSnapshot()
    this.onStateChange?.(snap)
    return snap
  }

  private computeConnectionState(account: AccountRecord | null): ConnectionState {
    if (this.qr.active) {
      if (this.qr.needsVerifyCode || this.qr.status === 'need_verifycode') return 'qr_verify_code'
      if (this.qr.status === 'scaned' || this.qr.status === 'scaned_but_redirect') {
        return 'qr_scanned'
      }
      return 'qr_waiting'
    }
    if (this.tokenExpired) return 'token_expired'
    if (this.running && account?.botToken) return 'connected'
    if (account?.botToken) return 'stopped'
    if (this.lastError) return 'error'
    return 'unbound'
  }

  async refreshBots(): Promise<OrcaBotInfo[]> {
    try {
      const raw = await this.asyncOrca(['bot', 'list', '--json'], { timeoutMs: 8_000 })
      const parsed = JSON.parse(raw) as { result?: { bots?: OrcaBotInfo[] }; bots?: OrcaBotInfo[] }
      const list = parsed?.result?.bots ?? parsed?.bots ?? []
      if (Array.isArray(list)) {
        this.bots = list
          .filter((b) => b && typeof b.name === 'string')
          .map((b) => ({
            id: String(b.id ?? b.name),
            name: String(b.name),
            agent: String(b.agent ?? 'bot')
          }))
      }
    } catch (err) {
      this.writeErrorLog('refreshBots', err)
      this.log(`refreshBots skipped: ${describeOrcaFailure(err)}`)
    }
    return this.bots
  }

  /** Live Orca terminals, cached briefly: orchestration needs one as the sender. */
  listTerminals(force = false): OrcaTerminalInfo[] {
    if (!force && this.terminalsLoaded && Date.now() - this.terminalsAt < 5_000) return this.terminals
    try {
      const raw = this.runOrca(['terminal', 'list', '--json'], { timeoutMs: 8_000 })
      const parsed = JSON.parse(raw) as {
        result?: { terminals?: Record<string, unknown>[] }
        terminals?: Record<string, unknown>[]
      }
      const list = parsed?.result?.terminals ?? parsed?.terminals ?? []
      if (Array.isArray(list)) {
        this.terminals = list
          .map((t) => ({
            handle: String(t.handle ?? ''),
            title: String(t.title ?? ''),
            connected: t.connected !== false && t.orphaned !== true
          }))
          .filter((t) => t.handle.startsWith('term_'))
        this.terminalsAt = Date.now()
        this.terminalsLoaded = true
      }
    } catch (err) {
      this.terminalsLoaded = false
      this.writeErrorLog('terminalList', err)
      this.log(`terminal list skipped: ${describeOrcaFailure(err)}`)
    }
    return this.terminals
  }

  /**
   * Orchestration refuses a command with no calling terminal (`no_active_sender_terminal`).
   * A plugin worker has no ORCA_TERMINAL_HANDLE, so resolve one explicitly: env → configured
   * handle (must be live & connected when terminal list succeeds) → a connected terminal titled
   * like a bridge (wechat/weixin/claw/bridge).
   */
  resolveSenderHandle(force = false): SenderHandleResolution {
    const envHandle = process.env.ORCA_TERMINAL_HANDLE?.trim()
    if (envHandle) return { handle: envHandle, source: 'env', terminals: [] }
    const configured = this.store.getConfig().terminalHandle?.trim()
    const terminals = this.listTerminals(force)
    if (configured) {
      if (!this.terminalsLoaded) {
        // `orca terminal list` failed transiently; trust the configured handle as best-effort.
        return { handle: configured, source: 'config', terminals }
      }
      const live = terminals.find((t) => t.handle === configured && t.connected)
      if (live) return { handle: configured, source: 'config', terminals }
    }
    const byTitle = terminals.find((t) => t.connected && /wechat|weixin|claw|bridge/i.test(t.title))
    if (byTitle) {
      // Self-heal a stale/dead configured handle: remember the live terminal we
      // actually dispatch from so later orchestration calls use it too.
      try {
        if (this.store.getConfig().terminalHandle !== byTitle.handle) {
          this.store.saveConfig({ terminalHandle: byTitle.handle })
        }
      } catch (err) {
        this.log(`persist sender handle failed: ${String(err)}`)
      }
      return { handle: byTitle.handle, source: 'auto', terminals }
    }
    return { handle: null, source: 'none', terminals }
  }

  private requireSenderHandle(): string {
    // Always re-check live terminals before dispatch: Orca may replace terminals
    // and leave the previously configured handle stale.
    const first = this.resolveSenderHandle(true)
    if (first.handle) return first.handle
    // Nothing live: recreate the dedicated bridge terminal this plugin owns.
    const created = this.ensureSenderTerminal(first.terminals)
    if (created) return created
    const terminals = first.terminals
    const known = terminals.length
      ? `\n当前在线终端：\n${terminals.map((t) => `- ${t.handle}  ${t.title || '(未命名)'}`).join('\n')}`
      : ''
    throw new Error(
      '插件进程拿不到 Orca 终端身份（no_active_sender_terminal）。' +
        '请把它的 handle 填到 ~/.orca-weixin/config.json 的 terminalHandle。' +
        known
    )
  }

  /**
   * Orchestration needs a live sender terminal. A plugin worker has none, so keep one
   * dedicated always-on terminal («WeChat Bridge») alive and remember its handle.
   * Rate-limited so a broken Orca does not spawn a tab per incoming WeChat message.
   */
  private ensureSenderTerminal(known?: OrcaTerminalInfo[]): string | null {
    const now = Date.now()
    if (now - this.lastSenderCreateAt < 60_000) return null
    this.lastSenderCreateAt = now
    try {
      const raw = this.runOrca(
        [
          'terminal',
          'create',
          '--title',
          BRIDGE_TERMINAL_TITLE,
          '--command',
          BRIDGE_TERMINAL_COMMAND,
          '--keep-open',
          '--json'
        ],
        { timeoutMs: 20_000 }
      )
      const parsed = JSON.parse(raw) as { result?: { terminal?: { handle?: string } } }
      const handle = String(parsed?.result?.terminal?.handle ?? '')
      if (handle.startsWith('term_')) {
        this.store.saveConfig({ terminalHandle: handle })
        this.terminals = []
        this.terminalsAt = 0
        this.terminalsLoaded = false
        this.log(`created bridge terminal ${handle} as the orchestration sender`)
        return handle
      }
    } catch (err) {
      this.writeErrorLog('createSenderTerminal', err, {
        knownTerminals: (known ?? []).map((t) => t.handle)
      })
      this.log(`create bridge terminal failed: ${describeOrcaFailure(err)}`)
    }
    return null
  }

  getSnapshot(): WeixinSnapshot {
    const account = this.store.getAccount()
    const cfg = this.store.getConfig()
    const entryBot = resolveEntryBotName(this.bots, cfg.entryBot)
    const defaultBot = resolveDefaultBotName(this.bots, cfg.defaultBot, cfg.entryBot)
    return {
      connectionState: this.computeConnectionState(account),
      bound: Boolean(account?.botToken),
      running: this.running,
      botId: account?.accountId ?? null,
      maskedOwnerUserId: maskUserId(account?.ownerUserId),
      baseUrl: account?.baseUrl || DEFAULT_BASE_URL,
      savedAt: account?.savedAt ?? null,
      lastError: this.lastError,
      stateDir: this.store.dir,
      qr: { ...this.qr },
      config: {
        routingMode: cfg.routingMode,
        entryBot,
        defaultBot,
        autoStart: cfg.autoStart
      },
      bots: [...this.bots],
      activity: this.store.getActivity(20)
    }
  }

  updateConfig(patch: ConfigUpdateInput): WeixinSnapshot {
    this.store.saveConfig(patch)
    this.store.appendActivity({
      timestamp: Date.now(),
      direction: 'system',
      botName: patch.defaultBot || patch.entryBot || 'Config',
      snippet: `路由配置已更新 (${patch.routingMode ?? this.store.getConfig().routingMode})`,
      status: 'ok'
    })
    return this.emit()
  }

  clearActivity(): WeixinSnapshot {
    this.store.clearActivity()
    return this.emit()
  }

  // -------------------------------------------------------------------------
  // QR Login Flow
  // -------------------------------------------------------------------------

  private cleanupLiveQrAssets(): void {
    try {
      if (!fs.existsSync(this.assetsDir)) return
      for (const name of fs.readdirSync(this.assetsDir)) {
        if (name.startsWith('qr-live-') && name.endsWith('.png')) {
          try {
            fs.unlinkSync(path.join(this.assetsDir, name))
          } catch {}
        }
      }
    } catch {}
  }

  private renderAndSaveQr(qrcodeUrl: string): {
    imagePath: string
    unicodeQr: string
    svgQr: string
  } {
    const matrix = encodeQrMatrix(qrcodeUrl)
    const pngBuf = renderQrPng(matrix, { moduleSize: 8, margin: 4 })
    const svgQr = renderQrSvg(matrix, { moduleSize: 6, margin: 4 })
    const unicodeQr = renderQrUnicode(matrix, { margin: 2 })

    this.store.ensureDirs()
    try {
      fs.writeFileSync(this.store.filePath('qrcode.png'), pngBuf, { mode: 0o600 })
    } catch {}

    let imagePath = ''
    try {
      fs.mkdirSync(this.assetsDir, { recursive: true })
      this.cleanupLiveQrAssets()
      this.qrSeq += 1
      const fileName = `qr-live-${Date.now()}-${this.qrSeq}.png`
      fs.writeFileSync(path.join(this.assetsDir, fileName), pngBuf)
      imagePath = `assets/${fileName}`
    } catch (err) {
      this.log(`Could not write live QR image to assets/: ${String(err)}`)
    }

    return { imagePath, unicodeQr, svgQr }
  }

  async generateQr(): Promise<WeixinSnapshot> {
    this.cancelQrInternal()
    this.lastError = null
    this.tokenExpired = false

    const existing = this.store.getAccount()
    const localTokens = existing?.botToken ? [existing.botToken] : []

    let qrResp
    try {
      qrResp = await fetchQRCode({ localTokens, fetchFn: this.fetchFn })
    } catch (err) {
      this.lastError = `获取二维码失败: ${String(err)}`
      return this.emit()
    }

    if (!qrResp?.qrcode || !qrResp?.qrcode_img_content) {
      this.lastError = `微信返回了无效的二维码响应`
      return this.emit()
    }

    const rendered = this.renderAndSaveQr(qrResp.qrcode_img_content)
    const abort = new AbortController()
    this.qrAbort = abort
    this.qr = {
      active: true,
      status: 'wait',
      message: '请使用手机微信扫描上方二维码',
      qrcodeUrl: qrResp.qrcode_img_content,
      imagePath: rendered.imagePath,
      unicodeQr: rendered.unicodeQr,
      svgQr: rendered.svgQr,
      startedAt: Date.now(),
      needsVerifyCode: false,
      verifyError: null
    }
    this.store.appendActivity({
      timestamp: Date.now(),
      direction: 'system',
      botName: 'iLink',
      snippet: '已生成微信 ClawBot 扫码二维码，等待扫描',
      status: 'pending'
    })

    const snap = this.emit()
    void this.pollQrLoop(qrResp.qrcode, abort.signal)
    return snap
  }

  submitVerifyCode(code: string): WeixinSnapshot {
    const clean = String(code ?? '').trim()
    if (!clean) {
      this.qr.verifyError = '请输入手机微信显示的配对验证码'
      return this.emit()
    }
    this.qr.verifyError = null
    this.qr.message = '正在提交配对验证码...'
    if (this.pendingVerifyResolver) {
      const resolve = this.pendingVerifyResolver
      this.pendingVerifyResolver = null
      resolve(clean)
    } else {
      this.queuedVerifyCode = clean
    }
    return this.emit()
  }

  private cancelQrInternal(): void {
    if (this.qrAbort) {
      this.qrAbort.abort()
      this.qrAbort = null
    }
    this.pendingVerifyResolver = null
    this.queuedVerifyCode = null
    this.qr = emptyQrState()
    this.cleanupLiveQrAssets()
  }

  cancelQr(): WeixinSnapshot {
    this.cancelQrInternal()
    return this.emit()
  }

  private waitForVerifyCode(signal: AbortSignal): Promise<string | null> {
    if (this.queuedVerifyCode) {
      const c = this.queuedVerifyCode
      this.queuedVerifyCode = null
      return Promise.resolve(c)
    }
    return new Promise((resolve) => {
      const onAbort = () => {
        this.pendingVerifyResolver = null
        resolve(null)
      }
      if (signal.aborted) {
        resolve(null)
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.pendingVerifyResolver = (code: string) => {
        signal.removeEventListener('abort', onAbort)
        resolve(code)
      }
    })
  }

  private async pollQrLoop(initialQrCode: string, signal: AbortSignal): Promise<void> {
    let activeQr = initialQrCode
    let currentBaseUrl = DEFAULT_BASE_URL
    let pendingVerifyCode: string | undefined = undefined
    let refreshCount = 0
    const deadline = Date.now() + 8 * 60_000

    while (!signal.aborted && Date.now() < deadline) {
      if (!pendingVerifyCode && this.queuedVerifyCode) {
        pendingVerifyCode = this.queuedVerifyCode
        this.queuedVerifyCode = null
      }

      const resp = await pollQRStatus({
        baseUrl: currentBaseUrl,
        qrcode: activeQr,
        verifyCode: pendingVerifyCode,
        abortSignal: signal,
        fetchFn: this.fetchFn
      })
      if (signal.aborted) return

      if (resp.status === 'wait') {
        await sleep(1000, signal)
        continue
      }

      if (resp.status === 'scaned') {
        pendingVerifyCode = undefined
        this.qr.status = 'scaned'
        this.qr.needsVerifyCode = false
        this.qr.verifyError = null
        this.qr.message = '已扫码，请在手机微信上点击确认连接'
        this.emit()
        await sleep(1000, signal)
        continue
      }

      if (resp.status === 'scaned_but_redirect' && resp.redirect_host) {
        currentBaseUrl = `https://${resp.redirect_host}`
        this.qr.status = 'scaned_but_redirect'
        this.qr.message = `已扫码，正在切换至最优登录节点...`
        this.emit()
        continue
      }

      if (resp.status === 'need_verifycode') {
        const wasRetry = Boolean(pendingVerifyCode)
        this.qr.status = 'need_verifycode'
        this.qr.needsVerifyCode = true
        this.qr.verifyError = wasRetry ? '配对验证码不匹配，请重新输入' : null
        this.qr.message = '请在下方输入手机微信上显示的配对数字'
        this.emit()

        const code = await this.waitForVerifyCode(signal)
        if (!code || signal.aborted) return
        pendingVerifyCode = code
        continue
      }

      if (resp.status === 'expired' || resp.status === 'verify_code_blocked') {
        refreshCount += 1
        if (refreshCount > 3) {
          this.qr.active = false
          this.qr.status = 'expired'
          this.qr.message = '二维码已过期，请点击“生成微信扫码二维码”重试'
          this.cleanupLiveQrAssets()
          this.emit()
          return
        }
        try {
          const existing = this.store.getAccount()
          const nextQr = await fetchQRCode({
            localTokens: existing?.botToken ? [existing.botToken] : [],
            fetchFn: this.fetchFn
          })
          activeQr = nextQr.qrcode
          currentBaseUrl = DEFAULT_BASE_URL
          pendingVerifyCode = undefined
          const rendered = this.renderAndSaveQr(nextQr.qrcode_img_content)
          this.qr = {
            ...this.qr,
            status: 'wait',
            message: `二维码已自动刷新 (${refreshCount}/3)，请扫描新二维码`,
            qrcodeUrl: nextQr.qrcode_img_content,
            imagePath: rendered.imagePath,
            unicodeQr: rendered.unicodeQr,
            svgQr: rendered.svgQr,
            startedAt: Date.now(),
            needsVerifyCode: false,
            verifyError: null
          }
          this.emit()
        } catch (err) {
          this.qr.active = false
          this.qr.status = 'error'
          this.lastError = `自动刷新二维码失败: ${String(err)}`
          this.emit()
          return
        }
        continue
      }

      if (resp.status === 'binded_redirect') {
        const existing = this.store.getAccount()
        this.cancelQrInternal()
        if (existing?.botToken) {
          this.store.appendActivity({
            timestamp: Date.now(),
            direction: 'system',
            botName: 'iLink',
            snippet: '复用已绑定的微信 ClawBot 凭据，启动监听',
            status: 'ok'
          })
          await this.start()
          return
        }
        this.lastError = '微信提示已绑定，但本地缺少 account.json 凭据，请重新扫码'
        this.emit()
        return
      }

      if (resp.status === 'confirmed' && resp.bot_token) {
        const saved: AccountRecord = {
          accountId: resp.ilink_bot_id || 'clawbot',
          botToken: resp.bot_token,
          baseUrl: resp.baseurl || DEFAULT_BASE_URL,
          cdnBaseUrl: DEFAULT_CDN_BASE_URL,
          ownerUserId: resp.ilink_user_id || '',
          savedAt: new Date().toISOString()
        }
        this.store.saveAccount(saved)
        this.cancelQrInternal()
        this.saveAlertStateSafe({
          tokenExpiredSince: null,
          tokenExpiredNotifiedAt: null,
          tokenExpiredNotified: false
        })
        this.tokenExpired = false
        this.lastError = null
        this.store.appendActivity({
          timestamp: Date.now(),
          direction: 'system',
          botName: 'iLink',
          snippet: `微信扫码绑定成功 (botId=${saved.accountId})`,
          status: 'ok'
        })
        this.onNotify?.('WeChat ClawBot 已连接', `绑定成功，Bot ID: ${saved.accountId}`)
        await this.start()
        return
      }

      await sleep(1000, signal)
    }

    if (!signal.aborted) {
      this.cancelQrInternal()
      this.lastError = '等待扫码超时，请重新生成二维码'
      this.emit()
    }
  }

  // -------------------------------------------------------------------------
  // Listener Daemon Lifecycle
  // -------------------------------------------------------------------------

  getDispatcherSummary(): string {
    return this.dispatcher?.summary() ?? ''
  }

  /** Inspect currently tracked pending replies (persisted across stop/upgrade). */
  getPendingRequests(): PendingReqEntry[] {
    const delivered = this.store.getDeliveredReqs()
    const merged = new Map<string, PendingReqMeta>()
    for (const [reqId, meta] of Object.entries(this.store.getPendingReqs())) {
      if (!delivered[reqId]) merged.set(reqId, meta)
    }
    for (const [reqId, meta] of this.pendingReqs.entries()) {
      if (!delivered[reqId]) merged.set(reqId, meta)
    }
    if (this.reliable) {
      for (const t of this.reliable.tasks) {
        if (t.reliable && !t.deliveredAt && t.requestId) merged.set(t.requestId, {
          botName: t.bot, explicit: false, fromUserId: this.store.getAccount()?.ownerUserId ?? '',
          createdAt: t.readyAt, summary: '#' + t.id + ' ' + t.status
        })
      }
    }
    return [...merged.entries()]
      .map(([requestId, meta]) => ({ requestId, ...meta }))
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  private trackPendingReq(reqId: string, meta: PendingReqMeta): void {
    this.pendingReqs.set(reqId, meta)
    this.store.setPendingReq(reqId, meta)
  }

  private untrackPendingReq(reqId: string): void {
    this.pendingReqs.delete(reqId)
    this.store.removePendingReq(reqId)
  }

  private markPendingReqNoticed(reqId: string): void {
    const meta = this.pendingReqs.get(reqId) ?? this.store.getPendingReqs()[reqId]
    if (!meta) return
    const updated: PendingReqMeta = { ...meta, noticeSentAt: Date.now() }
    this.pendingReqs.set(reqId, updated)
    this.store.setPendingReq(reqId, updated)
  }

  private isStopCommand(text: string): boolean {
    const t = text.trim().toLowerCase()
    return (
      t === '/stop' ||
      t === '/cancel' ||
      t === '/停止' ||
      t === '停止' ||
      t === '取消' ||
      t === '取消当前任务'
    )
  }

  private async findActiveChatsForBot(botName: string): Promise<string[]> {
    try {
      const [chatsRaw, agentsRaw] = await Promise.all([
        this.asyncOrca(['bot', 'chats', '--bot', botName, '--json'], { timeoutMs: 8_000 }),
        this.asyncOrca(['agent', 'list', '--json'], { timeoutMs: 8_000 })
      ])
      const parsedChats = JSON.parse(chatsRaw) as {
        result?: { chats?: Record<string, unknown>[] }
        chats?: Record<string, unknown>[]
      }
      const parsedAgents = JSON.parse(agentsRaw) as {
        result?: { agents?: Record<string, unknown>[] }
        agents?: Record<string, unknown>[]
      }
      const chats = parsedChats?.result?.chats ?? parsedChats?.chats ?? []
      const agents = parsedAgents?.result?.agents ?? parsedAgents?.agents ?? []
      if (!Array.isArray(chats)) return []
      const states = new Map<string, string>()
      for (const a of Array.isArray(agents) ? agents : []) {
        if (a && typeof a.orcaSessionId === 'string') {
          states.set(a.orcaSessionId, String(a.state ?? ''))
        }
      }
      return chats
        .filter((c) => c && c.closed !== true && typeof c.id === 'string' && c.id.trim())
        .filter((c) => {
          const state = states.get(String(c.id))
          // Only steer a chat Orca reports as unfinished; never start a fresh
          // turn on an idle chat just because a stale request is pending.
          return Boolean(state) && state !== 'done' && state !== 'idle' && state !== 'closed'
        })
        .map((c) => String(c.id))
    } catch (err) {
      this.writeErrorLog('botChats', err)
      return []
    }
  }

  private async handleStopCommand(
    account: AccountRecord,
    fromUserId: string,
    msgId: string,
    contextToken?: string
  ): Promise<void> {
    const batch = this.inboundBatches.get(fromUserId)
    if (batch?.timer) clearTimeout(batch.timer)
    this.inboundBatches.delete(fromUserId)

    const pending = this.getPendingRequests()
    if (pending.length === 0) {
      await this.sendWeixinText(account, {
        to: fromUserId,
        text: '当前没有进行中的任务。',
        contextToken,
        key: `cmd:${msgId}:stop-idle`,
        direction: 'reply'
      }).catch((err) => this.log(`send /stop idle reply failed: ${String(err)}`))
      return
    }

    const cfg = this.store.getConfig()
    const entryBot = resolveEntryBotName(this.bots, cfg.entryBot)
    const bots = new Set<string>()
    for (const r of pending) {
      if (r.botName) bots.add(r.botName)
      if (cfg.routingMode === 'unified' && entryBot) bots.add(entryBot)
    }
    const steeredBots = new Set<string>()
    const steeredChats = new Set<string>()
    for (const botName of bots) {
      for (const chatId of await this.findActiveChatsForBot(botName)) {
        if (steeredChats.has(chatId)) continue
        steeredChats.add(chatId)
        try {
          await this.asyncOrca(
            [
              'agent',
              'send',
              '--id',
              `orca_session_id:${chatId}`,
              '--text',
              '主人通过微信要求立即停止当前任务：请停止正在执行的命令/安装/轮询，结束本轮，并简短说明当前进度和未完成项。',
              '--now',
              '--json'
            ],
            { timeoutMs: 15_000 }
          )
          steeredBots.add(botName)
        } catch (err) {
          this.writeErrorLog('stopSteer', err)
        }
      }
    }

    for (const req of pending) {
      this.store.markDeliveredReq(req.requestId)
      this.pendingReqs.delete(req.requestId)
    }
    const textReply =
      steeredBots.size > 0
        ? `⏹️ 已通知 ${[...steeredBots].join('、')} 停止当前任务并取消等待；如果它正在执行单条命令，会在该命令结束后停止。`
        : '⏹️ 已取消本次等待，但没有找到正在运行的会话，可能任务已结束或已报错。'
    await this.sendWeixinText(account, {
      to: fromUserId,
      text: textReply,
      contextToken,
      key: `cmd:${msgId}:stop`,
      direction: 'reply'
    }).catch((err) => this.log(`send /stop reply failed: ${String(err)}`))
    this.store.appendActivity({
      timestamp: Date.now(),
      direction: 'outbound',
      botName: 'Command',
      snippet: '微信 /stop -> 已请求停止当前任务',
      status: 'ok'
    })
    this.emit()
  }

  private async checkLongTaskNotices(account: AccountRecord): Promise<void> {
    if (this.dispatcher?.enabled) return
    const now = Date.now()
    if (now - this.lastLongTaskCheckAt < 2_000) return
    this.lastLongTaskCheckAt = now
    const noticeMs = this.store.getConfig().longTaskNoticeMs ?? 0
    if (!noticeMs || noticeMs <= 0) return
    for (const req of this.getPendingRequests()) {
      if (req.noticeSentAt) continue
      if (now - req.createdAt < noticeMs) continue
      const to = req.fromUserId || account.ownerUserId
      if (!to) continue
      const minutes = Math.max(1, Math.round((now - req.createdAt) / 60_000))
      const summary = req.summary
        ? `「${req.summary.replace(/\s+/g, ' ').slice(0, 40)}」`
        : '你之前发的消息'
      const text = `⏰ 提醒：${req.botName || 'Bot'} 处理${summary}已超过 ${minutes} 分钟，暂时没有结果。\n回复 /stop 可以让它立即停止当前任务并结束本轮；回复其他内容会继续排队。`
      try {
        await this.sendWeixinText(account, {
          to,
          text,
          contextToken: this.store.getContextTokens()[to],
          key: `longtask-notice:${req.requestId}`,
          direction: 'reply'
        })
        this.markPendingReqNoticed(req.requestId)
        this.store.appendActivity({
          timestamp: Date.now(),
          direction: 'system',
          botName: 'Watchdog',
          snippet: `长任务超时提醒：${req.summary?.slice(0, 40) || req.botName}（${minutes} 分钟）`,
          status: 'ok'
        })
        this.emit()
      } catch (err) {
        this.writeErrorLog('longTaskNotice', err)
        break
      }
    }
  }

  async start(): Promise<WeixinSnapshot> {
    if (this.stopPromise) await this.stopPromise
    const account = this.store.getAccount()
    if (!account?.botToken) {
      this.lastError = '尚未绑定微信 ClawBot，请先生成二维码扫码登录'
      return this.emit()
    }
    if (this.running) return this.getSnapshot()

    this.lastError = null
    try {
      if (!account.ownerUserId?.trim()) throw new Error('缺少绑定 ownerUserId，拒绝自动认主，请核实绑定。')
      this.dispatcher = Dispatcher.open(this.store, account, {
        run: this.asyncOrca,
        cliPath: this.cliPath,
        check: this.resourceCheck,
        log: (event, err) => this.writeErrorLog(event, err),
        send: async (text, key) => {
          const to = account.ownerUserId
          await this.sendWeixinText(account, {
            to, text, key, contextToken: this.store.getContextTokens()[to], direction: key.startsWith('ack:') ? 'ack' : 'reply'
          })
        }
      })
    } catch (err) {
      this.lastError = err instanceof SyntaxError ? '本地配置或调度队列损坏，拒绝启动' : String(err)
      this.onNotify?.('微信监听未启动', this.lastError)
      return this.emit()
    }
    this.tokenExpired = false
    if (!this.reliable) await this.refreshBots()

    // Reload any pending replies persisted before a stop or same-binding upgrade.
    this.pendingReqs.clear()
    for (const [reqId, meta] of Object.entries(this.store.getPendingReqs())) {
      if (!this.dispatcher?.tasks.some(t => t.requestId === reqId)) this.pendingReqs.set(reqId, meta)
    }

    const baseUrl = account.baseUrl || DEFAULT_BASE_URL
    await notifyStart({ baseUrl, token: account.botToken, fetchFn: this.fetchFn }).catch((err) => {
      this.log(this.reliable ? 'notifyStart failed' : `notifyStart warning: ${String(err)}`)
    })

    const updatesAbort = new AbortController()
    const forwarderAbort = new AbortController()
    this.updatesAbort = updatesAbort
    this.forwarderAbort = forwarderAbort
    this.running = true
    const ticket = this.dispatcher?.activeCount && this.store.getTypingTickets()[account.ownerUserId]
    if (ticket) this.startTypingKeeper(baseUrl, account.botToken, account.ownerUserId, ticket)
    this.savePollStateNow({ running: true, lastError: null })

    this.store.appendActivity({
      timestamp: Date.now(),
      direction: 'system',
      botName: 'Listener',
      snippet: `已启动微信消息监听 (${this.store.getConfig().routingMode === 'unified' ? '统一入口模式' : '直达子会话模式'})`,
      status: 'ok'
    })

    const snap = this.emit()
    this.updatesTask = this.runUpdatesLoop(account, updatesAbort.signal)
    this.forwarderTask = this.runOrcaReplyForwarder(account, forwarderAbort.signal)
    return snap
  }

  async stop(opts: StopBridgeOptions = {}): Promise<WeixinSnapshot> {
    if (this.stopPromise) return this.stopPromise

    const runStop = async (): Promise<WeixinSnapshot> => {
      const wasRunning = this.running
      const account = this.store.getAccount()
      this.running = false

      // 1. Stop polling new WeChat updates and wait for any in-flight batch + sync-buf save to finish.
      if (this.updatesAbort) {
        this.updatesAbort.abort()
        this.updatesAbort = null
      }
      if (this.updatesTask) {
        await this.updatesTask.catch(() => {})
        this.updatesTask = null
      }

      // Flush any coalesced messages still waiting on their quiet window so a
      // graceful stop/drain never drops them.
      if (account?.botToken) {
        await this.flushAllInboundBatches(account)
      }

      // 2. Stop the background reply forwarder loop and wait for any in-flight forward to exit.
      if (this.forwarderAbort) {
        this.forwarderAbort.abort()
        this.forwarderAbort = null
      }
      if (this.forwarderTask) {
        await this.forwarderTask.catch(() => {})
        this.forwarderTask = null
      }

      await this.dispatcher?.idle()
      // 3. Flush ready replies already in orchestration inbox before shutting down.
      //    Unfinished requests stay persisted in pending-reqs.json so a same-binding restart/upgrade
      //    can seamlessly pick them up.
      if (wasRunning && account?.botToken && (this.pendingReqs.size || this.dispatcher)) {
        await this.pollOrcaInboxOnce(account)
        const drainTimeoutMs = Math.max(0, opts.drainTimeoutMs ?? 0)
        if (drainTimeoutMs > 0 && this.getPendingRequests().length > 0) {
          const pollIntervalMs = Math.max(50, opts.pollIntervalMs ?? 500)
          const deadline = Date.now() + drainTimeoutMs
          while (this.getPendingRequests().length > 0 && Date.now() < deadline) {
            const waitMs = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()))
            if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs))
            await this.pollOrcaInboxOnce(account)
          }
        }
      }

      for (const timer of this.typingTimers.values()) {
        clearInterval(timer)
      }
      this.typingTimers.clear()

      if (wasRunning && account?.botToken) {
        await notifyStop({
          baseUrl: account.baseUrl || DEFAULT_BASE_URL,
          token: account.botToken,
          fetchFn: this.fetchFn
        }).catch(() => {})
        const remaining = this.getPendingRequests().length
        this.store.appendActivity({
          timestamp: Date.now(),
          direction: 'system',
          botName: 'Listener',
          snippet:
            remaining > 0
              ? `已停止微信消息监听（保留 ${remaining} 条待回传请求，重启后继续转发）`
              : '已停止微信消息监听',
          status: 'ok'
        })
      }
      this.savePollStateNow({ running: false })
      return this.emit()
    }

    this.stopPromise = runStop().finally(() => {
      this.stopPromise = null
    })
    return this.stopPromise
  }

  /**
   * Gracefully stop accepting new WeChat updates, drain pending replies up to `timeoutMs`,
   * wait for both loops to exit, and return any still-pending requests preserved on disk.
   */
  async drain(opts: { timeoutMs?: number; pollIntervalMs?: number } = {}): Promise<DrainBridgeResult> {
    const snapshot = await this.stop({
      drainTimeoutMs: opts.timeoutMs ?? 15_000,
      pollIntervalMs: opts.pollIntervalMs
    })
    return {
      snapshot,
      remainingPending: this.getPendingRequests(),
      pendingReqsFile: this.store.filePath(this.reliable ? 'dispatch-queue.json' : 'pending-reqs.json')
    }
  }

  async restart(): Promise<WeixinSnapshot> {
    await this.stop()
    return this.start()
  }

  get pendingFile(): string {
    return this.store.filePath(this.reliable ? 'dispatch-queue.json' : 'pending-reqs.json')
  }

  async logout(): Promise<WeixinSnapshot> {
    this.cancelQrInternal()
    await this.stop()
    this.pendingReqs.clear()
    this.dispatcher = null
    this.store.clearAccount()
    this.tokenExpired = false
    this.lastError = null
    this.store.appendActivity({
      timestamp: Date.now(),
      direction: 'system',
      botName: 'Account',
      snippet: '已退出微信绑定并清除本地凭据',
      status: 'ok'
    })
    return this.emit()
  }

  async dispose(): Promise<void> {
    this.cancelQrInternal()
    await this.stop()
  }

  // -------------------------------------------------------------------------
  // Typing Indicator
  // -------------------------------------------------------------------------

  private startTypingKeeper(baseUrl: string, token: string, userId: string, typingTicket: string): void {
    this.clearTypingTimer(userId)
    const startedAt = Date.now()
    void sendTyping({
      baseUrl,
      token,
      ilinkUserId: userId,
      typingTicket,
      status: TypingStatus.TYPING,
      fetchFn: this.fetchFn
    }).catch(() => {})

    const timer = setInterval(() => {
      if (!this.running || (!this.dispatcher?.activeCount && Date.now() - startedAt > 90_000)) {
        this.clearTypingTimer(userId)
        return
      }
      void sendTyping({
        baseUrl,
        token,
        ilinkUserId: userId,
        typingTicket,
        status: TypingStatus.TYPING,
        fetchFn: this.fetchFn
      }).catch(() => {})
    }, 8_000)
    timer.unref?.()
    this.typingTimers.set(userId, timer)
  }

  private clearTypingTimer(userId: string): void {
    const existing = this.typingTimers.get(userId)
    if (existing) {
      clearInterval(existing)
      this.typingTimers.delete(userId)
    }
  }

  private async stopTypingNow(baseUrl: string, token: string, userId: string): Promise<void> {
    if (this.dispatcher?.activeCount) return
    this.clearTypingTimer(userId)
    const tickets = this.store.getTypingTickets()
    if (tickets[userId]) {
      await sendTyping({
        baseUrl,
        token,
        ilinkUserId: userId,
        typingTicket: tickets[userId],
        status: TypingStatus.CANCEL,
        fetchFn: this.fetchFn
      }).catch(() => {})
    }
  }

  private async sendWeixinText(
    account: AccountRecord,
    opts: {
      to: string
      text: string
      contextToken?: string
      key?: string
      direction?: string
    }
  ): Promise<SendTextResult[]> {
    const baseUrl = account.baseUrl || DEFAULT_BASE_URL
    const sent = await sendTextWithLedger({
      store: this.store,
      baseUrl,
      token: account.botToken,
      to: opts.to,
      text: opts.text,
      contextToken: opts.contextToken,
      fetchFn: this.fetchFn,
      key: opts.key,
      direction: opts.direction ?? 'reply'
    })
    return sent.results
  }

  private resolveCoalesceWindowMs(): number {
    if (typeof this.coalesceWindowOverride === 'number') {
      return Math.max(0, this.coalesceWindowOverride)
    }
    return Math.max(0, this.store.getConfig().coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS)
  }

  private resolvePollFailureAlertMs(): number {
    if (typeof this.pollFailureAlertOverride === 'number') {
      return Math.max(1, this.pollFailureAlertOverride)
    }
    return Math.max(
      1,
      this.store.getConfig().pollFailureAlertMs ?? DEFAULT_POLL_FAILURE_ALERT_MS
    )
  }

  private savePollStateNow(patch: Partial<PollState>): void {
    try {
      const current =
        this.store.loadPollState().state ?? {
          updatedAt: 0,
          lastPollAt: null,
          lastOkAt: null,
          lastError: null,
          consecutiveFailures: 0,
          failingSince: null,
          running: false
        }
      const next: PollState = { ...current, ...patch, updatedAt: Date.now() }
      this.store.savePollState(next)
    } catch (err) {
      this.log(`save poll state failed: ${String(err)}`)
    }
  }

  private alertStateCorruptLogged = false

  private readAlertState(): AlertState {
    const loaded = this.store.loadAlertState()
    if (loaded.corrupt && !this.alertStateCorruptLogged) {
      this.alertStateCorruptLogged = true
      this.writeErrorLog('alertStateCorrupt', new Error('alert-state.json corrupt; preserving file for inspection'))
    }
    return loaded.state
  }

  private saveAlertStateSafe(patch: Partial<AlertState>): void {
    try {
      const res = this.store.saveAlertState(patch)
      if (res.quarantined) {
        this.log(`quoted corrupt alert-state.json as ${res.quarantined}`)
      }
    } catch (err) {
      this.log(`save alert state failed: ${String(err)}`)
    }
  }

  private resolveQuoteSummary(extracted: { quoteSummary: string; quoteRef?: ExtractedQuoteRef }): string {
    const ref = extracted.quoteRef
    if (!ref) return extracted.quoteSummary
    if (ref.text) return extracted.quoteSummary
    if (ref.msgId && ref.svrId) {
      this.store.upsertQuoteEntries({}, { [ref.svrId]: ref.msgId })
    }
    const loaded = this.store.loadQuoteCache()
    const hit = resolveQuoteRefFromCache(loaded.cache, ref)
    if (hit) {
      const parts: string[] = []
      if (ref.title) parts.push(ref.title)
      if (hit.text) parts.push(hit.text)
      if (hit.media_path && hit.text && !hit.text.includes(hit.media_path)) {
        parts.push(`附件: ${hit.media_path}`)
      }
      if (parts.length > 0) return parts.join(' | ')
    }
    if (extracted.quoteSummary) return extracted.quoteSummary
    if (ref.msgId || ref.svrId) {
      return `（引用的原消息未在本地缓存中找到，id=${ref.msgId || ref.svrId}）`
    }
    return extracted.quoteSummary
  }

  private cacheTextForMessage(msg: WeixinMessage, extractedText: string): { text: string; kind: string } {
    const parts: string[] = []
    let kind = 'text'
    for (const item of msg.item_list ?? []) {
      if (item.type === MessageItemType.TEXT) {
        const txt = item.text_item?.text
        if (txt) parts.push(String(txt))
      } else if (item.type === MessageItemType.VOICE) {
        if (item.voice_item?.text) parts.push(item.voice_item.text)
        else parts.push('[语音]')
        if (kind === 'text') kind = 'voice'
      } else if (
        item.type === MessageItemType.IMAGE ||
        item.type === MessageItemType.FILE ||
        item.type === MessageItemType.VIDEO
      ) {
        parts.push(describeMediaItem(item))
        if (kind === 'text') {
          kind =
            item.type === MessageItemType.IMAGE
              ? 'image'
              : item.type === MessageItemType.FILE
                ? 'file'
                : 'video'
        }
      }
    }
    if (parts.length > 0) return { text: parts.join('\n'), kind }
    return { text: extractedText, kind: 'text' }
  }

  private cacheInboundQuote(
    msg: WeixinMessage,
    msgId: string,
    extractedText: string,
    downloaded: DownloadedMedia[]
  ): void {
    const cacheId = msg.message_id ? String(msg.message_id) : msgId
    if (!cacheId) return
    const { text, kind } = this.cacheTextForMessage(msg, extractedText)
    if (!text) return
    const entry: QuoteCacheEntry = {
      text,
      kind,
      from: 'user',
      at: Date.now(),
      ...(downloaded.length > 0
        ? {
            media_path: downloaded[0].path,
            media_paths: downloaded.map((d) => d.path)
          }
        : {})
    }
    const svrMap =
      msg.svr_id && msg.message_id ? { [String(msg.svr_id)]: String(msg.message_id) } : undefined
    const res = this.store.upsertQuoteEntries({ [cacheId]: entry }, svrMap)
    if (res.quarantined) this.log(`quote cache corrupt, preserved as ${res.quarantined}`)
  }

  private cacheBotEcho(msg: WeixinMessage): void {
    if (!msg.message_id) return
    const parts: string[] = []
    let kind = 'text'
    for (const item of msg.item_list ?? []) {
      if (item.type === MessageItemType.TEXT) {
        const txt = item.text_item?.text
        if (txt) parts.push(String(txt))
      } else if (
        item.type === MessageItemType.IMAGE ||
        item.type === MessageItemType.FILE ||
        item.type === MessageItemType.VIDEO
      ) {
        parts.push(describeMediaItem(item))
        if (kind === 'text') {
          kind =
            item.type === MessageItemType.IMAGE
              ? 'image'
              : item.type === MessageItemType.FILE
                ? 'file'
                : 'video'
        }
      }
    }
    const id = String(msg.message_id)
    const svrMap = msg.svr_id ? { [String(msg.svr_id)]: id } : undefined
    const entries =
      parts.length > 0
        ? {
            [id]: {
              text: parts.join('\n'),
              kind,
              from: 'bot' as const,
              at: Date.now()
            }
          }
        : {}
    const res = this.store.upsertQuoteEntries(entries, svrMap)
    if (res.quarantined) this.log(`quote cache corrupt, preserved as ${res.quarantined}`)
  }

  private async ensureTyping(
    account: AccountRecord,
    fromUserId: string,
    contextToken?: string
  ): Promise<void> {
    const baseUrl = account.baseUrl || DEFAULT_BASE_URL
    const token = account.botToken
    const tickets = this.store.getTypingTickets()
    if (!tickets[fromUserId]) {
      const cfgResp = await getConfig({
        baseUrl,
        token,
        ilinkUserId: fromUserId,
        contextToken,
        fetchFn: this.fetchFn
      }).catch(() => null)
      if (cfgResp?.typing_ticket) {
        this.store.setTypingTicket(fromUserId, cfgResp.typing_ticket)
        tickets[fromUserId] = cfgResp.typing_ticket
      }
    }
    if (tickets[fromUserId]) {
      this.startTypingKeeper(baseUrl, token, fromUserId, tickets[fromUserId])
    }
  }

  private scheduleInboundBatch(
    account: AccountRecord,
    batch: InboundBatch,
    item: InboundBatchItem
  ): void {
    const windowMs = this.resolveCoalesceWindowMs()
    if (windowMs <= 0) {
      const single: InboundBatch = { ...batch, items: [item], timer: null }
      void this.dispatchInboundBatch(single, account)
      return
    }
    if (batch.timer) clearTimeout(batch.timer)
    batch.items.push(item)
    batch.timer = setTimeout(() => {
      const current = this.inboundBatches.get(batch.fromUserId)
      if (!current) return
      current.timer = null
      void this.flushInboundBatch(batch.fromUserId, account).catch((err) => {
        this.log(`flush coalesced batch failed: ${String(err)}`)
      })
    }, windowMs)
  }

  private async flushInboundBatch(key: string, account: AccountRecord): Promise<void> {
    const batch = this.inboundBatches.get(key)
    if (!batch) return
    if (batch.timer) {
      clearTimeout(batch.timer)
      batch.timer = null
    }
    this.inboundBatches.delete(key)
    await this.dispatchInboundBatch(batch, account)
  }

  private async flushAllInboundBatches(account?: AccountRecord | null): Promise<void> {
    const current = this.store.getAccount() ?? account ?? null
    if (!current?.botToken) {
      for (const batch of this.inboundBatches.values()) {
        if (batch.timer) clearTimeout(batch.timer)
      }
      this.inboundBatches.clear()
      return
    }
    for (const key of [...this.inboundBatches.keys()]) {
      await this.flushInboundBatch(key, current)
    }
  }

  private async dispatchInboundBatch(batch: InboundBatch, account: AccountRecord): Promise<void> {
    const items = batch.items
    if (items.length === 0) return
    const baseUrl = account.baseUrl || DEFAULT_BASE_URL
    const token = account.botToken
    const fromUserId = batch.fromUserId
    const targetBot = batch.targetBot
    const entryBot = batch.entryBot
    const routingMode = batch.routingMode
    const effectiveText = items
      .map((it) => it.text)
      .filter((t) => t.trim().length > 0)
      .join('\n')
    const quoteSummaries: string[] = []
    for (const it of items) {
      if (it.quoteSummary && !quoteSummaries.includes(it.quoteSummary)) {
        quoteSummaries.push(it.quoteSummary)
      }
    }
    const downloaded = items.flatMap((it) => it.downloaded)
    const failedMedia = items.flatMap((it) => it.failedMedia)
    const firstMsgId = items[0]?.msgId || ''
    const timeStr = new Date(items[0]?.createdAt || Date.now()).toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai'
    })
    const isDirectMode = routingMode === 'direct'
    const isDirectEntry = isDirectMode || targetBot.toLowerCase() === entryBot.toLowerCase()
    const attachmentBlocks: string[] = []
    if (downloaded.length > 0) {
      attachmentBlocks.push(
        '附件：\n' +
          downloaded
            .map((d) => `- [${d.kind}] ${d.path}${d.fileName ? ` (${d.fileName})` : ''}`)
            .join('\n')
      )
    }
    if (failedMedia.length > 0) {
      attachmentBlocks.push(
        '⚠️ 附件下载失败（未能获取本地文件，请告知主人重新发送或检查网络）：\n' +
          failedMedia.map((f) => `- ${f.label}：${f.error}`).join('\n')
      )
    }
    const fallbackText = effectiveText
      ? effectiveText
      : downloaded.length > 0
        ? '（请查看上方附件路径）'
        : failedMedia.length > 0
          ? '（附件下载失败，详见上方）'
          : '（请查看上方附件路径）'

    let lines: string[]
    if (isDirectEntry) {
      lines = [
        `📱 **微信消息**（${timeStr}）`,
        ...quoteSummaries.map((q) => `> 引用：${q}`),
        ...(attachmentBlocks.length > 0 ? [attachmentBlocks.join('\n')] : []),
        '',
        fallbackText,
        '',
        '---',
        `_说明：回传主人微信请优先使用 \`orca orchestration reply --id <本消息id> --body <回答>\`（多行内容可先写临时文件再用 \`--body-file\`），桥接进程会自动推送到微信。若该命令失败（如 \`terminal_not_found\`、mailbox 不可用或 \`no_active_sender_terminal\`），**立即**改用内置 CLI 兜底（不要重复尝试同一条 orchestration reply）：\`node "${this.cliPath}" send --req <本消息id> --to "${fromUserId}" --text-file <文件> --bot "${targetBot}"\`（文本较长先写临时文件；\`--req\` 以 \`reply:<本消息id>\` 幂等去重，重试不会重复发送）。如需发送图片/文件附件，请执行 \`node "${this.cliPath}" send --to "${fromUserId}" --text-file <文件> --file <附件路径>\`。_`
      ]
    } else {
      const fwdFile = this.store.filePath(
        `fwd-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.txt`
      )
      const fwdBody = [
        ...quoteSummaries.map((q) => `[引用内容] ${q}\n`),
        downloaded.length > 0
          ? `[微信附件路径]\n${downloaded.map((d) => `- ${d.path}`).join('\n')}\n`
          : '',
        failedMedia.length > 0
          ? `[微信附件下载失败]\n${failedMedia.map((f) => `- ${f.label}: ${f.error}`).join('\n')}\n`
          : '',
        effectiveText || (failedMedia.length > 0 ? '（附件下载失败）' : '请查看上方附件并回答。')
      ]
        .filter(Boolean)
        .join('\n')
      this.store.ensureDirs()
      fs.writeFileSync(fwdFile, fwdBody, { encoding: 'utf-8', mode: 0o600 })

      const subjectShort = effectiveText ? `微信: ${effectiveText.slice(0, 32)}` : '微信附件提问'
      lines = [
        `📱 **微信指定 @${targetBot}**（${timeStr}）`,
        ...quoteSummaries.map((q) => `> 引用：${q}`),
        ...(attachmentBlocks.length > 0 ? [attachmentBlocks.join('\n')] : []),
        '',
        fallbackText,
        '',
        '---',
        '**转发与回传步骤**：',
        `1. 立即执行以下命令将问题转交 **${targetBot}**：`,
        `   \`orca orchestration send --to "bot:${targetBot}" --type question --subject ${JSON.stringify(subjectShort)} --body-file "${fwdFile}"\``,
        `   然后本轮使用 \`orca orchestration reply --id <本消息id> --body "已转交 **${targetBot}** 处理，等待回复…"\` 回复即可结束本轮；若该命令失败（如 \`terminal_not_found\`、mailbox 不可用），**立即**改用内置 CLI 兜底：\`node "${this.cliPath}" send --req <本消息id> --to "${fromUserId}" --text-file <文件> --bot "${entryBot}"\`。`,
        `2. 当 **${targetBot}** 回复唤醒你后：提取其回复正文，在最前面加上 \`【${targetBot}】\\n\` 写入临时文件，运行 \`node "${this.cliPath}" send --to "${fromUserId}" --text-file <临时文件> --bot "${targetBot}"\` 发回主人微信；如需发送附件可追加 \`--file <附件路径>\`。`
      ]
    }

    const msgFile = this.store.filePath(
      `inbound-prompt-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.txt`
    )
    this.store.ensureDirs()
    fs.writeFileSync(msgFile, lines.join('\n'), { encoding: 'utf-8', mode: 0o600 })
    try {
      const { requestId } = this.dispatchToOrca({
        targetBot,
        entryBot,
        bodyFilePath: msgFile,
        routingMode,
        subject: effectiveText
          ? `微信${isDirectEntry ? '' : `(@${targetBot})`}: ${effectiveText.slice(0, 32)}`
          : '微信附件消息'
      })
      if (requestId) {
        this.trackPendingReq(requestId, {
          botName: targetBot,
          explicit: batch.explicit,
          fromUserId,
          createdAt: Date.now(),
          summary: (effectiveText || (downloaded.length > 0 ? '微信附件消息' : '微信消息')).slice(0, 120)
        })
      }
      this.store.appendActivity({
        timestamp: Date.now(),
        direction: 'inbound',
        botName: targetBot,
        snippet: (effectiveText || `[${downloaded.length + failedMedia.length} 个附件]`).slice(0, 80),
        status: failedMedia.length > 0 && downloaded.length === 0 ? 'error' : 'ok'
      })
      this.emit()
    } catch (err) {
      const reason = describeOrcaFailure(err, { bot: targetBot })
      const logPath = this.writeErrorLog('dispatch', err, {
        targetBot,
        entryBot,
        routingMode,
        fromUserId
      })
      this.log(`Dispatch to Orca failed: ${reason} (detail: ${logPath})`)
      await this.stopTypingNow(baseUrl, token, fromUserId)
      this.store.appendActivity({
        timestamp: Date.now(),
        direction: 'inbound',
        botName: targetBot,
        snippet: `投递失败(${targetBot}): ${reason}`.slice(0, 160),
        status: 'error'
      })
      this.emit()
      await this.sendWeixinText(account, {
        to: fromUserId,
        text: `⚠️ 投递到 Orca (${targetBot}) 失败：${reason}\n\n完整错误已写入 ${logPath}`,
        contextToken: batch.contextToken,
        key: `dispatch-fail:${firstMsgId || Date.now()}`,
        direction: 'reply'
      }).catch(() => {})
    } finally {
      try {
        fs.unlinkSync(msgFile)
      } catch {}
    }
  }

  // -------------------------------------------------------------------------
  // Dispatch to Orca
  // -------------------------------------------------------------------------

  /**
   * Resolve the `--chat` argument for `direct` mode on a target bot.
   * Orca 1.4.300+ accepts `<chat_id>` or `new` (titled from `--subject`) rather than a title string.
   * Reuse an existing open subchat titled `微信 ClawBot` when present; otherwise pass `new` with
   * `--subject "微信 ClawBot"` so Orca creates one automatically. Falls back to the literal title
   * if `orca bot chats` is unavailable on older Orca builds.
   */
  private resolveDirectChatTarget(targetBot: string): { chatArg: string; isNew: boolean } {
    try {
      const raw = this.runOrca(['bot', 'chats', '--bot', targetBot, '--json'], { timeoutMs: 8_000 })
      const parsed = JSON.parse(raw) as {
        result?: { chats?: Record<string, unknown>[] }
        chats?: Record<string, unknown>[]
      }
      const chats = parsed?.result?.chats ?? parsed?.chats
      if (Array.isArray(chats)) {
        const matching = chats
          .filter(
            (c) =>
              c &&
              typeof c.id === 'string' &&
              c.id.trim() !== '' &&
              c.closed !== true &&
              String(c.title ?? '') === DIRECT_SUBCHAT_TITLE
          )
          .sort((a, b) => Number(b.lastActivityAt ?? 0) - Number(a.lastActivityAt ?? 0))
        if (matching.length > 0) {
          return { chatArg: String(matching[0].id), isNew: false }
        }
        return { chatArg: 'new', isNew: true }
      }
    } catch (err) {
      this.writeErrorLog('botChats', err, { targetBot })
      this.log(`bot chats lookup skipped for ${targetBot}: ${describeOrcaFailure(err, { bot: targetBot })}`)
    }
    return { chatArg: DIRECT_SUBCHAT_TITLE, isNew: false }
  }

  private dispatchToOrca(opts: {
    targetBot: string
    entryBot: string
    bodyFilePath: string
    subject: string
    routingMode: 'unified' | 'direct'
  }): { isDirectEntry: boolean; requestId: string | null } {
    const { targetBot, entryBot, bodyFilePath, subject, routingMode } = opts
    const fromArgs = process.env.ORCA_TERMINAL_HANDLE?.trim()
      ? []
      : ['--from', this.requireSenderHandle()]

    let args: string[]
    let isDirectEntry: boolean

    if (routingMode === 'direct') {
      isDirectEntry = true
      const { chatArg, isNew } = this.resolveDirectChatTarget(targetBot)
      args = [
        'orchestration',
        'send',
        ...fromArgs,
        '--to',
        `bot:${targetBot}`,
        '--chat',
        chatArg,
        '--type',
        'question',
        '--subject',
        isNew ? DIRECT_SUBCHAT_TITLE : subject,
        '--body-file',
        bodyFilePath,
        '--json'
      ]
    } else {
      isDirectEntry = targetBot.toLowerCase() === entryBot.toLowerCase()
      const msgType = isDirectEntry ? 'question' : 'handoff'
      args = [
        'orchestration',
        'send',
        ...fromArgs,
        '--to',
        `bot:${entryBot}`,
        '--type',
        msgType,
        '--subject',
        subject,
        '--body-file',
        bodyFilePath,
        '--json'
      ]
    }

    const rawSend = this.runOrca(args)
    let requestId: string | null = null
    try {
      const sendJson = JSON.parse(rawSend) as {
        result?: { messageId?: string; id?: string }
        messageId?: string
      }
      requestId = sendJson?.result?.messageId || sendJson?.result?.id || sendJson?.messageId || null
    } catch {
      const idMatch = rawSend.match(/messageId=(msg_[A-Za-z0-9_]+)/)
      requestId = idMatch?.[1] || null
    }
    return { isDirectEntry, requestId }
  }

  // -------------------------------------------------------------------------
  // iLink Long-Poll Loop
  // -------------------------------------------------------------------------

  private async runUpdatesLoop(account: AccountRecord, signal: AbortSignal): Promise<void> {
    const baseUrl = account.baseUrl || DEFAULT_BASE_URL
    const cdnBaseUrl = account.cdnBaseUrl || DEFAULT_CDN_BASE_URL
    const token = account.botToken
    let getUpdatesBuf = this.store.getSyncBuf()
    let nextTimeoutMs = 35_000
    let consecutiveFailures = 0

    const seenLoaded = this.store.loadSeenIds()
    const seenSet = new Set<string>(seenLoaded.ids)
    if (seenLoaded.corrupt) {
      this.writeErrorLog('seenIdsCorrupt', new Error('seen-ids.json corrupt; preserving file'))
      this.log('seen-ids.json corrupt; preserving file for inspection')
    }

    const alertThreshold = this.resolvePollFailureAlertMs()
    const retryDelay = (failures: number): number =>
      failures >= 3 ? this.pollRetryMaxDelayMs : this.pollRetryBaseDelayMs

    const recordFailure = async (errMsg: string, err?: unknown): Promise<void> => {
      if (this.reliable) errMsg = 'poll_failed'
      consecutiveFailures += 1
      const now = Date.now()
      const state = this.readAlertState()
      let failingSince = state.pollFailingSince ?? null
      if (failingSince == null) {
        failingSince = now
        this.saveAlertStateSafe({ pollFailingSince: failingSince })
      }
      this.savePollStateNow({
        lastPollAt: now,
        lastError: errMsg,
        consecutiveFailures,
        failingSince,
        running: this.running
      })
      this.log(`getUpdates failure (${consecutiveFailures}): ${errMsg}`)
      const alreadyAlerted = state.pollFailureAlertedAt != null
      if (!alreadyAlerted && now - failingSince >= alertThreshold) {
        this.saveAlertStateSafe({ pollFailureAlertedAt: now })
        this.writeErrorLog('pollFailure', err ?? new Error(errMsg), {
          consecutiveFailures,
          failingSince,
          durationMs: now - failingSince,
          lastError: errMsg
        })
        const minutes = Math.max(1, Math.round((now - failingSince) / 60_000))
        this.store.appendActivity({
          timestamp: now,
          direction: 'system',
          botName: 'iLink',
          snippet: `微信长轮询连续失败约 ${minutes} 分钟：${errMsg}`.slice(0, 160),
          status: 'error'
        })
        this.onNotify?.(
          'WeChat ClawBot 轮询异常',
          `微信消息长轮询已连续失败约 ${minutes} 分钟：${errMsg.slice(0, 160)}。插件会自动重试，恢复后会再通知你。`
        )
        this.emit()
      }
      await sleep(retryDelay(consecutiveFailures), signal)
    }

    const recordSuccess = (now: number): void => {
      const wasFailures = consecutiveFailures
      const state = this.readAlertState()
      const wasPollAlerted = state.pollFailureAlertedAt != null
      const failingSince = state.pollFailingSince ?? null
      consecutiveFailures = 0
      const patch: Partial<AlertState> = {}
      if (state.pollFailingSince != null) patch.pollFailingSince = null
      if (state.pollFailureAlertedAt != null) patch.pollFailureAlertedAt = null
      if (
        state.tokenExpiredNotified ||
        state.tokenExpiredSince != null ||
        state.tokenExpiredNotifiedAt != null
      ) {
        patch.tokenExpiredSince = null
        patch.tokenExpiredNotifiedAt = null
        patch.tokenExpiredNotified = false
      }
      if (Object.keys(patch).length > 0) this.saveAlertStateSafe(patch)
      this.savePollStateNow({
        lastPollAt: now,
        lastOkAt: now,
        lastError: null,
        consecutiveFailures: 0,
        failingSince: null,
        running: this.running
      })
      if (wasPollAlerted) {
        const minutes = Math.max(1, Math.round((failingSince ? now - failingSince : 0) / 60_000))
        this.store.appendActivity({
          timestamp: now,
          direction: 'system',
          botName: 'iLink',
          snippet: `微信消息轮询已恢复正常（此前连续失败约 ${minutes} 分钟）`,
          status: 'ok'
        })
        this.onNotify?.(
          'WeChat ClawBot 轮询已恢复',
          `微信消息长轮询已恢复正常（此前连续失败约 ${minutes} 分钟）。`
        )
        this.emit()
      } else if (wasFailures > 0) {
        this.log(`getUpdates recovered after ${wasFailures} failure(s)`)
      }
    }

    const handleTokenExpired = (): void => {
      const now = Date.now()
      const state = this.readAlertState()
      this.running = false
      this.tokenExpired = true
      this.lastError = '微信登录会话已过期 (-14)，请重新扫码绑定'
      if (!state.tokenExpiredNotified) {
        this.saveAlertStateSafe({
          tokenExpiredSince: state.tokenExpiredSince ?? now,
          tokenExpiredNotifiedAt: now,
          tokenExpiredNotified: true
        })
        this.writeErrorLog('tokenExpired', new Error('getUpdates returned -14 (login expired)'), {
          errcode: STALE_TOKEN_ERRCODE
        })
        this.store.appendActivity({
          timestamp: now,
          direction: 'system',
          botName: 'iLink',
          snippet: '会话已过期 (-14)，监听已停止，请重新扫码',
          status: 'error'
        })
        this.onNotify?.('WeChat ClawBot 登录已过期', '微信返回 -14，请在面板中重新扫码连接。')
      } else {
        if (state.tokenExpiredSince == null) this.saveAlertStateSafe({ tokenExpiredSince: now })
        this.log('getUpdates -14 again; expiry reminder was already sent')
      }
      this.savePollStateNow({ lastError: this.lastError, running: false })
      this.emit()
    }

    while (!signal.aborted && this.running) {
      try {
        const pollStartedAt = Date.now()
        this.savePollStateNow({ lastPollAt: pollStartedAt, running: this.running })
        const resp = await getUpdates({
          baseUrl,
          token,
          getUpdatesBuf,
          timeoutMs: nextTimeoutMs,
          abortSignal: signal,
          fetchFn: this.fetchFn
        })
        if (signal.aborted) break

        if (resp.longpolling_timeout_ms && resp.longpolling_timeout_ms > 0) {
          nextTimeoutMs = resp.longpolling_timeout_ms
        }

        const isErr =
          (resp.ret !== undefined && resp.ret !== 0) ||
          (resp.errcode !== undefined && resp.errcode !== 0)
        if (isErr) {
          if (resp.errcode === STALE_TOKEN_ERRCODE || resp.ret === STALE_TOKEN_ERRCODE) {
            handleTokenExpired()
            return
          }
          const msg = `ret=${resp.ret} errcode=${resp.errcode} errmsg=${resp.errmsg || ''}`
          await recordFailure(msg, new Error(msg))
          continue
        }

        recordSuccess(Date.now())
        const nextUpdatesBuf =
          resp.get_updates_buf != null && resp.get_updates_buf !== '' ? resp.get_updates_buf : null

        const newSeenIds: string[] = []
        const batchSeen = new Set<string>()
        for (const msg of resp.msgs ?? []) {
          const fromUserId = (msg.from_user_id || '').trim()
          if (msg.message_type !== MessageType.BOT && (!account.ownerUserId || fromUserId !== account.ownerUserId)) continue
          const msgId =
            msg.message_id ||
            msg.item_list?.find((i) => i.msg_id)?.msg_id ||
            `${msg.seq}-${msg.create_time_ms}`
          if (this.reliable && !msg.message_id && !msg.item_list?.some(i => i.msg_id) &&
              (msg.seq == null || !msg.create_time_ms)) throw new Error('missing_message_id')
          if (msgId && (seenSet.has(msgId) || batchSeen.has(msgId))) continue
          if (msgId) {
            batchSeen.add(msgId)
            newSeenIds.push(msgId)
          }
          if (msg.message_type === MessageType.BOT) {
            this.cacheBotEcho(msg)
            continue
          }
          if (msg.context_token) {
            this.store.setContextToken(fromUserId, msg.context_token)
          }
          await this.handleIncomingMessage(account, msg, msgId || '')
        }

        if (newSeenIds.length > 0) {
          const res = this.store.markSeenIds(newSeenIds)
          if (!res.ok) {
            if (res.corrupt) {
              this.writeErrorLog(
                'seenIdsCorrupt',
                new Error('seen-ids.json corrupt; refusing to overwrite'),
                { batchIds: newSeenIds.length }
              )
            } else {
              this.writeErrorLog(
                'seenIdsWrite',
                new Error('failed to persist seen message ids'),
                { batchIds: newSeenIds.length }
              )
            }
          }
          if (!res.ok && this.dispatcher?.enabled) throw new Error('seen-ids 未落盘，保留游标')
          for (const id of newSeenIds) seenSet.add(id)
        }
        if (nextUpdatesBuf !== null) {
          this.store.saveSyncBuf(nextUpdatesBuf)
          getUpdatesBuf = nextUpdatesBuf
        }
        if (this.dispatcher?.enabled && this.running) {
          void this.dispatcher.pump().catch(err => this.writeErrorLog('dispatcherPump', err))
        }
        if (signal.aborted) break
        if (newSeenIds.length === 0 && Date.now() - pollStartedAt < 100) {
          await sleep(100, signal)
        }
      } catch (err) {
        if (signal.aborted) break
        const msg = err instanceof Error ? err.message : String(err)
        await recordFailure(`loop exception: ${msg}`, err)
      }
    }
  }

  private get reliable() {
    return this.dispatcher && 'reliable' in this.dispatcher ? this.dispatcher : null
  }

  private async handleIncomingMessage(
    account: AccountRecord,
    msg: WeixinMessage,
    msgId: string
  ): Promise<void> {
    const fromUserId = (msg.from_user_id || '').trim()
    if (!fromUserId) return
    const cdnBaseUrl = account.cdnBaseUrl || DEFAULT_CDN_BASE_URL
    const extracted = extractMessageContent(msg)
    const quoteSummary = this.resolveQuoteSummary(extracted)
    const downloaded: DownloadedMedia[] = []
    const failedMedia: FailedMedia[] = []
    for (const mItem of extracted.mediaItems) {
      const label = describeMediaItem(mItem)
      try {
        const dl = await downloadInboundMedia(
          mItem,
          this.store.inboundDir,
          cdnBaseUrl,
          this.fetchFn,
          this.mediaDownloadOptions
        )
        if (dl) downloaded.push(dl)
        else failedMedia.push({ label, error: 'missing download URL or aes_key' })
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err)
        failedMedia.push({ label, error })
        if (!this.reliable) this.log(`Media download failed (${label}): ${error}`)
        this.writeErrorLog('mediaDownload', err, { msgId, item: label })
      }
    }
    const text = extracted.text
    this.cacheInboundQuote(msg, msgId, text, downloaded)
    if (!text && downloaded.length === 0 && failedMedia.length === 0) return

    if (this.reliable) {
      // Persist before any bot lookup, typing call or local command reply. Reliable
      // mode pins Home and never lets a routing hint widen the recipient list.
      this.reliable.receive({
        msgId, createdAt: msg.create_time_ms || Date.now(), text, quoteSummary, hasQuote: !!extracted.quoteRef, downloaded,
        failedMedia: failedMedia.map(m => ({ label: m.label, error: 'download_failed' }))
      }, this.isStopCommand(text))
      return
    }
    await this.refreshBots()
    const cfg = this.store.getConfig()
    if (this.isStopCommand(text)) {
      await this.handleStopCommand(account, fromUserId, msgId, msg.context_token)
      return
    }
    const entryBot = resolveEntryBotName(this.bots, cfg.entryBot)
    const defaultBot = resolveDefaultBotName(this.bots, cfg.defaultBot, cfg.entryBot)
    const routeInfo = parseAgentRouting(text, this.bots, defaultBot)
    const isImmediateDirective =
      routeInfo.kind === 'list_agents' ||
      routeInfo.kind === 'switch_agent' ||
      (routeInfo.kind === 'route' && routeInfo.explicit)

    if (isImmediateDirective && this.dispatcher?.enabled) this.dispatcher.flushWindow()
    if (isImmediateDirective && this.inboundBatches.has(fromUserId)) {
      await this.flushInboundBatch(fromUserId, account)
    }

    if (routeInfo.kind === 'list_agents') {
      const reply = (this.dispatcher?.enabled ? '并发已开启，独立查询请加“只读 ”前缀。\n' : '') + formatAgentsListReply({
        routingMode: cfg.routingMode,
        entryBot,
        defaultBot,
        bots: this.bots
      })
      await this.sendWeixinText(account, {
        to: fromUserId,
        text: reply,
        contextToken: msg.context_token,
        key: `cmd:${msgId}:agents`,
        direction: 'reply'
      }).catch((err) => this.log(`send /agents reply failed: ${String(err)}`))
      this.store.appendActivity({
        timestamp: Date.now(),
        direction: 'outbound',
        botName: 'Command',
        snippet: '/agents -> 已返回可用 Bot 列表',
        status: 'ok'
      })
      this.emit()
      return
    }

    if (routeInfo.kind === 'switch_agent') {
      const resolved = resolveBotName(routeInfo.rawTarget, this.bots)
      if (!resolved) {
        const available = this.bots.map((b) => b.name).join('、') || entryBot
        await this.sendWeixinText(account, {
          to: fromUserId,
          text: `⚠️ 未找到名为 "${routeInfo.rawTarget}" 的 Bot。\n当前可用：${available}`,
          contextToken: msg.context_token,
          key: `cmd:${msgId}:use-miss`,
          direction: 'reply'
        }).catch((err) => this.log(`send /use error reply failed: ${String(err)}`))
        return
      }
      this.store.saveConfig({ defaultBot: resolved })
      await this.sendWeixinText(account, {
        to: fromUserId,
        text:
          this.dispatcher?.enabled
            ? `✅ 默认回答切换为：${resolved}（并发子会话）。`
            : cfg.routingMode === 'unified'
            ? `✅ 已将默认回答切换为：${resolved}\n所有消息仍统一汇总在 Orca 的 ${entryBot} 主窗口展示。`
            : `✅ 已将默认回答切换为：${resolved}（直达子会话模式）。`,
        contextToken: msg.context_token,
        key: `cmd:${msgId}:use`,
        direction: 'reply'
      }).catch((err) => this.log(`send /use reply failed: ${String(err)}`))
      this.store.appendActivity({
        timestamp: Date.now(),
        direction: 'system',
        botName: resolved,
        snippet: `通过微信 /use 切换默认回答 Bot -> ${resolved}`,
        status: 'ok'
      })
      this.emit()
      return
    }

    const targetBot = routeInfo.botName || entryBot
    if (this.bots.length === 0) {
      const reason =
        '本机 Orca 里还没有可用的 Bot，插件没有可投递的目标。先在 Orca 里创建/打开一个 Bot，再把插件设置里的入口 Bot 填成它的名字。'
      await this.sendWeixinText(account, {
        to: fromUserId,
        text: `⚠️ ${reason}`,
        contextToken: msg.context_token,
        key: `cmd:${msgId}:no-bots`,
        direction: 'reply'
      }).catch((err) => this.log(`send no-bots reply failed: ${String(err)}`))
      this.store.appendActivity({
        timestamp: Date.now(),
        direction: 'inbound',
        botName: entryBot,
        snippet: reason.slice(0, 160),
        status: 'error'
      })
      this.emit()
      return
    }

    const effectiveText = routeInfo.cleanText
    const explicit = routeInfo.explicit
    if (explicit && !effectiveText && downloaded.length === 0 && failedMedia.length === 0) {
      await this.sendWeixinText(account, {
        to: fromUserId,
        text: `请在 @${targetBot} 后面附上要发送的内容，或发 \`/use ${targetBot}\` 切换默认 Bot。`,
        contextToken: msg.context_token,
        key: `cmd:${msgId}:empty`,
        direction: 'reply'
      }).catch((err) => this.log(`send empty-content reply failed: ${String(err)}`))
      return
    }

    if (!this.dispatcher?.enabled || !this.typingTimers.has(fromUserId)) {
      await this.ensureTyping(account, fromUserId, msg.context_token)
    }
    const item: InboundBatchItem = {
      msgId,
      createdAt: msg.create_time_ms || Date.now(),
      text: effectiveText,
      quoteSummary,
      downloaded,
      failedMedia
    }
    if (this.dispatcher?.enabled) {
      this.dispatcher.enqueue(targetBot, explicit, item, this.resolveCoalesceWindowMs())
      return
    }

    const contextToken =
      msg.context_token || this.store.getContextTokens()[fromUserId] || ''

    if (explicit) {
      const single: InboundBatch = {
        fromUserId,
        targetBot,
        entryBot,
        explicit: true,
        routingMode: cfg.routingMode,
        contextToken,
        items: [item],
        timer: null
      }
      await this.dispatchInboundBatch(single, account)
      return
    }

    const windowMs = this.resolveCoalesceWindowMs()
    if (windowMs <= 0) {
      const single: InboundBatch = {
        fromUserId,
        targetBot,
        entryBot,
        explicit,
        routingMode: cfg.routingMode,
        contextToken,
        items: [item],
        timer: null
      }
      await this.dispatchInboundBatch(single, account)
      return
    }

    let batch = this.inboundBatches.get(fromUserId)
    if (
      batch &&
      (batch.targetBot !== targetBot ||
        batch.entryBot !== entryBot ||
        batch.routingMode !== cfg.routingMode ||
        batch.explicit !== explicit)
    ) {
      await this.flushInboundBatch(fromUserId, account)
      batch = undefined
    }
    if (!batch) {
      batch = {
        fromUserId,
        targetBot,
        entryBot,
        explicit,
        routingMode: cfg.routingMode,
        contextToken,
        items: [],
        timer: null
      }
      this.inboundBatches.set(fromUserId, batch)
    }
    if (msg.context_token) batch.contextToken = msg.context_token
    this.scheduleInboundBatch(account, batch, item)
  }

  // -------------------------------------------------------------------------
  // Orca Reply Forwarder Loop
  // -------------------------------------------------------------------------

  private async pollOrcaInboxOnce(account: AccountRecord): Promise<number> {
    const baseUrl = account.baseUrl || DEFAULT_BASE_URL
    const token = account.botToken
    let forwarded = 0
    if (this.dispatcher) {
      try {
        await this.dispatcher.tick()
        if (!this.pendingReqs.size && !this.inboundBatches.size && this.dispatcher.activeCount === 0 && this.typingTimers.has(account.ownerUserId)) {
          await this.stopTypingNow(baseUrl, token, account.ownerUserId)
        }
        if (this.dispatcher.enabled && this.running) void this.dispatcher.pump().catch(err => this.writeErrorLog('dispatcherPump', err))
      } catch (err) {
        this.writeErrorLog('dispatcherTick', err)
      }
      if (!this.pendingReqs.size) return 0
    }

    try {
      // Read every mailbox on this Orca: a plugin worker has no terminal identity, and the
      // terminal used as sender may be gone by the time the bot answers. Replies are matched
      // back to the request this bridge issued, so other agents' mail is ignored below.
      const raw = await this.asyncOrca(
        ['orchestration', 'inbox', '--json', '--full', '--limit', '80'],
        { timeoutMs: 10_000 }
      )
      const parsed = JSON.parse(raw) as {
        result?: { messages?: Record<string, unknown>[]; delivery?: { messages?: Record<string, unknown>[] } }
        messages?: Record<string, unknown>[]
      }
      const messages =
        parsed?.result?.messages || parsed?.result?.delivery?.messages || parsed?.messages || []

      for (const m of messages) {
        let payloadObj: {
          requestId?: string
          botAnswer?: { from?: string }
          botRequest?: unknown
        } | null = null
        if (typeof m.payload === 'string') {
          try {
            payloadObj = JSON.parse(m.payload) as {
              requestId?: string
              botAnswer?: { from?: string }
              botRequest?: unknown
            }
          } catch {}
        } else if (m.payload && typeof m.payload === 'object') {
          payloadObj = m.payload as {
            requestId?: string
            botAnswer?: { from?: string }
            botRequest?: unknown
          }
        }

        const msgId = String(m.id || '')
        const reqId = payloadObj?.requestId || String(m.thread_id || '')
        const rawFrom = String((m as { from_handle?: unknown }).from_handle || '')
        const botFrom =
          payloadObj?.botAnswer?.from || (rawFrom.startsWith('bot:') ? rawFrom.slice(4) : '')
        const bodyText = String(m.body || '').trim()

        if (!bodyText || bodyText === 'NO_REPLY') continue
        // Filter out Orca's synthetic fallback notices: old "ended its turn without a reply",
        // 1.4.300+ "ended its turn without answering your question, ...", and the
        // owner-removed-question notice ("<bot>'s owner removed your question before ...").
        if (/\bended its turn without\b|\bremoved your question before\b/i.test(bodyText)) continue
        if (payloadObj?.botRequest || (msgId && msgId === reqId)) continue

        // Only relay answers to a question this bridge asked; inbox spans every mailbox.
        const reqMeta = reqId ? this.pendingReqs.get(reqId) : null
        const answerLike = Boolean(payloadObj?.botAnswer) || String(m.type || '') === 'status'
        if (!reqMeta || !answerLike) continue

        const delivered = this.store.getDeliveredReqs()
        if (reqId && delivered[reqId]) {
          this.untrackPendingReq(reqId)
          continue
        }

        const latestAccount = this.store.getAccount()
        const toUserId = reqMeta?.fromUserId || latestAccount?.ownerUserId || account.ownerUserId
        if (!toUserId || (this.dispatcher && toUserId !== account.ownerUserId)) continue

        const contextToken = this.store.getContextTokens()[toUserId]
        const cfg = this.store.getConfig()
        const entryBot = resolveEntryBotName(this.bots, cfg.entryBot)
        const label = botFrom || reqMeta?.botName || ''
        const showPrefix =
          Boolean(label) && (Boolean(reqMeta?.explicit) || label.toLowerCase() !== entryBot.toLowerCase())
        const finalReply = showPrefix ? `【${label}】\n${bodyText}` : bodyText

        await this.sendWeixinText(latestAccount ?? account, {
          to: toUserId,
          text: finalReply,
          contextToken,
          ...(reqId ? { key: `reply:${reqId}` } : {}),
          direction: 'reply'
        })
        await this.stopTypingNow(baseUrl, token, toUserId)
        if (reqId) {
          this.store.markDeliveredReq(reqId)
          this.pendingReqs.delete(reqId)
        }
        forwarded += 1
        this.store.appendActivity({
          timestamp: Date.now(),
          direction: 'outbound',
          botName: label || entryBot,
          snippet: bodyText.slice(0, 80),
          status: 'ok'
        })
        this.emit()
      }
    } catch (err) {
      this.writeErrorLog('inbox', err)
    }
    return forwarded
  }

  private async runOrcaReplyForwarder(account: AccountRecord, signal: AbortSignal): Promise<void> {
    while (!signal.aborted && this.running) {
      await this.pollOrcaInboxOnce(account)
      await this.checkLongTaskNotices(account).catch((err) => this.writeErrorLog('longTaskNotice', err))
      await sleep(this.reliable ? 200 : 1500, signal)
    }
  }
}
