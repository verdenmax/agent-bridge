# 从哪一层开始读

Agent Bridge 让机主从另一台受信设备继续电脑上的编程会话。电脑负责运行引擎、保留原生权限和核实操作。客户端提交意图并展示观察到的结果。当前提供 Linux 服务、参考 CLI、电脑控制台和机主手机接入，好友和其他 Agent 的协作不在本版范围。

## 五层文档

| 层级 | 要解决的问题 | 阅读入口 | 哪种改动要更新这里 |
|---|---|---|---|
| L0 产品 | 谁需要它，哪些约束不能丢 | [最初的约定](key-concepts.md) · [现在如何使用](../README.md) | 产品范围、用户身份、信任关系或支持范围变化 |
| L1 系统 | 进程、状态和权限分别归谁 | [运行架构](architecture.md) · [权限边界](security.md) | 组件边界、部署拓扑、并发或信任模型变化 |
| L2 组件 | 模块接收什么、保证什么、不能做什么 | [任务与用户决策](components/tasks.md) · [机主双端](components/clients.md) · [SSH 执行设备](components/ssh.md) · [入口与视图](components/edge.md) · [调度与账本](components/runtime.md) · [Codex](components/codex.md) · [Claude Code](components/claude.md) · [Antigravity](components/antigravity.md) | 接口、状态所有者、原生协议或支持版本变化 |
| L3 操作 | 一次请求如何跨层，在哪一步会失效 | [命令与字段](protocol.md) · [发言与断线](flows/send.md) · [模型和工具](flows/model-tool.md) | 请求语义、错误分类、恢复或展示行为变化 |
| L4 代码和证据 | 改哪个函数会影响谁，怎么证明确实可用 | [修改影响表](impact.md) · [测试指南](testing.md) · [必测清单](../ci/cases.txt) | 增删源文件、改变依赖、测试方法或准入范围 |

## 按任务选择最短路径

- **第一次接手**。从 L0 的问题出发，阅读 L1 的图，跟随 [一次发言](flows/send.md) 走到引擎。注意原进程和受管进程的关闭权不同。
- **从一个文件开始**。在仓库根目录运行 `python3 ci/check_docs.py --impact src/engine/claude.rs`。先读打印出的模块说明，再检查直接关联和反向引用的文件，最后按 L4 复测。无需先构建。
- **从一个症状开始**。收不到回复先按 [断线表](flows/send.md) 区分请求、原生受理和实际效果。展示与引擎不一致时对照 [模型和工具](flows/model-tool.md) 查原生证据和视图转换。
- **跨设备或分享**。先定 [谁能看到和执行什么](security.md)，再改 [网络入口](components/edge.md) 与 [授权事务](components/runtime.md)。连接、授权和可发布内容分别设计。

## 维护方式

同一个事实只在最具体的一层详细描述。上层保留原因、限制和链接。改动从最近一层开始，往上检查是否影响承诺，往下检查实际实现和反例。引擎探测、夹具行为和真实端到端结果分别标注。文档和代码若不一致，先复现，再一起修正契约、实现和测试。

新增文档从本索引或已收录页面链接，新增 Rust 文件在影响表登记。CI 会检查可达性、路径、测试编号和实际 CLI 命令，文字语义和设计取舍仍需评审。回到[仓库开发入口](../AGENTS.md)。

[实时输出、审批订阅与提醒](components/live.md) 说明临时视图、审批路由和断线处理。

[附件与项目预览](components/files.md) 说明上传、文件授权和目录边界。

共享网络服务看[多用户中继](components/relay.md)。中继管理和电脑上的任务访问授权分别由不同端点决定。
