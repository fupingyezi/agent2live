import React from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Button, InlineNotice, StatusPill, type StatusTone } from '@agent2live/design-system'
import type { ModelBuildDto } from '../../../api/types'
import { live2dKeys } from '../../../api/keys'
import { recordModelStageValidation, requestModelHandoffReady } from '../../../api/mutations'
import {
  handoffGate,
  rigProbePlan,
  rigProbeRecordMatchesBuild,
  stageValidationBlockReason,
  stageValidationInputFromPlan,
  type RigProbeRecord,
  type RigProbeRow
} from '../../../views/RigView/rig-view'
import styles from '../rig-components.module.scss'

export interface HandoffReadyPanelProps {
  versionId: string
  build: ModelBuildDto | null
  probeRecord: RigProbeRecord | null
  onRunProbe(): void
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
 * 体验验收把模型加载与探针结果保存到构建行，再根据回读的构建决定交付按钮；
 * 交付只把版本推进到 handoff_ready，桌宠是否真正加载不在本页声明。
 */
export const HandoffReadyPanel: React.FC<HandoffReadyPanelProps> = ({
  versionId,
  build,
  probeRecord,
  onRunProbe
}) => {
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
  const handoffReason = handoffBuild !== null ? null : (submitBlock ?? gateReason ?? '先提交体验验收证据。')
  const isDelivered = delivered || build?.status === 'handoff_ready'
  const busy = submitting || handingOff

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

  const handoff = (): void => {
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

  return (
    <section
      className={styles.card}
      aria-label="体验验收"
      data-testid="handoff-ready"
      data-build-id={build?.id ?? ''}
    >
      <header className={styles.cardHeader}>
        <h2 className={styles.cardTitle}>体验验收</h2>
        {isDelivered ? (
          <StatusPill label="已交付就绪" tone="success" />
        ) : (
          <StatusPill label="待验收" tone="warning" />
        )}
      </header>

      {build === null ? (
        <p className={styles.muted}>构建完成后在这里加载模型、运行体验探针并确认交付。</p>
      ) : plan === null ? (
        <p className={styles.muted}>模型加载完成后自动运行待机、眨眼、口型、表情与动作组探针。</p>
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

      {isDelivered ? (
        <InlineNotice tone="success">
          已标记交付就绪。桌宠是否加载由桌宠端确认；本页不会把版本标记为已交付。
        </InlineNotice>
      ) : handoffReason !== null ? (
        <p className={styles.muted}>{handoffReason}</p>
      ) : null}

      <div className={styles.row}>
        <Button variant="secondary" size="sm" disabled={busy || build === null} onClick={onRunProbe}>
          重新运行体验探针
        </Button>
        <Button variant="primary" size="sm" disabled={submitBlock !== null || busy} onClick={submit}>
          提交体验验收
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={handoffBuild === null || busy || isDelivered}
          onClick={handoff}
        >
          交付给桌宠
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
