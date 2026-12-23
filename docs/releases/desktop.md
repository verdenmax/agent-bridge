# Agent Bridge 机主预览版

保留电脑原终端，选择它的实际项目目录。启动目录决定工作区的写入范围。电脑可从左栏选择其他目录的历史并发送消息来接续。只提供机主访问。

## 选择安装包

| 设备 | 文件 | 使用方法 |
|---|---|---|
| Android 8+ | `AgentBridge-Android.apk` | ARM64 或 x86_64，需现代 Android System WebView。安装测试包后点「扫码配对」或粘贴配对信息。 |
| Mac | `AgentBridge-macOS-universal.zip` | macOS 13 以上，包含 Apple Silicon 和 Intel。解压打开 Agent Bridge.app，选择目录与网络模式。菜单栏可重新打开控制台或停止服务。 |
| Windows | `AgentBridge-Windows-WSL2.zip` | 需要 WSL2。默认发行版使用 Ubuntu 24.04 或兼容的 glibc 2.39+ 环境。解压整个目录到本地磁盘，双击 AgentBridge.exe，输入项目路径。 |
| Linux | `AgentBridge-Linux-x86_64.tar.gz` 或 `AgentBridge-Linux-aarch64.tar.gz` | 在 glibc 2.39+ 的对应架构解压。进入解压目录，用下面的命令启动。 |

```bash
./start.sh /absolute/path/to/project direct
```

也可以使用 `./agent-bridge --network relay serve --ui --project /absolute/path/to/project`。Mac 的命令行程序在 `Agent Bridge.app/Contents/MacOS/agent-bridge`。Linux 和 Windows 用电脑浏览器打开终端打印的完整私有链接，按 Ctrl+C 结束。仅本机使用时将网络模式改为 `off`。

**Windows 范围**　先运行 `wsl.exe -l -v` 确认默认发行版。Codex 或 Claude Code 和桥接服务必须在同一个 WSL2 发行版、同一用户下运行。可输入 WSL 终端 `pwd -P` 显示的 Linux 路径，也可以使用对应的 Windows 盘符路径。启动器不接管 PowerShell 原生进程。要求 WSL 的 localhost 转发可用。手机无法直连 WSL 虚拟网卡时，重启桥接服务选择允许中继，无需重启原 CLI。

## 配对与权限

同一网络先试直连。跨网时，允许中继会启用 Iroh 公共中继和地址发现。保持电脑、桥接服务和 CLI 运行。点「配对手机」，在两分钟内扫码，在电脑核对六位数字并确认。默认只读。发消息可能触发工具操作，停止或改方向需额外授权。单会话授权只对应一个运行实例。没有运行实例时也可配对，须在电脑勾选工作区授权。它可读所有项目历史，另勾选允许发送后可续聊启动项目。可在「已配对设备」撤销。控制台链接和扫码信息都不要转发。

已接入 Codex CLI 0.177.4（共享服务 0.177.4 或 0.179.0）和 Claude Code 2.1.355。Claude 普通前台以协作消息加入，2.1.198 只读。Antigravity 受管对话需要本机已登录的 agy，无法直接接管任意现有终端。Android 模拟器使用手动配对，未做真机镜头和跨运营商实测。iOS 工程随源码提供，需要自己的 Apple 签名。

## 安装边界

用 `SHA256SUMS.txt` 核对下载。Android 在设置里点「检查更新」。标准包为 AgentBridge-Android.apk，独立 Preview 渠道仅在发布页提供 AgentBridge-Android-Preview.apk 时可升级。安装需要同包名同签名。早期 beta.1 使用临时测试签名，无法保证直接覆盖。签名不同时不要强制安装。确认需要迁移后，先在电脑撤销旧设备，再卸载旧包重新安装配对。Mac 使用本地临时签名，未经 Apple 公证。Windows 启动器未做商业签名。系统可能提示来源无法验证。不要全局关闭安全检查。
