import React from 'react'
import { Button, Dialog, Field, InlineNotice, Select, Switch } from '@agent2live/design-system'
import type { Live2DDecomposeRunProviderMode } from '@agent2live/contracts'
import type { ProviderConnectionDto } from '@studio/api'
import styles from './preparation-components.module.scss'

export interface SeeThroughConsentInput {
  providerMode: Live2DDecomposeRunProviderMode
  consentHash?: string
}

export interface SeeThroughConsentDialogProps {
  open: boolean
  providers: ProviderConnectionDto[]
  /** 部署实际配置的模式；null 表示尚未加载，按全部模式展示。 */
  availableModes?: Array<Live2DDecomposeRunProviderMode> | null
  busy?: boolean
  error?: string | null
  onCancel: () => void
  onConfirm: (input: SeeThroughConsentInput) => void
}

interface ProviderModeOption {
  id: Live2DDecomposeRunProviderMode
  label: string
  description: string
}

const PROVIDER_MODES: ProviderModeOption[] = [
  {
    id: 'private_worker',
    label: '私有 Worker',
    description: '发送到服务端配置的私有 GPU worker；地址与凭据只来自宿主环境。'
  },
  {
    id: 'hf_space',
    label: 'Hugging Face Space',
    description: '发送到第三方托管的分解 Space；图像会经第三方基础设施处理。'
  }
]

/** 授权 hash 只需要一次性且不可预测，由随机字节表达本次显式同意。 */
export function newSeeThroughConsentHash(): string {
  const bytes = new Uint8Array(32)
  const cryptoApi = globalThis.crypto
  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes)
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256)
    }
  }
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

export const SeeThroughConsentDialog: React.FC<SeeThroughConsentDialogProps> = ({
  open,
  providers,
  availableModes = null,
  busy = false,
  error = null,
  onCancel,
  onConfirm
}) => {
  const modes = React.useMemo(
    () =>
      availableModes === null
        ? PROVIDER_MODES
        : PROVIDER_MODES.filter((option) => availableModes.includes(option.id)),
    [availableModes]
  )
  const [providerMode, setProviderMode] = React.useState<Live2DDecomposeRunProviderMode>(
    modes[0]?.id ?? 'private_worker'
  )
  const [consented, setConsented] = React.useState(false)
  const enabledProviders = providers.filter((provider) => provider.enabled).length
  const selected = modes.find((option) => option.id === providerMode) ?? modes[0] ?? null
  const modeAvailable = selected !== null

  React.useEffect(() => {
    if (!open) {
      setConsented(false)
      setProviderMode(modes[0]?.id ?? 'private_worker')
      return
    }
    if (!modes.some((option) => option.id === providerMode)) {
      setProviderMode(modes[0]?.id ?? 'private_worker')
    }
  }, [modes, open, providerMode])

  const confirm = (): void => {
    if (busy || !consented || !modeAvailable) return
    onConfirm({
      providerMode,
      ...(providerMode === 'hf_space' ? { consentHash: newSeeThroughConsentHash() } : {})
    })
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onCancel()
      }}
      title="See-through 分解需要发送分层用立绘"
      description="分解服务独立于对话与图像 Provider；运行只产生图层候选，接受前不会改写图层文档。"
      busy={busy}
      footer={
        <>
          <Button variant="quiet" disabled={busy} onClick={onCancel}>
            取消
          </Button>
          <Button variant="primary" disabled={busy || !consented || !modeAvailable} onClick={confirm}>
            同意并开始分解
          </Button>
        </>
      }
    >
      <div className={styles.dialogBody}>
        {error ? <InlineNotice tone="danger">{error}</InlineNotice> : null}

        <Field label="分解服务">
          <Select
            value={modeAvailable ? providerMode : ''}
            disabled={busy || !modeAvailable}
            onValueChange={(value) => setProviderMode(value as Live2DDecomposeRunProviderMode)}
          >
            {modes.length === 0 ? <option value="">没有已配置的分解服务</option> : null}
            {modes.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </Select>
        </Field>

        <dl className={styles.metaList}>
          <div>
            <dt>服务模式</dt>
            <dd>{selected?.label ?? '未配置'}</dd>
          </div>
          <div>
            <dt>输入</dt>
            <dd>当前接受的分层用立绘（1 张）</dd>
          </div>
          <div>
            <dt>已连接 Provider</dt>
            <dd>{enabledProviders} 个，不参与分解</dd>
          </div>
        </dl>

        {selected === null ? (
          <InlineNotice tone="warning">当前部署没有配置可用的分解服务；可以先导入已有 PSD。</InlineNotice>
        ) : (
          <p className={styles.muted}>{selected.description}</p>
        )}

        {providerMode === 'hf_space' ? (
          <InlineNotice tone="warning">
            Hugging Face Space 是第三方托管服务；本次上传授权会随运行记录保存。
          </InlineNotice>
        ) : null}

        <p className={styles.muted}>
          取消或关闭本对话框不会发送任何请求；运行失败只影响本次候选，不改变图层文档。
        </p>

        <div className={styles.consentRow}>
          <Switch
            checked={consented}
            disabled={busy}
            aria-label="同意发送分层用立绘进行 See-through 分解"
            onCheckedChange={setConsented}
          />
          <span>我理解并同意把当前分层用立绘发送给所选分解服务。</span>
        </div>
      </div>
    </Dialog>
  )
}
