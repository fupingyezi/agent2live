/** 工作台只有四个页面；制作阶段的交接状态也收敛到最后一页。 */
export const LIVE2D_UI_STAGES = ['prepare', 'layers', 'psd', 'rig'] as const

export type Live2DUIStage = (typeof LIVE2D_UI_STAGES)[number]

export interface Live2DViewState {
  projectId: string | null
  versionId: string | null
  stage: Live2DUIStage
}

export interface Live2DHrefInput {
  characterId: string
  projectId: string
  versionId?: string | null
  stage: Live2DUIStage
}

export function isLive2DUIStage(value: string | null): value is Live2DUIStage {
  return value !== null && (LIVE2D_UI_STAGES as readonly string[]).includes(value)
}

/** 持久化阶段决定用户落在哪一页；未知值只退回准备页而不阻断深链。 */
export function stageForProjectStage(stage: string | null | undefined): Live2DUIStage {
  switch (stage) {
    case 'preparation':
      return 'prepare'
    case 'layers':
      return 'layers'
    case 'psd':
      return 'psd'
    case 'rig':
    case 'handoff_ready':
    case 'handed_off':
      return 'rig'
    default:
      return 'prepare'
  }
}

/** 版本为空时省略参数，让路由层按项目的活动版本解析。 */
export function live2dHref(input: Live2DHrefInput): string {
  const params = new URLSearchParams()
  params.set('project', input.projectId)
  if (input.versionId) params.set('version', input.versionId)
  params.set('stage', input.stage)
  return `/characters/${encodeURIComponent(input.characterId)}/live2d?${params.toString()}`
}

function presentParam(searchParams: URLSearchParams, name: string): string | null {
  const value = searchParams.get(name)
  return value === null || value.length === 0 ? null : value
}

/** 查询参数是深链的唯一状态源；空值与非法阶段都按缺省处理。 */
export function parseLive2DViewState(searchParams: URLSearchParams): Live2DViewState {
  const stage = searchParams.get('stage')
  return {
    projectId: presentParam(searchParams, 'project'),
    versionId: presentParam(searchParams, 'version'),
    stage: isLive2DUIStage(stage) ? stage : 'prepare'
  }
}
