import React from 'react'
import { Button, StatusPill } from '@agent2live/ui-kit'
import { formatDateTime } from '@studio/format'
import type { Live2DProjectVersionDto, Live2DStage } from '../../../api/types'
import { live2dStageLabel } from '../../../view-state'
import styles from './VersionHistory.module.scss'

export interface VersionHistoryRow {
  id: string
  versionNumber: number
  sourceArtVersionNumber: number
  stage: Live2DStage
  stageLabel: string
  updatedAt: string
  active: boolean
}

export interface VersionHistoryProps {
  versions: Live2DProjectVersionDto[]
  activeVersionId: string | null
  onSelect(versionId: string): void
  busy?: boolean
}

/** 行只从入参派生，切换版本时不会残留上一版的排序或选中态。 */
export function versionHistoryRows(
  versions: Live2DProjectVersionDto[],
  activeVersionId: string | null
): VersionHistoryRow[] {
  return [...versions]
    .sort((left, right) => right.versionNumber - left.versionNumber)
    .map((version) => ({
      id: version.id,
      versionNumber: version.versionNumber,
      sourceArtVersionNumber: version.sourceArtVersionNumber,
      stage: version.stage,
      stageLabel: live2dStageLabel(version.stage),
      updatedAt: formatDateTime(version.updatedAt),
      active: version.id === activeVersionId
    }))
}

export const VersionHistory: React.FC<VersionHistoryProps> = ({
  versions,
  activeVersionId,
  onSelect,
  busy = false
}) => {
  const rows = versionHistoryRows(versions, activeVersionId)

  return (
    <section
      className={styles['panel']!}
      data-testid="version-history"
      aria-label="版本历史"
      aria-busy={busy}
    >
      <header className={styles['head']!}>
        <h2>版本历史</h2>
        <span>{rows.length} 个版本</span>
      </header>
      {busy ? (
        <p className={styles['busy']!} role="status">
          正在切换版本…
        </p>
      ) : null}
      {rows.length === 0 ? (
        <p className={styles['empty']!}>还没有版本记录。</p>
      ) : (
        <ul className={styles['list']!}>
          {rows.map((row) => (
            <li key={row.id}>
              <Button
                variant="quiet"
                className={styles['row']!}
                data-testid="version-history-row"
                data-version-id={row.id}
                data-active={row.active ? 'true' : 'false'}
                aria-current={row.active ? 'true' : undefined}
                aria-label={`第 ${row.versionNumber} 版，来源立绘第 ${row.sourceArtVersionNumber} 版，${row.stageLabel}`}
                disabled={busy}
                onClick={() => onSelect(row.id)}
              >
                <span className={styles['row-head']!}>
                  <strong>第 {row.versionNumber} 版</strong>
                  {row.active ? <StatusPill label="当前" tone="success" /> : null}
                </span>
                <span className={styles['row-meta']!}>
                  来源立绘 第 {row.sourceArtVersionNumber} 版 · {row.stageLabel}
                </span>
                <span className={styles['row-time']!}>{row.updatedAt}</span>
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
