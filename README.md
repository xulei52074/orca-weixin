# WeChat ClawBot for Orca (`orca-weixin`)

> 直接在 [Orca](https://orca.stably.ai) 右侧栏图形化连接 **微信 ClawBot（官方腾讯 iLink 协议 `ilinkai.weixin.qq.com`）** 到本机所有 Orca Bot —— 无需云端中转服务器，无需配置 OpenClaw 模型，零第三方运行时依赖，纯本地直连。

[中文文档](#中文指南) | [English Documentation](#english-guide) | [本次更新](#本次更新feathardening-分支)

**可靠收件与主备接管（默认关闭）**　参见[分阶段配置、授权和回滚](docs/reliable/README.md)。启用后由桥接统一发微信，Home 串行处理。需要备用时先领取再执行。测试请运行 `node scripts/check-reliable.mjs`，避免面板检查加载个人绑定。

---

## 本次更新（feat/hardening 分支）

本仓库 fork 自 [Lukechu88/orca-weixin](https://github.com/Lukechu88/orca-weixin)，`feat/hardening` 分支在 v1.0.2（上游基线 `38f9806`）基础上新增/增强了以下功能（提交范围 `38f9806..9a1a23e`，对应打包文件 `orca-weixin-1.0.2-feat-hardening-9a1a23e.zip`；上游原版安装方式仍适用于 `main`/上游仓库）：

### 可靠性与状态持久化
- **入站持久去重**：已处理 `message_id` 落盘 `seen-ids.json`（`0600`，最多 500 条，损坏不静默覆盖），重启不重复派发。
- **连发消息合并**：主人连续发送的文本/图片/文件/视频按静默窗口合并为一条 Orca 投递（`coalesceWindowMs`，默认 2000ms，设 0 关闭）；`/agents`、`/use`、`@bot` 等指令立即生效。
- **发送幂等与审计**：`send-ledger.json` 按 key 复用稳定 `client_id`，`send-audit.jsonl` 记录结果（不记录正文/token）；`context_token` 失效时按腾讯语义同 `client_id` 无 token 兜底重试一次；CLI 与桥接共用同一套语义。
- **媒体下载容错**：指数退避 + HTTP Range 断点续传 + `Content-Range`/`Content-Length` 完整性校验；失败附件逐一明确列出，不静默丢失。
- **引用消息本地缓存**：`quote-cache.json`（30 天/1 万条，缺失 `ref_msg` 正文时还原引用文本/附件路径）；支持 `quoteCacheDirs` 合并 outbox 的引用缓存。
- **告警闭环**：长轮询连续失败达到 `pollFailureAlertMs`（默认 10 分钟）提醒一次，恢复后再报平安；`-14` 登录过期仅持久提醒一次，恢复/重新扫码后清除。
- **长任务超时与 `/stop`**：未回复请求超过 `longTaskNoticeMs`（默认 10 分钟）发一次超时提醒；微信回复 `/stop` 停止当前活跃会话任务并结束本轮。
- **发送后状态 best-effort 落盘**、`--req` 幂等兜底、发送终端 `terminalHandle` 自愈。

### 路由、并发与隔离
- **可选持久化聊天调度器**（`config.json` 的 `dispatcher.enabled`，默认关闭）：固定主会话接收普通消息，独立只读查询可发 `/p 问题` 走专用槽；回信带任务号和问题摘要；默认高负载暂停新派发。
- **iLink 出口冷却与负载采样**：`ilink-cooldown.json` 由 dispatcher 与 CLI 共享；有界负载采样器验证高负载保护；B 方案默认关闭、暂缓灰度。
- **Home Chat 轻量路由规则**：新增 `docs/wechat-home/README.md` 与 `SKILL.md` 配置模板（不自动安装）；A 方案已启用，A/B 两套入口不叠加。
- **隔离验收与修复**：`docs/verification/wechat-20261220.md/.jsonl` 记录两轮 7 项契约、关闭会话重建、默认 Home 回退、发送方标题前缀修复、过滤主人已撤回问题提示；未使用真实微信凭据/游标。

### CLI、运维与升级
- **运维 CLI**：`bin/orca-weixin.mjs` 支持 `health`、`stats`、`preflight`、`prune-media`、`watchdog`，以及 `send --key` 幂等、`--text-file`/`--file` 附件发送。
- **新增状态文件**（`~/.orca-weixin/`，`0700` 目录、`0600` 文件，原子写）：`seen-ids.json`、`send-ledger.json`、`send-audit.jsonl`、`quote-cache.json`、`poll-state.json`、`alert-state.json`、`ilink-cooldown.json`。
- **同绑定原地升级与排空**：普通停止/升级保留绑定凭据、接收游标与 `pending-reqs.json`；`Drain & Stop for Upgrade` 排空后升级自动续传。
- **新增/更新文档**：`docs/wechat-dispatcher.md`、`docs/wechat-home/`、`docs/verification/wechat-20261220.{md,jsonl}`；中文/English README 同步。

> 分支说明：以上更新在 `feat/hardening` 分支；`main` 保持上游基线。安装可通过 `feat/hardening` 分支源码或对应打包 zip（插件 ID 仍为 `weixin-clawbot`）。

---

## 中文指南

### ✨ 核心特性

- **图形化扫码绑定**：在 Orca 右侧栏打开 **WeChat ClawBot** 面板，一键生成内联二维码（纯本地生成 PNG/SVG/字符码，零外部图片请求泄漏），实时显示扫码状态（`等待微信扫码` → `已扫码，请在手机点确认` → `已连接`），原生支持微信 `need_verifycode` 配对数字验证码与 IDC 节点自动切换（`scaned_but_redirect`）。
- **双路由模式自由切换**：
  1. **统一入口模式（Unified Entry Bot，调度器关闭时）**：所有微信消息统一汇总到所选入口 Bot（如 `WeChat-Bot` / `ClawBot`）的主窗口，在微信中发 `@codex` / `@grok` / `@antigravity` 时由入口 Bot 转发并展示回答卡片，100% 微信对话尽收一窗。
  2. **直达各 Bot 子会话模式（Direct Multi-Bot Sub-chats）**：直接把消息投递到各目标 Bot 的「微信 ClawBot」专属子会话，由后台桥接器自动回传结果。
- **微信内置路由指令**：
  - `/agents` 或 `/bots`：列出本机已安装的 Orca Bot 及当前默认回答 Bot
  - `/use <bot>` 或 `/agent <bot>`：切换默认回答 Bot（如 `/use codex`、`/use grok`）
  - `@<bot> <内容>`：单条消息临时指定某个 Bot 回答（支持别名如 `@ag`、`@gpt`、`@clawbot`）
- **完整官方 iLink 协议能力**：
  - 无损 uint64 JSON 解析（精确保留 `message_id` / `msg_id` / `svr_id`，避免 JS 浮点数精度丢失）
  - 35s 长轮询 `getupdates`、`get_updates_buf` 断点续传、`-14` 登录过期持久化一次性提醒
  - 自动「正在输入中」状态保持与回复后取消（`getconfig` + `sendtyping`）
  - 长文本智能分段发送、引用消息（`ref_msg`）与语音转文字（`voice_item.text`）提取
  - AES-128-ECB CDN 加密媒体双向传输（图片、视频、文件附件）
- **生产级可靠性加固**：
  - **入站持久去重**：已处理的 `message_id` 原子落盘到 `seen-ids.json`（`0600`，上限 500 条），重启后不重复派发；损坏文件绝不静默覆盖。
  - **连发消息合并**：主人连续发送的多条文本/图片/文件/视频在静默窗口（默认 2 秒，`config.json` 可配 `coalesceWindowMs`）内合并为一条 Orca 投递，引用与附件路径完整保留；`/agents`、`/use`、`@bot` 路由指令仍立即生效；等待窗口内保持「正在输入」。
  - **媒体下载容错**：指数退避重试 + HTTP Range 断点续传 + `Content-Range`/`Content-Length` 完整性校验；最终失败时在投递给 Orca 的提示中逐一列出失败附件，绝不静默丢失。
  - **告警闭环**：长轮询连续失败达到阈值（默认 10 分钟，可配 `pollFailureAlertMs`）时通知一次并写入活动/错误日志，恢复后再报一次平安；`-14` 只提醒一次并持久化标记，恢复/重新扫码后自动清除。
  - **发送幂等与审计**：持久化 send intent（`send-ledger.json`，key → 稳定 `client_id`），同 key 重试复用同一 `client_id`；所有发送结果写入 `send-audit.jsonl`（成功 / 失败 / refused，绝不记录正文或 token）；主动推送在 `context_token` 失效时按腾讯语义用同一 `client_id` 无 token 兜底重试一次；CLI 与桥接共用同一套语义。
  - **引用消息本地缓存**：缓存入站消息、机器人回显与出站消息的 id → 文本/附件本地路径（30 天 / 1 万条），服务端 `ref_msg` 缺正文时自动还原引用原文。
  - **长任务超时提醒与 `/stop`**：未回复的微信请求超过 `config.json` 的 `longTaskNoticeMs`（默认 10 分钟）时，向主人微信发一次超时提醒；回复 `/stop` 会让当前活跃会话立即停止任务并结束本轮。可在 `quoteCacheDirs` 中配置额外状态目录（如 outbox 的 `bridge-state`）以合并其 `quote-cache.json`，主动推送消息被引用时也能还原原文。
- **独立 CLI 助手 + Agent Skill**：内置零依赖 `bin/orca-weixin.mjs` 与 `skills/orca-weixin/SKILL.md`，Orca Bot 可随时向主人微信推送图片、PDF、压缩包或进度消息。
- **隐私与安全模型**：
  - 本地直连腾讯官方 `https://ilinkai.weixin.qq.com`，**零第三方中转服务器**
  - 严格锁定 `allowFrom` 为扫码绑定时的微信主人 `ilink_user_id`，自动拒收其他陌生账号消息
  - 本地凭据目录 `~/.orca-weixin/` 强制 `0700` 权限，凭据文件强制 `0600` 权限

### 微信并发窗口（本地实验，默认关闭）

- [A · Home Chat 轻量路由规则与启用步骤](docs/wechat-home/README.md) 沿用原插件。老许在主会话回答短问，及时转交长任务。提供可复制的 [SKILL.md](docs/wechat-home/SKILL.md)。
- [B · fork 调度器配置、恢复与验收](docs/wechat-dispatcher.md) 通过 `config.json` 的 `dispatcher.enabled` 选择启用。普通消息走固定主会话，独立查询可发 `/p 今天星期几？` 走只读槽。微信回信带任务号和问题摘要。两套入口请勿叠加。
- [2026-12-20 隔离联调](docs/verification/wechat-20261220.md) 两轮合计 7 项契约通过。据协调人确认，A 已启用，真机验收待补。B 默认高负载暂停和本地 [iLink 限流退避](docs/wechat-dispatcher.md#ilink-消息出口冷却本地-fork) 已验证，正常放行和真实微信出口仍需复核，暂缓灰度。

### 🔌 发送方终端与回复读取（默认单通道）

以下自动创建终端和全机邮箱规则仅适用于旧路由。B 只使用已有 sender 并按该 sender 读取回信。

`orca orchestration send` 必须知道「谁在发」——它要求一个在线 Orca 终端的 handle，而插件 worker 进程本身没有终端身份（直接调用会得到 `no_active_sender_terminal`）。插件按以下顺序解析发送方，并把最终 handle 记在 `~/.orca-weixin/config.json` 的 `terminalHandle`：

1. `ORCA_TERMINAL_HANDLE` 环境变量（在 Orca 终端里运行时自动存在）
2. `config.json` 里的 `terminalHandle`
3. 标题含 `wechat` / `weixin` / `claw` / `bridge` 的在线终端
4. 以上都没有时，插件自动 `orca terminal create` 一个名为 **WeChat Bridge** 的后台终端（`while :; do sleep 3600; done` + `--keep-open`）并写回配置（60 秒限流，不会每来一条消息就开一个 tab）

机器人回复的读取**不依赖**这个 handle：回复转发轮询用 `orca orchestration inbox --json --full`，再按插件自己发出的 `requestId` 精确匹配，所以发送终端之后被关掉也不会丢回答。

### 🧯 投递失败排查

微信里看到 `⚠️ 投递失败` 时，先看 `~/.orca-weixin/errors.log`（插件自动写入，512KB 轮转、保留末 200KB），其中只保留时间、错误类别及安全错误码，避免保存参数、正文和令牌。

| 报错关键字 | 含义 | 处理 |
|---|---|---|
| `no_active_sender_terminal` | 插件进程拿不到终端身份 | 删掉 `config.json` 里的 `terminalHandle` 让插件自动重建，或手动填一个在线终端 handle |
| `terminal_not_found` | 目标终端/pane 已关闭 | 在 Orca 里打开该 Bot 的 Home Chat 保持活跃 |
| `No bot named` / `bot_not_found` | 配置里的 Bot 名不存在 | 面板里改「入口 Bot / 默认回答 Bot」，或用 `/bots` 在微信里查当前列表 |
| `ENOENT` | 找不到 `orca` 可执行文件 | 确认 Orca 安装在 `/Applications/Orca.app` |

手动复现一次投递（把 handle 换成 `orca terminal list --json` 里的在线终端）：

```bash
orca orchestration send --from term_xxxx --to bot:你的Bot名 --type question \
  --subject "手动测试" --body-file /tmp/t.txt --json
```

### 🔄 同绑定原地升级与排空（Safe Same-Binding Upgrade）

所有绑定凭据、接收游标和待回传请求都保存在 `~/.orca-weixin/`，且普通停止/升级不会清空它们：
- `account.json`：iLink 绑定凭据（仅执行 **退出绑定 / logout** 时才清除）
- `sync-buf.json`：`get_updates_buf` 接收游标（在每批微信消息投递完成后原子落盘）
- `pending-reqs.json`：尚未回传给微信的请求队列（`0600` 权限，24h 有效期；停止监听时不清空，重启/升级后自动恢复并继续转发）
- `seen-ids.json`：持久去重的 `message_id` 列表（`0600`，原子写，最多保留 500 条）
- `send-ledger.json`：发送幂等账本（key → `client_id` / `intent` / `sent`，`0600`，原子写，损坏时 fail-closed）
- `ilink-cooldown.json`：按账号共享的消息出口限流截止时间。CLI 和插件请使用同一状态目录及同版本的 `src/ilink-limit.mjs`。
- `send-audit.jsonl`：发送审计日志（只含方向、时间、id 与结果，不含正文与 token；保留最近 1000 行）
- `quote-cache.json`：引用消息本地缓存（30 天 / 1 万条上限，损坏时改名为 `.corrupt-*` 保留现场）
- `poll-state.json` / `alert-state.json`：轮询健康与告警状态（供 `health` / `watchdog` 与恢复通知使用）
- `config.json` 新增可选配置（均有默认值，兼容旧配置）：`coalesceWindowMs`（默认 `2000` 毫秒；设为 `0` 可关闭合并）、`pollFailureAlertMs`（默认 `600000` 毫秒）

推荐升级步骤：
1. 在 Orca 命令面板运行 **`WeChat ClawBot: Drain & Stop for Upgrade`**（或点击面板里的 **停止**）：插件会先停止拉取新的微信消息、等待当前批次投递与游标落盘、再对 `orchestration inbox` 做排空转发并等待两个后台循环完全退出。
2. 如需检查或导出尚未完成的待回传请求，执行：
   ```bash
   node <pluginDir>/bin/orca-weixin.mjs pending
   ```
3. 升级/重装插件并重新启动监听，原有的绑定、接收游标及未完成的 `pending-reqs.json` 会自动无缝续传。

### 📦 一行命令安装

```bash
orca plugin install https://github.com/Lukechu88/orca-weixin --approve
```

> **关于 Plugin ID 说明**：Orca 保留了 `orca-` 前缀用于官方目录，因此本插件在 GitHub 仓库 `Lukechu88/orca-weixin` 中使用 `"id": "weixin-clawbot"`，安装后的插件标识为 **`lukechu88.weixin-clawbot`**，显示名称为 **WeChat ClawBot**。

### 🚀 快速开始

1. 在 Orca 右侧活动栏点击 **WeChat ClawBot** 图标打开面板（或通过命令面板执行 `WeChat ClawBot: Show Bridge Status`）。
2. 点击 **「生成微信扫码二维码」**，用手机微信扫码并在手机上点击确认。
   - 若微信提示配对数字，直接在面板出现的验证码输入框中输入数字并提交即可。
3. 绑定成功后会自动启动本地监听；你可以随时在面板顶部一键 **停止 / 启动 / 重启** 或 **退出绑定**。
4. 在 **Bot 路由配置** 卡片中选择路由模式（统一入口 / 直达子会话）以及你的入口 Bot、默认回答 Bot。
5. 打开手机微信直接发消息，或试试 `/agents`、`/use codex`、`@grok 帮我总结今天的新闻`！

### 📎 让 Orca Bot 主动向微信发送图片/文件

插件内置了独立的零依赖命令行工具 `bin/orca-weixin.mjs`（与面板共享 `~/.orca-weixin/` 凭据）：

```bash
# 发送文本文件 + 图片/PDF 附件（--key 为幂等键，重试复用同一 client_id，防重复发送）
node <pluginDir>/bin/orca-weixin.mjs send --text-file /tmp/reply.txt --file /path/to/chart.png --file /path/to/report.pdf --key reply-001

# 查看当前绑定状态
node <pluginDir>/bin/orca-weixin.mjs status

# 运维命令
node <pluginDir>/bin/orca-weixin.mjs health [--offline]           # 认证/队列/最近轮询自检；exit 0 正常 / 1 警告 / 2 异常
node <pluginDir>/bin/orca-weixin.mjs stats                        # 本地状态快照（JSON：今日收发、账本、引用缓存、媒体占用、轮询）
node <pluginDir>/bin/orca-weixin.mjs preflight [--offline]        # 登录前环境检查（Node 版本、状态目录可写、网络可达）
node <pluginDir>/bin/orca-weixin.mjs prune-media [--max-age-days 30] [--max-bytes 524288000] [--dry-run]
node <pluginDir>/bin/orca-weixin.mjs watchdog [--max-age-mins 30] # 监听心跳看门狗（0 新鲜/恢复/禁用，1 过期，可用状态目录 watchdog-off 暂停）
```

配套的 Agent 技能文档位于 [`skills/orca-weixin/SKILL.md`](skills/orca-weixin/SKILL.md)。

---

## English Guide

### ✨ Features

- **Native Orca Sidebar GUI (`worker-panel`)**: Built with Orca's native TSX Components panel (supports both light & dark themes automatically) + an out-of-process TypeScript worker with **zero npm runtime dependencies**.
- **Inline Local QR Login**: Generates scannable QR codes locally (pure TypeScript ISO/IEC 18004 encoder producing PNG, SVG, and Unicode fallback — zero external image leaks), displays live scan progress (`Waiting` → `Scanned` → `Connected`), handles IDC redirects (`scaned_but_redirect`), and prompts inline for `need_verifycode` pairing digits.
- **Two Flexible Bot Routing Modes**:
  1. **Unified Entry Bot**: Funnels 100% of WeChat traffic into one chosen Entry Bot's Home Chat (e.g. `WeChat-Bot` / `ClawBot`) and forwards `@codex` / `@grok` / `@antigravity` from there so every WeChat conversation stays visible in one place.
  2. **Direct Multi-Bot Sub-chats**: Routes messages directly to each target bot's dedicated `"微信 ClawBot"` sub-chat.
- **Built-in WeChat Chat Commands**:
  - `/agents` or `/bots` — list local Orca bots and current default
  - `/use <bot>` or `/agent <bot>` — switch the default reply bot
  - `@<bot> <message>` — one-shot routing to a specific bot
- **Full Official Tencent iLink Protocol**:
  - Lossless uint64 JSON parsing (`message_id`, `msg_id`, `svr_id`)
  - 35s long-poll `getupdates` with persisted `get_updates_buf` and persisted one-shot `-14` expiry reminder
  - Typing indicator keep-alive (`getconfig` + `sendtyping` `TYPING` / `CANCEL`)
  - Automatic chunking for long replies, quoted message (`ref_msg`) & voice STT (`voice_item.text`) extraction
  - AES-128-ECB CDN upload & download for images, videos, and files
- **Production Hardening**:
  - **Persistent inbound dedupe**: delivered `message_id`s are atomically persisted to `seen-ids.json` (`0600`, 500-entry cap, corrupt files never overwritten) so restarts cannot double-dispatch.
  - **Burst coalescing**: messages the owner sends in quick succession (text/image/file/video mixed) are merged into one Orca dispatch after a quiet window (default 2s, configurable via `config.json` `coalesceWindowMs`); `/agents`, `/use`, and `@bot` routing directives still take effect immediately, and the typing indicator stays alive during the wait.
  - **Resilient media downloads**: exponential backoff retry + HTTP Range resume + `Content-Range`/`Content-Length` integrity checks; when a download finally fails, the attachment is explicitly listed in the Orca prompt instead of being dropped silently.
  - **Closed-loop alerting**: continuous poll failures alert once after the threshold (default 10 minutes, configurable via `pollFailureAlertMs`) with activity/error log entries, then send one recovery notice; `-14` expiry notifies once with a persisted marker that clears on recovery/re-login.
  - **Idempotent sends + audit**: a persistent send ledger (`send-ledger.json`, key → stable `client_id`) makes retries of the same key reuse one `client_id`; every send result is audited in `send-audit.jsonl` (ok / failed / refused, never message bodies or tokens); proactive pushes retry once without `context_token` using the same `client_id`; the CLI and bridge share the same semantics.
  - **Local quote cache**: caches inbound, echoed bot, and outbound message ids → text/local media paths (30 days / 10k entries) so `ref_msg` without body text can be restored locally.
- **Security First**:
  - Connects directly from your machine to `https://ilinkai.weixin.qq.com` — **no cloud relay, no third-party proxy**
  - Strictly locks `allowFrom` to the `ilink_user_id` that scanned the QR code
  - Stores credentials locally under `~/.orca-weixin/` with `0700` directory and `0600` file permissions

### 📦 Install

```bash
orca plugin install https://github.com/Lukechu88/orca-weixin --approve
```

> **Plugin Identity Note**: Orca reserves plugin IDs starting with `orca-` for its official catalog. This repository (`Lukechu88/orca-weixin`) therefore uses `"id": "weixin-clawbot"` in `orca-plugin.json`, installing cleanly as **`lukechu88.weixin-clawbot`** (`WeChat ClawBot`).

### 🚀 Quick Start

1. Open the **WeChat ClawBot** panel in Orca's right sidebar.
2. Click **Generate QR Code (生成微信扫码二维码)** and scan it with WeChat on your phone (enter pairing digits inline if prompted).
3. Pick your routing mode (**Unified Entry Bot** or **Direct Sub-chats**) and select your Entry / Default bots.
4. Message your ClawBot from WeChat — use `@codex`, `@grok`, `/use <bot>`, or `/agents` anytime!

### 🛠️ Development & Verification

```bash
node scripts/check-reliable.mjs
```

The wrapper runs validation, tests and panel checks with a disposable home and a loopback fixture. See the [opt-in reliable inbox runbook](docs/reliable/README.md) before enabling fallback.

### 🧰 Operations CLI

```bash
node <pluginDir>/bin/orca-weixin.mjs send --text "..." --key <idempotency-key>
node <pluginDir>/bin/orca-weixin.mjs health [--offline]          # exit 0 ok / 1 warnings / 2 problems
node <pluginDir>/bin/orca-weixin.mjs stats                       # offline JSON snapshot
node <pluginDir>/bin/orca-weixin.mjs preflight [--offline]
node <pluginDir>/bin/orca-weixin.mjs prune-media [--max-age-days 30] [--max-bytes 524288000] [--dry-run]
node <pluginDir>/bin/orca-weixin.mjs watchdog [--max-age-mins 30]
```

New state files under `~/.orca-weixin/` (`0700` dir, `0600` files, atomic tmp+rename):
`seen-ids.json`, `send-ledger.json`, `send-audit.jsonl`, `quote-cache.json`, `poll-state.json`, `alert-state.json`.
Optional `config.json` fields with defaults: `coalesceWindowMs` (2000 ms, `0` disables coalescing) and `pollFailureAlertMs` (600000 ms).

### 📄 License

MIT © [Lukechu88](https://github.com/Lukechu88)
