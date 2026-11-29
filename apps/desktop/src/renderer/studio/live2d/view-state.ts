import type { Live2DStage } from './api/types'

/** 工作台只有四个页面；制作阶段的交接状态也收敛到最后一页。 */
export const LIVE2D_UI_STAGES = ['prepare', 'layers', 'psd', 'rig'] as const

export type Live2DUIStage = (typeof LIVE2D_UI_STAGES)[number]

/** 四个页面的导航文案，也是阶段导轨的固定顺序。 */
export const LIVE2D_UI_STAGE_LABELS: Record<Live2DUIStage, string> = {
  prepare: '准备',
  layers: '图层',
  psd: 'PSD',
  rig: '绑定'
}

const PERSISTED_STAGE_LABELS: Record<Live2DStage, string> = {
  preparation: '准备',
  layers: '图层',
  psd: 'PSD',
  rig: '绑定',
  handoff_ready: '待交付',
  handed_off: '已交付'
}

export type Live2DStageRailStatus = 'complete' | 'current' | 'upcoming'

export interface Live2DStageRailStep {
  id: Live2DUIStage
  label: string
  status: Live2DStageRailStatus
}

export interface Live2DViewState {
  projectId: string | null
  versionId: string | null
  /** 入口来自美术项目/立绘版本；深链同时保存两级标识，解析后再收敛到 Live2D 项目。 */
  artProjectId: string | null
  artVersionId: string | null
  stage: Live2DUIStage
}

export interface Live2DHrefInput {
  characterId: string
  projectId?: string | null
  versionId?: string | null
  artProjectId?: string | null
  artVersionId?: string | null
  stage: Live2DUIStage
}

export interface Live2DEntryHrefInput {
  characterId: string
  artProjectId: string
  artVersionId?: string | null
}

export interface Live2DEntryTargetInput {
  characterId: string
  projectId: string
  versionId?: string | null
}

export interface Live2DVersionSwitchInput {
  characterId: string
  projectId: string
  versionId: string
  versionStage: string | null | undefined
}

export interface Live2DVersionSwitchTarget {
  versionId: string
  stage: Live2DUIStage
  href: string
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

/** 持久化阶段只用于展示文案；未知值保留原值方便排查数据问题。 */
export function live2dStageLabel(stage: string | null | undefined): string {
  if (!stage) return '未知阶段'
  return PERSISTED_STAGE_LABELS[stage as Live2DStage] ?? stage
}

/** 轨道表达制作进度，与当前浏览的页面分离，避免查看后续页时把进度提前。 */
export function stageRailSteps(stage: string | null | undefined): Live2DStageRailStep[] {
  const currentIndex = LIVE2D_UI_STAGES.indexOf(stageForProjectStage(stage))
  return LIVE2D_UI_STAGES.map((id, index) => ({
    id,
    label: LIVE2D_UI_STAGE_LABELS[id],
    status: index < currentIndex ? 'complete' : index === currentIndex ? 'current' : 'upcoming'
  }))
}

/** 版本为空时省略参数，让路由层按项目的活动版本解析。 */
export function live2dHref(input: Live2DHrefInput): string {
  const params = new URLSearchParams()
  if (input.projectId) params.set('project', input.projectId)
  if (input.versionId) params.set('version', input.versionId)
  if (input.artProjectId) params.set('artProject', input.artProjectId)
  if (input.artVersionId) params.set('artVersion', input.artVersionId)
  params.set('stage', input.stage)
  return `/characters/${encodeURIComponent(input.characterId)}/live2d?${params.toString()}`
}

/** 入口链接只带美术项目与来源版本；Live2D 项目和版本由路由层解析。 */
export function live2dEntryHref(input: Live2DEntryHrefInput): string {
  return live2dHref({
    characterId: input.characterId,
    artProjectId: input.artProjectId,
    artVersionId: input.artVersionId ?? null,
    stage: 'prepare'
  })
}

/** 解析出 Live2D 项目后回到常规深链，入口参数不再参与后续导航。 */
export function live2dEntryTargetHref(input: Live2DEntryTargetInput): string {
  return live2dHref({
    characterId: input.characterId,
    projectId: input.projectId,
    versionId: input.versionId ?? null,
    stage: 'prepare'
  })
}

/** 打开历史版本按目标版本自己的阶段落地，不继承当前页面的阶段。 */
export function live2dVersionSwitchTarget(input: Live2DVersionSwitchInput): Live2DVersionSwitchTarget {
  const stage = stageForProjectStage(input.versionStage)
  return {
    versionId: input.versionId,
    stage,
    href: live2dHref({
      characterId: input.characterId,
      projectId: input.projectId,
      versionId: input.versionId,
      stage
    })
  }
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
    artProjectId: presentParam(searchParams, 'artProject'),
    artVersionId: presentParam(searchParams, 'artVersion'),
    stage: isLive2DUIStage(stage) ? stage : 'prepare'
  }
}
