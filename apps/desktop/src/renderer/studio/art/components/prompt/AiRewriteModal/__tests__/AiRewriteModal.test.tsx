// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { AgentRunDto, AgentRunStreamItem, PromptWorkspaceDto, ProviderConnectionDto } from '@studio/api'

const hookState = vi.hoisted(() => ({
  useAgentRun: vi.fn()
}))

vi.mock('@renderer/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@renderer/shared')>()),
  useAgentRun: hookState.useAgentRun
}))

const api = vi.hoisted(() => ({
  getPromptSuggestionByAgentRun: vi.fn(),
  requestPromptSuggestionFromDraft: vi.fn(),
  requestPromptSuggestionFromVersion: vi.fn(),
  acceptPromptSuggestion: vi.fn(),
  rejectPromptSuggestion: vi.fn()
}))

vi.mock('@studio/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@studio/api')>()),
  ...api
}))

import { AiRewriteModal } from '../AiRewriteModal'

afterEach(() => {
  cleanup()
})

beforeEach(() => {
  hookState.useAgentRun.mockReset()
  api.getPromptSuggestionByAgentRun.mockReset()
  api.requestPromptSuggestionFromDraft.mockReset()
  api.requestPromptSuggestionFromVersion.mockReset()
  api.acceptPromptSuggestion.mockReset()
  api.rejectPromptSuggestion.mockReset()
})

function makeRun(status: AgentRunDto['status'], errorCode: string | null = null): AgentRunDto {
  return {
    id: 'run_1',
    definitionId: 'artwork.prompt.suggestion',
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

const provider = {
  id: 'conn_1',
  label: 'Mock',
  kind: 'chat',
  adapter: 'mock',
  baseUrl: null,
  presetId: null,
  defaultModelId: 'mock-chat',
  enabled: true,
  models: [
    {
      id: 'mock-chat',
      name: null,
      kind: 'chat',
      adapter: 'mock',
      capabilities: {
        schemaVersion: 'provider-capabilities/1',
        chat: { maxImages: 8, maxPromptChars: 20_000, supportsVision: true }
      }
    }
  ],
  modelsRefreshedAt: null,
  hasSecret: true,
  createdAt: '2026-11-27T08:00:00.000Z',
  updatedAt: '2026-11-27T08:00:00.000Z',
  rowVersion: 1
} as unknown as ProviderConnectionDto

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
      <AiRewriteModal
        open
        projectId="artp_1"
        workspace={workspace}
        spec={null}
        draftRowVersion={1}
        providers={[provider]}
        providersLoading={false}
        providersError={null}
        initialIntent="发色偏冷"
        autoStart={false}
        initialJob={{ kind: 'suggest', runId: 'run_1' }}
        onPrepare={vi.fn().mockResolvedValue(undefined)}
        onClose={vi.fn()}
        onDraftUpdated={vi.fn()}
        onJobStarted={vi.fn()}
        onJobResolved={vi.fn()}
      />
    </QueryClientProvider>
  )
}

function suggestion() {
  return {
    id: 'psg_1',
    artProjectId: 'artp_1',
    agentRunId: 'run_1',
    baseKind: 'prompt_draft',
    baseVersionId: null,
    baseDraftId: 'pd_1',
    baseDraftRevision: 1,
    baseDraftRowVersion: 1,
    baseContentHash: 'a'.repeat(64),
    operations: [],
    warnings: [],
    intent: '发色偏冷',
    status: 'proposed',
    acceptedDraftId: null,
    acceptedDraftRevision: null,
    createdAt: '2026-11-27T08:01:00.000Z',
    resolvedAt: null
  }
}

function stepStates(container: HTMLElement): Array<string | null> {
  return [...container.querySelectorAll('ol li')].map((item) => item.getAttribute('data-state'))
}

describe('AiRewriteModal progress', () => {
  it('derives steps and reconnect hint from shared run events without inventing percentages', () => {
    setHook({ run: makeRun('running'), events: [statusEvent('thinking')], status: 'reconnecting' })
    renderModal()

    expect(screen.getByTestId('wb3-ai-progress')).toBeVisible()
    expect(screen.getByText('连接中断，正在重连')).toBeVisible()
    const progress = screen.getByRole('progressbar', { name: 'AI 改写进度' })
    expect(progress).not.toHaveAttribute('aria-valuenow')
    expect(stepStates(document.body)).toEqual(['done', 'done', 'active'])
  })

  it('uses explicit numeric progress from shared run events', () => {
    setHook({ run: makeRun('running'), events: [statusEvent('thinking', 64)] })
    renderModal()

    expect(screen.getByText('64%')).toBeVisible()
    expect(screen.getByRole('progressbar', { name: 'AI 改写进度' })).toHaveAttribute('aria-valuenow', '64')
  })

  it('shows the failure notice and hides progress when the run fails', () => {
    setHook({ run: makeRun('failed', 'PROVIDER_UNAVAILABLE'), status: 'finished' })
    renderModal()

    expect(screen.getByText(/模型这次没有返回：PROVIDER_UNAVAILABLE/)).toBeVisible()
    expect(screen.queryByTestId('wb3-ai-progress')).not.toBeInTheDocument()
  })

  it('replaces progress with the suggestion when the run completes', async () => {
    setHook({ run: makeRun('completed'), status: 'finished' })
    api.getPromptSuggestionByAgentRun.mockResolvedValue(suggestion())
    renderModal()

    await waitFor(() => expect(screen.getByTestId('wb3-ai-suggestions')).toBeVisible())
    expect(screen.queryByTestId('wb3-ai-progress')).not.toBeInTheDocument()
    expect(screen.getByText('没有可应用的改动')).toBeVisible()
  })
})
