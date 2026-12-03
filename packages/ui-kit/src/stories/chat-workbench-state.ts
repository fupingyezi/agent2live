export type ChatWorkbenchFailure = 'none' | 'generation' | 'apply'

export type ChatWorkbenchPhase =
  | 'idle'
  | 'thinking'
  | 'generating'
  | 'applying'
  | 'completed'
  | 'error'
  | 'stopped'

export type ChatWorkbenchDebugTab = 'request' | 'events' | 'response'

export interface ChatWorkbenchMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  model?: string
  attachments?: ChatWorkbenchAttachment[]
}

export interface ChatWorkbenchAttachment {
  id: string
  name: string
  description?: string
}

export interface ChatWorkbenchEvent {
  id: string
  title: string
  detail: string
  status: 'running' | 'done' | 'error' | 'stopped'
}

export interface ChatWorkbenchRequest {
  model: string
  stream: boolean
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>
  output: { kind: 'layer_patch'; maxChanges: number }
  attachments?: string[]
}

export interface ChatWorkbenchResponse {
  id: string
  status: 'completed' | 'error' | 'stopped'
  output?: string
  usage?: { inputTokens: number; outputTokens: number }
}

export interface ChatWorkbenchResult {
  title: string
  summary: string
  changes: Array<{ label: string; before: string; after: string }>
}

export interface ChatWorkbenchState {
  conversationId: string
  conversationTitle: string
  draft: string
  phase: ChatWorkbenchPhase
  model: string
  messages: ChatWorkbenchMessage[]
  events: ChatWorkbenchEvent[]
  request?: ChatWorkbenchRequest | undefined
  response?: ChatWorkbenchResponse | undefined
  result?: ChatWorkbenchResult | undefined
  failure: ChatWorkbenchFailure
  debugTab: ChatWorkbenchDebugTab
  attachments: ChatWorkbenchAttachment[]
  applied: boolean
  historyOpen: boolean
  history: ChatWorkbenchConversation[]
  nextId: number
}

export interface ChatWorkbenchConversation {
  id: string
  title: string
  updatedAt: string
  model: string
  draft: string
  phase: ChatWorkbenchPhase
  messages: ChatWorkbenchMessage[]
  events: ChatWorkbenchEvent[]
  request?: ChatWorkbenchRequest | undefined
  response?: ChatWorkbenchResponse | undefined
  result?: ChatWorkbenchResult | undefined
  attachments: ChatWorkbenchAttachment[]
  applied: boolean
}

export type ChatWorkbenchAction =
  | { type: 'draft'; value: string }
  | { type: 'model'; model: string }
  | { type: 'send' }
  | { type: 'advance' }
  | { type: 'stop' }
  | { type: 'reset' }
  | { type: 'retry' }
  | { type: 'delete-message'; id: string }
  | { type: 'edit-message'; id: string }
  | { type: 'debug-tab'; tab: ChatWorkbenchDebugTab }
  | { type: 'toggle-history' }
  | { type: 'new-conversation' }
  | { type: 'open-conversation'; id: string }
  | { type: 'delete-conversation'; id: string }
  | { type: 'rename-conversation'; id: string; title: string }
  | { type: 'attachment-add'; attachment: ChatWorkbenchAttachment }
  | { type: 'attachment-remove'; id: string }
  | { type: 'apply-result' }
  | { type: 'undo-result' }

const MODEL_NAMES: Record<string, string> = {
  'deepseek-flash': 'DeepSeek-V4.1-Flash',
  'deepseek-pro': 'DeepSeek-V4-Pro',
  glm: 'GLM-5.4'
}

const greeting: ChatWorkbenchMessage = {
  id: 'message-0',
  role: 'assistant',
  content: '我在这个图层文档里。可以调整选区、提示词或绑定参数。'
}

export function createChatWorkbenchState(
  failure: ChatWorkbenchFailure = 'none'
): ChatWorkbenchState {
  return {
    conversationId: 'conversation-0',
    conversationTitle: '新对话',
    draft: '',
    phase: 'idle',
    model: 'deepseek-flash',
    messages: [greeting],
    events: [],
    failure,
    debugTab: 'request',
    attachments: [],
    applied: false,
    historyOpen: false,
    history: [],
    nextId: 1
  }
}

function event(
  id: string,
  title: string,
  detail: string,
  status: ChatWorkbenchEvent['status'] = 'running'
): ChatWorkbenchEvent {
  return { id, title, detail, status }
}

function fail(state: ChatWorkbenchState, message: string): ChatWorkbenchState {
  return {
    ...state,
    phase: 'error',
    events: state.events.map((item) =>
      item.status === 'running' ? { ...item, status: 'error' } : item
    ),
    response: {
      id: `run-${String(state.nextId)}`,
      status: 'error',
      output: message
    },
    nextId: state.nextId + 1
  }
}

function snapshot(state: ChatWorkbenchState): ChatWorkbenchConversation {
  return {
    id: state.conversationId,
    title: state.conversationTitle,
    updatedAt: '刚刚',
    model: state.model,
    draft: state.draft,
    phase: state.phase,
    messages: state.messages,
    events: state.events,
    request: state.request,
    response: state.response,
    result: state.result,
    attachments: state.attachments,
    applied: state.applied
  }
}

function restore(
  state: ChatWorkbenchState,
  conversation: ChatWorkbenchConversation
): ChatWorkbenchState {
  return {
    ...state,
    conversationId: conversation.id,
    conversationTitle: conversation.title,
    model: conversation.model,
    draft: conversation.draft,
    phase: conversation.phase,
    messages: conversation.messages,
    events: conversation.events,
    request: conversation.request,
    response: conversation.response,
    result: conversation.result,
    attachments: conversation.attachments,
    applied: conversation.applied,
    historyOpen: false
  }
}

function nextConversation(
  state: ChatWorkbenchState,
  history: ChatWorkbenchConversation[] = state.history
): ChatWorkbenchState {
  return {
    ...createChatWorkbenchState(state.failure),
    conversationId: `conversation-${String(state.nextId)}`,
    history,
    nextId: state.nextId + 1
  }
}

function startRun(
  state: ChatWorkbenchState,
  messages: ChatWorkbenchMessage[],
  prompt: string,
  draft: string,
  attachments: ChatWorkbenchAttachment[],
  requestAttachments: ChatWorkbenchAttachment[]
): ChatWorkbenchState {
  return {
    ...state,
    draft,
    attachments,
    phase: 'thinking',
    messages,
    events: [event('thinking', '解析请求', '读取选区、图层与当前模型能力')],
    request: {
      model: state.model,
      stream: true,
      messages: [
        { role: 'system', content: '你是 Agent2Live 图层助手。' },
        ...messages.map((message) => ({
          role: message.role,
          content: message.content
        }))
      ],
      output: { kind: 'layer_patch', maxChanges: 6 },
      ...(requestAttachments.length === 0
        ? {}
        : { attachments: requestAttachments.map((attachment) => attachment.name) })
    },
    response: undefined,
    result: undefined,
    applied: false
  }
}

export function reduceChatWorkbench(
  state: ChatWorkbenchState,
  action: ChatWorkbenchAction
): ChatWorkbenchState {
  if (action.type === 'draft') return { ...state, draft: action.value }
  if (action.type === 'model') return { ...state, model: action.model }
  if (action.type === 'debug-tab') return { ...state, debugTab: action.tab }
  if (action.type === 'reset') return nextConversation(state)
  if (action.type === 'toggle-history') return { ...state, historyOpen: !state.historyOpen }

  if (action.type === 'attachment-add') {
    if (state.attachments.length >= 6) return state
    return { ...state, attachments: [...state.attachments, action.attachment] }
  }
  if (action.type === 'attachment-remove') {
    return {
      ...state,
      attachments: state.attachments.filter((attachment) => attachment.id !== action.id)
    }
  }
  if (action.type === 'apply-result') {
    return state.result === undefined ? state : { ...state, applied: true }
  }
  if (action.type === 'undo-result') {
    return { ...state, applied: false }
  }
  if (action.type === 'delete-message') {
    return {
      ...state,
      messages: state.messages.filter((message) => message.id !== action.id)
    }
  }
  if (action.type === 'edit-message') {
    const messageIndex = state.messages.findIndex((item) => item.id === action.id)
    const message = state.messages[messageIndex]
    if (message === undefined || message.role !== 'user') return state
    return {
      ...state,
      draft: message.content,
      phase: 'idle',
      messages: state.messages.slice(0, messageIndex),
      events: [],
      request: undefined,
      response: undefined,
      result: undefined,
      applied: false
    }
  }
  if (action.type === 'new-conversation') {
    const hasConversation = state.messages.some((message) => message.role === 'user')
    const history = hasConversation ? [snapshot(state), ...state.history] : state.history
    return nextConversation(state, history)
  }
  if (action.type === 'open-conversation') {
    const target = state.history.find((conversation) => conversation.id === action.id)
    if (target === undefined) return state
    const hasConversation = state.messages.some((message) => message.role === 'user')
    const history = state.history.filter((conversation) => conversation.id !== action.id)
    return {
      ...restore(state, target),
      history: hasConversation ? [snapshot(state), ...history] : history
    }
  }
  if (action.type === 'delete-conversation') {
    return {
      ...state,
      history: state.history.filter((conversation) => conversation.id !== action.id)
    }
  }
  if (action.type === 'rename-conversation') {
    const title = action.title.trim()
    if (title === '') return state
    if (action.id === state.conversationId) return { ...state, conversationTitle: title }
    return {
      ...state,
      history: state.history.map((conversation) =>
        conversation.id === action.id ? { ...conversation, title } : conversation
      )
    }
  }

  if (action.type === 'stop') {
    if (!['thinking', 'generating', 'applying'].includes(state.phase)) return state
    return {
      ...state,
      phase: 'stopped',
      events: state.events.map((event) =>
        event.status === 'running' ? { ...event, status: 'stopped' } : event
      ),
      response: {
        id: `run-${String(state.nextId)}`,
        status: 'stopped'
      },
      nextId: state.nextId + 1
    }
  }

  if (action.type === 'send') {
    const prompt = state.draft.trim()
    if (prompt === '' || !['idle', 'completed', 'error', 'stopped'].includes(state.phase)) {
      return state
    }
    const userMessage: ChatWorkbenchMessage = {
      id: `message-${String(state.nextId)}`,
      role: 'user',
      content: prompt,
      model: MODEL_NAMES[state.model] ?? state.model,
      ...(state.attachments.length === 0 ? {} : { attachments: state.attachments })
    }
    return startRun(
      {
        ...state,
        conversationTitle:
          state.conversationTitle === '新对话' ? prompt.slice(0, 24) : state.conversationTitle,
        nextId: state.nextId + 1
      },
      [...state.messages, userMessage],
      prompt,
      '',
      [],
      state.attachments
    )
  }

  if (action.type === 'retry') {
    if (['thinking', 'generating', 'applying'].includes(state.phase)) return state
    let lastPromptIndex = -1
    for (let index = state.messages.length - 1; index >= 0; index -= 1) {
      if (state.messages[index]?.role === 'user') {
        lastPromptIndex = index
        break
      }
    }
    if (lastPromptIndex < 0) return state
    const lastPrompt = state.messages[lastPromptIndex]!
    return startRun(
      state,
      state.messages.slice(0, lastPromptIndex + 1),
      lastPrompt.content,
      state.draft,
      state.attachments,
      lastPrompt.attachments ?? []
    )
  }

  if (action.type === 'advance') {
    if (state.phase === 'thinking') {
      return {
        ...state,
        phase: 'generating',
        events: [
          ...state.events.map((item) => ({ ...item, status: 'done' as const })),
          event('generation', '生成改动方案', '根据提示词和目标图层生成候选 diff')
        ]
      }
    }
    if (state.phase === 'generating') {
      if (state.failure === 'generation') {
        return fail(state, '模型生成长度超限，已保留请求现场。')
      }
      return {
        ...state,
        phase: 'applying',
        events: [
          ...state.events.map((item) => ({ ...item, status: 'done' as const })),
          event('apply', '应用候选结果', '校验图层边界并生成可撤销 patch')
        ]
      }
    }
    if (state.phase === 'applying') {
      if (state.failure === 'apply') {
        return fail(state, '写入第 3 个图层时失败，已自动回滚。')
      }
      const output = '眼睛高光提亮一档，眉毛保持原样。'
      return {
        ...state,
        phase: 'completed',
        events: state.events.map((item) => ({ ...item, status: 'done' as const })),
        messages: [
          ...state.messages,
          {
            id: `message-${String(state.nextId)}`,
            role: 'assistant',
            content: output
          }
        ],
        response: {
          id: `run-${String(state.nextId)}`,
          status: 'completed',
          output,
          usage: { inputTokens: 842, outputTokens: 196 }
        },
        result: {
          title: '改动已就绪',
          summary: output,
          changes: [
            { label: '光照', before: '右侧偏后', after: '左前上方' },
            { label: '眼睛高光', before: '0.72', after: '0.84' },
            { label: '眉毛', before: '保持', after: '保持' }
          ]
        },
        nextId: state.nextId + 1
      }
    }
  }

  return state
}
