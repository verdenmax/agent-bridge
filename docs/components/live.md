# 实时输出与审批订阅

[适配器](codex.md) · [受管任务](tasks.md) · [协议](../protocol.md)

已有终端共用每个会话一个观察连接。stream 仅为已授权写入的客户端订阅输出，最后一次轮询后闲置约 20 秒释放。只有明确 observe 才转发连接上收到的审批与问题，订阅绑定发起者的授权版本。主动 detach、授权到期或变更、原生断线、线程关闭和主机退出会结束订阅。手机熄屏不触发 detach。受管任务的 stdio 连接随进程建立，不需要 observe。

Feed 保留当前输出与经过筛选的会话设置，用 cursor 请求最新临时视图，返回当前条目集合。append 为 true 时将 text 追加到相同 id 与 role 的上一段末尾，其他条目整段替换。只保留最近 64 个游标的长度索引，游标过期、截尾或新连接时返回整段。缺少本地基线时丢弃游标重新请求，最多 12 个条目、每个 64 KiB。显示回复、计划、公开思考摘要；命令和文件变更增量只给机主和工作区。完成后以 watch 返回的历史为准。迟加入、断线和快速结束的内容可能只见最终记录，不重放每个词。严禁转发隐藏推理。轮询无变化时只返回游标。

send --reviewer user 或 auto_review 需要决策与发送权限，由 Codex 自己评估和路由，可能影响同线程后续轮次，包括电脑端。仅指定 reviewer 时保留原沙箱与审批策略，Bridge 不代替用户应答。共享终端以原生回读为准，受管任务以 start/resume 的响应为准。切换失败或无法确认时不要自行放行。

显式 send --permission 通过同一个 turn/start 适配函数写入审批人、审批策略与沙箱。user 和 auto_review 使用 workspaceWrite、networkAccess=false 和 on-request。Windows 的只读回退遵循 [Codex 适配器](codex.md)的沙箱检查。full_access 使用 dangerFullAccess 和 never。终端策略可拒绝切换，按引擎回读显示。仅看到 never 不能推断已经完全访问。详见[授权边界](../security.md)。

alerts 只返回授权范围内待处理项的标识和种类。进入会话后重新取请求正文并由用户确认。电脑和手机可能同时操作，按原生请求 ID 清除，迟到的答复拒绝。原生请求结束、轮次结束和通道关闭会清理待办，Bridge 不再另设五分钟倒计时。断开订阅不会停止已在执行的本地任务。

双端客户端只在 stream 正常工作后为 watch 传入 settled，排除受管任务的临时文本，避免把同一段回复同时走快照和增量两条路径。流失效后恢复普通 watch。已发起的订阅向当前发起端和本机显示 detach，其他获批设备显示 receiving。持续设备授权与订阅的区别见[授权边界](../security.md)。
