import { describe, expect, it } from 'vitest'
import {
  LIVE2D_UI_STAGES,
  isLive2DUIStage,
  live2dEntryHref,
  live2dEntryTargetHref,
  live2dHref,
  live2dStageLabel,
  live2dVersionSwitchTarget,
  parseLive2DViewState,
  stageForProjectStage,
  stageRailSteps
} from './view-state'

describe('stageForProjectStage', () => {
  it('maps every persisted version stage to one of the four workbench pages', () => {
    expect(stageForProjectStage('preparation')).toBe('prepare')
    expect(stageForProjectStage('layers')).toBe('layers')
    expect(stageForProjectStage('psd')).toBe('psd')
    expect(stageForProjectStage('rig')).toBe('rig')
    expect(stageForProjectStage('handoff_ready')).toBe('rig')
    expect(stageForProjectStage('handed_off')).toBe('rig')
  })

  it('falls back to the preparation page for unknown, missing or empty stages', () => {
    expect(stageForProjectStage('separation')).toBe('prepare')
    expect(stageForProjectStage(null)).toBe('prepare')
    expect(stageForProjectStage(undefined)).toBe('prepare')
    expect(stageForProjectStage('')).toBe('prepare')
  })
})

describe('stageRailSteps', () => {
  it('marks earlier pages complete and later pages upcoming from the persisted stage', () => {
    expect(stageRailSteps('psd')).toEqual([
      { id: 'prepare', label: '准备', status: 'complete' },
      { id: 'layers', label: '图层', status: 'complete' },
      { id: 'psd', label: 'PSD', status: 'current' },
      { id: 'rig', label: '绑定', status: 'upcoming' }
    ])
  })

  it('keeps the rig page current for handoff stages and prepare for unknown ones', () => {
    expect(stageRailSteps('handed_off').map((step) => step.status)).toEqual([
      'complete',
      'complete',
      'complete',
      'current'
    ])
    expect(stageRailSteps(null)[0]).toMatchObject({ id: 'prepare', status: 'current' })
  })
})

describe('live2dStageLabel', () => {
  it('labels every persisted stage for the history list', () => {
    expect(live2dStageLabel('preparation')).toBe('准备')
    expect(live2dStageLabel('layers')).toBe('图层')
    expect(live2dStageLabel('psd')).toBe('PSD')
    expect(live2dStageLabel('rig')).toBe('绑定')
    expect(live2dStageLabel('handoff_ready')).toBe('待交付')
    expect(live2dStageLabel('handed_off')).toBe('已交付')
  })

  it('falls back without breaking rows for unknown or missing stages', () => {
    expect(live2dStageLabel('separation')).toBe('separation')
    expect(live2dStageLabel(null)).toBe('未知阶段')
  })
})

describe('live2dVersionSwitchTarget', () => {
  it('lands on the stage persisted by the selected version', () => {
    const target = live2dVersionSwitchTarget({
      characterId: 'chr_1',
      projectId: 'lp_1',
      versionId: 'l2dv_9',
      versionStage: 'psd'
    })

    expect(target).toMatchObject({ versionId: 'l2dv_9', stage: 'psd' })
    const url = new URL(target.href, 'http://studio.local')
    expect(url.pathname).toBe('/characters/chr_1/live2d')
    expect(url.searchParams.get('project')).toBe('lp_1')
    expect(url.searchParams.get('version')).toBe('l2dv_9')
    expect(url.searchParams.get('stage')).toBe('psd')
  })

  it('maps handoff stages to the rig page and unknown stages to prepare', () => {
    expect(
      live2dVersionSwitchTarget({
        characterId: 'chr_1',
        projectId: 'lp_1',
        versionId: 'l2dv_10',
        versionStage: 'handoff_ready'
      }).stage
    ).toBe('rig')
    expect(
      live2dVersionSwitchTarget({
        characterId: 'chr_1',
        projectId: 'lp_1',
        versionId: 'l2dv_11',
        versionStage: null
      }).stage
    ).toBe('prepare')
  })
})

describe('live2dHref', () => {
  it('keeps project and version selection in every stage link', () => {
    for (const stage of LIVE2D_UI_STAGES) {
      const href = live2dHref({
        characterId: 'chr_1',
        projectId: 'lp_1',
        versionId: 'l2dv_1',
        stage
      })
      const url = new URL(href, 'http://studio.local')
      expect(url.pathname).toBe('/characters/chr_1/live2d')
      expect(url.searchParams.get('project')).toBe('lp_1')
      expect(url.searchParams.get('version')).toBe('l2dv_1')
      expect(url.searchParams.get('stage')).toBe(stage)
    }
  })

  it('omits the version parameter when no version is selected', () => {
    const url = new URL(
      live2dHref({ characterId: 'chr_1', projectId: 'lp_1', stage: 'prepare' }),
      'http://studio.local'
    )
    expect(url.searchParams.has('version')).toBe(false)
    expect(url.searchParams.get('project')).toBe('lp_1')
    expect(url.searchParams.get('stage')).toBe('prepare')
  })
})

describe('live2dEntryHref', () => {
  it('carries the art project and art version so the route can resolve the Live2D project', () => {
    const url = new URL(
      live2dEntryHref({ characterId: 'chr_1', artProjectId: 'artp_1', artVersionId: 'art_2' }),
      'http://studio.local'
    )
    expect(url.pathname).toBe('/characters/chr_1/live2d')
    expect(url.searchParams.get('artProject')).toBe('artp_1')
    expect(url.searchParams.get('artVersion')).toBe('art_2')
    expect(url.searchParams.get('stage')).toBe('prepare')
    expect(url.searchParams.has('project')).toBe(false)
  })

  it('omits the art version when the entry only knows the art project', () => {
    const url = new URL(
      live2dEntryHref({ characterId: 'chr_1', artProjectId: 'artp_1' }),
      'http://studio.local'
    )
    expect(url.searchParams.get('artProject')).toBe('artp_1')
    expect(url.searchParams.has('artVersion')).toBe(false)
  })
})

describe('live2dEntryTargetHref', () => {
  it('replaces entry parameters with resolved project and version parameters', () => {
    const url = new URL(
      live2dEntryTargetHref({ characterId: 'chr_1', projectId: 'l2d_1', versionId: 'l2dv_1' }),
      'http://studio.local'
    )
    expect(url.searchParams.get('project')).toBe('l2d_1')
    expect(url.searchParams.get('version')).toBe('l2dv_1')
    expect(url.searchParams.get('stage')).toBe('prepare')
    expect(url.searchParams.has('artProject')).toBe(false)
    expect(url.searchParams.has('artVersion')).toBe(false)
  })
})

describe('parseLive2DViewState', () => {
  it('reads project, version and a known stage from the query string', () => {
    const state = parseLive2DViewState(new URLSearchParams('project=lp_1&version=l2dv_1&stage=psd'))
    expect(state).toEqual({
      projectId: 'lp_1',
      versionId: 'l2dv_1',
      artProjectId: null,
      artVersionId: null,
      stage: 'psd'
    })
  })

  it('reads art project and art version entry parameters', () => {
    const state = parseLive2DViewState(new URLSearchParams('artProject=artp_1&artVersion=art_2&stage=rig'))
    expect(state).toMatchObject({
      projectId: null,
      versionId: null,
      artProjectId: 'artp_1',
      artVersionId: 'art_2',
      stage: 'rig'
    })
  })

  it('falls back to prepare when the stage is unknown or absent', () => {
    expect(parseLive2DViewState(new URLSearchParams('project=lp_1&stage=unknown')).stage).toBe('prepare')
    expect(parseLive2DViewState(new URLSearchParams('project=lp_1')).stage).toBe('prepare')
  })

  it('keeps every identifier as null when the query string omits them', () => {
    expect(parseLive2DViewState(new URLSearchParams())).toEqual({
      projectId: null,
      versionId: null,
      artProjectId: null,
      artVersionId: null,
      stage: 'prepare'
    })
  })

  it('treats empty project, version and art parameters as missing', () => {
    expect(
      parseLive2DViewState(new URLSearchParams('project=&version=&artProject=&artVersion=&stage=rig'))
    ).toEqual({
      projectId: null,
      versionId: null,
      artProjectId: null,
      artVersionId: null,
      stage: 'rig'
    })
  })

  it('only accepts the four user-facing stages', () => {
    expect(LIVE2D_UI_STAGES).toEqual(['prepare', 'layers', 'psd', 'rig'])
    for (const stage of LIVE2D_UI_STAGES) expect(isLive2DUIStage(stage)).toBe(true)
    expect(isLive2DUIStage('preparation')).toBe(false)
    expect(isLive2DUIStage(null)).toBe(false)
  })
})
