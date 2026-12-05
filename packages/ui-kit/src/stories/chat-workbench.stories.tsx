import React from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { action } from 'storybook/actions'
import { expect, within } from 'storybook/test'
import {
  Activity,
  Braces,
  Bug,
  Copy,
  Download,
  EllipsisVertical,
  History,
  MessageCirclePlus,
  Pencil,
  Plus,
  RotateCcw,
  Sparkles,
  Square,
  Trash2,
  X
} from 'lucide-react'
import {
  Banner,
  Button,
  ChatAttachment,
  ChatAssistantMark,
  ChatComposer,
  ChatHistory,
  ChatMessage,
  ChatMessageActions,
  ChatPanel,
  ChatResultCard,
  ChatRunHeader,
  ConfirmModal,
  Icon,
  KeyValueList,
  Menu,
  Select,
  Surface,
  TabList
} from '../index'
import {
  createChatWorkbenchState,
  reduceChatWorkbench,
  type ChatWorkbenchDebugTab,
  type ChatWorkbenchFailure
} from './chat-workbench-state'
import styles from './chat-workbench.module.scss'

const MODEL_LABELS: Record<string, string> = {
  'deepseek-flash': 'DeepSeek-V4.1-Flash',
  'deepseek-pro': 'DeepSeek-V4-Pro',
  glm: 'GLM-5.4'
}

const PHASE_LABELS = {
  idle: '等待发送',
  thinking: '解析请求',
  generating: '生成改动方案',
  applying: '应用候选结果',
  completed: '已完成',
  error: '运行失败',
  stopped: '已停止'
} as const

const DEBUG_TABS: Array<{ id: ChatWorkbenchDebugTab; label: string }> = [
  { id: 'request', label: 'Request' },
  { id: 'events', label: 'Events' },
  { id: 'response', label: 'Response' }
]

interface ChatWorkbenchDemoProps {
  latency?: number
  failure?: ChatWorkbenchFailure
  showDebug?: boolean
}

const ChatWorkbenchDemo: React.FC<ChatWorkbenchDemoProps> = ({
  latency = 650,
  failure = 'none',
  showDebug = true
}) => {
  const [state, dispatch] = React.useReducer(reduceChatWorkbench, failure, createChatWorkbenchState)
  const [runExpanded, setRunExpanded] = React.useState(true)
  const [copiedMessageId, setCopiedMessageId] = React.useState<string | undefined>()
  const [pendingDeleteId, setPendingDeleteId] = React.useState<string | undefined>()
  const copyTimerRef = React.useRef<number | undefined>(undefined)
  const attachmentSeqRef = React.useRef(0)
  const running = ['thinking', 'generating', 'applying'].includes(state.phase)

  React.useEffect(() => {
    if (!running) return undefined
    const timer = window.setTimeout(() => dispatch({ type: 'advance' }), latency)
    return () => window.clearTimeout(timer)
  }, [latency, running, state.phase])

  React.useEffect(
    () => () => {
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
    },
    []
  )

  const modelLabel = MODEL_LABELS[state.model] ?? state.model
  const debugData =
    state.debugTab === 'request'
      ? (state.request ?? {
          message: '发送一条消息后显示请求体',
          model: state.model
        })
      : state.debugTab === 'events'
        ? state.events
        : (state.response ?? { status: 'pending', message: '请求尚未结束' })

  const result = state.result ? (
    <ChatResultCard
      title={state.result.title}
      meta={
        state.applied
          ? '已应用'
          : state.response?.usage
            ? `${String(state.response.usage.outputTokens)} tokens`
            : undefined
      }
      icon={<Sparkles size={16} />}
      actions={
        <>
          <Button
            size="sm"
            disabled={state.applied}
            onClick={() => {
              dispatch({ type: 'apply-result' })
              action('result-apply')()
            }}
          >
            {state.applied ? '已应用' : '应用改动'}
          </Button>
          <Button
            size="sm"
            variant="quiet"
            disabled={!state.applied}
            onClick={() => {
              dispatch({ type: 'undo-result' })
              action('result-undo')()
            }}
          >
            撤销
          </Button>
        </>
      }
    >
      <span>{state.result.summary}</span>
      <KeyValueList
        items={state.result.changes.map((change) => ({
          label: change.label,
          value: (
            <>
              <span>{change.before}</span> <span aria-hidden="true">→</span> <strong>{change.after}</strong>
            </>
          )
        }))}
      />
    </ChatResultCard>
  ) : null

  const notice =
    state.phase === 'error' ? (
      <Banner
        layout="stacked"
        tone="danger"
        icon={<Bug size={16} />}
        title="请求失败"
        meta={modelLabel}
        action={
          <Button
            size="sm"
            variant="quiet"
            onClick={() => {
              dispatch({ type: 'retry' })
              action('workbench-retry')()
            }}
          >
            重试
          </Button>
        }
      >
        {state.response?.output ?? '模拟请求失败。'}
      </Banner>
    ) : state.phase === 'stopped' ? (
      <Banner
        layout="stacked"
        tone="neutral"
        icon={<Square size={16} />}
        title="已停止"
        meta={modelLabel}
        action={
          <Button
            size="sm"
            variant="quiet"
            onClick={() => {
              dispatch({ type: 'retry' })
              action('workbench-retry')()
            }}
          >
            重试
          </Button>
        }
      >
        当前结果已保留，调试记录仍可查看。
      </Banner>
    ) : undefined

  const copyText = async (text: string, messageId?: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      const area = document.createElement('textarea')
      area.value = text
      document.body.append(area)
      area.select()
      document.execCommand('copy')
      area.remove()
    }
    if (messageId !== undefined) {
      setCopiedMessageId(messageId)
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopiedMessageId(undefined), 1200)
    }
    action('copy-json')(text)
  }

  const downloadDebug = (): void => {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(debugData, null, 2)], {
        type: 'application/json'
      })
    )
    const link = document.createElement('a')
    link.href = url
    link.download = 'agent-run-debug.json'
    link.click()
    URL.revokeObjectURL(url)
    action('debug-download')()
  }

  const conversationRows = [
    {
      id: state.conversationId,
      title: state.conversationTitle,
      updatedAt: '刚刚',
      current: true
    },
    ...state.history.map((conversation) => ({
      id: conversation.id,
      title: conversation.title,
      updatedAt: conversation.updatedAt,
      current: false
    }))
  ]

  const historyView = (
    <ChatHistory
      groups={[
        {
          id: 'today',
          label: '今天',
          items: conversationRows.map((conversation) => ({
            ...conversation,
            draft: conversation.current && state.draft.trim() !== ''
          }))
        }
      ]}
      onSelect={(id) => {
        const conversation = conversationRows.find((item) => item.id === id)
        if (conversation?.current) {
          dispatch({ type: 'toggle-history' })
        } else {
          dispatch({ type: 'open-conversation', id })
        }
        action('conversation-open')(id)
      }}
      onRename={(id, title) => {
        dispatch({ type: 'rename-conversation', id, title })
        action('conversation-rename')(id, title)
      }}
      onDelete={(id) => {
        setPendingDeleteId(id)
        action('conversation-delete-request')(id)
      }}
    />
  )

  const messageActions = (
    message: (typeof state.messages)[number]
  ): React.ComponentProps<typeof ChatMessageActions>['actions'] =>
    message.role === 'user'
      ? [
          {
            label: copiedMessageId === message.id ? '已复制' : '复制',
            icon: <Copy size={14} />,
            onSelect: () => {
              void copyText(message.content, message.id)
            }
          },
          {
            label: '编辑后重发',
            icon: <Pencil size={14} />,
            onSelect: () => {
              dispatch({ type: 'edit-message', id: message.id })
              action('message-edit')()
            }
          },
          {
            label: '删除',
            icon: <Trash2 size={14} />,
            onSelect: () => {
              dispatch({ type: 'delete-message', id: message.id })
              action('message-delete')()
            }
          }
        ]
      : [
          {
            label: copiedMessageId === message.id ? '已复制' : '复制',
            icon: <Copy size={14} />,
            onSelect: () => {
              void copyText(message.content, message.id)
            }
          },
          {
            label: '重试',
            icon: <RotateCcw size={14} />,
            onSelect: () => {
              dispatch({ type: 'retry' })
              action('message-retry')()
            }
          }
        ]

  return (
    <>
      <div className={styles.workbench}>
        <div className={styles.chat} data-chat-workbench>
          <ChatPanel
            title="图层助手"
            subtitle={state.historyOpen ? `共 ${String(conversationRows.length)} 条` : '当前对话'}
            mode={state.historyOpen ? 'history' : 'thread'}
            history={historyView}
            leading={<ChatAssistantMark />}
            headerActions={
              <>
                <Icon
                  interactive
                  label="历史消息"
                  size={26}
                  glyphSize={16}
                  strokeWidth={1.7}
                  pressed={state.historyOpen}
                  onClick={() => {
                    dispatch({ type: 'toggle-history' })
                    action('history-toggle')(!state.historyOpen)
                  }}
                >
                  <History />
                </Icon>
                <Icon
                  interactive
                  label="新对话"
                  size={26}
                  glyphSize={16}
                  strokeWidth={1.7}
                  onClick={() => {
                    dispatch({ type: 'new-conversation' })
                    action('chat-start')()
                  }}
                >
                  <MessageCirclePlus />
                </Icon>
                <Menu
                  label="更多"
                  placement="bottom-end"
                  trigger={
                    <Icon interactive label="更多" size={26} glyphSize={16} strokeWidth={1.7}>
                      <EllipsisVertical />
                    </Icon>
                  }
                  groups={[
                    {
                      id: 'conversation',
                      items: [
                        {
                          id: 'reset',
                          label: '清空当前对话',
                          onSelect: () => {
                            dispatch({ type: 'reset' })
                            action('conversation-reset')()
                          }
                        },
                        {
                          id: 'copy',
                          label: '复制调试 JSON',
                          onSelect: () => {
                            void copyText(JSON.stringify(debugData, null, 2))
                          }
                        },
                        {
                          id: 'download',
                          label: '下载调试 JSON',
                          onSelect: downloadDebug
                        }
                      ]
                    }
                  ]}
                />
              </>
            }
            dock={notice}
            composer={
              <ChatComposer
                label="消息"
                placeholder="继续改，或描述想在当前图层上调整的内容"
                value={state.draft}
                onValueChange={(value) => dispatch({ type: 'draft', value })}
                attachments={
                  state.attachments.length === 0 ? undefined : (
                    <>
                      {state.attachments.map((attachment) => (
                        <ChatAttachment
                          key={attachment.id}
                          name={attachment.name}
                          description={attachment.description}
                          onRemove={() => {
                            dispatch({ type: 'attachment-remove', id: attachment.id })
                            action('attachment-remove')(attachment.id)
                          }}
                        />
                      ))}
                    </>
                  )
                }
                leadingAction={
                  <Icon
                    interactive
                    label="添加附件"
                    size={26}
                    glyphSize={16}
                    strokeWidth={1.7}
                    disabled={state.attachments.length >= 6}
                    onClick={() => {
                      attachmentSeqRef.current += 1
                      const sequence = attachmentSeqRef.current
                      dispatch({
                        type: 'attachment-add',
                        attachment: {
                          id: `attachment-${String(sequence)}`,
                          name: sequence % 2 === 0 ? '眼睛-高光.png' : '图层文档.psd',
                          description: sequence % 2 === 0 ? '1080 × 720' : '2.4 MB · 24 个图层'
                        }
                      })
                      action('attachment-add')(sequence)
                    }}
                  >
                    <Plus />
                  </Icon>
                }
                modelSelect={(composerAnchor) => (
                  <Select
                    aria-label="对话模型"
                    value={state.model}
                    size="sm"
                    tone="accent"
                    placement="top"
                    menuWidth="content"
                    menuMaxHeight={320}
                    menuAnchorRef={composerAnchor}
                    menuHeader={
                      <div className={styles.modelMenuHeader}>
                        <span>对话模型</span>
                        <span>只列已连接的供应商</span>
                      </div>
                    }
                    menuFooter={
                      <button
                        type="button"
                        className={styles.modelMenuFooter}
                        onClick={action('model-manage')}
                      >
                        前往模型库管理
                        <span aria-hidden="true">›</span>
                      </button>
                    }
                    onValueChange={(model) => {
                      dispatch({ type: 'model', model })
                      action('model-change')(model)
                    }}
                  >
                    <option value="deepseek-flash" data-badge="看图">
                      DeepSeek-V4.1-Flash
                    </option>
                    <option value="deepseek-pro" data-badge="看图">
                      DeepSeek-V4-Pro
                    </option>
                    <option value="glm" data-badge="看图">
                      GLM-5.4
                    </option>
                  </Select>
                )}
                submitLabel="发送消息"
                onSubmit={() => {
                  if (!running) {
                    dispatch({ type: 'send' })
                    action('workbench-send')(state.draft)
                  }
                }}
              />
            }
          >
            {state.messages.map((message, index) => (
              <React.Fragment key={message.id}>
                <ChatMessage
                  align={message.role === 'user' ? 'end' : 'start'}
                  {...(message.role === 'assistant' ? { author: '图层助手' } : {})}
                  actions={
                    index > 0 && !running ? (
                      <ChatMessageActions
                        align={message.role === 'user' ? 'end' : 'start'}
                        actions={messageActions(message)}
                      />
                    ) : undefined
                  }
                  {...(message.attachments === undefined
                    ? {}
                    : {
                        leading: (
                          <div className={styles.messageAttachments}>
                            {message.attachments.map((attachment) => (
                              <ChatAttachment
                                key={attachment.id}
                                name={attachment.name}
                                description={attachment.description}
                              />
                            ))}
                          </div>
                        )
                      })}
                >
                  {message.content}
                </ChatMessage>
              </React.Fragment>
            ))}

            {state.request === undefined ? null : (
              <section className={styles.run} data-phase={state.phase} aria-label="运行过程">
                <ChatRunHeader
                  label={PHASE_LABELS[state.phase]}
                  elapsed={running ? `${String(Math.round(latency / 100) / 10)}s` : '1.8s'}
                  status={
                    running
                      ? 'running'
                      : state.phase === 'completed'
                        ? 'completed'
                        : state.phase === 'error'
                          ? 'error'
                          : 'stopped'
                  }
                  expanded={runExpanded}
                  onToggle={() => {
                    setRunExpanded((current) => !current)
                  }}
                />
                {runExpanded ? (
                  <ol className={styles.events} aria-label="运行事件">
                    {state.events.map((event) => (
                      <li key={event.id} data-status={event.status}>
                        <span aria-hidden="true">
                          {event.status === 'done' ? '✓' : event.status === 'error' ? '!' : '◌'}
                        </span>
                        <span>
                          <strong>{event.title}</strong>
                          <small>{event.detail}</small>
                        </span>
                      </li>
                    ))}
                  </ol>
                ) : null}
                {running ? (
                  <div className={styles.runActions}>
                    <Button
                      size="sm"
                      variant="quiet"
                      onClick={() => {
                        dispatch({ type: 'stop' })
                        action('workbench-stop')()
                      }}
                    >
                      停止
                    </Button>
                  </div>
                ) : null}
              </section>
            )}
            {result}
          </ChatPanel>
        </div>

        {showDebug ? (
          <Surface asChild tone="white" className={styles.debug ?? ''}>
            <aside aria-label="接口调试">
              <header className={styles.debugHeader}>
                <div>
                  <span className={styles.debugKicker}>API INSPECTOR</span>
                  <h2>对话请求调试</h2>
                </div>
                <div className={styles.debugHeaderActions}>
                  <Button
                    size="sm"
                    variant="quiet"
                    onClick={() => {
                      dispatch({ type: 'reset' })
                      action('workbench-reset')()
                    }}
                  >
                    重置
                  </Button>
                  <span className={styles.status} data-phase={state.phase}>
                    {state.phase}
                  </span>
                </div>
              </header>
              <div className={styles.endpoint}>
                <span>POST</span>
                <code>/v1/agent/runs</code>
                <span>{modelLabel}</span>
              </div>
              <TabList
                className={styles.tabs ?? ''}
                idPrefix="workbench-debug"
                label="调试数据"
                value={state.debugTab}
                items={DEBUG_TABS}
                onValueChange={(tab) => {
                  const debugTab = tab as ChatWorkbenchDebugTab
                  dispatch({ type: 'debug-tab', tab: debugTab })
                  action('debug-tab')(debugTab)
                }}
              />
              <div
                className={styles.debugBody}
                id="workbench-debug-panel"
                role="tabpanel"
                aria-labelledby={`workbench-debug-tab-${state.debugTab}`}
              >
                <div className={styles.debugMeta}>
                  <span>
                    <Activity size={13} aria-hidden="true" />
                    {running
                      ? `流式输出 · ${String(latency)}ms/步`
                      : state.phase === 'completed'
                        ? '请求已完成'
                        : state.phase === 'error'
                          ? '请求失败'
                          : state.phase === 'stopped'
                            ? '请求已停止'
                            : '请求未运行'}
                  </span>
                  <span>
                    <Braces size={13} aria-hidden="true" />
                    {state.events.filter((event) => event.status === 'done').length} events
                  </span>
                </div>
                <pre className={styles.code} data-debug-panel>
                  {JSON.stringify(debugData, null, 2)}
                </pre>
              </div>
            </aside>
          </Surface>
        ) : null}
      </div>
      <ConfirmModal
        open={pendingDeleteId !== undefined}
        title="删除这条对话？"
        description="只会删除对话记录，不会删除文档、版本或运行审计。"
        confirmLabel="删除"
        destructive
        onCancel={() => {
          setPendingDeleteId(undefined)
        }}
        onConfirm={() => {
          if (pendingDeleteId === undefined) return
          if (pendingDeleteId === state.conversationId) dispatch({ type: 'reset' })
          else dispatch({ type: 'delete-conversation', id: pendingDeleteId })
          action('conversation-delete')(pendingDeleteId)
          setPendingDeleteId(undefined)
        }}
      />
    </>
  )
}

const meta = {
  title: 'Chat/Workbench',
  component: ChatWorkbenchDemo,
  parameters: { layout: 'fullscreen' },
  args: {
    latency: 650,
    failure: 'none',
    showDebug: true
  },
  argTypes: {
    latency: {
      control: { type: 'range', min: 100, max: 3000, step: 50 }
    },
    failure: {
      control: 'select',
      options: ['none', 'generation', 'apply']
    },
    showDebug: {
      control: 'boolean'
    }
  }
} satisfies Meta<typeof ChatWorkbenchDemo>

export default meta

type Story = StoryObj<typeof meta>

export const ChatWorkbench: Story = {
  render: (args) => <ChatWorkbenchDemo key={args.failure} {...args} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('button', { name: '历史消息' })).toBeVisible()
    await expect(canvas.getByRole('button', { name: '新对话' })).toBeVisible()
    await expect(canvas.getByRole('button', { name: '更多' })).toBeVisible()
    await expect(canvas.getByRole('button', { name: '添加附件' })).toBeVisible()
    await expect(canvas.getByRole('textbox', { name: '消息' })).toBeVisible()
  }
}
