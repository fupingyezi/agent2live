import { createLive2DRigDocumentState, hashCanonical, newId, type AssetDto } from '@agent2live/contracts'
import { hashLive2DDocumentState } from '../../src/domains/live2d/state'
import type { RequestIds } from '../../src/platform/services/request-ids'
import type { TestApp } from './app'
import { png } from './files'

const SEED_CONTEXT: RequestIds = { requestId: 'seed-live2d', traceId: 'seed-live2d' }

const EMPTY_CANVAS_TRANSFORM = { scale: 1, offsetX: 0, offsetY: 0, rotationDeg: 0 }

const DOCUMENT_KINDS = ['preparation', 'layers', 'rig'] as const

export interface Live2DM0SeedDocumentIds {
  preparation: string
  layers: string
  rig: string
}

export interface Live2DM0Seed {
  characterId: string
  primaryProjectId: string
  secondaryProjectId: string
  primaryArtVersionIds: [string, string]
  secondaryArtVersionId: string
  primaryPromptVersionId: string
  secondaryPromptVersionId: string
  primaryArtworkAssetId: string
  secondaryArtworkAssetId: string
  live2dProjectId: string
  live2dProjectVersionId: string
  documentIds: Live2DM0SeedDocumentIds
  artProjectRowVersions: { primary: number; secondary: number }
  live2dProjectRowVersion: number
}

function seedPromptVersion(ctx: TestApp, projectId: string, now: number): string {
  const draftId = newId('promptDraft')
  const inputId = newId('promptInput')
  const versionId = newId('promptVersion')
  const contentHash = hashCanonical({ schemaVersion: 'seed-prompt/1', projectId })
  ctx.db
    .prepare(
      `insert into prompt_drafts
       (id, art_project_id, revision, status, state_json, content_hash, created_at, updated_at, row_version)
       values (?, ?, 1, 'committed', '{}', ?, ?, ?, 1)`
    )
    .run(draftId, projectId, contentHash, now, now)
  ctx.db
    .prepare(
      `insert into prompt_input_submissions
       (id, art_project_id, draft_id, revision, requirements_json, created_at, row_version)
       values (?, ?, ?, 1, '[]', ?, 1)`
    )
    .run(inputId, projectId, draftId, now)
  ctx.db
    .prepare(
      `insert into prompt_versions
       (id, art_project_id, input_submission_id, content_json, content_hash, version_number, created_at)
       values (?, ?, ?, '{}', ?, 1, ?)`
    )
    .run(versionId, projectId, inputId, contentHash, now)
  return versionId
}

function seedArtSource(assetId: string, originVersionId: string, projectId: string) {
  return {
    schemaVersion: 'art-source/1' as const,
    kind: 'fork_seed' as const,
    sourceArtVersionId: originVersionId,
    sourceProjectId: projectId,
    forkId: newId('projectFork')
  }
}

function seedValidation(asset: AssetDto): Record<string, unknown> {
  return {
    schemaVersion: 'art-validation/1',
    status: 'passed',
    width: asset.width,
    height: asset.height,
    mediaType: asset.mediaType,
    sha256: asset.sha256
  }
}

function rowVersion(ctx: TestApp, table: 'art_projects' | 'live2d_projects', id: string): number {
  const row = ctx.db.prepare(`select row_version from ${table} where id = ?`).get(id) as
    | { row_version: number }
    | undefined
  if (!row) throw new Error(`missing ${table} row ${id}`)
  return row.row_version
}

function insertSeedDocuments(
  ctx: TestApp,
  versionId: string,
  documentIds: Live2DM0SeedDocumentIds,
  now: number
): void {
  const insertDocument = ctx.db.prepare(
    `insert into live2d_documents
     (id, live2d_project_version_id, kind, state_json, content_hash, created_at, updated_at, row_version)
     values (?, ?, ?, ?, ?, ?, ?, 1)`
  )
  for (const kind of DOCUMENT_KINDS) {
    const state = kind === 'rig' ? createLive2DRigDocumentState() : {}
    insertDocument.run(
      documentIds[kind],
      versionId,
      kind,
      JSON.stringify(state),
      hashLive2DDocumentState(state),
      now,
      now
    )
  }
}

export async function seedLive2DM0(
  ctx: TestApp,
  owner: 'primary' | 'secondary' = 'primary'
): Promise<Live2DM0Seed> {
  const character = ctx.services.characters.create({ title: 'Live2D 测试角色' }, SEED_CONTEXT)
  const primary = ctx.services.projects.create(character.id, { title: '主立绘项目' }, SEED_CONTEXT)
  const secondary = ctx.services.projects.create(character.id, { title: '副立绘项目' }, SEED_CONTEXT)
  const primaryImage = await ctx.services.assets.ingestUpload({
    bytes: await png(320, 480, { r: 196, g: 172, b: 142 }),
    declaredMime: 'image/png',
    originalName: 'primary-artwork.png',
    requestId: SEED_CONTEXT.requestId,
    traceId: SEED_CONTEXT.traceId
  })
  const secondaryImage = await ctx.services.assets.ingestUpload({
    bytes: await png(320, 480, { r: 142, g: 170, b: 204 }),
    declaredMime: 'image/png',
    originalName: 'secondary-artwork.png',
    requestId: SEED_CONTEXT.requestId,
    traceId: SEED_CONTEXT.traceId
  })
  const now = ctx.clock.now()
  const primaryPromptVersionId = seedPromptVersion(ctx, primary.id, now)
  const secondaryPromptVersionId = seedPromptVersion(ctx, secondary.id, now)
  // 种子版本没有更早的立绘可引用，origin 用带项目标识的稳定标记表示这一层级的起点。
  const primaryOrigin = `seed-origin:${primary.id}`
  const secondaryOrigin = `seed-origin:${secondary.id}`
  const primaryFirst = ctx.services.artVersions.insertSeededVersion({
    projectId: primary.id,
    promptVersionId: primaryPromptVersionId,
    originVersionId: primaryOrigin,
    artworkAssetId: primaryImage.asset.id,
    source: seedArtSource(primaryImage.asset.id, primaryOrigin, primary.id),
    validation: seedValidation(primaryImage.asset),
    canvasTransform: { ...EMPTY_CANVAS_TRANSFORM },
    ctx: SEED_CONTEXT
  })
  const primarySecond = ctx.services.artVersions.insertSeededVersion({
    projectId: primary.id,
    promptVersionId: primaryPromptVersionId,
    originVersionId: primaryFirst.id,
    artworkAssetId: primaryImage.asset.id,
    source: seedArtSource(primaryImage.asset.id, primaryFirst.id, primary.id),
    validation: seedValidation(primaryImage.asset),
    canvasTransform: { ...EMPTY_CANVAS_TRANSFORM },
    ctx: SEED_CONTEXT
  })
  const secondaryArt = ctx.services.artVersions.insertSeededVersion({
    projectId: secondary.id,
    promptVersionId: secondaryPromptVersionId,
    originVersionId: secondaryOrigin,
    artworkAssetId: secondaryImage.asset.id,
    source: seedArtSource(secondaryImage.asset.id, secondaryOrigin, secondary.id),
    validation: seedValidation(secondaryImage.asset),
    canvasTransform: { ...EMPTY_CANVAS_TRANSFORM },
    ctx: SEED_CONTEXT
  })
  const activate = ctx.db.prepare(
    `update art_projects
     set active_version_id = ?, stage = 'art_version_active', updated_at = ?, row_version = row_version + 1
     where id = ?`
  )
  activate.run(primarySecond.id, now, primary.id)
  activate.run(secondaryArt.id, now, secondary.id)
  const live2dProjectId = newId('live2dProject')
  const live2dProjectVersionId = newId('live2dProjectVersion')
  const documentIds: Live2DM0SeedDocumentIds = {
    preparation: newId('live2dDocument'),
    layers: newId('live2dDocument'),
    rig: newId('live2dDocument')
  }
  const sourceId = owner === 'primary' ? primarySecond.id : secondaryArt.id
  const seed = ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `insert into live2d_projects
         (id, art_project_id, title, active_version_id, created_at, updated_at, row_version)
         values (?, ?, 'Live2D 制作', null, ?, ?, 1)`
      )
      .run(live2dProjectId, owner === 'primary' ? primary.id : secondary.id, now, now)
    ctx.db
      .prepare(
        `insert into live2d_project_versions
         (id, live2d_project_id, parent_version_id, source_art_version_id, version_number, stage,
          created_at, updated_at, row_version)
         values (?, ?, null, ?, 1, 'preparation', ?, ?, 1)`
      )
      .run(live2dProjectVersionId, live2dProjectId, sourceId, now, now)
    insertSeedDocuments(ctx, live2dProjectVersionId, documentIds, now)
    ctx.db
      .prepare(
        `update live2d_projects
         set active_version_id = ?, updated_at = ?, row_version = row_version + 1
         where id = ?`
      )
      .run(live2dProjectVersionId, now, live2dProjectId)
  })
  seed()
  return {
    characterId: character.id,
    primaryProjectId: primary.id,
    secondaryProjectId: secondary.id,
    primaryArtVersionIds: [primaryFirst.id, primarySecond.id],
    secondaryArtVersionId: secondaryArt.id,
    primaryPromptVersionId,
    secondaryPromptVersionId,
    primaryArtworkAssetId: primaryImage.asset.id,
    secondaryArtworkAssetId: secondaryImage.asset.id,
    live2dProjectId,
    live2dProjectVersionId,
    documentIds,
    artProjectRowVersions: {
      primary: rowVersion(ctx, 'art_projects', primary.id),
      secondary: rowVersion(ctx, 'art_projects', secondary.id)
    },
    live2dProjectRowVersion: rowVersion(ctx, 'live2d_projects', live2dProjectId)
  }
}
