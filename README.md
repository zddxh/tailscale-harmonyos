# Tailscale for HarmonyOS

Tailscale 的非官方鸿蒙原生移植项目，包含 ArkTS 界面、VPN 扩展、C++ 桥接和 Go 网络核心。安装文件为鸿蒙 `.hap` 包，当前用于开发和真机验证。

最后更新：2026-12-01。

## 当前版本

[v0.3.19-harmony.4 连接加速版](https://github.com/zddxh/tailscale-harmonyos/releases/tag/v0.3.19-harmony.4)（versionCode `3190019`）已完成真机验证。同一手机、同一 Wi-Fi 下，连接从旧版一轮 16.5 秒降至 7.8–8.2 秒，最终包复测 8.1 秒。系统确认断开后及时显示未连接；后台管理核心仍需准备，再次连接按钮会等待其就绪。结果限于本次有限样本，详情见 [连接速度验证](FAST-CONNECT-REPORT.md)。

**后台长连仍有未解决问题：** `.3` 修复了已定位的 FD 泄漏，但后续仍出现约 15 分钟后台进程被强制结束；`.4` 增加退出诊断，本次连接加速不代表该问题已修复。

- [下载鸿蒙安装包](https://github.com/zddxh/tailscale-harmonyos/releases/download/v0.3.19-harmony.4/tailscale-harmonyos-fast-connect-signed.hap)
- [下载完整源码包（含预构建原生库）](https://github.com/zddxh/tailscale-harmonyos/releases/download/v0.3.19-harmony.4/tailscale-harmonyos-fast-connect-source.zip)
- [文件 SHA256](https://github.com/zddxh/tailscale-harmonyos/releases/download/v0.3.19-harmony.4/FAST-CONNECT-SHA256SUMS) · [全部版本与文件](docs/RELEASES.md)

前版 `.3` 修补 OpenHarmony Go 网络接口查询未释放 socket 和 `getifaddrs` 结果的问题。修复前，系统在后台 287.028 秒时以 `ResourceLeak:Fd Leak` 终止应用，VPN 进程有 20,313 个 FD；修复后一次 757.335 秒观察中 FD 稳定，随后 MagicDNS / HTTP 验证通过，但后续约 15 分钟强制退出说明长连问题尚未全部解决。历史证据见 [后台修复报告](BACKGROUND-REPORT.md) 和 [验证记录](BACKGROUND-VERIFICATION.json)。

安装包采用设备开发签名，仅适用于签名授权设备。其他设备需自行配置开发签名并构建。仓库和源码压缩包不含私有签名材料、密码或设备登录状态。

## 源码与构建

```text
ArkTS UI / VpnExtensionAbility
  → C++ Node-API 桥接
  → OpenHarmony arm64 Go 共享库
  → Tailscale v1.86.5
  → HarmonyOS VPN TUN
```

| 路径 | 内容 |
| --- | --- |
| `entry/src/main/ets/` | 界面、物理 DNS 监测和 VPN 扩展 |
| `entry/src/main/cpp/` | C++ NAPI 桥接 |
| `native/go_bridge/` | Go 后端、独占锁及 DNS 回归测试 |
| `third_party/tailscale/` | 固定版本及补丁后的 Tailscale 源码 |
| `native/SOURCE_LOCK.json` | 上游提交、工具链版本、资源释放补丁和校验信息 |
| `tests/` | 状态、扩展绑定、原子写入及重连控制流回归 |
| `scripts/` | 原生库构建、HAP 打包及调测脚本 |

从 Git 克隆后，先按 [本机构建说明](BUILD_LOCAL.md) 准备 DevEco Studio 和固定版本的 OpenHarmony Go 工具链，再构建原生库和 HAP。编译后的 `.so` 不纳入 Git；需要预构建库时，使用 Release 中的完整源码压缩包。

## 验证范围

本版 40/40 host tests、Go prepare/ownership 专项 race tests、`go vet`、Go/C++/TypeScript/general 审查，以及原生库、ArkTS 和 HAP 签名构建通过。已完成连接计时、断开界面及 MagicDNS / HTTP 验证；HTTP 验证在最后的 UI 停止交接重试修正之前完成，此后 Go/C++ 连接核心未变化。本轮未重新进行 30 分钟后台测试，不承诺系统强制终止、强制停止或重启后自动保持连接。

完整 Go 测试仍有原有的 `TestClassifyPeerDevice/laptop` 失败：ThinkPad 被分类为 tablet，此次未改动该逻辑。短主机名搜索、自建 tailnet DNS 上游、实时切网和 API 23 真机兼容性仍待验证。前版 DNS 的验证范围保留在 [DNS 报告](DNS-REPORT.md) 和 [记录](DNS-VERIFICATION.json)。

启动连接后立即切到后台，防御性扩展绑定可能延后到应用再次进入前台。`.3` 验证该场景时，绑定前的 TUN 与 HTTP 访问仍正常，返回应用后已确认绑定成功；不将此结果扩展为所有启动时序的保证。

原工程及本地整理前的 README 保存在 [历史说明快照](docs/UPSTREAM_README.md)，其中历史测试范围不代表本次执行结果。

应用基于 `flypigJ/Tailscale-OHOS`，网络核心基于 Tailscale。上游来源、许可及预构建库说明见 [第三方说明](THIRD_PARTY_NOTICES.md)。
