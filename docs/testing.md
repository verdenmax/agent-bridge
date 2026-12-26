# 开发与准入

[修改影响表](impact.md) · [必测集合](../ci/cases.txt) · [工作流](../.github/workflows/admission.yml)

## 开发前的影响查询

在仓库根目录运行 `python3 ci/check_docs.py --impact src/engine/agy.rs`。该模式只读取文件，无需构建。完整文档检查会额外验证从 AGENTS.md 可达的文档、源文件上的 Guide 路径、依赖、准入编号和编译产物的命令清单。文档检查发现没有映射的模块时，请补充关联文件与真实测试，避免空占位。

## 最短开发循环

Rust 1.96.0，Linux x86-64，Python 3.11 以上。使用普通用户运行。对于非默认 target 目录，将 BRIDGE_BIN 指向编译出来的 agent-bridge 可执行文件。首次拉取 Cargo 依赖需要联网。运行测试时不要传入生产配置。

```bash
cargo fmt --all -- --check
cargo clippy --locked --all-targets -- -D warnings
cargo build --locked
python3 ci/check_docs.py
python3 ci/admission.py --host-only
```

host-only 运行生产模块的 Rust 测试、真实守护进程、两端 Iroh、本机客户端、SQLite 重启与协议夹具。host、clients 和 screens 的守护进程共用[隔离的 PATH](../tests/bridge.py)，其中只有 Python、ACP 夹具和只回答模型目录查询的 Codex stdio 替身。不会调用电脑上已安装的引擎。使用可写、足够短的 Unix socket 路径。临时盘受限时设置 LAB_TMPDIR 和 TMPDIR。

### Codex 混合版本

基线用 CLI 0.177.4 自带的共享服务。每次启动均核对 cliVersion 和 appServerVersion，包括 macOS 和 Android 模拟器所用的基线。Linux 完整准入还需两个独立的升级包，先在临时 HOME 内启动指定服务，再启动旧 CLI。三种组合复用发言、工具和中断断言。

| 共享服务 | 完整发行包中的 bin/codex | 测试命令 |
|---|---|---|
| 0.177.4 | PATH 上的 codex | `python3 tests/codex.py` |
| 0.179.0 | LAB_CODEX_SERVER | `python3 tests/codex.py --updated-server` |
| 0.180.0 | LAB_CODEX_SERVER_180 | `python3 tests/codex.py --server-180` |

每条命令各运行三次，先按表执行，再分别加 `--tool` 和 `--interrupt`。升级组合的编号带 @0.179.0 或 @0.180.0 后缀。完整桌面工作流通过 `TEST_UPDATED_CODEX=1 bash ci/bootstrap.sh` 下载并校验两个升级包，本地运行完整套件也要设置两个服务路径。

### 完整运行

完整套件需要 Node.js 20 以上和 LAB_SDK_ENTRY 指向官方 @anthropic-ai/claude-agent-sdk 0.3.355 的 sdk.mjs。SDK 仅用于测试。CI 核对压缩包哈希以及 SDK 清单中的 Linux CLI 哈希。在 Python 环境安装 `aiohttp==3.13.3 playwright==1.57.0 zxing-cpp==2.3.0 pillow==11.3.0`，确保 PATH 中有 Chromium 或 Google Chrome。运行 `cargo build --locked --manifest-path mobile/core/Cargo.toml`。自定义 target 路径时把 MOBILE_LIB 指向生成的 libbridge_mobile.so。让 PATH 上的 codex 指向 0.177.4 完整发行包内的 bin/codex。共享服务需要 codex-package.json 和配套组件，单独的可执行文件即使能输出版本也可能无法启动。CI 固定使用 agy 1.6.2，同一组本机套件也可验证 1.6.3。1.5.30 只支持单独验证受管 ACP。LAB_CLAUDE 和 LAB_OLD_CLAUDE 分别指向 2.1.355 与 2.1.198 的官方 Linux 可执行文件。GitHub Runner 由 [bootstrap.sh](../ci/bootstrap.sh) 下载校验。该脚本只为一次性 Runner 准备，在本地用临时目录设置 RUNNER_TEMP、GITHUB_PATH 和 GITHUB_ENV 后也可以执行，注意把生成的环境变量应用到后续步骤。

```bash
python3 ci/admission.py --report /tmp/agent-bridge-result.json
```

如已将主分支的 ci/cases.txt 导出到单独文件，传 `--base 文件名` 可核对未删除任何旧检查。旧版基线允许缺少新套件，当前基线仍须列齐全部套件。旧套件或旧 ID 丢失时阻断。工作流在任务摘要列出每个套件通过的检查点。文档检查还核对下表中的套件清单和数量。测试输出以检查点计数，共用一次进程的多个断言并非互相独立的实验。程序会拒绝空集合、重名、漏项、被忽略的 Rust 测试、优化掉 Python 断言和非零退出。CI 每个 PR、合并队列、main 推送以及手动触发均执行。托管仓库仍须将 desktop-admission 设为分支必需检查并保护工作流本身。

PAIR07 在空项目用真实移动核心申请工作区，验证错配、漏勾、只读、创建后可见、越权拒绝与撤销。Rust 同时检验跨项目隔离和禁止无目标降权。

LIB03 验证全量排序、错误参数与跨项目拒绝。工作区用例覆盖置顶幂等、跨端可见、只读和越界拒绝。预览后即使日志仍在同一个 inode，改写为另一项目也要拒绝读取。预览和分配后损坏的日志不会触发首轮。TOOL10 检查第 96 条可见记录的工具调用与结果仍可一起读取。RES01 在 Codex 三版服务和 Claude 真 CLI 上分别验证运行实例复用、已关闭会话恢复和原上下文保留，使用回环模型核对请求。Codex 同时验证原终端和等待回答的任务拒绝关闭，空闲绑定断开后返回原历史。NET02 检查手机不能关闭受管绑定。

回环模型默认返回文本。提问、审批、暂停和分段输出由相应场景显式开启，避免共享测试因请求序号变化意外等待审批。

REC01 检查一轮失败后的下一条显式消息。Codex 使用原版共享服务和回环模型，Claude Code 使用受管 CLI，Antigravity 使用返回错误后仍存活的 ACP 夹具。Windows 原生包还验证受管 Codex。POL08 用真实设备密钥验证授权前拒绝、整机授权后切换完全访问、切回工作区和撤权后拒绝。核对原生设置回读、消息次数和输入框，不执行不受限的系统命令。Windows 的受管测试在临时用户目录中先不配置沙箱，再启用沙箱，验证退出完全访问后分别回到 readOnly 与 workspaceWrite。Linux 和 macOS 还运行共享终端路径。共享服务模拟器覆盖 systemError 与最新轮次冲突，受管启动模拟器覆盖未知状态，拒绝时均不得派发消息。

RES03/claude 在 Linux、macOS 和原生 Windows 使用当前测试进程的身份与模拟登记，验证目录切换和旧授权失效。没有收件箱的登记不会取得发送能力。

RES03/codex 使用可更换目录的共享服务夹具和真实手机通信库，验证同一线程只加入一次、旧标识与旧审批订阅失效、双向项目隔离和单次派发。双端菜单契约用不同的 Windows 路径和标题验证搜索、筛选、去重与可操作入口。

用原版服务复核时沿用 tests/codex.py 的临时 HOME、回环模型和清理流程。在目录 A 完成一轮，保留原生线程 ID、实时标识和历史标识。退出测试终端，在同一共享服务上用 thread/resume 指定目录 B。先用 thread/read 确认已切换，再用旧历史标识请求 create --resume。应得到目录 B 的实时入口。旧实时标识发言应返回 STALE_BINDING，新入口发言应保留首轮上下文，模型只增加一次请求。

RES02 对照真实 Codex 与 Claude Code 的历史设置及恢复后的实际模型请求，另外验证 Codex 审批人及推理强度。UI14、UI15、UI16 在双端浏览器验证空列表配对、历史筛选与延迟发言、错误提示、草稿以及具体设置展示。浏览器通过暂停绑定、发送和回执验证先显示后确认、同文重发、快照先到、拒绝恢复及保留下一条草稿。用事件先后关系断言，避免依赖 CI 机器的帧率。原生接续由 RES01 与 RES02 独立验证。

eng_instance_identity 区分独立分支和写回原终端。Windows 用隔离的安装记录通过创建预检，再验证项目移动后不会启动引擎。

Windows 安装识别的通用准入在临时目录检查多来源选择、失效覆盖、缺失程序、路径隐藏与发行版列表解析。浏览器检查缺失提示、切换引擎保留草稿和机主检查入口。Windows 包测试先隔离 PATH，只留无效脚本，确认创建失败且无空任务。再用会提前退出的程序确认 CODEX_EXITED、查询回执一致且没有模型请求。在创建和首条发言之间将旧程序替换为目录，安装固定版本的 npm 程序，不手动刷新。用回环设备提交两次同 ID 的消息，只允许一次模型请求。撤权后拒绝查回执。关闭绑定、重启服务并恢复原生 PATH 后，在原会话发送第二条，模型输入必须保留第一条。只有在 Windows 上运行解压后的程序才算通过原生准入。真实商店包和 WSL 发行版仍需对应机器验证。

TASK02 用同一空任务模拟 Codex 提前退出、返回无效或截断数据、缺失会话 ID 和拒绝登录，核对错误分类、历史无回显、未派发和按原 ID 查询不重放。另对照模型目录损坏和模型确实不存在。Rust 的 send_restart_never_replays_uncertain 检查重启原因与后续对账。浏览器用例核对草稿、具体提示和查询状态按钮，并检查首条消息没有并行触发第二次模型探测。

## 当前覆盖

| 套件 | 检查点 | 证据来源 |
|---|---:|---|
| rust | 27 | 真实解析器、授权、SQLite、命令竞态、进程身份、视图、工具关联 |
| host | 34 | 生产二进制、真实本机 Iroh 两端、ACP 子进程夹具、重启和伪造字段拒绝 |
| agy-shared | 3 | 真 CLI 空目录、无服务器及认证拒绝。正向参数与交互终端使用替身 |
| agy | 2 | 真 agy ACP 握手、无凭据时创建会话被拒 |
| codex、codex-tool、codex-interrupt | 26 | 原版交互终端、真实共享服务、模拟 Responses、回显 MCP |
| codex-updated、codex-updated-tool、codex-updated-interrupt | 26 | 旧 CLI 连接已独立更新的共享服务，复用全部 Codex 断言 |
| codex-180、codex-180-tool、codex-180-interrupt | 26 | 同一组终端与交互断言，校验实际共享服务为 0.180.0 |
| claude、claude-tool、claude-refuse、claude-legacy、claude-redirect、claude-native | 21 | 原版终端、真实收件箱、模拟 Messages、回显 MCP、拒收和旧版 |
| claude-sdk | 2 | 真实 SDK 恢复历史、两个进程独立切模型与中断、原草稿保留 |
| claude-background、claude-migrate | 6 | 后台会话与两个真实 attach 终端、原生迁移、Iroh 写入及隔离 |
| clients | 13 | 真实手机通信库和主机、二维码、回环 UDP 转发与直连协调、越权、撤权与活动订阅 |
| screens | 25 | Chromium 双视窗、确认、发言和工具、切模型、重新连接、中断与撤权 |
| phone-cli | 1 | 真实 Claude 前台、独立手机端密钥、扫码、协作收件、断开与原有草稿 |
| relay | 5 | [独立中继](components/relay.md)的兑换、时间与流量边界、实时隔离及双机手机扫码 |
| 合计 | 217 | 另外检查 Rust 格式与 Clippy、JavaScript 语法和文档完整性 |

UI26 用已配对的手机界面上传图片和文本，再从另一台客户端的消息视图下载。核对字节、缩略图、Windows 与 Unix 路径、行号、代码块和外部 URL 的处理。原生 WebView 共用 menu_contract.js 检查消息附件卡与项目内外路径的区分。系统保存选择器用接口模拟，实机另测取消、选择位置和重新打开。FILE01 与 Windows 原生准入共用 file_chunks 检查文件变化、续读和路径拒绝。Windows 也从单会话手机授权发送和读取文本附件，并验证项目文件拒绝与撤权。FILE02 在各 Codex 版本验证实发、历史回读和跨会话隔离。TASK01/claude 检查受管文本附件，Antigravity 的图片输入由声明支持的 ACP 夹具验证。

DEC06/codex 在三个版本组合里先核对原生 CLI 导出的 ServerRequest 清单。请求方法增减时，需核对交互和保留给原客户端的边界，再更新往返测试。随后用合成模型目录启用异步提问。真实受管 CLI 发出三个选项，远端读取并发送普通回复，关闭受管连接后再次从日志核对。共享服务版本只改变原终端，不改变受管 CLI 版本。Windows 原生包也用相同的 async_question 在独立用户目录中检验读写和历史。UI25 在两个视口复核输入草稿、历史卡片、文字不能伪造请求。原生 WebView 共用的菜单测试也覆盖请求并存、选择、清除与仅原终端可处理的提示。

native_interactions_round_trip 对照三引擎原生请求与回包，涵盖权限、阻塞式提问、可选项、表单、取消及拒绝。需要原生回执的交互继续由 DEC01 至 DEC05、Claude 与 ACP 测试覆盖。合成帧可验证协议转换，无法替代第三方服务和真实设备的验证。

PAGE01/codex 在同一轮内跨越多批条目，首屏和翻页之间追加新消息，在旧页模拟超过单帧上限的响应，验证缩小批次后不重发消息，检查顺序、时间、锚点和本地回退不丢行、不重叠。eng_instance_identity 也检查 Claude 失效套接字，ACP 主机准入区分切换模型时断线和发出请求后没有回执。

SEND13/codex 用共享服务协议夹具模拟超过 16 MiB 的全量历史。发送前不得下载历史，写前断线明确拒绝，写后丢回执保持未知，相同请求 ID 都不重复派发。真实共享服务的三个版本再验证追加、停止、审批和正常发言。

AG09 至 AG11 单独运行 `python3 tests/shared.py`，见[共享终端验证边界](components/antigravity.md)。

[移动端工作流](../.github/workflows/mobile.yml) 另有两项安装后的 Android 13 模拟器检查，见 [Android 入口](../ci/android_ui.sh) 和[真实终端断言](../tests/android_ui.py)。分别验证 Codex 和 Claude Code 已启动时，机主界面配对、消息与回复、撤权清屏和原草稿提交，Codex 还覆盖模型切换。双架构打包、签名、资源、JNI 导出及 macOS 的 iPhone 无签名构建也在移动端工作流执行。移动端任务单独报告，不计入桌面准入总数。复现见 [移动端](../mobile/README.md)。使用 `python3 tests/phone_cli.py` 复现 LIVE03，确保真实终端先启动、机主手机后加入，服务退出后原输入框仍能提交。

使用 `python3 tests/clients.py` 与 `python3 tests/screens.py` 单独检查机主配对和浏览器双端。二维码由像素解码。NET02 使用回环 UDP 转发器，断言票据只有指定入口且不启用公共中继。核对两端数字，验证授权前拒绝、只读限制和撤权。该测试不依赖外部部署，不能代替真实移动网络验证。测试的手机端采用与应用共用的 HTML、JS 和 Rust 代码，原生相机、存储和 WebView 桥由测试替身提供，模型和工具来自隔离 ACP 夹具。禁止在日志中输出真实控制台 URL、配对内容或密钥。

用 `python3 tests/claude_background.py` 复现 BG01 至 BG04。先启动普通终端、独立后台任务与第一端，再启动 Bridge。覆盖普通前台和过期绑定拒绝、只向后台目标投递、第二端选模型影响第一端、共享草稿、Esc 停止与第二端脱离。附加 `--migrate` 复现 BG05 和 BG06。主动执行 /bg 后须重新授权，随后验证新目标上忙时改方向的实际请求。两个场景均在独立配置目录创建、关闭自己的临时后台服务。

用 `python3 tests/claude_controls.py` 复现 SDK01 和 SDK02。一个前台终端与一个禁用持久化的 SDK Query 同时请求回环模型，以连接关闭和下一轮请求为判据。

RED01 至 RED03 通过真实 Claude 2.1.355 检查改方向时旧请求断开、按新消息发起下一轮、权限与草稿。MOD06 对照真实 PC 切模型与 peer 文本，RC01 验证临时 API token 不能启动官方远控。用 `python3 tests/claude.py --redirect` 与 `python3 tests/claude.py --native-controls` 分别复现。官方账号的正向远控未经实测。

INT01 至 INT03 覆盖真实 Codex 跨端指定轮次中断、旧轮次拒绝、授权、去重和保留草稿，ACP 夹具覆盖活动 marker 及撤回路径。单跑 `python3 tests/codex.py --interrupt`。

界面准入通过桌面和手机标题菜单从运行中及空闲的 ACP 会话创建分支，核对父任务未中断、子任务引擎正确、草稿未发送。

AG01 对应协议和版本。夹具对照初始化失败、未验证版本和创建请求后断线，验证 Windows 换行、编码标记和回执边界。AG02 检查新建、显式恢复和重复恢复返回 BUSY，AG03 模型目录及切换，AG04 忙时拒绝，AG05 取消，AG06 权限请求默认拒绝，AG07 关闭、重启与旧绑定，AG08 未授权拒绝。NET01 检查 Iroh 本机真实端点，PAIR、POL 检查设备授权与隔离，ENG 检查已有进程、草稿和断开，SEND 检查幂等及并发，MOD 检查模型语义，TOOL09 检查同一工具在两种真实 CLI 中调用一次并将正确结果送回模型侧。

### 复现和修改

- 单跑入口为 `python3 tests/desktop.py`、`python3 tests/desktop.py --real`、`python3 tests/codex.py`、`python3 tests/claude.py`。两个对话驱动可加 `--tool`。Claude 还可分别加 `refuse` 和 `old`。
- 测试先启动真实终端，再启动服务。PTY 仅模拟用户的电脑输入，所有远端发言都经过生产二进制。模型请求中的标记、PC 回车、MCP 单次调用记录是独立证据。模型夹具不使用真实 API 密钥，未实施全系统网络隔离。
- 每个新行为先写一个最小场景，复用现有驱动。测试通过后输出唯一 ID，并在 ci/cases.txt 添加相应目标。共享概念尽量复用同一编号加引擎后缀。不要给一个仅执行握手的测试登记完整会话能力。
- 新增模块同时更新 docs/impact.md。新增 CLI 命令同步更新 docs/protocol.md。文档检查发现文件、命令或锚点漂移时，要修正真实契约及引用。
- 当前证据不覆盖实际云推理、登录后的真实 Antigravity 完整一轮、PC 所有审批路径、真机 WebView、移动网络、中继连通率或真实多人分享。初始规划的 136 条产品场景包含未来功能，不能算入本仓库已执行数。

## 桌面平台与发布

Windows 打包在编译、测试与归档、准备 Codex 和解压包验收四个阶段记录公开进度，只写固定阶段名。下载设连接和传输超时，原生验收设五分钟总等待上限，优先保留失败位置。超时不算通过。

[分平台构建](../.github/workflows/packages.yml) 在两种 Linux 架构运行主机测试，并用[启动测试](../tests/launch.py)检查 Linux 与 WSL 内部脚本在复杂路径下的行为。Mac 在 Apple Silicon 编译并检查通用二进制，运行主机、Codex 和 Claude Code 默认终端场景。工具、中断和升级组合另由 Linux 完整工作流验证。Intel Mac 只做交叉编译和架构检查。Windows x64 在 Windows Server 2025 原生编译并运行 Rust 测试。[解压测试包](../packaging/windows/build.ps1)后，[端到端准入](../tests/windows_native.py)用私有测试目录验证本地 IPC、网页授权、中文路径与文件边界、跨进程直连、真实 Windows Codex 和模拟模型的一轮对话、撤权与重启持久化。另检查 WSL 启动器输入。WSL 内使用同一套 Linux 二进制，仍需真实 Windows 的 WSL 转发和交互验收。

[发布流程](../.github/workflows/release.yml) 仅接受 v开头的三段版本号和 -beta.序号。先将代码合入 main，再为完全相同的提交创建标签。三个工作流必须已经成功。使用 GitHub Actions 的产物下载，不从开发目录拿临时二进制。[组装脚本](../packaging/assemble.sh) 保留已测试的原生 Windows 压缩包，另将 Linux 包内的服务放入 WSL2 压缩包，生成各安装包校验值。发布作业通过[签名步骤](../ci/sign_android.sh)替换测试签名，同时核对版本、包名、载荷和对齐。CI 用一次性密钥执行[正反测试](../ci/test_sign_android.sh)，与发布密钥隔离。更新平台范围时同步[发布说明](releases/desktop.md)。

## 工作区回归

FORK01 检查会话切换成已连接绑定后仍能分支。Codex 在第一轮和后续轮次暂停模型响应，用远程授权从受管任务和共享 CLI 实际分支，检查幂等、父子并行和互不串消息。改名后轮次 ID 不变，压缩和内联审查返回 BUSY，桌面和手机标题菜单遵循相同的能力集合。Claude Code 从原终端及运行中的受管任务分别发送到子会话，核对真实模型请求中的继承范围和原生 ID。模型列表在运行中仍应可读，三个引擎分别通过 Codex、Claude 和桌面 ACP 用例验证。只读和单任务授权必须同时隐藏并拒绝分支。

DEC03 与 DEC04 使用独立设备密钥连接已有 Codex。测试原终端先回答后拒绝过期回复，以及按原生选项远程拒绝命令并在终端继续。只提供取消时，先验证普通拒绝无效且请求仍在，再验证取消后原终端能发起下一轮。TASK03 检查受管改名、按轮追加及历史分支隔离。RES01 用独立的真实 app-server 打开已结束的会话，验证空闲持锁时拒绝写入、显式分支、释放后接续和原终端存活。TASK03 还从共享终端创建分支，并在运行绑定与历史之间交叉置顶、取消置顶。TASK01 使用原版 Codex 与 Claude CLI 加本机模型，核对新建、提问、回答和下一轮上下文。Codex 还检查已经运行的终端收到同一条回复。TASK02、POL06、ACT01、LIB01、LIB02、TOOL10 检查本地动作、默认配置、范围降级、跨项目只读、符号链接与大段 UTF-8 工具返回。DEC01、DEC02、UI06、UI07 使用 ACP 夹具验证权限请求、重复答案拒绝、手机留白和选项联动。真实云模型、不同平台的系统后台与外部转发网络仍需另验。

## 跨平台会话操作

| 入口 | 测试与证据 |
| --- | --- |
| Linux 桌面、macOS 终端、原生 Windows 安装包 | [共享轮次测试](../tests/codex.py) 在真实 Codex 与回环模型上运行。三者均检查运行中改名、远程分支、重复命令、父子并行和拒绝会中断任务的命令。Windows 使用受管任务，Linux 与 macOS 还验证共享 CLI。 |
| Linux 两种架构与 macOS 包 | [桌面进程测试](../tests/desktop.py) 验证 ACP 受管分支成功、拒绝和设备范围。Linux 与 macOS 另跑真实 Claude Code。 |
| 桌面浏览器、Android WebView、iOS WKWebView | [同一组菜单用例](../tests/menu_contract.js) 对照三个引擎的运行态、空闲态、无分支能力和只读授权，逐项核对按钮。由浏览器、Android 仪器测试和 iOS 宿主测试分别载入，正式包不携带测试脚本。 |
| Android 模拟器 | 保留真实配对、原终端发言、撤权和系统内边距验证。 |
| iOS 模拟器 | [宿主测试](../mobile/ios/ConsoleTests.swift) 运行打包的页面与原生消息桥，检查安全区、版本回读和 Rust 设备身份稳定性。设备配对、相机、通知和公网仍需实测。 |

每个引擎都必须在 [CI 清单](../ci/cases.txt) 输出对应的 FORK01 结果。缺少预期能力必须失败。不要按实际返回的能力动态跳过必测项。平台原生检查由对应工作流直接调用。

## 实时和移动准入

LIVE04 在回环模型暂缓完成事件时检查真实 Codex 的增量。DEC05 检查原生审批方式回读和重新加入。FILE02 检查真实模型请求中的图片与文本，同时覆盖自带及更新后的 App Server。FILE01 和 POL07 检查独立文件权限、路径边界和审批拒绝。UI08 覆盖手机文件预览、折叠、审批偏好和提醒开关。Rust 的流式用例限制长文本后短更新的实际字节数并验证游标失效恢复。移动工作流检查 JNI 导出和文件选择器入口是否打包，并在模拟器验证提醒服务启动和撤权后退出。系统选取实际文件仍需另验。

NET03 让手机在等待一次 watch 期间复用连接读取 list，再撤销设备并验证等待中的请求和新请求都被拒绝。持久授权用例跨 SQLite 重开并验证撤销。移动工作流要求真实 Android 通知栏中出现不含问题原文的待办通知，再通过 WebView 回答真实 Codex 发来的提问，并核对电脑端草稿可继续发送。

NET05 在同一模拟入口禁用直连并确认走转发，恢复探测后检查自动切回、并发观察、单次发言、关闭入口后的读回与撤权。预设授权复用设备持久化测试和真实 Codex 新轮测试。权限的实际回读由 POL08 覆盖。双端界面检查三档权限、目录延迟、执行中草稿及子任务详情关闭。首次引擎发现被延迟时仍可写任务，读取完成后保留草稿与焦点，重复打开只请求一次。手机界面模拟可视区缩放、应用与语音服务分别拒绝授权及显式重试。Android 模拟器派发键盘边距并核对 WebView 缩放与恢复。厂商输入法、真实录音和语言包仍需真机验证。

NET04 使用回环 UDP，移除直连候选并校验 v2 拒绝中继。手机通信库完成握手后关闭协调套接字，再测试确认、权限、写入、读回和撤权。获授权后的 catalog(scope_only=true) 返回的 direct_target 应与原票据移除 token 后一致，connection_path 必须显示直连。断开后重拨必须报 DIRECT_FAILED。此测试不能替代两个真实运营商网络的验证。

UI09 验证听写预览、取消与迟到回调、替换选区、拒绝麦克风和不自动发送。UI10 验证搜索与命令详情、纯文本渲染、危险链接、成组步骤和复制入口。UI11 验证 GitHub 版本排序、错误来源、损坏的订阅、签名失败和分步确认。UI12 将同一会话动作注入两个替身，检查参数一致、不可重绑、错误不重发。UI13 验证取消审批方式变更保留原选择、录音中撤权清空草稿、旧引用不能重新投递。运行 `python3 tests/screens.py`。操作系统服务由[设备替身](../tests/phone_ui.py)提供，会话经过移动核心、Iroh 和主机。真实麦克风、安装授权和系统安装器需要另外验收。

Android 构建运行[更新策略用例](../mobile/android/test/ReleasePolicyTest.java)。覆盖不同渠道、错误域、重复校验行、损坏包、变更签名、回退和合法更新。iOS 构建验证 JS、版本资源、听写权限声明。真机应另验断网、首次拒绝录音、锁屏、权限设置返回、同签名更新保留配对、错误签名拒绝以及安装器取消。

UI17 覆盖两级模型选择、强度联动、无档位引擎、审批选项与下一轮意图。

SCOPE01 在同一设备切换单个任务、整机和项目范围，验证跨项目读写、文件、状态和偏好隔离。LIB04 回放父级、普通分支、子 Agent、内部审批和真实副本，只有真实碰撞才阻止原会话继续。真实 CLI 用不同启动目录检查跨项目发现。

UI18 覆盖侧栏尺寸保存和复位、标题菜单和职责分离。UI19 验证工具中间出现压缩记录时仍按实际命令和失败数汇总，正文到达和快照刷新保留手动展开的步骤及手动收起的提示。UI20 验证两种消息复制、历史时间、子任务查看以及主草稿保留。界面准入使用隔离的 Chromium 与 WebView 替身，原生安装路径还要通过 Android 工作流。

LIB05 使用多种根线程来源、内部任务、归档和分支记录检查开始、追加、正常结束、取消、过期、观察游标和拒绝并发恢复。模拟原生握手阶段的晚到冲突，断言同一命令稳定返回 WRITER_BUSY 且时间线不变。history_bounds_and_escapes 验证受管会话追加后的旧游标、边界与伪造游标。

UI21 在系统深色偏好下检查浅色桌面菜单，并在手机切换主题时核对已打开的菜单、文字与背景。双端输入栏检查覆盖空闲、运行和输入追加文字时的模型位置与内容，避免重复呈现设置。

UI22 覆盖任务运行和结束、保持打开的手机任务抽屉、减少动态效果、滚轮和独立桌面会话。检查从当前任务及已建立绑定的历史页断开、列表归位、文字草稿保留、标题菜单和键盘置顶、普通历史置顶不虚增活动计数、可操作与仅查看分开统计、同线程的空闲绑定与运行日志去重、空闲持锁提示与保留草稿、显式分支无自动发言、仅查看标签、运行中的输出刷新、任务归位和写入限制。长列表刷新时保留位置，在 216 条消息的日志上验证两次向上加载、顺序和滚动锚点。

UI24 在两个客户端验证三种引擎的不同额度单位、余额和字段过滤。用本地固定样例检查转换，不访问真实账户。SCOPE01 覆盖单任务、项目授权不能读取账户额度。

UI23 用同一手机身份配对两台独立回环主机，验证旧记录迁移、切换与默认值分离、提醒启动、草稿隔离和忘记离线主机后恢复。横屏下滚动任务不能移走设置。Android 模拟器另检查状态栏与 WebView 的实际边界。浏览器替代的是原生存储和通知入口，主机与传输使用真实代码。

### 测试目录生命周期

测试主机启动失败、客户端超时或取消时，驱动会终止并等待自己启动的进程。桌面准入超时先发 SIGTERM，最多留 40 秒供驱动退出，再强制终止。超时一律判失败。

Codex 的 daemon stop 后仍可能有脱离进程组的更新器。Linux 终端和 Android 模拟器共用 subreaper，只向自己接管且可执行文件或 CODEX_HOME 属于本次私有目录的后代发送 pidfd 信号。macOS 检查当前用户的进程，包括没有终端的进程，发信号前再次核实程序位于本次私有服务包内。两端都连续检查三次无匹配后才结束，未清空视为失败。禁止按系统进程名或用户主目录批量清理。Android 打包在退出时清理本次 mktemp 目录，保留产物、密钥和依赖缓存。
