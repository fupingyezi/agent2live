import { describe, expect, it } from 'vitest'
import type { Live2DProjectDto, Live2DProjectVersionDto } from '../api/types'
import { preferredEntryVersion, resolveLive2DEntry, resolveLive2DVersionContext } from '../entry-resolution'

function project(id: string, activeVersionId: string | null): Live2DProjectDto {
  return {
    id,
    artProjectId: 'artp_1',
    title: `项目 ${id}`,
    activeVersionId,
    createdAt: '2026-11-27T08:00:00.000Z',
    updatedAt: '2026-11-27T08:00:00.000Z',
    rowVersion: 1
  }
}

function version(
  id: string,
  live2dProjectId: string,
  sourceArtVersionId: string,
  versionNumber: number
): Live2DProjectVersionDto {
  return {
    id,
    live2dProjectId,
    parentVersionId: null,
    sourceArtVersionId,
    sourceArtVersionNumber: versionNumber,
    versionNumber,
    stage: 'preparation',
    createdAt: '2026-11-27T08:00:00.000Z',
    updatedAt: '2026-11-27T08:00:00.000Z',
    rowVersion: 1
  }
}

describe('resolveLive2DEntry', () => {
  it('offers explicit project creation when the art project has no Live2D project', () => {
    expect(resolveLive2DEntry({ projects: [], artVersionId: 'art_1' })).toEqual({
      kind: 'create-project'
    })
  })

  it('prefers the version matching the requested art version over the active version', () => {
    const l2d = project('l2d_1', 'l2dv_1')
    const resolution = resolveLive2DEntry({
      projects: [
        {
          project: l2d,
          versions: [version('l2dv_1', 'l2d_1', 'art_1', 1), version('l2dv_2', 'l2d_1', 'art_2', 2)]
        }
      ],
      artVersionId: 'art_2'
    })

    expect(resolution).toMatchObject({
      kind: 'version',
      project: { id: 'l2d_1' },
      version: { id: 'l2dv_2' }
    })
  })

  it('falls back to the active version when no art version is requested', () => {
    const resolution = resolveLive2DEntry({
      projects: [
        {
          project: project('l2d_1', 'l2dv_1'),
          versions: [version('l2dv_1', 'l2d_1', 'art_1', 1), version('l2dv_2', 'l2d_1', 'art_2', 2)]
        }
      ],
      artVersionId: null
    })

    expect(resolution).toMatchObject({ kind: 'version', version: { id: 'l2dv_1' } })
  })

  it('falls back to the newest version when the active pointer is empty', () => {
    const resolution = resolveLive2DEntry({
      projects: [
        {
          project: project('l2d_1', null),
          versions: [version('l2dv_1', 'l2d_1', 'art_1', 1), version('l2dv_2', 'l2d_1', 'art_2', 2)]
        }
      ],
      artVersionId: null
    })

    expect(resolution).toMatchObject({ kind: 'version', version: { id: 'l2dv_2' } })
  })

  it('reports a project with no version as a source-version state', () => {
    expect(
      resolveLive2DEntry({
        projects: [{ project: project('l2d_1', null), versions: [] }],
        artVersionId: null
      })
    ).toEqual({ kind: 'missing-version', project: expect.objectContaining({ id: 'l2d_1' }) })
  })

  it('selects the only project whose version matches the art version', () => {
    const resolution = resolveLive2DEntry({
      projects: [
        { project: project('l2d_1', 'l2dv_1'), versions: [version('l2dv_1', 'l2d_1', 'art_1', 1)] },
        { project: project('l2d_2', 'l2dv_2'), versions: [version('l2dv_2', 'l2d_2', 'art_2', 1)] }
      ],
      artVersionId: 'art_2'
    })

    expect(resolution).toMatchObject({
      kind: 'version',
      project: { id: 'l2d_2' },
      version: { id: 'l2dv_2' }
    })
  })

  it('asks the user to pick when several projects share the art version', () => {
    const resolution = resolveLive2DEntry({
      projects: [
        { project: project('l2d_1', 'l2dv_1'), versions: [version('l2dv_1', 'l2d_1', 'art_1', 1)] },
        { project: project('l2d_2', 'l2dv_2'), versions: [version('l2dv_2', 'l2d_2', 'art_1', 1)] }
      ],
      artVersionId: 'art_1'
    })

    expect(resolution.kind).toBe('picker')
    if (resolution.kind !== 'picker') return
    expect(resolution.candidates.map((candidate) => candidate.project.id)).toEqual(['l2d_1', 'l2d_2'])
    expect(resolution.candidates.map((candidate) => candidate.versionId)).toEqual(['l2dv_1', 'l2dv_2'])
  })

  it('asks the user to pick between projects without a matching art version', () => {
    const resolution = resolveLive2DEntry({
      projects: [
        { project: project('l2d_1', 'l2dv_1'), versions: [version('l2dv_1', 'l2d_1', 'art_1', 1)] },
        { project: project('l2d_2', 'l2dv_2'), versions: [version('l2dv_2', 'l2d_2', 'art_2', 1)] }
      ],
      artVersionId: 'art_9'
    })

    expect(resolution).toMatchObject({
      kind: 'picker',
      candidates: [
        { project: { id: 'l2d_1' }, versionId: 'l2dv_1' },
        { project: { id: 'l2d_2' }, versionId: 'l2dv_2' }
      ]
    })
  })
})

describe('preferredEntryVersion', () => {
  it('picks the active version among several versions of the same source', () => {
    const chosen = preferredEntryVersion(
      project('l2d_1', 'l2dv_2'),
      [version('l2dv_1', 'l2d_1', 'art_1', 1), version('l2dv_2', 'l2d_1', 'art_1', 2)],
      'art_1'
    )
    expect(chosen?.id).toBe('l2dv_2')
  })
})

describe('resolveLive2DVersionContext', () => {
  it('accepts a version owned by the requested project', () => {
    expect(
      resolveLive2DVersionContext({
        projectId: 'l2d_1',
        activeVersionId: 'l2dv_1',
        version: { id: 'l2dv_2', live2dProjectId: 'l2d_1' }
      })
    ).toEqual({ kind: 'ok' })
  })

  it('redirects a foreign version back to the project active version', () => {
    expect(
      resolveLive2DVersionContext({
        projectId: 'l2d_1',
        activeVersionId: 'l2dv_1',
        version: { id: 'l2dv_9', live2dProjectId: 'l2d_2' }
      })
    ).toEqual({ kind: 'redirect', versionId: 'l2dv_1' })
  })

  it('reports a missing context when no active version can replace the foreign one', () => {
    expect(
      resolveLive2DVersionContext({
        projectId: 'l2d_1',
        activeVersionId: null,
        version: { id: 'l2dv_9', live2dProjectId: 'l2d_2' }
      })
    ).toEqual({ kind: 'missing' })
  })

  it('redirects a missing version to the active version', () => {
    expect(
      resolveLive2DVersionContext({ projectId: 'l2d_1', activeVersionId: 'l2dv_1', version: null })
    ).toEqual({ kind: 'redirect', versionId: 'l2dv_1' })
  })
})
