import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { getOverrideTrace, getRawProfileStr, getRuntimeConfig } from '../core/factory'
import type { McpAccess } from './mcpAccess'
import { compareProfiles, fields, originSection, profileChanges, summarize } from './mcpConfig'
import { configDependencies } from './mcpConfigDependencies'
import { changeProfile, loadProfile } from './mcpHistory'
import { safeName } from './mcpLabels'
import type { ManagementContext } from './mcpManagement'
import { batchOverridesSchema, change as changeOverrides } from './mcpOverrides'
import { contentHash, executionHistory } from './mcpOverridesTrace'
import { policies } from './mcpSectionPolicy'
import { profileObject, readSection, sectionName } from './mcpSections'

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)
const expectedVersion = z.string().regex(/^[0-9a-f]{64}$/)
const patches = z
  .array(z.object({ section: sectionName, patch: z.record(z.unknown()) }).strict())
  .min(1)
  .max(100)
  .describe('每项采用 patch_profile_section 的局部补丁格式，合计最多 100 个字段，禁止重复路径。')
const offset = z.number().int().nonnegative().default(0)
const write = { readOnlyHint: false, destructiveHint: true }
const read = { readOnlyHint: true, openWorldHint: false }
const expired = '授权已变更，请重新连接。'
type Section = typeof originSection._type

function schema(section: Section) {
  const readable = Object.hasOwn(fields, section) ? fields[section as keyof typeof fields] : null
  const common = { section, readable }
  switch (section) {
    case 'general':
      return { ...common, writable: {} }
    case 'profile':
      return { ...common, writable: fields.profile }
    case 'hosts':
      return { ...common, key: 'hostname', writable: 'single address' }
    case 'rules':
      return { ...common, key: 'index', writable: 'supported rule' }
    case 'sub-rules':
      return { ...common, key: 'name/index', writable: 'supported rule' }
    case 'proxy-groups':
      return {
        ...common,
        key: 'index',
        writable: {
          interval: 'nonnegative integer',
          tolerance: 'nonnegative integer',
          hidden: 'boolean',
          lazy: 'boolean',
          'disable-udp': 'boolean'
        }
      }
  }
  const key =
    section === 'proxies' || section === 'listeners'
      ? 'index'
      : section.endsWith('-providers')
        ? 'http provider name'
        : 'field'
  const writable = Object.fromEntries(
    Object.entries(policies[section]).map(([name, type]) => {
      if (type instanceof z.ZodNumber)
        return [name, { type: 'integer', min: type.minValue, max: type.maxValue }]
      if (type instanceof z.ZodEnum) return [name, type.options]
      if (type instanceof z.ZodLiteral) return [name, [type.value]]
      return [name, 'boolean']
    })
  )
  return {
    ...common,
    key,
    writable,
    ...(section === 'listeners' ? { requires: 'existing mixed/socks udp' } : {})
  }
}

function configField(
  config: Record<string, unknown>,
  section: Section,
  field: string,
  index?: number
) {
  if (Object.hasOwn(fields, section)) {
    const group = section as Exclude<keyof typeof fields, 'routing'>
    if (!Object.hasOwn(fields[group], field) || index !== undefined) throw new Error()
    const key = fields[group][field] === 'count' ? field + 'Count' : field
    return summarize(config, [group]).summary[group][key] ?? null
  }
  if (section === 'general') throw new Error()
  const rows = config[section]
  if (Array.isArray(rows)) {
    if (index === undefined || index >= rows.length) throw new Error()
    const page = readSection(config, section, index).value
    if (!Array.isArray(page)) throw new Error()
    const row = page[0]
    if (field === 'value') return row
    if (!row || typeof row !== 'object' || !Object.hasOwn(row, field)) throw new Error()
    return row[field]
  }
  if (!rows || typeof rows !== 'object' || !Object.hasOwn(rows, field)) throw new Error()
  const item = (rows as Record<string, unknown>)[field]
  if (index !== undefined) {
    if (section !== 'sub-rules' || !safeName(field) || !Array.isArray(item) || index >= item.length)
      throw new Error()
    return configField({ rules: item }, 'rules', 'value', index)
  }
  const page = readSection({ [section]: { [field]: item } }, section, 0).value
  if (!Object.hasOwn(page, field)) throw new Error()
  return (page as Record<string, unknown>)[field]
}

async function effectiveConfig() {
  const trace = getOverrideTrace()
  if (!trace || !id.safeParse(trace.profileId).success) throw new Error()
  const stages = await compareProfiles()
  const [raw, runtime] = await Promise.all([getRawProfileStr(), getRuntimeConfig()])
  const saved = trace.profileId === 'default' ? null : await loadProfile(trace.profileId)
  if (trace !== getOverrideTrace()) throw new Error()
  type Impact = NonNullable<ReturnType<typeof getOverrideTrace>>['controlled']
  function affected(impact: Impact) {
    const keys = impact.dns.fields.map((key) => 'dns.' + key)
    if (impact.dns.hostsChanged) keys.push('hosts')
    if (impact.proxyProvidersChanged) keys.push('proxy-providers')
    if (impact.ruleProvidersChanged) keys.push('rule-providers')
    for (const [key, delta] of [
      ['rules', impact.rules],
      ['proxy-groups', impact.groups],
      ['proxies', impact.nodes]
    ] as const) {
      if (delta.added || delta.removed || delta.reordered) keys.push(key)
    }
    return keys
  }
  const controlled = new Set(affected(trace.controlled))
  const writers = new Map<string, string[]>()
  for (const stage of trace.stages) {
    if (!id.safeParse(stage.id).success) continue
    for (const key of affected(stage.impact)) {
      const list = writers.get(key) ?? []
      list.push(stage.id)
      writers.set(key, list)
    }
  }
  const conflicts = Array.from(writers, ([field, overrides]) => ({
    field,
    overrides,
    controlled: controlled.has(field)
  })).filter((row) => row.overrides.length > 1 || row.controlled)
  return {
    profileId: trace.profileId,
    generatedAt: trace.generatedAt,
    ...stages,
    conflicts,
    savedVersion: saved?.version ?? null,
    sourceChangedSinceGeneration: saved ? contentHash(raw) !== saved.version : null,
    savedToRuntime: saved ? profileChanges(profileObject(saved.source), runtime) : null
  }
}

export function registerConfigAdvanced(
  mcp: McpServer,
  ctx: ManagementContext,
  access: McpAccess
): void {
  async function query(load: () => Promise<Record<string, unknown>>) {
    if (!ctx.isAuthorized()) return ctx.fail(expired)
    try {
      const result = await load()
      return ctx.isAuthorized() ? ctx.result(result) : ctx.fail(expired)
    } catch {
      return ctx.fail('无法读取配置、字段或生成记录，请检查 ID、字段和下标。')
    }
  }
  if (ctx.enabled('batch_set_overrides')) {
    mcp.registerTool(
      'batch_set_overrides',
      {
        description:
          '按 list_overrides 的版本在同一作用域批量启停覆写，一次保存，最多重启一次，失败恢复。',
        inputSchema: batchOverridesSchema,
        annotations: write
      },
      async (input) =>
        ctx.mutate('batch_set_overrides', input.scope, () => changeOverrides(ctx, input))
    )
  }
  if (!access.permissions.allowConfigRead) return
  if (ctx.enabled('apply_config_transaction')) {
    mcp.registerTool(
      'apply_config_transaction',
      {
        description:
          '按源文件版本一次校验并保存多个配置段的字段。apply 需要内核权限，应用失败恢复原配置。',
        inputSchema: {
          id,
          patches,
          expectedVersion,
          expectedCandidateVersion: expectedVersion.optional(),
          apply: z.boolean().default(false)
        },
        annotations: write
      },
      async (input) =>
        ctx.mutate('apply_config_transaction', input.id, () =>
          changeProfile(ctx, { ...input, action: 'apply_config_transaction' })
        )
    )
  }
  mcp.registerTool(
    'get_config_schema',
    {
      description: '查看安全字段、局部补丁键和取值约束，下标从 0 开始。',
      inputSchema: { section: originSection.optional() },
      annotations: read
    },
    async ({ section }) =>
      query(async () => ({
        sections: (section ? [section] : originSection.options).map(schema),
        maxFields: 100
      }))
  )
  mcp.registerTool(
    'get_config_field',
    {
      description:
        '读取源配置安全字段。数组需 index，field=value 取脱敏行，映射用原始键。集合型摘要仅返回数量。',
      inputSchema: {
        id,
        section: originSection,
        field: z.string().min(1).max(254),
        index: z.number().int().nonnegative().optional()
      },
      annotations: read
    },
    async ({ id, section, field, index }) =>
      query(async () => {
        const { version, source } = await loadProfile(id)
        return {
          id,
          version,
          section,
          field,
          index,
          value: configField(profileObject(source), section, field, index)
        }
      })
  )
  mcp.registerTool(
    'preview_config_patch',
    {
      description:
        '按配置段批量预览字段修改，校验完整候选文件并返回源版本、候选版本和订阅覆盖风险。',
      inputSchema: { id, patches, expectedVersion: expectedVersion.optional() },
      annotations: read
    },
    async (input) =>
      changeProfile(ctx, { ...input, action: 'apply_config_transaction', preview: true })
  )
  const name = z.string().refine((value) => !!safeName(value) && !!value.trim())
  for (const [tool, description] of [
    [
      'get_config_dependencies',
      '列出源配置规则、组成员和提供者的静态引用及未解析目标，每页 100 项。'
    ],
    ['find_config_references', '按目标名称精确查找静态引用，返回所在段和下标，每页 100 项。'],
    [
      'analyze_config_redundancy',
      '定位重名、重复成员、重复规则、同条件不同目标及 MATCH 后的规则，每页 100 项。'
    ]
  ] as const) {
    mcp.registerTool(
      tool,
      {
        description,
        inputSchema: {
          id,
          offset,
          name: tool === 'find_config_references' ? name : name.optional()
        },
        annotations: read
      },
      async ({ id, offset, name }) =>
        query(async () => {
          const { version, source } = await loadProfile(id)
          const analysis = configDependencies(
            profileObject(source),
            name,
            offset,
            tool === 'analyze_config_redundancy'
          )
          const { findings, issues, ...dependencies } = analysis
          return tool === 'analyze_config_redundancy'
            ? { id, version, offset, total: issues, findings }
            : { id, version, ...dependencies }
        })
    )
  }
  mcp.registerTool(
    'get_override_execution_history',
    {
      description: '查看最近 300 次覆写的执行顺序、含读取耗时、脱敏错误类别和影响，最新在前。',
      inputSchema: {
        profileId: id.optional(),
        id: id.optional(),
        limit: z.number().int().min(1).max(100).default(30)
      },
      annotations: read
    },
    async ({ limit, profileId, id }) => query(() => executionHistory(limit, profileId, id))
  )
  mcp.registerTool(
    'compare_effective_config',
    {
      description:
        '比较最近生成的源、解析、覆写、受控配置和当前保存的订阅，定位多次修改同一 DNS 字段或路由集合的阶段。',
      inputSchema: {},
      annotations: read
    },
    async () => query(effectiveConfig)
  )
}
