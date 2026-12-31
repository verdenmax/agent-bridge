# L3 · 模型选择与工具展示

[命令契约](../protocol.md) · [入口与视图](../components/edge.md) · [测试指南](../testing.md)

## 从用户操作到实际模型

以同一项“随消息选模型”能力为例，沿动作、下发、实际效果和下一轮四个位置核对。面向用户的客户端只显示引擎与设备共同允许的动作。

| 通道 | 用户可选范围 | 下发点 | 必须验证的证据 |
|---|---|---|---|
| [Codex](../components/codex.md) | 空闲时当前提供商的模型目录 | turn/start 携带 model | 回环模型收到的本轮模型与 PC 下一轮模型都发生变化。忙时不能借 steer 改模型 |
| [Claude Code](../components/claude.md) | peer 没有模型控制权 | Host 拒绝携带 model 的 peer 发言 | 界面不提供该动作。强行提交也应拒绝，不能把无效选项静默丢掉 |
| [Antigravity](../components/antigravity.md) | 受管会话的 configOptions 或 availableModels | 先用 session/set_config_option 切换模型并复核强度，传统目录使用 session/set_model，确认后发送 session/prompt | 用夹具核对实际使用的模型，错误选项不得进入 prompt。真实登录后效果尚待验证 |

模型请求的同一 ID 换一个模型属于不同意图。不要先无模型发送再补设模型。若设置后断线，先读状态和当前模型，再由用户决定下一步。

新建任务和 Claude 受管模式的额外选项见[配置与分支](../components/tasks.md)。

## 会话设置如何显示

- Codex 从最新 turn_context 同时提取 model、effort、approvals_reviewer 和 approval_policy。连接后优先使用 thread/resume 及 thread/settings/updated 的已知字段。审批人 user 或 auto_review 与何时询问是两个独立值。只有模型目录返回该型号默认强度时才标为默认。「恢复默认强度」只清除显式的 effort，保留所选模型，由引擎决定实际强度。
- Claude 按原生会话 ID 取非侧链的真实 assistant 模型与 perTurnEffort 或 effort，独立读取 user.permissionMode。过滤合成回复。权限模式不对应 Codex 审批人。
- 打开旧页仍以最新窗口为准。只取不超过 4 MiB 的完整记录，缺失值不从其他轮次、其他会话或标题猜测。用户切换会话清空旧的实时状态。读取这些字段不会触发接入，也不会向引擎发送模型与审批变更。原生配置可能在预览后变化。
- RES02 将预览与真实 CLI 恢复后的请求、引擎回读进行对照。UI16 保证展示明确值、切换不串值且不隐式覆写。

## 从工具事件到展示

1. 三个引擎各自解析原生事件。Codex 读 turn item，Claude 关联 tool_use 与 tool_result，ACP 关联 tool_call 与 tool_call_update。
2. [wire::tool 和 push](../../src/wire.rs) 在当前视图内按工具 ID 合并。结果先到时可补齐名称。重复的开始事件不能让已经完成的工具回到运行中。缺失 ID 时保留工具名，状态为 unknown。读取 Codex 和 Claude 存档时，配对结束后才用条目位置和原始记录摘要生成独立的只读标识，供有权查看详情的客户端按页读取。重复内容仍各自独立，不能凭顺序配对，也不能用此标识回答审批。
3. 客户端普通快照最多 128 项。适配器保留当前窗口内引擎实际提供的原始工具对象。project_view 剥离内部对象。单会话授权只有摘要，工作区和本机可见输入、输出和元数据的有界预览。tool_detail 按 UTF-8 边界每页最多 32 KiB，默认尝试遮挡敏感字段，raw 明确请求原始对象。翻页时若 revision 改变应重新读取。记录可能包含凭据。历史页向前读取，每页最多扫描 4 MiB，超长单行、历史缺口、引擎自身未返回的数据可能不可见。
4. 显示 done 只能证明观察到了完成事件。验证实际调用还要记录执行次数、输入和模型收到的结果。不能把展示完成当作授权证据。

网页和手机使用同一套工具预览。`fileChange` 的每个 `changes` 条目显示文件路径、变更类型和引擎返回的 `diff`、`patch` 或内容，并保留单条复制按钮。没有差异字段时才回退到该条目的有界 JSON，不能把整份调用输入当作普通文本重复展示。Markdown 中的 `http` 和 `https` 链接保留为外部链接，项目路径才进入文件授权解析。手机点击外部链接交给系统浏览器，网页使用新标签并拒绝带用户名或密码的 URL。

## 改工具时的最小回归

- [归并单测](../../src/acceptance.rs) 验证乱序、重复、无 ID、截断与 revision。
- [回显 MCP](../../tests/echo_mcp.py) 被 [Codex](../../tests/codex.py) 和 [Claude](../../tests/claude.py) 两个交互式终端调用。核对 PING 只出现一次，模型请求收到匹配的返回值。
- [ACP 黑盒](../../tests/desktop.py) 核对其他会话的更新、敏感输出和权限请求均没有被当作普通可见结果或默认批准。

如果增加跨轮的持久事件流，应先定义工具 ID 的作用域、代次与删除策略。目前同一快照中重复的工具 ID 会被视为同一次调用。
