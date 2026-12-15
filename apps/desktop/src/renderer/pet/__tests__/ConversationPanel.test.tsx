// @vitest-environment jsdom
import React, { type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import type { AgentSessionsController } from '@renderer/shared'
import type { PetChatRunController } from '../hooks'
import { ConversationPanel } from '../components/ConversationPanel'

const shared = vi.hoisted(() => ({
  AgentChat: vi.fn(),
  AgentModelSelect: vi.fn(),
  MessageActions: vi.fn()
}))

vi.mock('@renderer/shared', async (importOriginal) => {
  const react = await import('react')
  const original = await importOriginal<typeof import('@renderer/shared')>()
  shared.AgentChat.mockImplementation(({ children }: { children?: ReactNode }) =>
    react.createElement('div', null, children)
  )
  shared.AgentModelSelect.mockImplementation(() => null)
  shared.MessageActions.mockImplementation(() => null)
  return { ...original, ...shared }
})

const RUN_USER_TEXT = '今天的工作还剩什么？'

function petContext(message: string): string {
  return ['## persona', '你是紫苑。', '## user-message', message, '## output-contract', 'json'].join('\n\n')
}

function chat(messages: AgentSessionsController['messages']): AgentSessionsController {
  return {
    sessions: [],
    currentSessionId: 'ases_1',
    currentSession: undefined,
    latestRunId: 'run_1',
    messages,
    draft: '',
    setDraft: vi.fn(),
    model: null,
    setModel: vi.fn(),
    providers: [],
    providersLoading: false,
    selectSession: vi.fn(),
    startNewSession: vi.fn(),
    commitSend: vi.fn(),
    refresh: vi.fn().mockResolvedValue(undefined),
    renameSession: vi.fn().mockResolvedValue(undefined),
    archiveSession: vi.fn().mockResolvedValue(undefined),
    flushDraft: vi.fn().mockResolvedValue(undefined)
  }
}

function chatRun(overrides: Partial<PetChatRunController> = {}): PetChatRunController {
  return {
    status: 'idle',
    text: '',
    error: null,
    settled: false,
    send: vi.fn().mockResolvedValue(undefined),
    retry: vi.fn().mockResolvedValue(undefined),
    ...overrides
  }
}

function renderPanel(messages: AgentSessionsController['messages'], run: PetChatRunController) {
  return render(<ConversationPanel chat={chat(messages)} run={run} personaName="紫苑" onClose={vi.fn()} />)
}

afterEach(() => {
  cleanup()
})

describe('ConversationPanel', () => {
  it('renders user input and assistant reply text without the task-result fallback', () => {
    renderPanel(
      [
        {
          id: 'msg_user',
          role: 'user',
          source: 'input',
          text: petContext(RUN_USER_TEXT),
          at: 1,
          runId: 'run_1'
        },
        {
          id: 'msg_assistant',
          role: 'assistant',
          text: '{"kind":"message","text":"还剩两篇文档要整理。"}',
          at: 2,
          runId: 'run_1'
        }
      ],
      chatRun()
    )

    expect(screen.getByText(RUN_USER_TEXT)).toBeVisible()
    expect(screen.getByText('还剩两篇文档要整理。')).toBeVisible()
    expect(screen.queryByText('已返回结果。')).not.toBeInTheDocument()
  })

  it('shows the live reply until the settled message replaces it', () => {
    const messages: AgentSessionsController['messages'] = [
      {
        id: 'msg_user',
        role: 'user',
        source: 'input',
        text: petContext(RUN_USER_TEXT),
        at: 1,
        runId: 'run_1'
      },
      {
        id: 'msg_assistant',
        role: 'assistant',
        text: '{"kind":"message","text":"最终回复"}',
        at: 2,
        runId: 'run_1'
      }
    ]
    const { rerender } = renderPanel(
      messages,
      chatRun({ status: 'streaming', text: '实时回复', settled: false })
    )
    expect(screen.getByText('实时回复')).toBeVisible()

    rerender(
      <ConversationPanel
        chat={chat(messages)}
        run={chatRun({ status: 'done', text: '实时回复', settled: true })}
        personaName="紫苑"
        onClose={vi.fn()}
      />
    )
    expect(screen.queryByText('实时回复')).not.toBeInTheDocument()
    expect(screen.getByText('最终回复')).toBeVisible()
  })
})
