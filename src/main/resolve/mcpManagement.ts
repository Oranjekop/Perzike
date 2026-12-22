import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { registerRuntime } from './mcpRuntime'
import { registerProfiles } from './mcpProfiles'
import { registerControls } from './mcpControls'
import { registerPolicies } from './mcpPolicies'
import { registerOverrides } from './mcpOverrides'

const permissions = {
  set_capture_settings: 'allowCapture',
  get_capture_settings: 'allowCapture',
  get_capture_storage_usage: 'allowCapture',
  search_capture_sessions: 'allowCapture',
  get_capture_request_detail: 'allowCapture',
  get_capture_timeline: 'allowCapture',
  merge_capture_reports: 'allowCapture',
  delete_capture_session: 'allowCapture',
  clear_capture_history: 'allowCapture',
  create_automation_task: 'allowAutomation',
  update_automation_task: 'allowAutomation',
  set_automation_enabled: 'allowAutomation',
  delete_automation_task: 'allowAutomation',
  run_automation_task: 'allowAutomation',
  apply_config_transaction: 'allowConfigEdit',
  batch_set_overrides: 'allowOverrides',
  get_device_identity: 'allowDiagnostics',
  set_device_alias: 'allowDeviceEdit',
  get_device_activity: 'allowDiagnostics',
  get_device_policy_usage: 'allowDiagnostics',
  get_device_destinations: 'allowDiagnostics',
  get_device_network_path: 'allowDiagnostics',
  detect_device_changes: 'allowDiagnostics',
  diagnose_device_connectivity: 'allowDiagnostics',
  watch_logs: 'allowDiagnostics',
  watch_speed: 'allowDiagnostics',
  get_error_summary: 'allowDiagnostics',
  get_diagnostic_settings: 'allowDiagnostics',
  list_devices: 'allowDiagnostics',
  get_device_detail: 'allowDiagnostics',
  get_device_connections: 'allowDiagnostics',
  get_device_history: 'allowDiagnostics',
  get_tun_status: 'allowDiagnostics',
  get_route_table: 'allowDiagnostics',
  get_neighbor_table: 'allowDiagnostics',
  get_port_status: 'allowDiagnostics',
  diagnose_application: 'allowDiagnostics',
  diagnose_website: 'allowDiagnostics',
  recommend_proxy: 'allowDiagnostics',
  compare_proxy_performance: 'allowDiagnostics',
  find_unused_proxies: 'allowDiagnostics',
  get_health_report: 'allowDiagnostics',
  create_diagnostic_snapshot: 'allowDiagnostics',
  compare_diagnostic_snapshots: 'allowDiagnostics',
  get_config_origin: 'allowConfigRead',
  explain_config_change: 'allowConfigRead',
  get_external_resources: 'allowConfigRead',
  get_resource_history: 'allowConfigRead',
  preview_override: 'allowConfigRead',
  compare_override_results: 'allowConfigRead',
  validate_override: 'allowConfigRead',
  analyze_subscription: 'allowConfigRead',
  compare_subscriptions: 'allowConfigRead',
  get_mcp_clients: 'allowSecurity',
  get_security_events: 'allowSecurity',
  list_access_bans: 'allowSecurity',
  clear_access_ban: 'allowSecurity',
  start_capture_session: 'allowCapture',
  stop_capture_session: 'allowCapture',
  list_capture_sessions: 'allowCapture',
  list_capture_session_requests: 'allowCapture',
  get_capture_session_summary: 'allowCapture',
  get_capture_filters: 'allowCapture',
  set_capture_filters: 'allowCapture',
  compare_capture_sessions: 'allowCapture',
  analyze_capture_session: 'allowCapture',
  export_capture_session: 'allowCapture',
  get_logbook: 'allowHistory',
  get_logbook_detail: 'allowHistory',
  get_core_restart_history: 'allowHistory',
  get_network_history: 'allowHistory',
  export_diagnostics: 'allowHistory',
  get_operation_history: 'allowHistory',
  update_external_resources: 'allowUpdates',
  update_geo_database: 'allowUpdates',
  rollback_override: 'allowRollback',
  patch_profile_section: 'allowConfigEdit',
  set_diagnostic_settings: 'allowRuntime',
  list_profile_sections: 'allowConfigRead',
  get_profile_section: 'allowConfigRead',
  preview_profile_change: 'allowConfigRead',
  get_profile_history: 'allowConfigRead',
  replace_profile_section: 'allowConfigEdit',
  rollback_profile: 'allowRollback',
  list_overrides: 'allowConfigRead',
  get_override_detail: 'allowConfigRead',
  get_override_logs: 'allowConfigRead',
  get_override_impact: 'allowConfigRead',
  set_override_enabled: 'allowOverrides',
  reorder_overrides: 'allowOverrides',
  set_mode: 'allowRuntime',
  set_system_proxy: 'allowRuntime',
  set_tun: 'allowRuntime',
  close_connection: 'allowMaintenance',
  flush_dns_cache: 'allowMaintenance',
  update_provider: 'allowUpdates',
  update_profile: 'allowUpdates',
  validate_profile: 'allowCore',
  reload_profile: 'allowCore',
  restart_core: 'allowCore',
  set_rule_enabled: 'allowPolicies',
  manage_temporary_rule: 'allowPolicies',
  set_policy_avoidance: 'allowPolicies'
} as const

export type ManagementTool = keyof typeof permissions

export function managementTools(settings: McpPermissions): ManagementTool[] {
  return (Object.keys(permissions) as ManagementTool[]).filter(
    (tool) =>
      settings[permissions[tool]] &&
      (permissions[tool] !== 'allowCapture' || settings.allowDiagnostics) &&
      (!['patch_profile_section', 'apply_config_transaction'].includes(tool) ||
        settings.allowConfigRead) &&
      (tool !== 'set_device_alias' || settings.allowDiagnostics) &&
      (tool !== 'rollback_override' || settings.allowOverrides) &&
      (!['close_connection', 'set_diagnostic_settings'].includes(tool) || settings.allowDiagnostics)
  )
}

type TextResponse = { content: { type: 'text'; text: string }[] }
type Response = TextResponse &
  ({ isError: boolean } | { structuredContent: Record<string, unknown> })

export interface ManagementContext {
  enabled: (tool: ManagementTool) => boolean
  isAuthorized: () => boolean
  result: (
    data: Record<string, unknown>
  ) => TextResponse & { structuredContent: Record<string, unknown> }
  fail: (message: string) => TextResponse & { isError: boolean }
  mutate: (
    operation: ManagementTool,
    target: string,
    run: () => Promise<Response>
  ) => Promise<Response>
}

export function registerManagement(mcp: McpServer, ctx: ManagementContext): void {
  registerRuntime(mcp, ctx)
  registerProfiles(mcp, ctx)
  registerControls(mcp, ctx)
  registerPolicies(mcp, ctx)
  registerOverrides(mcp, ctx)
}
