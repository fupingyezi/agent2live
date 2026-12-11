import React, { useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { Button, EmptyState, PageHeader, StatusPill, type EmptyProps } from '@agent2live/ui-kit'
import type { AgentListItem } from '@agent2live/contracts'
import { StudioError, StudioLoading } from '@studio/components'
import { detectExternalAgent, listAgents } from '@studio/agent-management'
import { ProvidersPage } from '@studio/routes'
import styles from './ModelsAndAgentsPage.module.scss'

type ManagementTab = 'models' | 'agents'

const TABS: Array<{ id: ManagementTab; label: string }> = [
  { id: 'models', label: '模型' },
  { id: 'agents', label: '智能体' }
]

function tabFrom(value: string | null): ManagementTab {
  return value === 'agents' ? 'agents' : 'models'
}

function statusLabel(agent: AgentListItem): string {
  if (agent.source === 'builtin') return '内置'
  if (agent.detectionStatus === 'not_detected') return '未检测'
  if (agent.processStatus !== 'running') return '已检测，未运行'
  switch (agent.connectionStatus) {
    case 'connected':
      return '已连接'
    case 'monitor_only':
      return '可监听'
    case 'incompatible':
      return '需要更新'
    case 'error':
      return '不可用'
    default:
      return '控制不可用'
  }
}

interface AgentCardProps {
  agent: AgentListItem
  detecting: boolean
  onDetect: (agent: AgentListItem) => void
}

const AgentCard: React.FC<AgentCardProps> = ({ agent, detecting, onDetect }) => {
  const external = agent.source === 'external'
  return (
    <article className={styles.card!} data-testid={`agent-${agent.id}`}>
      <div className={styles['card-heading']!}>
        <div>
          <strong>{agent.name}</strong>
          <span>{external ? (agent.app === 'claude' ? 'Claude' : 'Codex') : '内置智能体'}</span>
        </div>
        <StatusPill
          label={statusLabel(agent)}
          tone={
            statusLabel(agent) === '已连接' || statusLabel(agent) === '可监听'
              ? 'success'
              : statusLabel(agent) === '内置'
                ? 'neutral'
                : 'warning'
          }
        />
      </div>
      <p>{external ? '接入本机已有进程，凭据与原生会话留在该进程内。' : agent.description}</p>
      {external ? (
        <div className={styles['card-footer']!}>
          <span>
            {agent.version ? `版本 ${agent.version}` : '等待本地进程'} ·{' '}
            {agent.queryForwardEnabled ? '允许转发' : '仅监听/检测'}
          </span>
          <Button
            variant="quiet"
            busy={detecting}
            onClick={() => {
              onDetect(agent)
            }}
          >
            重新检测
          </Button>
        </div>
      ) : (
        <span className={styles.readonly!}>由应用发布，只读</span>
      )}
    </article>
  )
}

export const ModelsAndAgentsPage: React.FC<EmptyProps> = () => {
  const [searchParams, setSearchParams] = useSearchParams()
  const tab = tabFrom(searchParams.get('tab'))
  const queryClient = useQueryClient()
  const [detectingId, setDetectingId] = React.useState<string | null>(null)
  const refs = useRef<Array<HTMLButtonElement | null>>([])
  const agentsQuery = useQuery({
    queryKey: ['agents'],
    queryFn: ({ signal }) => listAgents(signal),
    enabled: tab === 'agents'
  })

  const selectTab = (next: ManagementTab): void => {
    setSearchParams(next === 'models' ? {} : { tab: 'agents' }, { replace: true })
  }

  const detect = async (agent: AgentListItem): Promise<void> => {
    if (agent.source !== 'external' || detectingId) return
    setDetectingId(agent.id)
    try {
      await detectExternalAgent(agent.id)
      await queryClient.invalidateQueries({ queryKey: ['agents'] })
    } finally {
      setDetectingId(null)
    }
  }

  return (
    <div className={`studio-page ${styles.page!}`} data-testid="models-and-agents-page">
      <PageHeader
        eyebrow="模型与编排"
        title="模型与智能体"
        description="配置模型连接，并接入系统内置或本机已有的智能体。"
      />
      <div
        className={styles.tabs!}
        role="tablist"
        aria-label="管理内容"
        onKeyDown={(event) => {
          const index = refs.current.indexOf(event.target as HTMLButtonElement)
          if (index < 0 || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return
          event.preventDefault()
          const next = (index + (event.key === 'ArrowRight' ? 1 : -1) + TABS.length) % TABS.length
          selectTab(TABS[next]!.id)
          refs.current[next]?.focus()
        }}
      >
        {TABS.map((item, index) => (
          <button
            key={item.id}
            ref={(node) => {
              refs.current[index] = node
            }}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            tabIndex={tab === item.id ? 0 : -1}
            onClick={() => selectTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === 'models' ? (
        <div role="tabpanel" aria-label="模型">
          <ProvidersPage embedded />
        </div>
      ) : (
        <div role="tabpanel" aria-label="智能体" tabIndex={0}>
          {agentsQuery.isPending ? <StudioLoading label="正在读取智能体…" /> : null}
          {agentsQuery.isError ? (
            <StudioError
              error={agentsQuery.error}
              onRetry={() => {
                void agentsQuery.refetch()
              }}
            />
          ) : null}
          {agentsQuery.data?.length === 0 ? (
            <EmptyState
              icon="◇"
              title="暂无可接入的智能体"
              description="应用会显示明确发布的内置智能体和本机进程状态。"
            />
          ) : null}
          <div className={styles.list!}>
            {agentsQuery.data?.map((agent) => (
              <AgentCard
                key={agent.id}
                agent={agent}
                detecting={detectingId === agent.id}
                onDetect={(entry) => void detect(entry)}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
