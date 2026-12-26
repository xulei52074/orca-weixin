---
name: orca-weixin
description: 通过本地 WeChat ClawBot (官方腾讯 iLink 协议) Orca 插件直接向主人微信发送文本、图片、视频和文件附件，或处理跨 Bot 转发回传。当处理来自微信的消息或需要主动向微信推送结果/附件时使用此技能。
---

# WeChat ClawBot (`orca-weixin`) 通道技能

本插件在本地直接连接微信官方 `ilinkai.weixin.qq.com` 协议，凭据与状态安全保存在 `~/.orca-weixin/`（目录权限 `0700`，凭据权限 `0600`），无任何第三方中转服务器。

## 可靠收件优先

收到带 `claim` 的取件通知时，仅按该通知执行一次本地领取，成功后遵守返回的权限。取件失败立即停止，禁止读取队列、重试或寻找其他凭据。交卷使用对应代次的 `submit --complete --text-file`，临时文件权限 0600，完成后清理。备用执行者还须按原调度发一次匹配任务和派发号的 `worker_done`。不在回信里附正文、凭据或取件命令。

收到 `WX_FINAL` 格式要求时只按指定格式回复原消息。收到 `WX_PROBE` 时只回复指定标记。以上模式均禁止直发微信、改用其他目录、转交其他模型或绕过审批。下面的主动发送和跨 Bot 兜底只适用于未启用可靠收件的旧模式。

## 常用 CLI 命令

独立发送工具位于插件目录下的 `bin/orca-weixin.mjs`（零外部依赖）：

1. **发送文本回复到主人微信**（推荐多行文本先写入临时文件，切勿使用 heredoc）：
   ```bash
   node <pluginDir>/bin/orca-weixin.mjs send --text-file /tmp/wx-reply.txt --key <唯一幂等键>
   ```
   单行简短进度消息也可直接用 `--text`：
   ```bash
   node <pluginDir>/bin/orca-weixin.mjs send --text "任务已完成，正在整理报告..."
   ```
   - `--key <id>` 会写入持久发送意图账本：同一 key 重复调用（例如超时重试）会复用同一个 `client_id` 并由服务端去重；重复 key 会直接返回 `SEND_ALREADY_SENT` 而不会再次发送。长回复分成多条气泡时会自动按 `<key>-1`、`<key>-2`… 分别记账。
   - 发送成功后消息会自动进入本地引用缓存；发送结果（ok / failed / refused）写入 `~/.orca-weixin/send-audit.jsonl`（不含正文与 token）。空正文或以 `--` 开头的正文会被拒绝，请勿传错参数。

2. **附带图片、视频或文件附件**（支持重复 `--file`，自动完成 AES-128-ECB 加密上传）：
   ```bash
   node <pluginDir>/bin/orca-weixin.mjs send --text-file /tmp/wx-reply.txt --file /path/to/chart.png --file /path/to/report.pdf
   ```

3. **查看绑定与配置状态**：
   ```bash
   node <pluginDir>/bin/orca-weixin.mjs status
   ```

4. **运维自检与维护**：
   ```bash
   node <pluginDir>/bin/orca-weixin.mjs health [--offline]     # 认证 / 队列 / 最近轮询；exit 0 正常，1 警告，2 异常
   node <pluginDir>/bin/orca-weixin.mjs stats                  # 本地 JSON 快照：发送审计、账本、引用缓存、媒体占用
   node <pluginDir>/bin/orca-weixin.mjs preflight [--offline]  # 登录前环境检查
   node <pluginDir>/bin/orca-weixin.mjs prune-media [--max-age-days 30] [--max-bytes N] [--dry-run]
   node <pluginDir>/bin/orca-weixin.mjs watchdog [--max-age-mins 30]
   ```

## 消息路由与回复规范

- **普通微信提问（统一入口模式直接由入口 Bot 回答，或直达子会话模式）**：
  请务必使用 `orca orchestration reply --id <本消息id> --body <回答>`（多行内容可先写入临时文件再用 `--body-file`）回传给发起方，插件 Worker 会自动将你的回答分段推回主人微信并取消「正在输入」状态，无需重复调用 `send`（除非你需要额外附带 `--file` 图片/文件；若手动使用 `--req <reqId>` 发送，Worker 会自动去重避免重复发送）。
- **统一入口模式下的跨 Bot 转发（如 `@codex` / `@grok` / `@antigravity`）**：
  1. 执行提示中给出的 `orca orchestration send --to "bot:<目标Bot>" --type question ...` 命令，本轮简短回复「已转交 `<目标Bot>` 处理…」。
  2. 目标 Bot 回复唤醒你后，在回复开头加上 `【<目标Bot>】\n` 写入临时文件，调用 `node <pluginDir>/bin/orca-weixin.mjs send --text-file <临时文件>` 推回主人微信。

## 微信内置指令

- `/agents` 或 `/bots`：查看本机可用 Orca Bot 列表与当前默认 Bot。
- `/use <bot>` 或 `/agent <bot>`：切换默认回答 Bot。
- `@<bot> <问题>`：单条消息临时指定某个 Bot 回答。

## 可靠性说明（遇到异常时）

- 不会静默丢失附件：投递提示里的 `⚠️ 附件下载失败` 会列出具体附件与原因，请如实告知主人重新发送，或按提示检查网络后重试。
- 主动发送不会盲目重试造成重复消息；需要防重时请给 `send` 传稳定的 `--key`，重试沿用同一 key 即可。
- 引用消息正文由本地 `quote-cache.json` 还原；若提示「引用的原消息未在本地缓存中找到」，请以服务端 `ref_msg.title` 或当前上下文为准，不要猜测原文。
