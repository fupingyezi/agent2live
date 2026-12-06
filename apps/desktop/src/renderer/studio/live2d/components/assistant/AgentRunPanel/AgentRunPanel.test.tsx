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

describe('AgentRunPanel', () => {
  it('resumes the stream from the last durable sequence without losing received events', () => {
    setHook({
      status: 'reconnecting',
      events: [durableEvent(3, 'tool.call.started', { kind: 'tool.call.started', callId: 'call_1' })]
    })

    renderPanel()

    expect(screen.getByRole('status')).toHaveTextContent('正在从第 3 条事件继续重连')
    expect(screen.getByText(/#3 工具开始/).closest('details')).not.toBeNull()
  })

  it('keeps raw event names, tool invocations and hashes inside the collapsed run log', () => {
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

    expect(screen.getByText('正在准备工具调用')).toBeInTheDocument()
    expect(screen.queryByText('tool.call.requested')).not.toBeInTheDocument()
    expect(screen.queryByText('a'.repeat(64))).not.toBeInTheDocument()

    const toolDetail = screen.getByText('image.generate')
    const disclosure = toolDetail.closest('details')
    expect(screen.getByText('运行记录')).toBeInTheDocument()
    expect(disclosure).not.toBeNull()
    expect(disclosure).not.toHaveAttribute('open')
  })

  it('expands the run log to the last 12 events', async () => {
    const user = userEvent.setup()
    const events = Array.from({ length: 14 }, (_, index) =>
      durableEvent(index + 1, 'tool.call.started', { kind: 'tool.call.started', callId: `call_${index}` })
    )
    setHook({ events })

    renderPanel()

    const summary = screen.getByText('运行记录')
    const disclosure = summary.closest('details')
    expect(disclosure).not.toHaveAttribute('open')

    await user.click(summary)

    expect(disclosure).toHaveAttribute('open')
    const log = screen.getByRole('list', { name: '运行事件' })
    expect(within(log).getAllByRole('listitem')).toHaveLength(12)
    expect(within(log).queryByText(/#2 工具开始/)).not.toBeInTheDocument()
    expect(within(log).getByText(/#3 工具开始/)).toBeInTheDocument()
    expect(within(log).getByText(/#14 工具开始/)).toBeInTheDocument()
  })

  it('shows a determinate progress bar only when the runtime exposes a numeric value', () => {
    setHook({ events: [statusEvent(1, 'thinking', 42)] })

    renderPanel()

    const progress = screen.getByRole('progressbar', { name: '运行进度' })
    expect(progress).toHaveAttribute('aria-valuenow', '42')
    expect(screen.getByText('模型正在思考')).toBeInTheDocument()
  })

  it('does not invent a progress percentage when no numeric value is exposed', () => {
    setHook({ events: [statusEvent(1, 'thinking')] })

    renderPanel()

    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
    expect(screen.getByText('模型正在思考')).toBeInTheDocument()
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

    expect(screen.getByText('运行记录').closest('details')).not.toHaveAttribute('open')
    expect(screen.getByRole('button', { name: '批准' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '批准' }))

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

    expect(await screen.findByText('image.generate')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '批准' }))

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
    expect(screen.queryByRole('button', { name: '批准' })).not.toBeInTheDocument()
  })

  it('answers structured questions through the shared agent run endpoint', async () => {
    const user = userEvent.setup()
    setHook({ run: makeRun({ status: 'waiting_user' }), events: [askUserEvent()] })

    renderPanel()

    expect(screen.getByText('运行记录').closest('details')).not.toHaveAttribute('open')
    expect(screen.getByText('希望使用哪种身体范围？')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '提交回答' }))

    await waitFor(() => {
      expect(agentApi.answerAgentRun).toHaveBeenCalledWith('run_1', {
        answers: [{ questionId: 'question_pose', value: '全身' }]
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

  it('interrupts without applying a proposal and never exposes accept without a domain edit run', async () => {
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

    expect(screen.queryByRole('button', { name: '接受候选' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '中断' }))

    await waitFor(() => {
      expect(agentApi.interruptAgentRun).toHaveBeenCalledWith('run_1')
    })
    expect(screen.queryByRole('button', { name: '接受候选' })).not.toBeInTheDocument()
  })

  it('does not offer accept for a completed run without a preview-ready domain edit run', () => {
    setHook({ run: makeRun({ status: 'completed', finishedAt: '2026-11-27T08:02:00.000Z' }) })
    const onAccept = vi.fn()

    renderPanel({ editRun: null, onAcceptEditRun: onAccept })

    expect(screen.getByRole('status')).toHaveTextContent('已完成')
    expect(screen.queryByRole('button', { name: '接受候选' })).not.toBeInTheDocument()
    expect(onAccept).not.toHaveBeenCalled()
  })

  it('offers accept only when the linked domain edit run is preview-ready', async () => {
    const user = userEvent.setup()
    const onAccept = vi.fn()
    setHook({ run: makeRun({ status: 'completed', finishedAt: '2026-11-27T08:02:00.000Z' }) })

    renderPanel({ editRun: { id: 'edit_1', status: 'preview_ready' }, onAcceptEditRun: onAccept })

    await user.click(screen.getByRole('button', { name: '接受候选' }))

    expect(onAccept).toHaveBeenCalledWith('edit_1')
  })

  it('never enables accept for a stale edit run', async () => {
    const user = userEvent.setup()
    const onAccept = vi.fn()
    setHook({ run: makeRun({ status: 'completed', finishedAt: '2026-11-27T08:02:00.000Z' }) })

    renderPanel({ editRun: { id: 'edit_stale', status: 'stale' }, onAcceptEditRun: onAccept })

    expect(screen.getByText('基准已变化')).toBeInTheDocument()
    expect(screen.getByText(/重新生成/)).toBeInTheDocument()
    const accept = screen.getByRole('button', { name: '接受候选' })
    expect(accept).toBeDisabled()

    await user.click(accept)

    expect(onAccept).not.toHaveBeenCalled()
  })

  it('sends steering and resume requests through the shared run endpoints', async () => {
    const user = userEvent.setup()
    setHook({ run: makeRun({ status: 'waiting_user' }) })

    renderPanel()

    await user.type(screen.getByLabelText('引导指令'), '请保持背景透明')
    await user.click(screen.getByRole('button', { name: '发送引导' }))

    await waitFor(() => {
      expect(agentApi.steerAgentRun).toHaveBeenCalledWith('run_1', { text: '请保持背景透明' })
    })

    await user.click(screen.getByRole('button', { name: '恢复' }))

    await waitFor(() => {
      expect(agentApi.resumeAgentRun).toHaveBeenCalledWith('run_1')
    })
  })

  it('shows an operation failure in the global notification region', async () => {
    const user = userEvent.setup()
    agentApi.interruptAgentRun.mockRejectedValueOnce(new Error('中断失败'))
    setHook({ run: makeRun({ status: 'running' }) })
    renderPanel()

    await user.click(screen.getByRole('button', { name: '中断' }))

    const region = await screen.findByRole('region', { name: '通知' })
    expect(within(region).getByRole('alert')).toHaveTextContent('中断失败')
    expect(screen.getByTestId('agent-run-panel-run_1').querySelector('[role="alert"]')).toBeNull()
  })
})
