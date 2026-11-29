import type { Live2DProjectDto, Live2DProjectVersionDto } from './api/types'

/** 入口解析的输入：项目与它当前可见的版本列表成对出现，避免跨项目猜测版本。 */
export interface Live2DEntrySnapshot {
  project: Live2DProjectDto
  versions: Live2DProjectVersionDto[]
}

export interface Live2DEntryCandidate {
  project: Live2DProjectDto
  versionId: string | null
}

export type Live2DEntryResolution =
  | { kind: 'version'; project: Live2DProjectDto; version: Live2DProjectVersionDto }
  | { kind: 'picker'; candidates: Live2DEntryCandidate[] }
  | { kind: 'create-project' }
  | { kind: 'missing-version'; project: Live2DProjectDto }

export type Live2DVersionContextResolution =
  | { kind: 'ok' }
  | { kind: 'redirect'; versionId: string }
  | { kind: 'missing' }

/**
 * 版本选择优先匹配来源立绘：活动指针只在没有指定来源时兜底，
 * 同一来源存在多版时取活动版或最新的版本号，保证深链落到确定的一行。
 */
export function preferredEntryVersion(
  project: Live2DProjectDto,
  versions: readonly Live2DProjectVersionDto[],
  artVersionId: string | null
): Live2DProjectVersionDto | null {
  const matching =
    artVersionId === null ? [] : versions.filter((version) => version.sourceArtVersionId === artVersionId)
  const pool = matching.length > 0 ? matching : versions
  const active = pool.find((version) => version.id === project.activeVersionId)
  if (active) return active
  const sorted = [...pool].sort((left, right) => right.versionNumber - left.versionNumber)
  return sorted[0] ?? null
}

/**
 * 单个美术项目可能对应多个 Live2D 项目；有唯一来源匹配时直接进入，
 * 多项目冲突交给用户选择，没有任何项目时才提供显式创建入口。
 */
export function resolveLive2DEntry(input: {
  projects: readonly Live2DEntrySnapshot[]
  artVersionId: string | null
}): Live2DEntryResolution {
  const { projects, artVersionId } = input
  if (projects.length === 0) return { kind: 'create-project' }

  if (artVersionId !== null) {
    const matching = projects.flatMap((snapshot) => {
      const version = snapshot.versions.find((candidate) => candidate.sourceArtVersionId === artVersionId)
      return version ? [{ project: snapshot.project, versionId: version.id }] : []
    })
    if (matching.length === 1) {
      const candidate = matching[0]
      const snapshot = candidate
        ? projects.find((item) => item.project.id === candidate.project.id)
        : undefined
      const version = snapshot
        ? preferredEntryVersion(snapshot.project, snapshot.versions, artVersionId)
        : null
      if (snapshot && version) return { kind: 'version', project: snapshot.project, version }
    }
    if (matching.length > 1) return { kind: 'picker', candidates: matching }
  }

  if (projects.length > 1) {
    return {
      kind: 'picker',
      candidates: projects.map((snapshot) => ({
        project: snapshot.project,
        versionId: preferredEntryVersion(snapshot.project, snapshot.versions, artVersionId)?.id ?? null
      }))
    }
  }

  const [snapshot] = projects
  if (!snapshot) return { kind: 'create-project' }
  const version = preferredEntryVersion(snapshot.project, snapshot.versions, artVersionId)
  if (version) return { kind: 'version', project: snapshot.project, version }
  return { kind: 'missing-version', project: snapshot.project }
}

/**
 * 深链允许单独给出 project 与 version；加载后必须验证归属，
 * 否则版本修改会被写到错误的项目上下文。归属不符时退回项目活动版本。
 */
export function resolveLive2DVersionContext(input: {
  projectId: string
  activeVersionId: string | null
  version: { id: string; live2dProjectId: string } | null
}): Live2DVersionContextResolution {
  if (input.version === null) {
    return input.activeVersionId
      ? { kind: 'redirect', versionId: input.activeVersionId }
      : { kind: 'missing' }
  }
  if (input.version.live2dProjectId === input.projectId) return { kind: 'ok' }
  return input.activeVersionId ? { kind: 'redirect', versionId: input.activeVersionId } : { kind: 'missing' }
}
