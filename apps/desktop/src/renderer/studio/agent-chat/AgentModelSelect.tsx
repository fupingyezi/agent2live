import React from 'react'
import { Button, Select } from '@agent2live/ui-kit'
import type { ProviderConnectionDto } from '@studio/api'
import { connectionDisplayName, connectionModels } from '@studio/providers'
import type { AgentModelSelection } from './useAgentSessions'

export interface AgentModelSelectProps {
  providers: readonly ProviderConnectionDto[]
  value: AgentModelSelection | null
  disabled?: boolean
  onValueChange(value: AgentModelSelection | null): void
  onManage?(): void
}

interface ModelSelectGroup {
  id: string
  label: string
  options: ModelSelectOption[]
}

interface ModelSelectOption {
  value: string
  label: string
  disabled?: boolean
  reason?: string
}

const UNAVAILABLE_PREFIX = 'unavailable:'

function encodeSelection(selection: AgentModelSelection): string {
  return JSON.stringify([selection.connectionId, selection.modelId])
}

function decodeSelection(value: string): AgentModelSelection | null {
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed) || parsed.length !== 2) return null
    const [connectionId, modelId] = parsed
    return typeof connectionId === 'string' && typeof modelId === 'string' ? { connectionId, modelId } : null
  } catch {
    return null
  }
}

function modelLabel(model: { name?: string | null; id: string }): string {
  return model.name ?? model.id
}

/** 模型项只用连接内模型 id；停用或删除的连接不会出现在可选分组里。 */
export const AgentModelSelect: React.FC<AgentModelSelectProps> = ({
  providers,
  value,
  disabled = false,
  onValueChange,
  onManage
}) => {
  const groups = React.useMemo<ModelSelectGroup[]>(
    () =>
      providers
        .filter((provider) => provider.enabled)
        .flatMap((provider) => {
          const models = connectionModels(provider, 'chat')
          if (models.length === 0) return []
          return [
            {
              id: provider.id,
              label: connectionDisplayName(provider),
              options: models.map((model) => {
                const supportsVision = model.capabilities.chat?.supportsVision === true
                return {
                  value: encodeSelection({ connectionId: provider.id, modelId: model.id }),
                  label: modelLabel(model),
                  ...(supportsVision ? {} : { disabled: true, reason: '模型不支持读图' })
                }
              })
            }
          ]
        }),
    [providers]
  )
  const options = groups.flatMap((group) => group.options)
  const encoded = value === null ? '' : encodeSelection(value)
  const matched = options.some((option) => option.value === encoded)
  const unavailable: ModelSelectOption[] =
    value === null || matched
      ? []
      : [
          {
            value: `${UNAVAILABLE_PREFIX}${encoded}`,
            label: `${value.modelId}（不可用）`,
            disabled: true
          }
        ]
  const hasOptions = options.length > 0
  const empty = !hasOptions && unavailable.length === 0
  const currentValue = matched ? encoded : (unavailable[0]?.value ?? '')

  return (
    <Select
      aria-label="对话模型"
      value={currentValue}
      size="sm"
      tone="accent"
      placement="top"
      menuWidth="content"
      menuMaxHeight={320}
      disabled={disabled || empty}
      menuHeader={<span>对话模型</span>}
      {...(onManage === undefined
        ? {}
        : {
            menuFooter: (
              <Button type="button" size="sm" variant="quiet" onClick={onManage}>
                模型设置
              </Button>
            )
          })}
      onValueChange={(next) => {
        const selection = decodeSelection(next)
        if (selection !== null) onValueChange(selection)
      }}
    >
      {empty ? <option value="">未配置视觉模型</option> : null}
      {unavailable.map((option) => (
        <option key={option.value} value={option.value} disabled data-reason={option.reason}>
          {option.label}
        </option>
      ))}
      {groups.map((group) => (
        <optgroup key={group.id} label={group.label}>
          {group.options.map((option) => (
            <option
              key={option.value}
              value={option.value}
              disabled={option.disabled}
              data-reason={option.reason}
            >
              {option.label}
            </option>
          ))}
        </optgroup>
      ))}
    </Select>
  )
}
