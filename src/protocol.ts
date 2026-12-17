export type RoutingMode = 'unified' | 'direct'

export type ConnectionState =
  | 'unbound'
  | 'qr_waiting'
  | 'qr_scanned'
  | 'qr_verify_code'
  | 'stopped'
  | 'connected'
  | 'token_expired'
  | 'error'

export interface OrcaBotInfo {
  id: string
  name: string
  agent: string
}

export interface ActivityEntry {
  id: string
  timestamp: number
  direction: 'inbound' | 'outbound' | 'system'
  botName: string
  snippet: string
  status: 'ok' | 'pending' | 'error'
}

export interface QrViewState {
  active: boolean
  status:
    | 'idle'
    | 'wait'
    | 'scaned'
    | 'scaned_but_redirect'
    | 'need_verifycode'
    | 'expired'
    | 'confirmed'
    | 'error'
  message: string
  qrcodeUrl: string
  /** Relative path inside plugin assets/ for <Image>, or empty if unavailable. */
  imagePath: string
  /** Compact Unicode half-block QR fallback (also scannable in terminals/panels). */
  unicodeQr: string
  /** Pure inline SVG QR string for download/export. */
  svgQr: string
  startedAt: number
  needsVerifyCode: boolean
  verifyError: string | null
}

export interface BridgeConfigView {
  routingMode: RoutingMode
  entryBot: string
  defaultBot: string
  autoStart: boolean
}

export interface WeixinSnapshot {
  connectionState: ConnectionState
  bound: boolean
  running: boolean
  botId: string | null
  maskedOwnerUserId: string | null
  baseUrl: string
  savedAt: string | null
  lastError: string | null
  stateDir: string
  qr: QrViewState
  config: BridgeConfigView
  bots: OrcaBotInfo[]
  activity: ActivityEntry[]
}

export interface ConfigUpdateInput {
  routingMode?: RoutingMode
  entryBot?: string
  defaultBot?: string
  autoStart?: boolean
}

export interface PendingReplyInfo {
  requestId: string
  botName: string
  explicit: boolean
  fromUserId: string
  createdAt: number
}

export interface DrainResponse {
  snapshot: WeixinSnapshot
  remainingPending: PendingReplyInfo[]
  pendingReqsFile: string
}

declare module 'orca' {
  interface PluginRequests {
    'weixin.snapshot': { output: WeixinSnapshot }
    'weixin.bots.refresh': { output: WeixinSnapshot }
    'weixin.qr.generate': { output: WeixinSnapshot }
    'weixin.qr.verify': { input: { code: string }; output: WeixinSnapshot }
    'weixin.qr.cancel': { output: WeixinSnapshot }
    'weixin.daemon.start': { output: WeixinSnapshot }
    'weixin.daemon.stop': { output: WeixinSnapshot }
    'weixin.daemon.drain': { input: { timeoutMs?: number } | undefined; output: DrainResponse }
    'weixin.daemon.restart': { output: WeixinSnapshot }
    'weixin.pending': { output: { pending: PendingReplyInfo[]; pendingReqsFile: string } }
    'weixin.account.logout': { output: WeixinSnapshot }
    'weixin.config.update': { input: ConfigUpdateInput; output: WeixinSnapshot }
    'weixin.activity.clear': { output: WeixinSnapshot }
  }
  interface PluginPanelEvents {
    'weixin.state': WeixinSnapshot
  }
}
