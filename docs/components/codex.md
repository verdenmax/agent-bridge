# L2 · Codex 共享服务

[系统](../architecture.md) · [源文件](../../src/engine/codex.rs) · [模型与工具](../flows/model-tool.md) · [真实终端测试](../../tests/codex.py)

## 消息附件

共享和受管会话按顺序提交[附件](files.md)与正文。纯附件省略正文块。FILE02/codex 在三个服务版本上核对真实回环请求、共享历史和归档，覆盖同内容不同名的文本附件，以及以「附件」开头的图片说明。

本机图片引用保留原始路径。空串、非字符串、含控制字符或超过 4096 个字符的路径标记为不可用。回复明确提供了无效工作目录时，不能按项目根目录打开相对路径。

Codex 可能添加环境和项目提示。若末尾正文恰好使用同样的开头，只有前面的块全部为内嵌附件，且该来源的发送记录确认完整附件序列和正文时才显示。仅有截短预览的旧标签不能确认长正文。

分支的 history_base 指向已验证的同项目历史前缀时，按每条记录在原日志中的位置恢复附件名。子分支新增的消息只查自己的登记。独立保存的历史没有可核实的前缀时，不从相似会话推断文件名。

## 控制与历史分页

共享终端的命令和订阅只读取 thread/read 的元数据，thread/resume 指定 excludeTurns。追加和中断要求两次读取都报告 active，加入前后还要用 thread/turns/list 核对同一轮次仍在执行，limit 为 1，itemsView 为 notLoaded。状态冲突时返回 STALE_TURN，不下发操作。会话总长度不应影响这些操作。按需加载的完整条目只用于渲染和翻页。

写前检查遇到 WebSocket 断开或无效的状态分页时返回 CODEX_PREFLIGHT_FAILED，操作尚未发出。实际用户命令发出后丢失回执仍为 unknown，禁止自动重发。见 [SEND13/codex](../../tests/clients.py)。

0.177.4 结束内联审查后，thread/resume 可能仍报告 active。Bridge 仅在本进程核对过同一会话的 review/start 回执、加入前后 thread/read 均为 idle、activeFlags 明确为空、最新轮次就是该审查根轮次且已完成或中断时允许继续。检查只读最新轮次的元数据。内存最多保留 32 个会话的审查编号，下一次发言确认后移除。未找到回执或仍在等待审批时保留 BUSY。

## 轮次失败与权限回读

驻留服务的 systemError 表示前一轮出错。发起新轮、压缩或审查时，加入前后都应为 idle 或 systemError，旧版审查特例见上文。任一次报告 systemError 都要核对最新一轮，只允许 failed、completed 或 interrupted。此时最新轮次缺失、状态未知或仍在执行时不发新消息。active 只接受符合当前轮次的操作，notLoaded 不进入列表，未知状态保留只读。禁止由失败回执或历史记录推断主机离线。

共享终端用 turn/start 请求权限，重新读取已加载线程的实际设置。受管进程每轮重启，显式选择必须同时传给 thread/start 或 thread/resume 的 sandbox 和 turn/start 的 sandboxPolicy。先核对打开结果的沙箱和审批策略，拒绝不符的回读，再发消息。不得从本地选择伪造确认，也不得把临时的完全访问选项复制到新任务。见[设备授权边界](../security.md)。

Windows 只有在显式选择「由我审批」或「Approve for me」时调用 `windowsSandbox/readiness`。ready 允许请求工作区写入。notConfigured 或 updateRequired 时，两条路径均使用只读沙箱，关闭网络并保留按需审批。未知结果拒绝派发。Bridge 不修改系统配置，也不执行沙箱安装。完全访问必须显式授权，不能用来补偿沙箱缺失。参见 [Codex Windows 沙箱](https://learn.chatgpt.com/docs/windows/windows-sandbox)和[上游模式选择](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/config/src/config_toml.rs#L874-L887)。

## 历史匹配

[工作区](tasks.md) 请求继续时核对 loaded 与原生 UUID。驻留但不属于可识别交互线程时阻止受管恢复。已关闭会话由 Task 单独恢复。RES01 同时验证两种路径和没有重复推理。

同一 UUID 的历史 session_meta.cwd 和实时 thread/read.cwd 可以不同。日志仍按原目录校验，主机独立核验实时项目。机主或整机授权可从原记录加入当前的共享 CLI，项目授权不能跟随记录跨目录。若同一服务在运行中更换目录，主机为新目录分配独立操作标识，保留原生服务和线程的写入队列。发现替代连接后结束旧流和审批订阅，旧标识不能向新项目派发。RES03/codex 覆盖该路径。

## 适配器的承诺

连接原终端已加载的线程。一次访问建立短生命周期的第二个客户端。桥接退出只断开自己的连接。用户原先的共享服务和草稿归原终端管理。独立运行且没有共享服务的终端目前无法加入。

| 阶段 | 源码入口 | 判断和副作用 |
|---|---|---|
| 建连 | Client::open | Unix 核对 UID。Windows 沿用 Codex 的 AF_UNIX，用 SIO_AF_UNIX_GETPEERPID 核验进程身份和提升状态。WebSocket 与受管 stdio 共用初始化响应校验。握手失败不向连接派发操作 |
| 发现 | list、user_thread | 只读驻留 ID 的 thread/read 元数据，跳过空闲且无名称和预览的预载线程。保留 cli 来源，或同时满足 vscode 来源和 codex-tui 发起者的记录 |
| 读取 | run、history | 按绑定重查驻留实例、thread/read 返回的身份和工作目录，再转换消息与工具 |
| 加入 | run | 写前再次查驻留，thread/resume 后复核原线程 ID、目录与活动轮次。上游状态仍可能在检查后改变 |
| 派发 | Client::call | 空闲用 turn/start，忙时用带 expectedTurnId 的 turn/steer。回执中的轮次证明受理，执行结果另查 |

共享终端的 turn/start 与内联 review/start 需返回非空 turn.id。内联审查还须返回本次请求的 reviewThreadId，所有服务版本都要核对。共享和受管任务的 turn/steer 需返回与指定原生轮次相同的 turnId。写出后缺失或不匹配时，将命令记为 unknown，保留原 ID 查询，不追加已送达的本地回显。原生明确拒绝时按错误处理。turn/interrupt 成功可以返回空对象。

## 独立升级的后台服务

终端和共享服务可以独立升级。[App Server](https://learn.chatgpt.com/docs/app-server) 的初始化响应需含非空 userAgent。实测组合为 CLI 0.177.4 加 App Server 0.177.4、0.179.0 或 0.180.0。兼容的其他版本也可以连接。0.177.4 的审查结束状态修正仅在原有回执、轮次和状态都吻合时生效。排查时使用 `codex app-server daemon version` 对比 cliVersion 和 appServerVersion。保持用户原服务运行，在临时 HOME 中验证新组合。

## 中断一轮

使用 [turn/interrupt](https://developers.openai.com/codex/app-server/) 时传原生 threadId 和 turnId。读历史及重新加入后都必须命中相同活动轮次。原生返回空对象仅表示受理。history 最近一轮的状态应为 interrupted。禁止用结束整个服务代替中断。真实终端用例走 Iroh，发送端断开后在原终端提交尚未发送的草稿。

受管任务先比对 Bridge 的 active_turn，再由本轮 stdio 连接向原生轮次发送一次 turn/interrupt。收到对应的 turn/completed 后按原生状态记录 stop_reason，让 Codex 完成日志收尾。三秒内未能核实结果时只清理该任务的受管子进程，状态为 unknown。后续发言仍须通过原有的日志占用和写入锁检查。

受管内联审查的执行轮次和结束轮次可能不同。中断使用 turn/started 给出的活动轮次，结束匹配 review/start 回执中的 turn.id，并核对 reviewThreadId。受管上下文压缩只在 item/completed 时显示完成一次。

## 最容易误改的三个位置

- 不要把仅存在于 thread/list 的历史线程当成活动目标。更新来源筛选需验证 CLI 与非交互任务都按预期筛选。
- 不要在忙时悄悄将 send 改成 steer。旧轮次的追问一旦被下一轮接收，用户意图就改变了。
- 已有线程按线程提供商查询 model/list。新任务借用共享服务时先用目标项目的 cwd 调用 config/read，只读取 model_provider，不转发配置。共享服务无法识别这次查询时沿用目标目录中的短时 stdio 探测。在 turn/start 指定后，还会影响电脑后续轮次。未知模型、轮次过期和网络中断分别处理，参考 [发言链路](../flows/send.md)。

修改版本时更新 [完整发行包](../../ci/bootstrap.sh) 和 [版本准入说明](../testing.md)。真实 CLI 测试先在原终端保留草稿，桥接发送后再回到原终端提交。工具测试还检查 MCP 返回的调用 ID 与实际次数。

## 已有会话的可选操作

受管任务显式选定推理强度后，启动或恢复线程时通过 config.model_reasoning_effort 指定该值，发起轮次时同样传入 effort。标准 stdio 连接可能不发送 thread/settings/updated，界面使用原生打开线程的回读值。未选择时不覆盖 CLI 配置。测试同时核对运行中的快照、实时输出和回环模型实际收到的强度。

共享终端的观察连接声明 experimentalApi，以接收其他客户端发起的 thread/settings/updated。首次加入读取线程设置，之后只采纳同一线程的通知，实时输出仍只展示选定字段。普通读取和写入连接不声明此能力。实验用独立观察端检查另一端改变模型和推理强度后显示的值。

已认证版本通过 model/list 返回模型与各自的 supportedReasoningEfforts。空闲时可用 thread/name/set、thread/compact/start 和 review/start。review 限当前未提交变更和 inline 返回。观察已有 CLI 权限与问题时显式订阅，共用实时输出连接，直至授权变化、手动停止或原生断线，见[用户决策](tasks.md)。该订阅可能在有效期内让线程保持驻留，退出前可手动结束。普通历史查询不创建订阅。新建受管任务使用独立 stdio 连接，禁止将其当作已有共享 CLI 的写入替代。

### 桌面窗口和共享终端

thread/loaded/list 只回答被查询的服务器加载了哪些线程。独立 Codex Desktop 窗口可能写同一账户的历史，却没有在这个服务器注册。查看[历史活动识别](tasks.md)了解如何展示这类任务。不能因为来源同为 vscode 就放开任意线程的加入或写入。遇到无法解析的共享服务握手不得改用另一个进程绕过。

共享连接没有完整的服务端方法清单。收到与当前请求匹配的 JSON-RPC `-32601` 后，按宿主进程身份记录缺失方法，后续列表收窄对应动作。例如缺少压缩时仍可发送，缺少模型列表时仍可使用引擎默认值。缺少分页历史方法可继续使用已有只读回退。拒绝授权、忙碌和断线均不能用来推断方法缺失。

缺少 thread/turns/list 时，分页线程仍可用 thread/items/list 读取消息，无法原生分页时可读已核验的本机日志。两条路径都不推断 active_turn。运行中保留实时输出与审批订阅，隐藏追加和中断。systemError 时暂不提供依赖最后轮次检查的发送、压缩、审查和改名。重新报告 idle 后恢复这些操作。

读取在线历史先核对 thread/read 的元数据。paginated 线程用 thread/turns/list 只取最新一轮状态，再用 thread/items/list 按时间倒序每批最多 64 个条目。旧历史格式按完整轮次每批最多四轮。每次请求最多查 64 批，交付最多 128 条可见事件。图片按编码长度、文本附件按正文长度估算，下一条会让本页附件超过 24 MiB 时提前翻页。该上限为五路分片传输各预留最多 8 MiB，不随当前下载数量改变。首条可读记录单独超过预算时仍返回该条。查找边界和预判下一页时不解码图片，避免把本页附件挤出缓存。边界由轮次 ID、条目 ID（旧格式用轮内位置）及分段位置生成。主机仅按进程会话绑定和位置保存最近 256 个原生游标提示，不缓存正文。翻页要再次找到精确边界，缺失返回 BAD_CURSOR。

任一页超过单帧上限时按原游标将批量缩到四分之一，重新检查服务进程、已加载线程、项目和历史格式。重读计入 64 批上限，绝不重试写请求。首页不支持原生分页、格式失效或单个条目仍超过上限时，仅回退到同原生 ID、已校验唯一性的本机日志窗口。跨项目回退要求本机或整机授权，单项目和单会话只能使用本目录记录。文件偏移和原生锚点分别占用不同的安全整数区间，禁止将原生游标解释为文件偏移。已开始原生翻页时，单个条目仍过大则明确返回 CODEX_HISTORY_OVERSIZE，不跨来源猜测分页位置。工具详情仍通过原有权限和分段读取。

共享历史按原生轮次和调用编号区分工具。同一编号在不同轮次中可重复。读取本机日志时，按调用类型和编号在轮次或用户消息边界内配对，保留调用起始位置，结果乱序时仍可关联。遇到同一编号有多个可能的输入或结果，保留独立记录。查看详情要使用所在页返回的工具 id，原始详情保留引擎的编号。

文件修改审批中的 item 关联本轮工具事件的 id。共享会话使用原生轮次，受管任务使用本次派发的标识。批准或拒绝仍按原生审批请求回复。

## 会话名称

已连接的 Codex 从原生线程读取 name。显式名称在列表、搜索和打开的对话中使用同一份值。110 字符的缩略规则只适用于自动生成的首条消息预览。历史记录按 [Codex 的原生索引规则](https://github.com/openai/codex/blob/main/codex-rs/rollout/src/session_index.rs)从 CODEX_HOME 下的 session_index.jsonl 读取名称。相同原生 ID 最后一个有效非空 thread_name 生效。/rename 可以只追加一行，不改会话日志或首条用户消息，不能用日志时间判断有无改名。

[历史目录](../../src/engine/library.rs)先识别本机可见的记录，再对唯一匹配的 Codex 主线程应用名称。文件缺失、不可用或 ID 重复时保留日志标题。跳过无效行、超过 64 KiB 的单行和未写完的 JSON。子任务保留各自的角色与路径。目录缓存命中也检查名称文件的身份与版本。历史视图没有第二条改名写入路径。

空闲受管任务的列表和最新快照使用已核验的原生绑定同步标题。索引缺失、读取失败或线程有歧义时，保留已知标题。原生确认与索引写入可能先后到达。Bridge 比较本线程有效名称的记录数和末次名称，其他任务改名不会覆盖已确认的标题。即使首次执行尚未结束，已确认的改名也优先于原生自动生成的标题。连续改名时最多保留最近 16 个尚未从索引读到的确认名称，跳过迟到的中间名称。若原生端再次写回旧名称，同一线程新增的有效记录仍可触发更新。索引短暂缺失或其他线程引起的行位置变化不算改名。外部继续对话的衔接见[名称与身份](tasks.md#名称与身份)。

## 运行中操作

共享终端和受管任务都用 thread/name/set 改名。空闲受管任务先验证原会话，使用短时连接等待原生确认，不应用对话设置、不开始轮次、不覆盖上轮结束状态和未读时间。明确拒绝可修正，断线或异常回包按原请求查询，不能重发。受管任务复用当前 stdio 驱动的有界队列，与追加消息共用请求号和应答关联。收到原生成功响应后只更新名称，不追加用户消息。原连接结束且未取得结果时按命令账本处理，不启动第二个写入者。

隔离实测 0.177.4、0.179.0、0.180.0 在未完成的普通轮次上接受 thread/compact/start 和内联 review/start 后都会中断原轮次。两项仅在空闲时声明，提交时重新检查。运行中分支从已写入的历史生成独立线程，见[分支边界](tasks.md#占用与分支)。

## 独立客户端的写入权

[写入锁实现](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/rollout/src/writer_lock.rs#L44-L97) 以线程 UUID 为键。只在打开的历史和空闲受管绑定检查已有常规文件，非阻塞试读锁立即释放。文件存在、最后写入时间、客户端名称和轮次结束均不能确认占用。独立客户端即使轮次已结束也可能继续持锁。[thread/unsubscribe](https://learn.chatgpt.com/docs/app-server#unsubscribe-from-a-loaded-thread) 只退订当前连接，最后一个订阅者离开后也可能延迟卸载。断开 Bridge 的受管绑定不触碰原服务或锁。锁只说明写入权，无法识别应用名称或判断模型是否工作。共享连接自身可以持锁，优先使用已验证的原连接。最终以 app-server 拒绝为准，stdio 和共享连接都将 active writer 冲突归为 WRITER_BUSY，不回传原始错误。独立恢复和分支使用 excludeTurns，历史走有界阅读器，避免大线程随握手重复传输。
