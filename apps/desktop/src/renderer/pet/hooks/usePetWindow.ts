import { useCallback, useEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import type { PetWindowFlip } from '@desktop/shared'

const HIT_CHECK_THROTTLE_MS = 50

const MENU_HIDE_DELAY_MS = 160

const DRAG_THRESHOLD_PX = 6

export interface PetWindowOptions {
  active: boolean
  clickThrough: boolean
  focusVisible?: boolean
  hitTest(clientX: number, clientY: number): boolean
  menuHovered(clientX: number, clientY: number): boolean
  onTap(): void
  onMoveEnd(): void | Promise<void>
  onFlipChange?(flipped: PetWindowFlip): void
  now?: () => number
}

export interface PetWindowController {
  interactive: boolean
  menuVisible: boolean
  onPointerDown(event: ReactPointerEvent<HTMLElement>): void
  onPointerMove(event: ReactPointerEvent<HTMLElement>): void
  onPointerUp(event: ReactPointerEvent<HTMLElement>): void
}

interface HoverControls {
  interactive: boolean
  menuVisible: boolean
  setInteractive(enabled: boolean): void
  showMenu(): void
  scheduleMenuHide(): void
  resetVisual(): void
}

interface DragState {
  active: boolean
  moved: number
  lastX: number
  lastY: number
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[data-interactive]') !== null
}

function usePetHoverControls(options: PetWindowOptions): HoverControls {
  const [interactive, setInteractiveState] = useState(false)
  const [menuVisible, setMenuVisible] = useState(false)
  const interactiveRef = useRef(false)
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearMenuHide = useCallback((): void => {
    if (hideTimerRef.current === null) return
    clearTimeout(hideTimerRef.current)
    hideTimerRef.current = null
  }, [])

  const setInteractive = useCallback((next: boolean): void => {
    if (interactiveRef.current === next) return
    interactiveRef.current = next
    setInteractiveState(next)
    void window.agent2live.setPetInteractive(next).catch((error: unknown) => {
      console.warn('[agent2live] pet interaction update failed', error)
    })
  }, [])

  const showMenu = useCallback((): void => {
    clearMenuHide()
    setMenuVisible(true)
  }, [clearMenuHide])

  const scheduleMenuHide = useCallback((): void => {
    if (hideTimerRef.current !== null) return
    hideTimerRef.current = setTimeout(() => {
      hideTimerRef.current = null
      setMenuVisible(false)
    }, MENU_HIDE_DELAY_MS)
  }, [])

  const resetVisual = useCallback((): void => {
    setInteractive(false)
    setMenuVisible(false)
    clearMenuHide()
  }, [clearMenuHide, setInteractive])

  useEffect(() => {
    if (!options.active || options.clickThrough) {
      resetVisual()
      return
    }
    // 从显式穿透恢复时先重新接收指针，再由下一次命中检测把透明像素交还桌面。
    setInteractive(true)
  }, [options.active, options.clickThrough, resetVisual, setInteractive])

  useEffect(() => {
    if (options.active && !options.clickThrough && options.focusVisible === true) {
      showMenu()
      setInteractive(true)
      return
    }
    scheduleMenuHide()
  }, [options.active, options.clickThrough, options.focusVisible, scheduleMenuHide, setInteractive, showMenu])

  useEffect(() => clearMenuHide, [clearMenuHide])

  return {
    interactive,
    menuVisible:
      options.active && !options.clickThrough && options.focusVisible === true ? true : menuVisible,
    setInteractive,
    showMenu,
    scheduleMenuHide,
    resetVisual
  }
}

function advanceDrag(
  state: DragState,
  event: ReactPointerEvent<HTMLElement>,
  onFlipChange: ((flipped: PetWindowFlip) => void) | undefined
): void {
  const dx = event.screenX - state.lastX
  const dy = event.screenY - state.lastY
  state.lastX = event.screenX
  state.lastY = event.screenY
  state.moved += Math.abs(dx) + Math.abs(dy)
  if (state.moved > DRAG_THRESHOLD_PX && (dx !== 0 || dy !== 0)) {
    void window.agent2live.movePetBy(dx, dy).then((next) => {
      if (next.flipped !== undefined) onFlipChange?.(next.flipped)
    })
  }
}

function finishDrag(state: DragState, options: PetWindowOptions, resetVisual: () => void): void {
  if (!state.active) return
  state.active = false
  const moved = state.moved
  state.moved = 0
  resetVisual()
  if (moved <= DRAG_THRESHOLD_PX) {
    options.onTap()
    return
  }
  void Promise.resolve(options.onMoveEnd()).catch((error: unknown) => {
    console.warn('[agent2live] pet position save failed', error)
  })
}

function usePetPointerControls(
  options: PetWindowOptions,
  controls: HoverControls
): {
  onPointerDown(event: ReactPointerEvent<HTMLElement>): void
  onPointerMove(event: ReactPointerEvent<HTMLElement>): void
  onPointerUp(): void
  reset(): void
} {
  const optionsRef = useRef(options)
  optionsRef.current = options
  const dragRef = useRef<DragState>({ active: false, moved: 0, lastX: 0, lastY: 0 })
  const lastHitCheckRef = useRef(-Infinity)
  const now = options.now ?? (() => performance.now())

  const reset = useCallback((): void => {
    dragRef.current.active = false
    dragRef.current.moved = 0
    controls.resetVisual()
  }, [controls])

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>): void => {
    const current = optionsRef.current
    if (
      !current.active ||
      current.clickThrough ||
      isInteractiveTarget(event.target) ||
      event.button !== 0 ||
      !current.hitTest(event.clientX, event.clientY)
    ) {
      return
    }
    controls.showMenu()
    controls.setInteractive(true)
    dragRef.current = { active: true, moved: 0, lastX: event.screenX, lastY: event.screenY }
    event.preventDefault()
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>): void => {
    const current = optionsRef.current
    if (current.clickThrough) {
      controls.setInteractive(false)
      return
    }
    if (isInteractiveTarget(event.target)) {
      controls.setInteractive(true)
      return
    }
    if (!current.active) {
      controls.setInteractive(false)
      return
    }
    if (dragRef.current.active) {
      advanceDrag(dragRef.current, event, current.onFlipChange)
      return
    }
    const timestamp = now()
    if (timestamp - lastHitCheckRef.current < HIT_CHECK_THROTTLE_MS) return
    lastHitCheckRef.current = timestamp
    if (current.menuHovered(event.clientX, event.clientY) || current.hitTest(event.clientX, event.clientY)) {
      controls.showMenu()
      controls.setInteractive(true)
      return
    }
    controls.setInteractive(false)
    controls.scheduleMenuHide()
  }

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp: () => finishDrag(dragRef.current, optionsRef.current, controls.resetVisual),
    reset
  }
}

export function usePetWindow(options: PetWindowOptions): PetWindowController {
  const controls = usePetHoverControls(options)
  const pointer = usePetPointerControls(options, controls)
  const resetRef = useRef(pointer.reset)
  resetRef.current = pointer.reset

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') resetRef.current()
    }
    const onBlur = (): void => resetRef.current()
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', onBlur)
      resetRef.current()
    }
  }, [])

  return {
    interactive: controls.interactive,
    menuVisible: controls.menuVisible,
    onPointerDown: pointer.onPointerDown,
    onPointerMove: pointer.onPointerMove,
    onPointerUp: pointer.onPointerUp
  }
}
