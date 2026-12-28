# Agent Bridge v0.1.0-beta.9

## 本次更新

- **从任务打开项目文件。** 手机和网页可以逐层浏览任务目录，在当前目录搜索、排序并预览文件。返回上一层时保留阅读位置。也可以从消息链接、附件卡片和工具详情打开文件。
- **单独授权电脑文件。** 需要在手机上查看任务目录以外的文件时，在电脑「设置 → 已配对设备 → 权限」选择自定义目录或整台电脑。升级不会自动扩大原有授权。系统权限和敏感文件保护仍然生效。详见[文件访问范围](https://github.com/verdenmax/agent-bridge/blob/v0.1.0-beta.9/docs/components/files.md)。
- **预览和发送更清楚。** 支持查看 ZIP 目录和按需打开成员，电脑文件可分块读取，单个文件上限为 64 MiB。消息附件仍限 4 个、合计 8 MiB。草稿显示同名文件来源，减少连点误删和误启听写。
- **接续任务时保留草稿。** 切换任务时保留未发送的文字，附件需重新选择。收回文件权限后关闭相关预览并移除失效的项目附件，保留本机附件和未发出的回答。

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

管理员可从「设置 → 网络与中继 → 中继管理」创建邀请，只需私下发送邀请码。请勿分享管理台链接、设备身份文件或配对二维码。部署与恢复见[自建中继指南](https://github.com/verdenmax/agent-bridge/blob/v0.1.0-beta.9/docs/components/relay.md)。

## 选择安装包

| 设备 | 文件 | 使用方法 |
|---|---|---|
| Android 8+ | `AgentBridge-Android.apk` | ARM64 或 x86_64，需现代 Android System WebView。安装后点「扫码配对」或粘贴配对信息。 |
| Mac | `AgentBridge-macOS-universal.zip` | macOS 13 以上，包含 Apple Silicon 和 Intel。解压打开 Agent Bridge.app，有邀请码选「直连或邀请码」。菜单栏可重新打开控制台或停止服务。 |
| Windows 原生 x64 | `AgentBridge-Windows-x64.zip` | 建议 Windows 11。本地解压后双击 AgentBridge.exe，自动打开控制台。无需 WSL、Python 或 Rust。 |
| Windows 中的 WSL2 | `AgentBridge-Windows-WSL2.zip` | 需要 WSL2。默认发行版使用 Ubuntu 24.04 或兼容的 glibc 2.39+ 环境。解压整个目录到本地磁盘，双击 AgentBridge.exe，选择网络模式。 |
| Linux | `AgentBridge-Linux-x86_64.tar.gz` 或 `AgentBridge-Linux-aarch64.tar.gz` | 在 glibc 2.39+ 的对应架构解压。进入解压目录，用下面的命令启动。 |

```bash
./start.sh /absolute/path/to/project direct
```

也可以使用 `./agent-bridge --network relay serve --ui --project /absolute/path/to/project`。Mac 的命令行程序在 `Agent Bridge.app/Contents/MacOS/agent-bridge`。Linux 和 Windows 用电脑浏览器打开终端打印的完整私有链接，按 Ctrl+C 结束。仅本机使用时将网络模式改为 `off`。

### Windows 原生版

使用普通用户，在 Windows 上安装并登录需要的引擎。打开「设置 → 引擎检测」查看选用的程序及其他安装来源。Bridge 不会自动安装 CLI。支持识别原生程序、npm 包中的 Codex 及部分桌面安装附带的 CLI。仅有脚本或仅有桌面应用时，请安装[独立 CLI](https://learn.chatgpt.com/docs/codex/cli) 并登录。同时发现多个可用程序时，优先选择独立 CLI，其次是 npm 包和桌面附带的 CLI。安装或更新后可点「重新检测」，不需要重填任务。若更改了 PATH，请重新启动 Bridge。自定义安装可在启动前用 BRIDGE_CODEX_EXE 指定完整的 exe 路径。点「检查 WSL」可能启动发行版，WSL 中的 CLI 请搭配同一发行版内的 Bridge。Claude Code 与 Antigravity 分别需要 claude.exe 和 agy.exe。已打开的 Claude 终端在 Windows 上仅供查看，继续对话请使用受管任务。Codex 正在由别的程序写入时，请等待释放或新建分支。

如果退出「完全访问」后看到「只读沙箱」，仍可发消息。要让 Codex 在工作区内写文件，请先在电脑端按[官方说明](https://learn.chatgpt.com/docs/windows/windows-sandbox)配置或更新 Windows 沙箱，再选择审批方式并发送一条新消息。Bridge 不会自动更改系统配置。

双击时使用当前用户目录作为初始项目，默认使用「直连或邀请码」模式。新建任务可选择其他本地盘符目录。保持终端打开，浏览器未打开时复制终端完整私有链接。按 Ctrl+C 停止。使用 Iroh 公共中继时可在解压目录指定项目启动。

```powershell
.\AgentBridge.exe --network relay serve --ui --project "D:\我的项目"
```

原生版将配对与状态保存在 <code>%LOCALAPPDATA%\AgentBridge</code>，与 WSL 相互独立。更换环境需重新配对。不要复制密钥或共享数据目录。

**仅 WSL2 版**　先运行 `wsl.exe -l -v` 确认默认发行版。Codex 或 Claude Code 和桥接服务必须在同一个 WSL2 发行版、同一用户下运行。在网页新建任务时选择 WSL 内的工作目录。启动器不接管 PowerShell 原生进程。要求 WSL 的 localhost 转发可用。使用 Iroh 公共服务时选择第 2 项。

## 配对与权限

没有邀请码时，同一网络先试直连，跨网可选择 Iroh 公共中继和地址发现。保持电脑、桥接服务和 CLI 运行。点「配对手机」，在两分钟内扫码，在电脑核对六位数字并确认。默认只读。发消息可能触发工具操作，停止或改方向需额外授权。单会话授权只对应一个运行实例。没有运行实例时也可配对，在电脑确认项目或整机范围，另授写权限才可创建与续聊。可在「设置 → 已配对设备」撤销。控制台链接和扫码信息都不要转发。

已接入 Codex CLI 0.177.4（共享服务 0.177.4、0.179.0 或 0.180.0）和 Claude Code 2.1.355。Claude 普通前台以协作消息加入，2.1.198 只读。Antigravity 受管对话需要本机已登录的 agy，无法直接接管任意现有终端。Android 模拟器使用手动配对，未做真机镜头和跨运营商实测。iOS 工程随源码提供，需要自己的 Apple 签名。

Android 内置 [Vosk 中文模型](https://alphacephei.com/vosk/models)，识别结果先进入可编辑草稿。离线识别、键盘、后台审批和多设备切换仍需更多真机验证。

## 安装边界

用 `SHA256SUMS.txt` 核对下载。Android 在左侧菜单底部的设置中点「检查更新」。标准包为 AgentBridge-Android.apk，独立 Preview 渠道仅在发布页提供 AgentBridge-Android-Preview.apk 时可升级。安装需要同包名同签名。早期 beta.1 使用临时测试签名，无法保证直接覆盖。签名不同时不要强制安装。确认需要迁移后，先在电脑撤销旧设备，再卸载旧包重新安装配对。Mac 使用本地临时签名，未经 Apple 公证。Windows 程序未做商业签名。系统可能提示来源无法验证。不要全局关闭安全检查。
