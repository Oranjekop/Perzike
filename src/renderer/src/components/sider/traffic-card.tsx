import { t } from '../../../../shared/i18n'
import SidebarNavButton from './sidebar-nav-button'
import { Button, Card, CardBody, CardFooter } from '@renderer/components/ui'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import React from 'react'
import { IoStatsChartOutline } from 'react-icons/io5'
import { useLocation, useNavigate } from 'react-router-dom'
import { useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'

interface Props {
  iconOnly?: boolean
}

const TrafficCard: React.FC<Props> = ({ iconOnly }) => {
  const { appConfig } = useAppConfig()
  const { trafficCardStatus = 'col-span-1', disableAnimation = false } = appConfig || {}
  const location = useLocation()
  const navigate = useNavigate()
  const match = location.pathname.includes('/traffic')
  const {
    attributes,
    listeners,
    setNodeRef,
    transform: tf,
    transition,
    isDragging
  } = useSortable({ id: 'traffic' })
  const transform = tf ? { x: tf.x, y: tf.y, scaleX: 1, scaleY: 1 } : null

  if (iconOnly) {
    return (
      <div className={`${trafficCardStatus} flex justify-center`}>
        <SidebarNavButton
          label={t('流量统计')}
          size="sm"
          color={match ? 'primary' : 'default'}
          variant={match ? 'solid' : 'light'}
          onPress={() => navigate('/traffic')}
        >
          <IoStatsChartOutline className="text-[20px]" />
        </SidebarNavButton>
      </div>
    )
  }

  return (
    <div
      ref={setNodeRef}
      style={{
        position: 'relative',
        transform: CSS.Transform.toString(transform),
        transition,
        zIndex: isDragging ? 'calc(infinity)' : undefined
      }}
      className={`${trafficCardStatus} traffic-card`}
    >
      <Card
        fullWidth
        {...attributes}
        {...listeners}
        className={`${match ? 'bg-primary' : 'hover:bg-content2'} transition-colors ${isDragging ? `${disableAnimation ? '' : 'scale-[0.95]'} tap-highlight-transparent` : ''}`}
      >
        <CardBody className="pb-1 pt-0 px-0 overflow-y-visible">
          <div className="flex justify-between">
            <Button
              isIconOnly
              className="bg-transparent pointer-events-none"
              variant="flat"
              color="default"
            >
              <IoStatsChartOutline
                className={`${match ? 'text-primary-foreground' : 'text-foreground'} text-[24px] font-bold`}
              />
            </Button>
          </div>
        </CardBody>
        <CardFooter className="pt-1">
          <h3
            className={`text-md font-bold ${match ? 'text-primary-foreground' : 'text-foreground'}`}
          >
            {t('流量统计')}
          </h3>
        </CardFooter>
      </Card>
    </div>
  )
}

export default TrafficCard
