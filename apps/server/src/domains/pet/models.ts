import type Database from 'better-sqlite3'

export type ModelType = 'live2d' | 'import'

export interface ModelArtifactSummary {
  buildId: string | null
  versionId: string | null
  artifactId: string
  contentDigest: string
}

interface Live2DArtifactRow {
  build_id: string
  version_id: string
  artifact_id: string
  content_digest: string
}

interface ImportArtifactRow {
  artifact_id: string
  content_digest: string
}

/** 模型线取最近一次完成构建的产物；外部导入模型只有自身产物。 */
export function latestModelArtifact(
  db: Database.Database,
  modelType: ModelType,
  modelId: string
): ModelArtifactSummary | null {
  if (modelType === 'live2d') {
    const row = db
      .prepare(
        `select b.id as build_id, b.live2d_project_version_id as version_id,
                a.id as artifact_id, a.content_digest
         from model_builds b
         join model_artifacts a on a.model_build_id = b.id
         where b.live2d_project_version_id = ? and b.status = 'handoff_ready'
         order by coalesce(b.completed_at, b.finished_at, b.created_at) desc,
                  b.created_at desc, b.id desc
         limit 1`
      )
      .get(modelId) as Live2DArtifactRow | undefined
    if (!row) return null
    return {
      buildId: row.build_id,
      versionId: row.version_id,
      artifactId: row.artifact_id,
      contentDigest: row.content_digest
    }
  }
  const row = db
    .prepare(
      `select a.id as artifact_id, a.content_digest
       from pet_model_imports pi
       join model_artifacts a on a.id = pi.artifact_id
       where pi.id = ? and pi.status = 'validated'`
    )
    .get(modelId) as ImportArtifactRow | undefined
  if (!row) return null
  return {
    buildId: null,
    versionId: null,
    artifactId: row.artifact_id,
    contentDigest: row.content_digest
  }
}

export function modelUpdateAvailable(
  db: Database.Database,
  modelType: ModelType,
  modelId: string,
  activeArtifactId: string
): boolean {
  const latest = latestModelArtifact(db, modelType, modelId)
  return latest !== null && latest.artifactId !== activeArtifactId
}
