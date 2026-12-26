import fs from 'node:fs'
import path from 'node:path'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { isReadOnly, type Queue } from './dispatcher'
import { HomeRecovery } from './home-recovery'
import { answer, isRequest, payloadOf, verification, type ReliableInbox, type Request } from './reliable-inbox'
import type { PersistedBridgeConfig } from './state'

type Policy = NonNullable<PersistedBridgeConfig['dispatcher']>
type Agent = 'codex' | 'antigravity'

export interface Grant {
  claimMode?: boolean
  authorized?: Agent[]
  scope?: 'read-only' | 'authorized'
  fallbackWorktree?: string
  senderInstance?: string
  offeredAt?: number
  ticketHash?: string
  identity?: string
  claimedAt?: number
  submission?: string
  dispatchId?: string
  workerTask?: string
  runId?: string
  runCreated?: boolean
  healthAt?: number
  uncertain?: boolean
  revoked?: { attempt: number; provider: string; at: number; reason: string }[]
}

const CHECK_AT = 45_000
const ROTATE_AT = 60_000
const receiptId = (v: unknown): v is string => typeof v === 'string' && /^[\w-]{1,150}$/.test(v)
const quote = (v: string) => "'" + v.replace(/'/g, "'\\''") + "'"
const ticketName = (t: Request) => 'pickup-' + t.requestId + '-' + t.attempt
const rejected = /^(quota|provider_unavailable|provider-open-failed|model_unavailable|agent_readiness)$/

// Only the listener mints credentials. The CLI makes the *same queue lock*
// its linearization point for releasing a body and recording a completion.
export class ProviderRouter {
  private readonly agents: Agent[]
  private readonly recovery?: HomeRecovery
  private nextPoll = 0
  private nextCheck = 0

  constructor(private readonly inbox: ReliableInbox, private readonly policy: Policy) {
    this.agents = policy.fallbackAgents ?? []
    if (policy.recoverHome) this.recovery = new HomeRecovery(inbox, policy)
    if (!receiptId(policy.homeSessionId) || !inbox.opts.cliPath || !path.isAbsolute(inbox.opts.cliPath) ||
        !Array.isArray(this.agents) || this.agents.length > 2 ||
        this.agents.some((a, i) => a !== (i === 0 ? 'codex' : 'antigravity')) ||
        (policy.fallbackScope && !['read-only', 'authorized'].includes(policy.fallbackScope)) ||
        (this.agents.length && (!policy.fallbackWorktree || !path.isAbsolute(policy.fallbackWorktree) ||
          !fs.statSync(policy.fallbackWorktree).isDirectory()))) {
      throw new Error('领取模式需要固定 Home 身份、CLI、已授权的本机工作区和顺序明确的备用列表')
    }
  }

  maintain(q: Queue, now: number): void {
    this.recovery?.tick(q, now)
  }

  authorize(t: Request): void {
    t.claimMode = true
    const item = t.items[0]
    // Authorization is per inbound message, snapshotted before queueing. No
    // quoted thread, transcript, attachment or implicitly routed @bot follows it.
    const plain = !item.downloaded.length && !item.failedMedia.length && !item.quoteSummary && !item.hasQuote
    if (plain && isReadOnly([item])) t.scope = 'read-only'
    else if (plain && this.policy.fallbackScope === 'authorized' && /^\/授权备用\s+\S/.test(item.text.trim())) {
      t.scope = 'authorized'
    }
    t.authorized = t.scope ? [...this.agents] : []
    if (t.authorized.length) t.fallbackWorktree = this.policy.fallbackWorktree
  }

  validate(t: Request): void {
    const active = ['started', 'fallback_started'].includes(t.status)
    if (!receiptId(t.requestId) || !Array.isArray(t.authorized) ||
        !['home', 'codex', 'antigravity'].includes(t.provider) ||
        (t.status === 'dispatching' && (!t.ticketHash || t.claimedAt || !t.offeredAt ||
          !t.senderInstance || t.senderInstance !== this.inbox.incarnation)) ||
        ((active || t.status === 'dispatching') && t.provider === 'home' &&
          t.identity !== this.policy.homeSessionId) ||
        (active && (!t.claimedAt || t.ticketHash || !t.identity || (t.provider === 'home') !== (t.status === 'started') ||
          (t.provider !== 'home' && (!t.dispatchId || !t.workerTask || !t.runId)))) ||
        (t.status === 'received' && (t.claimedAt || t.ticketHash))) {
      throw new Error('领取记录异常，拒绝自动重投')
    }
  }

  private mayUse(t: Request, agent: Agent): boolean {
    const cfg = this.inbox.store.getConfig().dispatcher
    return !!cfg?.claimMode && !!t.scope && (t.scope === 'read-only' || cfg.fallbackScope === 'authorized') &&
      !!t.authorized?.includes(agent) && this.agents.includes(agent) && !!cfg.fallbackAgents?.includes(agent) &&
      cfg.fallbackWorktree === this.policy.fallbackWorktree && t.fallbackWorktree === cfg.fallbackWorktree
  }

  private instructions(t: Request): string {
    const base = 'ORCA_WEIXIN_STATE_DIR=' + quote(this.inbox.store.dir) + ' node ' + quote(this.inbox.opts.cliPath!)
    const args = ' --id ' + t.id + ' --request ' + t.requestId + ' --attempt ' + t.attempt + ' --provider ' + t.provider
    return [
      '仅执行下面的本地取件命令。禁止自行读取队列、查找其他取件文件、直接发微信、转交其他模型或绕过审批。',
      base + ' claim' + args + ' --ticket-file ' + quote(this.inbox.store.filePath(ticketName(t))),
      '仅取件成功后按返回的权限和正文执行一次。只读请求禁止修改、委派、写工具和记忆。不得在日志或回信中转述取件命令或正文。',
      '取件被拒立即结束，不执行、不重试。备用 worker 仍须按调度要求报告一次 failed。需要审批则停止操作并交卷说明。',
      '完成后将答案写入权限 0600 的本地临时文件，再运行以下命令并清理临时文件。',
      base + ' submit' + args + ' --complete --text-file <答案文件>',
      t.provider === 'home' ? '交卷后仅用 orchestration reply 通知已交卷，禁止包含正文。'
        : '交卷后按调度要求发送一次 worker_done，成功用 succeeded，失败用 failed，回信只写状态。'
    ].join('\n')
  }

  async start(t: Request): Promise<void> {
    const token = randomBytes(32).toString('hex')
    const retry = randomUUID()
    const now = Date.now()
    const offer: Partial<Request> = { status: 'dispatching', attempt: t.attempt + 1, sender: this.inbox.sender,
      senderInstance: this.inbox.incarnation, offeredAt: now, startedAt: now, orcaRetryReqId: retry, deadline: now + this.inbox.timeout,
      progress: '等待领取', ticketHash: createHash('sha256').update(token).digest('hex'),
      identity: t.provider === 'home' ? this.policy.homeSessionId : undefined }
    if (!this.inbox.transaction(q => {
      const row = q.tasks.filter(isRequest).find(x => x.status === 'received')
      if (!row || row.requestId !== t.requestId || row.attempt !== t.attempt || row.provider !== t.provider || row.claimedAt ||
          q.tasks.some(x => ['dispatching', 'started', 'fallback_started', 'verify'].includes(x.status))) return false
      delete row.senderRetry
      const cfg = this.inbox.store.getConfig().dispatcher
      // A probe never takes an old task back. Select a new provider only for
      // the head of the queue, before granting its first ticket.
      if (this.recovery && q.homeRecovery?.down && row.provider === 'home' && row.attempt === 0) {
        if (this.mayUse(row, 'codex')) {
          row.provider = 'codex'
          row.progress = 'Home 恢复中，等待备用执行者'
        } else answer(row, 'Home 恢复中，本单未获备用授权，任务未执行。', true)
        return true
      }
      if (!cfg?.claimMode || cfg.homeSessionId !== this.policy.homeSessionId ||
          (t.provider !== 'home' && (t.provider === 'local' || !this.mayUse(row, t.provider)))) {
        answer(row, '授权已变更，未派发。', true)
        return true
      }
      // Do not overwrite ack state committed while the sender was being checked.
      Object.assign(row, offer)
      return true
    })) return
    const next = this.inbox.tasks.filter(isRequest).find(x => x.orcaRetryReqId === retry)
    if (!next) return
    const spec = 'dispatcher-' + retry + '.txt'
    const store = this.inbox.store
    this.nextCheck = now + 15_000
    this.nextPoll = 0
    try {
      fs.writeFileSync(store.filePath(ticketName(next)), token, { flag: 'wx', mode: 0o600 })
      fs.writeFileSync(store.filePath(spec), this.instructions(next), { flag: 'wx', mode: 0o600 })
      const args = t.provider === 'home'
        ? ['send', '--to', 'bot:' + t.bot, '--type', 'question', '--subject', 'WX #' + t.id, '--body-file', store.filePath(spec)]
        : ['worker-start', '--worktree', 'path:' + this.policy.fallbackWorktree, '--agent', t.provider,
            '--spec-file', store.filePath(spec), '--task-title', 'WX #' + t.id, '--timeout-ms', '40000']
      const result = await this.inbox.run(['orchestration', ...args, '--from', this.inbox.sender,
        '--retry-request', retry], 50_000)
      await this.bind(next, result)
    } catch (err) {
      const code = err instanceof Error ? err.message : ''
      if (rejected.test(code)) this.rotate(next, code)
      else {
        this.inbox.update(next, row => {
          if (row.status !== 'dispatching') return false
          row.uncertain = true
          row.progress = '投递待核对'
          return true
        })
        await this.reconcile(next)
      }
    } finally { store.deleteFile(spec) }
  }

  private async bind(t: Request, receipt: any): Promise<void> {
    if (receipt?.requestId && receipt.requestId !== t.orcaRetryReqId) throw new Error('receipt_mismatch')
    if (receipt?.state === 'outcome_unknown' || receipt?.outcome === 'outcome_unknown') throw new Error('receipt_unknown')
    if (receipt?.state === 'failed' || receipt?.failedStage) {
      this.rotate(t, 'provider_unavailable')
      return
    }
    if (t.provider === 'home') {
      if (!receiptId(receipt?.messageId)) throw new Error('receipt_unknown')
      this.inbox.update(t, row => {
        if (row.status !== 'dispatching') return false
        row.mailId = receipt.messageId
        delete row.uncertain
        return true
      })
      return
    }
    const id = receipt?.dispatchId ?? receipt?.dispatch?.id
    if (!receiptId(id)) throw new Error('receipt_unknown')
    const info = await this.inbox.run(['orchestration', 'worker-show', '--dispatch', id, '--full'])
    const d = info.dispatch, w = info.worker, resource = info.terminalResource
    if (d?.id !== id || w?.dispatchId !== id || d.hostScope?.kind !== 'local' ||
        !receiptId(d.taskId) || !receiptId(d.runId) || (receipt.taskId && d.taskId !== receipt.taskId) ||
        (receipt.runId && d.runId !== receipt.runId) || info.projection?.provider?.id !== t.provider ||
        w.startOptions?.terminal ||
        !t.fallbackWorktree || !w.worktreeId?.endsWith('::' + fs.realpathSync(t.fallbackWorktree)) ||
        w.startOptions?.agent !== t.provider) throw new Error('dispatch_unverified')
    if (['failed', 'exited', 'stopped'].includes(w.state) && d.terminationReason !== 'lost') {
      this.rotate(t, 'worker_failed')
      return
    }
    if (!receiptId(d.assigneeHandle) || d.assigneeHandle !== w.agentTerminalHandle || d.assigneeHandle === this.inbox.sender ||
        d.capabilityRevokedAt || w.state !== 'ready' ||
        resource?.ownerDispatchId !== id || resource.originDispatchId !== id ||
        resource.terminalHandle !== d.assigneeHandle || info.observation?.exactWorker !== true) {
      throw new Error('dispatch_unverified')
    }
    this.inbox.update(t, row => {
      if (row.status !== 'dispatching' || row.dispatchId) return false
      row.dispatchId = id
      row.identity = d.assigneeHandle
      row.runId = d.runId
      row.runCreated = receipt.runCreated === true || (receipt.run?.created === true && receipt.run.id === d.runId)
      row.workerTask = d.taskId
      delete row.uncertain
      return true
    })
  }

  // Never repeat send/worker-start. request-show is read-only, even on restart.
  private async reconcile(t: Request): Promise<void> {
    try {
      const r = await this.inbox.run(['orchestration', 'request-show', '--request', t.orcaRetryReqId!, '--full'])
      if (r.requestId !== t.orcaRetryReqId) return
      if (r.state === 'completed') await this.bind(t, r.result ?? r.receipt ?? r)
    } catch { this.inbox.opts.log('receiptUnknown', new Error('unknown')) }
  }

  private rotate(t: Request, reason: string): void {
    const changed = this.inbox.update(t, (row, q) => {
      if (row.claimedAt && ['started', 'fallback_started'].includes(row.status)) {
        verification(row)
        return true
      }
      if (row.status !== 'dispatching' || !row.ticketHash || row.claimedAt) return false
      // After this atomic replacement no old claim or old asynchronous receipt
      // can succeed. If rename/lock fails, no new attempt ever becomes eligible.
      ;(row.revoked ??= []).push({ provider: row.provider, attempt: row.attempt, at: Date.now(), reason })
      delete row.ticketHash
      delete row.identity
      delete row.mailId
      delete row.runId
      delete row.runCreated
      delete row.workerTask
      delete row.dispatchId
      delete row.uncertain
      delete row.healthAt
      if (row.provider === 'home' && reason !== 'unknown') this.recovery?.schedule(q)
      const candidate = row.provider === 'home' ? 'codex' : row.provider === 'codex' ? 'antigravity' : null
      if (reason === 'unknown') verification(row)
      else if (candidate && this.mayUse(row, candidate)) {
        row.status = 'received'
        row.provider = candidate
        row.progress = '已撤销旧取件权限，等待备用执行者'
      } else {
        answer(row, row.authorized?.length ? '所有获准执行者均不可用，任务未执行。'
          : 'Home 不可用，本单未获备用授权，任务未执行。', true)
      }
      return true
    })
    if (changed) this.inbox.store.deleteFile(ticketName(t))
  }

  private async poll(t: Request): Promise<void> {
    const target = t.runId ? 'run:' + t.runId : this.inbox.sender
    const data = await this.inbox.run(['orchestration', 'inbox', '--terminal', target, '--full', '--limit', '500'])
    const rows = data.messages ?? data.delivery?.messages ?? []
    const messages = t.provider === 'home' ? await this.inbox.homeReplies(rows, t.mailId!) : rows
    for (const row of messages) {
      const p = payloadOf(row)
      if (row.to_handle && row.to_handle !== target && row.to_handle !== this.inbox.sender) continue
      if (t.provider === 'home') {
        if (rejected.test(p?.errorCode ?? '') || /^(provider-open-failed|provider_unavailable)$/.test(row.body)) {
          this.rotate(t, 'provider_unavailable')
          return
        }
      } else {
        if (!t.dispatchId || (p?.dispatchId ?? p?.dispatch_id) !== t.dispatchId ||
            (p?.taskId ?? p?.task_id) !== t.workerTask ||
            (p?.runId && p.runId !== t.runId) ||
            ![t.identity, 'dispatch:' + t.dispatchId].includes(row.from_handle)) continue
        if (rejected.test(p?.errorCode ?? '')) {
          this.rotate(t, 'worker_failed')
          return
        }
        if (row.type === 'worker_done') {
          if (p.outcome === 'failed') this.rotate(t, 'worker_failed')
          else if (p.outcome === 'succeeded') {
            this.inbox.update(t, current => {
              if (!['fallback_started', 'verify'].includes(current.status) || !current.claimedAt ||
                  current.dispatchId !== t.dispatchId) return false
              if (current.submission) answer(current, current.submission)
              else verification(current)
              delete current.submission
              return true
            })
          }
          return
        }
        if (row.type === 'escalation' && p.stopReason) {
          this.rotate(t, p.stopReason === 'lost' ? 'unknown' : 'worker_stopped')
          return
        }
      }
      if (row.type === 'status') this.inbox.update(t, current => {
        if (!['started', 'fallback_started'].includes(current.status) || current.progress === '执行中') return false
        current.progress = '执行中'
        return true
      })
    }
  }

  private async health(t: Request): Promise<void> {
    if (t.provider === 'home') {
      const data = await this.inbox.run(['bot', 'chats', '--bot', t.bot])
      const home = data.chats?.find((c: any) => c.home && !c.closed)
      if (home && rejected.test(home.errorCode ?? '')) this.rotate(t, 'provider_unavailable')
    } else if (t.dispatchId) {
      const w = await this.inbox.run(['orchestration', 'worker-show', '--dispatch', t.dispatchId])
      if (w.dispatchId === t.dispatchId && ['failed', 'exited', 'stopped'].includes(w.state)) this.rotate(t, 'worker_failed')
    } else await this.reconcile(t)
  }

  observe(t: Request, now: number, stopped: boolean): void {
    const key = t.requestId + ':' + t.attempt
    if (t.status === 'dispatching' && !stopped) {
      const age = now - t.offeredAt!
      if (age >= ROTATE_AT) {
        this.rotate(t, t.uncertain || (!t.mailId && !t.dispatchId) ? 'unknown' : 'unclaimed')
        return
      }
      if (age >= CHECK_AT && !t.healthAt) {
        if (this.inbox.update(t, row => {
          if (row.status !== 'dispatching' || row.healthAt) return false
          row.healthAt = now
          return true
        })) this.inbox.background('health:' + key, () => this.health(t))
      }
      if (!t.mailId && !t.dispatchId && now >= this.nextCheck) {
        this.nextCheck = now + 15_000
        this.inbox.background('check:' + key, () => this.reconcile(t))
      }
    } else if (['started', 'fallback_started'].includes(t.status) && now >= t.deadline!) {
      this.inbox.update(t, row => {
        if (!['started', 'fallback_started'].includes(row.status)) return false
        verification(row)
        return true
      })
    }
    if ((t.mailId || t.dispatchId) && !t.reply && now >= this.nextPoll) {
      this.nextPoll = now + 1000
      this.inbox.background('poll:' + key, () => this.poll(t))
    }
  }
}
