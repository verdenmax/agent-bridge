# L2 · Claude Code 收件箱与历史

[系统](../architecture.md) · [源文件](../../src/engine/claude.rs) · [发言和恢复](../flows/send.md) · [真实终端测试](../../tests/claude.py)

Windows 原生版验证登记文件归属、PID、用户与进程创建时间。已登记的原终端允许读取历史。有项目写权限和唯一的原生记录时，也可从该记录创建独立分支。Windows 不向原终端收件箱写入，不加入原后台任务，也不自动恢复同一个活跃 UUID。以下收件箱和本机加入流程用于 Unix。新建受管任务沿用标准输入输出协议。

写前要验证收件箱路径、连接目标、进程凭据和回执监听器。即使登记文件和套接字仍在，原监听器也可能已退出。此时返回 CLAUDE_INBOX_UNAVAILABLE。开始写入之后则必须查原命令的回执，禁止自动重发。

## 历史匹配

继续历史时先按原项目和原生 UUID 查找经过验证的会话登记。多个匹配拒绝。已有收件箱只走 peer 协议，失效时不改用其他写路径。没有登记的历史由[受管任务](tasks.md)使用 --resume，RES01 验证原上下文。

## 两种证据来源

读取与发送使用不同路径，发言身份为 Agent Bridge 协作方。历史可见不保证能发言。当前 peer 通道不提供模型切换、无后续消息的纯停止或工具审批。

1. `scan → parse` 收集含绝对工作目录的前台交互进程与入口为 cli 的后台进程。登记文件名中的 PID、记录内 PID、进程启动时间、会话 UUID 都需要对应。peerProtocol 必须为数字 1，socket 类型、名称与属主必须匹配，写入前再次检查 send_peer。
2. `target → send` 每次重新定位运行绑定，再核对收件箱目录权限、已连接对端 UID 和 PID。send 使用 next，redirect 使用 now。临时回执 socket 随本次操作释放。
3. `read_history → record` 在 projects 下按 UUID 寻找唯一文件，复核日志头部记录的项目与当前注册会话一致，逐行校验会话 ID，只解析带完整换行的记录。刚切到 /bg 的日志可能只有模式记录，尚无项目证据时仅返回注册表的忙闲状态，正文为空。项目与注册目录冲突时拒绝读取。先读 origin.kind=peer，再过滤其他 isMeta 行。若倒置顺序，会把真正的远端发言隐藏。
4. `seen → Host::lookup` 将本次 marker 与历史中的 origin.msg_id 关联。回执与历史都没有足够证据时保留 unknown。原生历史晚到可在 status 查询时修正。

## 忙时改方向

peer v1 接收端处于 busy 且存在 statusUpdatedAt 和 promptedAt 时，才将这两个时间与 UUID 合成为本次 busy 区间的 active_turn。redirect 独立授权，仍走 [命令账本](runtime.md)。连接前后比对忙碌区间，过期返回 STALE_TURN。实际投递与状态查询没有原子保证，最后一次查询后原终端仍可能先完成。消息可能进入下一轮。原生回执只证明投递，不能证明任意后台工具已经停止。

真实终端测试观察到未释放的模型连接关闭、下一请求包含新指令、电脑草稿仍能提交。不得把输入为空的 redirect 实现成纯停止。普通 send 保留 next 行为，不能自动改走 now。

## 官方 Remote Control 与模型

机主可在同一个已运行的交互终端执行 `/remote-control`，使用 [Anthropic 官方通道](https://code.claude.com/docs/en/remote-control) 的会话链接或二维码连接网页或 Claude App。需要符合条件的 claude.ai 登录与组织权限，使用自定义模型网关或 API token 的实验环境无法连接。模型选择器要求 Claude Code 2.1.238 或更高。官方连接独立授权，撤销 Iroh 不会断开它。不要将官方会话链接或凭据复制进设备授权和日志。

本项目没有代理 Anthropic 的控制连接。peer 发出的 `/model sonnet` 是普通协作文本，不能用作模型切换。真实测试对比本机用户确认 `/model` 前后的模型请求。history.last_model 仅从可见范围内的 assistant 原生记录提取，过滤合成消息。它能反映已用模型，不能预言下一轮，也不证明官方远端认证成功。SDK 的 setModel 和 interrupt 只应在持有相应 Query 的会话使用，不能用 resume 冒充操作原进程。

## 已在后台运行的会话

在 [Agent view](https://code.claude.com/docs/en/agent-view) 管理的后台会话上，机主可以从另一个终端加入。在真实终端的 [BG01 至 BG06](../../tests/claude_background.py) 中，第二端切到 Sonnet 后，第一端的下一轮实际发给 Sonnet。第二端按 Esc 关闭了进行中的模型请求，未发送新消息。随后第二端 Ctrl+Z 断开，第一端仍可提交未发送的草稿，后台进程与 UUID 保持不变。**两端实时共享草稿**，不能将全终端加入当作受限写入。

1. 本机 `list` 显示 `claude_join` 候选，运行绑定额外包含原生 jobId。前台与后台共享 history、send_peer 和忙时 redirect 的校验。远端没有终端入口。
2. 在新终端调用 `claude-join SESSION --project PATH`，使用相同的 CLAUDE_CONFIG_DIR。先重新解析目标，核对 客户端 `attach --help` 提供的命令和 `claude agents --json` 活动清单。只接受唯一的八位小写十六进制任务号并比对 PID、目录、UUID 和类型。再次核对运行绑定后用 `claude attach` 替换本机客户端，禁止按名字模糊寻找。
3. 官方 attach 可能重新启动已停止的后台任务。已知过期的绑定直接拒绝。最后一次查询与原生加入无法原子完成，原生监督进程也可能恢复无响应的任务。此入口无法承诺任何竞态下都保留进程，因此仅供机主明确调用。进程变更后要重新发现和授权。
4. 普通前台即使出现在 agents 列表，实测用其 UUID 直接 attach 也失败。由用户主动输入 `/bg` 后原终端进程退出，测试版本新建了后台 PID 与 UUID，下一轮保留原对话上下文。旧授权看不到新实例。不要自动执行迁移，原生迁移可能打断运行中的工具。

## SDK 的连接范围

[TypeScript Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript) 0.3.355 和 Claude Code 2.1.355 配套。SDK 适合由应用启动、持续持有 Query 的会话。当前产品不为运行中的 CLI 启动第二个推理进程。

- [SDK01](../../tests/claude_controls.py) 在独立 HOME 读到前台的第一轮。`resume` 使用同一个 UUID，设置 `persistSession: false` 避免写回。实际出现第二个 PID。SDK 选 Sonnet 后，原终端继续用 Opus，两个请求包含的后续消息不同。
- [SDK02](../../tests/claude_sdk.mjs) 让原终端保持在请求中。空闲的 Query 调用 `interrupt()` 能拿到回执。Query 忙时调用它，只有 Query 对应的 HTTP 连接关闭。前台请求仍在，原用户按 Esc 后可以提交原草稿。
- 一次性隔离实验中，向忙碌进程发送 SIGINT 会退出整个 CLI，修改项目和用户设置文件也没能切换原终端下一轮的模型。以上方法都不进入生产写路径。SDK 的网络客户端需要已有服务端连接信息，单凭本地 JSONL 的 UUID 无法建立该连接。

## 如何判断异常

| 现象 | 优先检查 | 禁止采取的捷径 |
|---|---|---|
| 能读不能发 | 进程身份、peerProtocol、socket 归属和设备权限 | 通过终端注入或另起一个会话写入 |
| 返回 PEER_REFUSED | 原终端的接收策略，denied 或 expired 的原生回执 | 更换通道绕过拒收 |
| 发送后缺少本人消息 | 角色应为 peer。检查 marker、半行、最近窗口和 partial | 按文字相等猜测已经送达 |
| 旧会话突然不可用 | PID、启动时间、UUID 和 socket 是否变化 | 只按路径复用旧授权 |

版本升级要同时跑正常、工具、拒收、旧版、打断、原生控制、SDK 隔离、后台加入和用户迁移九组。历史通常从文件尾读取 4 MiB，末条记录跨越整页时扩到最多 12 MiB。视图还会裁剪到最近 128 条事件。超出窗口的旧 marker 可能始终无法对账。关联 [账本](runtime.md) 和 [工具视图](../flows/model-tool.md)。

## 跨平台身份校验

Linux 和 WSL2 读取 /proc 的所有者、启动计数、boot ID，Claude 登记里的 procStart 必须匹配。macOS 使用同用户的 proc_pidinfo 读取 PID 和微秒级进程出生时间，登记文件必须在当前进程启动后创建。没有可靠创建时间的记录跳过。连接后再次校验绑定，两端仍核对套接字所有者和对端 PID。Windows 启动器只负责选择 WSL 项目和网络模式，权限判断始终由同一发行版内的服务执行。

## 新建任务

受管 Claude 在每次启动后先通过同一个 stdio 发送 `control_request/initialize`。请求 ID、成功状态和对象结构都要匹配。冷启动提供常用模型别名，握手后按该任务最新的 models 和 supportedEffortLevels 更新选择，发送前再次核对。仅保留模型标识和有效强度，不缓存或转发账号、命令等初始化信息。该握手不影响用户已经打开的终端。

模型别名可含 `[1m]`。SDK 未提供模型字段时复用冷启动别名，显式空列表则仅保留引擎默认。过滤无效或重复的强度，避免截掉后续档位。恢复或分支时，握手前收到的初始化事件也要核对会话身份，原任务不能冒充分支。若保存的模型或强度已失效，按[接口约定](../protocol.md)要求重选，不能把失败的正文重发给别的模型。

[独立受管任务](tasks.md)使用双向 stream-json 与 stdio 权限请求，支持明确选择模型、强度和回答 AskUserQuestion。该通道仅属于新任务，不会改变已启动终端的 peer 能力。切勿用 --resume 在原会话旁创建第二个写入者来模拟原地审批。

受管任务可通过 stream-json 发送[文本和图片附件](files.md)。首轮提交时原生 UUID 可能尚未返回。先为当前受管会话记录文件名，收到并验证 UUID 后再关联原生历史。若进程未提供有效 UUID，不能猜测对应的归档。使用 --fork-session 创建的独立日志没有原记录来源证明时，不沿用父会话标签。继承的图片可能使用通用名，只有文本前缀的内容会保留原文。TASK01/claude 核对纯附件首轮、次轮图文和两处原件的字节。

受管任务从当前进程的 system/init 读取权限模式，收到助手回复后以回复中的模型为准。流中缺少推理强度时，完成或确认中断后在已核验项目和会话的日志末尾 512 KiB 内匹配同一回复 UUID 和模型。只采用完整的非侧链记录。缺失、歧义或读取超时均保留未知值，不影响本轮结果。

中断受管任务时，Bridge 先核对 active_turn，在该轮专用的 stdio 上发送一次 interrupt 控制请求，并撤下未处理的问答。Claude 需要时间写入首轮日志，直接终止进程可能导致下一轮无法恢复。只有收到同编号的成功回执以及对应会话的 error_during_execution 结束结果才记录 interrupted。若回复已正常结束，仍记为完成。等待中断结果时断流、结果不完整或三秒超时，均记为 unknown，仅清理受管子进程，不重发消息。现有终端的 peer 通道不提供此操作。

同一原生 UUID 的唯一有效登记可更换工作目录。按登记的当前路径重新核实运行绑定，日志仍按原始项目单独鉴权。只有机主或整机授权能跨这两个目录查看和继续。单项目设备不能借实时入口读取其他项目日志。旧会话授权不跟随目录切换，原生 /bg 更换 UUID 仍视为不同会话。即使使用同一套接字，连接完成后、写入前也再核对一次进程和项目。

已有 Claude 会话与归档共用按字节倒向读页。只读取通过身份验证的会话文件，忽略没有换行的追加行，严格过滤 sessionId。

工具结果用 sourceToolAssistantUUID 对应调用方的 uuid，再核对 tool_use_id。不同消息复用编号时，工具详情和状态各自独立。旧日志缺少来源编号时，倒读页内只在同一用户输入之后按工具编号配对一次。没有工具编号或候选结果不唯一时保持独立。分页边界切入并发工具组时，尽量把未配齐的整组留到上一页。原始详情保留原生编号，查看时使用当前行的 id。
