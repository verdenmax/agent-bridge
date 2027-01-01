# Agent Bridge v0.1.0-beta.12

## 本次更新

- **更快地恢复手机连接。** 打开 App 或从后台返回时并行读取任务列表与授权范围。失效直连会更快自动切换到转发，并在后台继续尝试直连。
- **更清楚地查看内容。** GitHub 等外部链接会使用系统浏览器打开，fileChange 工具按文件展示 diff、patch 和复制入口。
- **完善鸿蒙资源打包检查。** 发布前会核对内嵌网页资源和打包清单，避免安装包缺少页面资源。

- **在长对话里找回自己的提问。** 网页和手机都可以用右侧刻度打开对话目录，搜索自己发过的消息。手机上按住刻度上下滑动可以预览，松手跳转，向左滑开取消。跳转后可以逐条翻阅，也可以返回原来的阅读位置。
- **断网时继续阅读。** 开启手机历史缓存后，目录可以定位本机已保存的提问。网络恢复或新消息到达时，保留阅读位置、搜索内容和草稿。未缓存的历史仍需联网读取。
- **更方便地查看文件。** 改进会话内文件预览，复用通过版本和权限核对的副本。支持阅读 Word、PowerPoint 和浏览压缩包，具体格式及限制见[文件预览说明](https://github.com/verdenmax/agent-bridge/blob/v0.1.0-beta.12/docs/components/files.md)。
- **改善任务列表和设置。** 优化进行中与已完成任务的排序、会话改名和额度刷新。电脑端可在设置里检查版本、查看引擎安装情况并选择发送快捷键。

### 升级与启用审批

请先等正在执行的受管任务结束，再更新电脑端和手机端。沿用原设备身份、状态目录和同签名的 Android 应用，可以保留已有配对。只更新一端可能看不到完整的交互选项。

手机需要电脑授予写入与审批权限。对于已打开且支持订阅的 Codex 终端，请在权限菜单中提前开启「接收审批与提问」。如果原客户端没有转交请求，请在那里处理。过期的审批无法从历史重新批准。登录和凭据请在原客户端处理。

## 多用户自建中继

- 朋友可以通过一次性邀请码连接自己的电脑和手机。管理员可为每位成员设置兑换期限、使用期限、累计流量、带宽与手机数量，并可单独暂停、续期、加量或撤销。
- 电脑与手机优先尝试直连，必要时通过邀请指定的服务转发加密数据。跨网直连取决于两端网络。中继资格与任务授权相互独立，撤销中继不会断开已建立的点对点直连。
- 旧配对可继续使用原来的线路。使用新中继时请先更新电脑端和手机端，再用已加入中继的电脑生成新配对码。

### 收到邀请码后

1. Mac 版和 Windows WSL2 版选择「直连或邀请码」，Windows 原生版直接双击，Linux 选择 `direct`。选择「公共中继」会使用 Iroh 公共服务。
2. 在这台电脑打开「设置 → 网络与中继」，粘贴邀请码，点「查看邀请」核实服务来源、期限和额度。预览不占用邀请码。点「加入中继」后会绑定当前电脑的设备身份。
3. 点「配对手机」，用手机 App 扫码。在电脑核对六位数字并选择授权范围。手机的「设置」可查看线路和额度。

管理员可从「设置 → 网络与中继 → 中继管理」创建邀请，只需私下发送邀请码。请勿分享管理台链接、设备身份文件或配对二维码。部署与恢复见[自建中继指南](https://github.com/verdenmax/agent-bridge/blob/v0.1.0-beta.12/docs/components/relay.md)。

## 选择安装包

| 设备 | 文件 | 使用方法 |
|---|---|---|
| Android 8+ | `AgentBridge-Android.apk` | ARM64 或 x86_64，需现代 Android System WebView。安装后点「扫码配对」或粘贴配对信息。 |
| Mac | `AgentBridge-macOS-universal.zip` | macOS 13 以上，包含 Apple Silicon 和 Intel。解压打开 Agent Bridge.app，有邀请码选「直连或邀请码」。菜单栏可重新打开控制台或停止服务。 |
| Windows 原生 x64 | `AgentBridge-Windows-x64.zip` | 建议 Windows 11。本地解压后双击 AgentBridge.exe，自动打开控制台。无需 WSL、Python 或 Rust。 |
| Windows 中的 WSL2 | `AgentBridge-Windows-WSL2.zip` | 需要 WSL2。默认发行版使用 Ubuntu 24.04 或兼容的 glibc 2.39+ 环境。解压整个目录到本地磁盘，双击 AgentBridge.exe，选择网络模式。 |
| Linux | `AgentBridge-Linux-x86_64.tar.gz` 或 `AgentBridge-Linux-aarch64.tar.gz` | 使用 glibc 2.31 或更高版本。选择与电脑架构一致的包，解压后进入目录，用下面的命令启动。 |

```bash
./start.sh /absolute/path/to/project direct
```

也可以使用 `./agent-bridge --network relay serve --ui --project /absolute/path/to/project`。Mac 的命令行程序在 `Agent Bridge.app/Contents/MacOS/agent-bridge`。Linux 和 Windows 用电脑浏览器打开终端打印的完整私有链接，按 Ctrl+C 结束。仅本机使用时将网络模式改为 `off`。

### Windows 原生版

使用普通用户，在 Windows 上安装并登录需要的引擎。打开「设置 → 引擎检测」查看选用的程序及其他安装来源。Bridge 不会自动安装 CLI。支持识别独立程序、npm 包中的 Codex 和 Claude Code，以及部分桌面应用自带的 Codex CLI。仅有脚本或仅有桌面应用时，请安装[独立 CLI](https://learn.chatgpt.com/docs/codex/cli) 并登录。同时发现多个可用程序时，优先选择独立 CLI，其次是 npm 包和桌面附带的 CLI。安装或更新后可点「重新检测」，不需要重填任务。若更改了 PATH，请重新启动 Bridge。

即使安装目录尚未加入 PATH，Bridge 也会检查以下 Windows 位置。

- [Codex 独立安装](https://releases.openai.com/codex/install.ps1)默认使用 `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`。自定义安装时也检查 `%CODEX_INSTALL_DIR%`。
- [Claude Code](https://code.claude.com/docs/en/setup) 默认使用 `%USERPROFILE%\.local\bin\claude.exe`。npm 安装还会检查包内的原生程序。
- [Antigravity CLI](https://antigravity.google/docs/cli/troubleshooting/) 默认使用 `%LOCALAPPDATA%\agy\bin\agy.exe`。

所有电脑平台都可以在启动 Bridge 前用 `BRIDGE_CODEX_EXE`、`BRIDGE_CLAUDE_EXE` 或 `BRIDGE_AGY_EXE` 指定对应程序的绝对路径。指定错误时请更正或移除变量后重启。引擎检测只确认安装情况，额度还取决于该 CLI 的登录状态和账户权限。

点「检查 WSL」可能启动发行版，WSL 中的 CLI 请搭配同一发行版内的 Bridge。已打开的 Claude 终端在 Windows 上仅供查看，继续对话请使用受管任务。Codex 正在由别的程序写入时，请等待释放或新建分支。

如果退出「完全访问」后看到「只读沙箱」，仍可发消息。要让 Codex 在工作区内写文件，请先在电脑端按[官方说明](https://learn.chatgpt.com/docs/windows/windows-sandbox)配置或更新 Windows 沙箱，再选择审批方式并发送一条新消息。Bridge 不会自动更改系统配置。

双击时使用当前用户目录作为初始项目，默认使用「直连或邀请码」模式。新建任务可选择其他本地盘符目录。保持终端打开，浏览器未打开时复制终端完整私有链接。按 Ctrl+C 停止。使用 Iroh 公共中继时可在解压目录指定项目启动。

```powershell
.\AgentBridge.exe --network relay serve --ui --project "D:\我的项目"
```

原生版将配对与状态保存在 <code>%LOCALAPPDATA%\AgentBridge</code>，与 WSL 相互独立。更换环境需重新配对。不要复制密钥或共享数据目录。

如果双击后没有打开浏览器，先在任务管理器结束仍在运行的旧 `AgentBridge.exe`，再重新双击。新版在启动失败时会弹出错误原因。若使用旧版看不到提示，请在 PowerShell 中运行 `.AgentBridge.exe` 查看错误。不要删除 `%LOCALAPPDATA%\AgentBridge`，其中保存了配对身份和授权状态。

**仅 WSL2 版**　先运行 `wsl.exe -l -v` 确认默认发行版。Codex 或 Claude Code 和桥接服务必须在同一个 WSL2 发行版、同一用户下运行。在网页新建任务时选择 WSL 内的工作目录。启动器不接管 PowerShell 原生进程。要求 WSL 的 localhost 转发可用。使用 Iroh 公共服务时选择第 2 项。

## 配对与权限

没有邀请码时，同一网络先试直连，跨网可选择 Iroh 公共中继和地址发现。保持电脑、桥接服务和 CLI 运行。点「配对手机」，在两分钟内扫码，在电脑核对六位数字并确认。默认只读。发消息可能触发工具操作，停止或改方向需额外授权。单会话授权只对应一个运行实例。没有运行实例时也可配对，在电脑确认项目或整机范围，另授写权限才可创建与续聊。可在「设置 → 已配对设备」撤销。控制台链接和扫码信息都不要转发。

已接入 Codex CLI 0.177.4（共享服务 0.177.4、0.179.0 或 0.180.0）和 Claude Code 2.1.355。Claude 普通前台以协作消息加入，2.1.198 只读。Antigravity 受管对话需要本机已登录的 agy，无法直接接管任意现有终端。Android 模拟器使用手动配对，未做真机镜头和跨运营商实测。iOS 工程随源码提供，需要自己的 Apple 签名。

Android 内置 [Vosk 中文模型](https://alphacephei.com/vosk/models)，识别结果先进入可编辑草稿。离线识别、键盘、后台审批和多设备切换仍需更多真机验证。

## 安装边界

用 `SHA256SUMS.txt` 核对下载。Android 在左侧菜单底部的设置中点「检查更新」。标准包为 AgentBridge-Android.apk，独立 Preview 渠道仅在发布页提供 AgentBridge-Android-Preview.apk 时可升级。安装需要同包名同签名。早期 beta.1 使用临时测试签名，无法保证直接覆盖。签名不同时不要强制安装。确认需要迁移后，先在电脑撤销旧设备，再卸载旧包重新安装配对。Mac 使用本地临时签名，未经 Apple 公证。Windows 程序未做商业签名。系统可能提示来源无法验证。不要全局关闭安全检查。
