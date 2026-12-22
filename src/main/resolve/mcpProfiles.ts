import { readFile } from 'node:fs/promises'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { getAppConfig } from '../config/app'
import { getProfileConfig } from '../config/profile'
import { changeProfile, loadProfile, profileHistory } from './mcpHistory'
import { configOrigin, originSection } from './mcpConfig'
import { restrictedSections } from './mcpSectionPolicy'
import { getRuntimeConfig, getRuntimeConfigStr } from '../core/factory'
import { restartCoreChecked } from '../core/manager'
import {
  getAxios,
  mihomoConfig,
  mihomoProxyProviders,
  mihomoRuleProviders,
  mihomoUpdateProxyProviders,
  mihomoUpdateRuleProviders,
  mihomoVersion
} from '../core/mihomoApi'
import { checkProfile } from '../core/profile-check'
import { listSections, profileObject, readSection, sectionName } from './mcpSections'
import { mihomoWorkConfigPath, profilePath } from '../utils/dirs'
import { parseYaml, stringifyYaml } from '../utils/yaml'
import type { ManagementContext } from './mcpManagement'
import { clearTemporaryPolicies, notifyPolicyChange } from './mcpPolicies'

const profileId = z
  .string()
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/)
const write = { readOnlyHint: false, destructiveHint: true }
const expired = '授权已变更，请重新连接。'

// checkProfile targets the generated file. Test subscription sources separately, without
// changing the selected profile, running override scripts or rewriting the generated file.
async function checkSource(id: string): Promise<void> {
  const file = profilePath(id)
  const config = parseYaml(await readFile(file, 'utf8'))
  if (!config || typeof config !== 'object' || Array.isArray(config) || !Object.keys(config).length)
    throw new Error('订阅配置格式无效')
  await checkProfile(file, 30000)
}

async function checkedRuntime(): Promise<MihomoConfig> {
  const { current } = await getProfileConfig()
  const { diffWorkDir } = await getAppConfig()
  const file = mihomoWorkConfigPath(diffWorkDir ? current : 'work')
  const payload = await getRuntimeConfigStr()
  const config = await getRuntimeConfig()
  if (!payload || (await readFile(file, 'utf8')) !== payload) throw new Error('生成配置不可用')
  await checkProfile(file, 30000)
  if (
    (await getProfileConfig()).current !== current ||
    (await getRuntimeConfigStr()) !== payload ||
    (await readFile(file, 'utf8')) !== payload
  )
    throw new Error('生成配置已变更')
  return config
}

export function registerProfiles(mcp: McpServer, ctx: ManagementContext): void {
  const read = { readOnlyHint: true, openWorldHint: false }
  const expectedVersion = z.string().regex(/^[a-f0-9]{64}$/)
  const apply = z
    .boolean()
    .default(false)
    .describe('仅当前配置可用，需要内核管理授权，失败时恢复原配置。')
  const change = {
    id: profileId,
    section: z.enum(['rules', 'proxy-groups', 'hosts', 'profile']),
    value: z
      .union([z.array(z.unknown()).max(50000), z.record(z.unknown())])
      .describe(
        '完整替换该段。rules 为规则字符串数组，proxy-groups 为组对象数组，数组项可用 {keepIndex: 原始下标} 保留。hosts 为域名映射，profile 为 store-selected/store-fake-ip 布尔设置。'
      )
  }
  const patch = z
    .record(z.unknown())
    .describe(
      '只提交修改字段，最多 100 项。rules 按下标改规则，proxy-groups 按下标改 interval/tolerance/hidden/lazy/disable-udp，hosts 改单地址，profile 改布尔值。dns 改 ipv6/prefer-h3/respect-rules/use-hosts/use-system-hosts/enhanced-mode，tun 改 mtu/stack/strict-route，sniffer 改布尔值。两种 providers 按已有 HTTP 名改 interval（60–31536000 秒），sub-rules 按已有组名和下标改规则，proxies 按下标改 udp/tfo/mptcp，listeners 按下标关闭已有 mixed/socks 的 udp，geox-url 仅允许将 geoip/geosite/mmdb/asn 设为 default。'
    )
  const previewSchema = {
    id: profileId,
    section: sectionName,
    expectedVersion: expectedVersion.optional(),
    value: change.value.optional(),
    patch: patch.optional()
  }
  async function preview(input: z.infer<z.ZodObject<typeof previewSchema>>, explain = false) {
    const partial = input.patch !== undefined
    if (partial === (input.value !== undefined)) return ctx.fail('请提供 patch 或 value 其中之一。')
    const restricted = restrictedSections.some((section) => section === input.section)
    return changeProfile(ctx, {
      ...input,
      value: input.patch ?? input.value,
      action: partial || restricted ? 'patch_profile_section' : 'replace_profile_section',
      preview: true,
      explain
    })
  }
  if (ctx.enabled('get_config_origin')) {
    mcp.registerTool(
      'get_config_origin',
      {
        description:
          '查看最近生成快照各字段或集合最后发生变化的阶段（源、解析、覆写、受控合并与清理），集合仅显示数量。可选 field 为段内白名单字段。',
        inputSchema: { section: originSection, field: z.string().min(1).max(64).optional() },
        annotations: read
      },
      async ({ section, field }) => {
        if (!ctx.isAuthorized()) return ctx.fail(expired)
        try {
          const result = await configOrigin(section, field)
          return ctx.isAuthorized() ? ctx.result(result) : ctx.fail(expired)
        } catch {
          return ctx.fail('生成记录或字段不可用。')
        }
      }
    )
  }
  if (ctx.enabled('explain_config_change')) {
    mcp.registerTool(
      'explain_config_change',
      {
        description:
          '校验并解释候选源配置差异、生效时机和订阅更新覆盖风险。局部修改使用 patch，整段替换使用 value。',
        inputSchema: previewSchema,
        annotations: read
      },
      async (input) => preview(input, true)
    )
  }
  if (ctx.enabled('patch_profile_section') && ctx.enabled('get_profile_section')) {
    mcp.registerTool(
      'patch_profile_section',
      {
        description: '按源版本局部修改白名单字段，保留其他字段及凭据。下标从 0 开始。',
        inputSchema: { id: profileId, section: sectionName, patch, expectedVersion, apply },
        annotations: write
      },
      async (input) =>
        ctx.mutate('patch_profile_section', input.id, () =>
          changeProfile(ctx, { ...input, value: input.patch, action: 'patch_profile_section' })
        )
    )
  }
  async function inspect(
    id: string,
    section?: typeof sectionName._type,
    offset = 0,
    history = false
  ) {
    if (!ctx.isAuthorized()) return ctx.fail(expired)
    try {
      const { original, source, version } = await loadProfile(id)
      if (!ctx.isAuthorized()) return ctx.fail(expired)
      if (history) {
        const entries = await profileHistory(original)
        return ctx.isAuthorized()
          ? ctx.result({ id, version, history: entries })
          : ctx.fail(expired)
      }
      const config = profileObject(source)
      return section
        ? ctx.result({ id, version, section, ...readSection(config, section, offset) })
        : ctx.result({ id, version, sections: listSections(config) })
    } catch {
      return ctx.fail('无法读取配置，请检查配置 ID 和源文件。')
    }
  }
  if (ctx.enabled('list_profile_sections')) {
    mcp.registerTool(
      'list_profile_sections',
      {
        description: '列出已保存配置可编辑的分段、条目数和源文件版本。',
        inputSchema: { id: profileId },
        annotations: read
      },
      async ({ id }) => inspect(id)
    )
  }
  if (ctx.enabled('get_profile_section')) {
    mcp.registerTool(
      'get_profile_section',
      {
        description:
          '读取脱敏配置段，每页 50 项，从 0 开始。keepIndex 代表保留原条目，hidden 表示隐藏项数。sub-rules 每组预览前 50 条。',
        inputSchema: {
          id: profileId,
          section: sectionName,
          offset: z.number().int().nonnegative().default(0)
        },
        annotations: read
      },
      async ({ id, section, offset }) => inspect(id, section, offset)
    )
  }
  if (ctx.enabled('get_profile_history')) {
    mcp.registerTool(
      'get_profile_history',
      {
        description:
          '查看 MCP 源文件历史和当前版本。合计最多 20 份、32 MiB，persisted 表示系统安全存储加密后可跨重启恢复。',
        inputSchema: { id: profileId },
        annotations: read
      },
      async ({ id }) => inspect(id, undefined, 0, true)
    )
  }
  if (ctx.enabled('preview_profile_change')) {
    mcp.registerTool(
      'preview_profile_change',
      {
        description:
          '校验完整源配置并预览脱敏差异。局部修改用 patch，整段替换用 value。返回的 version 可用于写入。',
        inputSchema: previewSchema,
        annotations: read
      },
      async (input) => preview(input)
    )
  }
  if (ctx.enabled('replace_profile_section')) {
    mcp.registerTool(
      'replace_profile_section',
      {
        description:
          '按源版本校验并替换整个配置段，分页读取时需先合并全部条目。远程配置可能被订阅更新覆盖。',
        inputSchema: { ...change, expectedVersion, apply },
        annotations: write
      },
      async (input) =>
        ctx.mutate('replace_profile_section', input.id, () =>
          changeProfile(ctx, { ...input, action: 'replace_profile_section' })
        )
    )
  }
  if (ctx.enabled('rollback_profile')) {
    mcp.registerTool(
      'rollback_profile',
      {
        description: '按当前源版本和历史 ID 校验并恢复同一配置的源文件。',
        inputSchema: { id: profileId, historyId: z.string().uuid(), expectedVersion, apply },
        annotations: write
      },
      async (input) =>
        ctx.mutate('rollback_profile', input.id, () =>
          changeProfile(ctx, { ...input, action: 'rollback_profile' })
        )
    )
  }
  if (ctx.enabled('update_provider')) {
    mcp.registerTool(
      'update_provider',
      {
        description: '按 list_providers 中的种类和名称更新已有提供者。',
        inputSchema: {
          kind: z.enum(['proxy', 'rule']),
          name: z
            .string()
            .min(1)
            .max(256)
            .refine((name) => name !== '.' && name !== '..')
        },
        annotations: write
      },
      async ({ kind, name }) =>
        ctx.mutate('update_provider', kind, async () => {
          const { providers } =
            kind === 'proxy' ? await mihomoProxyProviders() : await mihomoRuleProviders()
          if (!Object.hasOwn(providers, name) || providers[name].name !== name)
            return ctx.fail('找不到该提供者。')
          const profile = await getProfileConfig().catch(() => null)
          if (!ctx.isAuthorized()) return ctx.fail(expired)
          const key = JSON.stringify([profile?.current, kind, name])
          try {
            if (kind === 'proxy') await mihomoUpdateProxyProviders(name)
            else await mihomoUpdateRuleProviders(name)
            providerErrors.delete(key)
          } catch (error) {
            const code = (error as NodeJS.ErrnoException)?.code
            const reason =
              code && ['ECONNABORTED', 'ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND'].includes(code)
                ? code
                : 'update_failed'
            providerErrors.delete(key)
            if (profile) providerErrors.set(key, { time: Date.now(), reason })
            if (providerErrors.size > 100)
              providerErrors.delete(providerErrors.keys().next().value!)
            return ctx.fail('提供者更新失败。')
          }
          notifyPolicyChange()
          return ctx.result({ kind, updated: true })
        })
    )
  }
  if (ctx.enabled('update_profile')) {
    mcp.registerTool(
      'update_profile',
      {
        description:
          '下载并校验已有远程订阅，默认保存。preview 仅预览脱敏差异，需要配置读取授权。apply 可同时重启应用当前订阅。',
        inputSchema: {
          id: profileId,
          preview: z.boolean().default(false),
          expectedVersion: expectedVersion.optional(),
          expectedCandidateVersion: expectedVersion
            .optional()
            .describe('传入预览返回的 candidateVersion，远端内容变化时中止。'),
          apply
        },
        annotations: write
      },
      async (input) =>
        ctx.mutate('update_profile', 'remote', () =>
          changeProfile(ctx, { ...input, action: 'update_profile' })
        )
    )
  }
  if (ctx.enabled('validate_profile')) {
    mcp.registerTool(
      'validate_profile',
      {
        description: '使用内核校验当前生成配置的语法和引用。指定已有配置 ID 时校验其原始文件。',
        inputSchema: { id: profileId.optional() },
        annotations: { readOnlyHint: true, openWorldHint: false }
      },
      async ({ id }) => {
        if (!ctx.isAuthorized()) return ctx.fail(expired)
        try {
          if (id) {
            const { items } = await getProfileConfig()
            if (!items.some((entry) => entry.id === id)) return ctx.fail('找不到该配置。')
            await checkSource(id)
          } else {
            await checkedRuntime()
          }
          if (!ctx.isAuthorized()) return ctx.fail(expired)
          return ctx.result({ valid: true, source: id ? 'profile' : 'runtime' })
        } catch {
          return ctx.fail('配置校验失败，请在本机检查语法和引用。')
        }
      }
    )
  }
  if (ctx.enabled('reload_profile')) {
    mcp.registerTool(
      'reload_profile',
      {
        description: '校验并热重载当前生成配置，清空临时规则和避让。',
        inputSchema: {},
        annotations: write
      },
      async () =>
        ctx.mutate('reload_profile', 'runtime', async () => {
          const controller = await getAxios()
          const core = await mihomoConfig()
          const config = await checkedRuntime()
          if (!ctx.isAuthorized()) return ctx.fail(expired)
          const payload = stringifyYaml({ ...config, 'log-level': core['log-level'] })
          await controller.put('/configs', { payload })
          clearTemporaryPolicies()
          notifyPolicyChange()
          return ctx.result({ reloaded: true })
        })
    )
  }
  if (ctx.enabled('restart_core')) {
    mcp.registerTool(
      'restart_core',
      {
        description: '重启内核并重新生成当前配置，现有连接可能中断。',
        inputSchema: {},
        annotations: write
      },
      async () =>
        ctx.mutate('restart_core', 'core', async () => {
          if (!ctx.isAuthorized()) return ctx.fail(expired)
          if (!(await restartCoreChecked())) return ctx.fail('内核重启失败，请检查本机启动日志。')
          await mihomoVersion()
          return ctx.result({ restarted: true })
        })
    )
  }
}

const providerErrors = new Map<string, { time: number; reason: string }>()
export function getProviderError(current: string | undefined, kind: string, name: string) {
  return providerErrors.get(JSON.stringify([current, kind, name])) ?? null
}
