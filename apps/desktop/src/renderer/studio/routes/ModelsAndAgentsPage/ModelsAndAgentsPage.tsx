import React, { useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import {
  Button,
  EmptyState,
  Field,
  InlineNotice,
  Input,
  Modal,
  PageHeader,
  StatusPill,
  Switch,
  type EmptyProps
} from '@agent2live/ui-kit'
import type {
  AgentListItem,
  ExternalAgentDto,
  PermissionDecision,
  PermissionOverrides,
  UpdateExternalAgentInput
} from '@agent2live/contracts'
import { ApiError } from '@studio/api'
import { StudioError, StudioLoading } from '@studio/components'
import { detectExternalAgent, listAgents, updateExternalAgent } from '@studio/agent-management'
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
  onConfigure: (agent: ExternalAgentDto) => void
}

const AgentCard: React.FC<AgentCardProps> = ({ agent, detecting, onDetect, onConfigure }) => {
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
          <div className={styles['card-actions']!}>
            <Button
              variant="quiet"
              busy={detecting}
              onClick={() => {
                onDetect(agent)
              }}
            >
              重新检测
            </Button>
            <Button onClick={() => onConfigure(agent)}>配置</Button>
          </div>
        </div>
      ) : (
        <span className={styles.readonly!}>由应用发布，只读</span>
      )}
    </article>
  )
}

type PermissionKey = keyof PermissionOverrides

interface AgentDraft {
  name: string
  workspaces: string
  monitorEnabled: boolean
  queryForwardEnabled: boolean
  summaryEnabled: boolean
  enabled: boolean
  permissions: Record<PermissionKey, PermissionDecision | ''>
}

const PERMISSIONS: Array<{ key: PermissionKey; label: string }> = [
  { key: 'files', label: '文件访问' },
  { key: 'commands', label: '命令执行' },
  { key: 'network', label: '网络访问' },
  { key: 'external_apps', label: '外部应用' },
  { key: 'pet', label: '桌宠能力' },
  { key: 'diagnostics', label: '诊断信息' }
]

function draftFrom(agent: ExternalAgentDto): AgentDraft {
  return {
    name: agent.name,
    workspaces: agent.allowedWorkspaces.join('\n'),
    monitorEnabled: agent.monitorEnabled,
    queryForwardEnabled: agent.queryForwardEnabled,
    summaryEnabled: agent.summaryEnabled,
    enabled: agent.enabled,
    permissions: Object.fromEntries(
      PERMISSIONS.map(({ key }) => [key, agent.permissionOverrides[key] ?? ''])
    ) as AgentDraft['permissions']
  }
}

function updateInputFrom(draft: AgentDraft): UpdateExternalAgentInput {
  const permissionOverrides = Object.fromEntries(
    PERMISSIONS.flatMap(({ key }) => (draft.permissions[key] === '' ? [] : [[key, draft.permissions[key]]]))
  ) as PermissionOverrides
  return {
    name: draft.name.trim(),
    allowedWorkspaces: [
      ...new Set(
        draft.workspaces
          .split(/\r?\n/)
          .map((entry) => entry.trim())
          .filter(Boolean)
      )
    ],
    permissionOverrides,
    monitorEnabled: draft.monitorEnabled,
    queryForwardEnabled: draft.queryForwardEnabled,
    summaryEnabled: draft.summaryEnabled,
    enabled: draft.enabled
  }
}

export const ModelsAndAgentsPage: React.FC<EmptyProps> = () => {
  const [searchParams, setSearchParams] = useSearchParams()
  const tab = tabFrom(searchParams.get('tab'))
  const queryClient = useQueryClient()
  const [detectingId, setDetectingId] = React.useState<string | null>(null)
  const [configuring, setConfiguring] = React.useState<ExternalAgentDto | null>(null)
  const [draft, setDraft] = React.useState<AgentDraft | null>(null)
  const [configError, setConfigError] = React.useState<string | null>(null)
  const [savingConfig, setSavingConfig] = React.useState(false)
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

  const configure = (agent: ExternalAgentDto): void => {
    setConfiguring(agent)
    setDraft(draftFrom(agent))
    setConfigError(null)
  }

  const saveConfig = async (): Promise<void> => {
    if (!configuring || !draft || savingConfig) return
    setSavingConfig(true)
    setConfigError(null)
    try {
      await updateExternalAgent(configuring.id, updateInputFrom(draft), configuring.rowVersion)
      setConfiguring(null)
      setDraft(null)
      await queryClient.invalidateQueries({ queryKey: ['agents'] })
    } catch (error) {
      setConfigError(error instanceof ApiError ? error.message : '保存本地进程配置失败。')
    } finally {
      setSavingConfig(false)
    }
  }

  const queryAvailable =
    configuring?.connectionStatus === 'connected' && configuring.controlChannels.includes('query')
  const monitorAvailable = configuring?.controlChannels.includes('monitor') ?? false
  const petAvailable =
    configuring?.processStatus === 'running' &&
    ['monitor_only', 'connected'].includes(configuring.connectionStatus)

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
                onConfigure={configure}
              />
            ))}
          </div>
        </div>
      )}

      <Modal
        open={configuring !== null}
        onOpenChange={(open) => {
          if (!open && !savingConfig) {
            setConfiguring(null)
            setDraft(null)
          }
        }}
        title={configuring ? `配置 ${configuring.name}` : '配置本地智能体'}
        description="只配置 agent2live 侧的接入与权限。凭据、模型和原生会话继续由本地进程管理。"
        busy={savingConfig}
        footer={
          <>
            <Button
              variant="quiet"
              disabled={savingConfig}
              onClick={() => {
                setConfiguring(null)
                setDraft(null)
              }}
            >
              取消
            </Button>
            <Button busy={savingConfig} disabled={!draft?.name.trim()} onClick={() => void saveConfig()}>
              保存配置
            </Button>
          </>
        }
      >
        {draft ? (
          <div className={styles.form!}>
            {configError ? <InlineNotice tone="danger">{configError}</InlineNotice> : null}
            <Field label="显示名称">
              <Input value={draft.name} onValueChange={(name) => setDraft({ ...draft, name })} />
            </Field>
            <Field label="可访问工作区" description="每行一个绝对路径。留空表示不额外授予工作区。">
              <textarea
                className={styles.textarea!}
                value={draft.workspaces}
                onChange={(event) => setDraft({ ...draft, workspaces: event.target.value })}
              />
            </Field>
            <div className={styles['setting-list']!}>
              <div className={styles.setting!}>
                <span>
                  <strong>监听任务状态</strong>
                  <small>接收本地进程通过受支持事件通道暴露的任务状态。</small>
                </span>
                <Switch
                  aria-label="监听任务状态"
                  checked={draft.monitorEnabled}
                  disabled={!monitorAvailable}
                  onCheckedChange={(monitorEnabled) => setDraft({ ...draft, monitorEnabled })}
                />
              </div>
              <div className={styles.setting!}>
                <span>
                  <strong>允许转发 query</strong>
                  <small>
                    {queryAvailable
                      ? '通过本地进程的 query 控制通道发送任务。'
                      : '本地进程未开放 query 控制通道，不能开启。'}
                  </small>
                </span>
                <Switch
                  aria-label="允许转发 query"
                  checked={draft.queryForwardEnabled}
                  disabled={!queryAvailable}
                  onCheckedChange={(queryForwardEnabled) => setDraft({ ...draft, queryForwardEnabled })}
                />
              </div>
              <div className={styles.setting!}>
                <span>
                  <strong>向桌宠投影任务摘要</strong>
                  <small>只显示摘要与终态，不复制完整 transcript。</small>
                </span>
                <Switch
                  aria-label="向桌宠投影任务摘要"
                  checked={draft.summaryEnabled}
                  onCheckedChange={(summaryEnabled) => setDraft({ ...draft, summaryEnabled })}
                />
              </div>
              <div className={styles.setting!}>
                <span>
                  <strong>桌宠阶段启用</strong>
                  <small>
                    {petAvailable ? '允许桌宠选择此本地智能体。' : '本地进程运行且控制通道可用后才能启用。'}
                  </small>
                </span>
                <Switch
                  aria-label="桌宠阶段启用"
                  checked={draft.enabled}
                  disabled={!petAvailable}
                  onCheckedChange={(enabled) => setDraft({ ...draft, enabled })}
                />
              </div>
            </div>
            <fieldset className={styles.permissions!}>
              <legend>权限覆盖</legend>
              <p>只能收窄该本地进程的权限，不能绕过全局拒绝策略。</p>
              <div className={styles['permission-grid']!}>
                {PERMISSIONS.map(({ key, label }) => (
                  <Field key={key} label={label}>
                    <select
                      value={draft.permissions[key]}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          permissions: {
                            ...draft.permissions,
                            [key]: event.target.value as AgentDraft['permissions'][PermissionKey]
                          }
                        })
                      }
                    >
                      <option value="">继承全局</option>
                      <option value="allow">允许</option>
                      <option value="ask">每次询问</option>
                      <option value="deny">拒绝</option>
                    </select>
                  </Field>
                ))}
              </div>
            </fieldset>
          </div>
        ) : null}
      </Modal>
    </div>
  )
}
