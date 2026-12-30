import React from 'react'
import { useSubmittedMessages, type SubmittedAgentInput } from './useSubmittedMessages'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNotification } from '@agent2live/ui-kit'
import {
  AGENT_SESSION_LIMITS,
  type AgentSessionMessage,
  type AgentSessionState,
  type AgentSessionSummaryDto
} from '@agent2live/contracts'
import {
  agentChatKeys,
  archiveAgentSession,
  failureText,
  findDefaultVisionSelection,
  getAgentSession,
  listAgentSessions,
  listProviders,
  patchAgentSession,
  queryKeys,
  type AgentSessionViewDto,
  type ProviderConnectionDto
} from '../api'

export interface AgentModelSelection {
  connectionId: string
  modelId: string
}

export interface AgentSessionScope {
  entrypoint: string
  scopeKind: string
  scopeId: string
  enabled?: boolean
}

export interface AgentSessionsController {
  sessions: AgentSessionSummaryDto[]
  currentSessionId: string | null
  currentSession: AgentSessionViewDto | undefined
  latestRunId: string | null
  messages: AgentSessionMessage[]
  draft: string
  setDraft(value: string): void
  model: AgentModelSelection | null
  setModel(value: AgentModelSelection | null): void
  providers: ProviderConnectionDto[]
  providersLoading: boolean
  selectSession(sessionId: string): void
  startNewSession(): void
  commitSend(sessionId: string, input?: SubmittedAgentInput): void
  refresh(): Promise<void>
  renameSession(sessionId: string, title: string): Promise<void>
  archiveSession(sessionId: string): Promise<void>
  flushDraft(): Promise<void>
}

interface PersistedState {
  draft: string
  model: AgentModelSelection | null
}

const DRAFT_PERSIST_DELAY_MS = 600

function selectionKey(selection: AgentModelSelection | null): string {
  return selection === null ? '' : `${selection.connectionId}:${selection.modelId}`
}

function sameSelection(left: AgentModelSelection | null, right: AgentModelSelection | null): boolean {
  return selectionKey(left) === selectionKey(right)
}

/** 会话可见消息：对话正文与子任务结算说明；系统提示词不进入对话流。 */
function isDisplayableSessionMessage(message: AgentSessionMessage): boolean {
  return (
    message.role === 'user' ||
    message.role === 'assistant' ||
    (message.role === 'system' && message.kind === 'subagent-settled')
  )
}

function useConversationMessages(sessionId: string | null) {
  const sessionQuery = useQuery({
    queryKey: agentChatKeys.session(sessionId ?? ''),
    queryFn: ({ signal }) => getAgentSession(sessionId ?? '', signal),
    enabled: sessionId !== null
  })
  const { messages, submit: submitInput } = useSubmittedMessages(
    sessionId,
    sessionQuery.data?.messages.filter(isDisplayableSessionMessage) ?? []
  )
  return { sessionQuery, messages, submitInput }
}

/** 会话、草稿与模型共用一套状态；首次发送前不落库，发送后由服务端会话接管。 */
export function useAgentSessions(scope: AgentSessionScope): AgentSessionsController {
  const queryClient = useQueryClient()
  const { notify } = useNotification()
  const { entrypoint, scopeKind, scopeId } = scope
  const enabled = (scope.enabled ?? true) && scopeId.length > 0
  const sessionsKey = React.useMemo(
    () => agentChatKeys.sessions(entrypoint, scopeKind, scopeId),
    [scopeId, scopeKind, entrypoint]
  )

  const [sessionId, setSessionId] = React.useState<string | null>(null)
  const [draft, setDraftState] = React.useState('')
  const [model, setModelState] = React.useState<AgentModelSelection | null>(null)
  const sessionIdRef = React.useRef<string | null>(null)
  const draftRef = React.useRef('')
  const modelRef = React.useRef<AgentModelSelection | null>(null)
  const defaultModelRef = React.useRef<AgentModelSelection | null>(null)
  const persistedRef = React.useRef<PersistedState>({ draft: '', model: null })
  const stateRef = React.useRef<AgentSessionState | null>(null)
  const rowVersionRef = React.useRef<number | null>(null)
  const loadedRef = React.useRef<string | null>(null)
  const draftTouchedRef = React.useRef(false)
  const modelTouchedRef = React.useRef(false)
  const timerRef = React.useRef<number | null>(null)

  const providersQuery = useQuery({
    queryKey: queryKeys.providers,
    queryFn: ({ signal }) => listProviders(signal)
  })
  const providers = providersQuery.data ?? []
  const defaultModel = React.useMemo<AgentModelSelection | null>(() => {
    const selection = findDefaultVisionSelection(providers)
    return selection === null ? null : { connectionId: selection.connection.id, modelId: selection.model.id }
  }, [providers])

  const sessionsQuery = useQuery({
    queryKey: sessionsKey,
    queryFn: ({ signal }) => listAgentSessions({ entrypoint, scopeKind, scopeId }, signal),
    // 运行结束不一定由当前页面收尾；有活动运行时轮询列表，让历史行和会话消息保持最新。
    refetchInterval: (query) =>
      (query.state.data ?? []).some((session) => session.activeRunId !== null) ? 2000 : false,
    enabled
  })
  const { sessionQuery, messages, submitInput } = useConversationMessages(sessionId)

  const persistState = React.useCallback(async (): Promise<void> => {
    const id = sessionIdRef.current
    if (id === null) return
    const rowVersion = rowVersionRef.current
    if (rowVersion === null) return
    const nextDraft = draftRef.current.slice(0, AGENT_SESSION_LIMITS.draftText)
    const nextModel = modelRef.current
    if (nextDraft === persistedRef.current.draft && sameSelection(nextModel, persistedRef.current.model)) {
      return
    }
    const state: AgentSessionState = {
      draft: nextDraft,
      model: nextModel,
      scrollTop: stateRef.current?.scrollTop ?? 0
    }
    try {
      const updated = await patchAgentSession(id, { state }, rowVersion)
      rowVersionRef.current = updated.rowVersion
      stateRef.current = updated.state
      persistedRef.current = { draft: updated.state.draft, model: updated.state.model }
      queryClient.setQueryData(agentChatKeys.session(id), updated)
      await queryClient.invalidateQueries({ queryKey: sessionsKey })
    } catch {
      // 行版本冲突时以服务端状态为准，下一轮输入会重新建立写入基准。
      await queryClient.invalidateQueries({ queryKey: agentChatKeys.session(id) })
    }
  }, [queryClient, sessionsKey])

  const schedulePersist = React.useCallback((): void => {
    if (timerRef.current !== null) return
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      void persistState()
    }, DRAFT_PERSIST_DELAY_MS)
  }, [persistState])

  const flushDraft = React.useCallback(async (): Promise<void> => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    await persistState()
  }, [persistState])

  React.useEffect(() => {
    defaultModelRef.current = defaultModel
    if (!modelTouchedRef.current && modelRef.current === null && defaultModel !== null) {
      modelRef.current = defaultModel
      setModelState(defaultModel)
      schedulePersist()
    }
  }, [defaultModel, schedulePersist])

  React.useEffect(() => {
    const session = sessionQuery.data
    if (session === undefined || session.id !== sessionIdRef.current) return
    rowVersionRef.current = session.rowVersion
    stateRef.current = session.state
    if (loadedRef.current === session.id) {
      persistedRef.current = { draft: session.state.draft, model: session.state.model }
      if (draftRef.current !== session.state.draft || !sameSelection(modelRef.current, session.state.model)) {
        schedulePersist()
      }
      return
    }
    loadedRef.current = session.id
    const nextModel = session.state.model ?? defaultModelRef.current
    if (!draftTouchedRef.current) {
      draftRef.current = session.state.draft
      setDraftState(session.state.draft)
    }
    if (!modelTouchedRef.current) {
      modelRef.current = nextModel
      setModelState(nextModel)
    }
    persistedRef.current = { draft: session.state.draft, model: session.state.model }
    if (draftRef.current !== session.state.draft || !sameSelection(modelRef.current, session.state.model)) {
      schedulePersist()
    }
    draftTouchedRef.current = false
    modelTouchedRef.current = false
  }, [schedulePersist, sessionQuery.data])

  React.useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
      void persistState()
    }
  }, [persistState])

  const resetLocalConversation = React.useCallback((nextSessionId: string | null): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    sessionIdRef.current = nextSessionId
    setSessionId(nextSessionId)
    loadedRef.current = null
    rowVersionRef.current = null
    stateRef.current = null
    draftTouchedRef.current = false
    modelTouchedRef.current = false
    draftRef.current = ''
    setDraftState('')
    const nextModel = defaultModelRef.current
    modelRef.current = nextModel
    setModelState(nextModel)
  }, [])

  const selectSession = React.useCallback(
    (id: string): void => {
      if (id === sessionIdRef.current) return
      void flushDraft()
      resetLocalConversation(id)
    },
    [flushDraft, resetLocalConversation]
  )

  const startNewSession = React.useCallback((): void => {
    void flushDraft()
    resetLocalConversation(null)
  }, [flushDraft, resetLocalConversation])

  const commitSend = React.useCallback(
    (id: string, input?: SubmittedAgentInput): void => {
      submitInput(id, input)
      const isNew = sessionIdRef.current !== id
      sessionIdRef.current = id
      setSessionId(id)
      if (isNew) {
        loadedRef.current = id
        rowVersionRef.current = null
        stateRef.current = null
      }
      draftTouchedRef.current = false
      modelTouchedRef.current = false
      draftRef.current = ''
      setDraftState('')
      void queryClient.invalidateQueries({ queryKey: sessionsKey })
      void queryClient.invalidateQueries({ queryKey: agentChatKeys.session(id) })
      schedulePersist()
    },
    [queryClient, schedulePersist, sessionsKey, submitInput]
  )

  const refresh = React.useCallback(async (): Promise<void> => {
    await queryClient.invalidateQueries({ queryKey: sessionsKey })
    const id = sessionIdRef.current
    if (id !== null) {
      await queryClient.invalidateQueries({ queryKey: agentChatKeys.session(id) })
    }
  }, [queryClient, sessionsKey])

  const resolveRowVersion = React.useCallback(
    async (id: string): Promise<number> => {
      if (id === sessionIdRef.current && rowVersionRef.current !== null) {
        return rowVersionRef.current
      }
      const cached = queryClient.getQueryData<AgentSessionViewDto>(agentChatKeys.session(id))
      if (cached !== undefined) return cached.rowVersion
      return (await getAgentSession(id)).rowVersion
    },
    [queryClient]
  )

  const renameSession = React.useCallback(
    async (id: string, title: string): Promise<void> => {
      try {
        const rowVersion = await resolveRowVersion(id)
        const updated = await patchAgentSession(id, { title }, rowVersion)
        if (id === sessionIdRef.current) {
          rowVersionRef.current = updated.rowVersion
          stateRef.current = updated.state
          queryClient.setQueryData(agentChatKeys.session(id), updated)
        }
        await queryClient.invalidateQueries({ queryKey: sessionsKey })
      } catch (error) {
        notify({ tone: 'danger', title: '会话重命名失败', message: failureText(error) })
      }
    },
    [notify, queryClient, resolveRowVersion, sessionsKey]
  )

  const archiveSession = React.useCallback(
    async (id: string): Promise<void> => {
      try {
        const rowVersion = await resolveRowVersion(id)
        await archiveAgentSession(id, rowVersion)
        queryClient.removeQueries({ queryKey: agentChatKeys.session(id) })
        if (id === sessionIdRef.current) resetLocalConversation(null)
        await queryClient.invalidateQueries({ queryKey: sessionsKey })
      } catch (error) {
        notify({ tone: 'danger', title: '会话删除失败', message: failureText(error) })
      }
    },
    [notify, queryClient, resetLocalConversation, resolveRowVersion, sessionsKey]
  )

  const setDraft = React.useCallback(
    (value: string): void => {
      draftTouchedRef.current = true
      draftRef.current = value
      setDraftState(value)
      schedulePersist()
    },
    [schedulePersist]
  )

  const setModel = React.useCallback(
    (value: AgentModelSelection | null): void => {
      modelTouchedRef.current = true
      modelRef.current = value
      setModelState(value)
      schedulePersist()
    },
    [schedulePersist]
  )

  return {
    sessions: sessionsQuery.data ?? [],
    currentSessionId: sessionId,
    currentSession: sessionQuery.data,
    latestRunId: sessionQuery.data?.runs.at(-1)?.id ?? null,
    messages,
    draft,
    setDraft,
    model,
    setModel,
    providers,
    providersLoading: providersQuery.isPending,
    selectSession,
    startNewSession,
    commitSend,
    refresh,
    renameSession,
    archiveSession,
    flushDraft
  }
}
