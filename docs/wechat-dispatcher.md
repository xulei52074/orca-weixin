# B · 微信并发调度器

适用于本地 fork 的 unified 模式。未配置时 `dispatcher.enabled` 默认为 `false`。本次交付不加载开发插件、不改 Bot 设置、不重启线上服务、不发送真实微信。A 的 [Home 规则](wechat-home/README.md) 可独立部署，不要与 B 同时路由。

## 启用与使用

1. 老许复核后先做下方七项隔离联调。使用独立目录，例如 `ORCA_WEIXIN_STATE_DIR=/tmp/wx-stage`，确认目录私有且空白。不得复用线上账号、游标和 sender。测试端注入模拟 iLink 或本机回环出口，禁用自动启动。一个绑定只能有一个长轮询监听器。
2. 排空旧请求，停止监听。确认有已授权且在线的桥接 sender，可由 `ORCA_TERMINAL_HANDLE`、`terminalHandle` 或在线桥接终端标题识别。B 不会自行创建终端。核对默认 Bot 和入口。把下面字段合并进状态目录下已有的 `config.json`，保留其他设置，文件权限 0600。面板仍同步原四个字段，`dispatcher` 仅由本地配置管理，重启监听时读取。

```json
{
  "routingMode": "unified",
  "dispatcher": {
    "enabled": true,
    "ownerUserId": "<独立核实的雷哥完整微信 ID>",
    "timeoutMs": 1800000
  }
}
```

3. 启动监听。绑定的 `ownerUserId` 为空时两种模式均拒绝启动，不能用第一条消息认主。B 还要求配置 ID 与绑定完全相同。绑定变化、队列损坏应停机检查，不要清空文件试错。
4. 普通问题、追问、写操作、代码、记忆、带附件或含糊请求走主槽 0。独立只读问题以 `/p `、`/read ` 或 `只读 ` 开头，且未命中写入或追问等保守过滤条件时走槽 1。两槽各自串行，可同时各跑一个任务。测试快慢并行时发一条普通问题和一条 `/p` 问题。同类任务排队。只读提示明确禁止写工具、文件、记忆及委派，模型仍持有原工具权限，不能当作系统级权限隔离。定时任务和桌面会话不受该队列控制，写入前仍须核实冲突和审批。
5. 本地解析 `@bot` 和 `/use` 后直接发给目标 Bot，不经 Home 二次转交。`/agents`、`/use` 本地处理。`@bot` 与独立只读问题单独成批，普通消息按原静默窗口（默认两秒）合并，派发会有轮询延迟。按目标 Bot 和槽位复用固定聊天，标题形如 `[WX-Slot-0] <短标识>`。主槽保留主话题，无法共享只读槽或 Home 的历史。跨槽追问请引用原文并带必要背景。窗口关闭、超时或历史映射淘汰后新建，避免手工改名和占用。

## 状态、恢复与暂停

| Neon 项 | 实现与核实方式 |
| --- | --- |
| H1、M1 | 主槽固定，不做空闲轮转。只读须显式声明，提示禁止写入。重代码提示隔离 worktree，保留人工审批。 |
| H2、H6 | 零新增依赖。先校验来源和去重，按 msgId 持久化含合并截止时间的批次，再提交 seen-ids 和 sync-buf。队列写失败不推游标。队列用 `dispatch-queue.lock` 加版本检查、临时文件和原子重命名。 |
| H3 | B 的列表、投递和回信均用异步 execFile。先落盘 `dispatching`、UUID、原目标、chat 参数、sender，再带 `--retry-request` 投递。不确定或重启后用 `request-show` 查证，completed 才用同 UUID 和原参数重放。pending 等待，absent 不代表未执行，保留查证。收据缺 chatId 时按唯一标题反查，复用前探活。 |
| H4 | 只轮询原 sender 的 `inbox --terminal`，每次最多 500 行，匹配 requestId 或 thread_id 和 Bot。错误进脱敏日志。typing 以活跃任务数控制。插件和 CLI 共用 `reply-state.lock` 更新 pending 和 delivered。旧单通道仍用原全机邮箱匹配。 |
| H5 | 只取首条有效最终回复。正常不发进度，回复如 `【#3 /p 天气】`。CLI 兜底仅允许相同 owner 的 `send --req <原请求> --text-file <原文>`，不另加 key 或附件。双方使用队列保存的相同前缀、整条回信锁与 `reply:<请求号>` 账本，3600 字分片键一致。多任务共享最新 context_token，仍有 iLink 额度及限流风险。 |
| M2 | 软超时从首次投递计时，默认 30 分钟，允许 1–86400000 毫秒。最多发一次短提示，单独使用 timeout 键；不将原请求记为已交付。标脏旧 chat 并进入 `late_watch`，24 小时内迟到结果以 `【#N 迟到回复】` 发一次。超时不会杀死远端任务，脏窗口永不直接复用。 |
| M3 | 最多两槽，排队上限 10，每批最多 32 条，满时保留游标退避。负载一分钟均值超过可用逻辑 CPU 数两倍或磁盘可用不足 512 MiB 时暂停。连续 429、quota 或 rate-limit 按 1、2、4 分钟递增冷却，最长 64 分钟。其他投递错误退避 15 秒。无余额探针，不以 macOS 空闲内存判断。 |
| M4、M5 | 私有状态目录 0700。队列、提示临时文件及日志 0600。队列含原文、微信 ID、附件路径、槽位、期限、chatId、orcaRetryReqId、requestId 和未交付回复，历史保留最近 50 个已结束且无保护锁的任务。错误日志不记原始 argv、stderr、正文或 token，发送审计保留收件人、client_id 及结果。账号、活动记录、附件和引用缓存也含敏感信息，禁止直接外发。独立模块为 `src/dispatcher.ts`。 |

- 用 **Show Bridge Status** 或 `node bin/orca-weixin.mjs stats`、`pending`、`health --offline` 查看积压、活跃、延迟和暂停原因。必要时在状态目录创建空文件 `dispatcher-paused`，暂停新派发，仍接收入队并查证、回传。移除文件恢复。不要修改运行中的队列或手工删除锁。
- **排空判断**　`pending.count=0` 只表示没有等待 Orca 回信的请求。高负载下可能同时出现 `dispatcher.queued=2` 和 `queue: nothing pending`。排空还要检查 queued、active、late、outbox、held、暂停原因和当前处理中的入站批次。停止监听会保留排队记录，不能依靠 drain 自动完成未派发任务。
- **限流边界**　上表 M3 的 1–64 分钟冷却针对 Orca CLI 派发错误。iLink HTTP 429 和业务错误采用另外的重试逻辑，实际回环结果与灰度前检查见[出口与灰度验收](verification/wechat-20261220.md#b-出口与灰度验收)。
- 未决写任务超时后仍保留写保护，避免双写。迟到结果可解除；若确认原任务已结束且不会再写，可停监听，将 `dispatcher.releaseTaskId` 设为该任务的数字编号，启动核实后移除此项。不得凭超时判断可以重发。微信发送失败保留结果，复用原账本退避重试，最长间隔 5 分钟。
- 回退前停止发新请求，核实排队、活跃、待发、迟到监听和写保护均清零。执行 **Drain & Stop**，把 `dispatcher.enabled` 改为 `false`，保持 unified，再启动监听。普通消息回到 Home，未派发的排队任务冻结到再次开启。已派发的只读任务和迟到回信继续监听，不启动新并发任务。写任务仍在执行或存在未解除写保护时拒绝回退，先恢复核实，不能用退出绑定清空队列。仅断开监听或升级会保留状态，退出绑定会清除队列。

## 真实隔离联调

**2026-12-20 两轮合计 7 项隔离契约通过。** 详见[隔离联调报告](verification/wechat-20261220.md)和[脱敏记录](verification/wechat-20261220.jsonl)。第 4、7 项已在独立 Bot 补验。补验时机器负载高于默认门槛，测试接口放行了负载检查。B 灰度前须在正常负载下复核默认保护，未进行生产验收。

- [x] 1. 核对真实 `--chat new --type question --json` 回执的 messageId、chatId 路径，缺失时验证标题反查。
- [x] 2. 在同一 dsh Bot 的隔离子窗口发两个约 15 秒的独立只读问题，记录起止时间、重叠区间、会话数、CPU、磁盘、通知和额度错误。
- [x] 3. 逆序回复，确认 `inbox --terminal <senderHandle> --json --full` 同时收齐两条 botAnswer，核对 from 和请求键。
- [x] 4. 用换新 Home 产生的真实 closed ID 验证重建，并确认不复用仍开放的 dirty ID。
- [x] 5. 模拟投递后 CLI 响应丢失，验证 UUID 首发、request-show 状态与 completed 重放只产生一次模型执行。
- [x] 6. 在一个 running 和一个 queued 时重启隔离 Worker，核实恢复、CLI --req 与 inbox 交叉、拆片和去重。
- [x] 7. 排空后关闭开关，验证单通道、原前缀、无残留锁或脏队列干扰。真实微信和线上替换另行授权。
