// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import type { PreparationOverlayBox } from '../../../../views/PreparationView/preparation-view'

const hookState = vi.hoisted(() => ({
  useAssetUrl: vi.fn()
}))

vi.mock('@studio/hooks', () => ({ useAssetUrl: hookState.useAssetUrl }))

import { DetectionPreview } from '../DetectionPreview'

afterEach(() => {
  cleanup()
})

beforeEach(() => {
  hookState.useAssetUrl.mockReset()
  hookState.useAssetUrl.mockReturnValue({
    url: 'blob:subject',
    mediaType: 'image/png',
    isLoading: false,
    error: null
  })
})

function overlay(overrides: Partial<PreparationOverlayBox> = {}): PreparationOverlayBox {
  return {
    id: 'identity.anchors',
    label: '身份锚点',
    status: 'warning',
    bounds: { x: 10, y: 20, width: 30, height: 40 },
    ...overrides
  }
}

describe('DetectionPreview', () => {
  it('renders percent overlays for valid evidence only', () => {
    render(
      <DetectionPreview
        assetId="asset_1"
        mode="detection"
        loading={false}
        error={null}
        overlays={[
          overlay(),
          overlay({ id: 'props.risk', label: '道具风险', bounds: { x: -5, y: 10, width: 20, height: 20 } }),
          overlay({
            id: 'body.range',
            label: '身体范围',
            bounds: { x: 10, y: Number.NaN, width: 20, height: 20 }
          }),
          overlay({
            id: 'canvas.bounds',
            label: '画布边界',
            bounds: { x: 90, y: 10, width: 20, height: 20 }
          }),
          overlay({ id: 'text.presence', label: '文字与水印', bounds: null })
        ]}
      />
    )

    expect(screen.getByAltText('待检测主体图')).toBeInTheDocument()
    expect(screen.getByTestId('detection-overlay-identity.anchors')).toHaveStyle({
      left: '10%',
      top: '20%',
      width: '30%',
      height: '40%'
    })
    expect(screen.getByText('身份锚点')).toBeInTheDocument()
    expect(screen.queryByTestId('detection-overlay-props.risk')).not.toBeInTheDocument()
    expect(screen.queryByTestId('detection-overlay-body.range')).not.toBeInTheDocument()
    expect(screen.queryByTestId('detection-overlay-canvas.bounds')).not.toBeInTheDocument()
    expect(screen.queryByTestId('detection-overlay-text.presence')).not.toBeInTheDocument()
  })

  it('switches between detection boxes and the untouched original image', () => {
    const { rerender } = render(
      <DetectionPreview
        assetId="asset_1"
        mode="detection"
        loading={false}
        error={null}
        overlays={[overlay()]}
      />
    )

    expect(screen.getByTestId('detection-overlay-identity.anchors')).toBeInTheDocument()

    rerender(
      <DetectionPreview
        assetId="asset_1"
        mode="original"
        loading={false}
        error={null}
        overlays={[overlay()]}
      />
    )

    expect(screen.queryByTestId('detection-overlay-identity.anchors')).not.toBeInTheDocument()
    expect(screen.getByAltText('待检测主体图')).toBeInTheDocument()
    expect(screen.getByTestId('detection-preview')).toHaveAttribute('data-mode', 'original')
  })

  it('keeps loading, empty and error placeholders inside the same fixed viewport', () => {
    const { rerender } = render(
      <DetectionPreview assetId={null} mode="detection" loading error={null} overlays={[overlay()]} />
    )

    const viewport = screen.getByTestId('detection-preview-viewport')
    expect(within(viewport).getByTestId('detection-preview-placeholder')).toHaveTextContent('正在加载主体图')
    expect(screen.queryByTestId('detection-overlay-identity.anchors')).not.toBeInTheDocument()

    rerender(
      <DetectionPreview assetId={null} mode="detection" loading={false} error={null} overlays={[overlay()]} />
    )

    expect(screen.getByTestId('detection-preview-viewport')).toBe(viewport)
    expect(screen.getByTestId('detection-preview-placeholder')).toHaveTextContent('还没有可检测的主体图')

    rerender(
      <DetectionPreview
        assetId="asset_1"
        mode="detection"
        loading={false}
        error="主体图读取失败"
        overlays={[overlay()]}
      />
    )

    expect(screen.getByTestId('detection-preview-viewport')).toBe(viewport)
    expect(screen.getByRole('alert')).toHaveTextContent('主体图读取失败')
    expect(screen.queryByTestId('detection-overlay-identity.anchors')).not.toBeInTheDocument()
  })
})
