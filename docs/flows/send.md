# L3 · 一条发言从提交到断线恢复

[系统](../architecture.md) · [调度与账本](../components/runtime.md) · [状态字典](../protocol.md) · [修改影响表](../impact.md)

## 从点击到回显

网页和手机在点击时固定文本、附件及发送选项，立即腾空输入框并显示带状态的本地气泡。停止和本地命令不生成发言。页面记录发送前同内容的用户或协作消息位置，新位置的回显取代气泡。旧快照、助手引用和工具输出不能确认投递。即使回显先于回执到达，是否接收仍以原命令的账本为准。

明确拒绝、绑定失败或上传失败时撤销气泡，恢复原文。若已开始下一条草稿，保留当前编辑并提供未发送原文。投递不明时保留核对入口，查状态不会再次调用 send。切换会话不把临时消息带入另一会话，切换设备或丢失工作区范围时清空对应的本地状态。

## 从历史输入框开始

展示与打字仅需 library 和 transcript。用户点击发送时用独立 ID 调用 create(resume)，再向结果中的 session 执行一次 send。两条命令分别有账本，第二条按运行绑定排队。绑定失败、缺能力或切换目标不派发文本。超时后只查原命令，禁止按标题、项目或其他通道重投。

## 正常路径

设另一台设备已获准写入会话 S，准备提交命令 c1。它保留同一命令 ID 和原始意图，随后才发送请求。以下流程适用于 send、steer、interrupt 和 redirect。

```mermaid
sequenceDiagram
  participant C as 客户端
  participant H as Host
  participant D as Store
  participant E as 原生通道
  C->>H: 操作、S、c1、内容
  H->>D: 查设备权限与旧命令
  alt 已登记
    D-->>H: 原结果或 ID_CONFLICT
  else 新命令
    H->>H: 按 S 入队
    H->>D: 复核授权修订，事务登记
    alt 取得本次派发资格
      D-->>H: marker
      H->>E: 重查运行绑定并派发一次
      E-->>H: 原生证据或超时
      H->>D: 按 marker 保存结果
    else 被撤销或并发重复
      D-->>H: 拒绝或已有记录
    end
  end
  H->>D: 返回正常数据前复核授权
  H-->>C: 结果或拒绝
```

## 遇到中断时

| 中断位置 | 可见事实 | 恢复动作 |
|---|---|---|
| 进入队列前或正在排队 | 数据库可能没有记录。请求方断开不保证清除排队项 | 先查原 ID。NOT_FOUND 也可能表示尚未提交事务，不能换新 ID 自动重发 |
| 受管 Codex 建立会话失败，Bridge 仍在线 | 尚未调用 turn/start，返回 rejected 和具体原因 | 保留草稿。修正问题后由用户再次发送 |
| 登记后、调用引擎前重启 | 持久化的 dispatching 恢复为 unknown，原因为 DISPATCH_RESTARTED | 不自动派发。查原生历史并让用户判断 |
| 原生收到、结果未保存 | 与上一行在数据库中不可区分 | Claude 可以通过 peer marker 对账。其余引擎保留未知，不能靠相同文字推定 |
| 结果已持久化、回包丢失 | 同身份且仍获准时 status 可读 | 原 ID 同意图返回原记录，换文本、轮次、模型或目标会冲突或被拒 |
| 同时撤销或换授权 | 登记之前撤销能阻止派发。登记之后仍可能执行 | 拒绝后续未获准的读取。机主从原终端检查已派发效果 |

## 排查路线

先区分请求错误与返回数据内的 state。再检查 [Codex](../components/codex.md) 的 turn ID、[Claude](../components/claude.md) 的 peer marker 或 [Antigravity](../components/antigravity.md) 的 stop_reason。提交结果和模型完成状态是两件事。

验证时使用 [Rust 竞态与重启测试](../../src/acceptance.rs) 和 [主机端黑盒](../../tests/desktop.py)。除了响应内容，还要数原生调用次数，并验证另一会话仍能完成。排查真实项目时不要将用户消息、原生历史或私钥复制到测试报告。

## 其他客户端占用

create(resume) 或 send 都可能拒绝 WRITER_BUSY，包括预检后才取得锁的竞争。用户可以等待，或主动 create(fork) 复制已保存的上下文。两个选择都不自动发送原文。窗口关闭、超时或回执丢失时按原 ID 查询，不能让重试按钮偷偷重放写入。
