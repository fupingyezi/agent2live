// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Live2DLayerDocumentState } from '@agent2live/contracts'
import type { PsdSelection } from '../../../../views/PsdView/psd-store'
import type { SelectionTool } from '../PsdCanvas'

vi.mock('@studio/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@studio/api')>()),
  getAssetContent: vi.fn().mockRejectedValue(new Error('no assets in canvas tests'))
}))

import { PsdCanvas } from '../PsdCanvas'

function fakeCanvasContext(): CanvasRenderingContext2D {
  const context = {
    clearRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    drawImage: vi.fn(),
    fillRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    stroke: vi.fn(),
    strokeRect: vi.fn(),
    putImageData: vi.fn(),
    getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 })),
    createImageData: (width: number, height: number) => ({
      data: new Uint8ClampedArray(width * height * 4),
      width,
      height
    }),
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1
  }
  return context as unknown as CanvasRenderingContext2D
}

/** jsdom 的 Event 构造器不保留 pointer 字段；用 MouseEvent 派生一个可派发的 PointerEvent。 */
class FakePointerEvent extends MouseEvent {
  readonly pointerId: number

  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init)
    this.pointerId = init.pointerId ?? 0
  }
}

let canvasContext: CanvasRenderingContext2D

beforeEach(() => {
  canvasContext = fakeCanvasContext()
  Object.defineProperty(window, 'PointerEvent', {
    configurable: true,
    value: FakePointerEvent
  })
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => canvasContext
  })
  Object.defineProperty(HTMLCanvasElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      left: 0,
      top: 0,
      width: 32,
      height: 32,
      right: 32,
      bottom: 32,
      x: 0,
      y: 0,
      toJSON: () => ({})
    })
  })
})

afterEach(() => {
  cleanup()
})

function layerState(): Live2DLayerDocumentState {
  return {
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 32,
    height: 32,
    bindingReadyPsdAssetId: 'psd-asset',
    items: [
      {
        id: 'body',
        name: 'body',
        role: 'body',
        bbox: [0, 0, 32, 32],
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        previewAssetId: 'preview-body',
        locked: false
      },
      {
        id: 'face',
        name: 'face',
        role: 'face',
        bbox: [10, 20, 18, 24],
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        previewAssetId: 'preview-face',
        locked: false
      }
    ],
    validation: { passed: true, blockers: [], warnings: [] }
  }
}

interface CanvasProps {
  tool?: SelectionTool
  selection?: PsdSelection | null
  selectedLayerIds?: string[]
  activeLayerId?: string | null
  readOnly?: boolean
  cutPathBounds?: readonly [number, number, number, number] | null
  awaitingCutPathFront?: boolean
}

function renderCanvas(props: CanvasProps = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const onMaskResult = vi.fn<(selection: PsdSelection) => void>()
  const onCutPathPoints = vi.fn()
  const onCutPathFrontPick = vi.fn()
  const handlers = {
    onNudgeSelection: vi.fn(),
    onCommitSelectionMove: vi.fn(),
    onCancel: vi.fn()
  }
  const view = render(
    <QueryClientProvider client={client}>
      <PsdCanvas
        state={layerState()}
        activeLayerId={props.activeLayerId === undefined ? 'face' : props.activeLayerId}
        selectedLayerIds={props.selectedLayerIds ?? []}
        selection={props.selection ?? null}
        selectionPreview={null}
        tool={props.tool ?? 'rect'}
        tolerance={24}
        contiguous
        readOnly={props.readOnly ?? false}
        cutPathBounds={props.cutPathBounds ?? null}
        awaitingCutPathFront={props.awaitingCutPathFront ?? false}
        onCutPathPoints={onCutPathPoints}
        onCutPathFrontPick={onCutPathFrontPick}
        onMaskResult={onMaskResult}
        {...handlers}
      />
    </QueryClientProvider>
  )
  return { ...view, onMaskResult, onCutPathPoints, onCutPathFrontPick, ...handlers }
}

function drag(canvas: HTMLElement, from: [number, number], to: [number, number]): void {
  fireEvent.pointerDown(canvas, { button: 0, clientX: from[0], clientY: from[1], pointerId: 1 })
  fireEvent.pointerMove(canvas, { clientX: to[0], clientY: to[1], pointerId: 1 })
  fireEvent.pointerUp(canvas, { pointerId: 1 })
}

describe('PsdCanvas rectangle selection', () => {
  it('draws a document selection without requiring a selected layer', () => {
    const { onMaskResult } = renderCanvas({ tool: 'rect', activeLayerId: null })
    const canvas = screen.getByTestId('psd-canvas')

    drag(canvas, [2, 2], [28, 28])

    const selection = onMaskResult.mock.calls[0]![0] as PsdSelection
    expect(selection).toMatchObject({ layerId: null, width: 32, height: 32 })
    expect(selection.mask[2 * 32 + 2]).toBe(1)
  })

  it('keeps a rectangle in document space when it crosses the active layer bounds', () => {
    const { onMaskResult } = renderCanvas({ tool: 'rect' })
    const canvas = screen.getByTestId('psd-canvas')

    drag(canvas, [0, 0], [31, 31])

    const selection = onMaskResult.mock.calls[0]![0] as PsdSelection
    expect(selection).toMatchObject({ layerId: null, width: 32, height: 32 })
    expect(selection.mask).toHaveLength(32 * 32)
    expect(selection.mask[0]).toBe(1)
    expect(selection.mask[30 * 32 + 30]).toBe(1)
  })

  it('emits a rectangle mask in document coordinates', () => {
    const { onMaskResult } = renderCanvas({ tool: 'rect' })
    const canvas = screen.getByTestId('psd-canvas')

    drag(canvas, [12, 21], [16, 23])

    expect(onMaskResult).toHaveBeenCalledTimes(1)
    const selection = onMaskResult.mock.calls[0]![0] as PsdSelection
    expect(selection).toMatchObject({ layerId: null, width: 32, height: 32 })
    expect(selection.mask).toHaveLength(32 * 32)
    expect(selection.mask[21 * 32 + 12]).toBe(1)
    expect(selection.mask[22 * 32 + 15]).toBe(1)
    expect(selection.mask[20 * 32 + 10]).toBe(0)
    expect(selection.mask[23 * 32 + 16]).toBe(0)
  })

  it('produces the same mask when the drag is reversed', () => {
    const { onMaskResult } = renderCanvas({ tool: 'rect' })
    const canvas = screen.getByTestId('psd-canvas')

    drag(canvas, [12, 21], [16, 23])
    drag(canvas, [16, 23], [12, 21])

    const first = onMaskResult.mock.calls[0]![0] as PsdSelection
    const second = onMaskResult.mock.calls[1]![0] as PsdSelection
    expect(second.mask).toEqual(first.mask)
  })
})

describe('PsdCanvas existing selection tools', () => {
  it('keeps freehand lasso masks in document space', () => {
    const { onMaskResult } = renderCanvas({ tool: 'lasso' })
    const canvas = screen.getByTestId('psd-canvas')

    fireEvent.pointerDown(canvas, { button: 0, clientX: 10, clientY: 20, pointerId: 1 })
    fireEvent.pointerMove(canvas, { clientX: 18, clientY: 20, pointerId: 1 })
    fireEvent.pointerMove(canvas, { clientX: 18, clientY: 24, pointerId: 1 })
    fireEvent.pointerUp(canvas, { pointerId: 1 })

    expect(onMaskResult).toHaveBeenCalledTimes(1)
    const selection = onMaskResult.mock.calls[0]![0] as PsdSelection
    expect(selection.layerId).toBeNull()
    expect(selection.width).toBe(32)
    expect(selection.height).toBe(32)
    expect(Array.from(selection.mask).some((value) => value !== 0)).toBe(true)
  })

  it('closes a polygon after three clicks and a double click', () => {
    const { onMaskResult } = renderCanvas({ tool: 'polygon' })
    const canvas = screen.getByTestId('psd-canvas')

    fireEvent.click(canvas, { clientX: 10, clientY: 20, detail: 1 })
    fireEvent.click(canvas, { clientX: 18, clientY: 20, detail: 1 })
    fireEvent.click(canvas, { clientX: 18, clientY: 24, detail: 1 })
    fireEvent.click(canvas, { clientX: 10, clientY: 24, detail: 1 })
    fireEvent.doubleClick(canvas)

    expect(onMaskResult).toHaveBeenCalledTimes(1)
    const selection = onMaskResult.mock.calls[0]![0] as PsdSelection
    expect(selection.layerId).toBeNull()
    expect(Array.from(selection.mask).some((value) => value !== 0)).toBe(true)
  })

  it('nudges, commits and cancels selection moves from the canvas keyboard', () => {
    const { onNudgeSelection, onCommitSelectionMove, onCancel } = renderCanvas({ tool: 'wand' })
    const canvas = screen.getByTestId('psd-canvas')

    fireEvent.keyDown(canvas, { key: 'ArrowRight' })
    fireEvent.keyDown(canvas, { key: 'ArrowRight', shiftKey: true })
    fireEvent.keyDown(canvas, { key: 'Enter' })
    fireEvent.keyDown(canvas, { key: 'Escape' })

    expect(onNudgeSelection.mock.calls).toEqual([
      [1, 0],
      [10, 0]
    ])
    expect(onCommitSelectionMove).toHaveBeenCalledTimes(1)
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
})

describe('PsdCanvas read-only comparison view', () => {
  it('renders a labelled read-only canvas that ignores pointer gestures', () => {
    const { onMaskResult } = renderCanvas({ tool: 'rect', readOnly: true })
    const canvas = screen.getByTestId('psd-candidate-canvas')

    expect(canvas).toHaveAttribute('aria-label', 'AI 改动预览')
    expect(canvas).toHaveAttribute('role', 'img')
    expect(canvas).toHaveAttribute('tabindex', '-1')

    drag(canvas, [12, 21], [16, 23])
    expect(onMaskResult).not.toHaveBeenCalled()
  })
})

describe('PsdCanvas selection chip', () => {
  it('shows the selected pixel count over the canvas', () => {
    const selection: PsdSelection = {
      layerId: 'face',
      width: 8,
      height: 4,
      mask: new Uint8Array(32).fill(1)
    }
    renderCanvas({ selection })

    expect(screen.getByTestId('psd-selection-chip')).toHaveTextContent('选区 32 px')
  })
})

describe('PsdCanvas selected layer bounds', () => {
  it('outlines every selected layer on the composite canvas', () => {
    const strokeRect = canvasContext.strokeRect as unknown as ReturnType<typeof vi.fn>
    strokeRect.mockClear()

    renderCanvas({ selectedLayerIds: ['body', 'face'] })

    expect(canvasContext.lineWidth).toBe(2)
    expect(strokeRect).toHaveBeenCalledWith(1, 1, 30, 30)
    expect(strokeRect).toHaveBeenCalledWith(11, 21, 6, 2)
  })
})

describe('PsdCanvas cut path line tool', () => {
  it('emits an open path clamped to the target bbox without producing a selection mask', () => {
    const { onMaskResult, onCutPathPoints } = renderCanvas({
      tool: 'line',
      activeLayerId: 'face',
      cutPathBounds: [10, 20, 18, 24]
    })
    const canvas = screen.getByTestId('psd-canvas')

    drag(canvas, [0, 0], [31, 31])

    expect(onMaskResult).not.toHaveBeenCalled()
    expect(onCutPathPoints).toHaveBeenCalledWith([
      { x: 10, y: 20 },
      { x: 18, y: 24 }
    ])
  })

  it('routes a canvas click to the front-side picker while awaiting the front side', () => {
    const { onMaskResult, onCutPathPoints, onCutPathFrontPick } = renderCanvas({
      tool: 'line',
      activeLayerId: 'face',
      cutPathBounds: [10, 20, 18, 24],
      awaitingCutPathFront: true
    })
    const canvas = screen.getByTestId('psd-canvas')

    fireEvent.pointerDown(canvas, { button: 0, clientX: 5, clientY: 5, pointerId: 1 })
    fireEvent.pointerUp(canvas, { pointerId: 1 })

    expect(onCutPathFrontPick).toHaveBeenCalledWith({ x: 5, y: 5 })
    expect(onCutPathPoints).not.toHaveBeenCalled()
    expect(onMaskResult).not.toHaveBeenCalled()
  })
})
