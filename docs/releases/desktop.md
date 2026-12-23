# Agent Bridge v0.1.0-beta.5

- Windows x64 新增原生程序。解压后双击即可运行，保留独立的 WSL2 启动包。
- Android 支持多台电脑、默认设备和后台审批提醒，调整了键盘与状态栏布局。中文或缺少系统语音服务时使用内置 [Vosk 中文模型](https://alphacephei.com/vosk/models)，识别结果先进入可编辑草稿。
- 电脑与手机可置顶对话、上滑加载历史，并查看引擎返回的额度。支持 Codex App Server 0.180.0。独立客户端占用写入权时可重试或新建分支。
- 配置了协调与转发服务的电脑可使用 P2P 优先模式。直连不可用时使用转发，后台继续尝试直连。手机设置显示当前路径和最近的失败阶段。

**已知限制**　跨公网直连受两端网络影响，不能保证成功。自动回切已在受控网络验证，移动数据下的稳定性仍待验证。Android 离线识别、键盘、后台审批和多设备切换仍需更多真机验证。iOS 仅验证未签名构建。

默认面向机主。项目、整机与单个任务可以分别授权。已有设备不会自动扩大权限。

## 选择安装包

| 设备 | 文件 | 使用方法 |
|---|---|---|
| Android 8+ | `AgentBridge-Android.apk` | ARM64 或 x86_64，需现代 Android System WebView。安装后点「扫码配对」或粘贴配对信息。 |
| Mac | `AgentBridge-macOS-universal.zip` | macOS 13 以上，包含 Apple Silicon 和 Intel。解压打开 Agent Bridge.app，选择网络模式。菜单栏可重新打开控制台或停止服务。 |
| Windows 原生 x64 | `AgentBridge-Windows-x64.zip` | 建议 Windows 11。本地解压后双击 AgentBridge.exe，自动打开控制台。无需 WSL、Python 或 Rust。 |
| Windows 中的 WSL2 | `AgentBridge-Windows-WSL2.zip` | 需要 WSL2。默认发行版使用 Ubuntu 24.04 或兼容的 glibc 2.39+ 环境。解压整个目录到本地磁盘，双击 AgentBridge.exe，选择网络模式。 |
| Linux | `AgentBridge-Linux-x86_64.tar.gz` 或 `AgentBridge-Linux-aarch64.tar.gz` | 在 glibc 2.39+ 的对应架构解压。进入解压目录，用下面的命令启动。 |

```bash
./start.sh /absolute/path/to/project direct
```

也可以使用 `./agent-bridge --network relay serve --ui --project /absolute/path/to/project`。Mac 的命令行程序在 `Agent Bridge.app/Contents/MacOS/agent-bridge`。Linux 和 Windows 用电脑浏览器打开终端打印的完整私有链接，按 Ctrl+C 结束。仅本机使用时将网络模式改为 `off`。

### Windows 原生版

使用普通用户，在 Windows 上安装并登录需要的引擎。先在 PowerShell 用 <code>where.exe codex.exe</code> 检查路径。仅有 .cmd 或 .ps1 包装脚本时，需把真正的 .exe 所在目录加入用户 PATH，再启动 Bridge。Claude Code 与 Antigravity 分别需要 claude.exe 和 agy.exe。已打开的 Claude 终端在 Windows 上仅供查看，继续对话请使用受管任务。Codex 正在由别的程序写入时，请等待释放或新建分支。

双击时使用当前用户目录作为初始项目，默认仅直连。新建任务可选择其他本地盘符目录。保持终端打开，浏览器未打开时复制终端完整私有链接。按 Ctrl+C 停止。需要网络回退时可在解压目录指定项目启动。

```powershell
.\AgentBridge.exe --network relay serve --ui --project "D:\我的项目"
```

原生版将配对与状态保存在 <code>%LOCALAPPDATA%\AgentBridge</code>，与 WSL 相互独立。更换环境需重新配对。不要复制密钥或共享数据目录。

**仅 WSL2 版**　先运行 `wsl.exe -l -v` 确认默认发行版。Codex 或 Claude Code 和桥接服务必须在同一个 WSL2 发行版、同一用户下运行。在网页新建任务时选择 WSL 内的工作目录。启动器不接管 PowerShell 原生进程。要求 WSL 的 localhost 转发可用。手机无法直连 WSL 虚拟网卡时，重启桥接服务选择允许中继，无需重启原 CLI。

## 配对与权限

同一网络先试直连。跨网时，允许中继会启用 Iroh 公共中继和地址发现。保持电脑、桥接服务和 CLI 运行。点「配对手机」，在两分钟内扫码，在电脑核对六位数字并确认。默认只读。发消息可能触发工具操作，停止或改方向需额外授权。单会话授权只对应一个运行实例。没有运行实例时也可配对，在电脑确认项目或整机范围，另授写权限才可创建与续聊。可在「设置 → 已配对设备」撤销。控制台链接和扫码信息都不要转发。

已接入 Codex CLI 0.177.4（共享服务 0.177.4、0.179.0 或 0.180.0）和 Claude Code 2.1.355。Claude 普通前台以协作消息加入，2.1.198 只读。Antigravity 受管对话需要本机已登录的 agy，无法直接接管任意现有终端。Android 模拟器使用手动配对，未做真机镜头和跨运营商实测。iOS 工程随源码提供，需要自己的 Apple 签名。

## 安装边界

用 `SHA256SUMS.txt` 核对下载。Android 在左侧菜单底部的设置中点「检查更新」。标准包为 AgentBridge-Android.apk，独立 Preview 渠道仅在发布页提供 AgentBridge-Android-Preview.apk 时可升级。安装需要同包名同签名。早期 beta.1 使用临时测试签名，无法保证直接覆盖。签名不同时不要强制安装。确认需要迁移后，先在电脑撤销旧设备，再卸载旧包重新安装配对。Mac 使用本地临时签名，未经 Apple 公证。Windows 程序未做商业签名。系统可能提示来源无法验证。不要全局关闭安全检查。
