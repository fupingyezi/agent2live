import React from 'react'
import {
  Button,
  Field,
  InlineNotice,
  ProgressBar,
  Select,
  StatusPill,
  TechnicalDetailsDisclosure
} from '@agent2live/design-system'
import { useJob } from '@studio/hooks'
import type { ModelBuildDto } from '../api/types'
import { buildProgressState, buildSourceLabel } from '../RigPage/rig-view'
import styles from './rig-components.module.scss'

export interface BuildStatusProps {
  builds: readonly ModelBuildDto[]
  selectedBuild: ModelBuildDto | null
  starting: boolean
  startBlockReason: string | null
  onSelect(buildId: string): void
  onStart(): void
}

function mocVersionOf(build: ModelBuildDto | null): number | null {
  const value = build?.stageValidation['mocVersion']
  return typeof value === 'number' ? value : null
}

/** 构建进度以持久任务和构建行为准；Binder 完成只到待验收，不在这里推导交付资格。 */
export const BuildStatus: React.FC<BuildStatusProps> = ({
  builds,
  selectedBuild,
  starting,
  startBlockReason,
  onSelect,
  onStart
}) => {
  const progress = buildProgressState(selectedBuild)
  const jobQuery = useJob(selectedBuild?.jobId ?? null)
  const job = jobQuery.data ?? null
  const running = progress.phase === 'queued' || progress.phase === 'running'
  const mocVersion = mocVersionOf(selectedBuild)
  const imported = selectedBuild?.sourceKind === 'external_import'

  return (
    <section className={styles.card} aria-label="模型构建" data-testid="build-status">
      <header className={styles.cardHeader}>
        <h2 className={styles.cardTitle}>模型构建</h2>
        <StatusPill label={progress.label} tone={progress.tone} />
      </header>

      {builds.length === 0 ? (
        <p className={styles.muted}>还没有构建记录。绑定完成后可以生成可预览的模型。</p>
      ) : (
        <Field label="构建记录">
          <Select value={selectedBuild?.id ?? ''} onValueChange={onSelect} aria-label="选择构建记录">
            {builds.map((build) => (
              <option key={build.id} value={build.id}>
                {`${build.id} · ${buildProgressState(build).label}`}
              </option>
            ))}
          </Select>
        </Field>
      )}

      <p className={styles.muted}>{progress.detail}</p>

      {running ? (
        <ProgressBar
          label="构建进度"
          {...(typeof job?.progress === 'number' ? { value: job.progress } : {})}
        />
      ) : null}

      {progress.awaitingStageValidation ? (
        <InlineNotice tone="warning">
          {imported
            ? '导入模型包只通过静态校验，仍需在下方完成体验验收后才能确认交付。'
            : 'Binder 成功只代表产物通过静态校验，仍需在下方完成体验验收后才能确认交付。'}
        </InlineNotice>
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

      <div className={styles.row}>
        <Button
          variant="primary"
          size="sm"
          disabled={starting || startBlockReason !== null}
          onClick={onStart}
        >
          开始构建
        </Button>
      </div>
      {startBlockReason !== null ? <p className={styles.muted}>{startBlockReason}</p> : null}

      <TechnicalDetailsDisclosure summary="Binder 技术细节">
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
