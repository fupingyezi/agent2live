import React from 'react'
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, EmptyState, type EmptyProps } from '@agent2live/design-system'
import { getArtProject, getCharacter, listArtVersions, queryKeys } from '@studio/api'
import { StudioError, StudioLoading } from '@studio/components'
import { Live2DWorkbenchShell } from './Live2DWorkbenchShell/Live2DWorkbenchShell'
import { PreparationPage } from './PreparationPage/PreparationPage'
import { SourceVersionDialog } from './SourceVersionDialog/SourceVersionDialog'
import {
  duplicateSourceVersionId,
  sourceSwitchErrorMessage,
  sourceSwitchTarget
} from './SourceVersionDialog/source-switch'
import { live2dKeys } from './api/keys'
import { createLive2DVersion, openLive2DVersion } from './api/mutations'
import { getLive2DProject, getLive2DVersion, listLive2DVersions } from './api/queries'
import type { Live2DProjectDto } from './api/types'
import {
  LIVE2D_UI_STAGE_LABELS,
  live2dHref,
  parseLive2DViewState,
  stageForProjectStage,
  type Live2DUIStage
} from './view-state'

interface OpenVersionInput {
  project: Live2DProjectDto
  versionId: string
  targetStage: Live2DUIStage
}

interface CreateSourceVersionInput {
  project: Live2DProjectDto
  artVersionId: string
  allowDuplicateSource: boolean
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

  const [sourceDialogOpen, setSourceDialogOpen] = React.useState(false)
  const [sourceDialogError, setSourceDialogError] = React.useState<string | null>(null)
  const [existingSourceVersionId, setExistingSourceVersionId] = React.useState<string | null>(null)
  const [preparationDirty, setPreparationDirty] = React.useState(false)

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

  const artProjectId = projectQuery.data?.artProjectId ?? ''
  const sourceDialogEnabled = sourceDialogOpen && artProjectId.length > 0

  const artProjectQuery = useQuery({
    queryKey: queryKeys.project(artProjectId),
    queryFn: ({ signal }) => getArtProject(artProjectId, signal),
    enabled: sourceDialogEnabled
  })

  const artVersionsQuery = useQuery({
    queryKey: queryKeys.artVersions(artProjectId),
    queryFn: ({ signal }) => listArtVersions(artProjectId, signal),
    enabled: sourceDialogEnabled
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

  // 切换版本后新的准备页从干净状态开始；旧页面的未保存标记不能沿用到新版本。
  React.useEffect(() => {
    setPreparationDirty(false)
  }, [activeVersionId])

  /** 未保存的准备规格只能由用户显式放弃，避免切页或切版本时静默丢失编辑。 */
  const confirmDiscardPreparation = (): boolean => {
    if (!preparationDirty) return true
    return window.confirm('立绘准备有未保存的修改，离开会丢弃这些修改。继续？')
  }

  const resetSourceDialog = () => {
    setSourceDialogOpen(false)
    setSourceDialogError(null)
    setExistingSourceVersionId(null)
  }

  const openVersionMutation = useMutation({
    mutationFn: (input: OpenVersionInput) =>
      openLive2DVersion(input.project.id, input.versionId, input.project.rowVersion),
    onSuccess: (project, input) => {
      queryClient.setQueryData(live2dKeys.project(project.id), project)
      void queryClient.invalidateQueries({ queryKey: live2dKeys.project(project.id) })
      void queryClient.invalidateQueries({ queryKey: live2dKeys.versions(project.id) })
      void queryClient.invalidateQueries({ queryKey: live2dKeys.version(input.versionId) })
      resetSourceDialog()
      navigate(
        live2dHref({
          characterId: id,
          projectId: project.id,
          versionId: input.versionId,
          stage: input.targetStage
        })
      )
    },
    onError: (error) => {
      setSourceDialogError(sourceSwitchErrorMessage(error))
    }
  })

  const createSourceVersionMutation = useMutation({
    mutationFn: (input: CreateSourceVersionInput) =>
      createLive2DVersion(
        input.project.id,
        {
          sourceArtVersionId: input.artVersionId,
          allowDuplicateSource: input.allowDuplicateSource
        },
        input.project.rowVersion
      ),
    onSuccess: (result) => {
      queryClient.setQueryData(live2dKeys.project(result.project.id), result.project)
      queryClient.setQueryData(live2dKeys.version(result.version.id), result.version)
      void queryClient.invalidateQueries({ queryKey: live2dKeys.project(result.project.id) })
      void queryClient.invalidateQueries({ queryKey: live2dKeys.versions(result.project.id) })
      resetSourceDialog()
      navigate(
        sourceSwitchTarget({
          characterId: id,
          projectId: result.project.id,
          versionId: result.version.id
        }).href
      )
    },
    onError: (error, input) => {
      const existingVersionId = duplicateSourceVersionId(error)
      if (existingVersionId) {
        setExistingSourceVersionId(existingVersionId)
        setSourceDialogError(null)
        void queryClient.invalidateQueries({ queryKey: live2dKeys.versions(input.project.id) })
        return
      }
      setSourceDialogError(sourceSwitchErrorMessage(error))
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

  const activeArtVersion =
    artVersionsQuery.data?.find((candidate) => candidate.id === artProjectQuery.data?.activeVersionId) ?? null

  const sourceDialogLoading = sourceDialogOpen && (artProjectQuery.isPending || artVersionsQuery.isPending)
  const sourceDialogQueryError =
    artProjectQuery.isError || artVersionsQuery.isError
      ? sourceSwitchErrorMessage(artProjectQuery.error ?? artVersionsQuery.error)
      : null
  const sourceDialogBusy = openVersionMutation.isPending || createSourceVersionMutation.isPending

  const openVersion = (versionId: string) => {
    if (versionId === version.id) return
    if (!confirmDiscardPreparation()) return
    const target = versions.find((candidate) => candidate.id === versionId)
    openVersionMutation.mutate({
      project,
      versionId,
      targetStage: stageForProjectStage(target?.stage)
    })
  }

  const openSourceDialog = () => {
    setSourceDialogError(null)
    setExistingSourceVersionId(null)
    setSourceDialogOpen(true)
  }

  const openSourceVersion = (versionId: string) => {
    if (!confirmDiscardPreparation()) return
    openVersionMutation.mutate({ project, versionId, targetStage: 'prepare' })
  }

  const createSourceVersion = (artVersionId: string, allowDuplicateSource: boolean) => {
    if (!confirmDiscardPreparation()) return
    createSourceVersionMutation.mutate({ project, artVersionId, allowDuplicateSource })
  }

  return (
    <>
      <Live2DWorkbenchShell
        characterId={id}
        characterTitle={characterQuery.data?.title ?? null}
        project={project}
        version={version}
        stage={view.stage}
        versions={versions}
        onSelectStage={(stage) => {
          if (stage !== view.stage && !confirmDiscardPreparation()) return
          navigate(live2dHref({ characterId: id, projectId: project.id, versionId: version.id, stage }))
        }}
        onOpenVersion={openVersion}
        onSwitchSource={openSourceDialog}
        busy={sourceDialogBusy}
      >
        {view.stage === 'prepare' ? (
          <PreparationPage key={version.id} versionId={version.id} onDirtyChange={setPreparationDirty} />
        ) : (
          <div className="studio-page" key={version.id} data-testid={`${view.stage}-page`}>
            <EmptyState
              icon="L2D"
              title={`${LIVE2D_UI_STAGE_LABELS[view.stage]}页`}
              description={`当前版本 第 ${version.versionNumber} 版`}
            />
          </div>
        )}
      </Live2DWorkbenchShell>
      <SourceVersionDialog
        open={sourceDialogOpen}
        currentSourceArtVersionId={version.sourceArtVersionId}
        activeArtVersion={activeArtVersion}
        historicalVersions={versions}
        projectRowVersion={project.rowVersion}
        loading={sourceDialogLoading}
        busy={sourceDialogBusy}
        error={sourceDialogError ?? sourceDialogQueryError}
        existingVersionId={existingSourceVersionId}
        onCancel={resetSourceDialog}
        onOpenExisting={openSourceVersion}
        onCreate={createSourceVersion}
      />
    </>
  )
}
