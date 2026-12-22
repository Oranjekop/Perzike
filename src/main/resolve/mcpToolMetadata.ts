import type { RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js'
import { category, requiredPermissions } from './mcpCatalog'
import { examplesFor } from './mcpToolExamples'

const optional: Record<string, (keyof McpPermissions)[]> = {
  get_traffic_ranking: ['allowDiagnostics'],
  explain_connection: ['allowDiagnostics'],
  diagnose_domain: ['allowNetworkTest'],
  diagnose_website: ['allowNetworkTest'],
  run_network_diagnostics: ['allowNetworkTest'],
  validate_fix_plan: ['allowConfigRead', 'allowHistory', 'allowPolicies'],
  find_root_cause: ['allowHistory', 'allowPolicies'],
  generate_fix_plan: ['allowHistory', 'allowPolicies'],
  generate_diagnostic_report: ['allowHistory', 'allowPolicies'],
  correlate_network_events: ['allowHistory', 'allowPolicies']
}

export const workflows: [RegExp, string[]][] = [
  [
    /自动化|定时任务|automation/i,
    [
      'list_automation_tasks',
      'get_automation_task',
      'get_automation_history',
      'get_automation_logs'
    ]
  ],
  [
    /性能|内存|cpu|performance/i,
    [
      'get_performance_history',
      'get_core_resource_usage',
      'analyze_memory_growth',
      'analyze_cpu_spikes'
    ]
  ],
  [
    /dns|解析|域名/i,
    ['get_network_summary', 'get_dns_statistics', 'diagnose_domain', 'trace_dns', 'compare_dns']
  ],
  [
    /规则|分流|路由|rout|rule/i,
    ['explain_connection', 'explain_routing', 'get_rule_source', 'predict_rule_impact']
  ],
  [
    /节点|代理组|延迟|proxy|latency/i,
    [
      'list_proxy_groups',
      'get_proxy_health',
      'get_policy_usage',
      'recommend_proxy',
      'test_proxy_delay'
    ]
  ],
  [
    /订阅|subscription/i,
    ['get_profile_update_status', 'get_subscription_usage', 'list_providers', 'compare_profiles']
  ],
  [/流量|traffic/i, ['get_traffic_summary', 'get_traffic_trend', 'get_traffic_ranking']],
  [
    /设备|device/i,
    ['list_devices', 'get_device_detail', 'get_device_connections', 'diagnose_device_connectivity']
  ],
  [
    /网站|网页|打不开|website|url/i,
    ['get_status', 'diagnose_website', 'diagnose_domain', 'test_url']
  ],
  [
    /故障|断网|无法连接|troubleshoot/i,
    [
      'get_status',
      'run_network_diagnostics',
      'find_root_cause',
      'generate_fix_plan',
      'validate_fix_plan'
    ]
  ],
  [
    /权限|授权|permission/i,
    ['get_mcp_permissions', 'get_mcp_tool_groups', 'get_mcp_tool_dependencies']
  ]
]

function sources(name: string) {
  if (name.includes('automation') && !/^(list|preview|create)_/.test(name))
    return ['list_automation_tasks']
  if (name === 'test_external_proxy' || name === 'get_external_proxy_detail')
    return ['resolve_proxy_identifier']
  if (name === 'verify_config_effect' || name === 'compare_diagnostic_snapshots')
    return ['create_diagnostic_snapshot']
  if (
    name === 'apply_config_transaction' ||
    name === 'patch_profile_section' ||
    name === 'replace_profile_section'
  )
    return ['list_profiles', 'get_profile_section']
  if (name === 'rollback_profile') return ['list_profiles', 'get_profile_history']
  if (name === 'update_external_resources' || name === 'update_geo_database')
    return ['get_external_resources']
  if (
    /^(test_proxy_delay|test_group_delay|select_proxy|restore_auto_proxy|test_policy_)/.test(name)
  )
    return ['list_proxy_groups']
  if (/^(switch_profile|update_profile|validate_profile|get_profile_section)$/.test(name))
    return ['list_profiles']
  if (name === 'update_provider') return ['list_providers']
  if (name.includes('override') && name !== 'list_overrides') return ['list_overrides']
  if (name.includes('device_') && name !== 'detect_device_changes') return ['list_devices']
  if (name === 'close_connection' || name === 'get_connection_detail') return ['list_connections']
  if (name === 'validate_fix_plan') return ['generate_fix_plan']
  if (
    name.includes('capture_session') &&
    !/^(list_capture_sessions|start_capture_session)$/.test(name)
  )
    return ['list_capture_sessions']
  return []
}

export function dependencies(name: string, catalog: Map<string, RegisteredTool>) {
  const required = requiredPermissions(name)
  return {
    requiredPermissions: required,
    optionalPermissions: (optional[name] ?? []).filter((key) => !required.includes(key)),
    platforms: ['win32', 'darwin', 'linux'],
    requiresCore:
      /^(list_proxy_groups|list_providers|select_proxy|restore_auto_proxy|set_mode|close_connection|flush_dns_cache|update_provider|set_rule_enabled|get_traffic_summary|list_connections|get_connection_detail|get_proxy_health|test_proxy_delay|test_group_delay|test_external_proxy|test_policy_.*|compare_policy_routes|lookup_fake_ip|query_dns|get_runtime_config|benchmark_network_performance|compare_http_responses|compare_route_predictions)$/.test(
        name
      ),
    inputSources: sources(name).filter((key) => catalog.has(key))
  }
}

export function costFor(name: string, tool: RegisteredTool) {
  const bandwidth =
    /^(test_policy_bandwidth|test_policy_upload|benchmark_network_performance)$/.test(name)
  const delay = /^(test_proxy_delay|test_group_delay|test_external_proxy)$/.test(name)
  const probe =
    tool.annotations?.openWorldHint === true && tool.annotations.readOnlyHint === true && !delay
  const external =
    tool.annotations?.openWorldHint === true || /^(update_provider|update_profile)$/.test(name)
  const automation = name === 'run_automation_task'
  return {
    estimatedDuration: /^watch_/.test(name)
      ? '取决于采样时长'
      : external
        ? '秒级，受网络和超时设置影响'
        : '通常低于 1 秒',
    networkCost: {
      type: bandwidth ? 'bandwidth' : external ? 'external' : 'local',
      maxPayloadBytes: bandwidth
        ? (name === 'benchmark_network_performance' ? 8 : 4) * 1024 * 1024
        : external
          ? null
          : 0
    },
    cooldownMs: automation ? null : delay || probe ? 5000 : 0,
    cooldownGroup: automation ? 'task' : delay ? 'delay' : probe ? 'probe' : null,
    ...(automation && { cooldownSource: 'definition.cooldownSeconds' })
  }
}

export function toolMetadata(
  name: string,
  tool: RegisteredTool,
  catalog: Map<string, RegisteredTool>
) {
  const hints = tool.annotations
  const readOnly = hints?.readOnlyHint === true
  const deps = dependencies(name, catalog)
  const related = new Set(deps.inputSources)
  for (const [, sequence] of workflows) {
    if (sequence.includes(name))
      for (const key of sequence) if (key !== name && catalog.has(key)) related.add(key)
  }
  const group = category(name)
  for (const key of catalog.keys()) {
    if (related.size >= 5) break
    if (key !== name && category(key) === group) related.add(key)
  }
  return {
    ...deps,
    ...costFor(name, tool),
    destructive: hints?.destructiveHint ?? !readOnly,
    idempotent: hints?.idempotentHint ?? readOnly,
    examples: examplesFor(name, tool, catalog),
    relatedTools: [...related].slice(0, 5)
  }
}
