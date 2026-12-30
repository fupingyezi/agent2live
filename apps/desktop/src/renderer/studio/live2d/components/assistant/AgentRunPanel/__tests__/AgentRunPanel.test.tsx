// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ChatComposer, ChatPanel, NotificationProvider } from '@agent2live/ui-kit'
import type { AgentRunDto, AgentRunStreamItem } from '@studio/api'

const hookState = vi.hoisted(() => ({
  useAgentRun: vi.fn()
}))

vi.mock('@renderer/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@renderer/shared')>()),
  useAgentRun: hookState.useAgentRun
}))

const agentApi = vi.hoisted(() => ({
  resumeAgentRun: vi.fn(),
  steerAgentRun: vi.fn(),
  answerAgentRun: vi.fn(),
  decideAgentApproval: vi.fn()
}))

const queryApi = vi.hoisted(() => ({
  getPendingAgentApproval: vi.fn()
}))

vi.mock('@studio/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@studio/api')>()),
  ...agentApi,
  ...queryApi
}))

import { AgentRunPanel } from '../AgentRunPanel'

afterEach(() => {
  cleanup()
})

beforeEach(() => {
  hookState.useAgentRun.mockReset()
  agentApi.resumeAgentRun.mockReset().mockResolvedValue({ runId: 'run_1' })
  agentApi.steerAgentRun.mockReset().mockResolvedValue(undefined)
  agentApi.answerAgentRun.mockReset().mockResolvedValue(undefined)
  agentApi.decideAgentApproval.mockReset().mockResolvedValue(undefined)
  queryApi.getPendingAgentApproval.mockReset().mockResolvedValue(null)
})

function makeRun(overrides: Partial<AgentRunDto> = {}): AgentRunDto {
  return {
    id: 'run_1',
    definitionId: 'live2d.preparation.board_prompt',
    definitionVersion: '1.0.0',
    scope: { kind: 'live2dDocument', id: 'doc_1' },
    status: 'running',
    inputHash: 'a'.repeat(64),
    output: null,
    errorCode: null,
    createdAt: '2026-11-27T08:00:00.000Z',
    finishedAt: null,
    ...overrides
  }
}

function durableEvent(seq: number, kind: string, payload: unknown): AgentRunStreamItem {
  return {
    kind: 'durable',
    event: {
      schemaVersion: 'agent-chunk/2',
      surfaceOp: 'none',
      eventId: `event_${seq}`,
      runId: 'run_1',
      parentRunId: null,
      seq,
      kind,
      emittedAt: 1,
      eventHash: 'b'.repeat(64),
      payload
    }
  }
}

function statusEvent(seq: number, phase: string, progress?: number): AgentRunStreamItem {
  return durableEvent(seq, 'status', {
    kind: 'status',
    phase,
    ...(progress === undefined ? {} : { progress })
  })
}

function liveDelta(stepIndex: number, text: string, emittedAt = 1): AgentRunStreamItem {
  return {
    kind: 'live',
    event: {
      runId: 'run_1',
      kind: 'message.delta',
      payload: { kind: 'message.delta', text, stepIndex },
      emittedAt
    }
  }
}

function askUserEvent(): AgentRunStreamItem {
  return durableEvent(4, 'tool.call.requested', {
    kind: 'tool.call.requested',
    call: {
      id: 'call_ask',
      name: 'agent.ask_user',
      argumentsJson: JSON.stringify({
        questions: [
          {
            id: 'question_pose',
            prompt: '希望使用哪种身体范围？',
            type: 'choice',
            options: ['全身', '半身'],
            defaultValue: '全身'
          }
        ],
        timeoutMs: 600_000
      })
    }
  })
}

function setHook(input: {
  run?: AgentRunDto
  events?: AgentRunStreamItem[]
  status?: 'idle' | 'connecting' | 'streaming' | 'reconnecting' | 'finished' | 'error'
  error?: Error | null
}): void {
  hookState.useAgentRun.mockReturnValue({
    run: input.run ?? makeRun(),
    events: input.events ?? [],
    status: input.status ?? 'streaming',
    error: input.error ?? null
  })
}

function renderPanel(props: Partial<React.ComponentProps<typeof AgentRunPanel>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <NotificationProvider>
      <QueryClientProvider client={client}>
        <AgentRunPanel runId="run_1" title="审计运行" {...props} />
      </QueryClientProvider>
    </NotificationProvider>
  )
}

function renderChatPanel(props: Partial<React.ComponentProps<typeof AgentRunPanel>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <NotificationProvider>
      <QueryClientProvider client={client}>
        <ChatPanel
          title="图层助手"
          composer={
            <ChatComposer
              label="消息"
              submitLabel="发送"
              value=""
              onValueChange={() => undefined}
              onSubmit={() => undefined}
            />
          }
        >
          <AgentRunPanel runId="run_1" {...props} />
        </ChatPanel>
      </QueryClientProvider>
    </NotificationProvider>
  )
}

async function expandTrace(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByRole('button', { name: '展开运行详情' }))
}

describe('AgentRunPanel', () => {
  it('keeps the run on one line until the trace is expanded', async () => {
    const user = userEvent.setup()
    setHook({ events: [statusEvent(1, 'thinking')] })

    renderPanel()

    const panel = screen.getByTestId('agent-run-panel-run_1')
    expect(within(panel).getByText('思考中')).toBeInTheDocument()
    expect(within(panel).queryByRole('list')).not.toBeInTheDocument()
    expect(within(panel).queryByText('状态')).not.toBeInTheDocument()

    await expandTrace(user)

    const steps = within(panel).getByRole('list')
    expect(within(steps).getByText('思考中')).toBeInTheDocument()
  })

  it('renders the final answer as the run continuation below the trace', () => {
    setHook({ run: makeRun({ status: 'completed', finishedAt: '2026-11-27T08:00:05.000Z' }) })

    renderPanel({ answer: '已收紧眼睑，并降低头部摆动幅度。' })

    const panel = screen.getByTestId('agent-run-panel-run_1')
    const answer = within(panel).getByTestId('agent-run-answer')
    expect(answer).toHaveTextContent('已收紧眼睑，并降低头部摆动幅度。')
    const header = panel.querySelector('[data-chat-run-header]')
    expect(header).not.toBeNull()
    expect(
      header !== null && (header.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    ).toBe(true)
  })

  it('renders answer content between the final answer and its action bar', () => {
    setHook({ run: makeRun({ status: 'completed', finishedAt: '2026-11-27T08:00:05.000Z' }) })

    renderPanel({
      answer: '已生成图层改动，请在下方审查。',
      answerContent: <div data-testid="answer-result-card">结果卡片</div>,
      answerActions: <div data-testid="answer-actions">复制</div>
    })

    const answer = screen.getByTestId('agent-run-answer')
    const card = within(answer).getByTestId('answer-result-card')
    const actions = within(answer).getByTestId('answer-actions')
    expect(card.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('omits the answer block until the run has a final answer', () => {
    setHook({ events: [statusEvent(1, 'thinking')] })

    renderPanel()

    expect(screen.queryByTestId('agent-run-answer')).not.toBeInTheDocument()
  })

  it('shows a reconnect hint without exposing the raw event stream', async () => {
    const user = userEvent.setup()
    setHook({
      status: 'reconnecting',
      events: [
        durableEvent(1, 'tool.call.requested', {
          kind: 'tool.call.requested',
          call: {
            id: 'call_1',
            name: 'document.read',
            argumentsJson: JSON.stringify({ documentKind: '图层文档' })
          }
        }),
        durableEvent(2, 'tool.call.started', { kind: 'tool.call.started', callId: 'call_1' })
      ]
    })

    renderPanel()

    expect(screen.getByRole('status')).toHaveTextContent('连接中断，正在重连')

    await expandTrace(user)
    expect(screen.getAllByText('正在读取文档 · 图层文档').length).toBeGreaterThan(0)
    expect(screen.queryByText('tool.call.started')).not.toBeInTheDocument()
  })

  it('keeps raw event names, tool ids and hashes out of the visible trace', async () => {
    const user = userEvent.setup()
    setHook({
      run: makeRun({ inputHash: 'a'.repeat(64) }),
      events: [
        durableEvent(1, 'tool.call.requested', {
          kind: 'tool.call.requested',
          call: { id: 'call_1', name: 'image.generate', argumentsJson: '{}' }
        })
      ]
    })

    renderPanel()

    expect(screen.getByText('正在生成图片')).toBeInTheDocument()
    expect(screen.queryByText('image.generate')).not.toBeInTheDocument()
    expect(screen.queryByText('tool.call.requested')).not.toBeInTheDocument()
    expect(screen.queryByText('a'.repeat(64))).not.toBeInTheDocument()

    await expandTrace(user)

    expect(screen.queryByText('image.generate')).not.toBeInTheDocument()
    expect(screen.queryByText('a'.repeat(64))).not.toBeInTheDocument()
  })

  it('groups adjacent tools without rendering a global text disclosure button', async () => {
    const user = userEvent.setup()
    const events: AgentRunStreamItem[] = [
      durableEvent(1, 'tool.call.requested', {
        kind: 'tool.call.requested',
        call: { id: 'call_1', name: 'document.read', argumentsJson: '{}' }
      }),
      durableEvent(2, 'tool.result', {
        kind: 'tool.result',
        callId: 'call_1',
        result: { ok: true, output: { summary: 'ok' } }
      }),
      durableEvent(3, 'tool.call.requested', {
        kind: 'tool.call.requested',
        call: {
          id: 'call_2',
          name: 'layer.locate',
          argumentsJson: JSON.stringify({ query: '左眼' })
        }
      }),
      durableEvent(4, 'tool.result', {
        kind: 'tool.result',
        callId: 'call_2',
        result: { ok: true, output: { summary: '找到 1 个' } }
      })
    ]
    setHook({ events })

    renderPanel()

    expect(screen.queryByRole('list')).not.toBeInTheDocument()

    await expandTrace(user)
    expect(screen.getAllByText('运行了 2 步').length).toBeGreaterThan(0)
    expect(screen.getByText('读取 1 · 定位 1')).toBeInTheDocument()

    expect(screen.queryByRole('button', { name: '显示全部步骤' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '收起步骤' })).not.toBeInTheDocument()
    expect(screen.getByText('读取文档')).toBeInTheDocument()
    expect(screen.getByText('定位图层 · 左眼')).toBeInTheDocument()
  })

  it('shows a determinate progress bar only when the runtime exposes a numeric value', async () => {
    const user = userEvent.setup()
    setHook({ events: [statusEvent(1, 'thinking', 42)] })

    renderPanel()

    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()

    await expandTrace(user)

    const progress = screen.getByRole('progressbar', { name: '运行进度' })
    expect(progress).toHaveAttribute('aria-valuenow', '42')
    const steps = screen.getByRole('list')
    expect(within(steps).getByText('思考中')).toBeInTheDocument()
  })

  it('does not invent a progress percentage when no numeric value is exposed', async () => {
    const user = userEvent.setup()
    setHook({ events: [statusEvent(1, 'thinking')] })

    renderPanel()

    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
    expect(screen.getByText('思考中')).toBeInTheDocument()

    await expandTrace(user)

    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
  })

  it('does not turn many streamed deltas into visible process rows', async () => {
    const user = userEvent.setup()
    const events: AgentRunStreamItem[] = [
      durableEvent(1, 'status', { kind: 'status', phase: 'thinking', stepIndex: 1 }),
      ...Array.from({ length: 50 }, (_, index) => liveDelta(1, `片段${String(index)} `, 2 + index)),
      liveDelta(1, 'https://example.com/abcdef', 52),
      durableEvent(2, 'assistant.message', {
        kind: 'assistant.message',
        text: '',
        toolCalls: [],
        stepIndex: 1
      })
    ]
    setHook({ run: makeRun({ status: 'running' }), events })

    renderPanel()
    await expandTrace(user)

    expect(screen.queryByRole('list')).not.toBeInTheDocument()
    expect(screen.queryByText('输出文本')).not.toBeInTheDocument()
    expect(screen.queryByText(/其余 \d+ 步/)).not.toBeInTheDocument()
    expect(screen.queryByText('https://example.com/abcdef')).not.toBeInTheDocument()
  })

  it('maps approval controls to the shared approval endpoint without opening the run log', async () => {
    const user = userEvent.setup()
    setHook({
      run: makeRun({ status: 'waiting_approval' }),
      events: [
        durableEvent(2, 'tool.call.requested', {
          kind: 'tool.call.requested',
          call: { id: 'call_approval', name: 'image.generate', argumentsJson: '{}' }
        })
      ]
    })

    renderPanel({ approvals: [{ id: 'approval_1', toolId: 'image.generate' }] })

    expect(screen.getByText('需要许可')).toBeInTheDocument()
    expect(screen.queryByRole('list', { name: '运行事件' })).not.toBeInTheDocument()
    expect(screen.getByText(/image\.generate/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '允许' }))

    await waitFor(() => {
      expect(agentApi.decideAgentApproval).toHaveBeenCalledWith('approval_1', { decision: 'approved' })
    })
  })

  it('loads the run-scoped pending approval and submits the decision', async () => {
    const user = userEvent.setup()
    queryApi.getPendingAgentApproval.mockResolvedValue({
      id: 'approval_pending',
      runId: 'run_1',
      toolId: 'image.generate',
      status: 'pending',
      createdAt: '2026-11-27T08:00:00.000Z',
      resolvedAt: null
    })
    setHook({ run: makeRun({ status: 'waiting_approval' }) })

    renderPanel()

    expect(await screen.findByRole('button', { name: '允许' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '允许' }))

    await waitFor(() => {
      expect(agentApi.decideAgentApproval).toHaveBeenCalledWith('approval_pending', {
        decision: 'approved'
      })
    })
    expect(queryApi.getPendingAgentApproval).toHaveBeenCalledWith('run_1', expect.anything())
  })

  it('does not offer a second inline decision for a declared review surface', async () => {
    queryApi.getPendingAgentApproval.mockResolvedValue({
      id: 'approval_review',
      runId: 'run_1',
      toolId: 'custom.review',
      status: 'pending',
      surface: 'review',
      reviewKind: 'command',
      createdAt: '2026-11-27T08:00:00.000Z',
      resolvedAt: null
    })
    setHook({ run: makeRun({ status: 'waiting_approval' }) })
    renderPanel()
    await waitFor(() => expect(queryApi.getPendingAgentApproval).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: '允许' })).not.toBeInTheDocument()
  })

  it('loads a child approval while the root run is waiting for children', async () => {
    const user = userEvent.setup()
    queryApi.getPendingAgentApproval.mockResolvedValue({
      id: 'approval_child',
      runId: 'run_child',
      toolId: 'asset.generate',
      status: 'pending',
      createdAt: '2026-11-27T08:00:00.000Z',
      resolvedAt: null
    })
    setHook({ run: makeRun({ status: 'waiting_child' }) })

    renderPanel()

    expect(await screen.findByRole('button', { name: '允许' })).toBeInTheDocument()
    expect(screen.getByText(/仅本次调用有效/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '允许' }))

    await waitFor(() => {
      expect(agentApi.decideAgentApproval).toHaveBeenCalledWith('approval_child', {
        decision: 'approved'
      })
    })
  })

  it('does not show approval controls when the pending lookup is empty', async () => {
    setHook({ run: makeRun({ status: 'waiting_approval' }) })

    renderPanel()

    await waitFor(() => {
      expect(queryApi.getPendingAgentApproval).toHaveBeenCalled()
    })
    expect(screen.queryByRole('button', { name: '允许' })).not.toBeInTheDocument()
  })

  it('answers structured questions through the shared agent run endpoint', async () => {
    const user = userEvent.setup()
    setHook({ run: makeRun({ status: 'waiting_user' }), events: [askUserEvent()] })

    renderPanel()

    expect(screen.getByText('需要确认')).toBeInTheDocument()
    expect(screen.getByText('希望使用哪种身体范围？')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '提交回答' }))

    await waitFor(() => {
      expect(agentApi.answerAgentRun).toHaveBeenCalledWith('run_1', {
        answers: [{ questionId: 'question_pose', value: '全身' }]
      })
    })
  })

  it('records a picked option before submitting the answer', async () => {
    const user = userEvent.setup()
    setHook({ run: makeRun({ status: 'waiting_user' }), events: [askUserEvent()] })

    renderPanel()

    const option = screen.getByRole('button', { name: '半身' })
    await user.click(option)

    expect(option).toHaveAttribute('aria-pressed', 'true')

    await user.click(screen.getByRole('button', { name: '提交回答' }))

    await waitFor(() => {
      expect(agentApi.answerAgentRun).toHaveBeenCalledWith('run_1', {
        answers: [{ questionId: 'question_pose', value: '半身' }]
      })
    })
  })

  it('surfaces open questions carried by a completed proposal', () => {
    setHook({
      run: makeRun({ status: 'completed', finishedAt: '2026-11-27T08:02:00.000Z' }),
      events: [
        durableEvent(5, 'proposal', {
          kind: 'proposal',
          proposalSchema: 'test/1',
          proposalHash: 'c'.repeat(64),
          payload: { openQuestions: ['是否需要同时调整眼白？'] }
        })
      ]
    })

    renderPanel()

    expect(screen.getByText('待确认问题')).toBeInTheDocument()
    expect(screen.getByText('是否需要同时调整眼白？')).toBeInTheDocument()
  })

  it('leaves cancellation in the shared composer without exposing accept for a proposal-only run', () => {
    setHook({
      run: makeRun({
        status: 'running',
        output: {
          kind: 'proposal',
          proposalSchema: 'live2d-preparation-ready-art/1',
          proposalHash: 'c'.repeat(64),
          payload: { candidates: [] }
        }
      })
    })

    renderPanel()

    expect(screen.queryByRole('button', { name: '接受改动' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '接受改动' })).not.toBeInTheDocument()
  })

  it('does not offer accept for a completed run without a preview-ready domain edit run', () => {
    setHook({ run: makeRun({ status: 'completed', finishedAt: '2026-11-27T08:02:00.000Z' }) })
    const onAccept = vi.fn()

    renderPanel({ editRun: null, onAcceptEditRun: onAccept })

    expect(screen.getByRole('status')).toHaveTextContent('已完成')
    expect(screen.queryByRole('button', { name: '接受改动' })).not.toBeInTheDocument()
    expect(onAccept).not.toHaveBeenCalled()
  })

  it('offers accept only when the linked domain edit run is preview-ready', async () => {
    const user = userEvent.setup()
    const onAccept = vi.fn()
    setHook({ run: makeRun({ status: 'completed', finishedAt: '2026-11-27T08:02:00.000Z' }) })

    renderPanel({ editRun: { id: 'edit_1', status: 'preview_ready' }, onAcceptEditRun: onAccept })

    await user.click(screen.getByRole('button', { name: '接受改动' }))

    expect(onAccept).toHaveBeenCalledWith('edit_1')
  })

  it('never enables accept for a stale edit run', async () => {
    const user = userEvent.setup()
    const onAccept = vi.fn()
    setHook({ run: makeRun({ status: 'completed', finishedAt: '2026-11-27T08:02:00.000Z' }) })

    renderPanel({ editRun: { id: 'edit_stale', status: 'stale' }, onAcceptEditRun: onAccept })

    expect(screen.getByText(/基准已变化/)).toBeInTheDocument()
    expect(screen.getByText(/重新生成/)).toBeInTheDocument()
    const accept = screen.getByRole('button', { name: '接受改动' })
    expect(accept).toBeDisabled()

    await user.click(accept)

    expect(onAccept).not.toHaveBeenCalled()
  })

  it('keeps steering out of the run card and resumes the shared run', async () => {
    const user = userEvent.setup()
    setHook({ run: makeRun({ status: 'waiting_user' }) })

    renderPanel()

    await expandTrace(user)

    expect(screen.queryByLabelText('引导指令')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '继续这一任务' }))

    await waitFor(() => {
      expect(agentApi.resumeAgentRun).toHaveBeenCalledWith('run_1')
    })
  })
})

describe('AgentRunPanel', function stoppedAndFailedRuns() {
  it('keeps the scene after a stop without offering an unsupported resume', () => {
    setHook({
      run: makeRun({ status: 'cancelled', finishedAt: '2026-11-27T08:00:42.000Z' }),
      events: [
        durableEvent(1, 'tool.call.completed', { kind: 'tool.call.completed', callId: 'call_1' }),
        durableEvent(2, 'status', { kind: 'status', phase: 'writing' })
      ]
    })

    renderPanel()

    expect(screen.getByRole('heading', { name: '已停止' })).toBeInTheDocument()
    expect(screen.queryByText('已保存的部分会保留。')).not.toBeInTheDocument()
    expect(
      screen.getByRole('heading', { name: '已停止' }).closest('[data-chat-result-card]')?.childElementCount
    ).toBe(1)
    expect(screen.queryByRole('button', { name: '继续这一任务' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument()
  })

  it('explains a failed run with its error code', () => {
    setHook({
      run: makeRun({
        status: 'failed',
        errorCode: 'AGENT_TOOL_FAILED',
        finishedAt: '2026-11-27T08:00:42.000Z'
      })
    })

    renderPanel()

    expect(screen.getByRole('heading', { name: '运行失败' })).toBeInTheDocument()
    expect(screen.getByText('失败（AGENT_TOOL_FAILED），可重新发起。')).toBeInTheDocument()
  })
})

describe('AgentRunPanel chat interactions', () => {
  it('places pending approval above the composer and outside the conversation log', async () => {
    setHook({ run: makeRun({ status: 'waiting_approval' }) })
    renderChatPanel({ approvals: [{ id: 'approval_1', toolId: 'image.generate' }] })
    const allow = await screen.findByRole('button', { name: '允许' })
    expect(screen.getByRole('log')).not.toContainElement(allow)
    const dock = allow.closest('[data-chat-interaction-dock]')
    expect(dock).not.toBeNull()
    expect(
      dock!.compareDocumentPosition(screen.getByRole('textbox', { name: '消息' })) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    await userEvent.click(allow)
    expect(agentApi.decideAgentApproval).toHaveBeenCalledWith('approval_1', { decision: 'approved' })
  })

  it('places questions in the composer dock and keeps the original answer endpoint', async () => {
    setHook({ run: makeRun({ status: 'waiting_user' }), events: [askUserEvent()] })
    renderChatPanel()
    const submit = await screen.findByRole('button', { name: '提交回答' })
    expect(screen.getByRole('log')).not.toContainElement(submit)
    expect(submit.closest('[data-chat-interaction-dock]')).not.toBeNull()
    await userEvent.click(screen.getByRole('button', { name: '半身' }))
    await userEvent.click(submit)
    expect(agentApi.answerAgentRun).toHaveBeenCalledWith('run_1', {
      answers: [{ questionId: 'question_pose', value: '半身' }]
    })
  })
})
