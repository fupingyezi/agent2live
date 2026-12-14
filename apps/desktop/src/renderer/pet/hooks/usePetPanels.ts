import { useCallback, useEffect, useRef, useState } from 'react'
import type { PetRuntimeDto } from '@agent2live/contracts'
import type { PetPanelRequest } from '@desktop/shared'

export type PetPanel = 'chat' | 'status' | 'conversation' | null

export const PET_PANEL_REQUESTS: Record<Exclude<PetPanel, null>, PetPanelRequest> = {
  chat: { width: 320, height: 240, side: 'above' },
  status: { width: 360, height: 398, side: 'above' },
  conversation: { width: 450, height: 636, side: 'above' }
}

export interface UsePetPanelsOptions {
  runtime: PetRuntimeDto
  baseSize: { width: number; height: number }
}

export interface PetPanelsController {
  panel: PetPanel
  openPanel(panel: Exclude<PetPanel, null>): Promise<void>
  closePanel(): Promise<void>
}

export function usePetPanels({ runtime, baseSize }: UsePetPanelsOptions): PetPanelsController {
  const [panel, setPanel] = useState<PetPanel>(null)
  const panelRef = useRef<PetPanel>(null)
  const baseSizeRef = useRef(baseSize)
  baseSizeRef.current = baseSize
  panelRef.current = panel

  const applyPanel = useCallback(
    async (request: PetPanelRequest | null): Promise<void> => {
      const size = baseSizeRef.current
      if (size.width <= 0 || size.height <= 0) return
      await window.agent2live.setPetBounds({
        width: size.width,
        height: size.height,
        config: runtime.window,
        panel: request
      })
      await window.agent2live.setPetInteractive(request === null ? !runtime.window.clickThrough : true)
    },
    [runtime.window]
  )

  const closePanel = useCallback(async (): Promise<void> => {
    if (panelRef.current === null) return
    panelRef.current = null
    setPanel(null)
    await applyPanel(null)
  }, [applyPanel])

  const openPanel = useCallback(
    async (next: Exclude<PetPanel, null>): Promise<void> => {
      if (panelRef.current === next) {
        await closePanel()
        return
      }
      if (panelRef.current !== null) await applyPanel(null)
      panelRef.current = next
      setPanel(next)
      await applyPanel(PET_PANEL_REQUESTS[next])
    },
    [applyPanel, closePanel]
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

  useEffect(() => {
    return () => {
      if (panelRef.current !== null) void applyPanel(null)
    }
  }, [applyPanel])

  return { panel, openPanel, closePanel }
}
