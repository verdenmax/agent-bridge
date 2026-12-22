# L2 · Claude Code 收件箱与历史

[系统](../architecture.md) · [源文件](../../src/engine/claude.rs) · [发言和恢复](../flows/send.md) · [真实终端测试](../../tests/claude.py)

## 两种证据来源

读取与发送使用不同路径，发言身份为 Agent Bridge 协作方。历史可见不保证能发言。当前 peer 通道不提供模型切换、强制打断或工具审批。

1. `scan → parse` 只选相同目录的交互进程。登记文件名中的 PID、记录内 PID、进程启动时间、会话 UUID 都需要对应。已验证版本和 peerProtocol、socket 类型与归属决定是否展示 send_peer。
2. `target → send` 每次重新定位运行绑定，再核对收件箱目录权限、已连接对端 UID 和 PID。发送一个优先级为 next 的 peer 消息。临时回执 socket 随本次操作释放。
3. `read_history → record` 在 projects 下按 UUID 寻找唯一文件，校验会话 ID，只解析带完整换行的记录。先读 origin.kind=peer，再过滤其他 isMeta 行。若倒置顺序，会把真正的远端发言隐藏。
4. `seen → Host::lookup` 将本次 marker 与历史中的 origin.msg_id 关联。回执与历史都没有足够证据时保留 unknown。原生历史晚到可在 status 查询时修正。

## 如何判断异常

| 现象 | 优先检查 | 禁止采取的捷径 |
|---|---|---|
| 能读不能发 | 认证版本、peerProtocol、socket 归属和设备权限 | 通过终端注入或另起一个会话写入 |
| 返回 PEER_REFUSED | 原终端的接收策略，denied 或 expired 的原生回执 | 更换通道绕过拒收 |
| 发送后缺少本人消息 | 角色应为 peer。检查 marker、半行、最近窗口和 partial | 按文字相等猜测已经送达 |
| 旧会话突然不可用 | PID、启动时间、UUID 和 socket 是否变化 | 只按路径复用旧授权 |

版本升级要同时跑正常、工具、拒收和旧版四组。历史最多从文件尾读取 4 MiB，视图还会裁剪到最近 128 条事件。超出窗口的旧 marker 可能始终无法对账。关联 [账本](runtime.md) 和 [工具视图](../flows/model-tool.md)。
