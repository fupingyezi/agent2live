import React from 'react'
import { ChevronDown } from 'lucide-react'
import type { ProviderConnectionDto, ProviderProbeDto } from '@studio/api'
import { StudioError, StudioLoading } from '@studio/components'
import { Button } from '@agent2live/ui-kit'
import {
  connectionDisplayName,
  connectionModelCounts,
  modelOptionLabel,
  presetIdForConnection
} from '@studio/providers'
import deepseekLogo from '@studio/assets/providers/deepseek-color.svg'
import zhipuLogo from '@studio/assets/providers/zhipu-color.svg'
import volcengineLogo from '@studio/assets/providers/volcengine-color.svg'
import kimiLogo from '@studio/assets/providers/kimi-color.svg'
import qwenLogo from '@studio/assets/providers/qwen-color.svg'
import minimaxLogo from '@studio/assets/providers/minimax-color.svg'
import { ResourceCard, ResourceRow, StatusChip, TextKey, type ChipTone } from '@studio/agent-management'
import styles from './ProvidersPage.module.scss'

const PROVIDER_LOGOS: Record<string, string> = {
  'deepseek-chat': deepseekLogo,
  'zhipu-vision': zhipuLogo,
  'volcengine-ark': volcengineLogo,
  'kimi-chat': kimiLogo,
  'qwen-chat': qwenLogo,
  'minimax-chat': minimaxLogo
}

export interface ProviderProbeState {
  result?: ProviderProbeDto
  error?: string
}

export interface ProviderAssignment {
  label: string
  description: string
  value: string | null
}

export interface ProvidersPanelProps {
  providers: ProviderConnectionDto[]
  probeResults: Record<string, ProviderProbeState>
  loading: boolean
  error: unknown
  assignments: ProviderAssignment[]
  togglingId: string | null
  probingId: string | null
  onRetry(): void
  onAdd(): void
  onToggle(connection: ProviderConnectionDto): void
  onProbe(connection: ProviderConnectionDto): void
  onEdit(connection: ProviderConnectionDto): void
}

interface ProviderChip {
  label: string
  tone: ChipTone
}

interface ProviderMetaPart {
  text: string
  testId?: string
  hasSecret?: boolean
}

interface ProviderRowModel {
  connection: ProviderConnectionDto
  displayName: string
  logo: string | undefined
  enabledChip: ProviderChip
  capabilityChips: ProviderChip[]
  metaParts: ProviderMetaPart[]
}

interface ProviderRowProps {
  model: ProviderRowModel
  probing: boolean
  toggling: boolean
  probe: ProviderProbeState | undefined
  onToggle(connection: ProviderConnectionDto): void
  onProbe(connection: ProviderConnectionDto): void
  onEdit(connection: ProviderConnectionDto): void
}

function rowModelFor(connection: ProviderConnectionDto): ProviderRowModel {
  const modelCounts = connectionModelCounts(connection)
  const selectedModel = connection.models.find((model) => model.id === connection.model)
  const selectedLabel = selectedModel ? modelOptionLabel(selectedModel) : (connection.model ?? '未选择')
  const secretLabel = connection.adapter === 'mock' ? '无需密钥' : connection.hasSecret ? '已保存' : '未配置'
  const host = connection.baseUrl?.replace(/^https?:\/\//, '')
  const presetId = presetIdForConnection(connection)
  return {
    connection,
    displayName: connectionDisplayName(connection),
    logo: presetId ? PROVIDER_LOGOS[presetId] : undefined,
    enabledChip: connection.enabled
      ? { label: '已启用', tone: 'accent' }
      : { label: '已停用', tone: 'neutral' },
    capabilityChips: (
      [
        ['对话', modelCounts.chat],
        ['视觉', modelCounts.vision],
        ['生图', modelCounts.image]
      ] as Array<[string, number]>
    )
      .filter(([, count]) => count > 0)
      .map(([label]) => ({ label, tone: 'accent' as const })),
    metaParts: [
      ...(host ? [{ text: host }] : []),
      { text: selectedLabel, testId: 'provider-selected-model' },
      {
        text: secretLabel,
        testId: 'provider-secret-state',
        hasSecret: connection.hasSecret
      },
      { text: `${connection.models.length} 个模型`, testId: 'provider-model-catalog' }
    ]
  }
}

function providerMeta(model: ProviderRowModel): React.ReactNode {
  return model.metaParts.map((part, index) => (
    <React.Fragment key={part.testId ?? `meta-${index}`}>
      {index > 0 ? '　' : null}
      <span
        data-testid={part.testId}
        {...(part.hasSecret === undefined ? {} : { 'data-has-secret': String(part.hasSecret) })}
      >
        {part.text}
      </span>
    </React.Fragment>
  ))
}

const ProviderRow: React.FC<ProviderRowProps> = ({
  model,
  probing,
  toggling,
  probe,
  onToggle,
  onProbe,
  onEdit
}) => (
  <div
    data-testid="provider-card"
    data-provider-id={model.connection.id}
    data-adapter={model.connection.adapter}
  >
    <ResourceRow
      logo={model.logo}
      monogram={model.displayName}
      name={model.displayName}
      chips={
        <>
          <StatusChip label={model.enabledChip.label} tone={model.enabledChip.tone} />
          {model.capabilityChips.map((chip) => (
            <StatusChip key={chip.label} label={chip.label} tone={chip.tone} />
          ))}
          {probe?.result ? (
            <span data-testid="provider-probe-result" data-state="pass">
              <StatusChip label={`连接正常 · ${probe.result.latencyMs} ms`} tone="accent" />
            </span>
          ) : null}
          {probe?.error ? (
            <span data-testid="provider-probe-result" data-state="fail" role="alert">
              <StatusChip label="连接失败" tone="danger" />
              <span>{probe.error}</span>
            </span>
          ) : null}
        </>
      }
      meta={providerMeta(model)}
      actions={
        <>
          <TextKey disabled={!model.connection.enabled || probing} onClick={() => onProbe(model.connection)}>
            测试连接
          </TextKey>
          <TextKey disabled={toggling} onClick={() => onToggle(model.connection)}>
            {model.connection.enabled ? '停用' : '启用'}
          </TextKey>
          <TextKey onClick={() => onEdit(model.connection)}>编辑</TextKey>
        </>
      }
    />
  </div>
)

/** 模型 tab 的展示面板：服务商行列表与默认分配卡，动作回调由页面承接。 */
export const ProvidersPanel: React.FC<ProvidersPanelProps> = ({
  providers,
  probeResults,
  loading,
  error,
  assignments,
  togglingId,
  probingId,
  onRetry,
  onAdd,
  onToggle,
  onProbe,
  onEdit
}) => {
  if (loading) return <StudioLoading label="正在加载连接…" />
  if (error) return <StudioError error={error} onRetry={onRetry} />
  if (providers.length === 0) {
    return (
      <ResourceCard title="服务商">
        <div data-testid="providers-empty" className={styles['providers-empty']!}>
          <p>还没有模型供应商。</p>
          <Button onClick={onAdd}>添加模型供应商</Button>
        </div>
      </ResourceCard>
    )
  }
  return (
    <>
      <ResourceCard title="服务商" count={providers.length}>
        {providers.map((connection) => (
          <ProviderRow
            key={connection.id}
            model={rowModelFor(connection)}
            probing={probingId === connection.id}
            toggling={togglingId === connection.id}
            probe={probeResults[connection.id]}
            onToggle={onToggle}
            onProbe={onProbe}
            onEdit={onEdit}
          />
        ))}
      </ResourceCard>
      <ResourceCard title="默认分配">
        {assignments.map((assignment) => (
          <div key={assignment.label} className={styles.assignmentRow!}>
            <div className={styles.assignmentCopy!}>
              <span className={styles.assignmentName!}>{assignment.label}</span>
              <span className={styles.assignmentDesc!}>{assignment.description}</span>
            </div>
            <div className={styles.selectControl!} title={assignment.value ?? '尚未分配'}>
              <span className={styles.selectValue!}>{assignment.value ?? '尚未分配'}</span>
              <span className={styles.selectChevron!} aria-hidden="true">
                <ChevronDown size={14} strokeWidth={1.5} />
              </span>
            </div>
          </div>
        ))}
      </ResourceCard>
    </>
  )
}
