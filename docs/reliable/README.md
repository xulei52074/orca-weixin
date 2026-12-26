# 微信可靠收件、Home 与备用执行者

此功能默认关闭。适用于同机同一受信任系统用户、一个已绑定微信主人、一个现有 DSH Home、一个监听器。保留旧模式的行为。可靠模式下，编号、回执、终答与查单都由桥接负责，不为每条微信新建 Bot 或守护进程。

## 先在隔离环境复现

从插件检出目录执行以下命令。需要本机 Orca CLI 和 Node 22，运行时无需安装 npm 包。

```sh
node scripts/check-reliable.mjs
node --check bin/orca-weixin.mjs
node --check scripts/network-read.mjs
```

第一条命令依次运行插件校验、全部测试和面板渲染。脚本使用新的 HOME、TMPDIR、状态目录和面板假绑定。面板检查器可能为每个场景挂载 worker，禁止在默认绑定上直接做面板检查。分支中的 worker 还会在发现检查器标志时跳过激活。测试通过后核对末行的隔离断言。

- `src/reliable-inbox.test.ts` 走真实桥接和本地文件，模拟 iLink 与 Orca。验证游标顺序、重启、普通进度、终答标记、查单、历史裁剪和回退保护。
- `src/provider-router.test.ts` 启动实际 Node CLI，竞争取件并杀掉临时模拟 DSH。另有子进程假 Orca CLI，覆盖独立 sender、Codex 无额度、备用交卷、核对派发号、断网重试。45/60 秒和恢复退避用持久时间戳推进，5 秒回执与 8 秒网络超时用真实计时。
- 预上线需另获授权，使用独立测试账号和现有隔离 Home，核对真实 DSH 环境身份、专用终端和两个 provider 的收据。不能依据模拟收据直接启用。不得借用活跃任务、手改 Orca 数据库或读取其他工作区的邮箱。

## 从关闭到灰度

先保存原插件版本、已核验的 Home 设置和私有状态快照。状态目录由 `ORCA_WEIXIN_STATE_DIR` 指定，目录 0700，文件 0600。按 [bridge.example.json](bridge.example.json) **合并**到原 config.json，不要覆盖绑定或其他设置。先排空旧 pending 与调度队列，再停止监听修改配置。确保面板同步的入口、unified 和 autoStart 与配置一致。停用和可靠模式冲突的旧转派、直发规则。

| 设置 | 缺省及约束 |
| --- | --- |
| routingMode / entryBot | 仅 unified，固定已有入口，另核对其实际使用 DSH Home |
| terminalHandle / dispatcher.senderIncarnationId | 从已核实的专用空闲 shell 取得 handle 和 incarnationId，标题严格为 WeChat Bridge，工作区不得含终端 Agent |
| dispatcher.enabled / reliableInbox | 均默认 false。两者均为 true 时启用可靠收件，ownerUserId 必须与绑定一致 |
| claimMode / homeSessionId | 默认关闭。启用须绑定 Home 进程实际的 ORCA_AGENT_SESSION_ID 原值，不带地址前缀。不要根据 bot 名或 chat 标题推算 |
| fallbackAgents | 默认空。可按序增加 codex，再加 antigravity |
| fallbackWorktree | 生产必须使用一个已授权、独立、现有的本地 Git worktree 根目录绝对路径。Codex 和 Antigravity 按顺序共用这一目录，每单收件时冻结，不得中途换目录。不能使用 bot 的 folder 工作区。工作区内不得放置无关数据 |
| fallbackScope | 默认 read-only。authorized 还需主人逐单明确授权备用。收件时冻结可选执行者与工作区，派发和取件时复核当前权限 |
| recoverHome / backlogKeepAlive | 均默认 false。恢复要求 claimMode，保活还要求 recoverHome |
| timeoutMs | 领取后的等待上限，默认 1800000，范围 1 到 86400000 毫秒。超时转待核实 |

1. 只开可靠收件。发普通消息、慢问题和 `/状态 128`。每条独立编号，不合并、不并行。Home 必须通过原消息回复，首行是桥接给出的 `WX_FINAL <requestId>`，下一行开始为答案。普通 status 只更新进度。该阶段直接将问题发给 Home，投递状态不明时停在待核实。
2. 排空后开 claimMode，先保留空备用列表。核验原生 Home 能按提示领取、交卷。确认真实 sender 能在隔离工作区独立发起 worker-start，核对 worker-show、run 邮箱、worker_done、dispatchId、任务号和执行身份。任何身份或协议字段不匹配都先停在此阶段，禁止放宽校验。
3. 只读灰度时设置 `"fallbackAgents": ["codex", "antigravity"]`。主人以 `只读 天气如何`、`/read ...`、`/p ...` 明确允许本条纯文本使用备用。沿用原只读过滤，涉及写入、代码、跟进等保守拒绝。普通消息、引用、附件及下载失败内容不进备用。未授权时 Home 故障会明确告知未执行。
4. 最后单独审批 `"fallbackScope": "authorized"`。只有以 `/授权备用 ` 开头的单条纯文本才增加对应授权。它只允许备用处理这条消息。具体操作仍需原审批，高风险或缺少权限时停止并说明。只读前缀和模型提示无法提供操作系统级沙箱，不能把任意外部输入当成可信授权。
5. 验证单 Home 工具隔离后再分开启用恢复探针和积压保活。每阶段检查单号、执行方、去重、限流、排队、失败与待核实数。真实微信、真实 provider 和业务验收需独立记录。

## 每一单怎样结束

收件先持久化 `dispatch-queue.json`，再写 seen 和游标。沿用版本 1 和自增序号，已完成旧记录可读，损坏、旧在途或绑定不一致时拒绝启动。队列保留最近 50 条已交付历史及最近 1000 个入站 ID，未交付与待核实记录保留。非本地任务积压达 100 时暂停推进游标。查单返回问题摘要、执行方、进度和结果节选。可靠模式固定入口，`/stop`、`/agents` 和 `/use` 不会控制别的会话。

| 阶段 | 处理 |
| --- | --- |
| received | 桥接约每 200 毫秒检查一次，落盘 4.5 秒后仍无终答就尝试带号回执。目标 5 秒内发起，不计收件前媒体下载。离线、限流、磁盘或发送锁阻塞时无法保证微信到达时间 |
| dispatching | 每代一次 UUID 作为 Orca --retry-request。只发送取件说明。明确启动失败立即锁内核对，45 秒查 Home 元数据或 worker 状态，60 秒仍未领取且有明确投递证据才撤销后切换。回执未知只执行 request-show，不再次启动。无凭证或状态未知转 verify |
| started / fallback_started | 命令校验绑定、执行身份、编号、requestId、代次、一次性文件和授权。锁内原子写入所有权后才向该执行者的标准输出返回正文。旧凭据即使被还原也无效 |
| answered | Home 需当前所有者的 submit --complete。备用还需匹配任务号、派发号及发送方的成功 worker_done。仅由桥接发微信，CLI send 被禁用 |
| failed | 所有允许的执行者失败或未获授权，桥接发送明确原因 |
| verify | 已领取后失败、超时或执行未知，阻塞后续派发，禁止重投。仍可查单、接收原所有者有效交卷或人工结束 |

派发前检查专用终端和所在工作区的 Agent。每轮两次只读查询共用 8 秒预算，终端列表上限 500。CLI 超时或列表不完整时，队首保持原编号和代次，分别退避 0.5 秒、1.5 秒，最多检查三轮。重启保留次数和下次检查时间。列表截断可查日志 `senderListTruncated`。三轮仍无法核实就明确失败。完整列表中找不到绑定、身份不符或终端被占用时立即失败。检查重试不会重复投递或借用其他终端。回执失败的退避按 requestId 保存，切换代次不重置。

### 当前版本限制和跟进

- **P2-1**　Orca 1.4.322 的 `orca bot chats --bot <bot> --json` 返回的 Home 对象没有 `errorCode`。45 秒健康检查无法据此提前切换。若没有其他明确失败信号，已确认投递且仍未领取的请求等到 60 秒，在队列锁内撤销旧凭据后才允许获授权的备用执行者接手。期间保留原单，迟到的 Home 不能再领取，避免丢单和双跑。结果未知或已领取时按上表进入核实流程。后续 Orca 版本提供明确错误码后再验证提前切换。
- **P3 跟进**　每次 `/状态 <编号>` 查单也分配序号并占最近 50 条已交付历史的名额，频繁查单会挤出旧记录。首次 `worker-show` 瞬态失败把投递标为 `uncertain` 时，等待绑定的 `claim` 会提前拒绝，后续需评估如何在原领取窗口内安全等待。备用执行者须在 `fallbackWorktree` 根目录运行 `claim`，子目录会被拒绝。

### Home 回信和工作区核验

Orca 1.4.322 的 Home 回信可能带有 `from_handle=orca_session_id:<id>`。桥接对相关收件批次实时执行 `orca bot chats --bot <入口> --environment local --json`，要求返回同名 bot、列表完整且只有一个打开的 Home，明确 `closed=false` 和 `homeOf=owner`。会话 ID 必须完全相同，配置了 `homeSessionId` 时还须符合固定值。查询失败、归属不明或多个候选均拒绝。该格式还须同时匹配专用收件终端、`botAnswer.from`、`thread_id` 和原投递消息的 `payload.requestId`。直接回复仍需首行 `WX_FINAL <队列 requestId>` 和非空终答，领取模式仍需真实所有者提交。原有 `bot:<名称>` 和缺省来源沿用既有校验。

部署前核对 `orca worktree show --worktree path:<根目录> --json` 返回的 Git 工作区 ID 以 `::<真实根路径>` 结尾，并核对实际 worker 的工作区和派发归属。1.4.322 可以用路径查到 bot folder，但在该路径上启动 worker 可能报 `selector_not_found`，且 `folder:<id>` 不满足 Git 工作区绑定要求。遇到此情况停止派发。

**专用终端绑定 Run 后的直接终答和空探针**　1.4.322 中，专用终端首次启动 worker 可能创建 Run。此后 Home 的回复可能只在 `run:<id>` 邮箱，后续 worker 也会复用它。桥接优先查原终端。对已固定 `homeSessionId`、仍在期限内的直接回复请求，才按以下规则补查，每轮间隔至少 3 秒。

1. 同一绑定的未裁剪历史中必须只有一条符合条件的来源记录。它必须由同一终端及同一 incarnation 发起，备用已成功交卷并完成交付。即使队列标有创建标志，也必须用原启动 UUID 调 `request-show --full` 实时确认 `receipt.run.created=true`。旧记录无标志时同样要有这份原始创建凭证。仅复用 Run 的收据不能授权。
2. 在读 Run 邮箱前，核对专用终端仍空闲、`run-current` 和 `run-show` 指向相同的当前协调者和第一代绑定，`worker-show` 的派发、任务、原资源、执行身份及 Git 路径完全吻合。本单也须有匹配投递 UUID、消息 ID、专用发送方及完整原始投递内容的 send 收据。未确认时不打开该 Run 邮箱。
3. 仅接收该 Run 内唯一有效的本单终答，核对 Run、收件地址、原消息线程、当前唯一 Home 会话、bot 和 `WX_FINAL` 标记。提交前再次核对实时归属及锁内订单状态。过期、撤权、重复或不明确时拒绝。此路径不能为已切换到备用的 Home 恢复权限，领取模式仍由当前持有者 submit。

启用恢复后，空探针的 `WX_READY` 也可能只在 Run 邮箱出现。原终端未命中时，桥接按上面的同一套创建来源、当前协调者、原始投递和 Home 身份条件补查。还要求原备用已在本次探针发出前完成交付，原始探针正文、消息号、随机标记、Home 与终端绑定都匹配。锁内再次核对这是 12 秒内仍有效的同一个探针，且未暂停或关闭恢复。唯一有效回复只能清除恢复状态，不能领取、撤权、交卷或发送微信。首个创建 Run 的备用还在执行或没有交付成功时，不凭该记录补查，继续按原计划退避。

历史裁剪、旧记录不完整、Run 改绑、目录被移除或原始收据失效时，补查会关闭。不要手填 Run ID、扩大读取范围或把其他任务的终端当作桥接终端。若专用终端无法收到回信，按待核实流程处理。

桥接使用 `ack:<requestId>`、`reply:<requestId>`、`verify:<requestId>`，分片沿用原账本键和 client_id。遵守 iLink 冷却和原账本有效期，服务端最终去重仍需实测。执行者只按通知运行一次 claim，在指定工作区执行，交卷文件须本用户持有、0600、普通文件，提交后删除。不得在回信或审计中复制正文、取件文件或凭据。下列命令仅用于指定状态目录的本地核对。

```sh
ORCA_WEIXIN_STATE_DIR=/absolute/private/state node bin/orca-weixin.mjs pending
ORCA_WEIXIN_STATE_DIR=/absolute/private/state node bin/orca-weixin.mjs status --id 128
```

同一用户可读取自己的本地文件或改写环境变量。该协议防止受信任进程误领和双跑，无法对抗恶意同 UID 进程。队列、执行者终端上下文、引用缓存和附件可能含正文。只保留最小脱敏审计，禁止归档真实状态。

## 单 Home 冷启动和网络工具

[home-isolation.plan.json](home-isolation.plan.json) 是变更目标清单，不能直接导入 Orca。记录当前 Home 身份、host MCP 继承、单独挂载的服务器与实际回收值。经授权后仅对该 Home 设置 `hostMcpServers=false`，取消其外部 MCP 自动挂载，将闲置回收设为 240 分钟。清单中的 idleMinutes 等表示目标值，具体界面和作用域须在目标版本核对。若只有全局选项、无法隔离一个 Home 或无法验证执行身份，停止对应灰度，维持原设置。不要修改官方源码或全局配置。

- Home 明确失败后，桥接在原循环内按 15、30、60、120 秒退避发不含请求的独立探针。仅认原 Home 对该条消息回复的精确随机标记。恢复仅影响后续新单。没有排队单时连续四次失败即停止，下一单可重新冷启。备用已领取且有等待 1 至 5 分钟的后续任务时才短时保活，间隔至少 120 秒。探针会占用 Home 对话和模型额度。
- 按需使用 [network-read.example.json](network-read.example.json)。经批准后将路径配置放在调用用户的 `~/.config/orca-weixin/network-read.json`，权限严格 0600。只填写已批准的绝对可执行文件路径，或解释器及脚本路径。凭据仍由原只读代理从其本机私有配置读取。核对代理实际只读模式，避免本地配置覆盖环境。脚本不接收账号、地址、写工具或任意参数。
- 仅在用户需要网络状态时，由获准使用本地工具的执行者调用 `node scripts/network-read.mjs netbird` 或 `node scripts/network-read.mjs ikuai`。只请求 list_accessible_peers 或 get_wan_status。标准输出只给状态、耗时和可识别的记录数，ok 表示工具调用成功，不能推定网络健康。失败只报告该项不可用，禁止修 DDNS、改路由或放大授权。
- 代理须支持 MCP 2025-06-18 的 [stdio](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports)、[初始化](https://modelcontextprotocol.io/specification/2025-06-18/basic/lifecycle)与[工具调用](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)。每次仅启动一个临时子进程组，8 秒总预算，完成或超时后回收，拒绝超过 1 MiB 的响应。没有常驻网络服务。

## 暂停、核对和回滚

1. 在指定状态目录创建空文件 `dispatcher-paused`。它暂停新派发、领取和探针，继续收件、查证与回传。先停止新增业务请求。核对 pending、queued、active、held 及 outbox。不要仅依据 HTTP 成功、超时或 worker 消失判断未执行。
2. 按编号复核当前身份、代次、取件时间、任务与派发号。对 verify 等待原所有者交卷或人工核实副作用。只有确认原执行已结束且不会继续操作，才在停止监听后设置一次 `dispatcher.releaseTaskId` 为该编号，重新载入后移除此字段。人工结束会发送失败通知，不重派。遗留队列锁没有定时抢占，须停机核实原持有者退出并备份后人工处理。
3. 关闭 backlogKeepAlive、recoverHome 和备用列表。已领取的备用仍按原身份交卷。保留原 claimMode 和发送方，核对未派发请求，获准后受控恢复排空。未排空前不要换绑定、Home、sender 或旧插件。不要通过退出绑定清空队列。
4. 排空并 Drain & Stop，确认没有在途、待核实或未发结果。私下备份最新队列、账本、游标和绑定，逆序关闭 claimMode、reliableInbox 和 dispatcher，恢复原 Home 设置与插件版本。保留最新状态，禁止用早期快照覆盖新游标或删除账本。仅在确认单监听器和同绑定后按另行授权恢复运行。
