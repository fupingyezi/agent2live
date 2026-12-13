import React, { useRef, useState } from 'react'
import type { PetRuntimeDto } from '@agent2live/contracts'
import type { LoadedLive2D, Live2DMetrics } from '@agent2live/live2d-runtime'
import { ModelErrorCard } from './ModelErrorCard'
import { PetCanvas } from './PetCanvas'
import { PetHoverMenu, type PetHoverPanel } from './PetHoverMenu'
import { savePetWindow } from './api'
import styles from './pet.module.scss'
import { usePetWindow } from './usePetWindow'
import { usePetTestControls } from './usePetTestControls'
import type { PetWindowBinding } from './usePetWindowBinding'

export interface PetRuntimeViewProps {
  runtime: PetRuntimeDto
  binding: PetWindowBinding
}

const MENU_ENABLED: Record<PetHoverPanel, boolean> = {
  chat: false,
  status: false,
  conversation: false
}

const TAP_FALLBACKS = ['nod', 'wave', 'idle'] as const

async function playTapFeedback(model: LoadedLive2D | null): Promise<void> {
  if (model === null) return
  for (const experience of TAP_FALLBACKS) {
    try {
      if (await model.playExperience(experience)) return
    } catch (error) {
      console.warn('[agent2live] pet feedback failed', error)
    }
  }
}

async function saveWindowPosition(petId: string): Promise<void> {
  const windowState = await window.agent2live.getPetWindowState()
  await savePetWindow(petId, {
    x: windowState.bounds.x,
    y: windowState.bounds.y
  })
}

export const PetRuntimeView: React.FC<PetRuntimeViewProps> = ({ runtime, binding }) => {
  const [metrics, setMetrics] = useState<Live2DMetrics | null>(null)
  const [model, setModel] = useState<LoadedLive2D | null>(null)
  const [focusVisible, setFocusVisible] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  usePetTestControls(model)
  const interaction = usePetWindow({
    active: model !== null,
    clickThrough: runtime.window.clickThrough,
    focusVisible,
    hitTest: (x, y) => model?.hitTest(x, y) ?? false,
    menuHovered: (x, y) => {
      const rect = menuRef.current?.getBoundingClientRect()
      return (
        rect !== undefined &&
        x >= rect.left - 8 &&
        x <= rect.right + 8 &&
        y >= rect.top - 8 &&
        y <= rect.bottom + 16
      )
    },
    onTap: () => {
      void playTapFeedback(model)
    },
    onMoveEnd: async () => {
      await saveWindowPosition(runtime.petId)
    }
  })

  return (
    <main
      className={styles.app!}
      data-testid="pet-ready"
      data-interactive-state={interaction.interactive ? 'active' : 'passthrough'}
      data-model-width={metrics === null ? undefined : String(metrics.width)}
      data-model-height={metrics === null ? undefined : String(metrics.height)}
      data-viewport-width={metrics === null ? undefined : String(metrics.viewport.width)}
      data-viewport-height={metrics === null ? undefined : String(metrics.viewport.height)}
      onPointerDown={interaction.onPointerDown}
      onPointerMove={interaction.onPointerMove}
      onPointerUp={interaction.onPointerUp}
    >
      <PetCanvas
        runtime={runtime}
        onMetrics={async (next) => {
          await binding.metrics(next)
          setMetrics(next)
        }}
        onReady={binding.ready}
        onError={binding.failed}
        onModelChange={setModel}
        onFocus={() => setFocusVisible(true)}
        onBlur={() => setFocusVisible(false)}
        onActivate={() => void playTapFeedback(model)}
      />
      {model !== null && metrics !== null ? (
        <div
          ref={menuRef}
          className={styles.hoverAnchor!}
          style={{
            left: metrics.headAnchor.x,
            top: Math.max(4, metrics.headAnchor.y - 44)
          }}
        >
          <PetHoverMenu visible={interaction.menuVisible} enabled={MENU_ENABLED} onSelect={() => undefined} />
        </div>
      ) : null}
      {binding.error !== null ? (
        <ModelErrorCard
          hasPreviousFrame={binding.hasPreviousFrame}
          onRetry={binding.retry}
          onOpenSettings={() => void window.agent2live.showStudio()}
        />
      ) : null}
    </main>
  )
}
