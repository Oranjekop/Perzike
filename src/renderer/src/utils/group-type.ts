import { t } from '../../../shared/i18n'
const groupTypeNames: Record<string, string> = {
  Selector: t('手动选择'),
  Fallback: t('自动回退'),
  URLTest: t('自动选择'),
  LoadBalance: t('负载均衡'),
  Relay: t('链式代理')
}

export function getGroupTypeName(type: string): string {
  return groupTypeNames[type] ?? type
}
