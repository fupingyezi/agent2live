import React from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Button,
  Field,
  InlineNotice,
  Select,
  StatusPill,
  TextField,
  Textarea,
  type StatusTone
} from '@agent2live/design-system'
import {
  isTerminalRunStatus,
  type AgentRunStatus,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState,
  type Live2DRigDocumentState,
  type Live2DRigParameter,
  type Live2DRigPart,
  type RigOperation
} from '@agent2live/contracts'
import { AgentRunPanel } from '../../assistant'
import { live2dKeys } from '../../../api/keys'
import {
  acceptEditRun,
  redoLive2DDocument,
  rejectEditRun,
  startRigAgentRun,
  undoLive2DDocument
} from '../../../api/mutations'
import { listRigAgentRuns } from '../../../api/queries'
import type { Live2DDocumentDto, Live2DEditRunDto } from '../../../api/types'
import { rigCandidateAcceptBlockReason, rigCandidateSummary } from '../../../views/RigView/rig-view'
import styles from '../rig-components.module.scss'

export interface RigAssistantProps {
  versionId: string
  document: Live2DDocumentDto
  state: Live2DRigDocumentState
  layerState: Live2DLayerDocumentState | null
  staleWarning: string | null
  busy: boolean
  error: string | null
  onApplyOperations(operations: RigOperation[]): void
  onMarkBound(): void
}

interface ParameterRowProps {
  parameter: Live2DRigParameter
  disabled: boolean
  onSave(parameter: Live2DRigParameter): void
  onRemove(): void
}

interface PartRowProps {
  part: Live2DRigPart
  layerItems: readonly Live2DLayerDocumentItem[]
  partOptions: readonly Live2DRigPart[]
  disabled: boolean
  onSave(part: Live2DRigPart): void
  onRemove(): void
}

const CANDIDATE_STATUS_LABELS: Record<Live2DEditRunDto['status'], string> = {
  preview_ready: '待审查',
  accepted: '已采用',
  rejected: '已拒绝',
  stale: '基准已变化',
  failed: '失败'
}

const CANDIDATE_STATUS_TONES: Record<Live2DEditRunDto['status'], StatusTone> = {
  preview_ready: 'accent',
  accepted: 'success',
  rejected: 'neutral',
  stale: 'warning',
  failed: 'danger'
}

function failureText(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 200) : '操作失败'
}

function numberValue(value: string): number | null {
  if (value.trim().length === 0) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function parameterRangeValid(min: number | null, max: number | null, defaultValue: number | null): boolean {
  return min !== null && max !== null && defaultValue !== null && min <= defaultValue && defaultValue <= max
}

const ParameterRow: React.FC<ParameterRowProps> = ({ parameter, disabled, onSave, onRemove }) => {
  const [min, setMin] = React.useState(String(parameter.min))
  const [max, setMax] = React.useState(String(parameter.max))
  const [defaultValue, setDefaultValue] = React.useState(String(parameter.defaultValue))

  React.useEffect(() => {
    setMin(String(parameter.min))
    setMax(String(parameter.max))
    setDefaultValue(String(parameter.defaultValue))
  }, [parameter.id, parameter.min, parameter.max, parameter.defaultValue])

  const minValue = numberValue(min)
  const maxValue = numberValue(max)
  const defaultValueNumber = numberValue(defaultValue)
  const valid = parameterRangeValid(minValue, maxValue, defaultValueNumber)

  return (
    <article className={styles.parameterRow} data-testid={`rig-parameter-${parameter.id}`}>
      <header className={styles.rowTitle}>
        <span className={styles.rowId}>{parameter.id}</span>
        <span className={styles.row}>
          <Button size="sm" variant="quiet" disabled={disabled} onClick={onRemove}>
            {`删除参数 ${parameter.id}`}
          </Button>
        </span>
      </header>
      <div className={styles.formGrid}>
        <Field label={`${parameter.id} 最小值`}>
          <TextField inputMode="decimal" value={min} disabled={disabled} onValueChange={setMin} />
        </Field>
        <Field label={`${parameter.id} 最大值`}>
          <TextField inputMode="decimal" value={max} disabled={disabled} onValueChange={setMax} />
        </Field>
        <Field label={`${parameter.id} 默认值`}>
          <TextField
            inputMode="decimal"
            value={defaultValue}
            disabled={disabled}
            onValueChange={setDefaultValue}
          />
        </Field>
      </div>
      {!valid ? <InlineNotice tone="danger">参数范围必须满足 min ≤ 默认值 ≤ max。</InlineNotice> : null}
      <div className={styles.row}>
        <Button
          size="sm"
          variant="secondary"
          disabled={disabled || !valid}
          onClick={() => {
            if (!valid || minValue === null || maxValue === null || defaultValueNumber === null) return
            onSave({ id: parameter.id, min: minValue, max: maxValue, defaultValue: defaultValueNumber })
          }}
        >
          {`保存参数 ${parameter.id}`}
        </Button>
      </div>
    </article>
  )
}

const PartRow: React.FC<PartRowProps> = ({ part, layerItems, partOptions, disabled, onSave, onRemove }) => {
  const [layerIds, setLayerIds] = React.useState<string[]>(part.layerIds)
  const [parentId, setParentId] = React.useState(part.parentId ?? '')

  React.useEffect(() => {
    setLayerIds(part.layerIds)
    setParentId(part.parentId ?? '')
  }, [part.id, part.layerIds.join(','), part.parentId])

  const parentOptions = partOptions.filter((candidate) => candidate.id !== part.id)

  return (
    <article className={styles.partRow} data-testid={`rig-part-${part.id}`}>
      <header className={styles.rowTitle}>
        <span className={styles.rowId}>{part.id}</span>
        <Button size="sm" variant="quiet" disabled={disabled} onClick={onRemove}>
          {`删除部件 ${part.id}`}
        </Button>
      </header>
      <fieldset className={styles.targets}>
        <legend className={styles.targetsLegend}>部件图层</legend>
        {layerItems.map((item) => (
          <label key={item.id} className={styles.checkboxRow}>
            <input
              type="checkbox"
              aria-label={`部件图层 ${item.name}`}
              checked={layerIds.includes(item.id)}
              disabled={disabled}
              onChange={(event) =>
                setLayerIds((current) =>
                  event.target.checked
                    ? [...new Set([...current, item.id])]
                    : current.filter((layerId) => layerId !== item.id)
                )
              }
            />
            {item.name}
          </label>
        ))}
      </fieldset>
      <Field label={`${part.id} 父部件`}>
        <Select value={parentId} disabled={disabled} onValueChange={setParentId}>
          <option value="">无（根部件）</option>
          {parentOptions.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {candidate.id}
            </option>
          ))}
        </Select>
      </Field>
      <div className={styles.row}>
        <Button
          size="sm"
          variant="secondary"
          disabled={disabled}
          onClick={() => {
            onSave({ id: part.id, layerIds, parentId: parentId.length > 0 ? parentId : null })
          }}
        >
          {`保存部件 ${part.id}`}
        </Button>
      </div>
    </article>
  )
}

/**
 * 绑定助手只提交类型化操作：手工编辑与 AI 候选走同一文档编辑链，
 * AI 候选在用户接受前不会写入绑定文档，绑定完成始终是用户动作。
 */
export const RigAssistant: React.FC<RigAssistantProps> = ({
  versionId,
  document,
  state,
  layerState,
  staleWarning,
  busy,
  error,
  onApplyOperations,
  onMarkBound
}) => {
  const queryClient = useQueryClient()
  const [intent, setIntent] = React.useState('')
  const [targetPartIds, setTargetPartIds] = React.useState<string[]>([])
  const [runId, setRunId] = React.useState<string | null>(null)
  const [runStatus, setRunStatus] = React.useState<AgentRunStatus | null>(null)
  const [busyAction, setBusyAction] = React.useState<string | null>(null)
  const [actionError, setActionError] = React.useState<string | null>(null)
  const [parameterId, setParameterId] = React.useState('')
  const [parameterMin, setParameterMin] = React.useState('0')
  const [parameterMax, setParameterMax] = React.useState('1')
  const [parameterDefault, setParameterDefault] = React.useState('0')
  const [partId, setPartId] = React.useState('')
  const [partLayerIds, setPartLayerIds] = React.useState<string[]>([])
  const [partParentId, setPartParentId] = React.useState('')

  const candidatesQuery = useQuery({
    queryKey: live2dKeys.rigAgentRuns(document.id),
    queryFn: ({ signal }) => listRigAgentRuns(document.id, signal),
    refetchInterval: runStatus !== null && !isTerminalRunStatus(runStatus) ? 2000 : false
  })

  React.useEffect(() => {
    setTargetPartIds((current) => current.filter((id) => state.parts.some((part) => part.id === id)))
  }, [state.parts])

  const runAction = async (action: string, operation: () => Promise<unknown>): Promise<void> => {
    setBusyAction(action)
    setActionError(null)
    try {
      await operation()
    } catch (reason) {
      setActionError(failureText(reason))
    } finally {
      setBusyAction(null)
    }
  }

  const refreshDocumentData = React.useCallback(async (): Promise<void> => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: live2dKeys.document(document.id) }),
      queryClient.invalidateQueries({ queryKey: live2dKeys.documents(versionId) }),
      queryClient.invalidateQueries({ queryKey: live2dKeys.rigAgentRuns(document.id) })
    ])
  }, [document.id, queryClient, versionId])

  const handleRunStatusChange = React.useCallback(
    (status: AgentRunStatus): void => {
      setRunStatus(status)
      if (isTerminalRunStatus(status)) {
        void queryClient.invalidateQueries({ queryKey: live2dKeys.rigAgentRuns(document.id) })
      }
    },
    [document.id, queryClient]
  )

  const startAssistant = (): void => {
    if (intent.trim().length === 0 || targetPartIds.length === 0) return
    void runAction('start', async () => {
      const started = await startRigAgentRun(document.id, {
        intent: intent.trim(),
        targetPartIds,
        expectedDocumentRowVersion: document.rowVersion
      })
      setRunId(started.agentRunId)
      setRunStatus('queued')
      await queryClient.invalidateQueries({ queryKey: live2dKeys.rigAgentRuns(document.id) })
    })
  }

  const acceptCandidate = (candidate: Live2DEditRunDto): void => {
    const blockReason = rigCandidateAcceptBlockReason(candidate, document, layerState)
    if (blockReason !== null) {
      setActionError(blockReason)
      return
    }
    void runAction(`accept:${candidate.id}`, async () => {
      await acceptEditRun(document.id, candidate.id, document.rowVersion)
      await refreshDocumentData()
    })
  }

  const rejectCandidate = (candidate: Live2DEditRunDto): void => {
    void runAction(`reject:${candidate.id}`, async () => {
      await rejectEditRun(document.id, candidate.id)
      await queryClient.invalidateQueries({ queryKey: live2dKeys.rigAgentRuns(document.id) })
    })
  }

  const undoEdit = (): void => {
    void runAction('undo', async () => {
      await undoLive2DDocument(document.id, document.rowVersion)
      await refreshDocumentData()
    })
  }

  const redoEdit = (): void => {
    void runAction('redo', async () => {
      await redoLive2DDocument(document.id, document.rowVersion)
      await refreshDocumentData()
    })
  }

  const addParameter = (): void => {
    const min = numberValue(parameterMin)
    const max = numberValue(parameterMax)
    const defaultValue = numberValue(parameterDefault)
    if (parameterId.trim().length === 0 || !parameterRangeValid(min, max, defaultValue)) return
    if (min === null || max === null || defaultValue === null) return
    onApplyOperations([
      { type: 'add_parameter', parameter: { id: parameterId.trim(), min, max, defaultValue } }
    ])
    setParameterId('')
  }

  const addPart = (): void => {
    if (partId.trim().length === 0) return
    onApplyOperations([
      {
        type: 'add_part',
        part: {
          id: partId.trim(),
          layerIds: partLayerIds,
          parentId: partParentId.length > 0 ? partParentId : null
        }
      }
    ])
    setPartId('')
    setPartLayerIds([])
    setPartParentId('')
  }

  const candidates = candidatesQuery.data ?? []
  const layerItems = layerState?.items ?? []
  const controlsDisabled = busy || busyAction !== null
  const startDisabled = controlsDisabled || intent.trim().length === 0 || targetPartIds.length === 0

  return (
    <div className={styles.column}>
      <section className={styles.card} aria-label="绑定结构">
        <header className={styles.cardHeader}>
          <h2 className={styles.cardTitle}>绑定结构</h2>
          <span
            className={styles.badge}
          >{`${state.parameters.length} 参数 · ${state.parts.length} 部件`}</span>
        </header>
        {staleWarning !== null ? (
          <InlineNotice tone="warning">{staleWarning}</InlineNotice>
        ) : (
          <p className={styles.muted}>绑定与当前图层内容一致。</p>
        )}
        <div className={styles.row}>
          <Button
            size="sm"
            variant="secondary"
            disabled={controlsDisabled || staleWarning === null}
            onClick={onMarkBound}
          >
            标记绑定完成
          </Button>
          <Button
            size="sm"
            variant="quiet"
            data-testid="document-undo"
            disabled={controlsDisabled}
            onClick={undoEdit}
          >
            撤销上次编辑
          </Button>
          <Button
            size="sm"
            variant="quiet"
            data-testid="document-redo"
            disabled={controlsDisabled}
            onClick={redoEdit}
          >
            重做编辑
          </Button>
        </div>
        {error !== null ? (
          <p className={styles.error} role="alert">
            {error}
          </p>
        ) : null}
      </section>

      <section className={styles.card} aria-label="绑定参数">
        <header className={styles.cardHeader}>
          <h2 className={styles.cardTitle}>参数</h2>
        </header>
        {state.parameters.length === 0 ? (
          <p className={styles.muted}>还没有参数；参数范围决定模型可驱动的取值。</p>
        ) : (
          state.parameters.map((parameter) => (
            <ParameterRow
              key={parameter.id}
              parameter={parameter}
              disabled={controlsDisabled}
              onSave={(next) =>
                onApplyOperations([
                  {
                    type: 'set_parameter',
                    parameterId: next.id,
                    min: next.min,
                    max: next.max,
                    defaultValue: next.defaultValue
                  }
                ])
              }
              onRemove={() => onApplyOperations([{ type: 'remove_parameter', parameterId: parameter.id }])}
            />
          ))
        )}
        <div className={styles.formGrid}>
          <Field label="新参数 id">
            <TextField value={parameterId} disabled={controlsDisabled} onValueChange={setParameterId} />
          </Field>
          <Field label="新参数最小值">
            <TextField
              inputMode="decimal"
              value={parameterMin}
              disabled={controlsDisabled}
              onValueChange={setParameterMin}
            />
          </Field>
          <Field label="新参数最大值">
            <TextField
              inputMode="decimal"
              value={parameterMax}
              disabled={controlsDisabled}
              onValueChange={setParameterMax}
            />
          </Field>
          <Field label="新参数默认值">
            <TextField
              inputMode="decimal"
              value={parameterDefault}
              disabled={controlsDisabled}
              onValueChange={setParameterDefault}
            />
          </Field>
        </div>
        <div className={styles.row}>
          <Button size="sm" variant="secondary" disabled={controlsDisabled} onClick={addParameter}>
            添加参数
          </Button>
        </div>
      </section>

      <section className={styles.card} aria-label="绑定部件编辑">
        <header className={styles.cardHeader}>
          <h2 className={styles.cardTitle}>部件</h2>
        </header>
        {state.parts.length === 0 ? (
          <p className={styles.muted}>还没有绑定部件；部件把图层归入可驱动的结构。</p>
        ) : (
          state.parts.map((part) => (
            <PartRow
              key={part.id}
              part={part}
              layerItems={layerItems}
              partOptions={state.parts}
              disabled={controlsDisabled}
              onSave={(next) =>
                onApplyOperations([
                  {
                    type: 'set_part',
                    partId: next.id,
                    layerIds: next.layerIds,
                    parentId: next.parentId
                  }
                ])
              }
              onRemove={() => onApplyOperations([{ type: 'remove_part', partId: part.id }])}
            />
          ))
        )}
        <Field label="新部件 id">
          <TextField value={partId} disabled={controlsDisabled} onValueChange={setPartId} />
        </Field>
        <fieldset className={styles.targets}>
          <legend className={styles.targetsLegend}>新部件图层</legend>
          {layerItems.map((item) => (
            <label key={item.id} className={styles.checkboxRow}>
              <input
                type="checkbox"
                aria-label={`新部件图层 ${item.name}`}
                checked={partLayerIds.includes(item.id)}
                disabled={controlsDisabled}
                onChange={(event) =>
                  setPartLayerIds((current) =>
                    event.target.checked
                      ? [...new Set([...current, item.id])]
                      : current.filter((layerId) => layerId !== item.id)
                  )
                }
              />
              {item.name}
            </label>
          ))}
        </fieldset>
        <Field label="新部件父部件">
          <Select value={partParentId} disabled={controlsDisabled} onValueChange={setPartParentId}>
            <option value="">无（根部件）</option>
            {state.parts.map((part) => (
              <option key={part.id} value={part.id}>
                {part.id}
              </option>
            ))}
          </Select>
        </Field>
        <div className={styles.row}>
          <Button size="sm" variant="secondary" disabled={controlsDisabled} onClick={addPart}>
            添加部件
          </Button>
        </div>
      </section>

      <section className={styles.card} aria-label="绑定 AI 助手">
        <header className={styles.cardHeader}>
          <h2 className={styles.cardTitle}>绑定 AI 助手</h2>
        </header>
        <Field label="绑定意图">
          <Textarea
            value={intent}
            rows={3}
            maxLength={4000}
            placeholder="例如：为头部增加角度参数并校正图层归属"
            onValueChange={setIntent}
          />
        </Field>
        <fieldset className={styles.targets}>
          <legend className={styles.targetsLegend}>目标部件</legend>
          {state.parts.length === 0 ? (
            <span className={styles.muted}>先添加绑定部件。</span>
          ) : (
            state.parts.map((part) => (
              <label key={part.id} className={styles.checkboxRow}>
                <input
                  type="checkbox"
                  aria-label={`目标部件 ${part.id}`}
                  checked={targetPartIds.includes(part.id)}
                  disabled={controlsDisabled}
                  onChange={(event) =>
                    setTargetPartIds((current) =>
                      event.target.checked
                        ? [...new Set([...current, part.id])]
                        : current.filter((id) => id !== part.id)
                    )
                  }
                />
                {part.id}
              </label>
            ))
          )}
        </fieldset>
        <Button size="sm" variant="primary" disabled={startDisabled} onClick={startAssistant}>
          开始 AI 绑定建议
        </Button>

        {runId !== null ? (
          <AgentRunPanel runId={runId} title="绑定 AI 运行" onRunStatusChange={handleRunStatusChange} />
        ) : null}

        <div className={styles.stack} aria-label="绑定候选">
          <header className={styles.cardHeader}>
            <h3 className={styles.subTitle}>候选审查</h3>
            <span className={styles.muted}>{candidates.length} 项</span>
          </header>
          {candidatesQuery.isError ? (
            <InlineNotice tone="danger">候选读取失败，请稍后重试。</InlineNotice>
          ) : null}
          {candidates.length === 0 ? (
            <p className={styles.muted}>还没有候选；启动绑定助手后在这里审查。</p>
          ) : (
            candidates.map((candidate) => {
              const summary = rigCandidateSummary(candidate, layerState)
              const blockReason = rigCandidateAcceptBlockReason(candidate, document, layerState)
              return (
                <article
                  key={candidate.id}
                  className={styles.candidateCard}
                  data-testid={`rig-candidate-${candidate.id}`}
                  data-status={candidate.status}
                >
                  <header className={styles.cardHeader} data-testid="edit-run-card">
                    <h4 className={styles.subTitle}>绑定候选</h4>
                    <StatusPill
                      label={CANDIDATE_STATUS_LABELS[candidate.status]}
                      tone={CANDIDATE_STATUS_TONES[candidate.status]}
                    />
                  </header>
                  <p className={styles.muted}>{candidate.intent}</p>
                  {summary?.summary ? <p className={styles.muted}>{summary.summary}</p> : null}
                  {summary !== null ? (
                    <p className={styles.muted}>
                      {`${summary.parameterCount} 参数 · ${summary.partCount} 部件`}
                    </p>
                  ) : null}
                  {summary !== null && summary.blockers.length > 0 ? (
                    <ul className={styles.validationList} aria-label="候选验证阻塞">
                      {summary.blockers.map((blocker) => (
                        <li key={blocker}>{blocker}</li>
                      ))}
                    </ul>
                  ) : null}
                  {blockReason !== null && candidate.status === 'preview_ready' ? (
                    <InlineNotice tone="warning">{blockReason}</InlineNotice>
                  ) : null}
                  <div className={styles.row}>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={controlsDisabled || blockReason !== null}
                      onClick={() => acceptCandidate(candidate)}
                    >
                      接受候选
                    </Button>
                    <Button
                      size="sm"
                      variant="quiet"
                      disabled={controlsDisabled}
                      onClick={() => rejectCandidate(candidate)}
                    >
                      拒绝候选
                    </Button>
                  </div>
                </article>
              )
            })
          )}
        </div>

        {actionError !== null ? (
          <p className={styles.error} role="alert">
            {actionError}
          </p>
        ) : null}
      </section>
    </div>
  )
}
