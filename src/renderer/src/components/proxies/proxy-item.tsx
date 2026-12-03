import { t } from '../../../../shared/i18n'
import { Button, Card, CardBody } from '@renderer/components/ui'
import { mihomoUnfixedProxy } from '@renderer/utils/ipc'
import React, { useMemo, useState } from 'react'
import { FaMapPin } from 'react-icons/fa6'

interface Props {
  mutateProxies: () => void
  onProxyDelay: (proxy: string, group?: ControllerMixedGroup) => Promise<ControllerProxiesDelay>
  proxyDisplayLayout: 'hidden' | 'single' | 'double'
  proxy: ControllerProxiesDetail | ControllerGroupDetail
  group: ControllerMixedGroup
  onSelect: (group: string, proxy: string) => void
  selected: boolean
  flat?: boolean
}

const ProxyItem: React.FC<Props> = (props) => {
  const { mutateProxies, proxyDisplayLayout, group, proxy, selected, onSelect, onProxyDelay, flat } =
    props

  const delay = useMemo(() => {
    if (proxy.history.length > 0) {
      return proxy.history[proxy.history.length - 1].delay
    }
    return -1
  }, [proxy])

  const [loading, setLoading] = useState(false)
  function delayColor(delay: number): 'primary' | 'success' | 'warning' | 'danger' {
    if (delay === -1) return 'primary'
    if (delay === 0) return 'danger'
    if (delay < 500) return 'success'
    return 'warning'
  }

  function delayText(delay: number): string {
    if (delay === -1) return t('测试')
    if (delay === 0) return t('超时')
    return delay.toString()
  }

  const onDelay = (): void => {
    setLoading(true)
    onProxyDelay(proxy.name, group).finally(() => {
      mutateProxies()
      setLoading(false)
    })
  }

  const fixed = group.fixed && group.fixed === proxy.name

  return (
    <Card
      as="div"
      onPress={() => onSelect(group.name, proxy.name)}
      isPressable
      fullWidth
      data-proxy-node=""
      data-selected={selected}
      data-fixed={Boolean(fixed)}
      shadow={flat ? 'none' : 'sm'}
      className={
        flat
          ? 'h-full transition-colors'
          : `${fixed ? 'bg-secondary/25' : selected ? 'bg-primary text-primary-foreground dark:bg-primary/80' : 'proxy-node-card bg-white dark:bg-content1'} h-full border border-default-200/35 transition-colors`
      }
      radius="sm"
    >
      <CardBody className="py-1.5 px-2">
        <div
          className={`flex ${proxyDisplayLayout === 'double' ? 'gap-1' : 'justify-between items-center'}`}
        >
          {proxyDisplayLayout === 'double' ? (
            <>
              <div className="flex flex-col gap-0 flex-1 min-w-0">
                <div className="text-ellipsis overflow-hidden whitespace-nowrap">
                  <div className="flag-emoji inline" title={proxy.name}>
                    {proxy.name}
                  </div>
                </div>
                <div
                  className={`text-[12px] leading-none mt-0.5 ${selected ? 'text-primary-foreground/80' : 'text-foreground-500'}`}
                >
                  <span>{proxy.type}</span>
                </div>
              </div>
              <div className="flex items-center justify-center gap-0.5 shrink-0">
                {fixed && (
                  <Button
                    isIconOnly
                    title={t('取消固定')}
                    color="danger"
                    onPress={async () => {
                      await mihomoUnfixedProxy(group.name)
                      mutateProxies()
                    }}
                    variant="light"
                    className="h-6 w-6 min-w-6 p-0 text-xs"
                  >
                    <FaMapPin className="text-xs le" />
                  </Button>
                )}
                <Button
                  isIconOnly
                  title={proxy.type}
                  isLoading={loading}
                  color={delayColor(delay)}
                  onPress={onDelay}
                  variant="light"
                  className={`${selected ? 'text-primary-foreground data-[hovered=true]:bg-white/20 hover:bg-white/20' : ''} h-8 w-8 min-w-8 p-0 text-xs`}
                >
                  {delayText(delay)}
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="text-ellipsis overflow-hidden whitespace-nowrap">
                <div className="flag-emoji inline" title={proxy.name}>
                  {proxy.name}
                </div>
                {proxyDisplayLayout === 'single' && (
                  <div
                    className={`inline ml-2 ${selected ? 'text-primary-foreground/80' : 'text-foreground-500'}`}
                    title={proxy.type}
                  >
                    {proxy.type}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-0.5 shrink-0">
                {fixed && (
                  <div className="flex items-center">
                    <Button
                      isIconOnly
                      title={t('取消固定')}
                      color="danger"
                      onPress={async () => {
                        await mihomoUnfixedProxy(group.name)
                        mutateProxies()
                      }}
                      variant="light"
                      className="h-6 w-6 min-w-6 p-0 text-xs"
                    >
                      <FaMapPin className="text-xs le" />
                    </Button>
                  </div>
                )}
                <div className="flex items-center">
                  <Button
                    isIconOnly
                    title={proxy.type}
                    isLoading={loading}
                    color={delayColor(delay)}
                    onPress={onDelay}
                    variant="light"
                    className={`${selected ? 'text-primary-foreground data-[hovered=true]:bg-white/20 hover:bg-white/20' : ''} h-full w-8 min-w-8 p-0 text-sm`}
                  >
                    {delayText(delay)}
                  </Button>
                </div>
              </div>
            </>
          )}
        </div>
      </CardBody>
    </Card>
  )
}

export default ProxyItem
