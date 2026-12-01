import React from 'react'
import { Link, Navigate, useBlocker, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, EmptyState, InlineNotice, type EmptyProps } from '@agent2live/design-system'
import { getArtProject, getCharacter, listArtVersions, queryKeys, type ArtVersionDto } from '@studio/api'
import { StudioError, StudioLoading } from '@studio/components'
import {
  duplicateSourceVersionId,
  SourceVersionDialog,
  sourceSwitchErrorMessage,
  sourceSwitchTarget,
  type Live2DSaveState
} from './components'
import { Live2DWorkbench } from './Workbench'
import { LayerView, PreparationView, PsdView, RigView } from './views'
import { resolveLive2DEntry, resolveLive2DVersionContext } from './entry-resolution'
import { live2dKeys } from './api/keys'
import { createLive2DProject, createLive2DVersion, openLive2DVersion } from './api/mutations'
import { getLive2DProject, getLive2DVersion, listLive2DProjects, listLive2DVersions } from './api/queries'
import type { Live2DProjectDto } from './api/types'
import { live2dHref, parseLive2DViewState, stageForProjectStage, type Live2DUIStage } from './view-state'

interface OpenVersionInput {
  project: Live2DProjectDto
  versionId: string
  targetStage: Live2DUIStage
}

interface CreateSourceVersionInput {
  project: Live2DProjectDto
  artVersionId: string
  allowDuplicateSource: boolean
  viewedVersionId?: string | null
}

interface CreateProjectInput {
  artProjectId: string
}

const DISCARD_MESSAGE = '立绘准备有未保存的修改，离开会丢弃这些修改。继续？'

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
  const [switchError, setSwitchError] = React.useState<string | null>(null)
  const [entryError, setEntryError] = React.useState<string | null>(null)
  // 导航保护读取 ref：确认放弃后只放行这一次跳转，失败时脏标记仍然有效。
  // 准备页与 PSD 页各自维护草稿，任一未保存都不能静默切页。
  const preparationDirtyRef = React.useRef(false)
  const psdDirtyRef = React.useRef(false)
  const allowNavigationRef = React.useRef(false)
  // 顶栏保存状态由渲染态驱动；ref 只用于同步导航拦截，不能触发重绘。
  const [preparationDirty, setPreparationDirty] = React.useState(false)
  const [preparationActivity, setPreparationActivity] = React.useState<
    'idle' | 'writing_prompt' | 'generating_board'
  >('idle')
  const [preparationStatusLabel, setPreparationStatusLabel] = React.useState<string | null>(null)
  const [layersStatusLabel, setLayersStatusLabel] = React.useState<string | null>(null)
  const [rigStatusLabel, setRigStatusLabel] = React.useState<string | null>(null)
  const [psdDirty, setPsdDirty] = React.useState(false)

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

  const artProjectRef = projectQuery.data?.artProjectId ?? view.artProjectId ?? ''
  const entryActive = !projectId && Boolean(view.artProjectId)

  const entryProjectsQuery = useQuery({
    queryKey: live2dKeys.projects(artProjectRef),
    queryFn: ({ signal }) => listLive2DProjects(artProjectRef, signal),
    enabled: entryActive
  })

  const entryVersionQueries = useQueries({
    queries: (entryProjectsQuery.data ?? []).map((project) => ({
      queryKey: live2dKeys.versions(project.id),
      queryFn: ({ signal }: { signal: AbortSignal }) => listLive2DVersions(project.id, signal),
      enabled: entryActive
    }))
  })

  const artProjectQuery = useQuery({
    queryKey: queryKeys.project(artProjectRef),
    queryFn: ({ signal }) => getArtProject(artProjectRef, signal),
    enabled: Boolean(artProjectRef) && (sourceDialogOpen || entryActive)
  })

  const artVersionsQuery = useQuery({
    queryKey: queryKeys.artVersions(artProjectRef),
    queryFn: ({ signal }) => listArtVersions(artProjectRef, signal),
    enabled: sourceDialogOpen && Boolean(artProjectRef)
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

  const entrySnapshots = (entryProjectsQuery.data ?? []).map((project, index) => ({
    project,
    versions: entryVersionQueries[index]?.data ?? []
  }))
  const entryVersionError = entryVersionQueries.find((query) => query.isError)?.error ?? null
  const entryLoading =
    entryActive &&
    (entryProjectsQuery.isPending ||
      artProjectQuery.isPending ||
      entryVersionQueries.some((query) => query.isPending))
  const entryResolution = resolveLive2DEntry({
    projects: entrySnapshots,
    artVersionId: view.artVersionId
  })

  const versionContext = projectId
    ? resolveLive2DVersionContext({
        projectId,
        activeVersionId: projectQuery.data?.activeVersionId ?? null,
        version: versionQuery.data ?? null
      })
    : null
  const redirectVersionId = versionContext?.kind === 'redirect' ? versionContext.versionId : null

  // 切换版本后新页面从干净状态开始；旧页面的未保存标记不能沿用到新版本。
  React.useEffect(() => {
    preparationDirtyRef.current = false
    psdDirtyRef.current = false
    setPreparationDirty(false)
    setPreparationStatusLabel(null)
    setLayersStatusLabel(null)
    setRigStatusLabel(null)
    setPsdDirty(false)
  }, [activeVersionId])

  React.useEffect(() => {
    if (!projectId || redirectVersionId === null) return
    navigate(live2dHref({ characterId: id, projectId, versionId: redirectVersionId, stage: view.stage }), {
      replace: true
    })
  }, [id, navigate, projectId, redirectVersionId, view.stage])

  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (!preparationDirtyRef.current && !psdDirtyRef.current) return false
    if (allowNavigationRef.current) return false
    return (
      currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search
    )
  })

  React.useEffect(() => {
    allowNavigationRef.current = false
  }, [searchParams])

  React.useEffect(() => {
    if (blocker.state !== 'blocked') return
    if (window.confirm(DISCARD_MESSAGE)) {
      allowNavigationRef.current = true
      blocker.proceed()
      return
    }
    blocker.reset()
  }, [blocker])

  const handleDirtyChange = React.useCallback((dirty: boolean): void => {
    preparationDirtyRef.current = dirty
    setPreparationDirty(dirty)
  }, [])

  const handlePsdDirtyChange = React.useCallback((dirty: boolean): void => {
    psdDirtyRef.current = dirty
    setPsdDirty(dirty)
  }, [])

  /** 未保存的准备规格或 PSD 修改只能由用户显式放弃，避免切页或切版本时静默丢失编辑。 */
  const confirmDiscardPreparation = (): boolean => {
    if (!preparationDirtyRef.current && !psdDirtyRef.current) return true
    return window.confirm(DISCARD_MESSAGE)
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
      setSwitchError(null)
      resetSourceDialog()
      allowNavigationRef.current = true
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
      allowNavigationRef.current = false
      const message = sourceSwitchErrorMessage(error)
      setSourceDialogError(message)
      setSwitchError(message)
    }
  })

  const createSourceVersionMutation = useMutation({
    mutationFn: async (input: CreateSourceVersionInput) => {
      let project = input.project
      // 新版本以项目活动版本为父；查看历史版本时先打开它，父版本才是用户眼前的版本。
      if (input.viewedVersionId && project.activeVersionId !== input.viewedVersionId) {
        project = await openLive2DVersion(project.id, input.viewedVersionId, project.rowVersion)
      }
      return createLive2DVersion(
        project.id,
        {
          sourceArtVersionId: input.artVersionId,
          allowDuplicateSource: input.allowDuplicateSource
        },
        project.rowVersion
      )
    },
    onSuccess: (result) => {
      queryClient.setQueryData(live2dKeys.project(result.project.id), result.project)
      queryClient.setQueryData(live2dKeys.version(result.version.id), result.version)
      void queryClient.invalidateQueries({ queryKey: live2dKeys.project(result.project.id) })
      void queryClient.invalidateQueries({ queryKey: live2dKeys.versions(result.project.id) })
      setSwitchError(null)
      resetSourceDialog()
      allowNavigationRef.current = true
      navigate(
        sourceSwitchTarget({
          characterId: id,
          projectId: result.project.id,
          versionId: result.version.id
        }).href
      )
    },
    onError: (error, input) => {
      allowNavigationRef.current = false
      const existingVersionId = duplicateSourceVersionId(error)
      if (existingVersionId) {
        setExistingSourceVersionId(existingVersionId)
        setSourceDialogError(null)
        void queryClient.invalidateQueries({ queryKey: live2dKeys.versions(input.project.id) })
        return
      }
      const message = sourceSwitchErrorMessage(error)
      setSourceDialogError(message)
      setSwitchError(message)
    }
  })

  const createProjectMutation = useMutation({
    mutationFn: (input: CreateProjectInput) => createLive2DProject(input.artProjectId, {}),
    onSuccess: (project) => {
      queryClient.setQueryData(live2dKeys.projects(project.artProjectId), [project])
      void queryClient.invalidateQueries({ queryKey: live2dKeys.projects(project.artProjectId) })
      void queryClient.invalidateQueries({ queryKey: live2dKeys.project(project.id) })
      void queryClient.invalidateQueries({ queryKey: live2dKeys.versions(project.id) })
      setEntryError(null)
      navigate(
        live2dHref({
          characterId: id,
          projectId: project.id,
          versionId: project.activeVersionId,
          stage: view.stage
        })
      )
    },
    onError: (error) => {
      setEntryError(sourceSwitchErrorMessage(error))
    }
  })

  if (!characterId) return <Navigate to="/" replace />

  const backToCockpit = (
    <Button asChild>
      <Link to={`/characters/${encodeURIComponent(id)}`}>返回角色驾驶舱</Link>
    </Button>
  )

  const openArtWorkbench = (
    <Button asChild variant="secondary">
      <Link to={`/characters/${encodeURIComponent(id)}/art?project=${encodeURIComponent(artProjectRef)}`}>
        打开立绘工作台
      </Link>
    </Button>
  )

  if (!projectId) {
    if (view.artProjectId) {
      if (entryLoading) {
        return (
          <div className="studio-page" data-testid="live2d-shell">
            <StudioLoading label="正在解析 Live2D 项目…" />
          </div>
        )
      }
      if (entryProjectsQuery.isError || entryVersionError) {
        return (
          <div className="studio-page" data-testid="live2d-shell">
            <StudioError
              error={entryProjectsQuery.error ?? entryVersionError}
              onRetry={() => {
                void entryProjectsQuery.refetch()
                for (const query of entryVersionQueries) void query.refetch()
              }}
            />
          </div>
        )
      }

      if (entryResolution.kind === 'version') {
        return (
          <Navigate
            replace
            to={live2dHref({
              characterId: id,
              projectId: entryResolution.project.id,
              versionId: entryResolution.version.id,
              stage: view.stage
            })}
          />
        )
      }

      if (entryResolution.kind === 'picker') {
        return (
          <div className="studio-page" data-testid="live2d-entry-picker">
            <EmptyState
              icon="L2D"
              title="选择 Live2D 项目"
              description="这个美术项目对应多个 Live2D 项目，请选择要继续制作的一个。"
            />
            <ul>
              {entryResolution.candidates.map((candidate) => (
                <li key={candidate.project.id}>
                  <Button asChild variant="secondary">
                    <Link
                      to={live2dHref({
                        characterId: id,
                        projectId: candidate.project.id,
                        versionId: candidate.versionId,
                        stage: view.stage
                      })}
                    >
                      {candidate.project.title}
                      {candidate.versionId === null ? '（还没有版本）' : ''}
                    </Link>
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        )
      }

      if (entryResolution.kind === 'missing-version') {
        const hasArtVersion = Boolean(artProjectQuery.data?.activeVersionId)
        return (
          <>
            <div className="studio-page" data-testid="live2d-entry-version">
              <EmptyState
                icon="L2D"
                title="还没有 Live2D 版本"
                description={
                  hasArtVersion
                    ? 'Live2D 项目已经存在，但还没有从来源立绘创建的版本。'
                    : '这个美术项目还没有可用的立绘版本；先在立绘工作台保存一版立绘。'
                }
                action={
                  hasArtVersion ? (
                    <Button
                      onClick={() => {
                        setSourceDialogError(null)
                        setSourceDialogOpen(true)
                      }}
                    >
                      用来源立绘创建版本
                    </Button>
                  ) : (
                    openArtWorkbench
                  )
                }
              />
              {switchError ? (
                <div role="alert">
                  <InlineNotice tone="danger">{switchError}</InlineNotice>
                </div>
              ) : null}
            </div>
            <SourceVersionDialog
              open={sourceDialogOpen}
              currentSourceArtVersionId=""
              activeArtVersion={activeArtVersionOf(
                artProjectQuery.data?.activeVersionId,
                artVersionsQuery.data
              )}
              historicalVersions={[]}
              projectRowVersion={entryResolution.project.rowVersion}
              loading={sourceDialogOpen && (artProjectQuery.isPending || artVersionsQuery.isPending)}
              busy={createSourceVersionMutation.isPending}
              error={sourceDialogError}
              existingVersionId={existingSourceVersionId}
              onCancel={resetSourceDialog}
              onOpenExisting={() => undefined}
              onCreate={(artVersionId, allowDuplicateSource) => {
                createSourceVersionMutation.mutate({
                  project: entryResolution.project,
                  artVersionId,
                  allowDuplicateSource
                })
              }}
            />
          </>
        )
      }

      const artProject = artProjectQuery.data
      const canCreate = artProject !== undefined && artProject.activeVersionId !== null
      // 创建项目固定以美术项目的活动立绘为初始来源；入口指定了别的立绘时必须说明。
      const requestedVersionDiffers =
        artProject !== undefined &&
        artProject.activeVersionId !== null &&
        view.artVersionId !== null &&
        artProject.activeVersionId !== view.artVersionId
      return (
        <div className="studio-page" data-testid="live2d-entry-create">
          <EmptyState
            icon="L2D"
            title="创建 Live2D 项目"
            description={
              artProjectQuery.isPending
                ? '正在确认美术项目的活动立绘…'
                : canCreate
                  ? '从当前活动立绘创建一个独立的 Live2D 项目；创建后才能编辑准备文档。'
                  : '这个美术项目还没有活动立绘版本，无法创建 Live2D 项目。'
            }
            action={
              canCreate ? (
                <Button
                  disabled={createProjectMutation.isPending}
                  onClick={() => {
                    createProjectMutation.mutate({ artProjectId: view.artProjectId ?? '' })
                  }}
                >
                  创建 Live2D 项目
                </Button>
              ) : artProjectQuery.isPending ? null : (
                openArtWorkbench
              )
            }
          />
          {requestedVersionDiffers ? (
            <InlineNotice tone="warning">
              入口指定的立绘不是当前活动版本；创建会先以活动立绘建立版本，之后可在“切换来源立绘”里创建指定版本。
            </InlineNotice>
          ) : null}
          {entryError ? (
            <div role="alert">
              <InlineNotice tone="danger">{entryError}</InlineNotice>
            </div>
          ) : null}
        </div>
      )
    }

    return (
      <div
        className="studio-page"
        data-testid="live2d-entry-empty"
        data-character-id={id}
        data-stage={view.stage}
      >
        <EmptyState
          icon="L2D"
          title="尚未选择美术项目"
          description="先打开一个美术项目或立绘版本，再进入 Live2D 工作台。"
          action={backToCockpit}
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
          description="这个 Live2D 项目还没有可编辑的版本。"
          action={backToCockpit}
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

  if (versionContext?.kind === 'redirect') {
    return (
      <div className="studio-page" data-testid="live2d-shell" data-project-id={projectId}>
        <StudioLoading label="正在切换到项目的活动版本…" />
      </div>
    )
  }

  if (versionContext?.kind === 'missing') {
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
          title="版本不属于当前项目"
          description="这个深链的版本不属于当前 Live2D 项目，且项目没有活动版本可切换。"
          action={backToCockpit}
        />
      </div>
    )
  }

  const project = projectQuery.data
  const version = versionQuery.data
  const versions = versionsQuery.data
  if (!project || !version || !versions) {
    return (
      <div className="studio-page" data-testid="live2d-shell" data-project-id={projectId}>
        <StudioLoading label="正在打开 Live2D 版本…" />
      </div>
    )
  }

  const activeArtVersion = activeArtVersionOf(artProjectQuery.data?.activeVersionId, artVersionsQuery.data)

  const sourceDialogLoading = sourceDialogOpen && (artProjectQuery.isPending || artVersionsQuery.isPending)
  const sourceDialogQueryError =
    artProjectQuery.isError || artVersionsQuery.isError
      ? sourceSwitchErrorMessage(artProjectQuery.error ?? artVersionsQuery.error)
      : null
  const sourceDialogBusy = openVersionMutation.isPending || createSourceVersionMutation.isPending
  // 版本切换是跨页写入，顶栏优先表达处理中；草稿脏标记只在浏览当前版本时生效。
  const saveState: Live2DSaveState = sourceDialogBusy
    ? 'busy'
    : preparationActivity === 'generating_board'
      ? 'running'
      : preparationDirty || psdDirty
        ? 'dirty'
        : 'saved'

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
    createSourceVersionMutation.mutate({
      project,
      artVersionId,
      allowDuplicateSource,
      viewedVersionId: version.id
    })
  }

  return (
    <>
      <Live2DWorkbench
        characterId={id}
        characterTitle={characterQuery.data?.title ?? null}
        project={project}
        version={version}
        stage={view.stage}
        versions={versions}
        saveState={saveState}
        statusLabel={
          view.stage === 'prepare'
            ? preparationStatusLabel
            : view.stage === 'layers'
              ? layersStatusLabel
              : view.stage === 'rig'
                ? rigStatusLabel
                : null
        }
        onBack={() => {
          navigate(`/characters/${encodeURIComponent(id)}`)
        }}
        onSelectStage={(stage) => {
          if (stage === view.stage) return
          if (!confirmDiscardPreparation()) return
          allowNavigationRef.current = true
          navigate(live2dHref({ characterId: id, projectId: project.id, versionId: version.id, stage }))
        }}
        onOpenVersion={openVersion}
        onSwitchSource={openSourceDialog}
      >
        {switchError ? (
          <div role="alert">
            <InlineNotice tone="danger">{switchError}</InlineNotice>
          </div>
        ) : null}
        {view.stage === 'prepare' ? (
          <PreparationView
            key={version.id}
            versionId={version.id}
            onDirtyChange={handleDirtyChange}
            onActivityChange={setPreparationActivity}
            onStatusChange={setPreparationStatusLabel}
          />
        ) : view.stage === 'layers' ? (
          <LayerView
            key={version.id}
            characterId={id}
            projectId={project.id}
            versionId={version.id}
            versionNumber={version.versionNumber}
            onStatusChange={setLayersStatusLabel}
          />
        ) : view.stage === 'psd' ? (
          <PsdView
            key={version.id}
            characterId={id}
            projectId={project.id}
            versionId={version.id}
            versionNumber={version.versionNumber}
            onDirtyChange={handlePsdDirtyChange}
          />
        ) : (
          <RigView
            key={version.id}
            characterId={id}
            projectId={project.id}
            versionId={version.id}
            versionNumber={version.versionNumber}
            versionStage={version.stage}
            onStatusChange={setRigStatusLabel}
          />
        )}
      </Live2DWorkbench>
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

function activeArtVersionOf(
  activeArtVersionId: string | null | undefined,
  artVersions: ArtVersionDto[] | undefined
): ArtVersionDto | null {
  if (!activeArtVersionId) return null
  return artVersions?.find((candidate) => candidate.id === activeArtVersionId) ?? null
}
