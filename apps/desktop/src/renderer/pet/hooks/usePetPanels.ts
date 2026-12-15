import { useCallback, useEffect, useRef, useState } from 'react'
import type { PetRuntimeDto } from '@agent2live/contracts'
import { petWindowBaseSize, PET_WINDOW_PANEL_ZONE, type PetWindowFlip } from '@desktop/shared'
import { flippedFromState } from '../pet-window-layout'

export type PetPanel = 'chat' | 'status' | 'conversation' | null

export interface UsePetPanelsOptions {
  runtime: PetRuntimeDto
  baseSize: { width: number; height: number }
  onFlippedChange?(flipped: PetWindowFlip): void
}

export interface PetPanelsController {
  panel: PetPanel
  openPanel(panel: Exclude<PetPanel, null>): Promise<void>
  closePanel(): Promise<void>
}

/** 窗口按全部内容同时可见恒定计算，面板开合只同步窗口并切换交互态。 */
export function usePetPanels({
  runtime,
  baseSize,
  onFlippedChange
}: UsePetPanelsOptions): PetPanelsController {
  const [panel, setPanel] = useState<PetPanel>(null)
  const panelRef = useRef<PetPanel>(null)
  const baseSizeRef = useRef(baseSize)
  baseSizeRef.current = baseSize
  panelRef.current = panel

  const syncWindow = useCallback(async (): Promise<void> => {
    const size = baseSizeRef.current
    if (size.width <= 0 || size.height <= 0) return
    const base = petWindowBaseSize(size)
    const state = await window.agent2live.setPetBounds({
      width: base.width,
      height: base.height,
      config: runtime.window,
      panel: PET_WINDOW_PANEL_ZONE
    })
    onFlippedChange?.(flippedFromState(state))
  }, [runtime.window, onFlippedChange])

  const closePanel = useCallback(async (): Promise<void> => {
    if (panelRef.current === null) return
    panelRef.current = null
    setPanel(null)
    await syncWindow()
    await window.agent2live.setPetInteractive(!runtime.window.clickThrough)
  }, [runtime.window.clickThrough, syncWindow])

  const openPanel = useCallback(
    async (next: Exclude<PetPanel, null>): Promise<void> => {
      if (panelRef.current === next) {
        await closePanel()
        return
      }
      panelRef.current = next
      setPanel(next)
      await syncWindow()
      await window.agent2live.setPetInteractive(true)
    },
    [closePanel, syncWindow]
  )

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') void closePanel()
    }
    const onPointerDown = (event: PointerEvent): void => {
      if (panelRef.current === null) return
      if (event.target instanceof Element && event.target.closest('[data-pet-panel]') !== null) return
      void closePanel()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [closePanel])

  return { panel, openPanel, closePanel }
}
