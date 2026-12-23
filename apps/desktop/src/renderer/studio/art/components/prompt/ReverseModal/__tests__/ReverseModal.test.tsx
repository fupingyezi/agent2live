// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { AgentRunDto, AgentRunStreamItem, PromptWorkspaceDto } from '@studio/api'

const hookState = vi.hoisted(() => ({
  useAgentRun: vi.fn()
}))

vi.mock('@renderer/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@renderer/shared')>()),
  useAgentRun: hookState.useAgentRun
}))

const api = vi.hoisted(() => ({
  getPromptReverseResultByAgentRun: vi.fn(),
  requestPromptReverse: vi.fn()
}))

vi.mock('@studio/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@studio/api')>()),
  ...api
}))

import { ReverseModal } from '../ReverseModal'

afterEach(() => {
  cleanup()
})

beforeEach(() => {
  hookState.useAgentRun.mockReset()
  api.getPromptReverseResultByAgentRun.mockReset()
  api.requestPromptReverse.mockReset()
})

function makeRun(status: AgentRunDto['status'], errorCode: string | null = null): AgentRunDto {
  return {
    id: 'run_1',
    definitionId: 'artwork.prompt.reverse',
    definitionVersion: '1.0.0',
    scope: { kind: 'artProject', id: 'artp_1' },
    status,
    inputHash: 'a'.repeat(64),
    output: null,
    errorCode,
    createdAt: '2026-11-27T08:00:00.000Z',
    finishedAt: status === 'running' ? null : '2026-11-27T08:01:00.000Z'
  }
}

function statusEvent(phase: string, progress?: number): AgentRunStreamItem {
  return {
    kind: 'live',
    event: {
      runId: 'run_1',
      kind: 'status',
      payload: { kind: 'status', phase, ...(progress === undefined ? {} : { progress }) },
      emittedAt: 1
    }
  }
}

function setHook(input: {
  run: AgentRunDto
  events?: AgentRunStreamItem[]
  status?: 'idle' | 'connecting' | 'streaming' | 'reconnecting' | 'finished' | 'error'
}): void {
  hookState.useAgentRun.mockReturnValue({
    run: input.run,
    events: input.events ?? [],
    status: input.status ?? 'streaming',
    error: null
  })
}

const workspace = {
  artProjectId: 'artp_1',
  activeDraft: null,
  activePromptVersion: null,
  latestSubmission: null,
  versions: []
} as unknown as PromptWorkspaceDto

function renderModal() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ReverseModal
        open
        projectId="artp_1"
        workspace={workspace}
        providers={[]}
        providersLoading={false}
        providersError={null}
        dirty={false}
        draftRowVersion={1}
        initialJob={{ kind: 'reverse', runId: 'run_1' }}
        onClose={vi.fn()}
        onDraftUpdated={vi.fn()}
        onJobStarted={vi.fn()}
        onJobResolved={vi.fn()}
      />
    </QueryClientProvider>
  )
}

function reverseResult() {
  return {
    id: 'prv_1',
    agentRunId: 'run_1',
    artProjectId: 'artp_1',
    inputSubmissionId: 'pin_1',
    baseDraftId: 'pd_1',
    baseDraftRevision: 1,
    baseDraftRowVersion: 1,
    baseContentHash: 'a'.repeat(64),
    state: {
      schemaVersion: 'prompt-spec/2',
      fullPrompt: '反推正文',
      lockAll: false,
      sourceRequirements: [],
      materialRefs: [],
      blocks: [],
      negativeBlocks: [],
      constraints: { canvas: { width: 1024, height: 1792 }, background: 'transparent', aspect: 'portrait' }
    },
    contentHash: 'b'.repeat(64),
    status: 'ready',
    createdAt: '2026-11-27T08:01:00.000Z'
  }
}

describe('ReverseModal progress', () => {
  it('shows a reconnect hint with an indeterminate bar for phase-only events', () => {
    setHook({ run: makeRun('running'), events: [statusEvent('thinking')], status: 'reconnecting' })
    renderModal()

    expect(screen.getByText('连接中断，正在重连')).toBeVisible()
    const progress = screen.getByRole('progressbar', { name: '反推进度' })
    expect(progress).not.toHaveAttribute('aria-valuenow')
    expect(screen.getByText('running')).toBeVisible()
  })

  it('uses explicit numeric progress from shared run events', () => {
    setHook({ run: makeRun('running'), events: [statusEvent('thinking', 35)] })
    renderModal()

    const progress = screen.getByRole('progressbar', { name: '反推进度' })
    expect(progress).toHaveAttribute('aria-valuenow', '35')
  })

  it('shows completion progress with the reverse result', async () => {
    setHook({ run: makeRun('completed'), status: 'finished' })
    api.getPromptReverseResultByAgentRun.mockResolvedValue(reverseResult())
    renderModal()

    await waitFor(() => expect(screen.getByTestId('reverse-review')).toBeVisible())
    expect(screen.getByRole('progressbar', { name: '反推进度' })).toHaveAttribute('aria-valuenow', '100')
  })

  it('hides progress and shows the failure reason when the run fails', () => {
    setHook({ run: makeRun('failed', 'PROVIDER_UNAVAILABLE'), status: 'finished' })
    renderModal()

    expect(screen.getByText('反推失败：PROVIDER_UNAVAILABLE')).toBeVisible()
    expect(screen.queryByRole('progressbar', { name: '反推进度' })).not.toBeInTheDocument()
  })
})
