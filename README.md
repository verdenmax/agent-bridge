# Agent Bridge

Linux、macOS 和 Windows（原生 x64 或 WSL2）上的编程会话桥接服务。保持原版终端可用，在另一台受信设备上查看和继续工作。当前提供 Rust 守护进程、命令行客户端、电脑控制台与机主手机端。

[下载预发布版](https://github.com/verdenmax/agent-bridge/releases) · [电脑与 Android 安装指南](docs/releases/desktop.md) · [鸿蒙调试工程](mobile/harmony/README.md) · [iPhone 构建](mobile/README.md)

**准备修改代码？** 先读 [AGENTS.md](AGENTS.md)、[分层文档索引](docs/README.md)和[修改影响表](docs/impact.md)。[核心概念](docs/key-concepts.md)解释为什么这样做，[运行架构](docs/architecture.md)说明各层如何协作，[接口契约](docs/protocol.md)定义状态和命令，[权限边界](docs/security.md)列出远端可做的事，[测试指南](docs/testing.md)给出复现命令。

引擎升级后，Bridge 会重新检查协议和当前会话支持的功能。下表列出测试样本。新版本只要满足相同契约就能使用，具体操作看 `list` 返回的 `actions`。详见[兼容性判断](docs/architecture.md#适配器边界)。

| 测试样本 | 接入方式 | 可用范围 |
|---|---|---|
| Codex CLI 0.177.4 | 已驻留的共享 App Server 0.177.4、0.179.0 或 0.180.0 | 查历史、空闲发送、忙时追加与按轮中断、模型和强度、工具详情、改名、压缩、审查、实时增量、持续审批订阅、审批方式切换、图片和文本附件 |
| Claude Code 2.1.355 | 前台与后台的 inbox v1、JSONL，后台另可本机 attach | 协作消息、忙时打断并改方向、历史、最近回复模型、工具详情。2.1.198 已验证只读。普通 peer 不可切模型或审批 |
| Antigravity 1.5.30 / 1.6.2–1.6.4 | 受管 agy acp。可另检查本机共享客户端 | 按能力开放 CLI 历史、分支、追加指令和表单答复。模型、推理强度与权限模式按会话公布的选项展示。完整交互以协议夹具验证，真实 CLI 验证到登录边界 |

## Windows 原生测试版

在 [Desktop packages](https://github.com/verdenmax/agent-bridge/actions/workflows/packages.yml) 选择通过的构建，下载 windows 产物。解压其中的 `AgentBridge-Windows-x64.zip`，双击 `AgentBridge.exe`。打开「设置 → 引擎检测」核对当前选用的 CLI 和安装路径。Bridge 不自动安装或登录引擎。仅装在 WSL 中时，点「检查 WSL」确认发行版。原生版和 WSL2 版分别配对。Windows 上已打开的 Claude Code 终端只读，受管任务可以交互。详见[运行方式和限制](docs/releases/desktop.md)。

## 远程对话

在当前会话直接发送、追加或停止。支持附件的会话可用加号选择图片和文本。点消息中的文件卡片预览或下载，另授项目文件权限后还能打开回复引用的项目文件。详见[附件和项目文件](docs/components/files.md)。审批方式可以随下一条消息请求改为「由我审批」或「Approve for me」。已有终端需要主动开启「接收审批与提问」。Android 左侧菜单底部的设置可开启后台提醒。工具活动可以逐层展开，审批卡片单独显示。

在会话标题旁点文件夹，直接查看任务目录。要从手机查看其他目录，在电脑「设置 → 已配对设备 → 权限」中开启「允许浏览电脑文件」，选择「自定义目录」或「整台电脑」。保存后，在手机左侧菜单顶部点电脑名称旁的文件夹，查看已授权的位置。建议优先选择需要的文件夹。文件浏览只读，已配对设备不会自动获得整机文件权限。

预览右上角可以复制文字或图片。Markdown、HTML、CSV、TSV 可切换静态预览和源码。ZIP 可浏览目录、点开并单独保存文件，PDF 可点页码跳转、缩放并复制本页文字或扫描页图片。单独选择或粘贴 PDF 或 ZIP 时只在本机预览，保留原草稿，不会加入发给模型的附件。详见[文件预览](docs/components/files.md#预览与复制)。

默认配对一小时。仅在信任的私人设备上选择「直到手动撤销」。启用远程审批、停止、工作区以及文件读取时请分别核对权限。详见[授权边界](docs/security.md)和[实时输出](docs/components/live.md)。

## 扫码连接自己的手机

在 Linux 项目仓库运行 `cargo build --locked`，从任意工作目录执行下面的命令。电脑和手机在同一网络时可将 relay 换成 direct。relay 允许使用公共中继与地址发现，无需手动配置公网 IP。

```bash
~/tool/agent-bridge/target/debug/agent-bridge --network relay serve --ui
```

打开终端输出的本机私有链接。点击「配对手机」。选中在线实例时可只配对该会话。没有运行实例或正在看历史时，由电脑明确选择一个项目或整台电脑。使用 [Agent Bridge 手机 App](mobile/README.md) 扫码，核对两端的六位数，在电脑上确认时长与权限。默认只读，需要手机发言时勾选「允许发送消息」。中断或改方向要单独勾选。在「设置 → 已配对设备」撤销或调整文件和审批权限。主机与原 CLI 需要保持运行。详见[双端实现与边界](docs/components/clients.md)。

网页左下角「设置」顶部显示电脑端版本与平台。点击「检查更新」才访问本项目的 [GitHub Releases](https://github.com/verdenmax/agent-bridge/releases)，包括 Beta。发现新版后可打开发布说明、下载对应系统的安装包并查看 SHA256 校验清单。请先等受管任务结束，保留设备身份和状态目录，退出旧服务后再替换程序。网页随电脑端更新。

在「设置 → 引擎检测」检查本机能找到的 CLI。在「此浏览器」可以把发送快捷键从 Enter 改成 Ctrl + Enter（Mac 为 ⌘ + Enter），此时单按 Enter 换行。Shift + Enter 始终换行。偏好按浏览器和控制台地址保存，电脑端重启后若端口改变，请重新核对发送快捷键。

「设置 → 全局配对手机」可直接选择整台电脑，无需先打开会话。向上滚动自动补载可读取的历史。电脑端原生读取 Codex 的 .jsonl 和 .jsonl.zst，无需手动解压。查看账户额度时优先实时查询，在没有共享服务时也能使用已安装的 Codex 引擎。

收到邀请码后，选择「直连或邀请码」或用 `--network direct` 启动，在网页「设置 → 网络与中继」查看邀请并确认加入。Windows 原生版双击启动即可。服务端独立运行，设备配对和任务权限仍由各自电脑确认。部署与管理见[多用户中继](docs/components/relay.md)。

自建协调服务支持严格直连和自动模式。新版手机可在打洞失败时走同一入口的加密转发，并在直连恢复后自动切回。严格直连模式下打洞失败会明确报错。服务端集成和旧设备迁移见[网络入口](docs/components/edge.md)。有自建双向 UDP 转发入口时，参见[配对地址配置](docs/components/clients.md)。手机连接已有 Codex 或 Claude Code 时，选中它并点「配对手机」。点击「新建任务」默认使用 Codex。展开选项选择引擎、模型和推理强度。「默认设置」只影响以后新建的任务。手机从左上角打开会话与历史。已有 Codex 想接收后续审批和提问，请点输入框左侧权限菜单中的「接收审批与提问」。已有 Claude 收件箱仍需回原终端审批。新建 Claude 任务使用独立控制通道。

查看[工作区、受管任务与决策](docs/components/tasks.md)了解各引擎差异。桌面左栏与手机会话菜单可显示 Codex、Claude Code 和 支持列出并加载记录的 Antigravity CLI 历史，支持搜索、项目筛选及按更新时间、标题或项目排序。打开即可输入，首次发送时才接入原实例或恢复原任务。原目录丢失或记录损坏时输入区会提示原因。授权整机可跨项目操作。项目授权可查看该目录下的任务历史和原始工具记录，另授写权限才能继续或新建。仅授予自己的可信设备。

拖动左栏边线调整宽度。点标题展开会话菜单。运行时工具逐条显示，开始回复后自动收起，单个工具直接点开。输入区上方可展开子 Agent。新任务默认引擎、模型和推理强度在设置中修改，项目在创建时选择。

机主本地自动化可执行 `agent-bridge actions` 发现网页业务动作，通过标准输入调用。例如 `echo '{"op":"catalog"}' | agent-bridge action`。该接口与本机控制台同权，不应直接暴露给不受信任的 Agent。

## 本机运行

在 Linux x86-64 使用 Rust 1.96.0。保持已有 CLI 在原终端运行，另开一个终端在**本仓库**构建并启动服务，将 PROJECT 指向已有 CLI 的实际工作目录。

```bash
cargo build --locked
export BRIDGE="$PWD/target/debug/agent-bridge"
export PROJECT=/absolute/path/to/your/project
"$BRIDGE" serve --project "$PROJECT"
```

在仓库的另一个终端中执行如下命令。将 SESSION 替换成 list 返回的 session。服务默认只监听私有 Unix socket，状态目录默认在 `$XDG_STATE_HOME/agent-bridge` 或 `~/.local/state/agent-bridge`，可用 BRIDGE_STATE 指定独立的 0700 目录。服务与本机客户端使用相同的状态目录。自定义 CODEX_HOME、CLAUDE_CONFIG_DIR 时需在服务端设置为和原终端相同的路径。

```bash
export BRIDGE="$PWD/target/debug/agent-bridge"
"$BRIDGE" list
"$BRIDGE" history SESSION
"$BRIDGE" send SESSION '只解释当前进度，不改动文件' --id request-001
"$BRIDGE" status request-001
```

发送前选一个新 ID。断线后保留原 ID 查询，禁止把超时当成未执行。Codex 忙时从 history 的 active_turn 取 TURN，执行 `steer SESSION TURN '补充约束' --id request-002`。空闲时可调用 `models SESSION`，再用 `send SESSION '内容' --model MODEL --id request-003`。Codex 的选择还会影响 PC 后续轮次。

要停止已观察到的一轮，先用 history 读取 active_turn，再运行 `interrupt SESSION TURN --id stop-001`。Codex 以 last_turn.status=interrupted 为结束证据，受管 ACP 查看 stop_reason。过期的轮次直接拒绝。中断不保证已启动的外部任务被撤回。

Claude Code 2.1.355 忙时可从 history 取 active_turn，再执行 `redirect SESSION TURN '停止当前推演，改为只总结风险' --id redirect-001`。它会提交新指令并可能产生新模型费用。仅想排队请用 send。需要官方手机端的模型选择器时，在原终端本人输入 `/remote-control`，使用符合条件的 Claude 账户连接官方客户端。详见 [Claude 通道与边界](docs/components/claude.md)。

若 `list` 中本机 Claude 会话带 `claude_join`，机主可在另一终端运行 `"$BRIDGE" claude-join SESSION --project "$PROJECT"`。要求 PATH 中的 claude 为 2.1.355，且 CLAUDE_CONFIG_DIR 与原进程一致。此命令只打开已经在运行的官方后台任务，按 Ctrl+Z 脱离。两个终端共用草稿、模型和操作权限，需协调输入。手机通过 Iroh 仍只能执行获准的结构化操作。

普通前台可以直接收 peer 消息。需要多终端时可由机主自行执行 `/bg`，本次实验中原 CLI 退出且后台进程与会话 ID 都发生变化，需要重新 list 与 grant。Bridge 不自动迁移。SDK 的 resume 也会启动独立进程。

若使用 Antigravity，先用 `probe` 查看 agy ACP 的 `protocol`、`managed`、`history`、`resume`、`fork`、`images` 和 `steer`，再在已正常登录的本机环境执行 `new`。额度、协议兼容性和账号是否允许新建任务需要分别确认。可用 `new --resume NATIVE_ID` 显式恢复已停止的历史会话。不要把恢复当作连接任意已运行的 agy 终端。关闭服务会结束自己管理的 ACP 子进程，不会终止原有 Codex 或 Claude 终端。

## 加入已有 Antigravity 共享服务器

本机的 `agy --help` 需要提供 `--server` 和相应的 `--conversation` 或 `agentview` 入口。在对应工作目录打开第二个终端，执行以下命令。保留原终端，两个命令都不经桥接服务，也不向网络设备公开全局会话。

```bash
"$BRIDGE" agy-active
"$BRIDGE" agy-join
```

前者列出本机账户的活动对话 ID 与共享服务状态。后者通过 `agy --server agentview` 打开原生选择器。明确知道目标在该共享服务上时可用 `agy-join 完整UUID`。只有 active 状态无法证明可共享，独立进程或 IDE 也可能持有会话。没有运行中的服务则拒绝，助手不会自动安装、登录或启动服务器。此入口只支持本机交互。实测范围见[适配说明](docs/components/antigravity.md)。

## 另一台本人设备

1. 主机启动时使用 `--network direct serve --project PROJECT`，或者使用 `--network relay` 允许 Iroh 中继与地址发现。网络只在显式启用时监听。
2. 在主机另一个终端执行 `--qr address`，二维码与输出的 data 是主机地址。客户端用独立状态目录执行 `identity`，通过可信渠道核对其公钥。
3. 电脑执行 `grant PEER SESSION --seconds 900`。默认只读。本人完全信任的设备才可加 `--write`。需要 interrupt 或 redirect 时还须加 `--interrupt`。重新授权同一设备会替换原范围。
4. 客户端运行 `--to '地址的 data JSON' list`。跨网需要中继时另加全局 `--network relay`。客户端只能访问获准的会话。主机使用 `revoke PEER` 取消后续访问。

地址二维码本身没有权限。此 CLI 地址码和控制台临时配对码互相独立。当前不提供好友分享、通用终端或自动批准功能。保持电脑清醒在线。会话文本可能敏感，写权限能间接触发主机工具。先读[权限边界](docs/security.md)。

## 开发检查

```bash
cargo build --locked
python3 ci/check_docs.py
python3 ci/admission.py --host-only
```

完整检查由 [GitHub Actions](.github/workflows/admission.yml) 安装固定版本的六个 CLI 工件和一个仅供测试的 Agent SDK，在临时用户目录运行真实交互式终端与本地模拟模型。具体哪些检查使用真实进程，哪些使用夹具，见[测试指南](docs/testing.md)。

## 通过 SSH 使用另一台电脑

在电脑网页打开「设置 → 设备与连接 → 执行设备」，添加已配置免交互登录的 Linux 或 Windows 主机，选择后即可使用该账号下已安装的引擎。手机配对确认时可以只选本机、只选 SSH 设备或同时选择。查看 [准备条件、切换和撤权](docs/components/ssh.md)。
