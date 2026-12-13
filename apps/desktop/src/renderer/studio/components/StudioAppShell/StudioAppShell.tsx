import React from 'react'
import { Outlet, useLocation, useNavigate } from 'react-router-dom'
import { StatusPill, type EmptyProps, type StatusTone } from '@agent2live/ui-kit'
import { AppFrame } from '../AppFrame'
import { NavigationRail } from '../NavigationRail'
import type { SseStatus } from '@studio/api'
import { useServerEvents } from '@studio/hooks'
import { Bot, Rabbit, Settings, Users, Wrench } from 'lucide-react'
import brandIcon from '@studio/assets/navigation/brand.png'

const SSE_LABELS: Record<SseStatus, string> = {
  connecting: '正在连接实时事件',
  open: '实时已连接',
  reconnecting: '实时重连中',
  closed: '实时连接已断开'
}

const SSE_TONES: Record<SseStatus, StatusTone> = {
  connecting: 'neutral',
  open: 'success',
  reconnecting: 'warning',
  closed: 'danger'
}

export const StudioAppShell: React.FC<EmptyProps> = () => {
  const { status } = useServerEvents()
  const location = useLocation()
  const navigate = useNavigate()
  const onTools = location.pathname.startsWith('/tools')
  const onAgents =
    location.pathname.startsWith('/agents') || location.pathname.startsWith('/settings/providers')
  const onSettings = location.pathname.startsWith('/settings') && !onAgents
  const onPets = location.pathname.startsWith('/pets')
  const onCharacters = !onPets && !onTools && !onAgents && !onSettings

  return (
    <AppFrame
      navigation={
        <NavigationRail
          label="主导航"
          stacked
          brand={<img src={brandIcon} alt="" data-testid="studio-nav-brand" />}
          items={[
            {
              id: 'characters',
              label: '角色',
              icon: <Users />,
              active: onCharacters,
              onSelect: () => navigate('/')
            },
            {
              id: 'pets',
              label: '桌宠',
              icon: <Rabbit />,
              active: onPets,
              onSelect: () => navigate('/pets')
            },
            {
              id: 'tools',
              label: '工具与技能',
              icon: <Wrench />,
              active: onTools,
              onSelect: () => navigate('/tools')
            },
            {
              id: 'agents',
              label: '模型与智能体',
              icon: <Bot />,
              active: onAgents,
              onSelect: () => navigate('/agents')
            },
            {
              id: 'settings',
              label: '设置',
              icon: <Settings />,
              active: onSettings,
              onSelect: () => navigate('/settings')
            }
          ]}
        />
      }
    >
      <div className="studio-shell" data-testid="studio-ready" data-sse-status={status}>
        <span className="studio-sr-only" data-testid="studio-global-status" aria-live="polite">
          <StatusPill label={SSE_LABELS[status]} tone={SSE_TONES[status]} />
        </span>
        <div className="studio-content">
          <Outlet />
        </div>
      </div>
    </AppFrame>
  )
}
