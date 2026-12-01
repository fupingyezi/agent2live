import React from 'react'
import { Button, Dialog, Field, InlineNotice, Select, Switch, TextField } from '@agent2live/design-system'
import type { Live2DDecomposeProviderConfig, Live2DDecomposeRunProviderMode } from '@agent2live/contracts'
import styles from '../layer-components.module.scss'
import {
  loadSeeThroughServiceSettings,
  saveSeeThroughServiceSettings,
  storeSeeThroughToken,
  type StoredSeeThroughService,
  type StoredSeeThroughServices
} from './service-settings'

export interface LayerMethodInput {
  providerMode: Live2DDecomposeRunProviderMode
  providerConfig?: Live2DDecomposeProviderConfig
  parameters?: {
    resolution?: number
    seed?: number
    split?: boolean
  }
}

export interface LayerMethodDialogProps {
  open: boolean
  busy?: boolean
  error?: string | null
  onCancel: () => void
  onImportPsd: () => void
  onStart: (input: LayerMethodInput) => void
}

type MethodId = 'manual_psd' | Live2DDecomposeRunProviderMode

const RESOLUTION_OPTIONS = ['768', '832', '896', '960', '1024', '1088', '1152', '1216', '1280']

const DEFAULT_RESOLUTION = '1280'

const SEED_MAX = 9_999

const SECRET_MASK = '••••••••'

const MODE_LABELS: Record<Live2DDecomposeRunProviderMode, string> = {
  private_worker: '私有 See-through Worker',
  hf_space: 'Hugging Face Space'
}

const REMOTE_MODES = ['private_worker', 'hf_space'] as const

function randomSeed(): number {
  return Math.floor(Math.random() * (SEED_MAX + 1))
}

function providerConfigOf(service: StoredSeeThroughService): Live2DDecomposeProviderConfig | undefined {
  return service.baseUrl === undefined && service.tokenRef === undefined
    ? undefined
    : {
        ...(service.baseUrl === undefined ? {} : { baseUrl: service.baseUrl }),
        ...(service.tokenRef === undefined ? {} : { tokenRef: service.tokenRef })
      }
}

function addressError(address: string): string | null {
  if (address.length === 0) return null
  try {
    const url = new URL(address)
    if (url.protocol === 'https:') return null
    if (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
      return null
    }
  } catch {
    // Malformed and unsupported addresses share the same user-facing correction.
  }
  return '服务地址需使用 HTTPS 或本机 HTTP'
}

/** 远程分解的服务配置与参数在同一弹窗内编辑并保存，运行只携带地址与钥匙串引用。 */
export const LayerMethodDialog: React.FC<LayerMethodDialogProps> = ({
  open,
  busy = false,
  error = null,
  onCancel,
  onImportPsd,
  onStart
}) => {
  const [method, setMethod] = React.useState<MethodId>('manual_psd')
  const [resolution, setResolution] = React.useState(DEFAULT_RESOLUTION)
  const [seed, setSeed] = React.useState('')
  const [split, setSplit] = React.useState(false)
  const [settings, setSettings] = React.useState<StoredSeeThroughServices>(() =>
    loadSeeThroughServiceSettings()
  )
  const [tokenDrafts, setTokenDrafts] = React.useState<Record<Live2DDecomposeRunProviderMode, string>>({
    private_worker: '',
    hf_space: ''
  })
  const [saving, setSaving] = React.useState(false)
  const [settingsError, setSettingsError] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (open) {
      setSettings(loadSeeThroughServiceSettings())
      setSettingsError(null)
      return
    }
    setMethod('manual_psd')
    setResolution(DEFAULT_RESOLUTION)
    setSeed('')
    setSplit(false)
    setTokenDrafts({ private_worker: '', hf_space: '' })
    setSaving(false)
    setSettingsError(null)
  }, [open])

  const seedInvalid = seed.trim() !== '' && Number(seed) > SEED_MAX
  const remote = method !== 'manual_psd'
  const controlsDisabled = busy || saving
  const remoteMethod = remote ? method : null
  const service = remoteMethod === null ? {} : settings[remoteMethod]
  const hasSavedToken =
    remoteMethod !== null && service.tokenRef !== undefined && tokenDrafts[remoteMethod] === ''
  const showSecretMask = remote && hasSavedToken

  const persistCurrent = async (): Promise<{
    ok: boolean
    providerConfig?: Live2DDecomposeProviderConfig
  }> => {
    if (remoteMethod === null || controlsDisabled) return { ok: false }
    setSaving(true)
    setSettingsError(null)
    try {
      const current = settings[remoteMethod]
      const baseUrl = current.baseUrl?.trim()
      if (baseUrl !== undefined) {
        const invalid = addressError(baseUrl)
        if (invalid !== null) {
          setSettingsError(invalid)
          return { ok: false }
        }
      }
      const token = tokenDrafts[remoteMethod].trim()
      const tokenRef =
        token.length > 0 ? (await storeSeeThroughToken(remoteMethod, token)).secretRef : current.tokenRef
      const nextService: StoredSeeThroughService = {
        ...(baseUrl === undefined || baseUrl.length === 0 ? {} : { baseUrl }),
        ...(tokenRef === undefined ? {} : { tokenRef })
      }
      const nextSettings: StoredSeeThroughServices = {
        ...settings,
        [remoteMethod]: nextService
      }
      saveSeeThroughServiceSettings(nextSettings)
      setSettings(nextSettings)
      setTokenDrafts((currentTokens) => ({ ...currentTokens, [remoteMethod]: '' }))
      const providerConfig = providerConfigOf(nextService)
      return {
        ok: true,
        ...(providerConfig === undefined ? {} : { providerConfig })
      }
    } catch {
      setSettingsError('保存失败')
      return { ok: false }
    } finally {
      setSaving(false)
    }
  }

  const confirm = (): void => {
    if (controlsDisabled) return
    if (method === 'manual_psd') {
      onImportPsd()
      return
    }
    void persistCurrent().then((saved) => {
      if (!saved.ok) return
      onStart({
        providerMode: method,
        ...(saved.providerConfig === undefined ? {} : { providerConfig: saved.providerConfig }),
        ...(method === 'hf_space'
          ? {
              parameters: {
                resolution: Number(resolution),
                seed: seed.trim() === '' ? randomSeed() : Number(seed),
                split
              }
            }
          : {})
      })
    })
  }

  const updateService = (patch: StoredSeeThroughService): void => {
    if (remoteMethod === null) return
    setSettings((current) => ({
      ...current,
      [remoteMethod]: { ...current[remoteMethod], ...patch }
    }))
    setSettingsError(null)
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !controlsDisabled) onCancel()
      }}
      title="生成图层文档"
      description="配置分解服务与参数"
      busy={controlsDisabled}
      footer={
        <>
          <Button variant="quiet" disabled={controlsDisabled} onClick={onCancel}>
            取消
          </Button>
          {remote ? (
            <Button variant="secondary" disabled={controlsDisabled} onClick={() => void persistCurrent()}>
              保存
            </Button>
          ) : null}
          <Button variant="primary" disabled={controlsDisabled || seedInvalid} onClick={confirm}>
            {method === 'manual_psd' ? '选择 PSD 文件' : '开始分解'}
          </Button>
        </>
      }
    >
      <div className={styles.dialogBody}>
        <Field label="分解方式">
          <Select
            aria-label="分解方式"
            value={method}
            disabled={controlsDisabled}
            onValueChange={(value) => {
              setMethod(value as MethodId)
              setSettingsError(null)
            }}
          >
            <option value="manual_psd">导入自己的 PSD</option>
            {REMOTE_MODES.map((mode) => (
              <option key={mode} value={mode}>
                {MODE_LABELS[mode]}
              </option>
            ))}
          </Select>
        </Field>

        {remote ? (
          <>
            <Field label={method === 'hf_space' ? 'Space 地址' : '服务地址'}>
              <TextField
                aria-label={method === 'hf_space' ? 'Space 地址' : '服务地址'}
                value={service.baseUrl ?? ''}
                disabled={controlsDisabled}
                spellCheck={false}
                onValueChange={(baseUrl) => updateService({ baseUrl })}
              />
            </Field>
            <Field label="Token">
              <TextField
                aria-label="Token"
                type="password"
                autoComplete="new-password"
                value={
                  showSecretMask && remoteMethod !== null
                    ? SECRET_MASK
                    : remoteMethod === null
                      ? ''
                      : tokenDrafts[remoteMethod]
                }
                disabled={controlsDisabled}
                onFocus={(event) => {
                  if (showSecretMask) event.currentTarget.select()
                }}
                onClick={(event) => {
                  if (showSecretMask) event.currentTarget.select()
                }}
                onValueChange={(value) => {
                  if (remoteMethod === null) return
                  if (showSecretMask) {
                    setTokenDrafts((current) => ({
                      ...current,
                      [remoteMethod]: value.replaceAll('•', '')
                    }))
                    return
                  }
                  setTokenDrafts((current) => ({ ...current, [remoteMethod]: value }))
                }}
              />
            </Field>
          </>
        ) : null}

        {method === 'hf_space' ? (
          <>
            <Field label="分辨率">
              <Select
                aria-label="分辨率"
                value={resolution}
                disabled={controlsDisabled}
                onValueChange={setResolution}
              >
                {RESOLUTION_OPTIONS.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="种子">
              <div className={styles.row}>
                <TextField
                  aria-label="种子"
                  inputMode="numeric"
                  value={seed}
                  placeholder="留空则每次随机"
                  invalid={seedInvalid}
                  onValueChange={(value) => setSeed(value.replace(/[^0-9]/g, ''))}
                />
                <Button variant="secondary" size="sm" onClick={() => setSeed('')}>
                  随机
                </Button>
              </div>
            </Field>
            <Field label="拆分手臂、眼睛和耳朵的左右层">
              <Switch
                aria-label="拆分手臂、眼睛和耳朵的左右层"
                checked={split}
                disabled={controlsDisabled}
                onCheckedChange={setSplit}
              />
            </Field>
          </>
        ) : null}

        {(settingsError ?? error) ? (
          <InlineNotice tone="danger">{settingsError ?? error}</InlineNotice>
        ) : null}
      </div>
    </Dialog>
  )
}
