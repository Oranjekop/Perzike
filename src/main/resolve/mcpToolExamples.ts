import type { RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js'
import { normalizeObjectSchema, safeParse } from '@modelcontextprotocol/sdk/server/zod-compat.js'
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js'
import type { JSONSchema7 } from 'json-schema'

export function inputFor(tool: RegisteredTool) {
  const schema = tool.inputSchema && normalizeObjectSchema(tool.inputSchema)
  return schema
    ? (toJsonSchemaCompat(schema, { pipeStrategy: 'input', target: 'jsonSchema7' }) as JSONSchema7)
    : {}
}

const values: Record<string, string> = {
  url: 'https://example.com/',
  host: 'example.com',
  domain: 'example.com',
  device: '192.168.1.10',
  expectedVersion: '0'.repeat(64),
  ip: '1.1.1.1',
  address: '1.1.1.1',
  server: '1.1.1.1',
  cidr: '192.0.2.0/24',
  task: '排查 DNS 解析',
  query: 'dns',
  group: '代理',
  node: '香港',
  policy: '代理',
  process: 'chrome',
  interface: 'eth0',
  mac: '02:00:00:00:00:01'
}

// Cross-field refinements and shared schema references are lost in simple JSON samples.
const overrides: Record<string, Record<string, unknown>> = {
  query_dns: { name: 'example.com' },
  simulate_config_change: { changes: { mode: 'rule' } },
  predict_rule_impact: { changes: { mode: 'rule' } },
  verify_config_effect: {
    after: '00000000-0000-4000-8000-000000000002',
    expected: { mode: 'rule' }
  },
  compare_policy_routes: { policies: ['DIRECT', '代理'] },
  compare_site_proxies: { nodes: ['香港', '新加坡'] },
  test_dns_servers: { servers: ['1.1.1.1'] },
  compare_dns_servers: { servers: ['1.1.1.1', '8.8.8.8'] },
  compare_dns_networks: { interfaces: ['eth0', 'eth1'] },
  get_dns_policy_coverage: { domains: ['example.com'] },
  compare_rule_priority: { firstIndex: 0, secondIndex: 1 },
  compare_capture_sessions: { sessionId: '00000000-0000-4000-8000-000000000002' },
  patch_profile_section: { patch: { 0: 'DOMAIN,example.com,DIRECT' } },
  replace_profile_section: { value: ['MATCH,DIRECT'] },
  apply_config_transaction: {
    patches: [{ section: 'rules', patch: { 0: 'DOMAIN,example.com,DIRECT' } }]
  },
  update_external_resources: { ids: ['1'.repeat(64)] },
  reorder_overrides: { order: ['example'] },
  set_override_enabled: { id: 'example' },
  batch_set_overrides: { changes: [{ id: 'example', enabled: false }] }
}

function sample(key: string, field: JSONSchema7, target: string, depth = 0): unknown {
  if (depth > 5) return null
  if (field.const != null) return field.const
  if (field.enum) return field.enum[0]
  const branch = field.anyOf?.[0] ?? field.oneOf?.[0]
  if (typeof branch === 'object') return sample(key, branch, target, depth + 1)
  switch (field.type) {
    case 'object': {
      const args: Record<string, unknown> = {}
      for (const name of field.required ?? []) {
        const child = field.properties?.[name]
        if (typeof child === 'object') args[name] = sample(name, child, target, depth + 1)
      }
      return args
    }
    case 'array': {
      const item = Array.isArray(field.items) ? field.items[0] : field.items
      if (typeof item !== 'object') return []
      return Array.from({ length: Math.min(field.minItems ?? 1, 8) }, () =>
        sample(key, item, target, depth + 1)
      )
    }
    case 'integer':
    case 'number':
      return Math.min(
        field.maximum ?? Infinity,
        Math.max(field.minimum ?? 0, key === 'port' ? 443 : 1)
      )
    case 'boolean':
      return false
    default:
      if (field.format === 'uuid') return '00000000-0000-4000-8000-000000000001'
      if (key === 'name' && target) return target
      return (values[key] ?? 'example').padEnd(Math.min(field.minLength ?? 0, 128), '0')
  }
}

export function examplesFor(
  name: string,
  tool: RegisteredTool,
  catalog: Map<string, RegisteredTool>
) {
  const schema = tool.inputSchema && normalizeObjectSchema(tool.inputSchema)
  if (!schema || safeParse(schema, {}).success) return [{ name, arguments: {} }]
  const target = name.includes('_mcp_') ? (catalog.has('get_status') ? 'get_status' : name) : ''
  const args = sample('', inputFor(tool), target) as Record<string, unknown>
  Object.assign(args, overrides[name])
  if (args.definition && name.endsWith('_automation_task')) {
    const action = [
      'get_traffic_trend',
      'get_subscription_usage',
      'get_health_report',
      'diagnose_proxy',
      'validate_profile'
    ].find((key) => catalog.has(key))
    if (!action) return []
    args.definition = { name: '示例任务', trigger: { type: 'manual' }, action: { tool: action } }
    if (name === 'create_automation_task') args.enabled = false
  }
  return safeParse(schema, args).success ? [{ name, arguments: args }] : []
}
