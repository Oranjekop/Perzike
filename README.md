# Perzike

<p align="center">
  <img src="build/icon-rounded.png" alt="Perzike 应用图标" width="96" height="96">
</p>

<h3 align="center">Another <a href="https://github.com/MetaCubeX/mihomo">Mihomo</a> GUI</h3>

<p align="center">
  <a href="https://github.com/Oranjekop/Perzike/releases">
    <img alt="GitHub release" src="https://img.shields.io/github/v/release/Oranjekop/Perzike?include_prereleases">
  </a>
</p>

## 应用截图

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/perzike-proxies-dark.png">
  <img src="images/perzike-proxies-light.png" alt="Perzike 代理组界面，显示示例节点、延迟和侧栏">
</picture>

## 特性

- 内置稳定版 Mihomo 内核，首次切换到预览版时按需下载，支持规则代理、系统代理和 TUN。
- 支持订阅管理、Sub-Store 和配置覆写。
- 支持本地备份与 WebDAV 备份、恢复。
- 支持连接查看和流量统计。

## MCP 接入

MCP 默认关闭。在「应用设置 → MCP 接入」中开启服务，输入或生成密钥并保存，再点「复制接入配置」，将配置添加到支持 Streamable HTTP 的本机客户端。

服务仅监听 `127.0.0.1`。默认地址为 `http://127.0.0.1:17890/mcp`，端口以设置页为准。客户端使用 `Authorization: Bearer <接入密钥>` 请求头。关闭接入或更换密钥即可撤销旧客户端的访问权限。系统安全存储不可用时，应用重启后需重新输入原密钥才能复制配置。

| 用途 | 工具与返回内容 |
| --- | --- |
| 连接排障 | `explain_connection` 按主机名查询已观测到的活动连接，返回命中规则和代理链。无匹配表示当前未观测到连接。`diagnose_proxy` 汇总系统服务状态、内核可达性、最近测速和错误类别。 |
| 运行状态 | `get_status` 查看应用和内核状态，`get_active_profile` 查看当前配置，`list_profiles` 列出已有配置。 |
| 代理与规则 | `list_proxy_groups` 查看组和当前节点，传入 `group` 可分页查看候选节点和最近延迟。`list_providers` 查看代理或规则提供者摘要。 |
| 流量统计 | `get_traffic_summary` 查看内核累计流量和活动连接数，`get_traffic_trend` 查看小时、日或周的聚合趋势，`get_traffic_ranking` 按策略或网卡查看排行。 |
| 订阅与操作记录 | `get_profile_update_status` 查看远程订阅的自动更新设置、上次更新时间和本次运行的失败类别。`list_operations` 查看本次运行最近 100 次 MCP 切换操作。应用重启后清空会话记录，共享密钥无法区分调用客户端。 |

支持 MCP Prompt 的客户端可通过 `troubleshoot_proxy` 发起只读排查，结合连接证据和服务状态定位问题。

以下权限默认关闭，可在 MCP 设置中分别开启：

- **允许主动测速**：开放 `test_proxy_delay` 和 `test_group_delay`。使用 Perzike 配置的测速地址，组内测速每次最多五个候选节点。
- **允许切换代理节点**：开放 `select_proxy` 和 `restore_auto_proxy`，用于切换已有节点或解除自动代理组的手动固定。
- **允许切换订阅配置**：开放 `switch_profile`。切换已有配置会重载内核，现有连接可能中断。

## 开发

开发环境推荐 Node.js 22.13 或更新的 22.x 版本。pnpm 版本以 `package.json` 中的 `packageManager` 为准，当前为 10.15.0。

```bash
git clone https://github.com/Oranjekop/Perzike.git
cd Perzike
pnpm install
pnpm dev
```

开发构建需要 Go 1.26 或更新版本。`pnpm install` 会下载当前平台所需的内核和辅助资源，并从 `native/perzike-service` 编译系统服务。若启动时提示 Electron 未正确安装，可在项目根目录执行 `node node_modules/electron/install.js`。

| 命令                  | 用途                                                          |
| --------------------- | ------------------------------------------------------------- |
| `pnpm typecheck`      | 检查主进程和渲染进程的 TypeScript 类型                        |
| `pnpm test:uninstall` | 运行卸载回归测试，需要 Bash，Windows 额外检查 PowerShell 分支 |
| `pnpm lint`           | 检查并自动修复 ESLint 问题                                    |
| `pnpm format`         | 使用 Prettier 格式化代码                                      |
| `pnpm prepare`        | 重新准备内核和辅助资源                                        |

## 构建

在目标平台上运行对应命令，产物生成到 `dist/`。可在命令末尾指定 `--x64` 或 `--arm64`，并按需指定单一打包目标。

| 平台    | 命令示例                     | 发布产物                       |
| ------- | ---------------------------- | ------------------------------ |
| Windows | `pnpm build:win nsis --x64`  | `.exe` 安装包    |
| macOS   | `pnpm build:mac pkg --arm64` | `.pkg` 安装包                  |
| Linux   | `pnpm build:linux deb --x64` | `.deb`、`.rpm`、`.pkg.tar.zst` |

仓库的 GitHub Actions 在推送版本标签后构建并发布文件。Linux LoongArch 使用 CI 中的专用 Electron 和打包配置。

正式版与测试版均提供 Windows x64/ARM64 NSIS 安装包、macOS Intel/Apple 芯片通用 PKG，以及 Linux x64、ARM64 和 LoongArch64 的 DEB、RPM、Pacman 原生包。

从 1.26.x 迁移到 v1.0.0 时，请从发布页下载安装包并手动安装。旧客户端会将 1.0.0 判为较早版本。

## 卸载

- **Windows 安装版**：从系统“已安装的应用”卸载，会先停止并删除系统服务。个人安装也可能需要管理员授权；取消授权或服务清理失败时会中止卸载。升级只停止服务，不删除服务注册。
- **Linux**：通过 apt/dpkg、rpm/dnf、pacman 或 AUR 卸载时，会清理服务注册、开机启动项、服务 socket 和 `/run/perzike` 下的服务运行副本。升级保留服务注册。
- **macOS**：在应用设置中点击「卸载…」，确认并按系统提示授权。应用会清理系统服务和登录启动项，然后移到废纸篓。订阅与配置会保留。若应用打不开，可先退出 Perzike，再运行随安装包发布的 `perzike-macos-<版本>-<架构>-uninstall.command`，也可在终端执行：

```bash
sudo /bin/sh "/Applications/Perzike.app/Contents/Resources/perzike-uninstall.command"
```

macOS 卸载脚本会清理当前服务和旧版 helper，核验应用标识后删除 `Perzike.app`，保留用户配置。安装在其他位置时，可把应用的绝对路径作为独立脚本的第一个参数。直接将应用拖入废纸篓不会触发服务卸载；如果已删除应用，可运行随包发布的独立脚本清理残留服务。

旧 Windows 便携版用户可先备份配置。如果装过系统服务，请在旧应用中卸载服务，再安装新版并恢复配置。

## 开源许可与上游

Perzike 基于 [xishang0128/sparkle](https://github.com/xishang0128/sparkle) 修改并继续开发。Sparkle 派生自 [Clash Party（原 Mihomo Party）](https://github.com/mihomo-party-org/clash-party)。感谢原作者与贡献者。Perzike 按 GNU 通用公共许可证第 3 版发布，完整条款见 [LICENSE](LICENSE)。上游原有版权和许可声明应保留，Perzike 的修改及日期见 [提交记录](https://github.com/Oranjekop/Perzike/commits/master/)。

系统服务源码从 [perzike-service](https://github.com/Oranjekop/perzike-service/tree/49f4ed6a96a4a91da3ba50bc0f49fb6d89fc28a2) 导入，许可证见 [native/perzike-service/LICENSE](native/perzike-service/LICENSE)。
