# L2 · Claude Code 收件箱与历史

[系统](../architecture.md) · [源文件](../../src/engine/claude.rs) · [发言和恢复](../flows/send.md) · [真实终端测试](../../tests/claude.py)

## 两种证据来源

读取与发送使用不同路径，发言身份为 Agent Bridge 协作方。历史可见不保证能发言。当前 peer 通道不提供模型切换、无后续消息的纯停止或工具审批。

1. `scan → parse` 只选相同目录的交互进程。登记文件名中的 PID、记录内 PID、进程启动时间、会话 UUID 都需要对应。已验证版本和 peerProtocol、socket 类型与归属决定是否展示 send_peer。
2. `target → send` 每次重新定位运行绑定，再核对收件箱目录权限、已连接对端 UID 和 PID。send 使用 next，redirect 使用 now。临时回执 socket 随本次操作释放。
3. `read_history → record` 在 projects 下按 UUID 寻找唯一文件，校验会话 ID，只解析带完整换行的记录。先读 origin.kind=peer，再过滤其他 isMeta 行。若倒置顺序，会把真正的远端发言隐藏。
4. `seen → Host::lookup` 将本次 marker 与历史中的 origin.msg_id 关联。回执与历史都没有足够证据时保留 unknown。原生历史晚到可在 status 查询时修正。

## 忙时改方向

接收端版本 2.1.355 处于 busy 且存在 statusUpdatedAt 和 promptedAt 时，才将这两个时间与 UUID 合成为本次 busy 区间的 active_turn。redirect 独立授权，仍走 [命令账本](runtime.md)。连接前后比对忙碌区间，过期返回 STALE_TURN。实际投递与状态查询没有原子保证，最后一次查询后原终端仍可能先完成。消息可能进入下一轮。原生回执只证明投递，不能证明任意后台工具已经停止。

真实终端测试观察到未释放的模型连接关闭、下一请求包含新指令、电脑草稿仍能提交。不得把输入为空的 redirect 实现成纯停止。普通 send 保留 next 行为，不能自动改走 now。

## 官方 Remote Control 与模型

机主可在同一个已运行的交互终端执行 `/remote-control`，使用 [Anthropic 官方通道](https://code.claude.com/docs/en/remote-control) 的会话链接或二维码连接网页或 Claude App。需要符合条件的 claude.ai 登录与组织权限，使用自定义模型网关或 API token 的实验环境无法连接。模型选择器要求 Claude Code 2.1.238 或更高。官方连接独立授权，撤销 Iroh 不会断开它。不要将官方会话链接或凭据复制进设备授权和日志。

本项目没有代理 Anthropic 的控制连接。peer 发出的 `/model sonnet` 是普通协作文本，不能用作模型切换。真实测试对比本机用户确认 `/model` 前后的模型请求。history.last_model 仅从可见范围内的 assistant 原生记录提取，过滤合成消息。它能反映已用模型，不能预言下一轮，也不证明官方远端认证成功。SDK 的 setModel 和 interrupt 只应在持有相应 Query 的会话使用，不能用 resume 冒充操作原进程。

## SDK 的连接范围

[TypeScript Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript) 0.3.355 和 Claude Code 2.1.355 配套。SDK 适合由应用启动、持续持有 Query 的会话。当前产品不为运行中的 CLI 启动第二个推理进程。

- [SDK01](../../tests/claude_controls.py) 在独立 HOME 读到前台的第一轮。`resume` 使用同一个 UUID，设置 `persistSession: false` 避免写回。实际出现第二个 PID。SDK 选 Sonnet 后，原终端继续用 Opus，两个请求包含的后续消息不同。
- [SDK02](../../tests/claude_sdk.mjs) 让原终端保持在请求中。空闲的 Query 调用 `interrupt()` 能拿到回执。Query 忙时调用它，只有 Query 对应的 HTTP 连接关闭。前台请求仍在，原用户按 Esc 后可以提交原草稿。
- 一次性隔离实验中，向忙碌进程发送 SIGINT 会退出整个 CLI，修改项目和用户设置文件也没能切换原终端下一轮的模型。以上方法都不进入生产写路径。SDK 的网络客户端需要已有服务端连接信息，单凭本地 JSONL 的 UUID 无法建立该连接。

## 如何判断异常

| 现象 | 优先检查 | 禁止采取的捷径 |
|---|---|---|
| 能读不能发 | 认证版本、peerProtocol、socket 归属和设备权限 | 通过终端注入或另起一个会话写入 |
| 返回 PEER_REFUSED | 原终端的接收策略，denied 或 expired 的原生回执 | 更换通道绕过拒收 |
| 发送后缺少本人消息 | 角色应为 peer。检查 marker、半行、最近窗口和 partial | 按文字相等猜测已经送达 |
| 旧会话突然不可用 | PID、启动时间、UUID 和 socket 是否变化 | 只按路径复用旧授权 |

版本升级要同时跑正常、工具、拒收、旧版、打断、原生控制和 SDK 隔离七组。历史最多从文件尾读取 4 MiB，视图还会裁剪到最近 128 条事件。超出窗口的旧 marker 可能始终无法对账。关联 [账本](runtime.md) 和 [工具视图](../flows/model-tool.md)。
