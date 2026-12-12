import { describe, expect, it } from 'vitest'
import type { ProblemDetails } from '@studio/api'
import { ApiError } from '@studio/api'
import {
  cancelSourceSwitch,
  duplicateSourceVersionId,
  resolveSourceSwitch,
  sourceSwitchErrorMessage,
  sourceSwitchRequest,
  sourceSwitchTarget,
  sourceVersionCreatePayload
} from '../source-switch'

const historicalVersions = [
  { id: 'l2dv_1', sourceArtVersionId: 'art_1' },
  { id: 'l2dv_2', sourceArtVersionId: 'art_2' }
]

function live2dProblem(overrides: {
  code?: string
  status?: number
  details?: Record<string, unknown>
}): ProblemDetails {
  const { code = 'SYS_INTERNAL', status = 500, details = {} } = overrides
  return {
    type: 'about:blank',
    title: '操作失败',
    status,
    detail: '请求失败',
    instance: '/api/v1/live2d-projects/lp_1/versions',
    schemaVersion: 'error/1',
    requestId: 'req_test_1',
    traceId: 'trace_test_1',
    retryable: false,
    retryAfterMs: null,
    error: {
      code,
      category: 'conflict',
      severity: 'warning',
      messageKey: 'test.failure',
      userAction: 'refresh_resource',
      details,
      fieldErrors: []
    },
    supportId: ''
  }
}

describe('resolveSourceSwitch', () => {
  it('keeps the current version when the active artwork is already its source', () => {
    expect(
      resolveSourceSwitch({
        currentSourceArtVersionId: 'art_2',
        activeArtVersionId: 'art_2',
        historicalVersions
      })
    ).toStrictEqual({ kind: 'keep' })
  })

  it('keeps the current version when the project has no active artwork', () => {
    expect(
      resolveSourceSwitch({
        currentSourceArtVersionId: 'art_1',
        activeArtVersionId: null,
        historicalVersions
      })
    ).toStrictEqual({ kind: 'keep' })
  })

  it('opens the historical version that already uses the new source', () => {
    expect(
      resolveSourceSwitch({
        currentSourceArtVersionId: 'art_1',
        activeArtVersionId: 'art_2',
        historicalVersions
      })
    ).toStrictEqual({ kind: 'open-existing', versionId: 'l2dv_2', artVersionId: 'art_2' })
  })

  it('asks to create when no historical version uses the new source', () => {
    const decision = resolveSourceSwitch({
      currentSourceArtVersionId: 'art_1',
      activeArtVersionId: 'art_3',
      historicalVersions
    })

    expect(decision).toStrictEqual({ kind: 'ask-create', artVersionId: 'art_3' })
    expect(decision).not.toHaveProperty('duplicateVersionId')
  })

  it('represents an explicitly confirmed duplicate as a retry-create decision', () => {
    expect(
      resolveSourceSwitch({
        currentSourceArtVersionId: 'art_1',
        activeArtVersionId: 'art_2',
        historicalVersions,
        allowDuplicateSource: true
      })
    ).toStrictEqual({ kind: 'ask-create', artVersionId: 'art_2', duplicateVersionId: 'l2dv_2' })
  })
})

describe('sourceSwitchRequest', () => {
  const createDecision = resolveSourceSwitch({
    currentSourceArtVersionId: 'art_1',
    activeArtVersionId: 'art_3',
    historicalVersions
  })

  it('produces no request for keep or an explicit cancel', () => {
    const keepDecision = resolveSourceSwitch({
      currentSourceArtVersionId: 'art_1',
      activeArtVersionId: 'art_1',
      historicalVersions
    })

    expect(sourceSwitchRequest(keepDecision)).toBeNull()
    expect(sourceSwitchRequest(cancelSourceSwitch())).toBeNull()
  })

  it('maps open-existing to the historical version id', () => {
    const decision = resolveSourceSwitch({
      currentSourceArtVersionId: 'art_1',
      activeArtVersionId: 'art_2',
      historicalVersions
    })

    expect(sourceSwitchRequest(decision)).toStrictEqual({ kind: 'open', versionId: 'l2dv_2' })
  })

  it('creates without allowing duplicates until the user confirms', () => {
    expect(sourceSwitchRequest(createDecision, false)).toStrictEqual({
      kind: 'create',
      payload: { sourceArtVersionId: 'art_3', allowDuplicateSource: false }
    })
  })

  it('sends allowDuplicateSource only after explicit confirmation of an existing duplicate', () => {
    const duplicateDecision = resolveSourceSwitch({
      currentSourceArtVersionId: 'art_1',
      activeArtVersionId: 'art_2',
      historicalVersions,
      allowDuplicateSource: true
    })

    expect(sourceSwitchRequest(duplicateDecision, false)).toStrictEqual({
      kind: 'create',
      payload: { sourceArtVersionId: 'art_2', allowDuplicateSource: false }
    })
    expect(sourceSwitchRequest(duplicateDecision, true)).toStrictEqual({
      kind: 'create',
      payload: { sourceArtVersionId: 'art_2', allowDuplicateSource: true }
    })
  })

  it('never marks a payload as duplicate when no existing version was reported', () => {
    expect(sourceVersionCreatePayload('art_3', undefined, true)).toStrictEqual({
      sourceArtVersionId: 'art_3',
      allowDuplicateSource: false
    })
    expect(sourceVersionCreatePayload('art_2', 'l2dv_2', true)).toStrictEqual({
      sourceArtVersionId: 'art_2',
      allowDuplicateSource: true
    })
  })
})

describe('sourceSwitchTarget', () => {
  it('opens the selected version on the prepare stage', () => {
    const target = sourceSwitchTarget({ characterId: 'chr_1', projectId: 'lp_1', versionId: 'l2dv_9' })

    expect(target).toMatchObject({ versionId: 'l2dv_9', stage: 'prepare' })
    const url = new URL(target.href, 'http://studio.local')
    expect(url.pathname).toBe('/characters/chr_1/live2d')
    expect(url.searchParams.get('project')).toBe('lp_1')
    expect(url.searchParams.get('version')).toBe('l2dv_9')
    expect(url.searchParams.get('stage')).toBe('prepare')
  })
})

describe('duplicateSourceVersionId', () => {
  it('reads the existing version id from a duplicate-source conflict', () => {
    const error = new ApiError(
      live2dProblem({
        code: 'LIVE2D_VERSION_ALREADY_EXISTS',
        status: 409,
        details: { sourceArtVersionId: 'art_2', existingVersionId: 'l2dv_2' }
      })
    )

    expect(duplicateSourceVersionId(error)).toBe('l2dv_2')
  })

  it('ignores other API errors and non-API failures', () => {
    expect(
      duplicateSourceVersionId(new ApiError(live2dProblem({ code: 'RESOURCE_STALE', status: 409 })))
    ).toBeNull()
    expect(duplicateSourceVersionId(new Error('boom'))).toBeNull()
    expect(duplicateSourceVersionId(null)).toBeNull()
  })

  it('rejects a conflict without a usable version id', () => {
    const error = new ApiError(
      live2dProblem({
        code: 'LIVE2D_VERSION_ALREADY_EXISTS',
        status: 409,
        details: { existingVersionId: '' }
      })
    )

    expect(duplicateSourceVersionId(error)).toBeNull()
  })
})

describe('sourceSwitchErrorMessage', () => {
  it('returns null when there is no error and keeps short messages intact', () => {
    expect(sourceSwitchErrorMessage(null)).toBeNull()
    expect(sourceSwitchErrorMessage(new Error('切换失败'))).toBe('切换失败')
  })

  it('bounds long messages to a readable excerpt', () => {
    const message = sourceSwitchErrorMessage(new Error('x'.repeat(500)))

    expect(message).not.toBeNull()
    expect(message!.length).toBeLessThanOrEqual(200)
    expect(message!.endsWith('…')).toBe(true)
  })
})
