import React, { useCallback, useEffect, useRef, useState } from 'react'
import { PET_CHAT_SCOPE_KIND, PET_CHAT_SURFACE, type PetRuntimeDto } from '@agent2live/contracts'
import type { LoadedLive2D, Live2DMetrics } from '@agent2live/live2d-runtime'
import { PET_WINDOW_STACK_WIDTH, PET_WINDOW_TOP_RESERVE, type PetWindowOffset } from '@desktop/shared'
import { baseOffsetFromState } from '../../pet-window-layout'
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
  type PetChatRunController,
  type PetChatRunStatus,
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

/** 菜单顶边相对头顶锚点的偏移，让按钮悬在头顶上方并以底部留白衔接模型。 */
const MENU_HEAD_OFFSET = 44

async function saveWindowPosition(petId: string): Promise<void> {
  const windowState = await window.agent2live.getPetWindowState()
  const baseOffset = baseOffsetFromState(windowState)
  await savePetWindow(petId, {
    x: windowState.bounds.x + baseOffset.x,
    y: windowState.bounds.y + baseOffset.y,
    displayId: windowState.displayId
  })
}

/** 宠物区布局：宽度不小于堆叠区设计宽度，画布在区内水平居中，头顶轴线随之平移。 */
function stackLayout(viewport: { width: number }): { stageLeft: number } {
  const baseWidth = Math.max(viewport.width, PET_WINDOW_STACK_WIDTH)
  return { stageLeft: (baseWidth - viewport.width) / 2 }
}

interface PetHoverLayerProps {
  menuRef: React.RefObject<HTMLDivElement>
  metrics: Live2DMetrics
  menuVisible: boolean
  enabled: Record<PetHoverPanel, boolean>
  activePanel: PetHoverPanel | null
  chatRun: PetChatRunController
  quickDraft: string
  onDraftChange(value: string): void
  onExpand(): void
  onSelect(panel: PetHoverPanel): void
  onClose(): void
}

/** 菜单与快捷聊天列的锚点层：跟随模型头顶轴线，居中于宠物区。 */
const PetHoverLayer: React.FC<PetHoverLayerProps> = ({
  menuRef,
  metrics,
  menuVisible,
  enabled,
  activePanel,
  chatRun,
  quickDraft,
  onDraftChange,
  onExpand,
  onSelect,
  onClose
}) => {
  const { stageLeft } = stackLayout(metrics.viewport)
  return (
    <div
      ref={menuRef}
      className={styles.hoverAnchor!}
      style={{
        left: stageLeft + metrics.headAnchor.x,
        top: Math.max(0, PET_WINDOW_TOP_RESERVE + metrics.headAnchor.y - MENU_HEAD_OFFSET)
      }}
    >
      <PetHoverMenu visible={menuVisible} enabled={enabled} activePanel={activePanel} onSelect={onSelect} />
      {activePanel === 'chat' ? (
        <QuickChatColumn
          chatRun={chatRun}
          quickDraft={quickDraft}
          onDraftChange={onDraftChange}
          onExpand={onExpand}
          onClose={onClose}
        />
      ) : null}
    </div>
  )
}

interface QuickChatColumnProps {
  chatRun: PetChatRunController
  quickDraft: string
  onDraftChange(value: string): void
  onExpand(): void
  onClose(): void
}

const REPLY_AUTO_CLOSE_MS = 5000

function bubbleStatusOf(status: PetChatRunStatus, error: string | null): PetChatRunStatus {
  if (status === 'idle') return error === null ? 'thinking' : 'error'
  if (status === 'sending') return 'thinking'
  return status
}

/** 快捷聊天列：输入框、思考胶囊与回复气泡在同一槽位依次切换。 */
export const QuickChatColumn: React.FC<QuickChatColumnProps> = ({
  chatRun,
  quickDraft,
  onDraftChange,
  onExpand,
  onClose
}) => {
  const [replyVisible, setReplyVisible] = useState(false)
  const bubbleStatus = bubbleStatusOf(chatRun.status, chatRun.error)

  useEffect(() => {
    if (!replyVisible || chatRun.status !== 'done') return
    const timer = setTimeout(() => setReplyVisible(false), REPLY_AUTO_CLOSE_MS)
    return () => clearTimeout(timer)
  }, [replyVisible, chatRun.status])

  return (
    <div className={styles.quickChat!} data-pet-panel="chat" data-interactive="true" aria-label="快捷聊天">
      {replyVisible ? (
        <SpeechBubble
          text={bubbleStatus === 'thinking' ? '' : chatRun.text}
          status={bubbleStatus}
          error={chatRun.error}
          onExpand={onExpand}
          onClose={() => setReplyVisible(false)}
          onRetry={() => void chatRun.retry()}
          onOpenSettings={() => void window.agent2live.showStudio()}
        />
      ) : (
        <QuickChatInput
          value={quickDraft}
          disabled={chatRun.status === 'sending' || chatRun.status === 'thinking'}
          error={chatRun.error}
          onChange={onDraftChange}
          onSubmit={() => {
            const message = quickDraft.trim()
            if (message.length === 0) return
            setReplyVisible(true)
            void chatRun.send(message)
            onDraftChange('')
          }}
          onClose={onClose}
          onOpenSettings={() => void window.agent2live.showStudio()}
        />
      )}
    </div>
  )
}

interface PetOverlaysProps {
  model: LoadedLive2D | null
  metrics: Live2DMetrics | null
  tasks: ReturnType<typeof usePetTasks>
  chatBusy: boolean
  panelOpen: boolean
}

/** 头顶任务条与完成提醒气泡只在无面板时显示；两者同显时提醒叠在任务条上方。 */
const PetOverlays: React.FC<PetOverlaysProps> = ({ model, metrics, tasks, chatBusy, panelOpen }) => {
  if (panelOpen || model === null || metrics === null) return null
  const barVisible = tasks.settings?.statusBarEnabled === true
  const bubbleVisible =
    !chatBusy && tasks.settings?.completeAlertEnabled === true && tasks.completions.length > 0
  return (
    <>
      {barVisible ? (
        <WorkingStatusBar
          available={tasks.available}
          items={tasks.items}
          style={{
            left: metrics.headAnchor.x,
            top: Math.max(4, metrics.headAnchor.y - 140),
            transform: 'translateX(-50%)'
          }}
        />
      ) : null}
      {bubbleVisible ? (
        <TaskCompleteBubble
          completions={tasks.completions}
          onDismiss={tasks.dismissCompletion}
          style={{
            left: metrics.headAnchor.x,
            top: Math.max(4, metrics.headAnchor.y - (barVisible ? 201 : 105)),
            transform: 'translateX(-50%)'
          }}
        />
      ) : null}
    </>
  )
}

export const PetRuntimeView: React.FC<PetRuntimeViewProps> = ({ runtime, binding, reloadKey }) => {
  const [metrics, setMetrics] = useState<Live2DMetrics | null>(null)
  const [model, setModel] = useState<LoadedLive2D | null>(null)
  const [baseOffset, setBaseOffset] = useState<PetWindowOffset>({ x: 0, y: 0 })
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
  const tasks = usePetTasks(runtime.petId)
  const lastSyncedAt = tasks.sources.reduce<string | null>((latest, source) => {
    if (source.lastSyncAt === null) return latest
    return latest === null || source.lastSyncAt > latest ? source.lastSyncAt : latest
  }, null)
  const panels = usePetPanels({
    runtime,
    baseSize: metrics?.viewport ?? { width: 0, height: 0 },
    onBaseOffset: setBaseOffset
  })
  const interaction = usePetWindow({
    active: model !== null,
    clickThrough: runtime.window.clickThrough,
    focusVisible,
    hitTest: (clientX, clientY) => {
      const canvas = canvasRef.current
      if (model === null || canvas === null) return false
      const rect = canvas.getBoundingClientRect()
      return model.hitTest(clientX - rect.left, clientY - rect.top)
    },
    menuHovered: (x, y) => {
      if (panels.panel !== null) return false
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

  const viewport = metrics?.viewport ?? null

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
      <div
        className={styles.base!}
        style={{
          left: baseOffset.x,
          ...(viewport === null
            ? {}
            : {
                width: Math.max(viewport.width, PET_WINDOW_STACK_WIDTH),
                height: viewport.height + PET_WINDOW_TOP_RESERVE
              })
        }}
      >
        <div
          className={styles.stage!}
          style={
            viewport === null
              ? undefined
              : {
                  left: stackLayout(viewport).stageLeft,
                  width: viewport.width,
                  height: viewport.height
                }
          }
        >
          <PetCanvas
            runtime={runtime}
            reloadKey={reloadKey}
            onMetrics={async (next) => {
              const offset = await binding.metrics(next)
              setBaseOffset(offset)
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
          <PetOverlays
            model={model}
            metrics={metrics}
            tasks={tasks}
            chatBusy={chatBusy}
            panelOpen={panels.panel !== null}
          />
        </div>
        {model !== null && metrics !== null ? (
          <PetHoverLayer
            menuRef={menuRef}
            metrics={metrics}
            menuVisible={panels.panel === null && interaction.menuVisible}
            enabled={menuEnabled}
            activePanel={panels.panel}
            chatRun={chatRun}
            quickDraft={quickDraft}
            onDraftChange={setQuickDraft}
            onExpand={() => {
              void closeAndFocus().then(() => panels.openPanel('conversation'))
            }}
            onSelect={(panel) => {
              if (panel === 'status' && !tasks.available) return
              void panels.openPanel(panel)
            }}
            onClose={() => void closeAndFocus()}
          />
        ) : null}
      </div>
      {panels.panel === 'conversation' ? (
        <ConversationPanel
          chat={chat}
          run={chatRun}
          personaName={runtime.personaName}
          style={{ left: Math.max(0, baseOffset.x - 452) }}
          onClose={() => void closeAndFocus()}
        />
      ) : null}
      {panels.panel === 'status' ? (
        <AgentStatusPanel
          available={tasks.available}
          items={tasks.items}
          lastSyncedAt={lastSyncedAt}
          settings={tasks.settings}
          busy={tasks.busy}
          error={tasks.error}
          onRefresh={tasks.refresh}
          style={{ left: Math.max(0, baseOffset.x - 362) }}
          onStatusBarChange={(enabled) => tasks.patch.mutate({ statusBarEnabled: enabled })}
          onCompleteAlertChange={(enabled) => tasks.patch.mutate({ completeAlertEnabled: enabled })}
          onClose={() => void closeAndFocus()}
          onOpenSettings={() => void window.agent2live.showStudio()}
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
