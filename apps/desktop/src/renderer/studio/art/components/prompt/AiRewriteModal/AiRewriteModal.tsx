import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { isTerminalRunStatus } from '@agent2live/contracts'
import type { PromptDraftDto, PromptOperation, PromptWorkspaceDto, ProviderConnectionDto } from '@studio/api'
import {
  acceptPromptSuggestion,
  getPromptSuggestionByAgentRun,
  queryKeys,
  rejectPromptSuggestion,
  requestPromptSuggestionFromDraft,
  requestPromptSuggestionFromVersion
} from '@studio/api'
import type { PromptSpecV2 } from '@studio/api'
import { connectionDisplayName, connectionModels, modelOptionLabel, preferredModel } from '@studio/providers'
import {
  Button,
  Modal,
  EmptyState,
  Field,
  InlineNotice,
  ProgressBar,
  Select,
  StatusPill,
  TextField
} from '@agent2live/ui-kit'
import { blockLabelById } from '../../../prompt-diagnostics'
import { runStreamHint } from '@studio/agent-run'
import { suggestionProgressSteps, type SuggestionStepStates } from '../../../ai-progress'
import styles from './AiRewriteModal.module.scss'
import { useWorkbenchAgentRun } from '../../../hooks'
import { SuggestionSources } from './SuggestionSources'

type SuggestJob = { kind: 'suggest'; runId: string }

export interface AiRewriteModalProps {
  open: boolean
  projectId: string
  workspace: PromptWorkspaceDto
  spec: PromptSpecV2 | null
  draftRowVersion: number | null
  providers: ProviderConnectionDto[]
  providersLoading: boolean
  providersError: string | null
  initialIntent: string
  autoStart: boolean
  initialJob: SuggestJob | null
  onPrepare(): Promise<void>
  onClose(): void
  onDraftUpdated(draft: PromptDraftDto): void
  onJobStarted(job: SuggestJob): void
  onJobResolved(): void
}

interface OperationRowProps {
  operation: PromptOperation
  spec: PromptSpecV2 | null
  selected: boolean
  disabled: boolean
  onToggle(): void
}

interface RewriteProgressCardProps {
  progress: number | null
  hint: string | null
  stepLabels: string[]
  steps: SuggestionStepStates
}

const RewriteProgressCard: React.FC<RewriteProgressCardProps> = ({ progress, hint, stepLabels, steps }) => (
  <section className={styles['wb3-ai-progress']!} data-testid="wb3-ai-progress">
    <div className={styles['wb3-ai-progress-head']!}>
      <span>正在生成建议</span>
      {progress !== null ? <span>{Math.round(Math.min(100, progress))}%</span> : null}
    </div>
    <ProgressBar label="AI 改写进度" {...(progress === null ? {} : { value: progress })} />
    <ol className={styles['wb3-ai-steps']!}>
      {stepLabels.map((label, index) => {
        const state = steps[index] ?? 'waiting'
        return (
          <li key={label} data-state={state}>
            <span className={styles['wb3-ai-step-dot']!} aria-hidden="true" />
            <span>{label}</span>
            <span className={styles['wb3-ai-step-state']!}>
              {state === 'done' ? '完成' : state === 'active' ? '进行中' : '等待'}
            </span>
          </li>
        )
      })}
    </ol>
    {hint === null ? null : <p className={styles['wb3-ai-progress-hint']!}>{hint}</p>}
  </section>
)

const OperationRow: React.FC<OperationRowProps> = ({ operation, spec, selected, disabled, onToggle }) => {
  const blockLabel = (blockId: string): string => (spec ? blockLabelById(blockId, spec) : blockId)
  const body = (() => {
    if (operation.op === 'replace') {
      return (
        <>
          <div className={`${styles['wb3-ai-diff']!} ${styles['wb3-ai-diff-before']!}`}>
            <del>{operation.before}</del>
          </div>
          <div className={`${styles['wb3-ai-diff']!} ${styles['wb3-ai-diff-after']!}`}>
            <ins>{operation.after}</ins>
          </div>
          {operation.reason ? <p className={styles['wb3-ai-reason']!}>{operation.reason}</p> : null}
        </>
      )
    }
    if (operation.op === 'setWeight') {
      return (
        <p className={styles['wb3-ai-weight']!}>
          {operation.before} → {operation.after}
          {operation.reason ? <span> · {operation.reason}</span> : null}
        </p>
      )
    }
    if (operation.op === 'add') {
      return (
        <div className={`${styles['wb3-ai-diff']!} ${styles['wb3-ai-diff-after']!}`}>
          <ins>{operation.block.text}</ins>
        </div>
      )
    }
    return (
      <div className={`${styles['wb3-ai-diff']!} ${styles['wb3-ai-diff-before']!}`}>
        <del>{operation.before}</del>
      </div>
    )
  })()

  const heading =
    operation.op === 'add'
      ? `新增 ${operation.block.label}`
      : operation.op === 'remove'
        ? `删除 ${blockLabel(operation.blockId)}`
        : `${operation.op === 'replace' ? '改写' : '调权重'} ${blockLabel(operation.blockId)}`

  return (
    <article
      className={styles['wb3-ai-operation']!}
      data-testid="wb3-ai-operation"
      data-state={selected ? 'selected' : 'default'}
    >
      <header className={styles['wb3-ai-operation-head']!}>
        <strong>{heading}</strong>
        <span className={styles['wb3-ai-kind']!}>
          {operation.op === 'replace'
            ? '改写'
            : operation.op === 'setWeight'
              ? '调权重'
              : operation.op === 'add'
                ? '新增'
                : '删除'}
        </span>
        <Button variant={selected ? 'secondary' : 'quiet'} size="sm" disabled={disabled} onClick={onToggle}>
          {selected ? '撤销' : '接收'}
        </Button>
      </header>
      {body}
    </article>
  )
}

export const AiRewriteModal: React.FC<AiRewriteModalProps> = ({
  open,
  projectId,
  workspace,
  spec,
  draftRowVersion,
  providers,
  providersLoading,
  providersError,
  initialIntent,
  autoStart,
  initialJob,
  onPrepare,
  onClose,
  onDraftUpdated,
  onJobStarted,
  onJobResolved
}) => {
  const queryClient = useQueryClient()
  const chatProviders = useMemo(
    () => providers.filter((provider) => provider.enabled && connectionModels(provider, 'chat').length > 0),
    [providers]
  )
  const [intent, setIntent] = useState(initialIntent)
  const [providerId, setProviderId] = useState(chatProviders[0]?.id ?? '')
  const [modelId, setModelId] = useState('')
  const [activeJob, setActiveJob] = useState<SuggestJob | null>(initialJob)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [localError, setLocalError] = useState<string | null>(null)
  const startedRef = useRef(false)
  const selectedProvider = chatProviders.find((provider) => provider.id === providerId)
  const chatModels = useMemo(
    () => (selectedProvider ? connectionModels(selectedProvider, 'chat') : []),
    [selectedProvider]
  )

  useEffect(() => {
    if (!open) return
    setIntent(initialIntent)
    setSelected(new Set())
    setLocalError(null)
  }, [open])

  useEffect(() => {
    if (!open) return
    setActiveJob(initialJob)
  }, [open, initialJob?.runId])

  useEffect(() => {
    if (!chatProviders.some((provider) => provider.id === providerId)) {
      setProviderId(chatProviders[0]?.id ?? '')
    }
  }, [chatProviders, providerId])

  useEffect(() => {
    if (!chatModels.some((model) => model.id === modelId)) {
      setModelId(preferredModel(selectedProvider, 'chat')?.id ?? '')
    }
  }, [chatModels, modelId, selectedProvider?.defaultModelId])

  const { run, events, progress: runProgress, streamStatus } = useWorkbenchAgentRun(activeJob?.runId)
  const terminal = run ? isTerminalRunStatus(run.status) : false
  const failed = run?.status === 'failed' || run?.status === 'cancelled' || run?.status === 'unknown_outcome'
  const suggestionId = run?.status === 'completed' ? run.id : null
  const suggestionQuery = useQuery({
    queryKey: queryKeys.suggestion(projectId, suggestionId ?? 'none'),
    queryFn: ({ signal }) => getPromptSuggestionByAgentRun(suggestionId!, signal),
    enabled: Boolean(suggestionId)
  })
  const suggestion = suggestionQuery.data ?? null

  useEffect(() => {
    if (!suggestion || suggestion.status !== 'proposed') return
    setSelected(new Set(suggestion.operations.map((_, index) => index)))
  }, [suggestion?.id, suggestion?.status])

  const startMutation = useMutation({
    mutationFn: async () => {
      if (!providerId) throw new Error('请选择聊天模型连接。')
      if (!modelId) throw new Error('请选择聊天模型。')
      if (intent.trim().length === 0) throw new Error('请描述希望修改的地方。')
      await onPrepare()
      if (workspace.activeDraft) {
        return requestPromptSuggestionFromDraft(projectId, workspace.activeDraft.id, {
          providerConnectionId: providerId,
          modelId,
          intent: intent.trim()
        })
      }
      if (workspace.activePromptVersion) {
        return requestPromptSuggestionFromVersion(projectId, workspace.activePromptVersion.id, {
          providerConnectionId: providerId,
          modelId,
          intent: intent.trim()
        })
      }
      throw new Error('当前没有可用的提示词版本。')
    },
    onMutate: () => {
      setLocalError(null)
      setSelected(new Set())
    },
    onSuccess: (created) => {
      const next = { kind: 'suggest' as const, runId: created.runId }
      setActiveJob(next)
      onJobStarted(next)
    },
    onError: (error) => setLocalError(error instanceof Error ? error.message : String(error))
  })

  useEffect(() => {
    if (!open) {
      startedRef.current = false
      return
    }
    if (!autoStart || startedRef.current) return
    if (providersLoading || providersError) return
    if (chatProviders.length === 0) {
      startedRef.current = true
      return
    }
    if (!providerId || !chatProviders.some((provider) => provider.id === providerId)) return
    if (!modelId || !chatModels.some((model) => model.id === modelId)) return
    if (intent !== initialIntent || intent.trim().length === 0) return
    if (startMutation.isPending) return
    startedRef.current = true
    startMutation.mutate()
  }, [
    open,
    autoStart,
    initialJob?.runId,
    intent,
    initialIntent,
    providersLoading,
    providersError,
    chatProviders,
    providerId,
    chatModels,
    modelId
  ])

  const applyMutation = useMutation({
    mutationFn: async () => {
      if (!suggestion) throw new Error('建议还没有加载完成。')
      const allSelected = selected.size === suggestion.operations.length
      return acceptPromptSuggestion(
        suggestion.id,
        draftRowVersion,
        allSelected ? undefined : [...selected].sort((left, right) => left - right)
      )
    },
    onSuccess: (result) => {
      onDraftUpdated(result.draft)
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspace(projectId) })
      onJobResolved()
      onClose()
    },
    onError: (error) => setLocalError(error instanceof Error ? error.message : String(error))
  })

  const rejectMutation = useMutation({
    mutationFn: async () => {
      if (!suggestion) throw new Error('建议还没有加载完成。')
      return rejectPromptSuggestion(suggestion.id)
    },
    onSuccess: () => {
      onJobResolved()
      onClose()
    },
    onError: (error) => setLocalError(error instanceof Error ? error.message : String(error))
  })

  const retry = (): void => {
    setActiveJob(null)
    onJobResolved()
    startMutation.mutate()
  }

  const close = (): void => {
    onJobResolved()
    onClose()
  }

  const progress = terminal ? 100 : runProgress
  const hint = runStreamHint(streamStatus)
  const steps = suggestionProgressSteps(events, terminal)
  const noResult = run?.status === 'completed' && suggestionQuery.isError
  const needsRetry = failed || noResult
  const jobRunning = activeJob !== null && !terminal && !failed
  const canStart =
    chatProviders.length > 0 &&
    modelId !== '' &&
    intent.trim().length > 0 &&
    !startMutation.isPending &&
    !providersLoading &&
    !providersError &&
    !jobRunning
  const proposalReady = suggestion?.status === 'proposed'
  const disabledRows = !proposalReady || applyMutation.isPending
  const blockCount = spec ? spec.blocks.length + spec.negativeBlocks.length : 0
  const referenceCount = spec?.materialRefs.length ?? 0
  const stepLabels = [`读 ${blockCount} 个块`, `读 ${referenceCount} 张参考图`, '生成改动建议']

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) close()
      }}
      title="AI 改写"
      busy={startMutation.isPending || applyMutation.isPending}
      className={styles['wb3-ai-modal']!}
      footer={
        <>
          {suggestion && proposalReady ? (
            <>
              <Button
                variant="quiet"
                disabled={rejectMutation.isPending || applyMutation.isPending}
                onClick={() => rejectMutation.mutate()}
              >
                全部拒绝
              </Button>
              <span className={styles['wb3-modal-spacer']!} />
              <Button variant="quiet" disabled={applyMutation.isPending} onClick={close}>
                关闭
              </Button>
              <Button
                variant="primary"
                busy={applyMutation.isPending}
                busyLabel="应用中…"
                disabled={selected.size === 0}
                onClick={() => applyMutation.mutate()}
              >
                应用已选 {selected.size} 条
              </Button>
            </>
          ) : (
            <>
              <span className={styles['wb3-modal-spacer']!} />
              <Button variant="quiet" disabled={startMutation.isPending} onClick={close}>
                关闭
              </Button>
              <Button
                variant="primary"
                busy={startMutation.isPending}
                busyLabel="提交任务…"
                disabled={!canStart}
                onClick={needsRetry ? retry : () => startMutation.mutate()}
              >
                {jobRunning ? '生成中…' : needsRetry ? '重试' : '生成建议'}
              </Button>
            </>
          )}
        </>
      }
    >
      <div className={styles['wb3-modal-stack']!}>
        {providersError ? (
          <InlineNotice tone="danger">{providersError}</InlineNotice>
        ) : providersLoading ? (
          <InlineNotice tone="info">正在加载模型连接…</InlineNotice>
        ) : chatProviders.length === 0 ? (
          <EmptyState title="没有可用的聊天模型" description="在设置中添加并启用一个聊天连接。" />
        ) : (
          <div className={styles['wb3-ai-form']!}>
            <Field label="改法">
              <TextField
                value={intent}
                maxLength={2000}
                disabled={startMutation.isPending || (activeJob !== null && !needsRetry)}
                placeholder="示例：发色偏冷，旗袍纹样写具体"
                onValueChange={setIntent}
              />
            </Field>
            {chatProviders.length > 1 ? (
              <Field label="聊天模型">
                <Select
                  value={providerId}
                  disabled={startMutation.isPending || (activeJob !== null && !needsRetry)}
                  onValueChange={setProviderId}
                >
                  {chatProviders.map((provider) => (
                    <option key={provider.id} value={provider.id}>
                      {connectionDisplayName(provider)}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
            <Field label="模型">
              <Select
                value={modelId}
                disabled={startMutation.isPending || (activeJob !== null && !needsRetry)}
                onValueChange={setModelId}
              >
                {chatModels.map((model) => (
                  <option key={model.id} value={model.id}>
                    {modelOptionLabel(model)}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
        )}

        {activeJob && !terminal ? (
          <RewriteProgressCard progress={progress} hint={hint} stepLabels={stepLabels} steps={steps} />
        ) : null}

        {failed ? (
          <div>
            <InlineNotice tone="danger">
              模型这次没有返回：{run?.errorCode ?? '连接超时'}。没有写入任何改动。
            </InlineNotice>
          </div>
        ) : null}

        {noResult ? (
          <div>
            <InlineNotice tone="danger">任务结束但没有返回建议，请重试。</InlineNotice>
          </div>
        ) : null}

        {suggestion ? (
          <section className={styles['wb3-ai-suggestions']!} data-testid="wb3-ai-suggestions">
            <header className={styles['wb3-ai-suggestions-head']!}>
              <strong>{suggestion.intent}</strong>
              <StatusPill
                label={
                  proposalReady
                    ? `已选 ${selected.size} 条 · 剩 ${suggestion.operations.length - selected.size} 条`
                    : '已应用'
                }
                tone={proposalReady ? 'accent' : 'success'}
              />
            </header>
            <SuggestionSources suggestion={suggestion} />
            {suggestion.operations.length === 0 ? (
              <EmptyState compact title="没有可应用的改动" description="请提供更具体的描述。" />
            ) : (
              <div className={styles['wb3-ai-operation-list']!}>
                {suggestion.operations.map((operation, index) => (
                  <OperationRow
                    key={`${operation.op}-${index}`}
                    operation={operation}
                    spec={spec}
                    selected={selected.has(index)}
                    disabled={disabledRows}
                    onToggle={() => {
                      setSelected((current) => {
                        const next = new Set(current)
                        if (next.has(index)) next.delete(index)
                        else next.add(index)
                        return next
                      })
                    }}
                  />
                ))}
              </div>
            )}
          </section>
        ) : null}

        {suggestionQuery.isError && !noResult ? (
          <div>
            <InlineNotice tone="danger">建议加载失败，请关闭后重试。</InlineNotice>
          </div>
        ) : null}
        {localError ? (
          <div>
            <InlineNotice tone="danger">{localError}</InlineNotice>
          </div>
        ) : null}
      </div>
    </Modal>
  )
}
