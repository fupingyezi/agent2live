import React from 'react'
import type { ProviderConnectionDto, ProviderProbeDto } from '@studio/api'
import { StudioError, StudioLoading } from '@studio/components'
import { Button } from '@agent2live/ui-kit'
import { connectionDisplayName, presetIdForConnection } from '@studio/providers'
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

export interface ProvidersPanelProps {
  providers: ProviderConnectionDto[]
  probeResults: Record<string, ProviderProbeState>
  loading: boolean
  error: unknown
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

interface ProviderRowModel {
  connection: ProviderConnectionDto
  displayName: string
  logo: string | undefined
  enabledChip: ProviderChip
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
  const presetId = presetIdForConnection(connection)
  return {
    connection,
    displayName: connectionDisplayName(connection),
    logo: presetId ? PROVIDER_LOGOS[presetId] : undefined,
    enabledChip: connection.enabled
      ? { label: '已启用', tone: 'accent' }
      : { label: '已停用', tone: 'neutral' }
  }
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
      avatarLabel={model.displayName}
      name={model.displayName}
      chips={
        <>
          <StatusChip label={model.enabledChip.label} tone={model.enabledChip.tone} />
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

/** 模型 tab 的展示面板：服务商行列表，动作回调由页面承接。 */
export const ProvidersPanel: React.FC<ProvidersPanelProps> = ({
  providers,
  probeResults,
  loading,
  error,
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
    <ResourceCard title="服务商">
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
  )
}
