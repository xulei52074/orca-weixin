import { randomUUID } from 'node:crypto'
import type { Queue } from './dispatcher'
import type { PersistedBridgeConfig } from './state'
import { isRequest, payloadOf, type ReliableInbox } from './reliable-inbox'

const DELAYS = [15_000, 30_000, 60_000, 120_000]
const PROBE_TIMEOUT = 12_000
const probeBody = (nonce: string) =>
  '空探针。不要执行任务、取件、调用外部工具或发微信。仅用 orchestration reply 对本条回复 WX_READY ' + nonce
type Policy = NonNullable<PersistedBridgeConfig['dispatcher']>

// Runs only from the existing forwarder. The independent probe record cannot
// claim a request, change its ownership or put anything into the WeChat outbox.
export class HomeRecovery {
  private nextPoll = 0
  private nextWarm = 0

  constructor(private readonly inbox: ReliableInbox, private readonly policy: Policy) {}

  schedule(q: Queue): void {
    q.homeRecovery = { down: true, failures: 0, due: Date.now() + DELAYS[0] }
  }

  private backlog(q: Queue, now: number): boolean {
    const first = q.tasks.find(t => t.reliable && t.status === 'received')
    // Only warm a healthy but idle Home while a backup occupies the lane.
    // No periodic wake-ups during an ordinary conversation or long idle.
    return !!first && !!this.policy.backlogKeepAlive && now - first.readyAt >= 60_000 &&
      now - first.readyAt <= 300_000 && q.tasks.some(t => t.status === 'fallback_started')
  }

  private enabled(): boolean {
    const current = this.inbox.store.getConfig().dispatcher
    return !!current?.recoverHome && current.homeSessionId === this.policy.homeSessionId &&
      current.backlogKeepAlive === this.policy.backlogKeepAlive && !this.inbox.paused()
  }

  private current(q: Queue, nonce: string, id: string): boolean {
    const p = q.homeRecovery?.probe
    if (!p || p.nonce !== nonce || p.mailId !== id || !this.enabled()) return false
    const age = Date.now() - p.sentAt
    return age >= 0 && age < PROBE_TIMEOUT && p.sender === this.inbox.sender &&
      p.senderInstance === this.inbox.incarnation && p.bot === this.inbox.home &&
      p.session === this.policy.homeSessionId
  }

  private finish(nonce: string, ok: boolean, id?: string): void {
    this.inbox.transaction(q => {
      const state = q.homeRecovery
      if (!state || state.probe?.nonce !== nonce || (ok && (!id || !this.current(q, nonce, id)))) return false
      if (ok || !state.down) {
        // A failed optional warm-up alone is not a provider outage.
        delete q.homeRecovery
      } else {
        const failures = state.failures + 1
        if (failures >= DELAYS.length && !q.tasks.some(t => t.status === 'received')) {
          // Stop on an idle bridge. The next inbound can cold-start Home.
          delete q.homeRecovery
        } else {
          const step = Math.min(failures, DELAYS.length - 1)
          q.homeRecovery = { down: true, failures: step, due: Date.now() + DELAYS[step] }
        }
      }
      return true
    })
  }

  private async send(nonce: string): Promise<void> {
    try {
      await this.inbox.dedicatedSender()
      if (!this.enabled()) throw new Error('disabled')
      const receipt = await this.inbox.run(['orchestration', 'send', '--from', this.inbox.sender,
        '--to', 'bot:' + this.inbox.home, '--type', 'question', '--subject', 'WX_PROBE',
        '--body', probeBody(nonce),
        '--retry-request', nonce])
      if (typeof receipt.messageId !== 'string' || !receipt.messageId) throw new Error('no_receipt')
      this.inbox.transaction(q => {
        const p = q.homeRecovery?.probe
        if (p?.nonce !== nonce) return false
        p.mailId = receipt.messageId
        return true
      })
    } catch {
      this.finish(nonce, false)
    }
  }

  private async check(nonce: string, id: string): Promise<void> {
    const data = await this.inbox.run(['orchestration', 'inbox', '--terminal', this.inbox.sender, '--full', '--limit', '500'])
    const rows = await this.inbox.homeReplies(data.messages ?? data.delivery?.messages ?? [], id)
    const matches = rows.filter(row => payloadOf(row)?.botAnswer && row.body?.trim() === 'WX_READY ' + nonce)
    if (matches.length === 1) this.finish(nonce, true, id)
    else if (!matches.length) {
      // A dedicated sender may receive this exact reply exclusively in its
      // own Run. Reuse the direct-reply proofs, never guess a mailbox.
      await this.inbox.runProbe(nonce, id, probeBody(nonce), q => this.current(q, nonce, id))
    }
  }

  tick(q: Queue, now: number): void {
    const state = q.homeRecovery
    if (!state && (now < this.nextWarm || !this.backlog(q, now))) return
    if (state && now < state.due) return
    if (q.tasks.some(t => isRequest(t) && t.provider === 'home' && ['dispatching', 'started', 'verify'].includes(t.status)) ||
        !this.enabled()) return
    const probe = state?.probe
    if (probe) {
      if (now - probe.sentAt >= PROBE_TIMEOUT) this.finish(probe.nonce, false)
      else if (probe.mailId && now >= this.nextPoll) {
        this.nextPoll = now + 1500
        this.inbox.background('probe-mail', () => this.check(probe.nonce, probe.mailId!))
      }
      return
    }
    const nonce = randomUUID()
    if (!this.inbox.transaction(current => {
      if (current.homeRecovery?.probe || current.homeRecovery?.due !== state?.due ||
          (!state && !this.backlog(current, now))) return false
      const recovery = current.homeRecovery ??= { down: false, failures: 0, due: now }
      recovery.probe = { nonce, sentAt: now, sender: this.inbox.sender,
        senderInstance: this.inbox.incarnation, bot: this.inbox.home, session: this.policy.homeSessionId }
      return true
    })) return
    this.nextWarm = now + 120_000
    this.nextPoll = 0
    this.inbox.background('probe:' + nonce, () => this.send(nonce))
  }
}
