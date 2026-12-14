import React, { useCallback, useEffect, useRef, useState } from 'react'
import { PET_CHAT_SCOPE_KIND, PET_CHAT_SURFACE, type PetRuntimeDto } from '@agent2live/contracts'
import type { LoadedLive2D, Live2DMetrics } from '@agent2live/live2d-runtime'
import { useAgentSessions } from '@renderer/shared'
import { AgentStatusPanel } from '../AgentStatusPanel'
import { ConversationPanel } from '../ConversationPanel'
import { ModelErrorCard } from '../ModelErrorCard'
import { QuickChatInput } from '../QuickChatInput'
import { SpeechBubble } from '../SpeechBubble'
import { TaskCompleteBubble } from '../TaskCompleteBubble'
import { WorkingStatusBar } from '../WorkingStatusBar'
import { savePetWindow } from '../../api'
import styles from './pet.module.scss'
import { PetCanvas } from './PetCanvas'
import { PetHoverMenu, type PetHoverPanel } from './PetHoverMenu'
import {
  usePetChatRun,
  usePetMotion,
  usePetPanels,
  usePetTasks,
  usePetTestControls,
  usePetWindow,
  type PetWindowBinding
} from '../../hooks'

export interface PetRuntimeViewProps {
  runtime: PetRuntimeDto
  binding: PetWindowBinding
  reloadKey: number
}

const DISABLED_MENU: Record<PetHoverPanel, boolean> = {
  chat: false,
  status: false,
  conversation: false
}

async function saveWindowPosition(petId: string): Promise<void> {
  const windowState = await window.agent2live.getPetWindowState()
  await savePetWindow(petId, {
    x: windowState.bounds.x,
    y: windowState.bounds.y,
    displayId: windowState.displayId
  })
}

export const PetRuntimeView: React.FC<PetRuntimeViewProps> = ({ runtime, binding, reloadKey }) => {
  const [metrics, setMetrics] = useState<Live2DMetrics | null>(null)
  const [model, setModel] = useState<LoadedLive2D | null>(null)
  const [focusVisible, setFocusVisible] = useState(false)
  const [quickDraft, setQuickDraft] = useState('')
  const menuRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const playTap = usePetMotion(model)
  usePetTestControls(model)
  const chat = useAgentSessions({
    surface: PET_CHAT_SURFACE,
    scopeKind: PET_CHAT_SCOPE_KIND,
    scopeId: runtime.petId
  })
  const chatRun = usePetChatRun({
    petId: runtime.petId,
    sessionId: chat.currentSessionId,
    model: chat.model,
    onStarted: chat.commitSend,
    onSettled: chat.refresh
  })
  const panels = usePetPanels({
    runtime,
    baseSize: metrics?.viewport ?? { width: 0, height: 0 }
  })
  const tasks = usePetTasks(runtime.petId)
  const closeAndFocus = useCallback(async (): Promise<void> => {
    await panels.closePanel()
    canvasRef.current?.focus()
  }, [panels])
  const menuEnabled: Record<PetHoverPanel, boolean> =
    model === null || metrics === null
      ? DISABLED_MENU
      : { chat: true, status: tasks.available, conversation: true }
  const chatBusy =
    chatRun.status === 'sending' || chatRun.status === 'thinking' || chatRun.status === 'streaming'

  useEffect(() => {
    if (chatRun.status === 'sending' || chatRun.status === 'thinking') playTap.thinking()
    else if (chatRun.status === 'streaming' && chatRun.text.length > 0) playTap.speaking()
    else if (chatRun.status === 'done') playTap.complete()
  }, [chatRun.status, chatRun.text, playTap])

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
      playTap()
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
        reloadKey={reloadKey}
        onMetrics={async (next) => {
          await binding.metrics(next)
          setMetrics(next)
        }}
        onReady={binding.ready}
        onError={binding.failed}
        onModelChange={setModel}
        onFocus={() => setFocusVisible(true)}
        onBlur={() => setFocusVisible(false)}
        onActivate={playTap}
        focusRef={canvasRef}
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
          <PetHoverMenu
            visible={interaction.menuVisible}
            enabled={menuEnabled}
            activePanel={panels.panel}
            onSelect={(panel) => {
              if (panel === 'status' && !tasks.available) return
              void panels.openPanel(panel)
            }}
          />
        </div>
      ) : null}
      {model !== null && metrics !== null && tasks.settings?.statusBarEnabled === true ? (
        <WorkingStatusBar
          available={tasks.available}
          items={tasks.items}
          style={{
            left: metrics.headAnchor.x,
            top: Math.max(4, metrics.headAnchor.y - 88),
            transform: 'translateX(-50%)'
          }}
        />
      ) : null}
      {model !== null && metrics !== null && !chatBusy && tasks.settings?.completeAlertEnabled === true ? (
        <TaskCompleteBubble
          completions={tasks.completions}
          onDismiss={tasks.dismissCompletion}
          style={{
            left: Math.max(4, metrics.headAnchor.x + 48),
            top: Math.max(4, metrics.headAnchor.y - 60)
          }}
        />
      ) : null}
      {panels.panel === 'chat' ? (
        <div className={styles.quickChat!} data-interactive="true" aria-label="快捷聊天">
          <SpeechBubble
            text={chatRun.text}
            status={chatRun.status}
            error={chatRun.error}
            onExpand={() => {
              void closeAndFocus().then(() => panels.openPanel('conversation'))
            }}
            onRetry={() => void chatRun.retry()}
            onOpenSettings={() => void window.agent2live.showStudio()}
          />
          <QuickChatInput
            value={quickDraft}
            disabled={chatRun.status === 'sending' || chatRun.status === 'thinking'}
            error={chatRun.error}
            onChange={setQuickDraft}
            onSubmit={() => {
              void chatRun.send(quickDraft)
              setQuickDraft('')
            }}
            onClose={() => void closeAndFocus()}
            onOpenSettings={() => void window.agent2live.showStudio()}
          />
        </div>
      ) : null}
      {panels.panel === 'conversation' ? (
        <ConversationPanel chat={chat} run={chatRun} onClose={() => void closeAndFocus()} />
      ) : null}
      {panels.panel === 'status' ? (
        <AgentStatusPanel
          available={tasks.available}
          items={tasks.items}
          settings={tasks.settings}
          busy={tasks.busy}
          error={tasks.error}
          onStatusBarChange={(enabled) => tasks.patch.mutate({ statusBarEnabled: enabled })}
          onCompleteAlertChange={(enabled) => tasks.patch.mutate({ completeAlertEnabled: enabled })}
          onClose={() => void closeAndFocus()}
        />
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
