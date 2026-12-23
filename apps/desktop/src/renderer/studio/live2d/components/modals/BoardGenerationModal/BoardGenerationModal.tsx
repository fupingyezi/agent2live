import React from 'react'
import { Link } from 'react-router-dom'
import type { ProviderConnectionDto } from '@studio/api'
import { ApiError } from '@studio/api'
import { connectionDisplayName, connectionModels, modelOptionLabel } from '@studio/providers'
import { Button, Modal, EmptyState, Field, InlineNotice, Select } from '@agent2live/ui-kit'
import type { BoardExpressionRetryAction } from '@agent2live/contracts'
import { startLive2DBoardGeneration } from '../../../api/mutations'
import styles from './BoardGenerationModal.module.scss'

export interface BoardGenerationModalProps {
  open: boolean
  documentId: string
  boardPromptHash: string | null
  plannedImages: number
  expressionRetry?: { mainHash: string; actions: BoardExpressionRetryAction[] } | null
  providers: ProviderConnectionDto[]
  providersLoading: boolean
  providersError: string | null
  onClose(): void
  onStarted(agentRunId: string): void
}

const PORTRAIT_SIZE_PREFERENCE = ['1584x2816', '1024x1792', '1024x1536', '1344x1792']

function greatestCommonDivisor(left: number, right: number): number {
  let a = left
  let b = right
  while (b !== 0) {
    const remainder = a % b
    a = b
    b = remainder
  }
  return a
}

function boardSizeLabel(value: string): string {
  if (/^(1K|1\.5K|2K|3K|4K)$/.test(value)) return `${value}（自动比例）`
  const match = /^(\d+)x(\d+)$/.exec(value)
  if (!match) return value
  const width = Number(match[1])
  const height = Number(match[2])
  const divisor = greatestCommonDivisor(width, height)
  return `${value}（${width / divisor}:${height / divisor}）`
}

/** 角色板默认取竖版尺寸，避免模型按方形画布生成不适合分层的构图。 */
function defaultBoardSize(sizes: readonly string[]): string {
  const preferred = PORTRAIT_SIZE_PREFERENCE.find((size) => sizes.includes(size))
  if (preferred !== undefined) return preferred
  const portrait = sizes.find((size) => {
    const match = /^(\d{2,5})x(\d{2,5})$/.exec(size)
    return match !== null && Number(match[2]) > Number(match[1])
  })
  return portrait ?? sizes[0] ?? ''
}

export const BoardGenerationModal: React.FC<BoardGenerationModalProps> = ({
  open,
  documentId,
  boardPromptHash,
  plannedImages,
  expressionRetry = null,
  providers,
  providersLoading,
  providersError,
  onClose,
  onStarted
}) => {
  const imageProviders = React.useMemo(
    () => providers.filter((provider) => provider.enabled && connectionModels(provider, 'image').length > 0),
    [providers]
  )
  const [providerId, setProviderId] = React.useState('')
  const [modelId, setModelId] = React.useState('')
  const [size, setSize] = React.useState('')
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const selectedProvider =
    imageProviders.find((provider) => provider.id === providerId) ?? imageProviders[0] ?? null
  const imageModels = React.useMemo(
    () => (selectedProvider ? connectionModels(selectedProvider, 'image') : []),
    [selectedProvider]
  )
  const selectedModel = imageModels.find((model) => model.id === modelId) ?? imageModels[0] ?? null
  const sizes = selectedModel?.capabilities.image?.sizes ?? []

  React.useEffect(() => {
    if (!open) return
    setError(null)
    const nextProvider = imageProviders[0] ?? null
    const nextModels = nextProvider ? connectionModels(nextProvider, 'image') : []
    const nextModel = nextModels.find((model) => model.id === nextProvider?.model) ?? nextModels[0] ?? null
    setProviderId(nextProvider?.id ?? '')
    setModelId(nextModel?.id ?? '')
    setSize(defaultBoardSize(nextModel?.capabilities.image?.sizes ?? []))
  }, [open, providersLoading])

  React.useEffect(() => {
    if (!selectedProvider) return
    if (!imageModels.some((model) => model.id === modelId)) {
      setModelId(
        imageModels.find((model) => model.id === selectedProvider.model)?.id ?? imageModels[0]?.id ?? ''
      )
    }
  }, [selectedProvider?.id, imageModels, modelId])

  React.useEffect(() => {
    if (sizes.length > 0 && !sizes.includes(size)) setSize(defaultBoardSize(sizes))
  }, [sizes, size])

  const canSubmit =
    open &&
    !submitting &&
    documentId.length > 0 &&
    boardPromptHash !== null &&
    selectedProvider !== null &&
    selectedModel !== null &&
    size.length > 0

  const submit = async (): Promise<void> => {
    if (!canSubmit || boardPromptHash === null || selectedProvider === null || selectedModel === null) {
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const started = await startLive2DBoardGeneration(documentId, {
        boardPromptHash,
        model: { connectionId: selectedProvider.id, modelId: selectedModel.id },
        size,
        ...(expressionRetry === null ? {} : { expressionRetry })
      })
      onStarted(started.agentRunId)
      onClose()
    } catch (reason) {
      setError(
        reason instanceof ApiError
          ? reason.message
          : reason instanceof Error
            ? reason.message
            : String(reason)
      )
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next && !submitting) onClose()
      }}
      title={expressionRetry === null ? '生成角色板' : '重试未完成表情'}
      description={
        expressionRetry === null
          ? '选择图像模型与尺寸，生成角色板主视图与参考图'
          : '选择图像模型，仅重新生成未完成的表情参考图'
      }
      busy={submitting}
      className={styles.modal ?? ''}
      footer={
        <>
          <span className={styles.footerSpacer} />
          <Button variant="quiet" disabled={submitting} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            busy={submitting}
            busyLabel="提交生成…"
            disabled={!canSubmit}
            onClick={() => void submit()}
          >
            {expressionRetry === null ? '开始生成' : '开始重试'}
          </Button>
        </>
      }
    >
      {providersLoading ? (
        <EmptyState title="正在加载图像模型" description="正在读取已启用的模型连接。" />
      ) : providersError !== null ? (
        <div>
          <InlineNotice tone="danger">{providersError}</InlineNotice>
        </div>
      ) : imageProviders.length === 0 ? (
        <EmptyState
          title="没有可用的图像模型"
          description="在设置中保存包含生图模型的连接。"
          action={
            <Button asChild variant="secondary">
              <Link to="/agents?tab=models">去设置</Link>
            </Button>
          }
        />
      ) : (
        <div className={styles.stack}>
          <Field label="供应商">
            <Select value={selectedProvider?.id ?? ''} onValueChange={setProviderId}>
              {imageProviders.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {connectionDisplayName(provider)}
                </option>
              ))}
            </Select>
          </Field>

          <Field label="图片模型">
            <Select value={selectedModel?.id ?? ''} onValueChange={setModelId}>
              {imageModels.map((model) => (
                <option key={model.id} value={model.id}>
                  {modelOptionLabel(model)}
                </option>
              ))}
            </Select>
          </Field>

          <Field label="尺寸" description="使用模型支持的竖版尺寸；2K/4K 由模型决定宽高比。">
            <Select value={size} onValueChange={setSize}>
              {sizes.map((value) => (
                <option key={value} value={value}>
                  {boardSizeLabel(value)}
                </option>
              ))}
            </Select>
          </Field>

          <p className={styles.note}>
            {expressionRetry === null
              ? `本次计划生成 ${String(plannedImages)} 张图片（主视图与参考图），会调用外部生图服务，可能产生费用。`
              : `本次仅重新生成 ${String(expressionRetry.actions.length)} 个未完成表情，不重新生成主图，会调用外部生图服务，可能产生费用。`}
          </p>

          {error !== null ? (
            <div>
              <InlineNotice tone="danger">{error}</InlineNotice>
            </div>
          ) : null}
        </div>
      )}
    </Modal>
  )
}
