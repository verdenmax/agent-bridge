# Agent Bridge · 机主手机端

[主机启动方式](../README.md) · [客户端架构](../docs/components/clients.md) · [权限边界](../docs/security.md) · [构建工作流](../.github/workflows/mobile.yml)

手机与主机通过 Rust Iroh 直接通信。Android WebView 和 iOS WKWebView 加载随包发布的 [界面](../ui/index.html)。电脑的 HTTP 地址只用于本机管理，请勿将其发给手机。界面不加载远端网页或脚本，扫码只读取配对 JSON。关闭手机界面不关闭电脑上的 CLI。

## 配对和连接

1. 在电脑启动 `agent-bridge --network direct serve --project "$PWD" --ui`。异地或移动网络使用 relay。打开私有链接。可选一个运行实例，也可以在没有运行实例时配对工作区。
2. 电脑点击「配对手机」，手机点击「扫码配对」，允许本次相机访问。也可将临时配对内容复制到自己手机，在手机上「粘贴配对信息」。不要发送给第三方。
3. 确认两侧数字相同，选择时长、发送权限和是否允许中断。只为你信任的机主手机开启完整工作区或审批权限。工作区可读取所有项目历史和包含敏感数据的工具记录。没有目标实例时确认前需勾选工作区。手机左上角直接列出任务与历史，按项目筛选或排序。打开记录只预检，点发送时才尝试接续。工作区写权限仅适用于启动项目。其他项目请在电脑继续任务后单独配对该绑定。输入区显示记录里的模型、强度与可识别的审批方式。右侧省略号打开当前会话操作。已有 Codex 可选择「接收审批与提问」开始订阅，直到断开、手动关闭或授权失效。核对码不一致就关闭弹窗，重新生成。选择只读时，手机仍能看到该会话的近期文本。
4. 手机仅保存主机地址、网络模式与设备本地身份。启动时尝试重连，失败后可从右上角断开并重新配对。主机更换地址、运行绑定或授权到期时可能需要重新扫码。撤销在电脑「已配对设备」完成。

## Android

测试目标为现代 Android System WebView，最低 API 26。相机用系统预览和 ZXing 离线解码。持久化身份位于本应用独占的 noBackupFilesDir，未启用硬件密钥保护。不使用传入 Intent 指定的任意网址。仅允许加载包中的三个界面文件。Iroh 与平台证书验证器在应用启动时取得 Android Application Context。

Linux x86-64 下需要 Rust 1.96、JDK 17、Android SDK 平台 35、构建工具 35.0.0、NDK r27d、zip、unzip 和 curl。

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

[终端测试](../tests/android_ui.py) 在临时目录启动真实 CLI 与模拟模型。先写电脑草稿，再启动主机、填写临时票据、核对六位码和回复。撤权后应用应清空视图，关闭服务后原 CLI 应能提交草稿。Codex 还验证手机选模型会影响电脑下一轮。ADB 只传递测试指令、票据和断言。应用通过真实 WebView、JNI 和 Iroh 访问票据里的原始地址。相机与跨网中继需要另外验证。

## iPhone

iOS 16 起，原生相机通过 AVFoundation 解码。设备密钥由 Keychain 保存，限本机解锁时使用。目标地址保存在 UserDefaults。原生桥仅处理本地页面主框架的消息。

在 macOS 上安装 Xcode 与 XcodeGen，从仓库根目录执行以下命令。

```bash
rustup target add aarch64-apple-ios
bash mobile/ios/build.sh
```

脚本生成 AgentBridge.xcodeproj 并尝试无签名真机架构构建。安装到 iPhone 时，在 Xcode 中选择自己的签名团队和可用 Bundle Identifier。Linux 上的 Swift 语法检查不能代替 Xcode 编译、签名和相机授权实测。

## 证据边界

[测试指南](../docs/testing.md) 区分桌面、双端共用代码和原生设备。浏览器场景不代表真实相机、手机公网、中继链路或 iOS 构建通过。Android 和 iOS 都不提供锁屏通知、后台队列、好友分享或完整终端操作。前台审批依赖引擎通道与独立授权。

## 手机审批与附件

在电脑「已配对设备 → 权限」授予写入和审批。已有 Codex 终端还要在会话中点「接收审批与提问」。Android 在右上角设备菜单开启后台提醒，允许通知，保持电脑和网络在线。点击待办通知后核对操作，在应用中答复。通知可能被系统省电策略延迟，强制停止后需要重新开启。iOS 目前在应用前台同步。详见[客户端说明](../docs/components/clients.md)。

Codex 输入框的加号可选图片和文本。电脑另行授予项目文件权限后，手机可以预览当前项目文件并引用路径。模型、引擎或沙箱仍可能拒绝请求。

## 输入、权限与查看详情

左下角加号上传文件或选择获准的项目文件，盾牌设置下一轮的审批方式或订阅当前终端。右侧选择当前引擎的模型和可用强度。没有相应能力时入口隐藏或禁用。默认权限由用户处理需人工决定的请求。Approve for me 由 Codex 审查，仍可能询问你，不扩大文件和沙箱权限。

点麦克风后使用系统识别，点 ✓ 结束，确认草稿再发送。× 取消。识别语言随系统，优先使用设备可用的离线识别，某些设备会调用系统厂商的联网语音服务。没有识别服务时可用系统键盘。点一条命令或搜索步骤打开详情，长内容可滚动，命令、输出、查询分别复制。向下划顶部把手或点 × 关闭。完整记录仍需工作区授权。

## 手动检查新版本

未配对点「检查应用更新」，已连接点右上角设置 → 检查更新。查询项目 GitHub Releases 的 Atom 订阅，识别三段版本号与 beta 序号。iPhone 打开发布说明，通过原签名渠道升级。Android 根据包名在 SHA256SUMS.txt 查找对应安装包。选择下载后校验，点「确认安装」再由系统安装器确认。如果需要系统授权，只为当前应用开启安装权限，返回再点安装。安装前先发送或备份草稿。不会后台自动安装。

构建独立 Preview 时设置 `BRIDGE_PREVIEW=1`。包名 app.agentbridge.preview，使用独立的安装文件授权域和数据。保留原签名，勿把密钥、凭据或开发者机器上的安装包提交进仓库。升级前同步 AndroidManifest 的 versionCode 和 versionName、iOS 的 version.txt 与工程版本。发布标签必须等于 v 加 Android versionName。

[发布工作流](../.github/workflows/release.yml) 在已验证 main 提交的产物上签名。仓库管理员需在受保护的发布环境配置 BRIDGE_ANDROID_KEYSTORE_BASE64 和 BRIDGE_ANDROID_STORE_PASSWORD。密钥库只含一个签名条目且密钥与库密码相同。缺少配置会阻止发布。Preview 另用 BRIDGE_PREVIEW_KEYSTORE_BASE64 和 BRIDGE_PREVIEW_STORE_PASSWORD，未配置则只发布标准渠道。切勿复用 CI 的临时测试密钥作为发行密钥。标准 APK 运行模拟器测试，Preview 验证资源、JNI、签名与包名。
