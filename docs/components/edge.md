# L2 · 入口、身份与视图

[上层架构](../architecture.md) · [权限矩阵](../security.md) · [字段和错误](../protocol.md) · [关联测试](../impact.md)

## 先确定请求来自谁

| 入口 | 函数和输入 | 信任依据 | 能决定的事 |
|---|---|---|---|
| [本机服务](../../src/main.rs) | `serve` 读 owner.sock 的一行 JSON | 私有目录与 Unix 对端 UID | 直接处理 address 和 shutdown。action 进入本机控制台的 Actions，其余经 Host |
| [网络服务](../../src/net.rs) | `listen` 逐流读至 FIN，每连接最多 10 条并发流，服务最多 32 条连接和 64 个在途请求 | 握手得到的 remote_id | 仅转交 Host，身份字段不能由请求覆盖 |
| 本机 Claude 后台加入 | `claude-join` 在本地客户端解析，复核进程后替换自身 | 本机 TTY 与已验证后台目标 | 不入 Op，不开放给 Unix 或网络请求 |
| [公共操作](../../src/wire.rs) | `decode` 和 `Op::validate` | 枚举、字段和长度 | 校验语法。是否授权由 [调度与账本](runtime.md) 决定 |

本机并发上限 64，网络上限 32。任意一端都可能在回包之前断开。主机处理的限时与请求写入引擎的限时彼此独立。客户端需要保存命令 ID。网络返回仅放行短的大写错误码，其他内部错误归为 UNAVAILABLE。协议损坏或超限时还可能直接断流。

## 绑定与信息流

- `wire::identity` 组合系统启动标识、PID、进程启动时间，`binding` 再结合原生 ID。Claude 还包含收件箱路径，后台额外包含 jobId，受管 ACP 使用独立随机实例。进程重启后即使沿用原生会话名，也要重新发现并核对授权。
- `Info.actions` 是实例能力，Host 按授权裁剪。操作执行时必须单独校验。读取模型或历史时不能信任客户端曾看见某个按钮。
- `snapshot` 的 revision 只覆盖可见事件、活动轮次和 partial。工具摘要、文本截断和状态变化见 [模型与工具链路](../flows/model-tool.md)。公开分享需要另外生成可见内容和游标。

## 改动提醒

修改协议字段必须同时核对 CLI 参数、两种传输、旧命令的摘要、错误输出和展示状态。将一次性二维码接入时，先分离“找到主机”和“被机主确认”。不能直接把地址写入 grants。回归从 [双端黑盒](../../tests/desktop.py) 与 [解析和授权反例](../../src/acceptance.rs) 开始。

Mac 和 Windows 启动器直接选择网络模式。目录在创建任务时指定。无显式目录时用本机或 WSL 用户目录作为回退，兼容 Windows 的 AB_PROJECT 覆盖。启动路径不作为会话发现条件。Linux 启动脚本仍支持位置参数。

transcript 的 before 对调用者是不透明的整数。在线会话由 Host 派给已绑定引擎，log 仍须工作区授权。不得将工具原始数据随滚动页面直接下发。
