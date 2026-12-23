# 电脑端运行架构

[分层索引](README.md) · [修改影响表](impact.md) · [接口契约](protocol.md) · [权限](security.md) · [准入](testing.md)

## 进程和所有权

每台电脑运行一个 Host，状态目录有独占文件锁。启动目录仅是未指定项目时的兼容回退值。发现阶段从上游的驻留线程和同用户进程登记取得目录，按会话绑定保存。创建、附件浏览、续聊、授权与原生写入都按目标目录校验。每个会话保留独立写队列，创建共用 @create 队列。不同状态目录之间没有共享去重账本，请避免启动多个写服务。

```mermaid
flowchart TD
  U["本机浏览器"] -->|回环地址和随机凭据| O["desk.Actions"]
  S -->|机主 JSON action| O
  O --> W
  L["本机 CLI"] -->|同 UID Unix socket| S["main.rs"]
  M["机主的另一台设备"] -->|Iroh 双向流| N["net.rs"]
  S --> W["wire.rs 解析业务操作"]
  N --> W
  W --> H["Host.handle 绑定身份和授权"]
  H -->|读| R["适配器快照"]
  H -->|检索与核验| F["账户历史 Library"]
  F --> R
  H -->|有决策授权的视图| V["Decisions 待处理请求"]
  V --> R
  H -->|发言| Q["每个运行绑定一个有界提交队列"]
  Q --> D["SQLite grant + command 事务"]
  D -->|首次获得派发资格| E["按绑定选择一条通道"]
  E --> C["Codex 共享 App Server"]
  E --> P["Claude 前台或后台的本机 peer 收件箱"]
  L -->|仅机主新终端| B["原生 claude attach，已有后台任务"]
  E --> A["受管 agy acp 子进程"]
  E --> T["受管 Codex stdio 或 Claude stream-json"]
  E -->|一次性答复| V
  T --> R
  C --> R
  P --> R
  A --> R
  R -->|返回前复核授权| H
```

配置[外部转发入口](components/clients.md)后，v1 票据让外部节点按来源双向转发加密数据报。启用[严格直连](components/edge.md)后，v2 票据只将外部入口用于协调，业务流量直达电脑。v2 可显式启用自动模式。手机通信库按设备和目标复用连接，先直连，必要时经同一入口转发。恢复探测只切换后续请求的连接，已发出的请求继续读取原流。所有路径由电脑验证终端身份与读写授权，管理幂等账本和会话内容。

| 状态 | 所有者 | 重启后的行为 |
|---|---|---|
| 原有 CLI、草稿、模型执行 | 原生 Codex 或 Claude Code | 服务不会停止它们。新服务重新验证原生实例 |
| 配对设备身份 | 私有状态目录的 endpoint.key | 正常重启沿用，密钥缺失时新身份要重新核对 |
| 设备授权、命令记录 | Store，进程内一个 SQLite 连接，阻塞工作放入 Tokio 阻塞池 | 写事务启用 WAL 和 FULL。未决 dispatching 转 unknown |
| 同一会话的提交顺序 | Host 按运行绑定创建消费者 | 内存队列不跨重启。仅已取得派发资格的请求有持久化记录 |
| ACP 进程、当前轮次、最近事件 | 每个 Managed 的单独任务 | 服务关闭时终止自己创建的子进程。恢复历史必须显式指定原生 ID |
| UI 视图 | 客户端和适配器的规范化快照 | 重读 history 或 transcript，后续用 watch 返回的 cursor 观察变化。当前没有持久的逐事件增量游标 |

## 一次远端发送的完整路径

可按 [入口与身份](components/edge.md) → [调度与账本](components/runtime.md) → [断线恢复表](flows/send.md) 查看实现约束。

1. Iroh 完成握手，服务从连接取得 Endpoint ID。仅接受 ALPN `agent-bridge/1`。本机入口另查 Unix 对端 UID。调用者不能提供自己的角色。
2. `wire::decode` 做字段检查，`Host::handle` 验证输入，`Store::access` 返回当前设备授权。先按意图和目标校验，之后才允许查询结果、入队或读取引擎。
3. `Host::submit` 查同设备的旧命令。新请求排入对应运行绑定的队列，每队 32 个等待位，最多 256 个队列。闲置 120 秒回收。模型运行期间可以查询状态或处理另一会话。
4. 队列消费者进入 `Store::begin`。同一 SQLite 事务复核目标、可写、有效期与修订，按设备和命令 ID 唯一插入摘要与关联 ID。提交事务是撤销分界点。只有插入者能调用适配器。
5. `Host::dispatch` 只走一个适配器，重查运行绑定。派发超时为 12 秒，不能由此推断未送达。适配器返回证据后 `Store::finish` 条件更新。客户端即使失去连接也要保留原 ID。
6. 状态读回和网络回应前复核授权。若授权已在提交后撤销，原生动作仍可能继续，但新读写已被拒绝。Claude 的 unknown 可按匹配的原生消息 ID 补证，其他通道无证据时保留未知。

`interrupt` 与 `redirect` 带目标轮次或忙碌区间和独立命令 ID，走与发言相同的授权、排队和账本，在原生派发前复核轮次。`new / close / cancel` 属于本机受管进程生命周期操作，不享有消息 ID 的幂等承诺。new 进入创建队列，拒绝重复恢复已受管的 ACP 会话。close 进入目标会话的写队列。请勿自动重试。原生 PC 可以绕过服务直接输入，跨端最终顺序由引擎决定。

## 适配器边界

### [Codex](components/codex.md)

已有终端只连接 `$CODEX_HOME/app-server-control/app-server-control.sock`。先检查 Unix 对端用户，再用进程身份与原生 thread ID 形成绑定。Linux 和 WSL2 将系统启动 ID、PID 和进程启动计数组合，macOS 使用 PID 和微秒级进程启动时间。分页读取驻留 ID，按 ID 读取轻量元数据，排除非交互线程和没有标题及预览的空闲预加载线程。实测原版 TUI 的 source 可能是 vscode，需结合 originator=codex-tui。历史先用 thread/read 核对身份，再用 thread/turns/list 分页。旧服务不提供完整页时回退到含轮次的 thread/read。发言前再次验证驻留和 thread/resume 返回的身份。忙时追加带 expectedTurnId。新消息选模型前读取目标提供商的目录。普通操作使用短连接，手动订阅审批使用限时连接，关闭本客户端不会调用 daemon stop。存在原生状态在校验后变化的竞态。

### [Claude Code](components/claude.md)

读取指定配置目录的 sessions 登记，核对前台交互或后台类型、工作目录、启动时刻、UUID 和收件箱进程。Linux、WSL2 和 macOS 都要求可核实的进程身份、受支持的 CLI 版本和 peer v1 收件箱才开放设备写入。后台另有仅限机主本地的原生 join 路径，共享输入框，不进入设备协议。历史恢复或 /bg 迁移不能沿用原授权。用随机消息 ID 与会话内 origin.msg_id 关联。peer 消息可能有 isMeta 标记，因此先识别 peer，再过滤其他内部记录。明确拒收不会切换到备用路径。普通投递 next 和忙时改方向 now 由不同的操作选择，详见[协作、证据与官方控制](components/claude.md)。

历史按 UUID 在 projects 下寻找唯一记录。每页读取至多 4 MiB 且只解析完整行，使用 before 向前翻页。半行和解析缺口用 partial 提示。每次按需重读，不持续追踪旧文件描述符。早期消息可能超出最近一页的对账窗口。

### [Antigravity](components/antigravity.md)

已有会话的本机查询和交互式加入由 main 直接进入 shared 模块，使用调用方账户和本机终端，禁止网络调用。它不经过 Host 的项目列表、授权或命令账本。活动对话可能属于其他工作目录，不能按原生 ID 发远端请求。

另一条路径由本机显式启动 `agy acp --disable-telemetry`，使用 JSON-RPC 行协议。每个会话一个受管子进程，协议读循环与控制请求并发。帧缓冲需要跨 select 取消保留。握手成功与登录可用分别验证。session/new、session/resume、session/set_model、session/prompt、session/cancel 和 session/update 由此处理。支持模型以服务端返回的 availableModels 为准。仅通过明确的单次许可选项处理权限请求，无适用选项返回 cancelled。协议错误或进程退出时，历史仍可读，未完轮次标 unknown。

## 暂未交付的边界

主机支持私有浏览器控制台、扫码与受限订阅，详见[双端组件](components/clients.md)。Android 支持主动开启后台待办提醒。暂无多用户建议区或持久事件回放。设备默认限一个会话，扩展权限见[工作区与用户决策](components/tasks.md)。原生来源未知、历史缺口、未认证版本或不支持的操作必须保守显示。未来要增加多机接入、其他引擎或分享时，先阅读[修改影响表](impact.md)的扩展步骤。

## 会话所有权与性能

| 资源 | 持有者 | 生命周期和并发约束 |
|---|---|---|
| 已运行的 Codex 线程 | 原本机 App Server | Bridge 绑定到具体进程与原生线程，共享一条实时观察连接，停止只针对当前轮次 |
| 新建任务 | 主机的受管任务表 | 首条消息才启动 Codex 或 Claude 子进程，后续轮次按原生 ID 恢复。Antigravity 持有 ACP 连接 |
| 写操作 | 会话提交队列和命令账本 | 同一绑定一次派发一个动作，一队最多 32 个等待项，其他会话可并行。新建操作用独立的创建队列 |
| 实时输出 | 每会话 Feed | 合并慢读者错过的帧，只缓存最近的字节偏移，断链回到快照。审批与命令绝不合并 |
| 手机传输 | 设备端点和目标主机 | 复用已确认可并发的 QUIC 连接，一次业务请求一条双向流。每条流重新授权，写操作不自动重放 |

这些约束来自 HFTSys 笔记中的单写者、批量逐条交付、增量与快照恢复和结果不确定性处理。服务用四个 Tokio 工作线程，文件扫描和数据库操作进入阻塞线程池。会话没有专属系统线程。发送被接受、模型实际收到材料和最终回复可见是三个检查点。测试同一请求的成功回执无法替代后两个断言。

## 会话调用接口

编排方只依赖 [createAgentClient](../ui/agent.js) 和动作契约。传输层由调用者注入，同一份参数经本机控制台或已配对机主设备到达 Host。会话引用由客户端和该客户端下的会话 ID 共同确定，不能只按会话 ID 跨主机寻址。引用不序列化身份，不授予新的权限，切换目标需要重新绑定。网页交互和自动化共享同一套业务操作。麦克风、复制、系统文件选择和安装确认属于设备交互，不能从会话请求触发。

这里仅抽象调用入口。没有引入 Agent 间发现、互连、转授权、跨机任务投递或好友分享。实现和示例见[客户端边界](components/clients.md)。
