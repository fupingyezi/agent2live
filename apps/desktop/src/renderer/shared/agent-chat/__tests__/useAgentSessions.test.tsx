// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NotificationProvider } from '@agent2live/ui-kit'
import type { AgentSessionSummaryDto } from '@agent2live/contracts'
import type { AgentSessionViewDto } from '../api'
import { useAgentSessions } from '../hooks'
import { agentMessageDisplays } from '../messages'

const sessionApi = vi.hoisted(() => ({
  listAgentSessions: vi.fn(),
  getAgentSession: vi.fn(),
  patchAgentSession: vi.fn(),
  archiveAgentSession: vi.fn()
}))

const sharedApi = vi.hoisted(() => ({
  listProviders: vi.fn(),
  findDefaultVisionSelection: vi.fn()
}))

vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  ...sessionApi,
  ...sharedApi,
  queryKeys: { providers: ['providers'] }
}))

const DEFAULT_MODEL = { connectionId: 'conn_1', modelId: 'vision-1' }

function summary(overrides: Partial<AgentSessionSummaryDto> = {}): AgentSessionSummaryDto {
  return {
    id: 'ases_1',
    entrypoint: 'live2d.psd',
    scope: { kind: 'live2dDocument', id: 'doc_1' },
    title: '会话一',
    titleSource: 'auto',
    hasDraft: false,
    activeRunId: null,
    lastRunStatus: 'completed',
    createdAt: 1,
    updatedAt: 2,
    archivedAt: null,
    ...overrides
  }
}

function sessionView(overrides: Partial<AgentSessionViewDto> = {}): AgentSessionViewDto {
  return {
    id: 'ases_1',
    entrypoint: 'live2d.psd',
    scope: { kind: 'live2dDocument', id: 'doc_1' },
    title: '会话一',
    titleSource: 'auto',
    state: { draft: '', model: null, scrollTop: 0 },
    messages: [],
    rowVersion: 3,
    activeRunId: null,
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    archivedAt: null,
    runs: [],
    ...overrides
  }
}

function wrapper({ children }: { children: React.ReactNode }): React.ReactElement {
  const [client] = React.useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }))
  return (
    <QueryClientProvider client={client}>
      <NotificationProvider>{children}</NotificationProvider>
    </QueryClientProvider>
  )
}

function renderController() {
  return renderHook(
    () =>
      useAgentSessions({
        entrypoint: 'live2d.psd',
        scopeKind: 'live2dDocument',
        scopeId: 'doc_1'
      }),
    { wrapper }
  )
}

beforeEach(() => {
  sessionApi.listAgentSessions.mockReset().mockResolvedValue([summary()])
  sessionApi.getAgentSession.mockReset().mockResolvedValue(sessionView())
  sessionApi.archiveAgentSession.mockReset().mockResolvedValue(undefined)
  sessionApi.patchAgentSession
    .mockReset()
    .mockImplementation(
      async (
        id: string,
        input: { state?: AgentSessionViewDto['state']; title?: string },
        rowVersion: number
      ) =>
        sessionView({
          id,
          ...(input.state === undefined ? {} : { state: input.state }),
          ...(input.title === undefined ? {} : { title: input.title }),
          rowVersion: rowVersion + 1
        })
    )
  sharedApi.listProviders.mockReset().mockResolvedValue([{ id: 'conn_1', models: [{ id: 'vision-1' }] }])
  sharedApi.findDefaultVisionSelection.mockReset().mockReturnValue({
    connection: { id: 'conn_1' },
    model: { id: 'vision-1' }
  })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('useAgentSessions', () => {
  it('restores the latest run even when the session has no active run', async () => {
    sessionApi.getAgentSession.mockResolvedValue(
      sessionView({
        activeRunId: null,
        runs: [
          { id: 'run_old', sessionId: 'ases_1' },
          { id: 'run_latest', sessionId: 'ases_1' }
        ] as AgentSessionViewDto['runs']
      })
    )
    const { result } = renderController()

    act(() => {
      result.current.selectSession('ases_1')
    })

    await waitFor(() => {
      expect(result.current.latestRunId).toBe('run_latest')
    })
  })

  it('persists the default model into a session adopted after the first send', async () => {
    sessionApi.getAgentSession.mockResolvedValue(sessionView({ id: 'ases_new', rowVersion: 1 }))
    const { result } = renderController()

    await waitFor(() => {
      expect(result.current.model).toEqual(DEFAULT_MODEL)
    })
    act(() => {
      result.current.commitSend('ases_new')
    })

    await waitFor(() => {
      expect(sessionApi.getAgentSession).toHaveBeenCalledWith('ases_new', expect.anything())
    })
    await waitFor(() => {
      expect(sessionApi.patchAgentSession).toHaveBeenCalledWith(
        'ases_new',
        { state: { draft: '', model: DEFAULT_MODEL, scrollTop: 0 } },
        1
      )
    })
    expect(result.current.currentSessionId).toBe('ases_new')
  })

  it('loads draft and model from a selected session and writes draft changes back', async () => {
    const savedModel = { connectionId: 'conn_2', modelId: 'saved-1' }
    sessionApi.getAgentSession.mockResolvedValue(
      sessionView({ state: { draft: '旧草稿', model: savedModel, scrollTop: 5 } })
    )
    const { result } = renderController()

    act(() => {
      result.current.selectSession('ases_1')
    })
    await waitFor(() => {
      expect(result.current.draft).toBe('旧草稿')
    })
    expect(result.current.model).toEqual(savedModel)

    act(() => {
      result.current.setDraft('新的草稿')
    })
    await waitFor(() => {
      expect(sessionApi.patchAgentSession).toHaveBeenCalledWith(
        'ases_1',
        { state: { draft: '新的草稿', model: savedModel, scrollTop: 5 } },
        3
      )
    })
  })

  it('resets draft and model when starting a local conversation', async () => {
    sessionApi.getAgentSession.mockResolvedValue(
      sessionView({
        state: { draft: '旧草稿', model: { connectionId: 'conn_2', modelId: 'x' }, scrollTop: 0 }
      })
    )
    const { result } = renderController()

    act(() => {
      result.current.selectSession('ases_1')
    })
    await waitFor(() => {
      expect(result.current.draft).toBe('旧草稿')
    })

    act(() => {
      result.current.startNewSession()
    })

    expect(result.current.currentSessionId).toBeNull()
    expect(result.current.draft).toBe('')
    await waitFor(() => {
      expect(result.current.model).toEqual(DEFAULT_MODEL)
    })
  })

  it('keeps settled subagent notices while hiding system prompt messages', async () => {
    sessionApi.getAgentSession.mockResolvedValue(
      sessionView({
        messages: [
          { id: 'sys:run_1', role: 'system', text: '系统提示', at: 1, runId: 'run_1' },
          { id: 'amsg_user', role: 'user', source: 'input', text: '你好', at: 2, runId: 'run_1' },
          {
            id: 'amsg_settled',
            role: 'system',
            kind: 'subagent-settled',
            text: '子任务 a：completed',
            at: 3,
            runId: 'run_1'
          }
        ]
      })
    )
    const { result } = renderController()

    act(() => {
      result.current.selectSession('ases_1')
    })

    await waitFor(() => {
      expect(result.current.messages.map((message) => message.id)).toEqual(['amsg_user', 'amsg_settled'])
    })
  })

  it('renames and archives sessions through the history actions', async () => {
    const { result } = renderController()

    act(() => {
      result.current.selectSession('ases_1')
    })
    await waitFor(() => {
      expect(sessionApi.getAgentSession).toHaveBeenCalled()
    })

    await act(async () => {
      await result.current.renameSession('ases_1', '新标题')
    })
    expect(sessionApi.patchAgentSession).toHaveBeenCalledWith('ases_1', { title: '新标题' }, 3)

    await act(async () => {
      await result.current.archiveSession('ases_1')
    })
    expect(sessionApi.archiveAgentSession).toHaveBeenCalledWith('ases_1', 4)
    expect(result.current.currentSessionId).toBeNull()
  })
})

describe('submitted session input', () => {
  it('shows the first input before the session request resolves and keeps the same render key after persistence', async () => {
    let resolveSession!: (view: AgentSessionViewDto) => void
    sessionApi.getAgentSession.mockImplementation(
      () =>
        new Promise<AgentSessionViewDto>((resolve) => {
          resolveSession = resolve
        })
    )
    const { result } = renderController()
    act(() => result.current.commitSend('ases_new', { runId: 'run_new', text: '第一次输入' }))
    expect(result.current.messages).toMatchObject([{ role: 'user', runId: 'run_new', text: '第一次输入' }])
    const optimistic = agentMessageDisplays(result.current.messages, { intentKey: 'intent' })[0]
    await waitFor(() => expect(resolveSession).toBeDefined())
    await act(async () =>
      resolveSession(
        sessionView({
          id: 'ases_new',
          messages: [
            {
              id: 'server_input',
              role: 'user',
              source: 'input',
              runId: 'run_new',
              text: 'intent=第一次输入',
              at: 1
            }
          ]
        })
      )
    )
    await waitFor(() => expect(result.current.messages[0]?.id).toBe('server_input'))
    const confirmed = agentMessageDisplays(result.current.messages, { intentKey: 'intent' })
    expect(confirmed).toHaveLength(1)
    expect(confirmed[0]?.renderKey).toBe(optimistic?.renderKey)
  })

  it('appends the next input after history and does not merge repeated text across runs', async () => {
    const history: AgentSessionViewDto['messages'] = [
      { id: 'old_input', role: 'user', source: 'input', runId: 'run_old', text: '生成表情', at: 1 },
      { id: 'old_reply', role: 'assistant', runId: 'run_old', text: '已完成', at: 2 }
    ]
    sessionApi.getAgentSession.mockResolvedValue(sessionView({ messages: history }))
    const { result } = renderController()
    act(() => result.current.selectSession('ases_1'))
    await waitFor(() => expect(result.current.messages).toHaveLength(2))
    act(() => result.current.commitSend('ases_1', { runId: 'run_next', text: '生成表情' }))
    expect(result.current.messages.map((message) => message.text)).toEqual(['生成表情', '已完成', '生成表情'])
    sessionApi.getAgentSession.mockResolvedValue(
      sessionView({
        messages: [
          ...history,
          { id: 'new_input', role: 'user', source: 'input', runId: 'run_next', text: '生成表情', at: 3 }
        ]
      })
    )
    await act(async () => result.current.refresh())
    await waitFor(() => expect(result.current.messages.at(-1)?.id).toBe('new_input'))
    expect(result.current.messages).toHaveLength(3)
    act(() => result.current.commitSend('ases_1', { runId: 'run_pending', text: '不应串入新对话' }))
    act(() => result.current.startNewSession())
    expect(result.current.messages).toEqual([])
  })
})
