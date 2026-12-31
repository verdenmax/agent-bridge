# 本机和 Iroh 协议

[架构](architecture.md) · [修改影响表](impact.md)

## 电脑端引擎安装信息

电脑端 actions 声明 engine_check，Windows 另有 check_wsl。两者都是机主本地 action，无参数，手机无权发起。engine_check 重新读取安装位置，按引擎返回 status、selected、sources 和 path。check_wsl 返回 items 和 partial，每项包含 distribution 与 harnesses。空数组表示常用路径没有命中，null 代表发行版未检查成功。WSL 的检查可能启动发行版。

允许新建任务的完整 catalog 返回 installations，省略程序路径。Windows 复用 engine_check 的诊断结构。Unix 的条目标有 platform=unix，selected 为 path、configured、desktop（macOS 应用内的 Codex CLI）或 null。轻量 scope_only 不做安装探测。status 为 found、not_found、incomplete 或 denied。Windows 的 selected 可为 native、npm、desktop、configured 或 null。wrapper 只作为来源证据。已配对设备不能指定程序路径。新建时后台独立复核，程序缺失、仅有脚本、仅有桌面应用、路径指定错误、权限不足、其他启动失败分别使用 HARNESS_UNAVAILABLE、HARNESS_WRAPPER_ONLY、HARNESS_DESKTOP_ONLY、HARNESS_BAD_PATH、HARNESS_DENIED、HARNESS_START_FAILED。

## 传输

本机 IPC 在 Unix 使用域套接字，Windows 使用命名管道。每条连接发送一行 UTF-8 JSON，以换行结尾，最多 64 KiB。Iroh 在 `agent-bridge/1` 上每条请求使用一个双向流，成功响应的 multiplex 为 true 时可以在原连接上新开流，用 FIN 结束请求。远端身份只取握手公钥。响应为 JSON，含末尾换行，最大 4 MiB。示例中的 session 是 list 返回的不透明标识。

```json
{"op":"send","session":"codex-EXAMPLE","text":"补一个空输入测试","id":"client-0001","model":"gpt-5.5"}
```

成功处理返回 `{"ok":true,"data":...}`。请求错误返回 `{"ok":false,"error":"DENIED"}`。原生拒绝也可能返回 ok=true 且数据含 state=rejected。客户端必须检查两层。CLI 因请求拒绝或明确的原生拒绝以 2 退出，连接错误通常为 1。传输中断不能推断原生未执行。

手机发送的 JSON 请求如果与主机支持的操作或字段不符，返回 `BAD_FIELD`。可选字段不用时应省略。例如列目录时首屏不传 `after`，有下一页才填入返回的 `next` 字符串。

响应编码后超过 4 MiB，各入口返回 `FRAME_TOO_LARGE`。读取文件时改用 `file_chunk`。如果是写操作，先核对原命令 ID 的结果，不自动重发。

## 命令清单

`list` 和 `library` 的会话项可含 `thread_origin`，其中 `created_at` 为 Unix 毫秒，`forked` 表示是否为分支。它仅供重名提示，不包含父线程标识，不参与会话绑定、授权和排序。缺失时来源未知。

第一列对应 CLI 命令。serve、identity、agy-active、agy-join 和 claude-join 在客户端本地执行。actions 和 action 经本机控制台处理。其他命令的 JSON op 把命令名中的连字符换成下划线。可选字段可省略。服务拒绝不认识的操作与字段。

| 命令 | 参数 | 可用范围及语义 |
|---|---|---|
| `serve` | --project，--agy 和 --ui 可选 | 本机启动，--project 为新任务回退目录，默认当前目录，单状态目录独占锁 |
| `actions` | 无 | 本机发现与网页共用的动作及参数 |
| `action` | 标准输入中的一个 JSON 对象 | 仅本机，走相同动作处理器，禁止 --to |
| `quota` | harness，可选 --refresh | `catalog` 声明 `quota_refresh` 后可用 `refresh=true` 跳过先前读数。并发刷新共用同一查询。可选 `retry_after` 是临时失败后相对 checked 的缓存秒数。 只读账户额度，限本机或整机授权。参数为 codex、claude 或 antigravity。返回套餐、剩余窗口、重置时间和可用余额。Codex 的 source 分 shared、standalone、history。checked 是查询时间，observed 是历史样本时间，均为 Unix 秒。status 为 limited 时引擎明确限制套餐用量，不能从余额或重置时间推测恢复。no_plan 表示没有可查的套餐。可选 live_error 仅提供归类后的失败原因。启动相关错误包含 `permission`、`bad_path`、`wrapper`、`desktop`、`launch`，不返回安装路径或进程输出 |
| `catalog` | 可选 --scope-only、--project 或 --defer-models，三选一 | 查询授权范围。工作区默认还返回项目、默认设置和引擎选项。传 scope_only=true 跳过项目扫描与模型查询，有工作区写权限时同时返回当前默认设置 |
| `pin` | session、pinned 布尔值 | 工作区写权限，设定或取消当前电脑的会话置顶。CLI 传 --pinned true 或 false，不会执行引擎命令。|
| `configure` | harness，可选 model、effort、if_revision | 保存当前授权范围的默认选项，需工作区写权限。编辑已有值时传入 `catalog.defaults.revision`，如已变化则返回 `STALE_DEFAULTS` 并保留新值。旧主机未返回修订号时省略该字段 |
| `create` | id，project、harness、model、effort、fork 可选，或仅 id 和 resume | 需工作区写权限。fork 创建同项目分支，resume 接入或恢复原会话 |
| `library` | project、query、sort、offset、parent、defer_acp 可选 | `catalog` 返回 `defer_acp=true` 时，列表可传同名参数在后台更新 ACP。`antigravity_history` 的 pending 表示读取中，stale 表示保留上次快照，retrying 表示暂时没有可用快照，unavailable 表示缺少引擎、登录或协议支持。完成后省略此字段。 需工作区，按目录筛选，全量排序后每页 60 条。sort 支持 recent、oldest、title、project。query 按浏览器上限接受 256 个 UTF-16 码元，可匹配标题、项目、引擎名称和可见会话 ID |
| `transcript` | session，before、event_base 和 tail_messages 可选 | 单会话可读该运行绑定的历史页。读取 log 需工作区授权。before 取上次返回值 |
| `outline` | session，可选 --before、--query | 按 transcript 授权读取一页用户输入的短摘要。返回 items、before。query 匹配本页可见正文，忽略大小写。 |
| `around` | session、target，可选 --before | 在原页再次核实授权和消息，返回 events、index、before。target 从 outline 取得。 |
| `tool-detail` | session、call，offset、before、raw 可选 | 需工作区。JSON op 为 tool_detail。call 使用当前页工具事件的 id，这是不透明值，不能从原生调用编号推算。分块读取使用同一页的 before，客户端核对各块返回的 revision 一致 |
| `scope` | peer、workspace，可选 decide、files、file_mode、file_roots、hidden_files、preview_only、sandbox、if_revision | 本机替换已配对设备的附加权限。JSON 必须传 workspace，附加开关省略时关闭。已按项目或整机授权的设备不能用此操作切换范围 |
| `control` | session、command、id，可选 argument | 已驻留或已启动的受管 Codex 的 compact、rename、review 需工作区写入。改名等待原生确认后返回 accepted，不生成轮次。普通对话运行中可按 actions 改名，压缩与内联审查要求空闲。observe 与 detach 需决策权限。Antigravity 空闲时按原生命令列表提供操作。mode 传原生模式名，远端另需整机工作区、写入、decide 和 sandbox |
| `resolve` | session、request、decision、id，重复 --answer | 需写和 decide。approve、deny、answer，原始请求明确提供时可选 cancel。JSON answers 是按问题顺序排列的字符串数组。表单题可带 answerType，数字题可带 minimum 和 maximum，客户端仍提交原始答案字符串 |
| `identity` | 无 | 输出本地 Iroh 公钥，未创建则生成 |
| `agy-active` | 无 | 本机查询账户级活动 ID 和服务状态，不接受 --to。无对应 JSON 操作 |
| `claude-join` | session，--project 可选，默认当前目录 | 本机 TTY 使用 list 的运行绑定加入已有后台 Claude。成功后进入原生界面，不返回 JSON |
| `agy-join` | 完整原生 UUID 可选 | 本机在当前终端打开共享选择器或指定对话，成功后由原生交互 CLI 接管当前新终端。无 JSON 返回 |
| `list` | 无 | 已授权活动会话摘要。空列表也可能由发现通道不可用造成 |
| `history` | session | 最近至多 128 条可显示事件、revision、active_turn、partial。ACP 还返回 offline、stop_reason |
| `models` | session | Codex 当前提供商的模型目录。ACP 仅当引擎返回模型列表时提供 |
| `alerts` | 可选 --since | 写与审批权限，按授权汇总待处理项，仅返回会话、请求和类型，最长等待 12 秒 |
| `stream` | session，可选 --since | 已授权写入的 Codex 和受管 Antigravity 会话，返回临时增量视图。Codex 还可报告审批方式。命令和补丁输出另需工作区权限 |
| `upload` | session、name、data，可选 token、offset、finish | 写权限。按偏移追加 Base64 块，完成后取得[临时附件引用](components/files.md)。已发送的引用在空间紧张时会被回收，上传空间不足返回 UPLOAD_FULL |
| `file-roots` | 无 | JSON 名 file_roots。电脑机主或明确获 custom、machine 文件权限的设备。返回 roots 数组，每个位置有 id、name、path、volume。仅使用 id 请求目录 |
| `files` | session、root、project 最多选一个。可选 folder、after、sort、query、listing_base | 默认兼容旧版项目列表。sort 取 name、modified、size 时附带 modified 毫秒和文件 size 字节。query 在本层按名称过滤。每页至多 500 项，保持其他参数不变，将 next 原样传给 after。已排序页提供 listing_revision 时可按[目录翻页](components/files.md#目录翻页)复核 |
| `attachment` | session、id，可选 offset、length | 在同一授权下先读消息，使用 attachments 中的内容 ID 读取分块。授权设备和会话不匹配会拒绝 |
| `file-chunk` | path，可选 session、root 或 project，以及 offset、version、length、archive_entry、office_pdf | 同 files，JSON 名 file_chunk，续读必须带首块 version。两个接口均返回 offset、size、version、Base64 data 和 next，结束时 next 为 null。新版主机在 file_policy 中声明 ranges，两接口支持按字节指定 length，省略或超过 192 KiB 按 192 KiB 读取。length=0 只取大小和版本，非空文件的 next 保持原偏移。项目文件上限 64 MiB，ZIP 可按同一 version 跳读尾部、目录及指定成员。主机声明 `file_policy.archive_entries` 时，[顺序压缩包](components/files.md#压缩包和静态页面)可带原包 version 和 archive_entry 读取虚拟字节流。0 读取 UTF-8 JSON 目录（items、skipped），正整数取目录内记录的 entry。每条含 path，目录另有 folder，文件另有 size。`file_policy.office_pdf` 表示电脑可尝试排版 Word 和 PowerPoint。请求带原件 version 和 `office_pdf=true`，与 archive_entry 互斥。每片响应的 source_version 是原件版本，version 是 PDF 内容标识，二者都要核对。排版不可用返回 `OFFICE_UNAVAILABLE`。offset、length、next 只针对选定流，省略两个选择器始终读取原件 |
| `read-file` | path，可选 session、root 或 project | 同 files，JSON 名 read_file，返回受限的文本或图片预览 |
| `reveal-file` | path，可选 session、root 或 project 三选一 | 仅本机，JSON 名 reveal_file。按 files 的范围定位已有文件。返回 `{"requested":true}` 表示已请求桌面打开所在文件夹，无法启动时返回 FILE_MANAGER_UNAVAILABLE |
| `watch` | session，可选 --since、--event-base、--tail-messages 和 --settled（排除另行订阅的临时文本） | 运行实例沿用 history 权限，log 需工作区授权。首次或有变化时返回 cursor 与 snapshot，未变化只返回 cursor |
| `send` | session，text，id，可选 model、effort、reviewer、permission、attachments | 受支持的写设备。Codex 新轮或 Claude 协作消息，ACP 使用受管会话 |
| `steer` | session，turn，text，id，可选 attachments | 受支持的写设备。只向 Codex 或支持追加的 Antigravity 受管会话的指定活动轮追问 |
| `redirect` | session，turn，text，id | Claude 高优先级改方向。需与 interrupt 相同的授权。turn 为观察到的忙碌区间，操作会投递新消息 |
| `interrupt` | session，turn，id | 仅本机或同时有写入和中断权限的同目标设备。turn 必须是观察到的 active_turn，过期拒绝，按 id 去重 |
| `status` | id | 查询同设备提交。远端授权必须仍然有效且目标一致 |
| `new` | resume 可选 | 本机创建受管 Antigravity 会话，或指定原生 ID 恢复。已受管的同一原生会话返回 BUSY。原生列表能确认外部占用时返回 WRITER_BUSY，无法判定时仅此本机入口可交给 ACP 判断。不能传桥接 session 引用 |
| `probe` | 无 | 本机启动短时 agy ACP 握手，不创建会话。version 是 ACP 自报版本，managed 表示当前连接通过协议握手，resume 和 fork 同时要求对应原生能力。history 表示当前连接支持列表及回放，steer 表示支持轮中追加。登录状态单独核对 |
| `cancel` | session | 仅本机请求取消受管 ACP 当前轮，最终结果看 history |
| `close` | session | 仅本机断开 Bridge 管理的空闲或失联绑定，成功返回 closed 为 true。唯一匹配到历史时附带 history 行。拒绝关闭原终端或活动任务 |
| `address` | 无 | 本机输出 Iroh 地址对象。可用 CLI 全局 --qr 渲染 |
| `grant` | peer，session、--project 或 --machine 三选一，可选 write、interrupt、seconds、decide、files、persistent | 仅本机。兼容旧 --workspace，禁止把已有设备自动升级为整机 |
| `revoke` | peer，可选 if_revision | 本机撤销指定设备的授权，可指定确认时看到的授权版本 |
| `shutdown` | 无 | 仅本机关闭服务，原终端保留，受管子进程随服务退出 |

## 连接归属与断开

`list` 和 `create` 返回的活动行中，`managed` 表示绑定是否归 Bridge 管理。调用方按 `actions` 是否包含 `close` 展示断开操作，不能从 session 字符串推断权限。本机 Agent 与网页共用 `{"op":"close","session":"task-…"}`。服务端在该绑定的写队列中重查归属与状态。原生终端返回 NOT_MANAGED，忙碌返回 BUSY，手机请求返回 DENIED。

成功后旧 session 失效。可选的 `history` 与 `library` 的行格式相同，只有同项目、同引擎、同原生标识的唯一主会话可返回。无历史时仍可断开。需要继续时再使用历史行的 session 执行 create/resume。审批退订沿用 control 的 detach，不会移除任务。

## 置顶

当 `list` 或 `library` 的行声明 `can_pin` 时，调用 `{"op":"pin","session":"log-…","pinned":true}`。取消时显式设为 false。操作返回最终 `pinned` 值。会话引用由主机解析，不能提交路径或把 thread_ref 当作授权目标。整机视图在工作目录改变后仍按同一线程置顶，单项目视图仅能读写本项目标记。置顶修改主机偏好，不调用模型。

## 按需接续

1. library 返回不透明的 log 引用、same_project 与 can_resume 初筛。thread_ref 仅供工作区关联运行项，禁止直接发言。
2. transcript 接受 log 引用，不接入进程。检查 resume_error，包括 CORRUPT_HISTORY、AMBIGUOUS_HISTORY、STALE_BINDING 和 PROJECT_UNAVAILABLE。预检通过仍可能在发送时被引擎拒绝。
3. 发送时通过本地 action 或设备操作提交 `{"op":"create","id":"bind-1","resume":"log-…"}`。禁止混传 fork 或引擎选项。检查返回的 session 和 actions，再以新的命令 ID 调用 send。本机和获整机写权限的设备可以跨项目接续，项目写权限只限授权目录。失败不自动改走分支。详见[任务](components/tasks.md)。

Codex 的 transcript 与日志 watch 快照带 can_resume、can_fork。客户端据此更新选中项，仍要检查授权、占用和 resume_error。归档会话返回 ARCHIVED，需先在 Codex 取消归档，Bridge 不会隐式取消归档。

完整工作区授权下，长文本事件可带 text_revision。最近正文共用 640 KiB 的展开预算，较早正文可能随新回复变成截断形式。相同位置、角色、类型和正文版本并且可见前缀吻合，可以确认两种投影来自同一正文。涉及截断时，版本不同即停止拼页，即使两个可见前缀完全相同。这个字段只用于对齐分页，不能据此从缓存补回截断内容。只有单任务授权时不提供正文版本。旧主机缺少字段时按可见正文保守校验。

Codex 主线程的历史页和日志 watch 快照通过 name 返回与 library.title 一致的显示名称。名称变化会更新该任务的 observation，其他任务改名不会改变它的游标。不要用显示名称查找写入目标。详情见[会话名称](components/codex.md#会话名称)。

Antigravity 的归档观察游标包括原生占用和调用者当前可用的分支能力。即使更新时间相同也核对占用。占用中返回 `writer_busy`，不调用 `session/load`。核对通过时 `history_source=local`、`mirror_format=2`。只含 URI 的媒体显示为 `unavailable`，不传地址。内部系统正文不进入时间线。观察游标同时覆盖本地文件修订，`before` 只适用于当前来源。本地页的 `mirror_id` 区分授权和文件，`before` 是当前主机签发的数值游标。替换文件、权限变更或游标失效后须从首页重读。空页有游标时仍可继续向前读。未知类型只返回 `history_unrecognized=true`，不返回原文。缺步、异常编号、未知或截断记录设置 `history_incomplete=true`，有更早页也会设置 `partial`。无法核对则 `history_source=unavailable`，不返回本地正文。两者均不授予发送权限。释放后重新核对项目和唯一标识，再回放内容。

Codex 的 transcript 和日志 watch 快照带 writer_busy，只表示检测到写入锁，不能据此确定持有者。受管任务正在接续原线程时，list 已为 active，确认前 history 没有 active_turn，也不提供发送、追加、停止或关闭操作。list 中相同 thread_ref 的现有可控终端仍可复用。独立写入遇到 WRITER_BUSY 时，保留草稿。重试只重读 list 和 transcript，释放后由用户再次发言。MISSING_HISTORY_BASE 表示继承的历史不可用。

明确选择分支时调用 `{"op":"create","harness":"codex","project":"<原项目>","fork":"log-…","model":"","effort":"","id":"branch-1"}`。fork 也可传声明 fork 动作的 Codex 或 Claude Code 受管任务 ID 或终端绑定 ID，Antigravity 允许传支持 session/fork 的在线 ACP 绑定或经过验证的 1.6.4 历史键，不接受原生 ID。harness 和 project 须与原会话匹配。运行中可从已发布的历史分支，具体时点见[分支语义](components/tasks.md#占用与分支)。返回新绑定，需另行 send。用同一 ID 核对重复提交，结果未知先查 status。设备须具备相应工作区的写权限，单会话授权不能创建分支。

transcript 最新窗口及受管任务 history 的 engine_settings 可包含 model、effort、reviewer、approval_policy、sandbox、permission_mode。字段缺失或为 null 表示没有证据。stream 带有内容的帧在顶层提供 Codex 设置，优先于日志。模型目录可选 default_effort 表示该型号默认值。不得将展示值自动写回 send 或视为修改设备授权。

## SSH 执行设备

机主在网页或本机 action 调用 `ssh_hosts` 查看 SSH 别名，`ssh_add` 传 host 和可选 label、port。`destinations` 列出设备及状态。`ssh_connect`、`ssh_disconnect` 和 `ssh_remove` 传 id。任务操作传可选 `destination` 字段，值为 local 或设备 id。未指定时只请求本机，不会根据其他字段猜测。查询命令结果必须携带原目标。

配对确认传 `destinations` 设备 id 数组。缺省只授权本机，空数组和未知设备会被拒绝。选中 SSH 须明确 workspace 与 machine。`device_access` 用 peer、if_revision、destinations 修改现有整机配对，范围变更轮换版本。手机调用 `catalog` 并指定 `destinations_only=true` 获取可用列表。SSH_PAUSED 表示机主主动断开，SSH_IDENTITY 表示身份不匹配，DESTINATION_REQUIRED 表示不可访问本机。详见 [执行设备](components/ssh.md)。

## 配对与界面

机主本地 `about` 另返回 version（构建时的发布标签）、platform、arch 和 package（本机发布包名，未提供时为 null）。`{"op":"check_update"}` 不接受其他字段。它读取[公开发布列表](https://docs.github.com/en/rest/releases/releases#list-releases)，在构建信息上增加 latest、available、release。只有更新版本含唯一、已上传且地址匹配的本机包与 SHA256SUMS.txt，才返回 download、size（字节）和 checksums。已发现新版但无法提供下载时，仍提供 release。issue 的 UPDATE_PLATFORM、UPDATE_PACKAGE、UPDATE_MANIFEST 分别表示平台暂不支持、安装包缺失或无效、校验清单缺失或无效。UPDATE_NETWORK、UPDATE_LIMIT、UPDATE_DENIED、UPDATE_SERVICE 分别表示连接失败、限流、拒绝访问和服务异常。UPDATE_INVALID 表示发布列表无效或超过 2 MiB，UPDATE_EMPTY 表示没有可识别版本，UPDATE_VERSION 表示本机版本无法比较。两项均不进入手机协议。

启用 --ui 时本机输出带私有片段的控制台 URL。HTTP POST /rpc 的 Host、Origin 和 X-Bridge 必须匹配当前服务实例。专用请求为 about、devices、pair_start、pair_check、pair_confirm、pair_cancel。pair_start 必须二选一，传运行中的 session 或仅传 workspace=true。后者在 pair_confirm 时还须再次明确 workspace=true 且不传 session。about.network 可取 off、direct、relay、forward、p2p、auto、member。member 表示已加入自建中继。forward 沿用 v1 票据，连接地址只含外部 UDP 入口和主机公钥。p2p 和 auto 使用下文的 v2 票据。普通操作仅开放明确的白名单。手机只经 Iroh 接入，支持只接受 op 和 token 的握手请求 pair_claim、pair_poll、pair_withdraw。pair_poll 只报告本次申请是否已获确认，每次读写仍检查实时授权。新二维码不覆盖其他公钥尚在有效期内的确认回执，保留上限见[客户端](components/clients.md)。

本机 `scope` 通过 files=true 启用，file_mode 取 project、custom 或 machine。仅 custom 接受 file_roots 数组，CLI 可重复传 `--file-root`。仅单任务授权时须显式指定模式。文件范围不改变会话范围。未开启 files 时省略文件策略选项。已开启时 catalog 返回 file_policy，含 mode、hidden、preview_only、revision，自定义模式还有已授权的 roots 供界面判断任务入口。单任务授权下，已绑定的任务通过 list 条目和 file_policy 中的 task_files 指示能否浏览该任务目录，不暴露项目路径。可用位置及其标识仍以 file_roots 为准。文件根标识随授权轮换，不能跨设备复用。详见[文件授权](components/files.md)。

本机 `devices` 的每个条目包含 `revision`。基于列表修改或撤销时，`scope` 和 `revoke` 应传入原值作为 `if_revision`，CLI 对应 `--if-revision`。授权已变化、过期或撤销时返回 STALE_GRANT，需重新读取并确认。省略版本仍允许机主显式整体替换或按设备公钥直接撤销当前授权。

本机 `pair_check` 只读查询原票据。无人申请时返回空对象，等待确认时返回 peer 与 code，已确认且回执仍有效时返回 peer、approved=true 和可选的 relay_synced。回执只证明本次确认成功，设备可能已经更改授权。查询不重复执行授权或中继操作。撤销清除该公钥的回执。

只有原申请公钥可用 `pair_withdraw` 取消待确认的配对。取消先于确认时，返回 `withdrawn=true`，控制台 `pair_check` 也得到此标记并关闭票据，旧确认无效。确认已开始则返回 CLAIMED，已有同一设备的成功回执则返回 `approved=true`。两者均不改变授权。

工作区的完整 `catalog` 用 `model_project` 标明 Codex 模型目录所对应的项目。新建任务切换目录时，可单独传 `project` 查询。该请求需要工作区写权限，与 `scope_only=true` 互斥。主机按创建任务的规则检查目标目录，不扫描项目列表，只在 `harnesses.codex` 返回该项目的模型选项。响应中的 `model_project` 为目标目录，`project` 和 `defaults` 仍按当前授权返回。

电脑端 `about.defer_models=true` 表示支持 `catalog` 的 `defer_models=true` 选项。此选项与 `scope_only=true`、`project` 互斥。默认引擎为 Claude 或 Antigravity 时，响应以 `deferred_models=["codex"]` 和空的 `harnesses.codex` 表示尚未查询 Codex 模型。安装状态、项目、授权、默认设置和 ACP 选项仍按原规则提供。默认引擎为 Codex 或省略该选项时返回原有完整目录。

Antigravity 冷启动时，如果只有已保存的默认模型，catalog 在对应条目中返回 `saved: true`。它只用于回显偏好。客户端不能当作实时能力证明，主机在新会话内再次验证。

Antigravity 的 `usage.used`、`usage.size` 描述上下文，`usage.last_turn` 仅保存与当前主请求匹配的单轮用量及可选费用。派发后更新 `turn_ref` 并清除上一轮回执。`turn_status` 为 pending、reported 或 unreported，缺报不补零。无轮次通知的费用和用量分别为 `last_cost` 和 `last_tokens`，只表示最近的观测，不会据此计算账户额度。只读日志的模型步骤可含原生 `input_tokens`、`output_tokens`、缓存计数和 `context_window`。这些可选字段缺失不等于零。

Codex 和受管 Antigravity 的 stream.parts 中，助手文字可携带 turn 和 message_ref。history 与 watch.snapshot 的对应事件携带相同的 message_ref。它只在同一会话内关联一轮中的一条助手消息，不能用于发送、审批、翻页或授权。Codex 的命令、文件变更、计划和思考摘要也可携带 turn，追加时沿用同一轮次。能核实轮次和原生条目时，计划的 stream.parts 与历史事件共用同一轮内的 id。旧客户端可忽略新增字段。缺少标识时不要按正文在整份历史中去重。

手机在 catalog（含 scope_only）收到 `event_cache.version=1` 和 `grant_revision` 后，可为 transcript 或 watch 附加 `event_base`。授权期限 `event_cache.expires` 为 Unix 秒，持续授权为 null。省略 event_base 时响应格式不变。首次传字符串 `"0"`，以后传该页的 `event_version`。服务端先按原路径鉴权、投影并登记附件，再核对授权版本、会话、请求的 before 和有序事件前缀。

匹配时，页内 `reused_events` 是沿用本地前缀的条数，`events` 只含新增部分。客户端拼接后才交给渲染器。未命中时直接返回该页的完整 events。before、权限和可操作状态始终以当次响应为准。watch 的 since 仍用于完整快照的变化检查，心跳不含快照。已缓存事件既不能替代新授权，也不能恢复未决审批。

`transcript` 和 `watch` 对 Codex、Claude 的本地日志支持 `tail_messages`（CLI 为 `--tail-messages`），范围 1 至 96，默认 96。主机在 `catalog` 和 `scope_only` 返回 `history_window=true` 时，手机才传这个参数。显式指定时，除了用户和助手的正文条数上限，主机还会控制单页排版量。已收集至少 32 条正文后，如果再加入下一条正文会使正文合计超过 8 KiB，就把它留到下一页。单行记录保持完整，工具和系统提示沿用原来的总行数和字节预算。向前翻页继续传服务端给出的 `before`，可按需调整每页条数。窗口大小参与日志观察游标，连续观察应保持一致。实时绑定和 Antigravity 的回放保持原先的分页方式。

watch 校验 since 为 64 位十六进制串。运行实例对完整授权视图计算摘要，包括模型、工具和停止原因，轮询预算约三秒。log 使用 transcript.observation 比较文件状态。下次请求传返回的 cursor，别传嵌套 snapshot.revision。断线重新获取，无持久化事件回放。受管 ACP 另提供 current_model。

文件读取的能力标志随 `catalog` 和 `scope_only` 一同返回。项目文件按 `file_policy.ranges` 判断。已签发的消息附件可单独用 `attachment_ranges` 声明范围读取，也兼容较早主机用 `file_policy.ranges` 同时声明两种能力。支持范围读取时可用 `offset=0, length=0` 向主机校验权限、版本和长度。能力标志本身不赋予读取权限。没有声明范围能力时，客户端打开文件仍按原有流程完整读取。

## 发言与按轮中断的结果

手机请求派发前未获授权时返回 `DENIED`。带命令 ID 的请求已处理，但主机在返回前无法再确认原授权时，返回顶层错误 `RECEIPT_WITHHELD`，不包含会话或结果数据。操作可能已执行，客户端应保留原 ID，待权限允许时通过 `status` 核对，不得重新投递。

| state | 含义 | 后续处理 |
|---|---|---|
| dispatching | 已取得一次派发资格，尚无最终证据 | 查同一 ID |
| submitted | 已投递到受管任务或写入请求连接，实际效果待核对 | 用 history 查看 stop_reason，仍可能被拒或失败 |
| accepted | 原生接口受理 | 不代表模型或工具已成功 |
| recorded | Claude 原生记录命中本次 marker | 观察后续回答 |
| rejected | 原生或前置条件明确拒绝 | 读 detail，修正条件后由用户决定是否新建意图 |
| unknown | 可能已送达 | 禁止自动重发。status 可再次核对 Claude 记录 |

客户端和自动化先读 state，再解释 detail。失败原因只传稳定代码，不能把进程输出、路径或账号信息写进回执。

| 结果 | 常见 detail | 解释 |
|---|---|---|
| rejected | HARNESS_UNAVAILABLE、HARNESS_DENIED、HARNESS_START_FAILED | 未找到程序、无权启动、启动失败。程序存在但解释器缺失属于启动失败 |
| rejected | BAD_PERMISSION | Antigravity 当前会话没有所选执行模式，未向引擎提交变更 |
| rejected | CODEX_PREFLIGHT_FAILED、CLAUDE_INBOX_UNAVAILABLE、AGY_MODEL_UNCONFIRMED | 会话预检、收件箱连接或发言前的模型切换失败。未发送正文，已请求的模型切换可能生效 |
| rejected | AGY_MODE_CHANGED | 设置或后续通知使原权限模式失效或无法确认。未发本次正文。现有连接需重新确认模式 |
| rejected | CODEX_EXITED、CODEX_OUTPUT_CLOSED、CODEX_IO_FAILED、CODEX_OPEN_TIMEOUT | 启动后提前退出、输出关闭、通信错误、建立会话超时 |
| rejected | CODEX_INVALID_RESPONSE、CODEX_TRUNCATED、CODEX_OVERSIZE、CODEX_NO_THREAD、CODEX_INVALID_THREAD | 启动响应格式、完整性、大小或线程信息不符合协议 |
| rejected | CODEX_INIT_REFUSED、CODEX_THREAD_REFUSED、CODEX_AUTH_REQUIRED、CODEX_MODEL_UNAVAILABLE、WRITER_BUSY | 引擎明确拒绝初始化、打开会话、身份、模型或写入 |
| rejected | CODEX_MODELS_TIMEOUT、CODEX_MODELS_FAILED、BAD_MODEL | 模型目录读取超时、没有有效目录、所选模型不在目录内 |
| rejected | AGY_INIT_TIMEOUT、AGY_INIT_FAILED、AGY_INVALID_RESPONSE、AGY_UNSUPPORTED_PROTOCOL | Antigravity 初始化超时、通信失败、无效响应或协议不兼容。此阶段尚未请求会话 |
| rejected | CLAUDE_AUTH_REQUIRED | 受管 Claude 在发送前明确要求登录，登录后由用户重试 |
| rejected | CLAUDE_INIT_TIMEOUT、CLAUDE_INIT_FAILED、CLAUDE_UNSUPPORTED_PROTOCOL | 受管 Claude 控制握手超时、中断或未确认。用户消息尚未写入 |
| unknown | DISPATCH_RESTARTED、TIMEOUT、DISCONNECTED、INVALID_RESPONSE、VERIFY_BRANCH、PEER_UNCONFIRMED | 重启、等待超时、断连、回执无效、分支或协作消息尚未确认。保留原 ID 核对 |

同设备同 ID 同意图返回旧结果。目标、文本、模型或轮次变化会返回 ID_CONFLICT。未知结果并不禁止用户显式发起其他命令。没有跨设备的全局顺序承诺。命令摘要保留在本机 SQLite，当前没有自动过期清理。

## 子任务阅读

`library(parent=thread_ref)` 只在授权项目内返回直属子任务。`agent_running` 为所有匹配行中的运行数量，`items[].agent_status` 为 running、completed、stopped 或 unknown。旧主机缺少这些字段时仅显示数量和更新时间。子任务仍是只读历史行。成功创建子任务的工具事件可带不透明的 `agent_ref`。客户端只在当前父任务已授权的结果中匹配对应的 `thread_ref`，再用那一行的 session 调用 transcript。不可用工具文本、名称或引用本身读取会话。

## 交互输入

history、watch 和 transcript 的事件可以包含 `followup.id` 和 `followup.questions`。每题提供 question 和 options，选项提供 label。该 ID 只定位原消息，不能交给 resolve。人和自动化客户端都通过原有会话写入能力回复，历史需先恢复。waiting_on 为 question、approval 或 both 时表示 Codex 报告等待。实际可回答的请求以 pending 为准。

resolve 只接受当前设备有权处理的原始请求。存在 pending[].decisions 时，人和自动化只能从中选择。deny 拒绝当前操作，cancel 拒绝操作并中断本轮。缺省不提供 cancel。MCP 表单按下发问题顺序传 answers。可选字段用空字符串留空，布尔字段用 true 或 false，数字用数字文本，多选数组用 JSON 字符串数组。拒绝时不传答案。提交无效不会消费请求。见[交互路径](components/tasks.md)。

## 展示与操作

`actions` 是当前可显示动作。`claude_join` 只在本机列表标记后台候选项，加入时检查客户端命令与实时任务。普通前台返回 NOT_BACKGROUND，失效返回 STALE_BINDING。无对应网络 op。`send_peer` 使用 send 操作且不能指定 model。`send_with_model` 需要在 send 中带 model。`models` 仅表示可以读取目录。`steer` 和 `interrupt` 使用 history.active_turn。后者仅表示停止本轮，不关闭进程。Codex 请求受理后核对 last_turn.id 与 last_turn.status=interrupted。ACP 提交后看 stop_reason。较新的轮次可能覆盖最新状态，不能把后续轮次的结束当作旧轮次的证据。最终决定以派发时权限和目标状态为准。

历史事件的 kind 为 text 或 tool。Codex 原生日志、受管任务和共享终端已确认的中断提示带 `notice: "turn_aborted"`，可见的工具或系统行可用 `turn_boundary: true` 表示前面存在原生轮次边界。这两个字段仅用于展示，不提供可控制的轮次标识。单会话授权只含工具摘要。有 workspace 时可用 tool_detail 读取完整工具对象。决策由独立的 pending、resolve 和 decide 权限控制。列表的 pending_count 仅向有权决策的一端展示。Claude 的 peer 事件含用于对账的 marker。当前 revision 只反映 events、active_turn 和 partial，Codex 另查 last_turn，Claude 另查 last_model 和 active_turn，读取 ACP 时还要比较 stop_reason、offline。不要用 revision 充当授权凭据或连续游标。

同一 action 可用 JSON 参数 project 指定规范绝对目录，resume 从日志取得原项目，禁止与 project 混传。已加载的 Codex 或已登记的 Claude Code 会话若更换了工作目录，主机同时校验日志与当前目录的权限。以返回的 session 和 project 为准，不能用 thread_ref 派发。pair_confirm 对项目或整机要求 workspace=true，并传 project 或 machine=true。单个任务仍按票据确认。library(parent=thread_ref) 只返回同项目的直接子 Agent。时间字段 updated 为毫秒，事件 timestamp 保留原生 ISO 时间或 Unix 时间，time_source 区分 native、turn 和 received，缺失不填。

### 观察任务状态

Codex 的 send 可选 `permission`，与仅切换审批人的 `reviewer` 互斥。user 与 auto_review 请求工作区写入、按需审批及相应审批人。Windows 沙箱未配置或需要更新时，改用 readOnly，保留按需审批。full_access 请求完全访问、不发起审批。仅在 actions 含 permission 时提供预设。远程还需整机、写入、决策和单独的 sandbox 授权。catalog、scope_only 和 devices 的 sandbox 是设备授权，engine_settings.sandbox 是引擎观察值。两者不相互推导。Codex 返回 CODEX_PERMISSION_UNCONFIRMED 表示无法核实沙箱可用性或引擎未确认请求的权限，消息尚未发送。

受管 Claude 和 ACP 的 history 与 watch 快照可带 `model_revision`。这是当前模型选项的变化标记。标记发生改变时重新读取 `models`，丢弃此前尚在途的旧目录。缺少该字段的主机仍可按原有方式读取。模型标记不代表授权。

受管 Antigravity 需要重新确认模式时，列表带 `readonly_reason: "AGY_MODE_CHANGED"`，快照带 `mode_confirmation_required: true`。仅当 actions 仍含 mode 时可用 `control mode` 重新确认。没有切换权的设备直接调用会收到 `DENIED`。确认不会重发被拒的消息。

受管 Antigravity 的追加指令收到迟到的拒绝或丢失回执时，历史中的原用户行可带 `delivery: rejected` 或 `delivery: unknown`。该字段描述引擎的后续处理，原派发回执仍为 `submitted`。字段缺失不保证已被接受。客户端不要把状态文字拼进原文或自动重发。

受管 Claude 的已保存选项失效时，快照返回 `model_choice_required: true`。客户端需让用户明确选择目录中的模型，或选择带 `reset: true` 的 `default` 项，下一次发送省略模型与强度。保留草稿，不能自行改选。若新进程的目录再次变化，`BAD_MODEL`、`BAD_EFFORT` 表示派发前拒绝。ACP 拒绝所选权限模式时用 `BAD_PERMISSION`。

受管 Claude 派发后发现会话编号冲突，或无法确认正常结束时，普通轮次的 `stop_reason` 为 `failed`，不推进 `reply_at`。原命令回执仍为 `submitted`，请核对会话中的系统提示，不能自动重发。中断另按[中断回执](components/claude.md)判断。

list 中的 state 和 actions 分别表达运行状态与可用操作。协议协商以当前连接为准。缺少可选能力时移除相关操作。共享 Codex 的服务方法缺失可能在第一次调用后才可确认。客户端仍必须依据 actions 和授权决定可用操作。

`list` 的受管任务没有 `title` 时，可选的 `message_preview` 是首条可用用户文本的短摘要，最多 44 个 Unicode 字符。它不取自工具结果、助手消息或附件正文，也不表示原生改名。消息早于列表到达或连接旧主机时，客户端和离线目录沿用相同的摘要规则，跳过空文本并合并空白。客户端优先使用引擎和同线程记录的标题。`library` 的 `untitled: true` 表示该条历史只提供了占位标题，不能用它覆盖实时摘要。用户明确命名为「未命名任务」时没有该标记。授权过滤、路由及恢复仍按原标识进行。

`list` 和 `library` 的执行中摘要可带 `turn_started_at`，表示本轮开始的 Unix 毫秒时间。受管会话记录本轮派发时间，原生会话可提供 Codex 日志的开始事件时间或 Claude Code 的 `promptedAt`。未知或结束时省略。工具和流式输出可以推进 `updated`，不改变本轮开始时间。此字段只用于展示，不能代替 `active_turn`。

可选字段 `reply_at` 为最近可确认的回复完成时间，单位为 Unix 毫秒。受管任务在 list 和最新快照提供，独立终端可从同线程的 library 摘要或最新记录观察。Codex 的 `reply_ref` 用于比对共享终端快照和稍后刷新的历史摘要，只能按同一线程比较，不能用来派发命令。Codex 中断或关闭时，最后一次可确认的回复可继续携带原时间与引用。只在既有查找窗口中取证，不越过回滚或继承边界，也不把停止时间当作回复时间。共享终端最后一轮中断或失败时，`visible_reply_refs` 可列出本页可见的较早答复引用。它只用于匹配当前线程已有的未读凭据，不产生新回执。缺少字段时保留既有阅读状态。阅读状态由各客户端维护，无需额外查询其他任务正文。

顶层 library 的 items_revision 根据授权范围内所有任务的标识、更新时间、展示标题和归档状态生成。已归档的历史项额外返回 archived=true。客户端不从 can_resume=false 推断归档。比较时不受输入顺序、搜索、排序或分页影响，供已打开的历史列表在轮询时决定是否重查。它不参与翻页期间的名称一致性判断，以免运行中的任务连续追加输出时反复打断翻页。

library 的 names_revision 只比较当前授权范围内的 Codex 显式名称，与查询词、排序和页码无关。标题索引改变时，已打开的搜索结果（包括空结果）与深页按原条件重新读取。翻页期间版本发生变化时，从首页重建一次。

library 的单项与 transcript 可带 desktop_running。library 的 desktop_active 是当前授权及筛选范围内、分页前具有活动线索的历史 session 键，便于刷新已加载的其他页。desktop_tasks 按置顶优先、轮次开始时间倒序取其中最多 60 条摘要，独立于历史页排序。状态仍为 history，不提供 active_turn，也不代表可以发送、追加或中断。缺少这些可选字段时沿用旧版行为。

工作区可以对获准的 log 使用 watch。首次查询可传 transcript.observation 作为 since，未变化只返回 cursor，变更后再返回经权限过滤的 snapshot。Codex 和 Claude 的比较包括原生记录的可接续状态。分支还核对父记录，游标不能用于授权。

### 按需翻页

catalog 的 `conversation_navigation` 表示支持对话目录。每次 `outline` 使用和 `transcript` 相同的默认页，先按当前授权裁剪，再仅提取 role 为 user 的已记录输入，排除拒绝、工具和实时片段。items 按时间正序，包含 position、index、target、text、timestamp、attachments 与 images 数量，prefix 和 clipped 表示摘要有省略。目录不下发附件句柄。查长文本时 query 最多 512 字节。没有命中也要按返回的 before 继续往前查，直到 before 为空。传给 `around` 的 before 是找到该条目的 outline **请求**游标，首页省略。响应 index 是 events 中的下标。target 与会话、授权、原生位置和可见内容绑定，不能代替授权。读不到原条目返回 STALE_BINDING 或原始游标错误，重新查目录后才能定位。只读操作不会恢复原生会话。

history 或 watch.snapshot 中有 before 时，可用 transcript(session,before) 取早一页，保留每页请求游标供 tool_detail 使用。position 仅用于同一绑定内衔接视图，before 缺失表示无可继续读取的页。partial 也可能表示记录损坏、超出保留窗口或尾行未完成。单会话授权只可翻该绑定的页，不能打开 log 或读取工具原文。

### 直连票据 v2

启用严格直连时，pair_start 返回的 ticket 包含 v=2、relay=false、to、rendezvous、token。to 里的候选地址仅允许不同于协调端 IP 的私有 IPv4 和 2000::/3 内的 IPv6。拒绝公网 IPv4 和中继地址。获授权的设备经 Iroh 调用 catalog 时可收到不带 token 的 direct_target，包括 scope_only=true 的查询。手机切换旧路线前要核对主机公钥，用同一设备身份验证 list，成功后才保存新路线。切换路线不会扩大授权。自建转发模式返回 forward_target，供手机判断选中的 IP 路径是否经过转发。无外部入口明确返回 null。旧主机未提供任何路径信息时，手机不根据私网 IP 猜测直连。BRIDGE_DIRECT_PAIR 接受 1、auto 或 0，未设时沿用旧策略，配置错误会拒绝启动。

auto 票据及 direct_target 增加 `"fallback":"forward"`，仍要求 relay=false，只能转发到 rendezvous。省略 fallback 的 v2 继续严格直连，未知值拒绝。旧设备必须主动选择新策略或重新扫码。只有白名单内的只读请求在传输错误时允许重试一次，拒绝授权不触发重试。写入结果未知时按原 ID 查询状态。

手机通信库按本次 QUIC 连接选中的路径，在 catalog 响应中补充 connection_path。值为 lan、ipv6、p2p、forward、relay 之一。无法识别时返回 null，界面只显示连接策略。about.network 表示主机配置，不能据此判断当前流量经过哪条路径。

探测帧全为固定二进制，带 16 字节随机数。ABQ2 带机主公钥前缀，ABC2 发挑战，ABR2 原样证明可回包。协调端沿机主管理通道送 ABN2，电脑以 ABH2 和独立票据登记，ABD2 给手机回送观察地址，ABP2 双向探测，电脑返回 ABA2 确认收到手机探测。协调模块不解析业务 RPC。协调帧不包含用户名称、会话、文件或审批。版本 1 的 relay、forward、LAN 保留各自语义。

[多用户中继协议](components/relay.md) 是独立的连接层扩展。v3 和 v4 手机配置均只信任指定服务。配对票据含 `v`、`relay=false`、`to`、`entry`、`token` 和 `service`。v3 的 `service` 含 `addr` 与 `ca`，v4 含 `addr` 与 `ca_sha256`，后者是根证书 DER 的 SHA-256，32 字节按无填充 Base64URL 编为 43 个字符。版本与字段必须匹配。机主 `pair_start` 返回 v4 时另附 `compat`，包含 v3 的 `ticket`、`size` 和 `bits`。两者共用同一入场券、配对令牌和截止时间，扫码或复制时只取当前 `ticket`。relay_manage、relay_join 等动作仅经本机 action 暴露，远端 RPC 不接受管理动作。
