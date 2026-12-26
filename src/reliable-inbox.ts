import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { ProviderRouter, type Grant } from './provider-router'
import { withFileLockSync } from './filelock'
import { IlinkRateLimitError } from './ilink-limit.mjs'
import { reliableSendKey } from './send'
import { SEEN_HARD_CAP, type AccountRecord, type StateStore } from './state'
import type { DispatchOptions, DispatchTask, InboundBatchItem, Queue } from './dispatcher'

const FILE = 'dispatch-queue.json'
const ACK_AFTER = 4500 // 200 ms scheduler plus headroom for the first network attempt
const SENDER_BACKOFF = [500, 1500]
const ACTIVE = ['dispatching', 'started', 'fallback_started', 'verify']
const FINAL = ['answered', 'failed']

export interface Request extends DispatchTask, Grant {
  reliable: true
  requestId: string
  receivedAt: number
  provider: 'home' | 'codex' | 'antigravity' | 'local'
  attempt: number
  senderRetry?: { count: number; at: number }
  mailId?: string
  progress?: string
  result?: string
  ackAt?: number
  ackRetryAt?: number
  verificationAt?: number
}

export function isRequest(t: DispatchTask): t is Request { return t.reliable === true }

export function verification(t: Request): void {
  t.status = 'verify'
  t.hold = true
  t.progress = '执行状态待核实，禁止自动重投'
}

export function answer(t: Request, result: string, failed = false): void {
  t.status = failed ? 'failed' : 'answered'
  t.result = result
  t.reply = result
  t.retryAt = 0
  t.hold = false
  t.progress = failed ? '失败' : '已完成'
}

function statusText(t?: Request): string {
  if (!t) return '未找到该编号，请核对编号或查看近期记录。'
  return [t.prefix + ' ' + t.question.replace(/\s+/g, ' ').slice(0, 80),
    '执行方 ' + t.provider, '进度 ' + (t.progress || '已收件，等待派发'),
    '结果 ' + (t.result?.slice(0, 1000) || '暂无')].join('\n')
}

function homePrompt(t: Request): string {
  const item = t.items[0]
  return ['只通过 orca orchestration reply --id <本消息id> 交卷，禁止直接发送微信或转发给未授权模型。',
    '终答首行必须为 WX_FINAL ' + t.requestId + '，第二行起为完整答案。普通进度不算完成。遵守原有审批。',
    item.quoteSummary, ...item.downloaded.map(d => '附件 ' + d.path),
    ...item.failedMedia.map(m => '附件下载失败 ' + m.label), t.question].filter(Boolean).join('\n')
}

function finalText(row: any, t: Request): string {
  const marker = 'WX_FINAL ' + t.requestId + '\n'
  const body = typeof row.body === 'string' ? row.body.trim().replace(/\r\n/g, '\n') : ''
  return payloadOf(row)?.botAnswer && body.startsWith(marker) ? body.slice(marker.length).trim() : ''
}

export function payloadOf(row: any): any {
  try { return typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload }
  catch { return null }
}

export function homeMail(row: any, bot: string, id: string, verified?: { session: string; sender: string }): boolean {
  const p = payloadOf(row)
  if (!id || row.id === id || p?.botRequest || (p?.requestId || row.thread_id) !== id ||
      (row.thread_id && row.thread_id !== id)) return false
  const source = row.from_handle
  if (typeof source === 'string' && source.startsWith('orca_session_id:')) {
    return !!verified && source === 'orca_session_id:' + verified.session && row.to_handle === verified.sender &&
      p?.botAnswer?.from === bot && p.requestId === id && row.thread_id === id
  }
  return (!source || source === 'bot:' + bot) && (!p?.botAnswer?.from || p.botAnswer.from === bot) &&
    (source === 'bot:' + bot || p?.botAnswer?.from === bot)
}

// One queue, one serial Home lane. Re-read inside each short transaction: the
// listener never holds a lock across Orca, iLink or the executor's work.
export class ReliableInbox {
  readonly enabled = true
  readonly reliable = true
  readonly home: string
  readonly sender: string
  readonly incarnation: string
  private readonly homeSession?: string
  readonly timeout: number
  private readonly jobs = new Map<string, Promise<void>>()
  private readonly router?: ProviderRouter
  private nextInbox = 0
  private nextRunCheck = 0
  private stopped = false

  constructor(readonly store: StateStore, private readonly account: AccountRecord,
    readonly opts: DispatchOptions, prior: Queue | null) {
    const config = store.getConfig()
    const cfg = config.dispatcher!
    this.home = config.entryBot.trim()
    this.sender = config.terminalHandle?.trim() || ''
    this.incarnation = cfg.senderIncarnationId?.trim() || ''
    this.homeSession = cfg.homeSessionId
    this.timeout = cfg.timeoutMs ?? 1_800_000
    if (!account.ownerUserId?.trim() || cfg.ownerUserId !== account.ownerUserId ||
        config.routingMode !== 'unified' || !this.home || !/^term_[\w-]+$/.test(this.sender) ||
        !this.incarnation || !Number.isSafeInteger(this.timeout) || this.timeout < 1 || this.timeout > 86_400_000) {
      throw new Error('可靠收件需要绑定 ownerUserId、unified、固定入口、专用 terminalHandle 和 senderIncarnationId')
    }
    if (cfg.claimMode !== undefined && typeof cfg.claimMode !== 'boolean') throw new Error('claimMode 配置无效')
    if (!cfg.claimMode && cfg.fallbackAgents?.length) throw new Error('备用执行者需要 claimMode')
    if (cfg.claimMode) this.router = new ProviderRouter(this, cfg)
    const legacy = store.filePath('pending-reqs.json')
    if (fs.existsSync(legacy)) {
      const pending = JSON.parse(fs.readFileSync(legacy, 'utf8'))
      if (!pending || typeof pending !== 'object' || Array.isArray(pending) || Object.keys(pending).length) {
        throw new Error('请先核对并排空旧 pending')
      }
    }
    this.transaction(q => {
      if (!cfg.recoverHome) delete q.homeRecovery
      if (q.homeRecovery && (typeof q.homeRecovery.down !== 'boolean' ||
          !Number.isSafeInteger(q.homeRecovery.due) || !Number.isInteger(q.homeRecovery.failures) ||
          q.homeRecovery.failures < 0 || q.homeRecovery.failures > 3)) throw new Error('Home 探针状态异常')
      if (q.tasks.some(t => !isRequest(t) && (t.hold || !t.deliveredAt || t.reply))) {
        throw new Error('请先排空旧调度队列')
      }
      for (const t of q.tasks.filter(isRequest)) {
        if (!t.deliveredAt && t.provider !== 'local' && !!t.claimMode !== !!this.router) {
          throw new Error('先排空队列再变更 claimMode')
        }
        if (!t.claimMode && t.status === 'dispatching') verification(t)
        if (t.claimMode && !t.deliveredAt) this.router!.validate(t)
      }
      const held = q.tasks.filter(isRequest).find(t => t.hold && t.id === cfg.releaseTaskId)
      if (held) {
        delete held.ticketHash
        answer(held, '已人工核实并结束，不再自动重投。', true)
      }
      return true
    }, prior === null)
  }

  private read(create = false): Queue {
    const fp = this.store.filePath(FILE)
    const q: Queue = create && !fs.existsSync(fp)
      ? { version: 1, owner: this.account.ownerUserId, account: this.account.accountId, sequence: 0,
          revision: 0, tasks: [], pauseUntil: 0, pauseReason: '', quotaErrors: 0 }
      : JSON.parse(fs.readFileSync(fp, 'utf8'))
    const current = this.store.getAccount()
    const config = this.store.getConfig()
    if (!current?.botToken || current.ownerUserId !== this.account.ownerUserId ||
        current.accountId !== this.account.accountId || q.account !== current.accountId || q.owner !== current.ownerUserId ||
        config.dispatcher?.ownerUserId !== q.owner || config.dispatcher.enabled !== true || config.dispatcher.reliableInbox !== true ||
        config.dispatcher.senderIncarnationId !== this.incarnation || !!config.dispatcher.claimMode !== !!this.router ||
        config.routingMode !== 'unified' || config.entryBot.trim() !== this.home || config.terminalHandle?.trim() !== this.sender ||
        q.version !== 1 || !Number.isSafeInteger(q.sequence) || !Number.isSafeInteger(q.revision) ||
        !Array.isArray(q.tasks) || new Set(q.tasks.map(t => t.id)).size !== q.tasks.length ||
        (q.receivedIds !== undefined && !Array.isArray(q.receivedIds)) ||
        new Set(q.tasks.filter(isRequest).map(t => t.requestId)).size !== q.tasks.filter(isRequest).length ||
        q.tasks.filter(t => ACTIVE.includes(t.status)).length > 1 ||
        q.tasks.some(t => !Number.isSafeInteger(t.id) || t.id < 1 || t.id > q.sequence || !t.items?.length || !t.prefix ||
          (isRequest(t) && (!t.requestId || !Number.isSafeInteger(t.receivedAt) || !Number.isSafeInteger(t.attempt) ||
            (t.senderRetry && (!Number.isSafeInteger(t.senderRetry.at) || !Number.isInteger(t.senderRetry.count) ||
              t.senderRetry.count < 1 || t.senderRetry.count > SENDER_BACKOFF.length)) ||
            !['received', ...ACTIVE, ...FINAL].includes(t.status) || (!t.deliveredAt && t.bot !== this.home) ||
            (t.deliveredAt && !FINAL.includes(t.status)) || (t.hold && t.status !== 'verify') ||
            (t.status === 'received' && (t.claimedAt || t.ticketHash || t.result || t.reply)) ||
            (ACTIVE.includes(t.status) && (!t.orcaRetryReqId || !t.deadline || t.sender !== this.sender)) ||
            (FINAL.includes(t.status) && !t.result))))) {
      throw new Error('可靠队列、配置或绑定异常，拒绝派发')
    }
    return q
  }

  transaction(change: (q: Queue) => boolean, create = false): boolean {
    return withFileLockSync(this.store.filePath('dispatch-queue.lock'), () => {
      const q = this.read(create)
      if (!change(q)) return false
      q.revision++
      this.store.writeJsonSecure(FILE, q)
      return true
    }, { timeoutMs: 250, staleMs: Infinity })
  }

  update(ticket: Request, change: (t: Request, q: Queue) => boolean): boolean {
    return this.transaction(q => {
      const t = q.tasks.filter(isRequest).find(x => x.requestId === ticket.requestId)
      if (!t || t.attempt !== ticket.attempt || t.deliveredAt) return false
      return change(t, q)
    })
  }

  get tasks(): readonly DispatchTask[] { return this.read().tasks }
  get activeCount(): number { return this.tasks.filter(isRequest).filter(t => !t.deliveredAt).length }
  summary(): string {
    const q = this.read()
    const held = q.tasks.find(t => t.hold)
    return ' 可靠收件，未完成 ' + q.tasks.filter(t => !t.deliveredAt).length +
      (held ? '，待核实 #' + held.id : '') + (q.homeRecovery?.down ? '，Home 恢复探测中' : '') +
      (q.pauseReason ? '，' + q.pauseReason : '')
  }
  flushWindow(): void { /* One inbound id is one independently acknowledged request. */ }
  enqueue(_bot: string, _explicit: boolean, item: InboundBatchItem, _window: number, now = Date.now()): void {
    this.receive(item, false, now)
  }

  receive(item: InboundBatchItem, stop: boolean, now = Date.now()): void {
    if (!item.msgId) throw new Error('missing_message_id')
    this.transaction(q => {
      // A later member of this getupdates batch can still fail before the
      // seen file or cursor commits, even after a fast local reply is pruned.
      if (q.receivedIds?.includes(item.msgId) || q.tasks.some(t => t.items.some(i => i.msgId === item.msgId))) return false
      const query = /^\/状态\s+#?([1-9]\d*)$/.exec(item.text.trim())
      const local = query || stop || /^\/(agents?|bots|use|状态)(\s|$)/i.test(item.text.trim())
      if (!local && q.tasks.filter(t => !t.deliveredAt).length >= 100) throw new Error('queue_full')
      const id = ++q.sequence
      const t: Request = { id, reliable: true, requestId: randomUUID(), receivedAt: now, readyAt: now,
        status: 'received', provider: local ? 'local' : 'home', attempt: 0, bot: this.home,
        prefix: '【#' + id + '】', readOnly: false, explicit: false, question: item.text || '微信附件', items: [item] }
      if (!local) this.router?.authorize(t)
      if (query) answer(t, statusText(q.tasks.filter(isRequest).find(x => x.id === Number(query[1]))))
      else if (local) answer(t, '可靠模式固定由 Home 串行处理。使用 /状态 128 查单，不会中断其他会话。')
      q.tasks.push(t)
      q.receivedIds = [...(q.receivedIds ?? []), item.msgId].slice(-SEEN_HARD_CAP)
      return true
    })
  }

  run(args: string[], timeoutMs = 8000): Promise<any> {
    return this.opts.run([...args, '--environment', 'local', '--json'], { timeoutMs }).then(raw => {
      const json = JSON.parse(raw)
      if (json.ok === false) {
        const error = json.error?.code
        throw new Error(/^(quota|provider_unavailable|provider-open-failed|model_unavailable|agent_readiness)$/.test(error)
          ? error : 'orca_error')
      }
      return json.result ?? json
    })
  }

  async dedicatedSender(): Promise<void> {
    const deadline = Date.now() + 8000
    const list = await this.run(['terminal', 'list', '--limit', '500'])
    if (list.truncated || !Array.isArray(list.terminals)) throw new Error('sender_list_incomplete')
    const matches = list.terminals.filter((s: any) => s.handle === this.sender)
    const s = matches?.[0]
    if (matches?.length !== 1 || s.title !== 'WeChat Bridge' || s.connected !== true ||
        s.incarnationId !== this.incarnation || s.verdict !== 'live' || !s.worktreeId ||
        s.orphaned || s.agent || s.agentId || s.dispatchId || s.taskId || s.busy || s.activeTask) {
      throw new Error('sender_unavailable')
    }
    // terminal list alone has no agent ownership field in Orca 1.4.322.
    // Require a dedicated shell workspace. Refuse even ambiguous terminal
    // agents there, without inspecting their commands or attaching to a PTY.
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error('sender_timeout')
    const agents = await this.run(['agent', 'list', '--worktree', 'id:' + s.worktreeId], remaining)
    if (agents.truncated || !Array.isArray(agents.agents)) throw new Error('sender_list_incomplete')
    if (agents.agents.some((a: any) => a.kind !== 'chat' || a.handle === this.sender || a.terminalHandle === this.sender)) {
      throw new Error('sender_busy')
    }
  }

  private async launch(t: Request): Promise<void> {
    try { await this.dedicatedSender() }
    catch (err) {
      // Only replay the read-only preflight. Never retry a send or worker-start.
      const code = err instanceof Error ? err.message : ''
      const transient = code !== 'sender_unavailable' && code !== 'sender_busy'
      if (transient) this.opts.log(code === 'sender_list_incomplete' ? 'senderListTruncated' : 'senderCheckFailed', err)
      this.update(t, row => {
        if (row.status !== 'received') return false
        const count = row.senderRetry?.count ?? 0
        if (transient && count < SENDER_BACKOFF.length) {
          row.senderRetry = { count: count + 1, at: Date.now() + SENDER_BACKOFF[count] }
          row.progress = '专用桥接终端检查未完成，等待重试'
          return true
        }
        delete row.senderRetry
        answer(row, '专用桥接终端不可用，未派发。', true)
        return true
      })
      return
    }
    if (this.paused() || this.stopped) return
    if (this.router) return this.router.start(t)
    const now = Date.now()
    const retry = randomUUID()
    if (!this.transaction(q => {
      if (q.tasks.some(x => ACTIVE.includes(x.status))) return false
      const next = q.tasks.filter(isRequest).find(x => x.status === 'received')
      if (next?.requestId !== t.requestId) return false
      delete next.senderRetry
      next.status = 'dispatching'
      next.progress = '正在投递'
      next.attempt = 1
      next.sender = this.sender
      next.senderInstance = this.incarnation
      next.identity = this.homeSession
      next.startedAt = now
      next.deadline = now + this.timeout
      next.orcaRetryReqId = retry
      return true
    })) return
    const current = { ...t, attempt: 1 }
    const file = 'dispatcher-' + retry + '.txt'
    try {
      fs.writeFileSync(this.store.filePath(file), homePrompt(t), { mode: 0o600, flag: 'wx' })
      const result = await this.run(['orchestration', 'send', '--from', this.sender, '--to', 'bot:' + this.home,
        '--type', 'question', '--subject', 'WX #' + t.id, '--body-file', this.store.filePath(file),
        '--retry-request', retry], 15_000)
      if (!result.messageId || typeof result.messageId !== 'string') throw new Error('invalid_receipt')
      this.update(current, row => {
        if (row.status !== 'dispatching') return false
        row.mailId = result.messageId
        row.status = 'started'
        row.progress = 'Home 已接收'
        return true
      })
    } catch {
      // Without a claim barrier even a missing receipt may mean Home has the body.
      this.update(current, row => { verification(row); return true })
    } finally { this.store.deleteFile(file) }
  }

  // Orca 1.4.322 can return a session address instead of a bot handle. Verify
  // it once per matching inbox batch, never across polls or Home changes.
  private async currentHome(): Promise<string | undefined> {
    const data = await this.run(['bot', 'chats', '--bot', this.home])
    const homes = data.chats?.filter((c: any) => c?.home === true && c.closed !== true)
    const current = homes?.[0]
    const cfg = this.store.getConfig()
    if (data.bot === this.home && !data.truncated && homes?.length === 1 && current.closed === false &&
        current.homeOf === 'owner' && typeof current.id === 'string' && /^[\w-]{1,150}$/.test(current.id) &&
        cfg.entryBot.trim() === this.home && cfg.dispatcher?.homeSessionId === this.homeSession &&
        (this.homeSession === undefined || current.id === this.homeSession)) return current.id
  }

  async homeReplies(rows: any[], id: string): Promise<any[]> {
    if (!id) return []
    let verified: { session: string; sender: string } | undefined
    if (rows.some(row => row?.thread_id === id && row.to_handle === this.sender &&
        typeof row.from_handle === 'string' && row.from_handle.startsWith('orca_session_id:'))) {
      try {
        const session = await this.currentHome()
        if (session) verified = { session, sender: this.sender }
      } catch (err) { this.opts.log('homeIdentity', err) }
    }
    return rows.filter(row => row && (!row.to_handle || row.to_handle === this.sender) &&
      homeMail(row, this.home, id, verified))
  }

  // A terminal may already coordinate a Run created by an earlier worker.
  // Never discover a mailbox from a reply, a global inbox or a reused Run.
  private runOrigin(q: Queue, t: Request): Request | undefined {
    const tasks = q.tasks.filter(isRequest)
    const row = tasks.find(x => x.requestId === t.requestId)
    if (!row || row.id !== t.id || row.attempt !== 1 || t.attempt !== 1 || row.status !== 'started' ||
        row.provider !== 'home' || row.claimMode || row.claimedAt || row.revoked?.length || row.deliveredAt ||
        row.uncertain || row.hold || row.reply || row.runId || row.bot !== this.home || row.sender !== this.sender ||
        row.senderInstance !== this.incarnation || !this.homeSession || row.identity !== this.homeSession ||
        !row.mailId || row.mailId !== t.mailId || row.orcaRetryReqId !== t.orcaRetryReqId ||
        !row.startedAt || !row.deadline || Date.now() >= row.deadline || homePrompt(row) !== homePrompt(t)) return
    return this.createdRun(tasks, row.startedAt, row.id)
  }

  private createdRun(tasks: Request[], startedAt: number, beforeId = Infinity): Request | undefined {
    // Older retained rows have no runCreated hint. They still need a full
    // server-side creation receipt, just like rows with a positive hint.
    const candidates = tasks.filter(x => x.id < beforeId && x.runId && (x.runCreated === undefined || x.runCreated === true) &&
      x.sender === this.sender && x.senderInstance === this.incarnation)
    const prior = candidates[0]
    if (candidates.length !== 1 || !prior.claimMode || prior.status !== 'answered' || !prior.claimedAt ||
        !prior.deliveredAt || prior.deliveredAt > startedAt || prior.bot !== this.home ||
        (prior.provider !== 'codex' && prior.provider !== 'antigravity') || !prior.authorized?.includes(prior.provider) ||
        !prior.fallbackWorktree || !prior.orcaRetryReqId || !prior.dispatchId || !prior.workerTask ||
        !prior.identity || prior.identity === this.sender || !/^run_[\w-]+$/.test(prior.runId!)) return
    return prior
  }

  private async ownsRun(id: string): Promise<boolean> {
    await this.dedicatedSender()
    const bound = await this.run(['orchestration', 'run-current', '--from', this.sender, '--full'])
    const live = (data: any) => !data.truncated && !data.runs && data.run?.id === id &&
      data.run.coordinator_handle === this.sender && data.run.consumer_generation === 1 && data.run.legacy === 0 &&
      !data.run.closed_at && !data.run.revoked_at && (!data.run.state || data.run.state === 'active')
    if (!live(bound)) return false
    const shown = await this.run(['orchestration', 'run-show', '--id', id, '--full'])
    return live(shown) && shown.run.created_at === bound.run.created_at && !!shown.run.created_at
  }

  private async verifiedRunReply(opts: {
    origin: (q: Queue) => Request | undefined
    retryId: string
    mailId: string
    prompt: string
    matches: (row: any) => boolean
  }) {
    const session = this.homeSession
    if (!session || Date.now() < this.nextRunCheck) return
    const prior = opts.origin(this.read())
    if (!prior) return
    this.nextRunCheck = Date.now() + 3000
    if (!await this.ownsRun(prior.runId!)) return
    const receipt = async (request: string, method: string) => {
      const r = await this.run(['orchestration', 'request-show', '--request', request, '--full'])
      if (r.state === 'completed' && r.method === method && r.requestId === request &&
          r.receipt?.mutation?.requestId === request) return r.receipt
    }
    const start = await receipt(prior.orcaRetryReqId!, 'orchestration.workerStart')
    if (start?.state !== 'ready' || start.run?.created !== true || start.run.id !== prior.runId ||
        start.runId !== prior.runId || start.dispatchId !== prior.dispatchId || start.taskId !== prior.workerTask) return
    const info = await this.run(['orchestration', 'worker-show', '--dispatch', prior.dispatchId!, '--full'])
    const d = info.dispatch, w = info.worker, resource = info.terminalResource
    // The old worker is settled. Only its recorded origin is evidence; it
    // never receives authority over this Home request.
    if (d?.id !== prior.dispatchId || d.taskId !== prior.workerTask || d.runId !== prior.runId ||
        d.hostScope?.kind !== 'local' || d.status !== 'completed' || d.assigneeHandle !== prior.identity ||
        w?.dispatchId !== d.id || w.state !== 'succeeded' || w.agentTerminalHandle !== prior.identity ||
        w.startOptions?.agent !== prior.provider || w.startOptions.terminal ||
        !w.worktreeId?.endsWith('::' + fs.realpathSync(prior.fallbackWorktree!)) ||
        resource?.ownerDispatchId !== d.id || resource.originDispatchId !== d.id ||
        resource.terminalHandle !== prior.identity || info.observation?.exactWorker !== true) return
    const send = await receipt(opts.retryId, 'orchestration.send')
    const m = send?.message
    if (m?.id !== opts.mailId || m.from_handle !== this.sender || m.type !== 'question' ||
        m.delivery_contract !== 'current_delivery' || !payloadOf(m)?.botRequest || m.body !== opts.prompt ||
        await this.currentHome() !== session) return
    const sameOrigin = (q: Queue) => JSON.stringify(opts.origin(q)) === JSON.stringify(prior)
    if (!sameOrigin(this.read())) return
    const target = 'run:' + prior.runId
    const data = await this.run(['orchestration', 'inbox', '--terminal', target, '--full', '--limit', '500'])
    if (data.truncated) return
    const matches = (data.messages ?? data.delivery?.messages ?? []).filter((r: any) =>
      r?.run_id === prior.runId && typeof r.id === 'string' && /^msg_[\w-]+$/.test(r.id) &&
      r.type === 'status' && r.from_handle === 'orca_session_id:' + session &&
      homeMail(r, this.home, opts.mailId, { sender: target, session }) && opts.matches(r))
    if (matches.length !== 1 || !await this.ownsRun(prior.runId!) || await this.currentHome() !== session) return
    return { message: matches[0], sameOrigin }
  }

  async runProbe(nonce: string, mailId: string, prompt: string, current: (q: Queue) => boolean): Promise<void> {
    const result = await this.verifiedRunReply({
      origin: q => current(q) ? this.createdRun(q.tasks.filter(isRequest), q.homeRecovery!.probe!.sentAt) : undefined,
      retryId: nonce, mailId, prompt,
      matches: row => typeof row.body === 'string' && row.body.trim() === 'WX_READY ' + nonce
    })
    if (!result) return
    this.transaction(q => {
      if (!result.sameOrigin(q)) return false
      // This receipt grants no execution right. Never mutate a task here.
      delete q.homeRecovery
      return true
    })
  }

  private async runFinal(t: Request): Promise<void> {
    const result = await this.verifiedRunReply({
      origin: q => this.runOrigin(q, t), retryId: t.orcaRetryReqId!, mailId: t.mailId!,
      prompt: homePrompt(t), matches: row => !!finalText(row, t)
    })
    if (!result) return
    this.update(t, (row, q) => {
      if (!result.sameOrigin(q)) return false
      answer(row, finalText(result.message, t))
      return true
    })
  }

  private async inbox(t: Request): Promise<void> {
    const data = await this.run(['orchestration', 'inbox', '--terminal', this.sender, '--full', '--limit', '500'])
    for (const row of await this.homeReplies(data.messages ?? data.delivery?.messages ?? [], t.mailId!)) {
      if (typeof row.body !== 'string') continue
      const text = finalText(row, t)
      this.update(t, current => {
        if (!['started', 'verify'].includes(current.status) || current.mailId !== t.mailId) return false
        if (text) {
          answer(current, text)
          return true
        }
        if (row.type === 'status' && current.status !== 'verify' && current.progress !== 'Home 处理中') {
          current.progress = 'Home 处理中'
          return true
        }
        return false
      })
    }
    if (t.status === 'started' && !t.claimMode && t.identity) await this.runFinal(t)
  }

  private async deliver(t: Request): Promise<void> {
    const now = Date.now()
    const kind = t.reply ? 'reply' : t.status === 'verify' ? 'verify' : 'ack'
    if (kind === 'ack' ? t.ackAt || now < t.receivedAt + ACK_AFTER || now < (t.ackRetryAt ?? 0)
      : now < (t.retryAt ?? 0) || (kind === 'verify' && t.verificationAt)) return
    const text = kind === 'reply' ? t.reply! : kind === 'verify' ? '执行状态待核实，未自动重投。'
      : '已收到，正在处理。发送 /状态 ' + t.id + ' 可查进度。'
    try {
      await this.opts.send(t.prefix + '\n' + text, reliableSendKey(kind, t.requestId))
    } catch (err) {
      this.opts.log('reliableSend', err)
      // Delivery and its ledger key belong to the request across provider attempts.
      this.transaction(q => {
        const row = q.tasks.filter(isRequest).find(x => x.requestId === t.requestId)
        if (!row || row.deliveredAt || (kind === 'ack' && row.ackAt)) return false
        const retry = err instanceof IlinkRateLimitError ? err.retryAt : Date.now() + 3000
        if (kind === 'ack') row.ackRetryAt = retry
        else row.retryAt = retry
        return true
      })
      return
    }
    this.transaction(q => {
      const row = q.tasks.filter(isRequest).find(x => x.requestId === t.requestId)
      if (!row || row.deliveredAt) return false
      if (kind === 'ack') row.ackAt = Date.now()
      else if (kind === 'verify') row.verificationAt = Date.now()
      else {
        row.deliveredAt = Date.now()
        delete row.reply
        const drop = new Set(q.tasks.filter(x => x.deliveredAt && !x.hold).slice(0, -50))
        q.tasks = q.tasks.filter(x => !drop.has(x))
      }
      return true
    })
  }

  background(key: string, work: () => Promise<void>): void {
    if (this.jobs.has(key)) return
    this.jobs.set(key, work().catch(err => this.opts.log('reliableJob', err)).finally(() => this.jobs.delete(key)))
  }

  paused(): boolean {
    return fs.existsSync(this.store.filePath('dispatcher-paused')) || !!this.opts.check?.(this.store.dir)
  }

  async pump(): Promise<void> {
    if (this.stopped) return
    const tasks = this.tasks.filter(isRequest)
    const next = tasks.find(t => t.status === 'received')
    if (next && Date.now() >= (next.senderRetry?.at ?? 0) && !tasks.some(t => ACTIVE.includes(t.status)) && !this.paused()) {
      this.background('launch:' + next.requestId + ':' + next.attempt, () => this.launch(next))
    }
  }

  async tick(): Promise<void> {
    const now = Date.now()
    const q = this.read()
    for (const t of q.tasks.filter(isRequest)) {
      if (t.deliveredAt) continue
      if (this.router && t.claimMode) {
        this.router.observe(t, now, this.stopped)
        this.background('send:' + t.id, () => this.deliver(t))
        continue
      }
      if (['dispatching', 'started'].includes(t.status) && now >= t.deadline!) {
        this.update(t, row => {
          if (!['dispatching', 'started'].includes(row.status)) return false
          verification(row)
          return true
        })
      }
      if (t.mailId && !t.reply && now >= this.nextInbox) {
        this.nextInbox = now + 1000
        this.background('inbox', () => this.inbox(t))
      }
      this.background('send:' + t.id, () => this.deliver(t))
    }
    if (!this.stopped) this.router?.maintain(q, now)
    if (this.stopped) await Promise.all(this.jobs.values())
  }

  async idle(): Promise<void> {
    this.stopped = true
    await Promise.all(this.jobs.values())
  }
}
