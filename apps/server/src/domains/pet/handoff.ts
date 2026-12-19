import type Database from 'better-sqlite3'
import type { Live2DStage } from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { EventBuffer } from '../../platform/services/events-buffer'

export interface Live2DHandoffVersion {
  id: string
  live2d_project_id: string
  stage: Live2DStage
  row_version: number
}

export interface HandoffEventIds {
  requestId: string
  traceId: string
}

export function markArtifactHandedOff(db: Database.Database, artifactId: string, now: number): void {
  db.prepare(
    `update model_artifacts
     set handed_off_at = coalesce(handed_off_at, ?), handoff_target = 'pet'
     where id = ?`
  ).run(now, artifactId)
}

/** 交付阶段只推进一次；版本并发变化时由调用方事务整体回滚。 */
export function markVersionHandedOff(
  db: Database.Database,
  version: Live2DHandoffVersion,
  now: number,
  events: EventBuffer,
  ids: HandoffEventIds
): void {
  if (version.stage === 'handed_off') return
  const changed = db
    .prepare(
      `update live2d_project_versions
       set stage = 'handed_off', updated_at = ?, row_version = row_version + 1
       where id = ? and row_version = ?`
    )
    .run(now, version.id, version.row_version)
  if (changed.changes !== 1) {
    throw new AppError('ROW_VERSION_CONFLICT', { expected: version.row_version })
  }
  events.append({
    type: 'live2d.stage.changed',
    scopeKind: 'project',
    scopeId: version.live2d_project_id,
    payload: {
      live2dProjectId: version.live2d_project_id,
      versionId: version.id,
      fromStage: version.stage,
      toStage: 'handed_off'
    },
    requestId: ids.requestId,
    traceId: ids.traceId
  })
}
