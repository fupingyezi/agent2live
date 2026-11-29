import React from 'react'
import { Button, Dialog, Field, InlineNotice, Select, Switch } from '@agent2live/design-system'
import type { ProviderConnectionDto } from '@studio/api'
import styles from './preparation-components.module.scss'

export interface VisionModelOption {
  connectionId: string
  connectionLabel: string
  modelId: string
  modelLabel: string
  host: string
}

export interface VisionConsentInput {
  connectionId: string
  modelId: string
  consentToken: string
}

export interface VisionConsentDialogProps {
  open: boolean
  providers: ProviderConnectionDto[]
  imageCount: number
  busy?: boolean
  error?: string | null
  onCancel: () => void
  onConfirm: (input: VisionConsentInput) => void
}

function visionModelsOf(providers: ProviderConnectionDto[]): VisionModelOption[] {
  const options: VisionModelOption[] = []
  for (const provider of providers) {
    if (!provider.enabled) continue
    for (const model of provider.models) {
      if (model.kind !== 'chat' || model.capabilities.chat?.supportsVision !== true) continue
      options.push({
        connectionId: provider.id,
        connectionLabel: provider.label,
        modelId: model.id,
        modelLabel: model.name ?? model.id,
        host: provider.baseUrl ?? '本机服务'
      })
    }
  }
  return options
}

function optionKey(option: VisionModelOption): string {
  return `${option.connectionId}::${option.modelId}`
}

function consentTokenFor(option: VisionModelOption): string {
  return `live2d-vision-consent:${option.connectionId}:${option.modelId}:${Date.now()}:${Math.random()
    .toString(36)
    .slice(2)}`
}

export const VisionConsentDialog: React.FC<VisionConsentDialogProps> = ({
  open,
  providers,
  imageCount,
  busy = false,
  error = null,
  onCancel,
  onConfirm
}) => {
  const options = visionModelsOf(providers)
  const [selectedKey, setSelectedKey] = React.useState<string | null>(null)
  const [consented, setConsented] = React.useState(false)
  const selected = options.find((option) => optionKey(option) === selectedKey) ?? options[0] ?? null

  React.useEffect(() => {
    if (!open) {
      setConsented(false)
      setSelectedKey(null)
    }
  }, [open])

  const confirm = (): void => {
    if (!selected || !consented || busy) return
    onConfirm({
      connectionId: selected.connectionId,
      modelId: selected.modelId,
      consentToken: consentTokenFor(selected)
    })
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onCancel()
      }}
      title="视觉审计需要发送图像"
      description="确定性检查不联网；视觉审计会把主体图像发送给下方选定的模型服务。"
      busy={busy}
      footer={
        <>
          <Button variant="quiet" disabled={busy} onClick={onCancel}>
            取消
          </Button>
          <Button variant="primary" disabled={busy || !selected || !consented} onClick={confirm}>
            同意并开始视觉审计
          </Button>
        </>
      }
    >
      <div className={styles.dialogBody}>
        {error ? <InlineNotice tone="danger">{error}</InlineNotice> : null}
        {options.length === 0 ? (
          <InlineNotice tone="warning">
            没有启用的视觉模型。请先在设置中连接支持视觉的对话模型，或改用脚本审计。
          </InlineNotice>
        ) : (
          <Field label="视觉模型">
            <Select
              value={selected ? optionKey(selected) : ''}
              disabled={busy}
              onValueChange={(value) => setSelectedKey(value)}
            >
              {options.map((option) => (
                <option key={optionKey(option)} value={optionKey(option)}>
                  {option.connectionLabel} · {option.modelLabel}
                </option>
              ))}
            </Select>
          </Field>
        )}

        <dl className={styles.metaList}>
          <div>
            <dt>服务</dt>
            <dd>{selected?.connectionLabel ?? '不可用'}</dd>
          </div>
          <div>
            <dt>模型</dt>
            <dd>{selected?.modelLabel ?? '不可用'}</dd>
          </div>
          <div>
            <dt>主机</dt>
            <dd>{selected?.host ?? '不可用'}</dd>
          </div>
          <div>
            <dt>图像数量</dt>
            <dd>{imageCount} 张主体图</dd>
          </div>
        </dl>

        <p className={styles.muted}>
          图像会离开本机，仅用于本次适用性审计，不写入提示词或版本记录。取消或关闭本对话框不会发送任何请求。
        </p>

        <div className={styles.consentRow}>
          <Switch
            checked={consented}
            disabled={busy || options.length === 0}
            aria-label="同意发送图像进行视觉审计"
            onCheckedChange={setConsented}
          />
          <span>我理解并同意把上述图像发送给所选模型服务。</span>
        </div>
      </div>
    </Dialog>
  )
}
