import React, { useCallback, useEffect, useRef, useState } from 'react'
import { PET_CHAT_SCOPE_KIND, PET_CHAT_ENTRYPOINT, type PetRuntimeDto } from '@agent2live/contracts'
import type { LoadedLive2D, Live2DMetrics } from '@agent2live/live2d-runtime'
import {
  PET_WINDOW_PANEL_ZONE_WIDTH,
  PET_WINDOW_STACK_WIDTH,
  PET_WINDOW_TOP_RESERVE,
  type PetWindowFlip
} from '@desktop/shared'
import {
  PET_OVERLAY_HEAD_GAP,
  PET_OVERLAY_MENU_OFFSET,
  baseOffsetFromState,
  flippedModelBottom,
  petOverlayOffsets
} from '../../pet-window-layout'
import { ReminderDelivery, useAgentSessions, type AgentSessionsController } from '@renderer/shared'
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
  type PetPanel,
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

const UNFLIPPED: PetWindowFlip = { horizontal: false, vertical: false }

async function saveWindowPosition(petId: string): Promise<void> {
  const windowState = await window.agent2live.getPetWindowState()
  const baseOffset = baseOffsetFromState(windowState)
  await savePetWindow(petId, {
    x: windowState.bounds.x + baseOffset.x,
    y: windowState.bounds.y + baseOffset.y,
    displayId: windowState.displayId
  })
}

/** 宠物列布局：宽度不小于堆叠区设计宽度，画布在列内水平居中，头顶轴线随之平移。 */
function stackLayout(viewport: { width: number }): { stackWidth: number; stageLeft: number } {
  const stackWidth = Math.max(viewport.width, PET_WINDOW_STACK_WIDTH)
  return { stackWidth, stageLeft: (stackWidth - viewport.width) / 2 }
}

interface PetHoverLayerProps {
  menuRef: React.RefObject<HTMLDivElement>
  metrics: Live2DMetrics
  verticalFlipped: boolean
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

/** 菜单与快捷聊天列的锚点层：正常态在模型头顶上方留出间距，竖向翻转后镜像到模型底部下方。 */
const PetHoverLayer: React.FC<PetHoverLayerProps> = ({
  menuRef,
  metrics,
  verticalFlipped,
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
  const anchorTop = verticalFlipped
    ? flippedModelBottom(metrics) + PET_OVERLAY_HEAD_GAP
    : Math.max(0, PET_WINDOW_TOP_RESERVE + metrics.headAnchor.y - PET_OVERLAY_MENU_OFFSET)
  return (
    <div
      ref={menuRef}
      className={styles.hoverAnchor!}
      style={{
        left: stageLeft + metrics.headAnchor.x,
        top: anchorTop
      }}
    >
      <PetHoverMenu visible={menuVisible} enabled={enabled} activePanel={activePanel} onSelect={onSelect} />
      {activePanel === 'chat' ? (
        <QuickChatColumn
          chatRun={chatRun}
          quickDraft={quickDraft}
          flipped={verticalFlipped}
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
  flipped?: boolean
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
  flipped,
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
    <div
      className={styles.quickChat!}
      data-pet-panel="chat"
      data-interactive="true"
      data-flipped={flipped === true}
      aria-label="快捷聊天"
    >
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

interface PetSideContentProps {
  petId: string
  panel: PetPanel
  chat: AgentSessionsController
  chatRun: PetChatRunController
  personaName: string
  tasks: ReturnType<typeof usePetTasks>
  lastSyncedAt: string | null
  onClose(): void
}

/** 侧栏槽位：只占位不改变窗口尺寸，完整对话与任务面板按当前面板切换。 */
const PetSideContent: React.FC<PetSideContentProps> = ({
  petId,
  panel,
  chat,
  chatRun,
  personaName,
  tasks,
  lastSyncedAt,
  onClose
}) => (
  <aside className={styles.sideContent!} style={{ width: PET_WINDOW_PANEL_ZONE_WIDTH }}>
    {panel === 'conversation' ? (
      <ConversationPanel chat={chat} run={chatRun} personaName={personaName} onClose={onClose} />
    ) : null}
    {panel === 'status' ? (
      <AgentStatusPanel
        petId={petId}
        available={tasks.available}
        items={tasks.items}
        lastSyncedAt={lastSyncedAt}
        settings={tasks.settings}
        busy={tasks.busy}
        error={tasks.error}
        onRefresh={tasks.refresh}
        onStatusBarChange={(enabled) => tasks.patch.mutate({ statusBarEnabled: enabled })}
        onCompleteAlertChange={(enabled) => tasks.patch.mutate({ completeAlertEnabled: enabled })}
        onClose={onClose}
        onOpenSettings={() => void window.agent2live.showStudio()}
      />
    ) : null}
  </aside>
)

interface PetOverlaysProps {
  model: LoadedLive2D | null
  metrics: Live2DMetrics | null
  verticalFlipped: boolean
  tasks: ReturnType<typeof usePetTasks>
  chatBusy: boolean
  panelOpen: boolean
  menuVisible: boolean
}

/** 任务条与完成提醒只在无面板时显示，从头顶向外叠放，其他浮层出现时自动上移。 */
const PetOverlays: React.FC<PetOverlaysProps> = ({
  model,
  metrics,
  verticalFlipped,
  tasks,
  chatBusy,
  panelOpen,
  menuVisible
}) => {
  if (panelOpen || model === null || metrics === null) return null
  const { stageLeft } = stackLayout(metrics.viewport)
  const headAxis = stageLeft + metrics.headAnchor.x
  const barVisible = tasks.settings?.statusBarEnabled === true && (!tasks.available || tasks.items.length > 0)
  const bubbleVisible =
    !chatBusy && tasks.settings?.completeAlertEnabled === true && tasks.completions.length > 0
  const offsets = petOverlayOffsets({ barVisible, bubbleVisible, menuVisible })
  const overlayStyle = (bottom: number | null, top: number | null): React.CSSProperties | null => {
    if (verticalFlipped) {
      return top === null
        ? null
        : { left: headAxis, top: flippedModelBottom(metrics) + top, transform: 'translateX(-50%)' }
    }
    if (bottom === null) return null
    return {
      left: headAxis,
      top: Math.max(0, PET_WINDOW_TOP_RESERVE + metrics.headAnchor.y - bottom),
      transform: 'translate(-50%, -100%)'
    }
  }
  const barStyle = overlayStyle(offsets.barBottom, offsets.barTop)
  const bubbleStyle = overlayStyle(offsets.bubbleBottom, offsets.bubbleTop)
  return (
    <>
      {barVisible && barStyle !== null ? (
        <WorkingStatusBar available={tasks.available} items={tasks.items} style={barStyle} />
      ) : null}
      {bubbleVisible && bubbleStyle !== null ? (
        <TaskCompleteBubble
          completions={tasks.completions}
          onDismiss={tasks.dismissCompletion}
          style={bubbleStyle}
        />
      ) : null}
    </>
  )
}

export const PetRuntimeView: React.FC<PetRuntimeViewProps> = ({ runtime, binding, reloadKey }) => {
  const [metrics, setMetrics] = useState<Live2DMetrics | null>(null)
  const [model, setModel] = useState<LoadedLive2D | null>(null)
  const [focusVisible, setFocusVisible] = useState(false)
  const [flipped, setFlipped] = useState<PetWindowFlip>(UNFLIPPED)
  const [quickDraft, setQuickDraft] = useState('')
  const menuRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const playTap = usePetMotion(model)
  usePetTestControls(model)
  const chat = useAgentSessions({
    entrypoint: PET_CHAT_ENTRYPOINT,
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
    onFlippedChange: setFlipped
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
    onFlipChange: setFlipped,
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
    model === null || metrics === null ? DISABLED_MENU : { chat: true, status: true, conversation: true }
  const chatBusy =
    chatRun.status === 'sending' || chatRun.status === 'thinking' || chatRun.status === 'streaming'

  useEffect(() => {
    if (chatRun.status === 'sending' || chatRun.status === 'thinking') playTap.thinking()
    else if (chatRun.status === 'streaming' && chatRun.text.length > 0) playTap.speaking()
    else if (chatRun.status === 'done') playTap.complete()
  }, [chatRun.status, chatRun.text, playTap])

  const viewport = metrics?.viewport ?? null
  const layout = viewport === null ? null : stackLayout(viewport)

  return (
    <main
      className={styles.app!}
      data-testid="pet-ready"
      data-interactive-state={interaction.interactive ? 'active' : 'passthrough'}
      data-flipped-x={flipped.horizontal ? 'true' : undefined}
      data-flipped-y={flipped.vertical ? 'true' : undefined}
      data-model-width={metrics === null ? undefined : String(metrics.width)}
      data-model-height={metrics === null ? undefined : String(metrics.height)}
      data-viewport-width={metrics === null ? undefined : String(metrics.viewport.width)}
      data-viewport-height={metrics === null ? undefined : String(metrics.viewport.height)}
      onPointerDown={interaction.onPointerDown}
      onPointerMove={interaction.onPointerMove}
      onPointerUp={interaction.onPointerUp}
    >
      <div className={styles.layout!}>
        <ReminderDelivery petId={runtime.petId} />
        <PetSideContent
          petId={runtime.petId}
          panel={panels.panel}
          chat={chat}
          chatRun={chatRun}
          personaName={runtime.personaName}
          tasks={tasks}
          lastSyncedAt={lastSyncedAt}
          onClose={() => void closeAndFocus()}
        />
        <div className={styles.stack!} style={layout === null ? undefined : { width: layout.stackWidth }}>
          <div className={styles.topContent!} style={{ height: PET_WINDOW_TOP_RESERVE }}>
            {model !== null && metrics !== null ? (
              <>
                <PetOverlays
                  model={model}
                  metrics={metrics}
                  verticalFlipped={flipped.vertical}
                  tasks={tasks}
                  chatBusy={chatBusy}
                  panelOpen={panels.panel !== null}
                  menuVisible={panels.panel === null && interaction.menuVisible}
                />
                <PetHoverLayer
                  menuRef={menuRef}
                  metrics={metrics}
                  verticalFlipped={flipped.vertical}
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
                    void panels.openPanel(panel)
                  }}
                  onClose={() => void closeAndFocus()}
                />
              </>
            ) : null}
          </div>
          <div
            className={styles.content!}
            style={viewport === null ? undefined : { width: viewport.width, height: viewport.height }}
          >
            <PetCanvas
              runtime={runtime}
              reloadKey={reloadKey}
              onMetrics={async (next) => {
                setFlipped(await binding.metrics(next))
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
          </div>
        </div>
      </div>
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
