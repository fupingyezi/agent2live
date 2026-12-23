import { describe, expect, it } from 'vitest'
import { newId, promptSpecSchema, type PromptSpecV2 } from '@agent2live/contracts'
import { createTestApp } from '../../helpers/app'
import { seedProject, specWithAsset } from '../../helpers/seed-prompt'
import {
  applyPromptConversion,
  deriveFullPrompt,
  preflightPromptConversion,
  specContentHash
} from '../../../src/domains/prompt'

type Ctx = Awaited<ReturnType<typeof createTestApp>>

interface FixtureStates {
  derived: PromptSpecV2
  body: PromptSpecV2
  empty: PromptSpecV2
  normalized: PromptSpecV2
  hashes: { derived: string; body: string; empty: string; normalized: string }
}

interface LegacyFixture {
  projectId: string
  submissionId: string
  derivedVersionId: string
  bodyVersionId: string
  emptyVersionId: string
  normalizedVersionId: string
  derivedDraftId: string
  emptyDraftId: string
  states: FixtureStates
}

function dumpVersion(ctx: Ctx, id: string): { content_json: string; content_hash: string } {
  return ctx.db.prepare('select content_json, content_hash from prompt_versions where id = ?').get(id) as {
    content_json: string
    content_hash: string
  }
}

function dumpDraft(ctx: Ctx, id: string): { state_json: string; content_hash: string; row_version: number } {
  return ctx.db
    .prepare('select state_json, content_hash, row_version from prompt_drafts where id = ?')
    .get(id) as { state_json: string; content_hash: string; row_version: number }
}

function buildStates(parsedBase: PromptSpecV2): FixtureStates {
  const base: PromptSpecV2 = {
    ...parsedBase,
    materialRefs: [],
    blocks: parsedBase.blocks.map((block) => ({ ...block, materialRefs: [], evidence: [] }))
  }
  const derived: PromptSpecV2 = { ...base, fullPrompt: '' }
  const body: PromptSpecV2 = { ...base, fullPrompt: '  手写正文，保持原样。  ' }
  const empty: PromptSpecV2 = { ...base, fullPrompt: '', blocks: [], negativeBlocks: [], materialRefs: [] }
  const normalized: PromptSpecV2 = deriveFullPrompt(derived)
  return {
    derived,
    body,
    empty,
    normalized,
    hashes: {
      derived: specContentHash(derived),
      body: specContentHash(body),
      empty: specContentHash(empty),
      normalized: specContentHash(normalized)
    }
  }
}

function insertDraft(
  ctx: Ctx,
  input: {
    id: string
    projectId: string
    revision: number
    state: PromptSpecV2
    hash: string
    submissionId?: string
  }
): void {
  const now = ctx.clock.now()
  ctx.db
    .prepare(
      `insert into prompt_drafts
       (id, art_project_id, revision, status, state_json, content_hash, input_submission_id,
        base_version_id, created_at, updated_at, row_version)
       values (?, ?, ?, 'committed', ?, ?, ?, null, ?, ?, 1)`
    )
    .run(
      input.id,
      input.projectId,
      input.revision,
      JSON.stringify(input.state),
      input.hash,
      input.submissionId ?? null,
      now,
      now
    )
}

function insertAnchorDraft(ctx: Ctx, projectId: string, empty: PromptSpecV2, hash: string): string {
  const draftId = newId('promptDraft')
  insertDraft(ctx, { id: draftId, projectId, revision: 1, state: empty, hash })
  const submissionId = newId('promptInput')
  ctx.db
    .prepare(
      `insert into prompt_input_submissions
       (id, art_project_id, draft_id, revision, global_notes, requirements_json, created_at, row_version)
       values (?, ?, ?, 1, '', '[]', ?, 1)`
    )
    .run(submissionId, projectId, draftId, ctx.clock.now())
  return submissionId
}

function insertVersion(
  ctx: Ctx,
  input: {
    id: string
    projectId: string
    submissionId: string
    versionNumber: number
    state: PromptSpecV2
    hash: string
  }
): void {
  ctx.db
    .prepare(
      `insert into prompt_versions
       (id, art_project_id, input_submission_id, content_json, content_hash, version_number, created_at)
       values (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.id,
      input.projectId,
      input.submissionId,
      JSON.stringify(input.state),
      input.hash,
      input.versionNumber,
      ctx.clock.now()
    )
}

function insertLegacyVersions(
  ctx: Ctx,
  projectId: string,
  submissionId: string,
  states: FixtureStates
): Pick<LegacyFixture, 'derivedVersionId' | 'bodyVersionId' | 'emptyVersionId' | 'normalizedVersionId'> {
  const ids = {
    derivedVersionId: newId('promptVersion'),
    bodyVersionId: newId('promptVersion'),
    emptyVersionId: newId('promptVersion'),
    normalizedVersionId: newId('promptVersion')
  }
  const entries: Array<[string, number, PromptSpecV2, string]> = [
    [ids.derivedVersionId, 1, states.derived, states.hashes.derived],
    [ids.bodyVersionId, 2, states.body, states.hashes.body],
    [ids.emptyVersionId, 3, states.empty, states.hashes.empty],
    [ids.normalizedVersionId, 4, states.normalized, states.hashes.normalized]
  ]
  for (const [id, versionNumber, state, hash] of entries) {
    insertVersion(ctx, {
      id,
      projectId,
      submissionId,
      versionNumber,
      state: { ...state, contentHash: hash },
      hash
    })
  }
  return ids
}

async function legacyFixture(ctx: Ctx): Promise<LegacyFixture> {
  const { project, asset } = await seedProject(ctx)
  const states = buildStates(promptSpecSchema.parse(specWithAsset(asset.id)))
  const submissionId = insertAnchorDraft(ctx, project.id, states.empty, states.hashes.empty)
  const versionIds = insertLegacyVersions(ctx, project.id, submissionId, states)
  const derivedDraftId = newId('promptDraft')
  ctx.db
    .prepare(
      `insert into prompt_drafts
       (id, art_project_id, revision, status, state_json, content_hash, input_submission_id,
        base_version_id, created_at, updated_at, row_version)
       values (?, ?, 2, 'committed', ?, ?, ?, null, ?, ?, 1)`
    )
    .run(
      derivedDraftId,
      project.id,
      JSON.stringify({ ...states.derived, contentHash: states.hashes.derived }),
      states.hashes.derived,
      submissionId,
      ctx.clock.now(),
      ctx.clock.now()
    )
  const emptyDraftId = newId('promptDraft')
  insertDraft(ctx, {
    id: emptyDraftId,
    projectId: project.id,
    revision: 3,
    state: states.empty,
    hash: states.hashes.empty
  })
  return {
    projectId: project.id,
    submissionId,
    derivedDraftId,
    emptyDraftId,
    states,
    ...versionIds
  }
}

describe('prompt conversion preflight', () => {
  it('classifies stored bodies, empty blocks and derived bodies without writing', async () => {
    const ctx = await createTestApp()
    try {
      const f = await legacyFixture(ctx)
      const before = {
        derived: dumpVersion(ctx, f.derivedVersionId),
        body: dumpVersion(ctx, f.bodyVersionId),
        empty: dumpVersion(ctx, f.emptyVersionId),
        draft: dumpDraft(ctx, f.derivedDraftId)
      }

      const report = preflightPromptConversion(ctx.db)
      expect(report).toMatchObject({
        mode: 'preflight',
        versions: 1,
        drafts: 1,
        storedBodies: 2,
        emptyBlocks: 3,
        derivedBodies: 2,
        versionReads: 4,
        forks: 0,
        skipped: []
      })
      expect(dumpVersion(ctx, f.derivedVersionId)).toEqual(before.derived)
      expect(dumpVersion(ctx, f.bodyVersionId)).toEqual(before.body)
      expect(dumpVersion(ctx, f.emptyVersionId)).toEqual(before.empty)
      expect(dumpDraft(ctx, f.derivedDraftId)).toEqual(before.draft)
    } finally {
      await ctx.close()
    }
  })
})

describe('prompt conversion apply', () => {
  it('writes derived bodies, content hashes and strict read results', async () => {
    const ctx = await createTestApp()
    try {
      const f = await legacyFixture(ctx)
      const applied = applyPromptConversion(ctx.db)
      expect(applied).toMatchObject({ mode: 'apply', versions: 1, drafts: 1, forks: 0, skipped: [] })

      const derivedRow = dumpVersion(ctx, f.derivedVersionId)
      const derivedState = promptSpecSchema.parse(JSON.parse(derivedRow.content_json))
      const expectedPrompt = deriveFullPrompt(f.states.derived).fullPrompt
      expect(derivedState.fullPrompt).toBe(expectedPrompt)
      expect(derivedRow.content_hash).toBe(specContentHash(derivedState))
      expect(derivedState.contentHash).toBe(derivedRow.content_hash)
      expect(derivedRow.content_hash).not.toBe(f.states.hashes.derived)

      const draftRow = dumpDraft(ctx, f.derivedDraftId)
      const draftState = promptSpecSchema.parse(JSON.parse(draftRow.state_json))
      expect(draftState.fullPrompt).toBe(expectedPrompt)
      expect(draftRow.content_hash).toBe(specContentHash(draftState))
      expect(draftRow.row_version).toBe(1)

      const read = ctx.services.versions.get(f.projectId, f.derivedVersionId)
      expect(read.state.fullPrompt).toBe(expectedPrompt)
      expect(read.contentHash).toBe(specContentHash(read.state))
      expect(read.state.blocks).toEqual(f.states.derived.blocks)
    } finally {
      await ctx.close()
    }
  })

  it('keeps stored handwritten bodies and empty blocks while restoring the version trigger', async () => {
    const ctx = await createTestApp()
    try {
      const f = await legacyFixture(ctx)
      const emptyBefore = dumpVersion(ctx, f.emptyVersionId)
      const normalizedBefore = dumpVersion(ctx, f.normalizedVersionId)
      const emptyDraftBefore = dumpDraft(ctx, f.emptyDraftId)
      const bodyBefore = dumpVersion(ctx, f.bodyVersionId)

      applyPromptConversion(ctx.db)
      const bodyRow = dumpVersion(ctx, f.bodyVersionId)
      expect(bodyRow).toEqual(bodyBefore)
      const bodyState = promptSpecSchema.parse(JSON.parse(bodyRow.content_json))
      expect(bodyState.fullPrompt).toBe('手写正文，保持原样。')
      expect(bodyRow.content_hash).toBe(specContentHash(bodyState))
      expect(dumpVersion(ctx, f.emptyVersionId)).toEqual(emptyBefore)
      expect(dumpVersion(ctx, f.normalizedVersionId)).toEqual(normalizedBefore)
      expect(dumpDraft(ctx, f.emptyDraftId)).toEqual(emptyDraftBefore)

      expect(() =>
        ctx.db
          .prepare('update prompt_versions set content_hash = content_hash where id = ?')
          .run(f.derivedVersionId)
      ).toThrow(/PROMPT_VERSION_IMMUTABLE/)
    } finally {
      await ctx.close()
    }
  })
})

describe('prompt conversion idempotency', () => {
  it('leaves converted rows untouched on the second run', async () => {
    const ctx = await createTestApp()
    try {
      const f = await legacyFixture(ctx)
      expect(applyPromptConversion(ctx.db).versions).toBe(1)
      const snapshot = {
        versions: ctx.db
          .prepare('select id, content_json, content_hash from prompt_versions order by id')
          .all(),
        drafts: ctx.db.prepare('select id, state_json, content_hash from prompt_drafts order by id').all()
      }

      const second = applyPromptConversion(ctx.db)
      expect(second).toMatchObject({ mode: 'apply', versions: 0, drafts: 0, forks: 0, skipped: [] })
      expect(second.versionReads).toBe(4)
      expect(
        ctx.db.prepare('select id, content_json, content_hash from prompt_versions order by id').all()
      ).toEqual(snapshot.versions)
      expect(
        ctx.db.prepare('select id, state_json, content_hash from prompt_drafts order by id').all()
      ).toEqual(snapshot.drafts)
    } finally {
      await ctx.close()
    }
  })
})

describe('prompt conversion references and skips', () => {
  it('reports invalid stored states without touching them', async () => {
    const ctx = await createTestApp()
    try {
      const f = await legacyFixture(ctx)
      const badId = newId('promptVersion')
      ctx.db
        .prepare(
          `insert into prompt_versions
           (id, art_project_id, input_submission_id, content_json, content_hash, version_number, created_at)
           values (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(badId, f.projectId, f.submissionId, '{not-json', '0'.repeat(64), 5, ctx.clock.now())
      const before = dumpVersion(ctx, badId)

      const report = applyPromptConversion(ctx.db)
      expect(report.skipped).toEqual([{ kind: 'version', id: badId, reason: 'state_invalid' }])
      expect(dumpVersion(ctx, badId)).toEqual(before)
    } finally {
      await ctx.close()
    }
  })

  it('updates prompt fork source hashes to the converted version hash', async () => {
    const ctx = await createTestApp()
    try {
      const f = await legacyFixture(ctx)
      const forked = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-versions/${f.derivedVersionId}/forks`,
        headers: { ...ctx.auth, 'idempotency-key': 'prompt-conv-fork-0001' },
        payload: { title: '旧版分叉', branchLabel: '旧版分叉' }
      })
      expect(forked.statusCode).toBe(201)
      const fork = forked.json<{ fork: { id: string; sourceHash: string } }>().fork
      expect(fork.sourceHash).toBe(f.states.hashes.derived)

      expect(preflightPromptConversion(ctx.db).forks).toBe(1)
      applyPromptConversion(ctx.db)
      const convertedHash = dumpVersion(ctx, f.derivedVersionId).content_hash
      const forkRow = ctx.db.prepare('select source_hash from project_forks where id = ?').get(fork.id) as {
        source_hash: string
      }
      expect(forkRow.source_hash).toBe(convertedHash)
      expect(forkRow.source_hash).not.toBe(fork.sourceHash)
    } finally {
      await ctx.close()
    }
  })
})

describe('prompt conversion strict reads', () => {
  it('does not backfill stored legacy states outside conversion', async () => {
    const ctx = await createTestApp()
    try {
      const f = await legacyFixture(ctx)
      expect(ctx.services.versions.requireById(f.derivedVersionId).state.fullPrompt).toBe('')
      expect(ctx.services.drafts.requireDraft(f.derivedDraftId).state.fullPrompt).toBe('')
    } finally {
      await ctx.close()
    }
  })
})
