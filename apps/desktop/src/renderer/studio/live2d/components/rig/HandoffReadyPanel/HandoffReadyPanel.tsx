import React from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
  Button,
  InlineNotice,
  StatusPill,
  TechnicalDetailsDisclosure,
  type StatusTone
} from '@agent2live/design-system'
import type { ModelBuildDto } from '../../../api/types'
import { live2dKeys } from '../../../api/keys'
import { recordModelStageValidation, requestModelHandoffReady } from '../../../api/mutations'
import {
  handoffGate,
  rigProbePlan,
  rigProbeRecordMatchesBuild,
  stageValidationBlockReason,
  stageValidationInputFromPlan,
  type RigProbePlan,
  type RigProbeRecord,
  type RigProbeRow
} from '../../../views/RigView/rig-view'
import styles from '../rig-components.module.scss'

export interface HandoffReadyPanelProps {
  build: ModelBuildDto | null
  plan: RigProbePlan | null
  delivered: boolean
  submitting: boolean
  handingOff: boolean
  submitBlock: string | null
  handoffReason: string | null
  error: string | null
  onRunProbe(): void
  onSubmit(): void
}

/** 验收状态由页面与页脚共享：探针结果决定能否提交，提交后的构建行决定能否标记交付。 */
export interface RigAcceptance {
  plan: RigProbePlan | null
  submitBlock: string | null
  handoffReason: string | null
  ready: boolean
  delivered: boolean
  submitting: boolean
  handingOff: boolean
  error: string | null
  submit(): void
  deliver(): void
}

function failureText(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 200) : '操作失败'
}

function probeTone(row: RigProbeRow): StatusTone {
  if (!row.supported) return 'neutral'
  return row.passed ? 'success' : 'danger'
}

function probeLabel(row: RigProbeRow): string {
  if (!row.supported) return '不支持'
  return row.passed ? '通过' : '未通过'
}

/**
 * 体验证据只接受当前构建与当前输入的探针；提交后重新读取构建行，
 * 只有保存下来的必需探针全部通过才允许标记交付就绪。
 */
export function useRigAcceptance(
  versionId: string,
  build: ModelBuildDto | null,
  probeRecord: RigProbeRecord | null
): RigAcceptance {
  const queryClient = useQueryClient()
  const [verifiedBuild, setVerifiedBuild] = React.useState<ModelBuildDto | null>(null)
  const [submitting, setSubmitting] = React.useState(false)
  const [handingOff, setHandingOff] = React.useState(false)
  const [delivered, setDelivered] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    setVerifiedBuild(null)
    setDelivered(false)
    setError(null)
  }, [build?.id, build?.inputHash, probeRecord?.buildId, probeRecord?.inputHash])

  const recordMatches = rigProbeRecordMatchesBuild(probeRecord, build)
  const activeRecord = recordMatches ? probeRecord : null
  const plan = activeRecord === null ? null : rigProbePlan(activeRecord.probe)
  const submitBlock = stageValidationBlockReason(plan, probeRecord, build)
  const identity =
    activeRecord === null ? null : { buildId: activeRecord.buildId, inputHash: activeRecord.inputHash }
  const requiredProbeIds =
    plan === null ? ['idle'] : plan.rows.filter((row) => row.required).map((row) => row.id)
  const currentGate = handoffGate(build, identity, requiredProbeIds)
  const verifiedGate = handoffGate(verifiedBuild, identity, requiredProbeIds)
  const handoffBuild = currentGate.ready ? build : verifiedGate.ready ? verifiedBuild : null
  const gateReason = verifiedBuild !== null ? (verifiedGate.reason ?? currentGate.reason) : currentGate.reason
  const deliveredState = delivered || build?.status === 'handoff_ready'
  const handoffReason = deliveredState
    ? null
    : handoffBuild !== null
      ? null
      : (submitBlock ?? gateReason ?? '先提交体验验收证据。')

  const submit = (): void => {
    if (build === null || plan === null || probeRecord === null || submitBlock !== null) return
    setSubmitting(true)
    setError(null)
    void recordModelStageValidation(build.id, stageValidationInputFromPlan(plan), build.rowVersion)
      .then(async (returned) => {
        setVerifiedBuild(returned)
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: live2dKeys.builds(build.live2dProjectVersionId) }),
          queryClient.invalidateQueries({ queryKey: live2dKeys.build(build.id) })
        ])
      })
      .catch((reason: unknown) => {
        setError(failureText(reason))
      })
      .finally(() => {
        setSubmitting(false)
      })
  }

  const deliver = (): void => {
    if (build === null || handoffBuild === null) return
    setHandingOff(true)
    setError(null)
    void requestModelHandoffReady(build.live2dProjectVersionId, handoffBuild.id, handoffBuild.rowVersion)
      .then(async () => {
        setDelivered(true)
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: live2dKeys.builds(build.live2dProjectVersionId) }),
          queryClient.invalidateQueries({ queryKey: live2dKeys.build(handoffBuild.id) }),
          queryClient.invalidateQueries({ queryKey: live2dKeys.version(versionId) })
        ])
      })
      .catch((reason: unknown) => {
        setError(failureText(reason))
      })
      .finally(() => {
        setHandingOff(false)
      })
  }

  return {
    plan,
    submitBlock,
    handoffReason,
    ready: handoffBuild !== null && !deliveredState,
    delivered: deliveredState,
    submitting,
    handingOff,
    error,
    submit,
    deliver
  }
}

/**
 * 体验控件的默认投影只有一行摘要、探针详情和两个动作；
 * 面板嵌在绑定助手里，不再单独占一张验收卡。
 */
export const HandoffReadyPanel: React.FC<HandoffReadyPanelProps> = ({
  build,
  plan,
  delivered,
  submitting,
  handingOff,
  submitBlock,
  handoffReason,
  error,
  onRunProbe,
  onSubmit
}) => {
  const requiredRows = plan?.rows.filter((row) => row.required) ?? []
  const passedRequired = requiredRows.filter((row) => row.passed)
  const busy = submitting || handingOff

  return (
    <section
      className={styles.probePanel}
      aria-label="体验探针"
      data-testid="handoff-ready"
      data-build-id={build?.id ?? ''}
    >
      <TechnicalDetailsDisclosure
        summary={
          <span className={styles.probeSummary}>
            <span>体验探针</span>
            <span className={styles.muted}>
              {plan === null
                ? '等待模型加载'
                : `${String(passedRequired.length)}/${String(requiredRows.length)} 项必需探针通过`}
            </span>
          </span>
        }
      >
        {plan === null ? (
          <p className={styles.muted}>
            {build === null
              ? '构建完成后自动运行体验探针。'
              : '模型加载完成后自动运行待机、眨眼、说话、表情与动作探针。'}
          </p>
        ) : (
          <ul className={styles.probeList} aria-label="体验探针">
            {plan.rows.map((row) => (
              <li
                key={row.id}
                className={styles.probeRow}
                data-testid={`rig-probe-${row.id}`}
                data-supported={row.supported ? 'true' : 'false'}
                aria-disabled={row.supported ? undefined : 'true'}
              >
                <span className={styles.probeName}>{row.label}</span>
                <span className={styles.muted}>{row.detail}</span>
                <StatusPill label={probeLabel(row)} tone={probeTone(row)} />
                <span className={styles.probeRequirement}>{row.required ? '必需' : '可选'}</span>
              </li>
            ))}
          </ul>
        )}
      </TechnicalDetailsDisclosure>

      {delivered ? (
        <InlineNotice tone="success">已标记交付就绪。</InlineNotice>
      ) : handoffReason !== null ? (
        <p className={styles.muted}>{handoffReason}</p>
      ) : null}

      <div className={styles.row}>
        <Button variant="quiet" size="sm" disabled={build === null || busy} onClick={onRunProbe}>
          重新运行体验探针
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={submitBlock !== null || busy || delivered}
          onClick={onSubmit}
        >
          提交体验验收
        </Button>
      </div>

      {error !== null ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
    </section>
  )
}
