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
  const phases: Array<[LayerViewPhase, string, string]> = [
    ['empty', '还没有分层用立绘', 'See-through 分解需要先接受一张分层用立绘'],
    ['uploading', '正在解析你的 PSD', '本机 worker 正在解析图层'],
    ['decomposing', '正在生成图层候选', 'See-through 分解正在运行'],
    ['preview_ready', '图层候选可以审查', '在右侧选择候选'],
    ['blocked', '还没有可采用的图层候选', '查看右侧原因'],
    ['failed', '最近一次运行失败', '直接导入自己的 PSD']
  ]

  it.each(phases)('renders the %s phase with its own title and description', (phase, title, description) => {
    render(<LayerReviewCanvas {...canvasProps({ phase, candidate: null })} />)

    expect(screen.getByTestId('layer-review-canvas')).toHaveAttribute('data-phase', phase)
    expect(screen.getByRole('heading', { level: 2, name: title })).toBeInTheDocument()
    expect(screen.getByText(new RegExp(description))).toBeInTheDocument()
  })

  it('keeps the selected preview mode accessible and the frame geometry stable', () => {
    const onModeChange = vi.fn()
    const props = canvasProps({ onModeChange })
    const { rerender } = render(<LayerReviewCanvas {...props} />)

    const compositeFrame = screen.getByTestId('layer-review-frame')
    expect(compositeFrame).toHaveAttribute('data-mode', 'composite')
    expect(compositeFrame.style.aspectRatio).toBe('1024 / 1024')
    expect(screen.getByTestId('layer-mode-composite')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('layer-mode-single')).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByTestId('layer-mode-transparent')).toHaveAttribute('aria-pressed', 'false')

    rerender(<LayerReviewCanvas {...props} mode="single" />)
    const singleFrame = screen.getByTestId('layer-review-frame')
    expect(singleFrame).toHaveAttribute('data-mode', 'single')
    expect(singleFrame.style.aspectRatio).toBe(compositeFrame.style.aspectRatio)
    expect(screen.getByTestId('layer-mode-single')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByLabelText('选择单层预览')).toBeInTheDocument()

    rerender(<LayerReviewCanvas {...props} mode="transparent" />)
    const transparentFrame = screen.getByTestId('layer-review-frame')
    expect(transparentFrame).toHaveAttribute('data-mode', 'transparent')
    expect(transparentFrame.style.aspectRatio).toBe(compositeFrame.style.aspectRatio)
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

  it('keeps PSD import reachable after a failed run', () => {
    const onImportPsd = vi.fn()
    render(<LayerReviewCanvas {...canvasProps({ phase: 'failed', candidate: null, onImportPsd })} />)

    fireEvent.click(screen.getByRole('button', { name: '导入 PSD' }))
    expect(onImportPsd).toHaveBeenCalledTimes(1)
  })

  it('overlays decomposition progress while the run is active', () => {
    render(<LayerReviewCanvas {...canvasProps({ phase: 'decomposing', candidate: null, running: true })} />)

    expect(screen.getByTestId('layer-review-progress')).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: '图层分解进度' })).toBeInTheDocument()
    expect(screen.getByText('正在分解图层…')).toBeInTheDocument()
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
