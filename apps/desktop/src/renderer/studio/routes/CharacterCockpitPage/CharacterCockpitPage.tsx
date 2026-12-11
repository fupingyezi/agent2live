import React, { useState } from 'react'
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom'
import { useQueries, useQuery } from '@tanstack/react-query'
import { ChevronLeft, Image } from 'lucide-react'
import { Button, Icon, Spinner, type EmptyProps } from '@agent2live/ui-kit'
import { ApiError, getCharacter, getCharacterLineage, listArtVersions, queryKeys } from '@studio/api'
import { StudioError, StudioLoading } from '@studio/components'
import { useAssetUrl } from '@studio/hooks'
import {
  getModelPreview,
  latestHandoffReadyBuild,
  listLive2DProjects,
  listLive2DVersions,
  listModelBuilds,
  live2dEntryHref,
  live2dKeys,
  ModelPreviewCanvas
} from '@studio/live2d'
import styles from './CharacterCockpitPage.module.scss'

type CockpitTab = 'art' | 'live2d'

const COCKPIT_TABS: { id: CockpitTab; label: string }[] = [
  { id: 'art', label: '立绘' },
  { id: 'live2d', label: 'Live2D' }
]

interface CockpitPlaceholderProps {
  icon: React.ReactNode
  label: string
}

/** 预览画布中央的空态标记：48px 定位容器加下方占位字。 */
const CockpitPlaceholder: React.FC<CockpitPlaceholderProps> = ({ icon, label }) => {
  return (
    <div className={styles.stagePlaceholder}>
      <span className={styles.stagePlaceholderMark} aria-hidden="true">
        {icon}
      </span>
      <span className={styles.stagePlaceholderLabel}>{label}</span>
    </div>
  )
}

interface CockpitArtPreviewProps {
  assetId: string | null
}

/** 立绘分页的预览内容：有活动立绘版本时展示图片，否则展示空态。 */
const CockpitArtPreview: React.FC<CockpitArtPreviewProps> = ({ assetId }) => {
  const { url } = useAssetUrl(assetId)
  if (!url) {
    return (
      <CockpitPlaceholder
        icon={
          <Icon size={26} glyphSize={26} strokeWidth={2}>
            <Image aria-hidden="true" />
          </Icon>
        }
        label="立绘预览"
      />
    )
  }
  return <img className={styles.stageArtwork} src={url} alt="立绘预览" />
}

/** Live2D 空态图形，取自设计稿导出的原始路径几何。 */
const ModelPreviewGlyph: React.FC<EmptyProps> = () => {
  return (
    <svg className={styles.modelGlyph} viewBox="27.5 27 21 21" fill="currentColor" aria-hidden="true">
      <path
        transform="matrix(1 0 0 1 29.3333 28.25)"
        d="M17.711 3.8306Q17.8206 3.8879 17.9079 3.9755Q17.9954 4.0628 18.0527 4.1723Q18.2197 4.4693 18.1091 4.7916Q18.0171 5.1197 17.711 5.2694L9.0443 9.8194Q8.8673 9.9139 8.6667 9.9125Q8.466 9.9139 8.289 9.8194L-0.3777 5.2694Q-0.4872 5.2121 -0.5745 5.1245Q-0.6621 5.0372 -0.7194 4.9277Q-0.8864 4.6307 -0.7757 4.3084Q-0.6838 3.9803 -0.3777 3.8306L8.289 -0.7194Q8.466 -0.8139 8.6667 -0.8125Q8.8673 -0.8139 9.0443 -0.7194L17.711 3.8306ZM8.6667 0.9177L1.7479 4.55L8.6667 8.1823L15.5854 4.55L8.6667 0.9177Z"
      />
      <path
        transform="matrix(1 0 0 1 29.3333 38.2167)"
        d="M0.3777 -0.7194L8.6667 3.6323L16.9557 -0.7194Q17.2527 -0.8864 17.575 -0.7757Q17.9031 -0.6838 18.0527 -0.3777Q18.2197 -0.0807 18.1091 0.2416Q18.0171 0.5697 17.711 0.7194L9.0443 5.2694Q8.8673 5.3639 8.6667 5.3625Q8.466 5.3639 8.289 5.2694L-0.3777 0.7194Q-0.6838 0.5697 -0.7757 0.2416Q-0.8864 -0.0807 -0.7194 -0.3777Q-0.5697 -0.6838 -0.2416 -0.7757Q0.0807 -0.8864 0.3777 -0.7194Z"
      />
      <path
        transform="matrix(1 0 0 1 29.3333 42.55)"
        d="M0.3777 -0.7194L8.6667 3.6323L16.9557 -0.7194Q17.2527 -0.8864 17.575 -0.7757Q17.9031 -0.6838 18.0527 -0.3777Q18.2197 -0.0807 18.1091 0.2416Q18.0171 0.5697 17.711 0.7194L9.0443 5.2694Q8.8673 5.3639 8.6667 5.3625Q8.466 5.3639 8.289 5.2694L-0.3777 0.7194Q-0.6838 0.5697 -0.7757 0.2416Q-0.8864 -0.0807 -0.7194 -0.3777Q-0.5697 -0.6838 -0.2416 -0.7757Q0.0807 -0.8864 0.3777 -0.7194Z"
      />
    </svg>
  )
}

interface CockpitSegmentedProps {
  active: CockpitTab
  onChange: (tab: CockpitTab) => void
}

/** 顶栏右侧的分段控件，在立绘与 Live2D 预览之间切换。 */
const CockpitSegmented: React.FC<CockpitSegmentedProps> = ({ active, onChange }) => {
  return (
    <div className={styles.segments} role="group" aria-label="预览内容切换">
      {COCKPIT_TABS.map((tab) => (
        <button
          key={tab.id}
          type="button"
          className={styles.segment}
          data-state={tab.id === active ? 'active' : 'default'}
          aria-pressed={tab.id === active}
          data-testid={`cockpit-tab-${tab.id}`}
          onClick={() => onChange(tab.id)}
        >
          {tab.label}
        </button>
      ))}
    </div>
  )
}

export const CharacterCockpitPage: React.FC<EmptyProps> = () => {
  const { characterId } = useParams<{ characterId: string }>()
  const navigate = useNavigate()
  const id = characterId ?? ''
  const [tab, setTab] = useState<CockpitTab>('art')

  const characterQuery = useQuery({
    queryKey: queryKeys.character(id),
    queryFn: ({ signal }) => getCharacter(id, signal),
    enabled: Boolean(id)
  })
  const lineageQuery = useQuery({
    queryKey: queryKeys.lineage(id),
    queryFn: ({ signal }) => getCharacterLineage(id, signal),
    enabled: Boolean(id)
  })
  const primaryProject = lineageQuery.data?.roots[0]?.artProject ?? null
  const versionsQuery = useQuery({
    queryKey: queryKeys.artVersions(primaryProject?.id ?? 'none'),
    queryFn: ({ signal }) => listArtVersions(primaryProject!.id, signal),
    enabled: Boolean(primaryProject)
  })
  // 模型预览只在切到 Live2D 分页时读取；完成模型可能挂在任一历史版本上，
  // 因此按项目扫全部版本，而不是只信任当前活动版本指针。
  const live2dTabActive = tab === 'live2d'
  const live2dProjectsQuery = useQuery({
    queryKey: live2dKeys.projects(primaryProject?.id ?? 'none'),
    queryFn: ({ signal }) => {
      if (primaryProject === null) throw new Error('art project is missing')
      return listLive2DProjects(primaryProject.id, signal)
    },
    enabled: primaryProject !== null && live2dTabActive
  })
  const live2dProjects = live2dProjectsQuery.data ?? []
  const live2dVersionQueries = useQueries({
    queries: live2dProjects.map((project) => ({
      queryKey: live2dKeys.versions(project.id),
      queryFn: ({ signal }: { signal: AbortSignal }) => listLive2DVersions(project.id, signal),
      enabled: live2dTabActive
    }))
  })
  const live2dVersions = live2dVersionQueries.flatMap((query) => query.data ?? [])
  const live2dBuildQueries = useQueries({
    queries: live2dVersions.map((version) => ({
      queryKey: live2dKeys.builds(version.id),
      queryFn: ({ signal }: { signal: AbortSignal }) => listModelBuilds(version.id, signal),
      enabled: live2dTabActive
    }))
  })
  const completedBuild = latestHandoffReadyBuild(live2dBuildQueries.flatMap((query) => query.data ?? []))
  const previewQuery = useQuery({
    queryKey: live2dKeys.buildPreview(completedBuild?.id ?? 'none'),
    queryFn: ({ signal }) => {
      if (completedBuild === null) throw new Error('completed build is missing')
      return getModelPreview(completedBuild.id, signal)
    },
    enabled: live2dTabActive && completedBuild !== null
  })
  const live2dLoading =
    live2dTabActive &&
    (live2dProjectsQuery.isPending ||
      live2dVersionQueries.some((query) => query.isPending) ||
      live2dBuildQueries.some((query) => query.isPending) ||
      (completedBuild !== null && previewQuery.isPending))
  const live2dError = live2dTabActive
    ? (live2dProjectsQuery.error ??
      live2dVersionQueries.find((query) => query.isError)?.error ??
      live2dBuildQueries.find((query) => query.isError)?.error ??
      previewQuery.error ??
      null)
    : null
  const retryLive2d = (): void => {
    if (live2dProjectsQuery.isError) void live2dProjectsQuery.refetch()
    for (const query of live2dVersionQueries) {
      if (query.isError) void query.refetch()
    }
    for (const query of live2dBuildQueries) {
      if (query.isError) void query.refetch()
    }
    if (previewQuery.isError) void previewQuery.refetch()
  }
  const lineageMissing = lineageQuery.error instanceof ApiError && lineageQuery.error.status === 404

  if (!characterId) return <Navigate to="/" replace />

  if (characterQuery.isPending || lineageQuery.isPending) {
    return (
      <div className={styles.page}>
        <StudioLoading label="正在加载角色…" />
      </div>
    )
  }
  if (characterQuery.isError) {
    return (
      <div className={styles.page}>
        <StudioError
          error={characterQuery.error}
          onRetry={() => {
            void characterQuery.refetch()
          }}
        />
      </div>
    )
  }
  if (lineageQuery.isError && !lineageMissing) {
    return (
      <div className={styles.page}>
        <StudioError
          error={lineageQuery.error}
          onRetry={() => {
            void lineageQuery.refetch()
          }}
        />
      </div>
    )
  }

  const character = characterQuery.data
  const versions = versionsQuery.data ?? []
  const activeArtVersion = primaryProject?.activeVersionId
    ? (versions.find((version) => version.id === primaryProject.activeVersionId) ?? null)
    : null
  const workbenchPath = primaryProject
    ? `/characters/${encodeURIComponent(id)}/art?project=${encodeURIComponent(primaryProject.id)}`
    : null
  const live2dPath = primaryProject
    ? live2dEntryHref({
        characterId: id,
        artProjectId: primaryProject.id,
        artVersionId: primaryProject.activeVersionId
      })
    : `/characters/${encodeURIComponent(id)}/live2d`

  return (
    <div className={styles.page} data-testid="character-cockpit">
      <header className={styles.topbar} data-testid="character-cockpit-topbar">
        <div className={styles.identity}>
          <Icon
            interactive
            label="返回角色列表"
            size={26}
            glyphSize={15}
            strokeWidth={3.2}
            className={styles.back!}
            data-testid="cockpit-back"
            onClick={() => navigate('/')}
          >
            <ChevronLeft aria-hidden="true" />
          </Icon>
          <h1 className={styles.title}>{`角色 · ${character.title}`}</h1>
        </div>
        <CockpitSegmented active={tab} onChange={setTab} />
      </header>
      <main className={styles.content}>
        <section className={styles.stageCard} data-testid="cockpit-stage">
          <div className={styles.stage}>
            {tab === 'art' ? (
              <CockpitArtPreview assetId={activeArtVersion?.artworkAssetId ?? null} />
            ) : live2dLoading ? (
              <div className={styles.stageLoading}>
                <Spinner label="正在加载模型" />
                <span>正在加载模型…</span>
              </div>
            ) : live2dError !== null ? (
              <StudioError error={live2dError} onRetry={retryLive2d} />
            ) : completedBuild !== null && previewQuery.data !== undefined ? (
              <ModelPreviewCanvas modelUrl={previewQuery.data.modelUrl} />
            ) : (
              <CockpitPlaceholder icon={<ModelPreviewGlyph />} label="还没有模型，去创建" />
            )}
          </div>
        </section>
      </main>
      <footer className={styles.panel} data-testid="character-cockpit-panel">
        {tab === 'art' ? (
          <Button
            asChild
            className={[styles.primaryButton, styles.primaryButtonArt].join(' ')}
            data-testid="open-art-workbench"
            aria-disabled={!workbenchPath}
          >
            <Link to={workbenchPath ?? '#'}>进入立绘工作台</Link>
          </Button>
        ) : (
          <>
            <Button
              variant="quiet"
              className={styles.secondaryButton}
              disabled
              data-testid="cockpit-import-pet"
            >
              导入桌宠
            </Button>
            <Button
              asChild
              className={[styles.primaryButton, styles.primaryButtonLive2d].join(' ')}
              data-testid="open-live2d"
            >
              <Link to={live2dPath}>进入Live2D工作台</Link>
            </Button>
          </>
        )}
      </footer>
    </div>
  )
}
