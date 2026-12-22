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

本机服务监听 `127.0.0.1`。默认地址为 `http://127.0.0.1:17890/mcp`，端口以设置页为准。客户端使用 `Authorization: Bearer <接入密钥>` 请求头。关闭接入或更换密钥即可撤销旧客户端的访问权限。系统安全存储不可用时，应用重启后需重新输入原密钥才能复制配置。

可在「接入客户端」中新增最多 32 个客户端，分别设置名称、密钥、有效期和权限。可选基础只读、只读诊断、网络测试、代理管理、完整管理或自定义权限。保存后选中对应客户端再复制配置。主密钥可查看全部客户端的操作记录，独立密钥只能查看自身记录。

局域网 HTTPS 默认关闭。开启时填写本机私网 IPv4 地址、PEM 证书和私钥路径。地址须位于 `10.0.0.0/8`、`172.16.0.0/12` 或 `192.168.0.0/16`，有效证书的 IP SAN 须包含该地址，客户端需信任签发证书的 CA。为独立客户端开启局域网权限并保存，再点「复制局域网配置」。局域网与本机使用相同端口，主密钥限本机使用。

选择全部工具组时，基础只读开放 36 个工具，全权限共 309 个，另有 5 个提示词和 3 个资源。`get_capabilities` 返回当前客户端可调用的工具、资源和提示词。单次响应上限为 256 KiB，超长结果按返回的 token 和 nextOffset 调用 `read_result_page` 续读。分页缓存按客户端隔离，保留 60 秒，全局最多 16 项、8 MiB。

| 用途           | 工具与返回内容                                                                                                                                                                                                                                                                                                                      |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 规则分析       | `list_rules` 按顺序和筛选条件分页查看规则，`get_rule_statistics` 汇总命中、未命中次数及最近时间。`match_rule` 支持本地 text/YAML 的 classical、domain、ipcidr 规则集，以及 GEOIP、IP-ASN、通配符和逻辑组合。可补充目标 IP、端口、协议和进程。前置条件缺失或遇到无法解析的规则集（如 MRS）时返回 `unknown`，并列出可确定的后续候选。 |
| 网络环境       | `get_network_summary` 查看运行时长、内核内存、实时速率、TUN、系统代理配置、DNS 模式和 IPv6 状态。速率和内存样本超过 5 秒后返回空值。`lookup_geoip` 从本地数据库查询 IP 所属国家、标签及 ASN。                                                                                                                                       |
| 连接排障       | `explain_connection` 按主机名查询已观测到的活动连接，返回命中规则和代理链。无匹配表示当前未观测到连接。`diagnose_proxy` 汇总系统服务状态、内核可达性、最近测速和错误类别。                                                                                                                                                          |
| 运行状态       | `get_status` 查看应用和内核状态，`get_active_profile` 查看当前配置，`list_profiles` 列出已有配置。                                                                                                                                                                                                                                  |
| 代理与规则     | `list_proxy_groups` 查看组和当前节点，传入 `group` 可分页查看节点协议、健康状态和延迟历史。`get_proxy_health` 汇总最近最多 10 次测速的成功率、平均延迟和标准差。`list_providers` 查看代理或规则提供者摘要。                                                                                                                         |
| 流量统计       | `get_traffic_summary` 查看内核累计流量和活动连接数，`get_traffic_trend` 查看小时、日或周的聚合趋势，`get_traffic_ranking` 按策略或网卡查看排行和流量占比。                                                                                                                                                                          |
| 订阅与操作记录 | `get_profile_update_status` 查看远程订阅的自动更新设置、上次更新时间和本次运行的失败类别。`list_operations` 查看本次运行最近 100 次 MCP 管理操作。应用重启后清空会话记录，共享密钥无法区分调用客户端。                                                                                                                              |

资源 `perzike://network`、`perzike://rules` 和 `perzike://traffic` 提供网络、规则和流量摘要。可通过 `troubleshoot_proxy`、`diagnose_dns`、`check_routing`、`choose_proxy` 和 `troubleshoot_subscription` 发起排查。`run_network_diagnostics` 默认检查本机状态，主动探测需开启网络测试。

以下权限默认关闭，可在 MCP 设置中分别开启：

- **允许查看网络、连接和日志明细** 开放网卡、网关、系统 DNS 和默认路由详情。`list_connections` 查询活动连接、持续时间与上下行速度，`get_connection_detail` 按 ID 查询连接，`list_recent_connections` 查询授权后观测到的最近 30 分钟内最多 2,000 条连接，可用 `status: "closed"` 筛选已从快照消失的连接。采样间隔内结束的短连接可能漏记。关闭权限或更换密钥会清空连接历史和事件。`get_recent_events` 查看最近 200 条内核、网络、订阅和策略事件。`search_logs` 按时间、级别和关键词检索脱敏后的内核缓存日志。
  - `diagnose_domain` 默认在本地结合实际连接、错误、规则推演和节点健康排障。`search_rule_set` 搜索本地规则集。`explain_connection` 可根据当前规则集推断内部条目，实际规则和策略链取自连接记录。
  - `explain_routing` 对照实际连接和规则推演，`batch_match_rules` 批量检查域名、IP 或 URL，`analyze_rules` 检查冲突、遮蔽、缺失引用和零命中，`benchmark_rule_matching` 统计本地推演耗时与索引开销。支持 MRS 域名和网段、GEOSITE、子规则及受限正则。信息不足时返回 `unknown`。同时授权配置读取后，`get_rule_source` 可追溯规则来源。
  - `get_dns_statistics` 统计近期 MCP 解析样本，`lookup_fake_ip` 查询实际观测到的候选映射。`watch_events` 与 `watch_connections` 支持游标续读，每次最多等待 15 秒，每个客户端最多同时等待两次。
  - `get_process_traffic`、`get_device_traffic`、`get_policy_usage` 和 `get_traffic_breakdown` 按当日授权期间的连接采样汇总，最多记录 10,000 种组合。`get_hourly_traffic` 按自然小时汇总，`get_speed_history` 最多返回最近 300 秒的速度。`get_performance` 和 `get_proxy_runtime_status` 查看性能和运行状态。
  - `get_traffic_ranking` 支持 `groupBy: "host"`，`get_traffic_detail` 按排行中的 key 查看日趋势和各维度明细。
- **允许查看脱敏配置和订阅用量** 开放 `get_runtime_config`、`compare_profiles` 和 `get_subscription_usage`。运行配置按白名单展示，`live` 单列内核当前设置和规则数。可对比原始、当前、覆写、运行四个阶段或两份已保存的配置。订阅用量取自本机记录。
- **允许查询 DNS 和测试网站** 开放以下主动探测，共享 5 秒冷却时间。
  - `query_dns` 查询内核记录和 TTL。`compare_dns` 对比系统、内核和可选公网 DNS。明细权限同时开启时，`diagnose_domain` 可传 `resolve: true` 主动解析。`diagnose_dns_leak` 提供配置和解析差异线索，仅凭这些信息无法判定泄露。
  - `get_public_ip` 通过 ipify 查询直连与当前代理的 IPv4、IPv6 出口。`test_url` 对公网 HTTP(S) 默认端口发送 HEAD 请求。当前代理按 IP 建连，可能改变域名分流。本机直连可能经过 TUN。指定节点时使用独立内核，保留 Host 和 SNI，可查看 TLS、跳转域名和多次采样。支持静态代理链、内联提供者及工作目录下有明确路径的 YAML 提供者缓存（最大 4 MiB）。复杂名称重写、来源不唯一或缺少节点数据时会返回失败。`trace_dns` 对照系统和内核解析，按配置推断 DNS 策略，实际使用的上游可能未知。
- **允许上传和下载测速** 开放 `test_policy_bandwidth`，通过指定节点、能确定当前节点的策略组或 DIRECT 从 speed.cloudflare.com 下载，每次最多 4 MiB。

- **允许主动测速**：开放 `test_proxy_delay` 和 `test_group_delay`。使用 Perzike 配置的测速地址，组内测速每次最多五个候选节点。
- **允许切换代理节点**：开放 `select_proxy` 和 `restore_auto_proxy`，用于切换已有节点或解除自动代理组的手动固定。
- **允许切换订阅配置**：开放 `switch_profile`。切换已有配置会重载内核，现有连接可能中断。
- **允许修改模式、系统代理、TUN 和诊断设置** 开放 `set_mode`、`set_system_proxy` 和 `set_tun`。模式支持 `rule`、`global`、`direct`。切换 TUN 会重启内核。
- **允许断开连接和清理 DNS 缓存** 开放 `flush_dns_cache`，可选 `dns` 或 `fakeip`。同时允许查看连接明细后，可用 `close_connection` 断开 `list_connections` 返回的单条活动连接。
- **允许更新订阅、提供者和地理库** 开放 `update_provider` 和 `update_profile`，仅支持已有提供者和远程订阅。订阅下载上限 16 MiB，超时 30 秒。可结合配置读取权限预览差异，并通过 `expectedCandidateVersion` 核对下载版本。当前订阅默认保存后等待重启，选择立即应用需内核管理权限。
- **允许临时调整规则和节点避让** 用 `set_rule_enabled` 启停规则，`manage_temporary_rule` 增删或查询优先匹配的临时规则，`set_policy_avoidance` 查询或调整自动策略组的避让节点。临时规则支持批量添加、修改、排序和清空，避让支持跨组批量操作，两者均可设置有效期。默认软避让支持 URLTest 和 Fallback，每 15 秒检查一次健康状态，健康备选耗尽时恢复自动选择。更改接入权限或监听配置会结束当前软避让。指定 `mode: "hard"` 可硬排除节点，也适用于 LoadBalance。临时规则及硬排除会热重载，重载原配置或重启内核会清除临时调整。
- **允许校验、重载配置和重启内核** 用 `validate_profile` 检查当前生成配置或指定配置的原始文件，`reload_profile` 热重载当前生成配置，`restart_core` 重新生成配置并重启内核。

配置读取权限还开放 `list_profile_sections`、`get_profile_section`、`preview_profile_change` 和 `get_profile_history`。支持 13 个分段。`rules`、`proxy-groups`、`hosts` 和 `profile` 支持整段替换。`dns`、`tun`、`sniffer`、`proxy-providers`、`rule-providers`、`sub-rules`、`proxies`、`listeners`、`geox-url` 支持白名单字段的局部修改。配置变更历史最多 20 份、合计 32 MiB。配置和覆写历史通过系统安全存储加密后可跨重启恢复，安全存储不可用时仅保留内存记录。

- **编辑与回滚** 分别授权 `replace_profile_section` 和 `rollback_profile`，写入时须提供当前源版本。分段替换前需合并所有分页，存在隐藏 hosts 条目时会拒绝整段替换。远程订阅下次更新可能覆盖本地编辑。
- **覆写管理** 配置读取权限开放 `list_overrides`、`get_override_detail`、`get_override_logs` 和 `get_override_impact`。另行授权后可用 `set_override_enabled` 和 `reorder_overrides` 启停或排序。影响当前配置且需要重启时还需内核管理权限。

### 网络与设备诊断

- 开启网络测试后，`test_policy_ip` 检查出口，`test_policy_udp` 可通过 `count` 指定 1 至 5 次 UDP 探测，返回每次延迟、未响应比例和相邻成功样本的抖动，`test_policy_connectivity` 综合检查解析、HTTP(S) 和 UDP，`compare_policy_routes` 对比策略。`test_nat_type` 通过 Cloudflare、Google STUN 比较本机 IPv4 映射，在服务公布备用地址时测试过滤行为。丢包、TUN 和多出口可能影响结果。
- `test_dns_servers` 批量对比公网 DNS。`test_interface_connectivity` 绑定网卡源地址进行探测，实际出口由系统路由决定。
- 明细权限下，`get_dns_cache` 和 `get_fake_ip_table` 查询当前客户端最近 30 分钟最多 500 条 MCP 解析观测形成的记录。`get_network_changes` 按需比较网卡、默认路由、系统 DNS 及本客户端查询过的出口 IP，保留最近 100 次变化。
- `list_devices`、`get_device_detail`、`get_device_connections`、`get_device_history` 按来源 IP 查询已观测设备。NAT 可能合并多个设备。`get_tun_status`、`get_route_table`、`get_neighbor_table` 和 `get_port_status` 查询本机状态，系统无法提供的字段返回未知。

### 日志、连接会话和接入安全

- 明细权限下，`watch_logs`、`watch_speed` 按游标续读，和连接、事件观察共用每客户端两个等待名额。`get_error_summary` 汇总内核缓存中的错误，`get_diagnostic_settings` 查看日志设置。修改日志等级、文件保留和容量还需授予运行设置权限，使用 `set_diagnostic_settings`。
- **允许保存和查询诊断历史** 开启本地日志簿，保留最近 7 天最多 4,000 条结构化事件和操作。使用 `get_logbook`、`get_logbook_detail`、`get_core_restart_history`、`get_network_history`、`get_operation_history` 及 `export_diagnostics` 查询或导出。独立客户端只可见自己的管理操作及共享生命周期事件。
- **允许记录和导出连接会话** 同时需要明细权限。`get_capture_filters` 和 `set_capture_filters` 管理默认过滤条件，`start_capture_session` 启动采样，`stop_capture_session` 手动结束。每客户端同时 1 个，全局最多 4 个。每次最多 30 分钟、500 条连接，本地默认为每个客户端保留最近 5 个结束会话。更改授权、监听配置或退出会结束正在采集的会话。单独调整工具组只影响对应客户端。
- `list_capture_sessions`、`list_capture_session_requests`、`get_capture_session_summary`、`compare_capture_sessions` 和 `analyze_capture_session` 用于检查会话。`export_capture_session` 支持 JSON 和 CSV。采集范围为连接元数据和流量增量，不含 HTTP 正文，采样间隔内结束的连接可能漏记。
- **允许查看接入安全记录和解除封禁** 开放 `get_mcp_clients`、`get_security_events`、`list_access_bans` 和 `clear_access_ban`。同一局域网来源在 60 秒内连续 8 次鉴权失败将临时封禁 5 分钟。本机仍可管理封禁。

### 配置变更与诊断对比

- 使用 `get_config_origin` 查看最近生成配置的字段来源，`explain_config_change` 预览影响。`patch_profile_section` 需要配置读取和编辑权限，提交时带上 `expectedVersion`，例如 `{"id":"local","section":"dns","patch":{"ipv6":false},"expectedVersion":"读取到的源版本","apply":false}`。监听器仅支持关闭已有 mixed/socks 的 UDP，地理库地址仅支持恢复默认值。
- `get_external_resources` 汇总提供者、地理库及覆写清单。`update_external_resources` 依据返回的版本和资源 ID 批量更新最多 20 个可更新 HTTP 提供者，`update_geo_database` 更新地理库。`get_resource_history` 查看本次运行最近 100 个批量或地理库更新结果。
- `preview_override`、`compare_override_results` 和 `validate_override` 支持 YAML 合并预览与 JS 语法检查。JS 预览使用匹配的历史执行摘要。`rollback_override` 恢复最近 50 次启停或排序变更，需要历史恢复与覆写管理权限。
- `analyze_subscription`、`compare_subscriptions` 按源配置核对静态节点、协议、重名和引用。地区按名称旗帜统计。明细权限下，`recommend_proxy`、`compare_proxy_performance` 基于最近 10 次健康检查，`find_unused_proxies` 按节点名称比对流量记录。
- 同时开启明细和配置读取后，`find_unused_rules` 检查零命中规则，`analyze_rule_conflicts` 检查遮蔽和冲突。`simulate_config_change` 可重放最近连接或提供最多 32 个目标，例如 `{"changes":{"prependRules":["DOMAIN,example.org,DIRECT"]},"targets":[{"domain":"example.org","port":443,"protocol":"tcp"}]}`。结果列出前后命中规则、策略转移、出口与前置代理链。
- `diagnose_application` 按进程分析连接，`diagnose_website` 默认只使用本地证据，主动访问需要网络测试权限。`get_health_report` 查询网络、内核和代理状态。`create_diagnostic_snapshot` 为每个客户端保留最多 8 份内存快照，`compare_diagnostic_snapshots` 对比两份快照或当前状态。更改授权、监听配置或退出时清空。

### 工具分组和接入自检

可为主密钥和独立客户端选择全部工具、单组或自定义组合。七组包括基础查询、网络排障、规则分析、流量分析、订阅管理、配置管理和管理工具。分组只缩小已授权范围。设置页支持预览清单、测试接入和查看最近活动。接入测试使用保存的密钥向所选监听地址请求工具清单。

- 复制格式支持通用接入指南、JSON、Claude、Cursor 和 Codex。Codex 输出 TOML，其他客户端专用格式输出 JSON。配置含接入密钥，Skill 可单独离线复制。
- `get_mcp_server_status`、`diagnose_mcp_connection` 和 `get_mcp_permissions` 查看监听、当前连接和授权。`search_mcp_tools` 按关键词、分组及只读属性搜索，`get_mcp_tool_details` 返回参数结构。
- `get_mcp_usage_stats` 和 `get_mcp_error_history` 记录当前客户端的调用统计和最近 100 次失败类别。安全管理权限下，`get_mcp_client_activity` 可查看已授权客户端的活动。

### 深度诊断和历史分析

- **DNS** 明细权限下用 `get_dns_lookup_times`、`get_dns_server_health` 和 `get_dns_cache_detail` 查询解析耗时、服务器表现和基于 TTL 估算的缓存寿命。网络测试权限下用 `explain_dns_policy` 查看策略推断，`get_dns_record_detail` 查看内核回答，`compare_dns_servers`、`analyze_dns_consistency`、`query_dns_by_interface` 和 `diagnose_ipv6_dns` 对比多来源结果及 IPv6 可达性。
- **策略与节点** 明细权限下，`get_proxy_protocol_status`、`get_proxy_connection_stats`、`get_proxy_failure_history`、`get_proxy_usage_score` 查询可见协议字段、连接、失败和使用热度。`explain_group_selection`、`compare_group_candidates`、`get_proxy_dependencies`、`analyze_proxy_chain` 和 `list_external_proxies` 分析选择依据、依赖和动态节点。`get_proxy_switch_history` 保留最近 500 条，30 秒采样可能遗漏短暂切换。
- **历史流量** 同时授予明细和历史权限后，按小时汇总到本地 SQLite。默认保留 62 天，可选 1–90 天，最多 10 万条。`get_traffic_records` 分页读取，`get_traffic_matrix` 按两项维度交叉统计，`get_policy_hourly_traffic`、`get_process_traffic_history`、`get_device_traffic_history`、`get_host_traffic_history` 和 `get_subscription_traffic_breakdown` 分析来源和趋势。`compare_traffic_periods`、`analyze_traffic_anomalies` 和 `export_traffic_report` 提供周期比较、异常检测与 CSV、JSON 导出。
- **配置事务** 先用 `get_config_schema` 和 `get_config_field` 核对字段，再用 `preview_config_patch` 验证多个分段，提交 `apply_config_transaction` 时提供源版本，建议同时核对候选版本。写入需读取和编辑权限，立即应用还需内核权限。`get_config_dependencies`、`find_config_references`、`analyze_config_redundancy` 和 `compare_effective_config` 查询引用、冲突及运行差异。`batch_set_overrides` 按版本批量启停覆写，`get_override_execution_history` 查询耗时和执行结果。
- **网络** 网络测试权限开放 `test_policy_jitter`、`test_ipv6_connectivity`、`test_dual_stack`、`test_tls_handshake` 和 `test_http_protocol`。测速权限开放 `test_policy_upload` 和 `benchmark_network_performance`，分别向 speed.cloudflare.com 上传最多 4 MiB 零填充数据、通过当前转发路径及直连各下载最多 4 MiB。明细权限开放 `diagnose_mtu`、`diagnose_route_conflicts` 和 `diagnose_port_conflicts`，报告本机配置与系统观测中的冲突线索。
- **设备** 明细权限下用 `get_device_identity`、`get_device_activity`、`get_device_policy_usage`、`get_device_destinations`、`get_device_network_path` 和 `diagnose_device_connectivity` 查询被动观测结果。`detect_device_changes` 首次调用建立基线，后续比较变化。`set_device_alias` 另需设备备注权限，备注按客户端和来源 IP 保存。
- **故障排查** 明细权限下用 `analyze_connection_failures`、`correlate_network_events`、`find_root_cause`、`compare_network_quality` 和 `analyze_proxy_stability` 分析失败、时间关联和节点表现。`generate_fix_plan`、`validate_fix_plan` 提供只读建议和验证，`predict_rule_impact` 的规则模拟还需配置读取权限。变更后通过 `verify_config_effect` 比较效果，`generate_diagnostic_report` 汇总证据及缺失项。

### 站点、节点和请求诊断

- 开启明细和诊断历史后，可按站点比较策略、节点、切换记录和传输质量。首下载和下载达 1 MB 的时间取首次达到条件的采样上界，缺测值为 null。推荐与模拟基于历史样本。可用工具有 `get_site_policy_stats`、`get_site_network_quality`、`recommend_site_proxy`、`compare_site_proxies`、`get_site_policy_history`、`explain_site_selection`、`detect_slow_sites`、`detect_unstable_routes`、`analyze_service_domains`、`simulate_site_optimization`。
- 外部节点支持按 provider 或 proxyId 区分同名项。测速先限定策略组，遇到组内重名可指定提供者单独测试。查询需要明细权限，追溯来源另需读取配置，测速使用节点测速权限。可用工具有 `test_external_proxy`、`resolve_proxy_identifier`、`get_external_proxy_detail`、`detect_duplicate_proxies`、`compare_proxy_providers`、`analyze_provider_health`、`get_provider_node_changes`、`find_proxy_origin`。
- 明细权限下可追踪规则匹配、优先级、遮蔽和规则集重叠。查询源文件位置需读取配置，命中历史还需历史权限，统计范围为最近 30 分钟内最多 2,000 条连接。可用工具有 `get_rule_source_location`、`get_rule_match_chain`、`trace_rule_evaluation`、`explain_rule_mismatch`、`compare_rule_priority`、`find_shadowed_rules`、`get_rule_hit_history`、`analyze_rule_set_overlap`、`suggest_rule_optimization`。
- DNS 诊断覆盖网卡、系统解析、路由、回退记录和 Fake-IP 冲突。A 与 AAAA 分开比较，缺少回退证据时保留未知状态。可用工具有 `get_system_dns_config`、`get_dns_route`、`get_dns_fallback_history`、`diagnose_dns_loop`、`analyze_fake_ip_conflicts`、`get_dns_policy_coverage`、`diagnose_dns_bootstrap`、`compare_dns_networks`、`analyze_dns_hijack`。
- 网站测试支持公网 HTTP(S) 默认端口，最多跟随 5 次重定向，每跳重新校验并固定公网地址，拒绝 HTTPS 降级。可用工具有 `get_certificate_chain`、`test_http_redirects`、`compare_http_responses`、`compare_http_protocols`、`compare_route_predictions`、`test_http_availability`、`get_http_timing_breakdown`、`diagnose_http_failure`。

### 采集、性能和自动化

- 连接会话支持 12 个过滤预设，每 5 秒记录时间线。可按客户端设置会话数量、容量及保留天数，上限为 20 个会话、16 MiB、365 天。保留天数为 0 时按数量和容量清理。检索、合并报告和清理工具包括 `get_capture_settings`、`set_capture_settings`、`get_capture_storage_usage`、`search_capture_sessions`、`get_capture_request_detail`、`get_capture_timeline`、`merge_capture_reports`、`delete_capture_session`、`clear_capture_history`。
- 性能历史权限默认关闭，需同时允许明细。每 2 分钟采样一次，内存默认保留 7 天，可设 1 至 30 天，最多 21,600 条。磁盘统计每分钟最多扫描一次，最多 5,000 项、2 秒。可查询直启或服务内核及界面进程，支持 Prometheus 导出。可用工具有 `get_performance_history`、`get_core_resource_usage`、`get_renderer_resource_usage`、`analyze_memory_growth`、`analyze_cpu_spikes`、`get_network_throughput_history`、`get_cache_statistics`、`get_storage_usage`、`get_performance_baseline`、`export_monitoring_metrics`。
- 自动化权限默认关闭。可按时间、网络变化、节点失败、MCP 订阅或配置更新触发任务，支持订阅阈值提醒和周报。每客户端最多 16 个任务，全局最多 128 个，并发上限为 4，每任务保留最近 10 次执行记录。运行时复核执行、监控及目标工具权限，撤权后任务停用，重新授权后需手动启用。可用工具有 `list_automation_tasks`、`get_automation_task`、`preview_automation_task`、`create_automation_task`、`update_automation_task`、`set_automation_enabled`、`delete_automation_task`、`run_automation_task`、`get_automation_history`、`get_automation_logs`。
- 工具面板支持搜索、收藏、单项禁用、组合预设导入导出和调用排行。可安装、更新、卸载 Codex 和 Claude 的个人 Skill，检测到自定义修改或更高版本时保留原文件。查询工具依赖、示例、成本、兼容性和会话摘要可用 `get_mcp_tool_groups`、`get_mcp_tool_dependencies`、`get_mcp_tool_examples`、`recommend_mcp_tools`、`get_mcp_tool_cost`、`get_mcp_compatibility`、`get_mcp_api_changes`、`get_mcp_session_summary`。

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
| Windows | `pnpm build:win nsis --x64`  | `.exe` 安装包                  |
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
