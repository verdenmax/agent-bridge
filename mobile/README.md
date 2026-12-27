# Agent Bridge · 机主手机端

[主机启动方式](../README.md) · [客户端架构](../docs/components/clients.md) · [权限边界](../docs/security.md) · [构建工作流](../.github/workflows/mobile.yml)

手机与主机通过 Rust Iroh 直接通信。Android WebView 和 iOS WKWebView 加载随包发布的 [界面](../ui/index.html)。电脑的 HTTP 地址只用于本机管理，请勿将其发给手机。界面不加载远端网页或脚本，扫码只读取配对 JSON。关闭手机界面不关闭电脑上的 CLI。

## 配对和连接

1. 在电脑启动 `agent-bridge --network direct serve --project "$PWD" --ui`。异地或移动网络使用 relay。打开私有链接。可选一个运行实例，也可以在没有运行实例时配对工作区。
2. 电脑点击「配对手机」，手机点击「扫码配对」，允许本次相机访问。也可将临时配对内容复制到自己手机，在手机上「粘贴配对信息」。不要发送给第三方。
3. 核对两端的六位数字。不一致时关闭弹窗并重新生成。在电脑选择授权范围和时长，默认只读一小时。发送、停止或改方向、审批和浏览文件需分别确认。只向受信任的本人设备开放这些权限。
4. 手机从左上角打开任务与历史，按项目筛选或排序。打开历史只做预检，点发送时才尝试接续。输入区显示已知的模型、推理强度与审批方式。点标题查看会话操作。
5. 手机保留主机连接信息和设备本地身份，启动时尝试重连。主机地址、单会话绑定变化或授权到期时可能需要重新配对。在电脑「设置 → 已配对设备」撤销授权。

| 电脑确认的范围 | 手机可读取的内容 | 另授发送权限后 |
|---|---|---|
| 当前任务 | 该运行实例的对话和工具摘要 | 按该实例的能力发言 |
| 项目 | 该目录的任务、历史和原始工具记录 | 在该项目创建任务或续聊 |
| 整台电脑 | 跨项目的任务、历史和原始工具记录 | 跨项目创建任务或续聊 |

没有运行实例时，在电脑确认项目或整台电脑。使用「设置 → 全局配对手机」时会预选整台电脑，确认前可改选项目。原始工具记录可能包含密钥。旧版工作区仍可读账户历史，写入受原启动目录和已有授权限制，升级不会扩大权限。详见[授权边界](../docs/security.md)。

在手机点左上角菜单，底部「设置」显示授权范围。「本次连接」显示当前使用的路径。只显示「连接策略」时，尚无法确认实际路线。电脑已启用[自建协调服务](../docs/components/edge.md)时，旧版非中继配对可选择「启用 P2P 优先与自动转发」。自动模式下若显示「自有服务器转发」，应用会继续尝试直连。可切回「仅 P2P 直连」，此时打洞失败就会断开。手机先验证能否连通同一台电脑，成功后才替换地址，原授权保持不变。

## 在多台电脑间切换

点左上角菜单，底部固定的「设置」→「切换或添加电脑」。点「添加电脑」后扫描另一台电脑生成的配对码并核对数字。第一台自动成为默认电脑，已有单台配对的用户升级后可直接继续。每台电脑分别授权，同一台重新配对会更新原记录。

点名称立即切换。点右侧「…」可以改本机显示的名称、设为默认电脑或忘记这台电脑。普通启动连接默认电脑。临时切换不改变默认值。电脑离线也能操作，配对页的「已配对的电脑」可以回到列表。忘记默认电脑时优先使用仍保留的当前电脑，否则使用第一台。

文字草稿在本次使用期间按电脑和任务分开，切换会清除尚未发送的附件。切换电脑后需在新电脑重新开启后台提醒。点 Android 通知进入时优先恢复通知所属的当前电脑。忘记只移除本机记录，要撤销访问请在对应电脑操作。

## Android

测试目标为现代 Android System WebView，最低 API 26。相机用系统预览和 ZXing 离线解码。持久化身份位于本应用独占的 noBackupFilesDir，未启用硬件密钥保护。不使用传入 Intent 指定的任意网址。WebView 只加载随包发布并列入[允许清单](android/src/MainActivity.java)的界面资源。Iroh 与平台证书验证器在应用启动时取得 Android Application Context。

Linux x86-64 下需要 Rust 1.96、JDK 17、Android SDK 平台 35、构建工具 35.0.0、NDK r27d、zip、unzip 和 curl。下载依赖失败时，Maven Central 文件改走 Google 的镜像，rustls AAR 改走 jsDelivr。两条路径共用固定的 SHA-256，校验失败停止构建，校验通过才进入缓存。

```bash
rustup target add aarch64-linux-android x86_64-linux-android
sdkmanager "platforms;android-35" "build-tools;35.0.0" "ndk;27.3.13750724"
export ANDROID_NDK_HOME="$ANDROID_HOME/ndk/27.3.13750724"
ABIS="arm64-v8a x86_64" bash mobile/android/build.sh
python3 ci/check_apk.py mobile/android/out/AgentBridge.apk
```

脚本在 out 生成本地测试签名和应用，默认仅构建 arm64-v8a。双架构包可用于现代 ARM64 手机和 x86_64 模拟器。同一台设备升级要保留相同签名。更换签名需要重装，先在电脑撤销旧身份。不要把测试签名用于商店发布。应用使用 Android 系统相机旧版预览 API，真机仍需验证相机方向、对焦、返回、切后台和不同键盘高度。

### Android 模拟器准入

[Android 测试入口](../ci/android_ui.sh) 在独立的 Android 13 x86_64 模拟器安装上一步生成的应用和独立的[测试驱动](android/test/Probe.java)。两个包使用同一个临时测试密钥。测试驱动只操作应用页面，生产包不含测试代码。请使用刚创建、已解锁且能够访问宿主机的空模拟器。脚本核对序列号、虚拟机标记和 AVD 名称，拒绝替换原有安装。每次用例前只清空这次新安装的应用数据。

安装桌面[测试依赖](../docs/testing.md)并构建桌面二进制。确保 PATH 中有 adb、Codex 0.177.4，LAB_CLAUDE 指向 2.1.355。用自己的专用测试模拟器名和序列号替换下面的示例。

```bash
ANDROID_SERIAL=emulator-5584 LAB_AVD=BridgeCI bash ci/android_ui.sh
```

[终端测试](../tests/android_ui.py) 在临时目录启动真实 CLI 与模拟模型。先写电脑草稿，再启动主机、填写临时票据、核对六位码和回复。撤权后应用应清空视图，关闭服务后原 CLI 应能提交草稿。Codex 还验证手机选模型会影响电脑下一轮。测试驱动还使用不应答的回环 UDP 入口占满网络线程，验证本地通知查询不被阻塞、断开时排队请求不会重新拨号。ADB 只传递测试指令、票据和断言。应用通过真实 WebView、JNI 和 Iroh 访问票据里的原始地址。相机与跨网中继需要另外验证。

## iPhone

iOS 16 起，原生相机通过 AVFoundation 解码。设备密钥由 Keychain 保存，限本机解锁时使用。目标地址保存在 UserDefaults。原生桥仅处理本地页面主框架的消息。

在 macOS 上安装 Xcode 与 XcodeGen，从仓库根目录执行以下命令。

```bash
rustup target add aarch64-apple-ios
bash mobile/ios/build.sh
```

脚本生成 AgentBridge.xcodeproj 并尝试无签名真机架构构建。安装到 iPhone 时，在 Xcode 中选择自己的签名团队和可用 Bundle Identifier。Linux 上的 Swift 语法检查不能代替 Xcode 编译、签名和相机授权实测。

### 模拟器菜单准入

Android 的测试 APK 与 iOS 的 XCTest 宿主复用桌面浏览器的[菜单测试](../tests/menu_contract.js)。在安装了 iPhone 模拟器的 Apple Silicon 主机上，安装额外的 Rust 目标 `aarch64-apple-ios-sim` 后从仓库根目录运行 `bash ci/ios_ui.sh`。脚本仅选择模拟器。具体覆盖范围见[跨平台准入](../docs/testing.md#跨平台会话操作)。

## 证据边界

[测试指南](../docs/testing.md) 区分桌面、双端共用代码和原生设备。浏览器场景不代表真实相机、手机公网、中继链路或 iOS 构建通过。两端都不提供锁屏直接审批、后台发言队列、好友分享或完整终端操作。前台审批依赖引擎通道与独立授权。

## 手机审批与附件

配对时在电脑同时授予发送和审批权限。已有发送权限的设备也可在「已配对设备 → 权限」中开启审批。已有 Codex 终端还要在会话中点「接收审批与提问」。Android 在左上角菜单底部的「设置」中点「开启后台审批提醒」，允许通知，保持电脑和网络在线。点击待办通知后核对操作，在应用中答复。通知可能被系统省电策略延迟，强制停止后需要重新开启。iOS 目前在应用前台同步。详见[客户端说明](../docs/components/clients.md)。

支持附件的会话点加号可选图片和文本。点击草稿和已发送消息里的卡片预览，点「保存到设备」选择系统保存位置。电脑另行授予项目文件权限后，手机可以预览当前项目文件、打开回复中的本地文件链接并引用路径。详见[附件与预览](../docs/components/files.md)。模型、引擎或沙箱仍可能拒绝请求。

## 输入、权限与查看详情

左下角加号上传文件或选择获准的项目文件，盾牌设置下一轮的审批方式或订阅当前终端。右侧选择当前引擎的模型和可用强度。没有相应能力时入口隐藏或禁用。默认权限由用户处理需人工决定的请求。Approve for me 由 Codex 审查，仍可能询问你，不扩大文件和沙箱权限。

点麦克风，等「正在听」再说，点 ✓ 将文字放入草稿，点 × 取消。中文 Android 或没有系统语音服务的 Android 使用 [Vosk 离线中文模型 0.22](https://alphacephei.com/vosk/models)，只需要应用的录音权限。首次使用需要额外约 70 MB 存放模型。其他语言和 iPhone 使用系统识别，系统服务可能联网。录音不会传到电脑。点一条命令或搜索步骤打开详情，长内容可滚动，命令、输出、查询分别复制。向下划顶部把手或点 × 关闭。完整记录仍需工作区授权。

## 手动检查新版本

未配对点「检查应用更新」，已连接点左上角菜单 → 设置 → 检查更新。查询项目 GitHub Releases 的 Atom 订阅，识别三段版本号与 beta 序号。iPhone 打开发布说明，通过原签名渠道升级。Android 根据包名在 SHA256SUMS.txt 查找对应安装包。选择下载后校验，点「确认安装」再由系统安装器确认。如果需要系统授权，只为当前应用开启安装权限，返回再点安装。安装前先发送或备份草稿。不会后台自动安装。

构建独立 Preview 时设置 `BRIDGE_PREVIEW=1`。包名 app.agentbridge.preview，使用独立的安装文件授权域和数据。保留原签名，勿把密钥、凭据或开发者机器上的安装包提交进仓库。升级前同步 AndroidManifest 的 versionCode 和 versionName、iOS 的 version.txt 与工程版本。发布标签必须等于 v 加 Android versionName。

[发布工作流](../.github/workflows/release.yml) 对已通过 main 检查的产物签名。仓库管理员需在仓库的 Actions secrets 配置 BRIDGE_ANDROID_KEYSTORE_BASE64 和 BRIDGE_ANDROID_STORE_PASSWORD，并保护发布标签和工作流。当前发布作业未指定 GitHub Environment，仅在环境级配置的密钥不可用。密钥库只含一个签名条目且密钥与库密码相同。缺少配置会阻止发布。Preview 另用 BRIDGE_PREVIEW_KEYSTORE_BASE64 和 BRIDGE_PREVIEW_STORE_PASSWORD，未配置 Preview 密钥则只发布标准渠道。切勿复用 CI 的临时测试密钥作为发行密钥。标准 APK 运行模拟器测试，Preview 验证资源、JNI、签名与包名。

## 额度

左侧目录底部点设置旁的圆环查看三种引擎的额度。需要整机查看权限。切换电脑后重新读取。圆环的含义见[机主双端](../docs/components/clients.md)。
