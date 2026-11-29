import React from 'react'
import {
  Button,
  Select,
  StatusPill,
  TechnicalDetailsDisclosure,
  ProgressBar
} from '@agent2live/design-system'
import { useJob } from '@studio/hooks'
import type { ModelBuildDto } from '../../../api/types'
import { buildProgressState, buildSourceLabel } from '../../../views/RigView/rig-view'
import styles from '../rig-components.module.scss'

export interface BuildStatusProps {
  builds: readonly ModelBuildDto[]
  selectedBuild: ModelBuildDto | null
  starting: boolean
  startBlockReason: string | null
  /** 空画布承载开始构建时，高级预览里只保留构建选择与证据。 */
  showStart?: boolean
  onSelect(buildId: string): void
  onStart(): void
}

/**
 * 构建状态收进阶段信息行：可见部分只保留选择、状态和开始构建，
 * 阶段证据与部分产物放进技术细节，进度仍以持久任务与构建行为准。
 */
export const BuildStatus: React.FC<BuildStatusProps> = ({
  builds,
  selectedBuild,
  starting,
  startBlockReason,
  showStart = true,
  onSelect,
  onStart
}) => {
  const progress = buildProgressState(selectedBuild)
  const jobQuery = useJob(selectedBuild?.jobId ?? null)
  const job = jobQuery.data ?? null
  const running = progress.phase === 'queued' || progress.phase === 'running'
  const mocVersion = progress.evidence.mocVersion
  const imported = selectedBuild?.sourceKind === 'external_import'

  return (
    <section className={styles.buildPicker} aria-label="模型构建" data-testid="build-status">
      <span className={styles.buildField}>
        <span className={styles.buildLabel}>构建</span>
        {builds.length === 0 ? (
          <span className={styles.muted}>还没有构建记录</span>
        ) : (
          <Select
            value={selectedBuild?.id ?? ''}
            aria-label="选择构建记录"
            className={styles.buildSelect}
            onValueChange={onSelect}
          >
            {builds.map((build) => (
              <option key={build.id} value={build.id}>
                {`${build.id} · ${buildProgressState(build).label}`}
              </option>
            ))}
          </Select>
        )}
      </span>

      <StatusPill label={progress.label} tone={progress.tone} />

      {showStart ? (
        <Button
          variant="primary"
          size="sm"
          disabled={starting || startBlockReason !== null}
          onClick={onStart}
        >
          开始构建
        </Button>
      ) : null}

      {showStart && startBlockReason !== null ? (
        <span className={styles.buildReason} title={startBlockReason}>
          {startBlockReason}
        </span>
      ) : null}

      <TechnicalDetailsDisclosure summary="构建证据">
        <p className={styles.muted}>{progress.detail}</p>
        {running ? (
          <ProgressBar
            label="构建进度"
            {...(typeof job?.progress === 'number' ? { value: job.progress } : {})}
          />
        ) : null}
        {progress.awaitingStageValidation ? (
          <p className={styles.muted}>
            {imported
              ? '导入模型包只通过静态校验，仍需完成体验验收。'
              : 'Binder 成功只代表产物通过静态校验，仍需完成体验验收。'}
          </p>
        ) : null}
        {progress.evidence.warnings.length > 0 ? (
          <ul className={`${styles.validationList} ${styles.warningList}`} aria-label="构建警告">
            {progress.evidence.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        ) : null}
        {progress.evidence.phases.length > 0 ? (
          <ul className={styles.validationList} aria-label="Binder 阶段证据">
            {progress.evidence.phases.map((phase) => (
              <li key={phase}>{phase}</li>
            ))}
          </ul>
        ) : null}
        {progress.evidence.partialFiles.length > 0 ? (
          <ul className={styles.validationList} aria-label="Binder 部分产物">
            {progress.evidence.partialFiles.map((file) => (
              <li key={file}>{file}</li>
            ))}
          </ul>
        ) : null}
        <dl className={styles.technicalGrid}>
          <div>
            <dt>构建</dt>
            <dd>{selectedBuild?.id ?? '—'}</dd>
          </div>
          <div>
            <dt>任务</dt>
            <dd>{selectedBuild?.jobId ?? '—'}</dd>
          </div>
          <div>
            <dt>任务状态</dt>
            <dd>{job?.status ?? '—'}</dd>
          </div>
          <div>
            <dt>输入 hash</dt>
            <dd>{selectedBuild?.inputHash ?? '—'}</dd>
          </div>
          <div>
            <dt>构建来源</dt>
            <dd>{selectedBuild === null ? '—' : buildSourceLabel(selectedBuild)}</dd>
          </div>
          <div>
            <dt>Binder 版本</dt>
            <dd>{selectedBuild?.binderVersion ?? '—'}</dd>
          </div>
          <div>
            <dt>证据 schema</dt>
            <dd>{progress.evidence.schemaVersion ?? '—'}</dd>
          </div>
          <div>
            <dt>模型入口</dt>
            <dd>{progress.evidence.entry ?? '—'}</dd>
          </div>
          <div>
            <dt>moc 版本</dt>
            <dd>{mocVersion ?? '—'}</dd>
          </div>
          <div>
            <dt>进程退出</dt>
            <dd>
              {progress.evidence.processExited === null ? '—' : progress.evidence.processExited ? '是' : '否'}
            </dd>
          </div>
        </dl>
      </TechnicalDetailsDisclosure>
    </section>
  )
}
