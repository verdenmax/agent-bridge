# L2 · Antigravity 共享终端与受管 ACP

[系统](../architecture.md) · [源文件](../../src/engine/agy.rs) · [服务黑盒](../../tests/desktop.py) · [协议夹具](../../tests/acp_stub.py)

## 既有会话的本机交互入口

[shared.rs](../../src/engine/shared.rs) 独立于受管子进程。本机进程只调用官方 CLI，通过状态和目录格式确认可读取，加入前核对帮助中声明的 --server 及目标入口，沿用调用者当前目录。Windows 复用原生安装检测，Unix 使用 PATH。单次调用只解析一次程序位置，帮助检查、状态、目录与最终加入都使用它。

1. `agy-active` 读取 server status 和 conversations list --limit 0。后者是账户级目录，[官方状态说明](https://antigravity.google/docs/cli/conversations/) 中的 active 包括另一 CLI 或 App 已打开的对话。仅输出完整 UUID 和服务器状态。未知表格、重复 ID 变化必须拒绝，不通过标题猜测。
2. `agy-join` 需要真实终端，通过 exec 将这次本机命令替换为 `agy --server agentview`，机主在新终端自行确认目标。[共享服务器](https://antigravity.google/docs/cli/agent-view/) 的 --server 选项要求已有服务。传入完整 UUID 时，先复查 active，再交给 --server --conversation。状态复查和客户端打开之间有竞态，不能保证任意已开会话属于同一个共享服务。有疑问用选择器核对。
3. 这两条命令都拒绝 --to，既不进入远端操作枚举，也不把原生 UUID 注册成项目绑定。不要把账户目录转发给已获单项目权限的设备。原有服务和 TUI 由用户负责，助手不调用 start、restart 或 stop。

[Google Remote Control](https://antigravity.google/docs/remote-control/) 可让官方客户端连接已开启远程控制的设备。它也能提供本机共享服务，但 [--server 的交互要求](https://antigravity.google/docs/cli/agent-view/) 仍有效。Bridge 不会注册远程设备、开启 Google 隧道或通过终端模拟按键。

[隔离实测](../../tests/shared.py) 在无账号 HOME 下验证真 CLI 的空目录、未运行、未登录和非交互 --server 被拒绝。参数测试使用独立替身。没有验证真账号下的双端发送。可在已登录且已使用共享服务的测试项目中，先由 A 发送标记一，在 B 执行 agy-join 打开同一对话后发送标记二，B 用 /detach 离开，最后 A 继续发送标记三。核对同一 ID、三个标记的顺序、A 的草稿和服务器进程。未完成这组验证前不得宣称真机正向准入。

## 已保存的 CLI 对话

[目录适配器](../../src/engine/agy/saved.rs) 在声明 list 和 load 或 list 和 loadSession 时读取 `session/list`。只接收具有唯一 UUID 和绝对项目路径的记录。与其他引擎共用项目筛选、分页、置顶和原生线程去重。列表合并在主机上完成。非整机授权只能查获准项目。目录快照缓存 45 秒，初次扫描最多等 2 秒。缺少认证或协议异常时，其余引擎仍可用。

- 打开首屏、继续、创建分支和修改置顶时，重新核对项目和原生标识。对话迁移、记录冲突时原键失效。活动状态取自 CLI 状态列，只有 idle 可以加载。其他客户端占用时显示重试和可用的分支操作，禁止抢写。
- 查阅时用独立的 `session/load` 回放对应会话的文本和工具。忽略其他会话，拒绝交互请求，不发送提示词，不注册写入绑定。回放时间不能充当消息时间，也不能生成新回复提醒。加载会短暂打开上游会话，检查状态与加载之间仍有竞态。Google 说明旧版扩展记录可能在加载时由 CLI 自动导入，因此这里只保证 Bridge 不发言、不授权工具。
- 用户发送时优先复用相同项目的受管绑定，否则重新核对后加载到新的受管连接。分支通过 `session/fork` 验证返回不同的 ID。CLI 的目录不包含所有 App 和 IDE 私有会话，详见 [Google 会话说明](https://antigravity.google/docs/ide/extensions/acp/)。

## 受管 ACP 进程和绑定

受管 ACP 遵循[初始化协议](https://agentclientprotocol.com/protocol/initialization)。`probe` 和创建共用同一握手。匹配 JSON-RPC 2.0 回执、协议号 1 和能力对象是最低条件。版本字段可缺省。空能力对象仍可尝试普通新建和文本提示，不能推断支持历史、恢复、分支或图片。额度由独立的 `agy usage --json` 读取，不参与此判断。三个引擎共用有长度上限的逐行 JSON 读取器，容许空白行、CRLF 和 UTF-8 BOM。ACP 每条上限 8 MiB，其他两个引擎为 16 MiB。初始化阶段最多等 8 秒，失败时尚未请求新建或恢复会话。发送 session/new 后断线则保留待核对回执。

受管会话仅在代理声明 `promptCapabilities.image` 时提供[上传](files.md)。未声明或为 false 时，首片即返回 `UNSUPPORTED`，不分配临时引用。后续分片无需逐片查询引擎，发送前再核对一次。图片和文本按输入顺序发送，纯图片不追加空白文本块。[ACP 夹具](../../tests/acp_stub.py)校验传入块，REC01/antigravity 还核对恢复后再次发图的消息回显。该检查不涉及云端图像识别。

本机通过 new 创建一个 agy acp 子进程。也可显式指定已停止的原生会话 ID，请求恢复。恢复得到新运行绑定，旧授权不能自动转移。恢复后的历史初始标记 partial。当前无法直接加入用户另一个正在运行的 agy TUI。

| 阶段 | 代码位置 | 转换条件 |
|---|---|---|
| 握手 | Pipe::start、probe | 校验 ACP 版本。probe 完成后丢弃临时进程，认证需要另验 |
| 创建和恢复 | Managed::new | 校验同一连接的握手，恢复还要验证 resume 能力与返回 ID。仅在成功后加入 Host 持有的会话集合 |
| 空闲到活动 | drive | 可选模型先核对目录并等待设置结果，再写入 session/prompt。记录请求号与活动 marker |
| 活动中 | Pipe::read、View::update | 异步消费同一 session 的更新。并发 prompt 返回 BUSY。取消请求独立到达。interrupt 在读循环中比对活动 marker 后才可调用 session/cancel，旧版 cancel 只接受本机调用 |
| 结束 | drive | 只用原轮请求号匹配的 JSON-RPC 2.0 回执判断结束。合法错误记为 error。版本错误、result 与 error 同时出现、缺少有效 stopReason 或进程异常退出时，保留已有消息，连接标为离线，未完轮次标 unknown，不触发回复提醒 |
| 关闭 | Host::handle | 仅本机可关闭非活动绑定。发送端全部释放后读循环结束，子进程随 Pipe 释放 |

[官方 ACP](https://antigravity.google/docs/ide/extensions/acp/) 说明了运行中再次发送提示的追加语义。ACP 1 没有通用的追加位，Bridge 仅识别 Antigravity ACP Server 和 _meta.antigravity 对象同时存在的实现，并尊重显式关闭。其他实现保持普通单轮发送。只有声明 `steer` 的受管绑定接受携带当前轮次的追加。普通 `send` 仍在忙时拒绝。第二次 `session/prompt` 的回执不得清空原轮次、审批和提问，也不重置排序时间。

追加写入连接后，原命令回执保持 `submitted`。即使原轮已结束或正在切换下一轮模型，仍按请求号处理追加回执。明确拒绝与无法确认分别在历史中提示一次，正在输出的消息收尾后再显示提示。每条连接最多跟踪 16 条未确认的追加。本轮占满时返回 `BUSY`。下一轮需要空位时将最早的旧轮追加标为无法确认，断线时也提示尚未确认的追加。Bridge 不自动重发。

客户端仅声明表单提问。当前会话的 `elicitation/create` 与其他引擎共用字段校验、设备授权和一次性答复。敏感字段、URL 和不支持的结构不转发。撤销时表单返回 `action=cancel`，许可请求返回 `outcome=cancelled`。

本机取消或经授权中断后，Bridge 只撤下该 ACP 连接的待处理审批，尚未写出的选择和迟到的审批都向引擎回复 cancelled。其他会话即使复用同一请求编号也不受影响。原轮次继续接收工具收尾更新，暂不允许再次中断或发送新消息。以原生 prompt 最终回执判断是否确实取消，正常完成仍保留 end_turn。

模型优先读取会话返回的 `configOptions`，按模型、推理强度、模式三个字段分别处理。新模型经 `session/set_config_option` 确认后，使用返回的新选项检查 `thought_level`，不能从旧模型推测。强度回执还要复核所选模型。若模型已变化，新建或发言返回 `rejected / NATIVE_REJECTED`，不发送正文。已有连接保留最新设置，供用户重新选择。旧式 `models` 目录与模式选项可以同时存在，单独更新模式时保留该目录和当前模型。

新建、恢复、分支或加载回执省略配置时，保留此前同一会话的配置通知。回执明确返回的新目录优先，空数组也生效。等待设置回执期间，同一会话发出的模型、模式、标题、用量和可用命令更新在请求被拒后仍可见。收到更新不能替代设置回执。

只在引擎明确列出相应斜杠命令时开放压缩上下文、审查或重命名，不用磁盘清理代替上下文压缩。模式变更使用 `control mode --argument`，仅接受当前会话提供的 default、plan、accept-edits、auto。未开放的模式在请求引擎前返回 `rejected / BAD_PERMISSION`。手机必须同时获得整机工作区、写入、决策与切换执行权限的授权。没有加跳过审批的启动参数。

旧式模型目录随发言切换模型时，先等待 session/set_model 回执。对象或空回执可确认切换。引擎明确拒绝时保留原模型与连接。超时、断线或响应损坏会清空当前模型的观察值、终止该连接，并返回 AGY_MODEL_UNCONFIRMED。上述失败均不发送 session/prompt。

### 已连接会话的分支

[ACP session/fork](https://agentclientprotocol.com/rfds/session-fork) 需要服务端明确声明能力。可从在线受管 ACP 绑定或已经重新核对且声明相应能力的历史创建。客户端传 Bridge 绑定或历史键，主机核对项目与工作区写权限，在新进程再次确认能力后携带原生父 ID 请求分支。返回 ID 必须非空且独立。拒绝、超时或无效 ID 均不可回退到新建或恢复父会话。原生回复未带继承消息，视图标记为部分记录。父任务继续工作，子任务有独立的输入和取消通道。

真实 1.6.2、1.6.3、1.6.4 在未登录的临时环境中均声明 fork，分支请求返回认证要求。FORK01/antigravity 用独立协议进程覆盖成功、重复、能力缺失和错误 ID。真实云端继承效果仍需已登录环境。

## 与 Codex 的能力边界

| 用户操作 | Antigravity 实现与限制 |
|---|---|
| 查询额度、检查能否新建 | 额度来自独立命令。probe 返回 managed、history、steer、resume 和 fork。登录状态和新建结果仍以原生请求为准 |
| 用已有终端继续 | 受管会话共用一个 ACP 连接。独立 TUI 只可通过本机共享客户端交互。网络端可等待释放，或在会话可见且支持 fork 时分支 |
| 模型、强度与权限 | 引擎在会话中提供选项。冷启动且没有可用目录时使用原生默认或核对已保存的选择。没有独立的 Codex 审批人、沙箱预设或完全访问开关 |
| 运行中操作 | 助手文字使用公共增量通道，工具和公开计划更新合入历史。可向同一轮追加、按轮次中断、处理发送到当前连接的单次审批和表单。没有订阅其他客户端请求的通道 |
| 上下文、审查、改名 | 只显示当前会话公布的同名命令。分支不回放父会话消息。没有可用父子关系时不按标题关联子任务 |

## 修改协议时容易遗漏的事

- `select!` 可能在半帧到达时切换处理本机请求。缓冲区由 Pipe 持有。帧必须以换行结束且不超过 8 MiB。
- 相邻的助手文本块合为一条，保留第一块的接收时间。过滤控制字符后的文本超过 4096 字符时，固定单会话预览，后续只追加到供工作区按预算展开的正文。
- 工具视图按本轮标记和原生 toolCallId 合并开始与更新。迟到的 rawInput 未带标题时，只按同一轮次和编号查询已知名称。调用已翻到旧页也能补齐[裁剪输入的文件路径](files.md)。跨轮复用同一编号时，分别保留状态和原始详情。请求 tool_detail 使用该行的 id。
- 模型设置和提交是两个原生调用。设置成功后若提交失败，不能推断模型已回滚。详情见 [模型与工具](../flows/model-tool.md)。
- 提供 allow_once 且各选项 ID 非空、互不重复的活动请求进入[用户决策](tasks.md)。原生回复只携带 ID，单次与长期授权共用 ID 时必须取消。

真实无凭据 CLI 覆盖握手、目录降级和创建、恢复被拒。1.6.4 在临时 HOME 直调 session/list、session/load 和 session/new 均返回认证要求。其余状态由可控 ACP 子进程验证。新增认证后实测必须分别记录 CLI 版本、认证前置条件、实际模型反馈和副作用，不能把一次握手计作完整对话。
