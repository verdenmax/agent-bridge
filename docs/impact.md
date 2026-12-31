# 修改影响表

[架构](architecture.md) · [协议](protocol.md) · [权限](security.md) · [测试](testing.md)

可运行 `python3 ci/check_docs.py --impact src/wire.rs tests/desktop.py` 直接定位。输出包含文件顶部的 Guide、该行的关联文件，以及引用所查文件的其他行。仅显示影响表内的一跳关系，仍应沿[操作链路](README.md)检查跨层影响。新增模块时，源文件头部、下表和相应文档一起维护。

改动前按文件定位行，沿“还要检查”的路径查看两端。最后一列是最小回归锚点，提交时仍跑受影响的完整套件。CI 检查每个 Rust 文件都有一行、依赖文件存在、测试 ID 仍在基线内。测试 ID 用空格分隔。

| 改动起点 | 还要检查 | 可能一起失效的行为 | 测试锚点 |
|---|---|---|---|
| `mobile/core/src/lib.rs` | `mobile/core/src/routes.rs` `mobile/core/src/harmony.rs` `mobile/harmony/entry/src/main/cpp/bridge.c` `ui/app.js` `tests/clients.py` | 设备身份、调用时限和系统外壳的回复 | HM01 PAIR05 NET02 |
| `mobile/core/src/routes.rs` | `mobile/core/src/lib.rs` `src/net.rs` `relay/client/src/lib.rs` `ui/app.js` `tests/clients.py` `tests/ssh.py` `tests/screens.py` | 单连接并发、直连和转发切换、前台恢复时的列表与授权并行读取、仅授权 SSH 设备时的路径验证 | NET03 NET05 SSH02 UI01 UI28 |
| `mobile/core/src/harmony.rs` | `mobile/harmony/entry/src/main/ets/Device.ets` `mobile/harmony/entry/src/main/ets/pages/Index.ets` `ui/devices.js` `ui/history-cache.js` `ui/offline-files.js` `tests/harmony.py` | 鸿蒙本机密钥、切换电脑、缓存隔离和撤权 | HM01 |
| `src/ssh.rs` | `src/store.rs` `src/desk.rs` `src/net.rs` `ui/devices.js` `tests/ssh.py` | 设备选择、授权修订、断开与移除 | SSH01 SSH02 SSH03 |
| `src/ssh/install.rs` | `src/ssh.rs` `packaging/assemble.sh` `tests/ssh.py` | 跨系统安装、版本和校验 | SSH01 |
| `src/ssh/transport.rs` | `src/ssh.rs` `src/wire.rs` `tests/ssh.py` | OpenSSH 握手、连接复用与超时 | SSH01 |
| `src/ssh/worker.rs` | `src/main.rs` `src/host.rs` `src/store.rs` `tests/windows_native.py` `tests/ssh.py` | 远端用户进程、委托与撤权 | SSH01 SSH02 |
| `src/relay.rs` | `src/main.rs` `src/desk.rs` `src/net.rs` `relay/client/src/lib.rs` `ui/relay.js` `tests/relay.py` | 本机管理、加入、恢复、旧监听器保持 | RELAY01 RELAY02 |
| `relay/client/src/lib.rs` | `src/relay.rs` `mobile/core/src/lib.rs` `mobile/core/src/routes.rs` `relay/src/transport.rs` | 双端共用服务地址、信任根与端点身份 | RELAY01 RELAY02 |
| `relay/client/src/pin.rs` | `relay/client/src/lib.rs` `relay/src/main.rs` `mobile/core/src/lib.rs` `tests/relay.py` | v4 手机校验根指纹、IP、证书链和握手签名 | RELAY01 RELAY02 |
| `relay/src/main.rs` | `relay/src/transport.rs` `relay/src/ledger.rs` `relay/src/router.rs` `tests/relay.py` | 独立进程、TLS 和地址发现 | RELAY01 |
| `relay/src/ledger.rs` | `relay/src/router.rs` `relay/src/tests.rs` `ui/relay.js` | 邀请、有效期、独立撤销、预算 | tests::deadlines_revocation_and_replacement_preserve_the_original_grant tests::shared_budget_survives_crash_and_refunds_only_unused_reservations |
| `relay/src/router.rs` | `relay/src/ledger.rs` `relay/src/transport.rs` `relay/src/tests.rs` | 串行准入、连接代次、出口校验 | tests::simultaneous_claims_and_live_route_isolation |
| `relay/src/transport.rs` | `relay/src/router.rs` `relay/client/src/lib.rs` | 握手与控制通道分离 | RELAY01 |
| `relay/src/tests.rs` | `relay/src/router.rs` `relay/src/ledger.rs` `ci/cases.txt` `ci/admission.py` | 服务端状态机和跨成员集成 | tests::simultaneous_claims_and_live_route_isolation RELAY01 |
| `src/engine/forms.rs` | `src/engine/decision.rs` `ui/app.js` `src/acceptance.rs` | Codex 和 Claude 的 MCP 表单字段、校验及应答 | acceptance::native_interactions_round_trip |
| `src/engine/files/office.rs` | `src/engine/files.rs` `src/engine/files/access.rs` `src/wire.rs` `src/desk.rs` `ui/files.js` `ui/office.js` `tests/file_preview.py` | 隔离排版、页面预览及原件导出边界 | FILE01 POL07 UI26 |
| `src/engine/files/derived.rs` | `src/engine/files.rs` `src/engine/files/archive.rs` `src/engine/files/office.rs` `ui/file-source.js` `tests/bridge.py` | 衍生数据的版本、空闲释放及分片 | FILE01 UI26 |
| `src/engine/files/archive.rs` | `src/engine/files.rs` `src/engine/files/access.rs` `src/wire.rs` `src/desk.rs` `ui/file-source.js` `ui/archive.js` `ui/files.js` `tests/file_preview.py` `tests/bridge.py` | 顺序压缩格式的只读目录和版本绑定、分片复用及按需传输 | FILE01 POL07 UI26 |
| `src/engine/files/access.rs` | `src/engine/files.rs` `src/platform/windows/storage.rs` `src/host.rs` `src/store.rs` `src/wire.rs` `ui/devices.js` `ui/files.js` `tests/desktop.py` | 目录选择、授权版本和敏感文件过滤 | FILE01 POL07 UI08 |
| `src/engine/files.rs` | `tests/bridge.py` `tests/windows_native.py` `src/platform/windows/storage.rs` `src/wire.rs` `src/engine/codex.rs` `src/engine/task.rs` `src/host.rs` `src/store.rs` `src/desk.rs` `ui/app.js` `mobile/core/src/lib.rs` `tests/codex.py` `tests/desktop.py` `src/engine/agy.rs` `src/engine/claude.rs` `src/engine/library.rs` `ui/file-source.js` `ui/offline-files.js` `ui/history-cache.js` `mobile/android/src/HistoryCache.java` `tests/cache_contract.js` `ui/file-cards.js` `ui/files.js` `ui/preview.js` `ui/office.js` `ui/office-binary.js` `ui/archive.js` `ui/html-preview.js` `ci/preview_assets.py` `tests/file_preview.py` `ui/conversation.js` `ui/phone.js` `mobile/android/src/MainActivity.java` `mobile/android/test/DocumentTransferTest.java` `mobile/android/build.sh` `ci/check_apk.py` `mobile/ios/AgentBridge.swift` `tests/screens.py` | 消息附件、原生输入、项目文件授权与分片版本、预览和保存 | FILE01 FILE02/codex POL07 UI08 UI26 UI28 |
| `src/engine/live.rs` | `src/engine/agy.rs` `tests/bridge.py` `tests/desktop.py` `src/engine/codex.rs` `src/engine/task.rs` `src/host.rs` `ui/app.js` `ui/conversation.js` `src/engine/decision.rs` `tests/codex.py` `src/acceptance.rs` `tests/clients.py` `tests/screens.py` | 中途增量、审批路由、事件隔离 | LIVE04/codex TASK02 DEC02 DEC05/codex RES02/codex UI16 acceptance::stream_sends_only_new_bytes_and_recovers_without_the_old_cursor |
| `src/desk/updates.rs` | `src/desk.rs` `ui/app.js` `packaging/assemble.sh` `packaging/windows/start-wsl.sh` `mobile/ios/version.txt` `tests/launch.py` `tests/screens.py` `tests/clients.py` | 机主手动检查版本、平台包匹配和固定下载来源 | desk::updates::desktop_release_contract UI01 UI29 |
| `src/desk.rs` | `ui/navigation.js` `ui/history-cache.js` `mobile/android/src/HistoryCache.java` `tests/cache_contract.js` `tests/menu_contract.js` `tests/math_contract.js` `ui/math.js` `ui/katex.js` `ui/katex.css` `ui/harnesses.css` `ci/preview_assets.py` `ui/files.js` `src/main.rs` `src/net.rs` `src/host.rs` `src/store.rs` `ui/agent.js` `ui/phone.js` `ui/devices.js` `ui/quota.js` `ui/tour.js` `ui/pickers.js` `ui/conversation.js` `ui/message-actions.js` `tests/phone_ui.py` `mobile/android/src/MessageActions.java` `mobile/android/src/MessageProvider.java` `mobile/android/src/ScanPanel.java` `mobile/android/src/ScanCamera.java` `mobile/android/src/QrFrame.java` `mobile/android/test/QrFrameTest.java` `mobile/android/src/Dictation.java` `mobile/android/src/OfflineSpeech.java` `mobile/android/native/dictation.c` `mobile/android/src/Updates.java` `mobile/android/src/UpdateTransfer.java` `mobile/android/test/UpdateTransferTest.java` `mobile/android/src/ReleasePolicy.java` `mobile/android/src/UpdateProvider.java` `mobile/android/test/ReleasePolicyTest.java` `ci/check_apk.py` `ci/sign_android.sh` `ci/test_sign_android.sh` `mobile/android/AndroidManifest.xml` `mobile/android/res/values/styles.xml` `mobile/android/res/values-night/styles.xml` `mobile/android/build.sh` `mobile/ios/project.yml` `mobile/ios/version.txt` `mobile/ios/build.sh` `mobile/ios/Dictation.swift` `mobile/ios/MessageActions.swift` `ui/app.js` `ui/index.html` `ui/style.css` `mobile/core/src/lib.rs` `mobile/core/src/routes.rs` `tests/clients.py` `tests/screens.py` `tests/phone_cli.py` `mobile/android/src/MainActivity.java` `mobile/android/src/ApprovalService.java` `mobile/android/test/Probe.java` `mobile/android/test/ScanPanelProbe.java` `tests/android_ui.py` `ci/android_ui.sh` `ci/ios_ui.sh` `mobile/ios/ConsoleTests.swift` `.github/workflows/mobile.yml` `mobile/ios/AgentBridge.swift` `mobile/ios/Scanner.swift` | 机主凭据、二维码消费、设备确认、界面和权限一致性 | UI01 UI02 UI03 UI04 UI05 UI08 UI09 UI10 UI11 UI12 UI13 NET02 PAIR05 PAIR06 NET03 NET04 NET05 LIVE01 LIVE02 LIVE03/claude PAIR07 acceptance::workspace_pairing_has_no_implicit_session_or_cross_project_fallback LIB03 UI14 UI15 UI16 UI17 UI18 UI19 UI20 UI21 UI22 UI23 UI27 RES03/claude RES03/codex POL08/codex UI28 |
| `src/platform.rs` | `src/main.rs` `src/net.rs` `src/engine/library.rs` `src/platform/unix.rs` `src/platform/windows.rs` | 按平台选择本地通信和文件身份，同一份业务操作 | POL03 NET01 LIB03 |
| `src/platform/unix.rs` | `src/engine/claude.rs` `src/engine/shared.rs` `tests/shared.py` `tests/desktop.py` `src/engine/mod.rs` `tests/launch.py` `tests/bridge.py` `src/main.rs` `src/engine/codex.rs` `src/engine/library.rs` `src/net.rs` | Unix 引擎搜索路径、用户校验、私有目录和文件戳 | NET01 LIB03 ENG01/codex TASK01/claude AG11 |
| `src/platform/engines.rs` | `src/platform/windows/install.rs` `src/platform/unix.rs` `src/platform/engines/windows.rs` `src/engine/mod.rs` `src/host.rs` `ui/app.js` `tests/desktop.py` | 查找可执行程序，区分安装、可执行性和协议兼容，远端不返回路径 | TASK02 AG11 acceptance::windows_engine_discovery |
| `src/platform/engines/windows.rs` | `src/platform/windows/install.rs` `src/engine/mod.rs` `src/acceptance.rs` | 区分安装痕迹、可启动文件与多个来源，目录响应隐藏路径 | acceptance::windows_engine_discovery |
| `src/platform/windows/install.rs` | `src/platform/windows.rs` `src/engine/task.rs` `src/engine/agy.rs` `src/engine/quota.rs` `src/host.rs` `src/desk.rs` `tests/windows_native.py` `ui/app.js` | 机主检测、WSL 检查、受管启动与新建前检查 | acceptance::windows_engine_discovery UI02 TASK02 |
| `src/platform/windows.rs` | `src/main.rs` `src/engine/codex.rs` `.github/workflows/packages.yml` `src/platform/windows/identity.rs` `packaging/windows/build.ps1` `tests/windows_native.py` | Windows 同用户管道、原生套接字和双击启动 | NET01 ENG01/codex |
| `src/platform/windows/identity.rs` | `src/platform/windows.rs` `src/platform/windows/storage.rs` `src/engine/claude.rs` | 进程用户、提升状态、启动时间和私有访问控制 | acceptance::eng_instance_identity POL03 |
| `src/platform/windows/storage.rs` | `src/net.rs` `src/engine/library.rs` `src/engine/files.rs` `src/engine/mod.rs` | 盘符、联接点、真实文件标识、持久身份 | FILE01 LIB03 acceptance::device_identity_persists_and_fails_closed |
| `src/main.rs` | `packaging/macos/Launcher.swift` `packaging/windows/Launcher.cs` `packaging/windows/start-wsl.sh` `packaging/linux/start.sh` `tests/launch.py` `packaging/assemble.sh` `.github/workflows/packages.yml` `.github/workflows/release.yml` `src/net.rs` `src/wire.rs` `src/desk.rs` `tests/bridge.py` `tests/desktop.py` `src/engine/claude.rs` `tests/claude_background.py` | 本机 UID、独占锁、CLI 参数、退出和 Iroh 能否走到相同的校验 | POL03 NET01 BG01/claude |
| `src/net.rs` | `packaging/rendezvous.py` `src/main.rs` `src/host.rs` `src/store.rs` `tests/desktop.py` | 公钥身份持久化、远端身份和本机身份隔离、地址 QR 可否误当授权 | PAIR03 PAIR04 NET01 acceptance::device_identity_persists_and_fails_closed |
| `src/wire.rs` | `ui/navigation.js` `ui/history-cache.js` `src/main.rs` `src/net.rs` `src/store.rs` `src/engine/mod.rs` | 反序列化、旧客户端兼容、意图摘要、操作权限、历史显示与工具归并 | acceptance::wire_valid_round_trip acceptance::wire_unknown_writes_and_extra_fields_are_rejected acceptance::tool_reverse_order_and_duplicate PAIR07 acceptance::workspace_pairing_has_no_implicit_session_or_cross_project_fallback LIB03 RES02/codex acceptance::page_reuse_requires_the_same_authorized_prefix UI28 |
| `src/host.rs` | `ui/navigation.js` `ui/history-cache.js` `tests/moved.py` `tests/clients.py` `src/store.rs` `src/engine/mod.rs` `src/net.rs` `tests/desktop.py` `tests/claude_background.py` | 本机能力过滤、并发入队、旧结果查询、操作前后授权、退出期间的在途副作用 | LIVE01 LIVE02 BG02/claude BG05/claude SEND11 SEND12 POL05 acceptance::policy_revocation_at_commit PAIR07 acceptance::workspace_pairing_has_no_implicit_session_or_cross_project_fallback LIB03 LIB04 LIB05 SCOPE01 RES01/codex RES01/claude RES03/codex RES03/claude POL08/codex acceptance::page_reuse_requires_the_same_authorized_prefix UI28 |
| `src/store.rs` | `ui/history-cache.js` `src/host.rs` `src/wire.rs` `src/main.rs` `src/acceptance.rs` | 幂等键、重启恢复和撤销分界点，迁移时不能丢失未知命令 | acceptance::send_restart_never_replays_uncertain acceptance::send_same_id_different_model_or_target_conflicts acceptance::policy_device_scoped_ids acceptance::interrupt_migration_and_revocation PAIR07 acceptance::workspace_pairing_has_no_implicit_session_or_cross_project_fallback acceptance::page_reuse_requires_the_same_authorized_prefix UI28 |
| `src/engine/compat.rs` | `src/engine/agy.rs` `src/engine/claude.rs` `src/engine/codex.rs` `src/engine/task.rs` `tests/desktop.py` `tests/clients.py` | 当前连接的协议握手和可选能力，产品版本只用于诊断 | AG01 AG02 AG08 AG11 TASK02 SEND13/codex CC04 |
| `src/engine/mod.rs` | `src/platform/unix.rs` `src/engine/task.rs` `src/engine/quota.rs` `tests/moved.py` `src/host.rs` `src/engine/codex.rs` `src/engine/claude.rs` `src/engine/agy.rs` `src/engine/shared.rs` | 会话标识和能力名称必须与实际可执行动作一致，新引擎不能默认全开 | ENG01/codex ENG01/claude AG02 MOD05 RES01/claude RES01/codex RES02/claude RES02/codex RES03/claude RES03/codex |
| `src/engine/quota.rs` | `src/engine/task.rs` `src/engine/codex.rs` `src/engine/library.rs` `src/host.rs` `src/store.rs` `ui/app.js` `ui/quota.js` `tests/screens.py` | 各引擎独立的只读额度和整机授权，过滤敏感字段 | engine::quota::codex_quota_tracks_the_correct_bucket_and_reset QUOTA01 UI24 PAIR05 SCOPE01 |
| `src/engine/codex.rs` | `tests/windows_native.py` `tests/clients.py` `src/host.rs` `src/wire.rs` `tests/codex.py` `tests/echo_mcp.py` `ci/bootstrap.sh` | 交互线程识别、当前轮次、模型作用域、工具命名空间及草稿 | INT01/codex INT02/codex INT03/codex CX01 CX02 NAME01/codex MOD02 MOD03 ENG02/codex TOOL09/codex CX01@0.179.0 INT01/codex@0.179.0 TOOL09/codex@0.179.0 RES01/codex RES01/codex@0.179.0 RES02/codex RES02/codex@0.179.0 CX01@0.180.0 INT01/codex@0.180.0 TOOL09/codex@0.180.0 RES01/codex@0.180.0 RES02/codex@0.180.0 RES03/codex REC01/codex POL08/codex |
| `src/engine/claude.rs` | `tests/moved.py` `src/host.rs` `src/store.rs` `src/main.rs` `tests/claude_background.py` `tests/phone_cli.py` `tests/claude.py` `tests/claude_controls.py` `tests/claude_sdk.mjs` `tests/echo_mcp.py` `ci/bootstrap.sh` | 后台加入、迁移与重新授权、peer 归因、版本只读、拒收、JSONL 半行、超时对账与工具卡片 | BG01/claude BG02/claude BG03/claude BG04/claude BG05/claude BG06/claude SDK01/claude SDK02/claude RED01/claude RED02/claude RED03/claude MOD06/claude RC01/claude CC01 CC02 CC03 CC04 TOOL09/claude RES01/claude RES02/claude RES03/claude REC01/claude |
| `src/engine/task.rs` | `tests/windows_native.py` `tests/bridge.py` `tests/screens.py` `src/host.rs` `src/store.rs` `src/engine/codex.rs` `src/engine/claude.rs` `src/engine/decision.rs` `ui/app.js` | 默认设置、切换、受管轮次、接续期间的写入锁、重用原生 ID | TASK01/codex TASK01/claude TASK02 TASK03/codex UI06 UI22 RES01/claude RES01/codex RES02/codex RES02/claude REC01/codex REC01/claude POL08/codex |
| `src/engine/decision.rs` | `src/engine/task.rs` `src/engine/codex.rs` `src/engine/agy.rs` `src/host.rs` `src/store.rs` `ui/app.js` | 请求归属、原生回复和并发撤销 | DEC01 DEC02 DEC03/codex DEC04/codex UI07 acceptance::decisions_once_cancel_deny_and_secrets LIB03 |
| `src/engine/library/rollout.rs` | `src/engine/library.rs` `src/engine/task.rs` `src/engine/quota.rs` `src/platform/windows/storage.rs` | Codex 压缩历史的逻辑字节、解码边界、原生还原后的身份 | engine::library::rollout::compressed_history LIB03 RES01/codex QUOTA01 |
| `src/engine/library.rs` | `src/engine/library/rollout.rs` `tests/codex.py` `tests/desktop.py` `tests/screens.py` `tests/moved.py` `src/host.rs` `src/engine/codex.rs` `src/engine/claude.rs` `src/wire.rs` `ui/app.js` | 账户记录、原生名称、分页、文件身份、延迟恢复、会话设置与分支 | NAME01/codex NAME01/codex@0.179.0 NAME01/codex@0.180.0 LIB01 LIB02 TOOL10 POL06 LIB03 RES01/codex RES01/claude UI15 RES02/codex RES02/claude RES03/claude RES03/codex |
| `src/engine/agy/content.rs` | `src/engine/agy.rs` `src/engine/agy/saved.rs` `src/engine/agy/mirror.rs` `src/engine/files.rs` `ui/preview.js` `tests/acp_stub.py` `tests/desktop.py` | 同一 ACP 消息的文字、内嵌附件和时间，区分上下文与本轮用量 | LIB03 UI17 |
| `src/engine/agy/mirror.rs` | `src/engine/agy/saved.rs` `src/engine/library.rs` `src/platform.rs` `ui/app.js` `tests/desktop.py` `tests/screens.py` | 已核对项目的占用会话只读镜像、缺口与游标 | LIB03 UI17 |
| `src/engine/agy/saved.rs` | `src/engine/agy.rs` `src/engine/library.rs` `src/host.rs` `src/engine/shared.rs` `tests/acp_stub.py` `tests/desktop.py` | 受信项目的会话列表、读取、接续与分支 | UI17 AG02 FORK01/antigravity LIB03 |
| `src/engine/agy/options.rs` | `src/engine/agy.rs` `src/engine/task.rs` `src/host.rs` `ui/app.js` `tests/acp_stub.py` `tests/desktop.py` | ACP 会话级模型、推理强度、权限模式与变更确认 | AG03 MOD05 UI21 |
| `src/engine/agy.rs` | `src/host.rs` `src/wire.rs` `tests/acp_stub.py` `tests/desktop.py` `ci/bootstrap.sh` | 子进程生命周期、分支身份、异步回包、权限请求、模型配置和取消 | FORK01/antigravity INT01/antigravity INT02/antigravity AG01 AG02 AG03 AG04 AG05 AG06 AG07 AG08 LIB03 REC01/antigravity |
| `src/engine/shared.rs` | `src/main.rs` `src/engine/mod.rs` `src/acceptance.rs` `tests/shared.py` `ci/bootstrap.sh` | 账户目录与项目隔离、活动状态误判、共享终端启动参数和旧版兼容 | AG09 AG10 AG11 acceptance::shared_strict_active_inventory |
| `src/acceptance.rs` | `ci/cases.txt` `ci/admission.py` `ci/check_docs.py` `.github/workflows/admission.yml` | 测试被忽略、换名、删掉或错误复用时要阻断 | acceptance::send_concurrent_duplicates_have_one_winner |

## 常见的连锁修改

### 增加一个操作或模型设置

1. 明确发送者、目标、作用几轮、能否撤销、能观测到的事实和不支持时的错误。先写成功与反例。
2. 更新 wire 的枚举、字段验证、target 和 message 分类。序列化参与摘要。新增默认字段可能令升级前的同 ID 重试变为冲突，不能直接删旧表。
3. 修改 Host 派发和 Store 权限矩阵。区分本机、机主设备只读、机主设备可写。新增远端操作要做拒绝测试。
4. 检查每个引擎的 actions、实际落地与不支持路径。模型切换需要检查真实上游请求及原 PC 后续轮次。不能把配置 OK 当作模型已经执行。
5. 更新协议表、客户端提示、测试驱动和 CI 基线。入口展示和后端拒绝要独立验证。

### 更换原生引擎版本

同时检查安装工件摘要、握手身份、会话发现、读写和权限请求。对旧版保留一个明确的退化用例。读取真实请求或实际效果，保留未知版本满足契约、已知版本协议损坏及单项能力缺失的对照。版本号只登记测试证据，禁止充当运行时准入依据。

### 改工具、历史或实时订阅

检查三套事件来源和工具 ID 的作用域。保持部分记录、缺 ID、重复、逆序、新字段和过长输出的语义。保留对新工具的安全降级。引入持久增量前定义视图代次、连续水位、缺口重建和授权变化后的缓存失效。新增历史字段必须检查日志和未来分享投影。

### 改并发或存储

至少画出“持久化前、持久化后原生调用前、调用后回执前、撤销同时发生”四个停机点。写清每处重启是否允许派发。其他会话不能等一个模型的整轮回复，活动会话上的取消仍可达。不能在数据库事务中等待网络。

### 开放给好友或其他 Agent

先定义新的身份、短期邀请、可见范围和独立视图。保留原机主与终端用例。优先上线只读、再上线独立建议区。自然语言也可能触发工具，未经隔离不能授予陌生人现有机主会话的直接执行权。详见[权限边界](security.md)。
