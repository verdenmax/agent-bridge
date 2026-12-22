# L2 · 调度与命令账本

[上层架构](../architecture.md) · [一次发言](../flows/send.md) · [授权矩阵](../security.md) · [关联测试](../impact.md)

## 三种所有权

| 数据 | 唯一负责位置 | 约束 |
|---|---|---|
| 调用身份、允许的动作、返回时的权限 | [Host::handle](../../src/host.rs) 和 [Access::permits](../../src/store.rs) | 入口验证、落盘验证、返回复核覆盖不同时间点 |
| 待派发任务 | Host::submit 按运行绑定分队列 | 只在获取发送端时锁表。提交顺序取成功入队顺序。读和取消不排在模型回复之后 |
| 设备授权、派发资格和结果 | Store 独占的 SQLite 连接 | 写事务内不等原生 RPC。进程内共享连接通过阻塞池访问 |

Tokio 使用四个工作线程。按会话顺序执行的任务可以迁移到不同线程。单会话等待派发期间，其他会话可并行。原生 PC 用户可以与桥接端竞争，引擎仍需验证目标和当前轮次。队列上限与回收周期见 [运行架构](../architecture.md)。

## 表与状态

- `grants` 按 peer 唯一。目标、可写和可中断标志、期限与修订号一起替换。相同设备重新授权同一会话也产生新修订。已排队的旧请求不能沿用新权限。
- `commands` 以 (peer, id) 唯一，marker 跨命令唯一。摘要来自序列化后的完整操作。命令表没有正文，但仍保留关联元数据。授权撤销不能删除去重记录。
- `Store::begin` 在事务里再次确认授权并插入 dispatching。首次只有一个调用者得到 marker。重复请求需要比对摘要。`finish` 仅允许从 dispatching 更新结果，另允许 unknown 在找到原生记录后转 recorded。
- `Store::open` 在启动时将残留的 dispatching 标为 unknown。没有重放任务。迁移前检查序列化格式、旧主键、未决状态和同 ID 重试的一致性。

## 如何接入另一种有副作用的操作

先明确是否需要单独的命令 ID。当前只有 send、steer、interrupt 和 redirect 走账本，管理操作不享有相同恢复语义。核对 [wire](../../src/wire.rs) 的 target、message 和 validate，明确允许哪些设备调用。最后检查 Host::dispatch 的目标路由与 [各引擎能力](../../src/engine/mod.rs)。用 [并发、撤销与重启测试](../../src/acceptance.rs) 验证竞争结果。
