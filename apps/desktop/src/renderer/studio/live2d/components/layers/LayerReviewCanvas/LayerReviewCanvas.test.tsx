// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import type { Live2DEditRunDto } from '../../../api/types'
import type { LayerViewPhase } from '../../../views/LayerView/layer-view'
import { LayerReviewCanvas, type LayerReviewCanvasProps } from './LayerReviewCanvas'

vi.mock('@studio/hooks', () => ({
  useAssetUrl: (assetId: string | null) => ({
    url: assetId === null ? null : 'blob:mock-asset',
    mediaType: 'image/png',
    isLoading: false,
    error: null
  })
}))

afterEach(() => {
  cleanup()
})

interface LayerItemInput {
  id: string
  role: string
  name?: string
  previewAssetId?: string
}

function layerItems(items: LayerItemInput[]) {
  return items.map((item) => ({
    id: item.id,
    name: item.name ?? item.id,
    role: item.role,
    bbox: [0, 0, 1024, 1024],
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    previewAssetId: item.previewAssetId ?? `ast_${item.id}`,
    locked: false
  }))
}

const REQUIRED_ITEMS: LayerItemInput[] = [
  { id: 'layer_body', role: 'body' },
  { id: 'layer_face', role: 'face' },
  { id: 'layer_eyes', role: 'eyes' },
  { id: 'layer_mouth', role: 'mouth' }
]

function layerState(
  overrides: {
    items?: LayerItemInput[]
    passed?: boolean
    blockers?: string[]
    warnings?: string[]
  } = {}
): Record<string, unknown> {
  return {
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 1024,
    height: 1024,
    bindingReadyPsdAssetId: 'psd_1',
    items: layerItems(overrides.items ?? REQUIRED_ITEMS),
    validation: {
      passed: overrides.passed ?? (overrides.blockers ?? []).length === 0,
      blockers: overrides.blockers ?? [],
      warnings: overrides.warnings ?? []
    }
  }
}

function candidate(overrides: Partial<Live2DEditRunDto> = {}): Live2DEditRunDto {
  return {
    id: 'edit_run_1',
    agentRunId: 'agent_run_1',
    documentId: 'doc_layers',
    intent: '导入 PSD 生成图层文档候选',
    operationSource: 'manual',
    status: 'preview_ready',
    proposalSchema: 'live2d-layer-document/1',
    proposalHash: 'a'.repeat(64),
    baseRowVersion: 4,
    baseContentHash: 'hash_layers_1',
    context: { sourceKind: 'psd_import' },
    candidateState: layerState(),
    beforeAssetIds: [],
    afterAssetIds: ['ast_layer_body', 'ast_layer_face', 'ast_layer_eyes', 'ast_layer_mouth', 'ast_composite'],
    evidence: {},
    createdAt: '2026-11-29T02:00:00.000Z',
    finishedAt: null,
    ...overrides
  }
}

function canvasProps(overrides: Partial<LayerReviewCanvasProps> = {}): LayerReviewCanvasProps {
  return {
    candidate: candidate(),
    running: false,
    phase: 'preview_ready',
    mode: 'composite',
    onModeChange: vi.fn(),
    onOpenPreparation: vi.fn(),
    onImportPsd: vi.fn(),
    ...overrides
  }
}

describe('LayerReviewCanvas', () => {
  it('uses 分层结果 with a phase-aware count instead of a separate page title', () => {
    const props = canvasProps()
    const { rerender } = render(<LayerReviewCanvas {...props} />)

    expect(screen.getByTestId('layer-review-header')).toHaveAttribute('data-state', 'preview_ready')
    expect(screen.getByRole('heading', { level: 2, name: '分层结果' })).toBeInTheDocument()
    expect(screen.getByTestId('layer-review-count')).toHaveTextContent('4 层')

    rerender(<LayerReviewCanvas {...props} phase="decomposing" candidate={null} running />)
    expect(screen.getByTestId('layer-review-count')).toHaveTextContent('处理中')

    rerender(<LayerReviewCanvas {...props} phase="empty" candidate={null} />)
    expect(screen.getByTestId('layer-review-count')).toHaveTextContent('等待来源')

    rerender(<LayerReviewCanvas {...props} phase="failed" candidate={null} />)
    expect(screen.getByTestId('layer-review-count')).toHaveTextContent('没有产出')

    rerender(<LayerReviewCanvas {...props} phase="blocked" candidate={null} />)
    expect(screen.getByTestId('layer-review-count')).toHaveTextContent('待生成')
  })

  const copyPhases: Array<[LayerViewPhase, string, string]> = [
    ['empty', '还没有分层用立绘', 'See-through 分解需要先接受一张分层用立绘'],
    ['blocked', '还没有可采用的图层候选', '查看右侧原因']
  ]

  it.each(copyPhases)(
    'renders the %s phase with its own title and description',
    (phase, title, description) => {
      render(<LayerReviewCanvas {...canvasProps({ phase, candidate: null })} />)

      expect(screen.getByTestId('layer-review-canvas')).toHaveAttribute('data-phase', phase)
      expect(screen.getByRole('heading', { level: 3, name: title })).toBeInTheDocument()
      expect(screen.getByText(new RegExp(description))).toBeInTheDocument()
    }
  )

  it('composites the layer previews instead of trusting a flattened composite image', () => {
    const { container } = render(<LayerReviewCanvas {...canvasProps()} />)

    const stack = screen.getByRole('img', { name: '图层候选合成预览' })
    expect(stack).toBeInTheDocument()
    expect(container.querySelectorAll('img')).toHaveLength(4)
    expect(screen.queryByAltText('图层候选合成预览')).not.toBeInTheDocument()
  })

  it('keeps the selected preview mode accessible and the artboard geometry stable', () => {
    const onModeChange = vi.fn()
    const props = canvasProps({ onModeChange })
    const { rerender } = render(<LayerReviewCanvas {...props} />)

    const compositeFrame = screen.getByTestId('layer-review-frame')
    expect(compositeFrame).toHaveAttribute('data-mode', 'composite')
    const compositeArtboard = screen.getByTestId('layer-review-artboard')
    expect(compositeArtboard.style.aspectRatio).toBe('1024 / 1024')
    expect(screen.getByTestId('layer-mode-composite')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('layer-mode-single')).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByTestId('layer-mode-transparent')).toHaveAttribute('aria-pressed', 'false')

    rerender(<LayerReviewCanvas {...props} mode="single" />)
    const singleFrame = screen.getByTestId('layer-review-frame')
    expect(singleFrame).toHaveAttribute('data-mode', 'single')
    expect(screen.getByTestId('layer-review-artboard').style.aspectRatio).toBe(
      compositeArtboard.style.aspectRatio
    )
    expect(screen.getByTestId('layer-mode-single')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByLabelText('选择单层预览')).toBeInTheDocument()

    rerender(<LayerReviewCanvas {...props} mode="transparent" />)
    const transparentFrame = screen.getByTestId('layer-review-frame')
    expect(transparentFrame).toHaveAttribute('data-mode', 'transparent')
    expect(screen.getByTestId('layer-review-artboard').style.aspectRatio).toBe(
      compositeArtboard.style.aspectRatio
    )
    expect(screen.getByTestId('layer-mode-transparent')).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(screen.getByTestId('layer-mode-transparent'))
    expect(onModeChange).toHaveBeenCalledWith('transparent')
  })

  it('offers preparation and PSD import in the empty phase', () => {
    const onOpenPreparation = vi.fn()
    const onImportPsd = vi.fn()
    render(
      <LayerReviewCanvas
        {...canvasProps({ phase: 'empty', candidate: null, onOpenPreparation, onImportPsd })}
      />
    )

    expect(screen.getByTestId('layer-review-placeholder')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '去完成立绘准备' }))
    expect(onOpenPreparation).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: '导入 PSD' }))
    expect(onImportPsd).toHaveBeenCalledTimes(1)
  })

  it('explains a failed decomposition without offering a canvas action', () => {
    render(
      <LayerReviewCanvas
        {...canvasProps({
          phase: 'failed',
          candidate: null,
          failureCode: 'LIVE2D_DECOMPOSE_UNAVAILABLE'
        })}
      />
    )

    expect(
      screen.getByText('分解服务不可用：连接超时，没有返回任何图层。可以重试，或直接导入自己的 PSD。')
    ).toBeInTheDocument()
    expect(screen.getByText('错误证据已随任务记录保留，可在任务详情里查看最后一次请求。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '导入 PSD' })).not.toBeInTheDocument()
  })

  it('shows an indeterminate progress panel with decomposition steps instead of a fake percentage', () => {
    render(
      <LayerReviewCanvas
        {...canvasProps({
          phase: 'decomposing',
          candidate: null,
          running: true,
          sourceAssetId: 'asset_source'
        })}
      />
    )

    expect(screen.getByTestId('layer-review-progress')).toBeInTheDocument()
    const bar = screen.getByRole('progressbar', { name: '正在自动分解' })
    expect(bar).toHaveAttribute('data-state', 'indeterminate')
    expect(screen.queryByText(/62%/)).not.toBeInTheDocument()
    for (const step of ['切分图层', '估计 alpha', '合成校验', '等待审查']) {
      expect(screen.getByText(step)).toBeInTheDocument()
    }
    expect(screen.getByAltText('来源立绘预览')).toBeInTheDocument()
  })

  it('reports unreadable candidate content instead of guessing a preview', () => {
    render(
      <LayerReviewCanvas
        {...canvasProps({ phase: 'blocked', candidate: candidate({ candidateState: null }) })}
      />
    )

    expect(screen.getByTestId('layer-review-placeholder')).toBeInTheDocument()
    expect(screen.getByText('候选内容无法读取，无法生成合成预览。')).toBeInTheDocument()
  })
})
