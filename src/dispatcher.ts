import { ReliableInbox } from './reliable-inbox'
import { randomUUID } from 'node:crypto'
import { withFileLock, withFileLockSync } from './filelock'
import { IlinkRateLimitError } from './ilink-limit.mjs'
import fs from 'node:fs'
import os from 'node:os'
import type { DownloadedMedia } from './ilink'
import type { AccountRecord, PersistedBridgeConfig, StateStore } from './state'

export interface InboundBatchItem {
  msgId: string
  createdAt: number
  text: string
  quoteSummary: string
  hasQuote?: boolean
  downloaded: DownloadedMedia[]
  failedMedia: { label: string; error: string }[]
}

export interface DispatchTask {
  id: number
  bot: string
  explicit: boolean
  items: InboundBatchItem[]
  question: string
  readyAt: number
  readOnly: boolean
  slot?: 0 | 1
  sender?: string
  orcaRetryReqId?: string
  chatArg?: string
  subject?: string
  prefix: string
  checkAt?: number
  dirty?: boolean
  lateUntil?: number
  noticeSent?: boolean
  chatId?: string
  requestId?: string
  startedAt?: number
  deadline?: number
  reliable?: boolean
  status: 'received' | 'started' | 'fallback_started' | 'verify' | 'queued' | 'dispatching' | 'running' | 'answered' | 'late_watch' | 'late_replied' | 'failed'
  reply?: string
  deliveredAt?: number
  retryAt?: number
  attempts?: number
  hold?: boolean
}

export interface Queue {
  version: 1
  owner: string
  account: string
  sequence: number
  revision: number
  quotaErrors: number
  tasks: DispatchTask[]
  receivedIds?: string[]
  homeRecovery?: {
    down: boolean
    failures: number
    due: number
    probe?: {
      nonce: string; sentAt: number; mailId?: string
      sender?: string; senderInstance?: string; bot?: string; session?: string
    }
  }
  pauseUntil: number
  pauseReason: string
}

export type AsyncOrca = (args: string[], opts?: { timeoutMs?: number }) => Promise<string>

export interface DispatchOptions {
  cliPath?: string
  run: AsyncOrca
  send: (text: string, key: string) => Promise<void>
  log: (event: string, err: unknown) => void
  check?: (dir: string) => string
}

const FILE = 'dispatch-queue.json'
const MAX_PENDING = 10
const MAX_HISTORY = 50
const DAY = 86_400_000
const DEFAULT_TIMEOUT = 30 * 60_000

function read<T>(store: StateStore, file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(store.filePath(file), 'utf8')) as T
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw err
  }
}

export function resourcePressure(dir: string): string {
  if (os.loadavg()[0] > 2 * os.availableParallelism()) return '系统负载过高'
  const disk = fs.statfsSync(dir)
  if (disk.bavail * disk.bsize < 512 * 1024 ** 2) return '磁盘空间不足'
  return ''
}

// Permission to overlap must be explicit. Attachments and ambiguous instructions
// go through the same single writer as code changes and memory updates.
export function isReadOnly(items: InboundBatchItem[]): boolean {
  return items.every(i => !i.quoteSummary && !i.downloaded.length && !i.failedMedia.length &&
    /^(?:只读|\/read|\/p)[\s:：]+\S/i.test(i.text) &&
    !/写入|待办|同步|记录|Obsidian|刚才|上一个|上次|继续|保存|记住|记忆|代码|开发|修改|更新|删除|部署|提交|重构|编译|构建|\b(?:write|commit|push|build|deploy|code|delete|memory)\b/i.test(i.text))
}

function prefix(task: DispatchTask): string {
  const summary = Array.from(task.question.replace(/\s+/g, ' ').replace(/[【】]/g, '').trim())
  return '【#' + task.id + ' ' + summary.slice(0, 36).join('') + (summary.length > 36 ? '…' : '') + '】'
}

function busy(task: DispatchTask): boolean {
  return task.status === 'running' || task.status === 'dispatching'
}

// Orca 1.4.315 may omit chatId and prepend "your owner's agent: " to
// the subject. Never fall back to a different chat if a known ID closed.
function findSlotChat(chats: Array<{ id: string; title: string }>, task: DispatchTask) {
  if (task.dirty) return
  if (task.chatId) return chats.find(c => c.id === task.chatId)
  if (!task.subject) return
  const matches = chats.filter(c =>
    c.title === task.subject || (typeof c.title === 'string' && c.title.endsWith(': ' + task.subject))
  )
  return matches.length === 1 ? matches[0] : undefined
}

function prompt(task: DispatchTask): string {
  return [
    task.readOnly
      ? '严格只读独立问题。禁止写文件、修改记忆、调用写工具、派发下级或执行副作用。需要写操作时只说明原因。'
      : '微信主会话，保留上下文。写操作与记忆写入必须串行，先核对冲突和授权。重代码用 worker-start --worktree new-child 隔离，先确认仓库和授权。',
    '任务 #' + task.id + '。不再转给 Home。仅在完成时调用 orca orchestration reply --id <本消息id> --body <最终回答> 一次，禁止直接发送微信、过程回执或添加任务前缀。',
    ...task.items.flatMap(i => [
      i.quoteSummary ? '> 引用：' + i.quoteSummary : '',
      ...i.downloaded.map(d => '附件 [' + d.kind + '] ' + d.path),
      ...i.failedMedia.map(m => '附件下载失败：' + m.label),
      i.text
    ])
  ].filter(Boolean).join('\n')
}

// Only the listener owns the queue. A revision check inside the file lock
// fences stale snapshots without holding a synchronous lock across CLI I/O.
export class Dispatcher {
  private readonly queue: Queue
  private readonly timeout: number
  private broken = false
  private pumping?: Promise<void>

  static open(store: StateStore, account: AccountRecord, opts: DispatchOptions): Dispatcher | ReliableInbox | null {
    const cfg = read<Partial<PersistedBridgeConfig>>(store, 'config.json', {}).dispatcher ?? { enabled: false }
    if (typeof cfg.enabled !== 'boolean') throw new Error('dispatcher.enabled 配置无效')
    if ([cfg.recoverHome, cfg.backlogKeepAlive].some(v => v !== undefined && typeof v !== 'boolean') ||
        (cfg.backlogKeepAlive && !cfg.recoverHome) || (cfg.recoverHome && !cfg.claimMode)) {
      throw new Error('保活需要启用 recoverHome，恢复探针需要启用 claimMode')
    }
    if (cfg.reliableInbox !== undefined && typeof cfg.reliableInbox !== 'boolean') throw new Error('reliableInbox 配置无效')
    if (!cfg.reliableInbox && (cfg.claimMode || cfg.fallbackAgents?.length)) {
      throw new Error('请先启用可靠收件')
    }
    const prior = read<Queue | null>(store, FILE, null)
    if (cfg.reliableInbox) {
      if (!cfg.enabled) throw new Error('reliableInbox 需要启用 dispatcher')
      return new ReliableInbox(store, account, { ...opts, check: opts.check ?? resourcePressure }, prior)
    }
    if (prior?.tasks.some(t => t.reliable && (!t.deliveredAt || t.hold))) {
      throw new Error('可靠队列未排空，请先核实所有权并恢复可靠模式')
    }
    if (!cfg.enabled) {
      if (!prior?.tasks.some(t => t.hold || busy(t) || t.reply || t.status === 'late_watch')) return null
      if (prior.tasks.some(t => (!t.readOnly && busy(t)) || (t.hold && t.id !== cfg.releaseTaskId))) {
        throw new Error('回退前请核实未完成写任务')
      }
      // Freeze queued work and watch only previously issued requests. New
      // questions go straight through the legacy route, including during late_watch.
      return new Dispatcher(store, account, opts, false, DEFAULT_TIMEOUT, cfg.releaseTaskId)
    }
    if (!account.ownerUserId?.trim() || cfg.ownerUserId !== account.ownerUserId) {
      throw new Error('并发调度必须指定与微信绑定完全一致的 ownerUserId')
    }
    if (store.getConfig().routingMode !== 'unified') throw new Error('启用并发前请切换到 unified')
    return new Dispatcher(store, account, opts, true, cfg.timeoutMs ?? DEFAULT_TIMEOUT, cfg.releaseTaskId)
  }

  private constructor(private readonly store: StateStore, account: AccountRecord,
    private readonly opts: DispatchOptions, readonly enabled: boolean, timeout: number, releaseTaskId?: number) {
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > DAY) throw new Error('dispatcher timeoutMs 无效')
    this.timeout = timeout
    this.queue = read<Queue>(store, FILE, {
      version: 1, owner: account.ownerUserId, account: account.accountId, revision: 0,
      sequence: 0, tasks: [], pauseUntil: 0, pauseReason: '', quotaErrors: 0
    })
    const q = this.queue
    if (q.version !== 1 || q.owner !== account.ownerUserId || q.account !== account.accountId ||
        !Number.isSafeInteger(q.sequence) || !Number.isSafeInteger(q.revision) || !Array.isArray(q.tasks) ||
        q.tasks.some(t => !Number.isSafeInteger(t.id) || t.id > q.sequence || !t.bot || !t.prefix ||
          !Array.isArray(t.items) || !t.items.length || !Number.isFinite(t.readyAt) ||
          !['queued', 'dispatching', 'running', 'answered', 'late_watch', 'late_replied', 'failed'].includes(t.status) ||
          (busy(t) && (!t.sender || !t.orcaRetryReqId || !t.deadline || t.slot !== (t.readOnly ? 1 : 0))) ||
          (t.status === 'running' && !t.requestId))) {
      throw new Error('dispatch-queue.json 损坏或绑定已变更，拒绝启动')
    }
    for (const t of q.tasks) {
      if (t.hold && t.id === releaseTaskId) t.hold = false
      if (t.status === 'dispatching' || t.status === 'late_watch') t.checkAt = 0
      if (!t.reliable && t.requestId && !t.deliveredAt) this.track(t)
    }
    this.save()
  }

  get activeCount(): number {
    return this.tasks.filter(t => busy(t) || (this.enabled && t.status === 'queued') || t.reply).length
  }

  get tasks(): readonly DispatchTask[] { return this.queue.tasks }

  summary(): string {
    const queued = this.tasks.filter(t => t.status === 'queued').length
    const running = this.tasks.filter(busy).length
    const outbox = this.tasks.filter(t => !t.deliveredAt && t.reply).length
    const held = this.tasks.find(t => t.hold)
    const late = this.tasks.filter(t => t.status === 'late_watch').length
    return ` 调度器${this.enabled ? '开启' : '仅回收旧回复'}，排队 ${queued}，运行 ${running}，待发 ${outbox}，迟到监听 ${late}` +
      (held ? '，写任务待核实 #' + held.id : '') +
      (this.queue.pauseReason ? '，暂停原因 ' + this.queue.pauseReason : '')
  }

  private retryLater(task: DispatchTask, err: unknown): void {
    if (err instanceof IlinkRateLimitError) {
      task.retryAt = err.retryAt
      this.save()
      return
    }
    task.attempts = (task.attempts ?? 0) + 1
    task.retryAt = Date.now() + Math.min(300_000, 1500 * 2 ** Math.min(task.attempts, 8))
    this.save()
  }

  private save(): void {
    if (this.broken) throw new Error('调度状态写入失败，请检查磁盘后重新启动')
    try {
      withFileLockSync(this.store.filePath('dispatch-queue.lock'), () => {
        const revision = read<Queue | null>(this.store, FILE, null)?.revision ?? 0
        if (revision !== this.queue.revision) throw new Error('调度队列已被其他进程修改')
        this.queue.revision++
        this.store.writeJsonSecure(FILE, this.queue)
      })
    } catch (err) {
      // Never acknowledge another inbound cursor or issue sends from uncommitted state.
      this.broken = true
      throw err
    }
  }

  enqueue(bot: string, explicit: boolean, item: InboundBatchItem, windowMs: number, now = Date.now()): void {
    if (!this.enabled || this.broken || !item.msgId) throw new Error('并发队列不可写或缺少消息 ID')
    const q = this.queue
    if (q.tasks.some(t => t.items.some(i => i.msgId === item.msgId))) return
    const separate = explicit || isReadOnly([item])
    let task = q.tasks.at(-1)
    if (separate) this.flushWindow()
    if (!task || separate || task.explicit || task.status !== 'queued' || task.bot !== bot ||
        task.readyAt <= now || task.items.length >= 32) {
      if (q.tasks.filter(t => t.status === 'queued').length >= MAX_PENDING) {
        // Let the existing long-poll backoff retry the batch without advancing sync-buf.
        throw new Error('并发队列已满，暂缓接收')
      }
      task = { id: ++q.sequence, bot, explicit, items: [], question: '', readyAt: now,
        status: 'queued', readOnly: false, prefix: '' }
      q.tasks.push(task)
    }
    task.items.push(item)
    task.question = task.items.map(i => i.text).filter(Boolean).join('\n') || '微信附件'
    task.prefix = prefix(task)
    task.readOnly = isReadOnly(task.items)
    task.readyAt = now + (separate ? 0 : windowMs)
    this.save()
  }

  flushWindow(): void {
    const last = this.tasks.at(-1)
    if (last?.status === 'queued' && last.readyAt > Date.now()) {
      last.readyAt = Date.now()
      this.save()
    }
  }

  private assertBinding(): void {
    const current = this.store.getAccount()
    if (this.broken || current?.ownerUserId !== this.queue.owner || current.accountId !== this.queue.account) {
      throw new Error('调度器已停止或绑定已变更')
    }
  }

  private track(t: DispatchTask): void {
    this.store.setPendingReq(t.requestId!, {
      botName: t.bot, explicit: t.explicit, fromUserId: this.queue.owner, createdAt: t.startedAt!
    })
  }

  private async sender(): Promise<string> {
    const env = process.env.ORCA_TERMINAL_HANDLE?.trim()
    if (env) return env
    const parsed = JSON.parse(await this.opts.run(['terminal', 'list', '--json']))
    const terminals: {handle: string; title: string; connected?: boolean; orphaned?: boolean}[] =
      parsed.result?.terminals ?? parsed.terminals ?? []
    const live = terminals.filter(t => t.connected !== false && !t.orphaned && /^term_/.test(t.handle))
    const configured = this.store.getConfig().terminalHandle
    const handle = live.find(t => t.handle === configured)?.handle ??
      live.find(t => /wechat|weixin|claw|bridge/i.test(t.title))?.handle
    if (!handle) throw new Error('no_active_sender_terminal')
    return handle
  }

  private async chats(bot: string): Promise<Array<{ id: string; title: string }>> {
    const raw = JSON.parse(await this.opts.run(['bot', 'chats', '--bot', bot, '--json']))
    const rows = raw.result?.chats ?? raw.chats
    if (!Array.isArray(rows)) throw new Error('invalid chat list')
    return rows.filter(c => !c.home && !c.closed && typeof c.id === 'string' && c.id)
  }

  private async prepare(t: DispatchTask): Promise<void> {
    const slot = t.readOnly ? 1 : 0
    const sender = await this.sender()
    const chats = await this.chats(t.bot)
    const last = this.tasks.slice().reverse().find(x => x.bot === t.bot && x.slot === slot)
    const match = last && findSlotChat(chats, last)
    const id = randomUUID()
    this.assertBinding()
    Object.assign(t, {
      slot, sender, orcaRetryReqId: id, chatArg: match?.id ?? 'new', chatId: match?.id,
      subject: match ? last!.subject : '[WX-Slot-' + slot + '] ' + id.slice(0, 8),
      startedAt: Date.now(), deadline: Date.now() + this.timeout, status: 'dispatching'
    })
    this.save()
  }

  private cool(err: unknown): void {
    const q = this.queue
    const quota = /quota|rate.?limit|429|额度|配额/i.test(String(err))
    q.quotaErrors = quota ? Math.min(7, q.quotaErrors + 1) : 0
    q.pauseUntil = Date.now() + (quota ? 60_000 * 2 ** (q.quotaErrors - 1) : 15_000)
    q.pauseReason = quota ? '额度限制' : '投递异常'
    this.save()
    this.opts.log('dispatch', err)
  }

  private async issue(t: DispatchTask): Promise<void> {
    this.assertBinding()
    const file = 'dispatcher-' + t.orcaRetryReqId + '.txt'
    try {
      fs.writeFileSync(this.store.filePath(file), prompt(t), { mode: 0o600 })
      const json = JSON.parse(await this.opts.run([
        'orchestration', 'send', '--from', t.sender!, '--to', 'bot:' + t.bot,
        '--chat', t.chatArg!, '--type', 'question', '--subject', t.subject!,
        '--body-file', this.store.filePath(file), '--retry-request', t.orcaRetryReqId!, '--json'
      ], { timeoutMs: 15_000 }))
      const receipt = json.result ?? json
      const id = receipt.messageId ?? receipt.id
      if (typeof id !== 'string' || !id || this.tasks.some(other => other.requestId === id)) {
        throw new Error('invalid receipt')
      }
      t.requestId = id
      t.status = t.dirty ? 'late_watch' : 'running'
      if (typeof receipt.chatId === 'string') t.chatId = receipt.chatId
      this.queue.quotaErrors = 0
      this.save()
      this.track(t)
    } finally {
      this.store.deleteFile(file)
    }
    if (!t.chatId) {
      try {
        t.chatId = findSlotChat(await this.chats(t.bot), t)?.id
        if (t.chatId) this.save()
      } catch (err) {
        this.opts.log('chatLookup', err)
      }
    }
  }

  // Never infer non-delivery from "absent". Replay only a completed mutation,
  // with the original sender, UUID, chat argument and body.
  private async recover(t: DispatchTask): Promise<void> {
    if (t.requestId || (t.checkAt ?? 0) > Date.now()) return
    t.checkAt = Date.now() + (t.dirty ? 300_000 : 15_000)
    try {
      const json = JSON.parse(await this.opts.run([
        'orchestration', 'request-show', '--request', t.orcaRetryReqId!, '--json'
      ]))
      const receipt = json.result ?? json
      if (receipt.requestId && receipt.requestId !== t.orcaRetryReqId) throw new Error('request mismatch')
      if (receipt.state === 'completed') await this.issue(t)
      else if (receipt.state !== 'pending') this.opts.log('requestUnknown', new Error('absent'))
    } catch (err) {
      this.opts.log('requestCheck', err)
    }
  }

  pump(): Promise<void> {
    if (!this.pumping) {
      this.pumping = this.launch().finally(() => { this.pumping = undefined })
    }
    return this.pumping
  }

  async idle(): Promise<void> {
    await this.pumping
  }

  private async launch(): Promise<void> {
    const q = this.queue
    if (!this.enabled || this.broken || Date.now() < q.pauseUntil) return
    if (!q.tasks.some(t => t.status === 'queued') && !q.pauseReason) return
    const paused = fs.existsSync(this.store.filePath('dispatcher-paused')) ? '手动暂停'
      : (this.opts.check ?? resourcePressure)(this.store.dir)
    if (q.pauseReason !== paused) {
      q.pauseReason = paused
      this.save()
    }
    // Bound detached chats and undelivered replies even if the exit stays down.
    if (paused || q.tasks.filter(t => t.status === 'late_watch' || t.reply).length >= MAX_PENDING) return
    const jobs: DispatchTask[] = []
    for (const t of q.tasks) {
      if (t.status !== 'queued' || t.readyAt > Date.now()) continue
      if (jobs.some(j => j.readOnly === t.readOnly)) continue
      if (q.tasks.some(j => (busy(j) || j.hold) && j.readOnly === t.readOnly)) continue
      jobs.push(t)
    }
    const results = await Promise.allSettled(jobs.map(async t => {
      try {
        await this.prepare(t)
        await this.issue(t)
      } catch (err) {
        if (this.broken) throw err
        this.cool(err)
        await this.recover(t)
      }
    }))
    for (const r of results) if (r.status === 'rejected') throw r.reason
  }

  private expire(now: number): void {
    for (const t of this.tasks) {
      if (busy(t) && now >= t.deadline!) {
        t.dirty = true
        t.lateUntil = t.deadline! + DAY
        t.status = 'late_watch'
        t.hold = !t.readOnly
        this.save()
      }
      if (t.status === 'late_watch' && now >= t.lateUntil!) {
        if (t.requestId) this.store.removePendingReq(t.requestId)
        t.status = 'failed'
        this.finish(t)
      }
    }
  }

  private finish(t: DispatchTask): void {
    if (busy(t)) t.status = 'answered'
    if (t.status === 'late_watch') t.status = 'late_replied'
    if (t.status !== 'failed') t.hold = false
    t.deliveredAt = Date.now()
    delete t.reply
    const history = this.tasks.filter(x => x.deliveredAt && !x.hold)
    const drop = new Set(history.slice(0, -MAX_HISTORY))
    this.queue.tasks = this.tasks.filter(x => !drop.has(x))
    this.save()
  }

  private accept(m: any): DispatchTask | undefined {
    let payload = m.payload
    if (typeof payload === 'string') {
      try { payload = JSON.parse(payload) } catch { payload = null }
    }
    const id = payload?.requestId || m.thread_id
    const text = String(m.body ?? '').trim()
    if (!id || id === m.id || payload?.botRequest || (!payload?.botAnswer && m.type !== 'status') ||
        !text || text === 'NO_REPLY' || /\bended its turn without\b|\bremoved your question before\b/i.test(text)) return
    const t = this.tasks.find(x => x.requestId === id)
    if (!t || t.deliveredAt || t.reply || (t.status !== 'running' && t.status !== 'late_watch')) return
    const from = payload?.botAnswer?.from || (String(m.from_handle).startsWith('bot:') ? m.from_handle.slice(4) : '')
    if (!from || String(from).toLowerCase() !== t.bot.toLowerCase()) return
    t.status = t.status === 'late_watch' ? 'late_replied' : 'answered'
    t.hold = false
    t.reply = text
    t.retryAt = 0
    this.save()
    return t
  }

  private async deliver(t: DispatchTask): Promise<void> {
    if (t.deliveredAt || (t.retryAt ?? 0) > Date.now()) return
    const notice = t.status === 'late_watch' && !t.noticeSent
    if (!notice && !t.reply) return
    try {
      await withFileLock(this.store.filePath('dispatch-reply.lock'), async () => {
        this.assertBinding()
        if (t.requestId && this.store.getDeliveredReqs()[t.requestId]) return this.finish(t)
        if (notice) {
          await this.opts.send(t.prefix + '\n等待回复超时，原任务可能仍在执行，请勿重复提交。', 'timeout:' + t.orcaRetryReqId)
          t.noticeSent = true
          this.save()
          return
        }
        const label = t.status === 'late_replied' ? '【#' + t.id + ' 迟到回复】' : t.prefix
        const text = t.reply!.startsWith(label + '\n') ? t.reply! : label + '\n' + t.reply!
        await this.opts.send(text, 'reply:' + t.requestId)
        this.store.markDeliveredReq(t.requestId!)
        this.finish(t)
      })
    } catch (err) {
      this.opts.log('dispatchReply', err)
      if (!t.deliveredAt) this.retryLater(t, err)
    }
  }

  async tick(): Promise<void> {
    this.assertBinding()
    const delivered = this.store.getDeliveredReqs()
    for (const t of this.tasks) {
      if (!t.deliveredAt && t.requestId && delivered[t.requestId]) this.finish(t)
    }
    if (!this.pumping) {
      for (const t of this.tasks) {
        if (t.status === 'dispatching' || (t.status === 'late_watch' && Date.now() < t.lateUntil!)) {
          await this.recover(t)
        }
      }
    }
    this.expire(Date.now())
    const handles = new Set(this.tasks.filter(t => !t.deliveredAt && t.requestId && !t.reply).map(t => t.sender!))
    const received = new Set<DispatchTask>()
    for (const handle of handles) {
      try {
        const json = JSON.parse(await this.opts.run([
          'orchestration', 'inbox', '--terminal', handle, '--json', '--full', '--limit', '500'
        ]))
        const data = json.result ?? json
        const rows = data.messages ?? data.delivery?.messages
        if (!Array.isArray(rows)) throw new Error('invalid inbox')
        this.expire(Date.now())
        for (const row of rows) {
          const t = this.accept(row)
          if (t) received.add(t)
        }
      } catch (err) {
        this.opts.log('dispatchInbox', err)
      }
    }
    for (const t of new Set([...received, ...this.tasks])) await this.deliver(t)
  }
}
