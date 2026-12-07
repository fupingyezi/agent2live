// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NotificationProvider } from '@agent2live/ui-kit'
import type { AgentRunDto } from '../../../api/types'
import type { AgentRunStreamItem } from '@studio/api'

const hookState = vi.hoisted(() => ({
  useAgentRun: vi.fn()
}))

vi.mock('../../../agents/useAgentRun', () => ({ useAgentRun: hookState.useAgentRun }))

const agentApi = vi.hoisted(() => ({
  interruptAgentRun: vi.fn(),
  resumeAgentRun: vi.fn(),
  steerAgentRun: vi.fn(),
  answerAgentRun: vi.fn(),
  decideAgentApproval: vi.fn()
}))

vi.mock('../../../api/mutations', () => agentApi)

const queryApi = vi.hoisted(() => ({
  getPendingAgentApproval: vi.fn()
}))

vi.mock('../../../api/queries', () => queryApi)

import { AgentRunPanel } from './AgentRunPanel'

afterEach(() => {
  cleanup()
})

beforeEach(() => {
  hookState.useAgentRun.mockReset()
  agentApi.interruptAgentRun.mockReset().mockResolvedValue(undefined)
  agentApi.resumeAgentRun.mockReset().mockResolvedValue({ runId: 'run_1' })
  agentApi.steerAgentRun.mockReset().mockResolvedValue(undefined)
  agentApi.answerAgentRun.mockReset().mockResolvedValue(undefined)
  agentApi.decideAgentApproval.mockReset().mockResolvedValue({ proofId: 'proof_1' })
  queryApi.getPendingAgentApproval.mockReset().mockResolvedValue(null)
})

function makeRun(overrides: Partial<AgentRunDto> = {}): AgentRunDto {
  return {
    id: 'run_1',
    definitionId: 'live2d.preparation.audit.model',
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
      schemaVersion: 'agent-chunk/1',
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

async function expandTrace(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByRole('button', { name: '展开运行详情' }))
}

describe('AgentRunPanel', () => {
  it('keeps the run on one line until the trace is expanded', async () => {
    const user = userEvent.setup()
    setHook({ events: [statusEvent(1, 'thinking')] })

    renderPanel()

    const panel = screen.getByTestId('agent-run-panel-run_1')
    expect(within(panel).getByText('模型回复')).toBeInTheDocument()
    expect(within(panel).queryByRole('list')).not.toBeInTheDocument()
    expect(within(panel).queryByText('状态')).not.toBeInTheDocument()

    await expandTrace(user)

    const steps = within(panel).getByRole('list')
    expect(within(steps).getByText('模型回复')).toBeInTheDocument()
  })

  it('resumes the stream from the last durable sequence without losing received events', async () => {
    const user = userEvent.setup()
    setHook({
      status: 'reconnecting',
      events: [durableEvent(3, 'tool.call.started', { kind: 'tool.call.started', callId: 'call_1' })]
    })

    renderPanel()

    expect(screen.getByRole('status')).toHaveTextContent('连接中断，正在重连')

    await expandTrace(user)
    await user.click(screen.getByRole('button', { name: '运行记录' }))

    const log = screen.getByRole('list', { name: '运行事件' })
    expect(within(log).getByText(/#3 工具执行/)).toBeInTheDocument()
  })

  it('keeps raw event names, tool invocations and hashes inside the run log', async () => {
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

    expect(screen.getByText('生成图片')).toBeInTheDocument()
    expect(screen.queryByText('image.generate')).not.toBeInTheDocument()
    expect(screen.queryByText('tool.call.requested')).not.toBeInTheDocument()
    expect(screen.queryByText('a'.repeat(64))).not.toBeInTheDocument()

    await expandTrace(user)

    expect(screen.queryByText('image.generate')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '运行记录' }))

    const log = screen.getByRole('list', { name: '运行事件' })
    expect(within(log).getByText('image.generate')).toBeInTheDocument()
  })

  it('lists the last 12 events in the run log and counts the hidden steps', async () => {
    const user = userEvent.setup()
    const events = Array.from({ length: 14 }, (_, index) =>
      durableEvent(index + 1, 'tool.call.started', { kind: 'tool.call.started', callId: `call_${index}` })
    )
    setHook({ events })

    renderPanel()

    expect(screen.queryByRole('list')).not.toBeInTheDocument()

    await expandTrace(user)

    const steps = screen.getByRole('list')
    expect(within(steps).getAllByRole('listitem')).toHaveLength(3)
    expect(screen.getByText('其余 11 步')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '运行记录' }))

    const log = screen.getByRole('list', { name: '运行事件' })
    expect(within(log).getAllByRole('listitem')).toHaveLength(12)
    expect(within(log).queryByText(/#2 工具执行/)).not.toBeInTheDocument()
    expect(within(log).getByText(/#3 工具执行/)).toBeInTheDocument()
    expect(within(log).getByText(/#14 工具执行/)).toBeInTheDocument()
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
    expect(within(steps).getByText('模型回复')).toBeInTheDocument()
  })

  it('does not invent a progress percentage when no numeric value is exposed', async () => {
    const user = userEvent.setup()
    setHook({ events: [statusEvent(1, 'thinking')] })

    renderPanel()

    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
    expect(screen.getByText('模型回复')).toBeInTheDocument()

    await expandTrace(user)

    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
  })

  it('renders one step for many streamed deltas and shows their sanitized content', async () => {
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

    const steps = screen.getByRole('list')
    expect(within(steps).getAllByRole('listitem')).toHaveLength(1)
    expect(within(steps).queryByText('输出文本')).not.toBeInTheDocument()
    expect(screen.queryByText(/其余 \d+ 步/)).not.toBeInTheDocument()

    await user.click(within(steps).getByText('查看内容'))
    const content = within(steps).getByText(/片段0/)
    expect(content).toBeInTheDocument()
    expect(content).toHaveTextContent('[url]')
    expect(content).not.toHaveTextContent('example.com')

    await user.click(screen.getByRole('button', { name: '运行记录' }))
    const log = screen.getByRole('list', { name: '运行事件' })
    expect(within(log).queryByText(/输出文本/)).not.toBeInTheDocument()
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
      requiresProof: false,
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

  it('stops the run without applying a proposal and never exposes accept without a domain edit run', async () => {
    const user = userEvent.setup()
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
    await user.click(screen.getByRole('button', { name: '停止' }))

    await waitFor(() => {
      expect(agentApi.interruptAgentRun).toHaveBeenCalledWith('run_1')
    })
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

  it('sends steering and resume requests through the shared run endpoints', async () => {
    const user = userEvent.setup()
    setHook({ run: makeRun({ status: 'waiting_user' }) })

    renderPanel()

    await expandTrace(user)

    await user.type(screen.getByLabelText('引导指令'), '请保持背景透明')
    await user.click(screen.getByRole('button', { name: '发送引导' }))

    await waitFor(() => {
      expect(agentApi.steerAgentRun).toHaveBeenCalledWith('run_1', { text: '请保持背景透明' })
    })

    await user.click(screen.getByRole('button', { name: '继续这一任务' }))

    await waitFor(() => {
      expect(agentApi.resumeAgentRun).toHaveBeenCalledWith('run_1')
    })
  })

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
    expect(screen.getByText('已保存的部分会保留。')).toBeInTheDocument()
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

  it('shows an operation failure in the global notification region', async () => {
    const user = userEvent.setup()
    agentApi.interruptAgentRun.mockRejectedValueOnce(new Error('中断失败'))
    setHook({ run: makeRun({ status: 'running' }) })
    renderPanel()

    await user.click(screen.getByRole('button', { name: '停止' }))

    const region = await screen.findByRole('region', { name: '通知' })
    expect(within(region).getByRole('alert')).toHaveTextContent('中断失败')
    expect(screen.getByTestId('agent-run-panel-run_1').querySelector('[role="alert"]')).toBeNull()
  })
})
