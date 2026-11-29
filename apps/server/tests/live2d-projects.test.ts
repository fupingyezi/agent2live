import { describe, expect, it } from 'vitest'
import type { Live2DProjectDto, Live2DProjectVersionDto } from '@agent2live/contracts'
import type { AppError } from '../src/errors'
import { hashLive2DDocumentState } from '../src/live2d/state'
import type { RequestIds } from '../src/services/request-ids'
import { createTestApp, type TestApp } from './helpers/app'
import { seedLive2DM0, type Live2DM0Seed } from './helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'live2d-projects-test', traceId: 'live2d-projects-test' }

interface HttpProject {
  id: string
  artProjectId: string
  title: string
  activeVersionId: string | null
  createdAt: string
  updatedAt: string
  rowVersion: number
}

interface HttpVersion {
  id: string
  versionNumber: number
  parentVersionId: string | null
  sourceArtVersionId: string
  stage: string
  rowVersion: number
}

interface HttpDocument {
  id: string
  kind: string
  state: Record<string, unknown>
}

interface ProblemJson {
  error: { code: string; details: Record<string, unknown> }
}

function thrownError(run: () => unknown): AppError {
  try {
    run()
  } catch (error) {
    return error as AppError
  }
  throw new Error('expected the call to throw')
}

async function fixture(): Promise<{ ctx: TestApp; seed: Live2DM0Seed }> {
  const ctx = await createTestApp()
  const seed = await seedLive2DM0(ctx)
  return { ctx, seed }
}

function projectOf(ctx: TestApp, projectId: string): Live2DProjectDto {
  return ctx.services.live2dProjects.getProject(projectId)
}

function versionOf(ctx: TestApp, versionId: string): Live2DProjectVersionDto {
  return ctx.services.live2dProjects.getVersion(versionId)
}

describe('live2d projects', () => {
  it('creates version 1 with three empty documents from the active ArtVersion', async () => {
    const { ctx, seed } = await fixture()
    try {
      const project = ctx.services.live2dProjects.createProject(
        seed.primaryProjectId,
        { title: 'Live2D 工作台' },
        IDS
      )
      expect(project).toMatchObject({
        artProjectId: seed.primaryProjectId,
        title: 'Live2D 工作台',
        rowVersion: 2
      })
      expect(project.activeVersionId).not.toBeNull()
      const version = versionOf(ctx, project.activeVersionId!)
      expect(version).toMatchObject({
        live2dProjectId: project.id,
        parentVersionId: null,
        sourceArtVersionId: seed.primaryArtVersionIds[1],
        sourceArtVersionNumber: 2,
        versionNumber: 1,
        stage: 'preparation',
        rowVersion: 1
      })
      const documents = ctx.services.live2dProjects.listDocuments(version.id)
      expect(documents.map((document) => document.kind)).toEqual(['preparation', 'layers', 'rig'])
      for (const document of documents) {
        expect(document.state).toEqual({})
        expect(document.contentHash).toBe(hashLive2DDocumentState({}))
        expect(document.rowVersion).toBe(1)
      }
    } finally {
      await ctx.close()
    }
  })

  it('reports LIVE2D_SOURCE_UNAVAILABLE when the ArtProject has no active ArtVersion', async () => {
    const { ctx, seed } = await fixture()
    try {
      const empty = ctx.services.projects.create(seed.characterId, { title: '未出图项目' }, IDS)
      const withoutArt = thrownError(() => ctx.services.live2dProjects.createProject(empty.id, {}, IDS))
      expect(withoutArt.code).toBe('LIVE2D_SOURCE_UNAVAILABLE')
      expect(withoutArt.details).toEqual({ artProjectId: empty.id })

      const missing = thrownError(() => ctx.services.live2dProjects.createProject('artp_missing', {}, IDS))
      expect(missing.code).toBe('LIVE2D_SOURCE_UNAVAILABLE')
      expect(missing.details).toEqual({ artProjectId: 'artp_missing' })
    } finally {
      await ctx.close()
    }
  })

  it('refuses a source ArtVersion owned by another ArtProject', async () => {
    const { ctx, seed } = await fixture()
    try {
      const project = projectOf(ctx, seed.live2dProjectId)
      const foreign = thrownError(() =>
        ctx.services.live2dProjects.createVersion(
          seed.live2dProjectId,
          { sourceArtVersionId: seed.secondaryArtVersionId, allowDuplicateSource: false },
          project.rowVersion,
          IDS
        )
      )
      expect(foreign.code).toBe('LIVE2D_SOURCE_UNAVAILABLE')
      expect(foreign.details).toEqual({ artProjectId: seed.primaryProjectId })

      const missing = thrownError(() =>
        ctx.services.live2dProjects.createVersion(
          seed.live2dProjectId,
          { sourceArtVersionId: 'av_missing', allowDuplicateSource: false },
          project.rowVersion,
          IDS
        )
      )
      expect(missing.code).toBe('LIVE2D_SOURCE_UNAVAILABLE')
      expect(missing.details).toEqual({ artProjectId: seed.primaryProjectId })
    } finally {
      await ctx.close()
    }
  })

  it('rejects an existing source unless the duplicate branch is explicit', async () => {
    const { ctx, seed } = await fixture()
    try {
      const project = projectOf(ctx, seed.live2dProjectId)
      const duplicate = thrownError(() =>
        ctx.services.live2dProjects.createVersion(
          seed.live2dProjectId,
          {
            sourceArtVersionId: seed.primaryArtVersionIds[1],
            allowDuplicateSource: false
          },
          project.rowVersion,
          IDS
        )
      )
      expect(duplicate.code).toBe('LIVE2D_VERSION_ALREADY_EXISTS')
      expect(duplicate.details).toEqual({
        sourceArtVersionId: seed.primaryArtVersionIds[1],
        existingVersionId: seed.live2dProjectVersionId
      })

      const branch = ctx.services.live2dProjects.createVersion(
        seed.live2dProjectId,
        {
          sourceArtVersionId: seed.primaryArtVersionIds[1],
          allowDuplicateSource: true
        },
        project.rowVersion,
        IDS
      )
      expect(branch.versionNumber).toBe(2)
      expect(branch.parentVersionId).toBe(seed.live2dProjectVersionId)
      expect(projectOf(ctx, seed.live2dProjectId).activeVersionId).toBe(branch.id)
    } finally {
      await ctx.close()
    }
  })

  it('opening a historical version only moves the active pointer', async () => {
    const { ctx, seed } = await fixture()
    try {
      const historical = versionOf(ctx, seed.live2dProjectVersionId)
      const historicalDocuments = ctx.services.live2dProjects.listDocuments(seed.live2dProjectVersionId)
      const initial = projectOf(ctx, seed.live2dProjectId)
      const branch = ctx.services.live2dProjects.createVersion(
        seed.live2dProjectId,
        { sourceArtVersionId: seed.primaryArtVersionIds[0], allowDuplicateSource: false },
        initial.rowVersion,
        IDS
      )
      const afterCreate = projectOf(ctx, seed.live2dProjectId)
      expect(afterCreate.activeVersionId).toBe(branch.id)

      const reopened = ctx.services.live2dProjects.openVersion(
        seed.live2dProjectId,
        seed.live2dProjectVersionId,
        afterCreate.rowVersion,
        IDS
      )
      expect(reopened.activeVersionId).toBe(seed.live2dProjectVersionId)
      expect(reopened.rowVersion).toBe(afterCreate.rowVersion + 1)
      expect(versionOf(ctx, seed.live2dProjectVersionId)).toEqual(historical)
      expect(versionOf(ctx, branch.id)).toMatchObject({
        sourceArtVersionId: seed.primaryArtVersionIds[0],
        stage: 'preparation',
        rowVersion: branch.rowVersion
      })
      expect(ctx.services.live2dProjects.listDocuments(seed.live2dProjectVersionId)).toEqual(
        historicalDocuments
      )
    } finally {
      await ctx.close()
    }
  })

  it('branches from the opened version and lists history newest first', async () => {
    const { ctx, seed } = await fixture()
    try {
      const initial = projectOf(ctx, seed.live2dProjectId)
      const second = ctx.services.live2dProjects.createVersion(
        seed.live2dProjectId,
        { sourceArtVersionId: seed.primaryArtVersionIds[0], allowDuplicateSource: false },
        initial.rowVersion,
        IDS
      )
      ctx.services.live2dProjects.openVersion(
        seed.live2dProjectId,
        seed.live2dProjectVersionId,
        projectOf(ctx, seed.live2dProjectId).rowVersion,
        IDS
      )
      const third = ctx.services.live2dProjects.createVersion(
        seed.live2dProjectId,
        { sourceArtVersionId: seed.primaryArtVersionIds[0], allowDuplicateSource: true },
        projectOf(ctx, seed.live2dProjectId).rowVersion,
        IDS
      )
      expect(third.parentVersionId).toBe(seed.live2dProjectVersionId)
      expect(projectOf(ctx, seed.live2dProjectId).activeVersionId).toBe(third.id)
      const history = ctx.services.live2dProjects.listVersions(seed.live2dProjectId)
      expect(history.map((version) => version.versionNumber)).toEqual([3, 2, 1])
      expect(history.map((version) => version.id)).toEqual([third.id, second.id, seed.live2dProjectVersionId])
    } finally {
      await ctx.close()
    }
  })

  it('guards project revisions and project ownership', async () => {
    const { ctx, seed } = await fixture()
    try {
      const project = projectOf(ctx, seed.live2dProjectId)
      const stale = thrownError(() =>
        ctx.services.live2dProjects.createVersion(
          seed.live2dProjectId,
          { sourceArtVersionId: seed.primaryArtVersionIds[0], allowDuplicateSource: false },
          project.rowVersion + 1,
          IDS
        )
      )
      expect(stale.code).toBe('ROW_VERSION_CONFLICT')

      const other = ctx.services.live2dProjects.createProject(seed.primaryProjectId, {}, IDS)
      const mismatch = thrownError(() =>
        ctx.services.live2dProjects.openVersion(
          seed.live2dProjectId,
          other.activeVersionId!,
          project.rowVersion,
          IDS
        )
      )
      expect(mismatch.code).toBe('LIVE2D_VERSION_MISMATCH')
      expect(mismatch.details).toEqual({
        expectedProjectVersionId: seed.live2dProjectId,
        actualProjectVersionId: other.id
      })

      const unknown = thrownError(() => versionOf(ctx, 'l2dpv_missing'))
      expect(unknown.code).toBe('RESOURCE_NOT_FOUND')
    } finally {
      await ctx.close()
    }
  })

  it('moves forward one step, corrects backward, and treats handed_off as terminal', async () => {
    const { ctx, seed } = await fixture()
    try {
      let current = versionOf(ctx, seed.live2dProjectVersionId)
      for (const stage of ['layers', 'psd', 'rig', 'handoff_ready', 'handed_off'] as const) {
        current = ctx.services.live2dProjects.setStage(current.id, stage, current.rowVersion, IDS)
        expect(current.stage).toBe(stage)
      }
      expect(current.rowVersion).toBe(6)
      const terminal = thrownError(() =>
        ctx.services.live2dProjects.setStage(current.id, 'handoff_ready', current.rowVersion, IDS)
      )
      expect(terminal.code).toBe('REQUEST_INVALID')
      expect(terminal.details).toEqual({ reason: expect.stringContaining('handed_off') })

      const initial = projectOf(ctx, seed.live2dProjectId)
      const branch = ctx.services.live2dProjects.createVersion(
        seed.live2dProjectId,
        { sourceArtVersionId: seed.primaryArtVersionIds[0], allowDuplicateSource: false },
        initial.rowVersion,
        IDS
      )
      const advanced = ctx.services.live2dProjects.setStage(branch.id, 'layers', branch.rowVersion, IDS)
      const advancedAgain = ctx.services.live2dProjects.setStage(advanced.id, 'psd', advanced.rowVersion, IDS)
      const corrected = ctx.services.live2dProjects.setStage(
        advancedAgain.id,
        'preparation',
        advancedAgain.rowVersion,
        IDS
      )
      expect(corrected.stage).toBe('preparation')
      expect(corrected.rowVersion).toBe(4)

      const skip = thrownError(() =>
        ctx.services.live2dProjects.setStage(corrected.id, 'psd', corrected.rowVersion, IDS)
      )
      expect(skip.code).toBe('REQUEST_INVALID')
      const stale = thrownError(() =>
        ctx.services.live2dProjects.setStage(corrected.id, 'layers', corrected.rowVersion + 1, IDS)
      )
      expect(stale.code).toBe('ROW_VERSION_CONFLICT')
    } finally {
      await ctx.close()
    }
  })

  it('records ID-only Live2D events scoped to the owning project', async () => {
    const { ctx, seed } = await fixture()
    try {
      const project = ctx.services.live2dProjects.createProject(
        seed.primaryProjectId,
        { title: '事件项目' },
        IDS
      )
      const version = ctx.services.live2dProjects.createVersion(
        project.id,
        { sourceArtVersionId: seed.primaryArtVersionIds[0], allowDuplicateSource: false },
        project.rowVersion,
        IDS
      )
      ctx.services.live2dProjects.openVersion(
        project.id,
        project.activeVersionId!,
        projectOf(ctx, project.id).rowVersion,
        IDS
      )
      ctx.services.live2dProjects.setStage(version.id, 'layers', version.rowVersion, IDS)

      const events = ctx.eventStore.listAfter(0).filter((event) => event.type.startsWith('live2d.'))
      expect(events.map((event) => event.type)).toEqual([
        'live2d.project.created',
        'live2d.version.created',
        'live2d.version.opened',
        'live2d.stage.changed'
      ])
      expect(events.map((event) => event.scopeKind)).toEqual(['project', 'project', 'project', 'project'])
      expect(events[0]?.scopeId).toBe(seed.primaryProjectId)
      expect(events.slice(1).map((event) => event.scopeId)).toEqual([project.id, project.id, project.id])
      expect(events[0]?.payload).toMatchObject({
        live2dProjectId: project.id,
        versionId: project.activeVersionId,
        sourceArtVersionId: seed.primaryArtVersionIds[1]
      })
      expect(events[1]?.payload).toMatchObject({
        live2dProjectId: project.id,
        versionId: version.id,
        parentVersionId: project.activeVersionId,
        versionNumber: 2
      })
      expect(events[3]?.payload).toMatchObject({
        live2dProjectId: project.id,
        versionId: version.id,
        fromStage: 'preparation',
        toStage: 'layers'
      })
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d project routes', () => {
  it('creates, reads and lists projects with ETag, Location and idempotency', async () => {
    const { ctx, seed } = await fixture()
    try {
      const payload = { title: 'HTTP 工作台' }
      const headers = { ...ctx.auth, 'idempotency-key': 'live2d-create-0001' }
      const created = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${seed.primaryProjectId}/live2d-projects`,
        headers,
        payload
      })
      expect(created.statusCode).toBe(201)
      const project = created.json<HttpProject>()
      expect(project.activeVersionId).not.toBeNull()
      expect(created.headers.location).toBe(`/api/v1/live2d-projects/${project.id}`)
      expect(created.headers.etag).toBe(`"${project.rowVersion}"`)
      expect(Number.isNaN(Date.parse(project.createdAt))).toBe(false)

      const replay = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${seed.primaryProjectId}/live2d-projects`,
        headers,
        payload
      })
      expect(replay.statusCode).toBe(201)
      expect(replay.json<HttpProject>().id).toBe(project.id)

      const fetched = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-projects/${project.id}`,
        headers: ctx.auth
      })
      expect(fetched.statusCode).toBe(200)
      expect(fetched.headers.etag).toBe(`"${project.rowVersion}"`)
      expect(fetched.json<HttpProject>().activeVersionId).toBe(project.activeVersionId)

      const listed = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/art-projects/${seed.primaryProjectId}/live2d-projects`,
        headers: ctx.auth
      })
      expect(listed.statusCode).toBe(200)
      expect(listed.json<{ items: HttpProject[] }>().items.map((item) => item.id)).toContain(project.id)

      const versions = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-projects/${project.id}/versions`,
        headers: ctx.auth
      })
      expect(versions.statusCode).toBe(200)
      expect(versions.json<{ items: HttpVersion[] }>().items.map((version) => version.versionNumber)).toEqual(
        [1]
      )

      const documents = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-project-versions/${project.activeVersionId}/documents`,
        headers: ctx.auth
      })
      expect(documents.statusCode).toBe(200)
      expect(documents.json<{ items: HttpDocument[] }>().items.map((item) => item.kind)).toEqual([
        'preparation',
        'layers',
        'rig'
      ])

      const missingKey = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${seed.primaryProjectId}/live2d-projects`,
        headers: ctx.auth,
        payload: {}
      })
      expect(missingKey.statusCode).toBe(428)
      expect(missingKey.json<ProblemJson>().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED')
    } finally {
      await ctx.close()
    }
  })

  it('creates versions, opens history and advances stages over HTTP', async () => {
    const { ctx, seed } = await fixture()
    try {
      const initial = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-projects/${seed.live2dProjectId}`,
        headers: ctx.auth
      })
      expect(initial.statusCode).toBe(200)
      expect(initial.headers.etag).toBe('"2"')

      const versionsUrl = `/api/v1/live2d-projects/${seed.live2dProjectId}/versions`
      const withoutMatch = await ctx.app.inject({
        method: 'POST',
        url: versionsUrl,
        headers: { ...ctx.auth, 'idempotency-key': 'live2d-version-nomatch' },
        payload: { sourceArtVersionId: seed.primaryArtVersionIds[0] }
      })
      expect(withoutMatch.statusCode).toBe(428)
      expect(withoutMatch.json<ProblemJson>().error.code).toBe('PRECONDITION_REQUIRED')

      const created = await ctx.app.inject({
        method: 'POST',
        url: versionsUrl,
        headers: {
          ...ctx.auth,
          'if-match': '"2"',
          'idempotency-key': 'live2d-version-create-0001'
        },
        payload: { sourceArtVersionId: seed.primaryArtVersionIds[0] }
      })
      expect(created.statusCode).toBe(201)
      const version = created.json<HttpVersion>()
      expect(version).toMatchObject({
        versionNumber: 2,
        parentVersionId: seed.live2dProjectVersionId,
        sourceArtVersionId: seed.primaryArtVersionIds[0],
        stage: 'preparation',
        rowVersion: 1
      })
      expect(created.headers.location).toBe(`/api/v1/live2d-project-versions/${version.id}`)
      expect(created.headers.etag).toBe('"3"')

      const replay = await ctx.app.inject({
        method: 'POST',
        url: versionsUrl,
        headers: {
          ...ctx.auth,
          'if-match': '"2"',
          'idempotency-key': 'live2d-version-create-0001'
        },
        payload: { sourceArtVersionId: seed.primaryArtVersionIds[0] }
      })
      expect(replay.statusCode).toBe(201)
      expect(replay.json<HttpVersion>().id).toBe(version.id)
      expect(replay.headers.etag).toBe('"3"')

      const fetchedVersion = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-project-versions/${version.id}`,
        headers: ctx.auth
      })
      expect(fetchedVersion.statusCode).toBe(200)
      expect(fetchedVersion.headers.etag).toBe('"1"')

      const duplicate = await ctx.app.inject({
        method: 'POST',
        url: versionsUrl,
        headers: {
          ...ctx.auth,
          'if-match': '"3"',
          'idempotency-key': 'live2d-version-duplicate'
        },
        payload: { sourceArtVersionId: seed.primaryArtVersionIds[0] }
      })
      expect(duplicate.statusCode).toBe(409)
      expect(duplicate.json<ProblemJson>().error).toMatchObject({
        code: 'LIVE2D_VERSION_ALREADY_EXISTS',
        details: {
          sourceArtVersionId: seed.primaryArtVersionIds[0],
          existingVersionId: version.id
        }
      })

      const staleOpen = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/live2d-projects/${seed.live2dProjectId}/active-version`,
        headers: { ...ctx.auth, 'if-match': '"2"' },
        payload: { versionId: seed.live2dProjectVersionId }
      })
      expect(staleOpen.statusCode).toBe(409)
      expect(staleOpen.json<ProblemJson>().error.code).toBe('ROW_VERSION_CONFLICT')

      const opened = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/live2d-projects/${seed.live2dProjectId}/active-version`,
        headers: { ...ctx.auth, 'if-match': '"3"' },
        payload: { versionId: seed.live2dProjectVersionId }
      })
      expect(opened.statusCode).toBe(200)
      expect(opened.json<HttpProject>().activeVersionId).toBe(seed.live2dProjectVersionId)
      expect(opened.headers.etag).toBe('"4"')

      const staged = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/live2d-project-versions/${version.id}/stage`,
        headers: { ...ctx.auth, 'if-match': '"1"' },
        payload: { stage: 'layers' }
      })
      expect(staged.statusCode).toBe(200)
      expect(staged.json<HttpVersion>()).toMatchObject({ stage: 'layers', rowVersion: 2 })
      expect(staged.headers.etag).toBe('"2"')

      const invalidStage = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/live2d-project-versions/${version.id}/stage`,
        headers: { ...ctx.auth, 'if-match': '"2"' },
        payload: { stage: 'handed_off' }
      })
      expect(invalidStage.statusCode).toBe(400)
      expect(invalidStage.json<ProblemJson>().error.code).toBe('REQUEST_INVALID')

      const missingStageMatch = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/live2d-project-versions/${version.id}/stage`,
        headers: ctx.auth,
        payload: { stage: 'psd' }
      })
      expect(missingStageMatch.statusCode).toBe(428)
      expect(missingStageMatch.json<ProblemJson>().error.code).toBe('PRECONDITION_REQUIRED')
    } finally {
      await ctx.close()
    }
  })
})
