import type Database from 'better-sqlite3'

export interface ModelArtifactSource {
  kind: 'model_build' | 'pet_model_import'
  id: string
}

export interface ModelArtifactInput {
  source: ModelArtifactSource
  bundleId: string
  entry: string
  contentDigest: string
  mocVersion: number
  cubismCoreVersion: string
  runtimeVersion: string
  capabilities: unknown
}

export function insertModelArtifact(db: Database.Database, id: string, input: ModelArtifactInput): string {
  db.prepare(
    `insert into model_artifacts
     (id, source_kind, source_id, model_build_id, bundle_id, entry, content_digest,
      moc_version, cubism_core_version, runtime_version, capabilities_json,
      handed_off_at, handoff_target)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, null)`
  ).run(
    id,
    input.source.kind,
    input.source.id,
    input.source.kind === 'model_build' ? input.source.id : null,
    input.bundleId,
    input.entry,
    input.contentDigest,
    input.mocVersion,
    input.cubismCoreVersion,
    input.runtimeVersion,
    JSON.stringify(input.capabilities)
  )
  return id
}
