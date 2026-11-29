import React from 'react'
import { Link, Navigate, useParams, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { EmptyState, type EmptyProps } from '@agent2live/design-system'
import { live2dKeys } from './api/keys'
import { getLive2DProject } from './api/queries'
import type { Live2DUIStage } from './view-state'
import { LIVE2D_UI_STAGES, live2dHref, parseLive2DViewState } from './view-state'

const STAGE_LABELS: Record<Live2DUIStage, string> = {
  prepare: '准备',
  layers: '图层',
  psd: 'PSD',
  rig: '绑定'
}

/** 工作台入口：先稳定深链上的项目、版本和阶段，再按阶段渲染对应页面。 */
export const Live2DRoutes: React.FC<EmptyProps> = () => {
  const { characterId } = useParams<{ characterId: string }>()
  const [searchParams] = useSearchParams()
  const view = parseLive2DViewState(searchParams)
  const projectId = view.projectId

  const projectQuery = useQuery({
    queryKey: live2dKeys.project(projectId ?? ''),
    queryFn: ({ signal }) => {
      if (!projectId) throw new Error('project id is missing')
      return getLive2DProject(projectId, signal)
    },
    enabled: Boolean(projectId) && view.versionId === null
  })

  if (!characterId) return <Navigate to="/" replace />

  const versionId = view.versionId ?? projectQuery.data?.activeVersionId ?? null

  return (
    <div
      className="studio-page"
      data-testid="live2d-shell"
      data-character-id={characterId}
      data-project-id={projectId ?? ''}
      data-version-id={versionId ?? ''}
      data-stage={view.stage}
    >
      <nav aria-label="Live2D 制作阶段">
        {LIVE2D_UI_STAGES.map((stage) => (
          <Link
            key={stage}
            to={live2dHref({ characterId, projectId: projectId ?? '', versionId, stage })}
            aria-current={stage === view.stage ? 'page' : undefined}
          >
            {STAGE_LABELS[stage]}
          </Link>
        ))}
      </nav>
      <section data-testid={`${view.stage}-page`}>
        <EmptyState
          icon="L2D"
          title={`${STAGE_LABELS[view.stage]}页`}
          description={versionId ? `当前版本 ${versionId}` : '尚未选择 Live2D 版本'}
        />
      </section>
    </div>
  )
}
