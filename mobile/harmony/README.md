# Agent Bridge 鸿蒙手机端

面向 HarmonyOS 5.0 起的 ARM64 手机。采用 Stage 模型，ArkTS 处理系统交互，ArkWeb 渲染随包提供的界面。手机直接通过 Rust 核心与电脑通信，电脑无需开启对外 HTTP 控制台。当前提供调试工程，尚未完成真机验收。

## 用已准备好的工程上机

如果拿到的是带有 `entry/libs/arm64-v8a/libbridge.so` 和 `entry/src/main/resources/rawfile/ui/index.html` 的工程包，解压后可跳过 Rust 编译。使用支持 API 21 的 DevEco Studio 打开包含本说明的文件夹并同步工程。在本机连接并授权一台测试手机，使用华为开发者账号配置[调试签名](https://developer.huawei.com/consumer/cn/doc/harmonyOS-guides/ide-hmos-signing/)，选择 entry 和对应设备运行。包名、开发者身份与调试设备需符合签名配置。未签名 HAP 仅用于检查和签名，无法直接点击安装。

个人签名信息保留在本地工程副本。不要提交证书、密码、Profile、自动生成的 signingConfigs 或机器路径。换包名、重新安装或更换签名可能需要重新配对。保留已配对设备，待新端验证后再决定是否移除旧设备。

## 从源码构建

Linux x86-64 使用 HarmonyOS Command Line Tools 6.0.1.251，含 API 21 SDK、Native SDK 和配套的 Node、ohpm、Hvigor。另需 JDK 21、Python 3、Rust stable 和 OHOS 目标。首次安装编译依赖和工具链可能需要网络。在仓库根目录执行以下命令。

```bash
export DEVECO_SDK_HOME=/opt/command-line-tools/sdk
rustup target add aarch64-unknown-linux-ohos
./mobile/harmony/build.sh
```

脚本构建带 harmony 特性的移动库，通过 N-API 链接 ARM64 动态库，复制共享前端并附加本地内容策略，最后编译并核验 `entry/build/default/outputs/default/entry-default-unsigned.hap`。若使用 DevEco Studio 本地签名，请改用 `./mobile/harmony/build.sh --prepare`，再打开此目录。每次修改仓库中的 ui、移动核心或 C 桥后都要重新准备资源。正式环境请从[华为开发者工具](https://developer.huawei.com/consumer/cn/deveco-studio/)获取 SDK。仓库不保存 SDK、编译产物或签名材料。

## 客户端边界

- 发布 HAP 会把 ArkWeb 所需的 JavaScript 按固定顺序内嵌到 `resources/rawfile/ui/index.html`，不再把 `.js` 文件作为独立 rawfile 放进安装包。这是为了避免应用市场把网页资源误判为源码文件。该处理不等同于加密，客户端界面逻辑仍然属于用户设备上的可执行前端代码，因此密钥、令牌和服务端逻辑不能放入网页资源。发布包不包含 source map，Rust、C 和 ArkTS 仍由对应工具链编译。
- 页面只加载打包资源。系统 Scan Kit 提供二维码内容，页面仍走原配对和核对码流程。只有电脑授权后才能访问会话。禁止把电脑控制台链接粘贴为配对信息。
- ArkTS 只向页面公开 HarmonyBridge.post。身份和缓存使用两份独立的 Asset Store 密钥，丢失、锁定和读失败分开处理。设备列表和离线缓存由 Rust 在应用内部加密，缓存绑定电脑标识和槽位。端内保存的授权范围不能替代主机授权。
- 发送、接收、切换电脑、前台审批与文件浏览沿用已有移动协议。打开系统选择器后才读取用户选择的文件。保存按块组装，单文件最多 64 MiB，切换电脑后停止未完成的导出。系统分享只接受单条消息文本。
- 暂未接入后台审批提醒、应用内语音识别和朗读、图片剪贴板、图片或 PDF 消息分享、文件系统分享与应用内安装更新。可以使用系统输入法。更新检查只读取公开版本列表。
- 运行 `tests/harmony.py` 需按[准入说明](../../docs/testing.md)先构建主机和带 harmony 特性的 Linux 手机库。HM01 用 Chromium、Node 和临时密钥检查界面、同一套 C 入口、Rust 通信和真实回环主机，不覆盖系统扫码、签名、设备存储服务或跨网质量。

## 上机验收

1. 在一台测试电脑使用测试会话打开配对页。手机取消首次扫码应能回到入口。扫码成功时先比对两端数字，电脑拒绝后手机不能读取任务。
2. 授权后检查教程、键盘避让、系统返回、消息收发和前台审批。先用只读授权验证拒绝写入，再单独授权发言。
3. 测试选取文件、预览、导出取消和文本分享。确认界面切换后无旧任务结果落入新任务。检查锁屏、重启和断网后重读，再从电脑撤权，确认停止访问。
4. 新增第二台测试电脑，在设备菜单切换，检查历史与草稿不串号。切到移动数据复核直连、回退和恢复。通过回环测试无法推断特定移动网络可以直连。
