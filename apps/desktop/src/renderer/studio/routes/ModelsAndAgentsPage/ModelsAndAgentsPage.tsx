import React, { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { Bot, Box, MoreVertical, Terminal } from 'lucide-react'
import anthropicLogo from '@studio/assets/providers/anthropic.svg'
import openaiLogo from '@studio/assets/providers/openai.svg'
import {
  Button,
  ConfirmModal,
  Field,
  InlineNotice,
  Input,
  Menu,
  Modal,
  SearchField,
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
import {
  ApiError,
  createProvider,
  getProvider,
  listProviders,
  queryKeys,
  testProviderConnection,
  updateProvider
} from '@studio/api'
import type { ProviderConnectionDto } from '@studio/api'
import { StudioError, StudioLoading } from '@studio/components'
import {
  ProviderConnectionActivationError,
  ProviderConnectionFormError,
  connectionDisplayName,
  connectionModels,
  createProviderConnectionFlow,
  editConnectionCatalogPatch,
  initialProviderConnectionValues,
  modelsForConnectionKind,
  presetIdForConnection,
  presetModelsFor,
  updateProviderConnectionFlow,
  type ProviderConnectionFlowPort,
  type ProviderConnectionFormValues,
  type ProviderModelProfile,
  type ProviderPresetId
} from '@studio/providers'
import {
  ManagementPage,
  ResourceCard,
  ResourceRow,
  RowIconButton,
  SegmentedTabs,
  StatusChip,
  TextKey,
  detectExternalAgent,
  listAgents,
  updateExternalAgent,
  type ChipTone
} from '@studio/agent-management'
import { ProvidersPanel, type ProviderAssignment, type ProviderProbeState } from '../ProvidersPage'
import {
  PROVIDER_CONNECTION_FORM_ID,
  ProviderConnectionEditor,
  type ProviderConnectionFormFailure
} from '../ProvidersPage/ProviderConnectionEditor'
import styles from './ModelsAndAgentsPage.module.scss'

type ManagementTab = 'models' | 'agents'

const TABS: Array<{ id: ManagementTab; label: string }> = [
  { id: 'models', label: '服务商' },
  { id: 'agents', label: '智能体' }
]

function tabFrom(value: string | null): ManagementTab {
  return value === 'agents' ? 'agents' : 'models'
}

interface AgentChip {
  label: string
  tone: ChipTone
}

function chipForAgent(agent: AgentListItem): AgentChip {
  if (agent.source === 'builtin') return { label: '内置', tone: 'neutral' }
  if (agent.detectionStatus === 'not_detected') return { label: '未检测', tone: 'neutral' }
  if (agent.processStatus !== 'running') return { label: '已检测，未运行', tone: 'neutral' }
  switch (agent.connectionStatus) {
    case 'connected':
      return { label: '已连接', tone: 'accent' }
    case 'monitor_only':
      return { label: '可监听', tone: 'accent' }
    case 'incompatible':
      return { label: '需要更新', tone: 'warning' }
    case 'error':
      return { label: '不可用', tone: 'danger' }
    default:
      return { label: '控制不可用', tone: 'warning' }
  }
}

function externalAgentIcon(agent: AgentListItem): React.ReactNode {
  if (agent.source !== 'external') return <Bot size={18} strokeWidth={1.5} aria-hidden="true" />
  if (agent.app === 'claude') {
    return <img src={anthropicLogo} width={18} height={18} alt="" aria-hidden="true" />
  }
  if (agent.app === 'codex') {
    return <img src={openaiLogo} width={18} height={18} alt="" aria-hidden="true" />
  }
  return <Box size={18} strokeWidth={1.5} aria-hidden="true" />
}

function externalAgentMeta(agent: AgentListItem): string {
  if (agent.source !== 'external') return agent.description
  return [agent.version ? `v${agent.version}` : '等待本地进程', agent.allowedWorkspaces[0]]
    .filter(Boolean)
    .join('　')
}

interface AgentRowProps {
  agent: AgentListItem
  detecting: boolean
  onDetect(agent: AgentListItem): void
  onConfigure(agent: ExternalAgentDto): void
}

const AgentRow: React.FC<AgentRowProps> = ({ agent, detecting, onDetect, onConfigure }) => {
  const chip = chipForAgent(agent)
  return (
    <ResourceRow
      icon={externalAgentIcon(agent)}
      name={agent.name}
      chips={<StatusChip label={chip.label} tone={chip.tone} />}
      meta={agent.source === 'external' ? externalAgentMeta(agent) : agent.description}
      testId={`agent-${agent.id}`}
      actions={
        agent.source === 'external' ? (
          <>
            <TextKey onClick={() => onConfigure(agent)}>配置</TextKey>
            <Menu
              label={`${agent.name} 更多操作`}
              trigger={
                <RowIconButton
                  label={`${agent.name} 更多操作`}
                  icon={<MoreVertical size={18} strokeWidth={1.5} aria-hidden="true" />}
                />
              }
              placement="bottom-end"
              groups={[
                {
                  id: 'actions',
                  items: [
                    {
                      id: 'detect',
                      label: '重新检测',
                      disabled: detecting,
                      onSelect: () => onDetect(agent)
                    }
                  ]
                }
              ]}
            />
          </>
        ) : null
      }
    />
  )
}

interface ConnectionEditorState {
  mode: 'create' | 'edit'
  connection: ProviderConnectionDto | null
  values: ProviderConnectionFormValues
  models: ProviderModelProfile[] | null
}

const connectionPort: ProviderConnectionFlowPort = {
  create: createProvider,
  update: updateProvider,
  get: getProvider,
  storeSecret: (input) => {
    const bridge = window.agent2live
    if (!bridge) return Promise.reject(new Error('agent2live preload bridge is unavailable'))
    return bridge.secrets.store(input)
  },
  deleteSecret: (secretRef) => {
    const bridge = window.agent2live
    if (!bridge) return Promise.resolve()
    return bridge.secrets.delete(secretRef).then(() => undefined)
  }
}

function failureFrom(error: unknown): ProviderConnectionFormFailure {
  if (error instanceof ProviderConnectionFormError) {
    return { message: '请修正表单中的问题。', fields: error.fields }
  }
  if (error instanceof ProviderConnectionActivationError) {
    return {
      message: error.message,
      fields: {}
    }
  }
  if (error instanceof ApiError) {
    return { message: error.message, fields: {} }
  }
  return { message: error instanceof Error ? error.message : '保存失败，请重试。', fields: {} }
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
  const [keyword, setKeyword] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  const [pageError, setPageError] = useState<string | null>(null)
  const [togglingId, setTogglingId] = useState<string | null>(null)
  const [probingId, setProbingId] = useState<string | null>(null)
  const [probeResults, setProbeResults] = useState<Record<string, ProviderProbeState>>({})
  const [pendingImageProbe, setPendingImageProbe] = useState<ProviderConnectionDto | null>(null)
  const [editor, setEditor] = useState<ConnectionEditorState | null>(null)
  const [failure, setFailure] = useState<ProviderConnectionFormFailure | null>(null)
  const [saving, setSaving] = useState(false)
  const [detectingId, setDetectingId] = useState<string | null>(null)
  const [configuring, setConfiguring] = useState<ExternalAgentDto | null>(null)
  const [draft, setDraft] = useState<AgentDraft | null>(null)
  const [configError, setConfigError] = useState<string | null>(null)
  const [savingConfig, setSavingConfig] = useState(false)

  const providersQuery = useQuery({
    queryKey: queryKeys.providers,
    queryFn: ({ signal }) => listProviders(signal),
    enabled: tab === 'models'
  })
  const agentsQuery = useQuery({
    queryKey: ['agents'],
    queryFn: ({ signal }) => listAgents(signal),
    enabled: tab === 'agents'
  })

  const selectTab = (next: ManagementTab): void => {
    setSearchParams(next === 'models' ? {} : { tab: 'agents' }, { replace: true })
  }

  const invalidateProviders = (): Promise<void> =>
    queryClient.invalidateQueries({ queryKey: queryKeys.providers })

  const startCreate = (): void => {
    const values = initialProviderConnectionValues('deepseek-chat')
    setEditor({
      mode: 'create',
      connection: null,
      values,
      models: presetModelsFor(values.presetId)
    })
    setFailure(null)
    setPageError(null)
  }

  const startEdit = (connection: ProviderConnectionDto): void => {
    const presetId = presetIdForConnection(connection)
    const fallbackModels = presetId && presetId !== 'custom' ? presetModelsFor(presetId) : []
    const models = modelsForConnectionKind(
      connection.models.length > 0 ? connection.models : fallbackModels,
      connection.kind
    )
    const selected = models.find((model) => model.id === connection.model) ?? models[0]
    const customManual = presetId === 'custom' && models.length === 0
    const persistedModelId = connection.model ?? ''
    setEditor({
      mode: 'edit',
      connection,
      values: {
        presetId: presetId ?? 'custom',
        label: connection.label,
        baseUrl: connection.baseUrl ?? '',
        kind: connection.kind,
        adapter: connection.adapter === 'seedream' ? 'seedream' : 'openai-compatible',
        defaultModelId: customManual ? '' : (selected?.id ?? persistedModelId),
        customModelId: customManual ? persistedModelId : '',
        apiKey: '',
        enabled: connection.enabled
      },
      models
    })
    setFailure(null)
    setPageError(null)
  }

  const closeEditor = (): void => {
    if (saving) return
    setEditor(null)
    setFailure(null)
  }

  const updateValues = (patch: Partial<ProviderConnectionFormValues>): void => {
    if (!editor) return
    const custom = editor.values.presetId === 'custom'
    const endpointChanged =
      custom && (patch.baseUrl !== undefined || patch.kind !== undefined || patch.adapter !== undefined)
    setEditor({
      ...editor,
      values: {
        ...editor.values,
        ...patch,
        ...(endpointChanged ? { defaultModelId: '', customModelId: '' } : {})
      },
      ...(endpointChanged ? { models: null } : {})
    })
    setFailure(null)
  }

  const onPresetChange = (presetId: ProviderPresetId): void => {
    if (!editor || editor.mode === 'edit') return
    const values = initialProviderConnectionValues(presetId)
    setEditor({
      ...editor,
      values,
      models: presetId === 'custom' ? null : presetModelsFor(presetId)
    })
    setFailure(null)
  }

  const onSubmit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (!editor || saving) return
    setSaving(true)
    setFailure(null)
    setPageError(null)
    try {
      if (editor.mode === 'create') {
        await createProviderConnectionFlow(connectionPort, editor.values, editor.models ?? [], null)
        setNotice('模型供应商已保存。')
      } else if (editor.connection) {
        if (editor.connection.adapter === 'mock') {
          await updateProvider(
            editor.connection.id,
            { enabled: editor.values.enabled },
            editor.connection.rowVersion
          )
          setNotice('模型供应商已更新。')
          setEditor(null)
          await invalidateProviders()
          return
        }
        const models = editConnectionCatalogPatch(editor.values, editor.connection, editor.models)
        await updateProviderConnectionFlow(connectionPort, editor.connection, editor.values, {
          ...(models ? { models } : {})
        })
        setNotice('模型供应商已更新。')
      }
      setEditor(null)
      await invalidateProviders()
    } catch (error) {
      setFailure(failureFrom(error))
      if (error instanceof ProviderConnectionActivationError) {
        await invalidateProviders().catch(() => undefined)
      }
    } finally {
      setSaving(false)
    }
  }

  const toggleEnabled = async (connection: ProviderConnectionDto): Promise<void> => {
    if (togglingId) return
    if (connection.adapter !== 'mock' && !connection.enabled && !connection.hasSecret) {
      startEdit(connection)
      return
    }
    setTogglingId(connection.id)
    setPageError(null)
    try {
      await updateProvider(connection.id, { enabled: !connection.enabled }, connection.rowVersion)
      await invalidateProviders()
      setNotice(connection.enabled ? '模型供应商已停用。' : '模型供应商已启用。')
    } catch (error) {
      setPageError(error instanceof ApiError ? error.message : '更新连接状态失败。')
    } finally {
      setTogglingId(null)
    }
  }

  const probe = async (connection: ProviderConnectionDto, allowBillableRequest: boolean): Promise<void> => {
    if (probingId) return
    setProbingId(connection.id)
    setProbeResults((current) => {
      const next = { ...current }
      delete next[connection.id]
      return next
    })
    try {
      const result = await testProviderConnection(connection.id, { allowBillableRequest })
      setProbeResults((current) => ({ ...current, [connection.id]: { result } }))
    } catch (error) {
      setProbeResults((current) => ({
        ...current,
        [connection.id]: {
          error: error instanceof ApiError ? error.message : '连接测试失败，请稍后重试。'
        }
      }))
    } finally {
      setProbingId(null)
    }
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

  const providers = providersQuery.data ?? []
  const providersMatching = providers.filter((connection) => {
    const text = keyword.trim().toLowerCase()
    if (!text) return true
    return (
      connection.label.toLowerCase().includes(text) || (connection.baseUrl ?? '').toLowerCase().includes(text)
    )
  })
  const imageConnection = providers.find(
    (connection) => connection.enabled && connectionModels(connection, 'image').length > 0
  )
  const chatConnection = providers.find(
    (connection) => connection.enabled && connectionModels(connection, 'chat').length > 0
  )
  const assignments: ProviderAssignment[] = [
    {
      label: '生成立绘',
      description: '生成立绘与表情差分',
      value: imageConnection ? connectionDisplayName(imageConnection) : null
    },
    {
      label: '提示词与人格',
      description: '编写角色设定与对话提示',
      value: chatConnection ? connectionDisplayName(chatConnection) : null
    }
  ]
  const agents = agentsQuery.data ?? []
  const agentsMatching = agents.filter((agent) => {
    const text = keyword.trim().toLowerCase()
    if (!text) return true
    return (
      agent.name.toLowerCase().includes(text) ||
      (agent.source === 'builtin' ? agent.description.toLowerCase().includes(text) : false)
    )
  })
  const builtinAgents = agentsMatching.filter((agent) => agent.source === 'builtin')
  const externalAgents = agentsMatching.filter((agent) => agent.source === 'external')

  return (
    <ManagementPage
      title="模型与智能体"
      tabs={
        <SegmentedTabs
          items={TABS}
          value={tab}
          label="管理内容"
          onChange={(id) => selectTab(id as ManagementTab)}
        />
      }
      search={
        <SearchField
          value={keyword}
          onValueChange={setKeyword}
          placeholder={tab === 'models' ? '搜索服务商或模型' : '搜索智能体'}
          clearLabel="清空搜索"
          aria-label={tab === 'models' ? '搜索服务商或模型' : '搜索智能体'}
        />
      }
      actions={
        tab === 'models' ? (
          <Button data-testid="add-provider" onClick={startCreate}>
            添加模型
          </Button>
        ) : null
      }
    >
      <div data-testid="models-and-agents-page">
        {notice ? <InlineNotice tone="success">{notice}</InlineNotice> : null}
        {pageError ? <InlineNotice tone="danger">{pageError}</InlineNotice> : null}

        {tab === 'models' ? (
          <div
            role="tabpanel"
            aria-label="服务商"
            tabIndex={0}
            data-testid="providers-page"
            className={styles.panel!}
          >
            <ProvidersPanel
              providers={providersMatching}
              probeResults={probeResults}
              loading={providersQuery.isPending}
              error={providersQuery.isError ? providersQuery.error : null}
              assignments={assignments}
              togglingId={togglingId}
              probingId={probingId}
              onRetry={() => void providersQuery.refetch()}
              onAdd={startCreate}
              onToggle={(connection) => void toggleEnabled(connection)}
              onProbe={(connection) => {
                if (connection.kind === 'image') setPendingImageProbe(connection)
                else void probe(connection, false)
              }}
              onEdit={startEdit}
            />
          </div>
        ) : (
          <div role="tabpanel" aria-label="智能体" tabIndex={0}>
            {agentsQuery.isPending ? <StudioLoading label="正在读取智能体…" /> : null}
            {agentsQuery.isError ? (
              <StudioError error={agentsQuery.error} onRetry={() => void agentsQuery.refetch()} />
            ) : null}
            {agentsQuery.isSuccess ? (
              <div className={styles.panel!}>
                <ResourceCard title="智能体" count={builtinAgents.length} empty="暂无可接入的内置智能体。">
                  {builtinAgents.map((agent) => (
                    <AgentRow
                      key={agent.id}
                      agent={agent}
                      detecting={false}
                      onDetect={detect}
                      onConfigure={configure}
                    />
                  ))}
                </ResourceCard>
                <ResourceCard
                  title="外部应用"
                  count={externalAgents.length}
                  empty="本机未检测到可接入的外部应用。"
                >
                  {externalAgents.map((agent) => (
                    <AgentRow
                      key={agent.id}
                      agent={agent}
                      detecting={detectingId === agent.id}
                      onDetect={(entry) => void detect(entry)}
                      onConfigure={configure}
                    />
                  ))}
                </ResourceCard>
              </div>
            ) : null}
          </div>
        )}
      </div>

      <Modal
        open={editor !== null}
        onOpenChange={(open) => {
          if (!open) closeEditor()
        }}
        title={editor?.mode === 'create' ? '添加模型供应商' : '编辑模型供应商'}
        description="供应商类型创建后不可变"
        busy={saving}
        footer={
          <>
            <Button variant="quiet" disabled={saving} onClick={closeEditor}>
              取消
            </Button>
            <Button
              type="submit"
              form={PROVIDER_CONNECTION_FORM_ID}
              data-testid="provider-submit"
              busy={saving}
              busyLabel="保存中…"
            >
              保存连接
            </Button>
          </>
        }
      >
        {editor ? (
          <ProviderConnectionEditor
            key={`${editor.mode}:${editor.connection?.id ?? 'new'}`}
            mode={editor.mode}
            values={editor.values}
            failure={failure}
            saving={saving}
            models={editor.models}
            legacyMock={editor.connection?.adapter === 'mock'}
            hasSecret={editor.connection?.hasSecret ?? false}
            onChange={updateValues}
            onPresetChange={onPresetChange}
            onSubmit={(event) => {
              void onSubmit(event)
            }}
          />
        ) : null}
      </Modal>

      <ConfirmModal
        open={pendingImageProbe !== null}
        title="测试生图连接？"
        confirmLabel="开始测试"
        busy={probingId !== null}
        onCancel={() => setPendingImageProbe(null)}
        onConfirm={() => {
          if (!pendingImageProbe) return
          const connection = pendingImageProbe
          setPendingImageProbe(null)
          void probe(connection, true)
        }}
      >
        <p>该测试会请求一张最小生图结果，真实模型可能产生费用。Mock 连接不会访问网络。</p>
      </ConfirmModal>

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
    </ManagementPage>
  )
}
