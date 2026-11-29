import React from 'react'
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, EmptyState, type EmptyProps } from '@agent2live/design-system'
import { getCharacter, queryKeys } from '@studio/api'
import { StudioError, StudioLoading } from '@studio/components'
import { Live2DWorkbenchShell } from './Live2DWorkbenchShell/Live2DWorkbenchShell'
import { live2dKeys } from './api/keys'
import { openLive2DVersion } from './api/mutations'
import { getLive2DProject, getLive2DVersion, listLive2DVersions } from './api/queries'
import type { Live2DProjectDto } from './api/types'
import {
  LIVE2D_UI_STAGE_LABELS,
  live2dHref,
  live2dVersionSwitchTarget,
  parseLive2DViewState
} from './view-state'

interface OpenVersionInput {
  project: Live2DProjectDto
  versionId: string
  versionStage: string | null
}

/** 工作台入口：先稳定深链上的项目、版本和阶段，再按阶段渲染对应页面。 */
export const Live2DRoutes: React.FC<EmptyProps> = () => {
  const { characterId } = useParams<{ characterId: string }>()
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const view = parseLive2DViewState(searchParams)
  const projectId = view.projectId
  const id = characterId ?? ''

  const characterQuery = useQuery({
    queryKey: queryKeys.character(id),
    queryFn: ({ signal }) => getCharacter(id, signal),
    enabled: Boolean(id)
  })

  const projectQuery = useQuery({
    queryKey: live2dKeys.project(projectId ?? ''),
    queryFn: ({ signal }) => {
      if (!projectId) throw new Error('project id is missing')
      return getLive2DProject(projectId, signal)
    },
    enabled: Boolean(projectId)
  })

  const versionsQuery = useQuery({
    queryKey: live2dKeys.versions(projectId ?? ''),
    queryFn: ({ signal }) => {
      if (!projectId) throw new Error('project id is missing')
      return listLive2DVersions(projectId, signal)
    },
    enabled: Boolean(projectId)
  })

  const activeVersionId = view.versionId ?? projectQuery.data?.activeVersionId ?? null

  const versionQuery = useQuery({
    queryKey: live2dKeys.version(activeVersionId ?? ''),
    queryFn: ({ signal }) => {
      if (!activeVersionId) throw new Error('version id is missing')
      return getLive2DVersion(activeVersionId, signal)
    },
    enabled: Boolean(activeVersionId)
  })

  const openVersionMutation = useMutation({
    mutationFn: (input: OpenVersionInput) =>
      openLive2DVersion(input.project.id, input.versionId, input.project.rowVersion),
    onSuccess: (project, input) => {
      queryClient.setQueryData(live2dKeys.project(project.id), project)
      void queryClient.invalidateQueries({ queryKey: live2dKeys.versions(project.id) })
      const href = input.versionStage
        ? live2dVersionSwitchTarget({
            characterId: id,
            projectId: project.id,
            versionId: input.versionId,
            versionStage: input.versionStage
          }).href
        : live2dHref({
            characterId: id,
            projectId: project.id,
            versionId: input.versionId,
            stage: view.stage
          })
      navigate(href)
    }
  })

  if (!characterId) return <Navigate to="/" replace />

  if (!projectId) {
    return (
      <div
        className="studio-page"
        data-testid="live2d-shell"
        data-character-id={id}
        data-project-id=""
        data-version-id=""
        data-stage={view.stage}
      >
        <EmptyState
          icon="L2D"
          title="尚未选择美术项目"
          description="先在角色驾驶舱打开一个美术项目，再进入 Live2D 工作台。"
          action={
            <Button asChild>
              <Link to={`/characters/${encodeURIComponent(id)}`}>返回角色驾驶舱</Link>
            </Button>
          }
        />
      </div>
    )
  }

  if (projectQuery.isPending) {
    return (
      <div className="studio-page" data-testid="live2d-shell" data-project-id={projectId}>
        <StudioLoading label="正在加载 Live2D 项目…" />
      </div>
    )
  }

  if (projectQuery.isError) {
    return (
      <div className="studio-page" data-testid="live2d-shell" data-project-id={projectId}>
        <StudioError
          error={projectQuery.error}
          onRetry={() => {
            void projectQuery.refetch()
          }}
        />
      </div>
    )
  }

  if (!activeVersionId) {
    return (
      <div
        className="studio-page"
        data-testid="live2d-shell"
        data-character-id={id}
        data-project-id={projectId}
        data-version-id=""
        data-stage={view.stage}
      >
        <EmptyState
          icon="L2D"
          title="还没有 Live2D 版本"
          description="这个美术项目还没有可编辑的 Live2D 版本。"
          action={
            <Button asChild>
              <Link to={`/characters/${encodeURIComponent(id)}`}>返回角色驾驶舱</Link>
            </Button>
          }
        />
      </div>
    )
  }

  if (versionQuery.isPending || versionsQuery.isPending) {
    return (
      <div className="studio-page" data-testid="live2d-shell" data-project-id={projectId}>
        <StudioLoading label="正在打开 Live2D 版本…" />
      </div>
    )
  }

  if (versionQuery.isError) {
    return (
      <div className="studio-page" data-testid="live2d-shell" data-project-id={projectId}>
        <StudioError
          error={versionQuery.error}
          onRetry={() => {
            void versionQuery.refetch()
          }}
        />
      </div>
    )
  }

  if (versionsQuery.isError) {
    return (
      <div className="studio-page" data-testid="live2d-shell" data-project-id={projectId}>
        <StudioError
          error={versionsQuery.error}
          onRetry={() => {
            void versionsQuery.refetch()
          }}
        />
      </div>
    )
  }

  const project = projectQuery.data
  const version = versionQuery.data
  const versions = versionsQuery.data

  const openVersion = (versionId: string) => {
    if (versionId === version.id) return
    const target = versions.find((candidate) => candidate.id === versionId)
    openVersionMutation.mutate({
      project,
      versionId,
      versionStage: target?.stage ?? null
    })
  }

  return (
    <Live2DWorkbenchShell
      characterId={id}
      characterTitle={characterQuery.data?.title ?? null}
      project={project}
      version={version}
      stage={view.stage}
      versions={versions}
      onSelectStage={(stage) => {
        navigate(live2dHref({ characterId: id, projectId: project.id, versionId: version.id, stage }))
      }}
      onOpenVersion={openVersion}
      busy={openVersionMutation.isPending}
    >
      <div className="studio-page" key={version.id} data-testid={`${view.stage}-page`}>
        <EmptyState
          icon="L2D"
          title={`${LIVE2D_UI_STAGE_LABELS[view.stage]}页`}
          description={`当前版本 第 ${version.versionNumber} 版`}
        />
      </div>
    </Live2DWorkbenchShell>
  )
}
