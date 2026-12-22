# L2 · Antigravity 受管 ACP

[系统](../architecture.md) · [源文件](../../src/engine/agy.rs) · [服务黑盒](../../tests/desktop.py) · [协议夹具](../../tests/acp_stub.py)

## 进程和绑定

本机通过 new 创建一个 agy acp 子进程。也可显式指定已停止的原生会话 ID，请求恢复。恢复得到新运行绑定，旧授权不能自动转移。恢复后的历史初始标记 partial。当前无法直接加入用户另一个正在运行的 agy TUI。

| 阶段 | 代码位置 | 转换条件 |
|---|---|---|
| 握手 | Pipe::start、probe | 校验 ACP 版本。probe 完成后丢弃临时进程，认证需要另验 |
| 创建和恢复 | Managed::new | 校验支持的版本，恢复还要验证 resume 能力与返回 ID。仅在成功后加入 Host 持有的会话集合 |
| 空闲到活动 | drive | 可选模型先核对目录并等待设置结果，再写入 session/prompt。记录请求号与活动 marker |
| 活动中 | Pipe::read、View::update | 异步消费同一 session 的更新。并发 prompt 返回 BUSY。取消请求独立到达。interrupt 在读循环中比对活动 marker 后才可调用 session/cancel，旧版 cancel 只接受本机调用 |
| 结束 | drive | 只使用匹配请求号的回复清空活动标记并记录 stop_reason。进程异常退出时保留已有视图，未完轮次标 unknown |
| 关闭 | Host::handle | 仅本机可关闭非活动绑定。发送端全部释放后读循环结束，子进程随 Pipe 释放 |

## 修改协议时容易遗漏的事

- `select!` 可能在半帧到达时切换处理本机请求。缓冲区由 Pipe 持有。帧必须以换行结束且不超过 8 MiB。
- 模型设置和提交是两个原生调用。设置成功后若提交失败，不能推断模型已回滚。详情见 [模型与工具](../flows/model-tool.md)。
- 权限请求统一回复 cancelled。取消轮次只代表已经发出请求，最终以 history 为准。新增审批功能需要先改 [授权矩阵](../security.md)。

真实无凭据 CLI 覆盖握手与创建被拒。其余状态由可控 ACP 子进程验证。新增认证后实测必须分别记录 CLI 版本、认证前置条件、实际模型反馈和副作用，不能把一次握手计作完整对话。
