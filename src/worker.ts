import type { OrcaWorkerApi } from 'orca/worker'
import { WeixinBridgeService, type WeixinBridgeOptions } from './bridge'
import type { RoutingMode, WeixinSnapshot } from './protocol'

const STATUS_BAR_ID = 'weixin-status'

let activeBridge: WeixinBridgeService | null = null
let testOverrides: Partial<WeixinBridgeOptions> | null = null

/** Test hook so worker unit tests can inject isolated temp state dirs and mock fetch/orca CLI. */
export function __setBridgeTestOptions(opts: Partial<WeixinBridgeOptions> | null): void {
  testOverrides = opts
}

function formatStatusBar(snapshot: WeixinSnapshot): {
  text: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip: string
} {
  switch (snapshot.connectionState) {
    case 'connected':
      return {
        text: 'WeChat: Live',
        tone: 'success',
        tooltip: `WeChat ClawBot 已连接 · 监听中 (Bot: ${snapshot.botId ?? '-'})`
      }
    case 'qr_waiting':
    case 'qr_scanned':
    case 'qr_verify_code':
      return {
        text: 'WeChat: QR',
        tone: 'accent',
        tooltip: 'WeChat ClawBot 等待微信扫码确认'
      }
    case 'stopped':
      return {
        text: 'WeChat: Paused',
        tone: 'warning',
        tooltip: 'WeChat ClawBot 已绑定 · 监听已停止'
      }
    case 'token_expired':
    case 'error':
      return {
        text: 'WeChat: Rebind',
        tone: 'danger',
        tooltip: snapshot.lastError || 'WeChat ClawBot 登录已过期，请重新扫码'
      }
    default:
      return {
        text: 'WeChat',
        tone: 'neutral',
        tooltip: 'WeChat ClawBot 未绑定微信，打开右侧面板扫码连接'
      }
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  // The panel checker mounts a fresh worker for every scenario, even with
  // mocked requests. It must never sync settings or auto-start a listener.
  if (process.env.ORCA_PLUGIN_CHECK_PANELS !== undefined) return
  const pushSnapshot = (snapshot: WeixinSnapshot) => {
    orca.panels.post('weixin.state', snapshot)
    const sb = formatStatusBar(snapshot)
    void orca.host
      .call('statusBar.update', {
        id: STATUS_BAR_ID,
        text: sb.text,
        tone: sb.tone,
        tooltip: sb.tooltip
      })
      .catch(() => {})
  }

  const bridge = new WeixinBridgeService({
    ...testOverrides,
    onStateChange: (snapshot) => {
      pushSnapshot(snapshot)
      testOverrides?.onStateChange?.(snapshot)
    },
    onNotify: (title, body) => {
      void orca.host.call('notifications.show', { title, body }).catch(() => {})
      testOverrides?.onNotify?.(title, body)
    },
    onLog: (msg) => {
      orca.log(msg)
      testOverrides?.onLog?.(msg)
    }
  })
  activeBridge = bridge

  const syncSettingsFromOrca = async (): Promise<void> => {
    try {
      const all = await orca.settings.get()
      const patch: {
        routingMode?: RoutingMode
        entryBot?: string
        defaultBot?: string
        autoStart?: boolean
      } = {}
      if (all.routingMode === 'unified' || all.routingMode === 'direct') {
        patch.routingMode = all.routingMode
      }
      if (typeof all.entryBot === 'string' && all.entryBot.trim()) {
        patch.entryBot = all.entryBot.trim()
      }
      if (typeof all.defaultBot === 'string' && all.defaultBot.trim()) {
        patch.defaultBot = all.defaultBot.trim()
      }
      if (typeof all.autoStart === 'boolean') {
        patch.autoStart = all.autoStart
      }
      if (Object.keys(patch).length > 0) {
        bridge.store.saveConfig(patch)
      }
    } catch {}
  }

  orca.settings.onDidChange(() => {
    void syncSettingsFromOrca().then(() => {
      pushSnapshot(bridge.getSnapshot())
    })
  })

  // Panel <-> Worker RPC handlers
  orca.panels.handle('weixin.snapshot', async () => {
    await syncSettingsFromOrca()
    await bridge.refreshBots()
    const snap = bridge.getSnapshot()
    const sb = formatStatusBar(snap)
    void orca.host
      .call('statusBar.update', {
        id: STATUS_BAR_ID,
        text: sb.text,
        tone: sb.tone,
        tooltip: sb.tooltip
      })
      .catch(() => {})
    return snap
  })

  orca.panels.handle('weixin.bots.refresh', async () => {
    await bridge.refreshBots()
    const snap = bridge.getSnapshot()
    pushSnapshot(snap)
    return snap
  })

  orca.panels.handle('weixin.qr.generate', async () => {
    return bridge.generateQr()
  })

  orca.panels.handle('weixin.qr.verify', async ({ code }) => {
    return bridge.submitVerifyCode(code)
  })

  orca.panels.handle('weixin.qr.cancel', async () => {
    return bridge.cancelQr()
  })

  orca.panels.handle('weixin.daemon.start', async () => {
    return bridge.start()
  })

  orca.panels.handle('weixin.daemon.stop', async () => {
    return bridge.stop()
  })

  orca.panels.handle('weixin.daemon.drain', async (input) => {
    return bridge.drain({ timeoutMs: input?.timeoutMs })
  })

  orca.panels.handle('weixin.daemon.restart', async () => {
    return bridge.restart()
  })

  orca.panels.handle('weixin.pending', async () => {
    return {
      pending: bridge.getPendingRequests(),
      pendingReqsFile: bridge.pendingFile
    }
  })

  orca.panels.handle('weixin.account.logout', async () => {
    return bridge.logout()
  })

  orca.panels.handle('weixin.config.update', async (input) => {
    const snap = bridge.updateConfig(input)
    if (input.routingMode !== undefined) {
      await orca.settings.set('routingMode', input.routingMode).catch(() => {})
    }
    if (input.entryBot !== undefined) {
      await orca.settings.set('entryBot', input.entryBot).catch(() => {})
    }
    if (input.defaultBot !== undefined) {
      await orca.settings.set('defaultBot', input.defaultBot).catch(() => {})
    }
    if (input.autoStart !== undefined) {
      await orca.settings.set('autoStart', input.autoStart).catch(() => {})
    }
    return snap
  })

  orca.panels.handle('weixin.activity.clear', async () => {
    return bridge.clearActivity()
  })

  // Palette & Status Bar commands
  orca.commands.register('weixin.status', async () => {
    await bridge.refreshBots()
    const snap = bridge.getSnapshot()
    const pendingCount = bridge.getPendingRequests().length
    const pendingSuffix = pendingCount > 0 ? `, pending=${pendingCount}` : ''
    const label = (snap.running
      ? `WeChat ClawBot 已连接 · 监听中 (botId=${snap.botId}, defaultBot=${snap.config.defaultBot}${pendingSuffix})`
      : snap.bound
        ? `WeChat ClawBot 已绑定 · 已停止 (botId=${snap.botId}${pendingSuffix})`
        : 'WeChat ClawBot 未绑定微信，请打开右侧 WeChat ClawBot 面板扫码连接。') + bridge.getDispatcherSummary()
    void orca.host
      .call('notifications.show', {
        title: 'WeChat ClawBot',
        body: label
      })
      .catch(() => {})
    return label
  })

  orca.commands.register('weixin.start', async () => {
    const snap = await bridge.start()
    return snap.running ? 'WeChat ClawBot listener started.' : snap.lastError || 'Not started.'
  })

  orca.commands.register('weixin.stop', async () => {
    await bridge.stop()
    const remaining = bridge.getPendingRequests().length
    return remaining > 0
      ? `WeChat ClawBot listener stopped (${remaining} pending reply request(s) preserved in ${bridge.pendingFile}).`
      : 'WeChat ClawBot listener stopped.'
  })

  orca.commands.register('weixin.drain', async () => {
    const res = await bridge.drain({ timeoutMs: 15_000 })
    const summary = (res.remainingPending.length > 0
        ? `WeChat ClawBot drained & stopped (${res.remainingPending.length} pending request(s) preserved in ${res.pendingReqsFile} for resume after upgrade).`
        : 'WeChat ClawBot drained & stopped cleanly (0 pending replies; binding & cursor preserved).') +
      bridge.getDispatcherSummary()
    void orca.host
      .call('notifications.show', {
        title: 'WeChat ClawBot',
        body: summary
      })
      .catch(() => {})
    return summary
  })

  // Respect explicit autoStart setting ONLY when bound in ~/.orca-weixin/account.json.
  // Defaults to false so activating/loading never starts background long-polling uninvited.
  void syncSettingsFromOrca().then(async () => {
    const cfg = bridge.store.getConfig()
    const account = bridge.store.getAccount()
    if (cfg.autoStart && account?.botToken && !testOverrides) {
      await bridge.start()
    } else {
      const sb = formatStatusBar(bridge.getSnapshot())
      void orca.host
        .call('statusBar.update', {
          id: STATUS_BAR_ID,
          text: sb.text,
          tone: sb.tone,
          tooltip: sb.tooltip
        })
        .catch(() => {})
    }
  })
}

export async function deactivate(): Promise<void> {
  if (activeBridge) {
    await activeBridge.dispose()
    activeBridge = null
  }
}
