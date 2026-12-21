// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { NotificationProvider } from '@agent2live/ui-kit'
import type { Live2DEditRunDto } from '../../../../api/types'
import type { LayerViewPhase } from '../../../../views/LayerView/layer-view'
import { LayerReviewCanvas, type LayerReviewCanvasProps } from '../LayerReviewCanvas'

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
    resultId: 'default',
    documentId: 'doc_layers',
    intent: '导入 PSD 生成图层候选',
    operationSource: 'manual',
    status: 'preview_ready',
    proposalSchema: 'live2d-layer-document/1',
    proposalHash: 'a'.repeat(64),
    baseRowVersion: 4,
    baseContentHash: 'hash_layers_1',
    context: { sourceKind: 'psd_import' },
    candidateState: layerState(),
    candidateOperations: null,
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

function renderCanvas(props: LayerReviewCanvasProps) {
  return render(
    <NotificationProvider>
      <LayerReviewCanvas {...props} />
    </NotificationProvider>
  )
}

describe('LayerReviewCanvas', () => {
  it('uses 分层结果 as the card title without repeating the layer count', () => {
    renderCanvas(canvasProps())

    expect(screen.getByTestId('layer-review-header')).toHaveAttribute('data-state', 'preview_ready')
    expect(screen.getByRole('heading', { level: 2, name: '分层结果' })).toBeInTheDocument()
    expect(screen.queryByTestId('layer-review-count')).not.toBeInTheDocument()
  })

  const statusPhases: Array<[LayerViewPhase, string]> = [
    ['empty', '还没有分层用立绘'],
    ['blocked', '方案不可用']
  ]

  it.each(statusPhases)('renders the %s phase with a short status title', (phase, title) => {
    renderCanvas(canvasProps({ phase, candidate: null }))

    expect(screen.getByTestId('layer-review-canvas')).toHaveAttribute('data-phase', phase)
    expect(screen.getByRole('heading', { level: 3, name: title })).toBeInTheDocument()
  })

  it('composites the layer previews instead of trusting a flattened composite image', () => {
    const { container } = renderCanvas(canvasProps())

    const stack = screen.getByRole('img', { name: '图层方案合成预览' })
    expect(stack).toBeInTheDocument()
    expect(container.querySelectorAll('img')).toHaveLength(4)
    expect(screen.queryByAltText('图层方案合成预览')).not.toBeInTheDocument()
  })

  it('keeps the selected preview mode accessible and the artboard geometry stable', () => {
    const onModeChange = vi.fn()
    const props = canvasProps({ onModeChange })
    const { rerender } = renderCanvas(props)

    const compositeFrame = screen.getByTestId('layer-review-frame')
    expect(compositeFrame).toHaveAttribute('data-mode', 'composite')
    const compositeArtboard = screen.getByTestId('layer-review-artboard')
    expect(compositeArtboard.style.aspectRatio).toBe('1024 / 1024')
    expect(screen.getByTestId('layer-mode-composite')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('layer-mode-single')).toHaveAttribute('aria-pressed', 'false')

    rerender(
      <NotificationProvider>
        <LayerReviewCanvas {...props} mode="single" selectedLayerId="layer_face" />
      </NotificationProvider>
    )
    const singleFrame = screen.getByTestId('layer-review-frame')
    expect(singleFrame).toHaveAttribute('data-mode', 'single')
    expect(screen.getByTestId('layer-review-artboard').style.aspectRatio).toBe(
      compositeArtboard.style.aspectRatio
    )
    expect(screen.getByTestId('layer-mode-single')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByAltText('单层预览：脸 · layer_face')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('layer-mode-composite'))
    expect(onModeChange).toHaveBeenCalledWith('composite')
  })

  it('offers preparation and PSD import in the empty phase', () => {
    const onOpenPreparation = vi.fn()
    const onImportPsd = vi.fn()
    renderCanvas(canvasProps({ phase: 'empty', candidate: null, onOpenPreparation, onImportPsd }))

    expect(screen.getByTestId('layer-review-placeholder')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '去完成立绘准备' }))
    expect(onOpenPreparation).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: '导入 PSD' }))
    expect(onImportPsd).toHaveBeenCalledTimes(1)
  })

  it('explains a failed decomposition without offering a canvas action', () => {
    renderCanvas(
      canvasProps({
        phase: 'failed',
        candidate: null,
        failureCode: 'LIVE2D_DECOMPOSE_UNAVAILABLE'
      })
    )

    expect(screen.getByText('分解服务不可用：连接超时，未返回图层。可重试或导入 PSD。')).toBeInTheDocument()
    expect(screen.getByText('错误信息已保留，可在任务详情查看。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '导入 PSD' })).not.toBeInTheDocument()
  })

  it('shows an indeterminate progress panel with decomposition steps instead of a fake percentage', () => {
    renderCanvas(
      canvasProps({
        phase: 'decomposing',
        candidate: null,
        running: true,
        sourceAssetId: 'asset_source'
      })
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

  it('reports unreadable candidate content through a notification instead of shifting the canvas', () => {
    renderCanvas(canvasProps({ phase: 'blocked', candidate: candidate({ candidateState: null }) }))

    expect(screen.getByTestId('layer-review-placeholder')).toBeInTheDocument()
    const region = screen.getByRole('region', { name: '通知' })
    const notice = within(region).getByRole('status')
    expect(notice).toHaveTextContent('方案内容无法读取')
    expect(notice).toHaveTextContent('不能生成合成预览。')
    expect(screen.queryByText('方案内容无法读取，不能生成合成预览。')).not.toBeInTheDocument()
  })
})
