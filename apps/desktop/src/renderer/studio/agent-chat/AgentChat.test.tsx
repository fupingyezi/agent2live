// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import type { AgentSessionSummaryDto } from '@agent2live/contracts'
import { AgentChat } from './AgentChat'

function session(overrides: Partial<AgentSessionSummaryDto> = {}): AgentSessionSummaryDto {
  return {
    id: 'ases_old',
    surface: 'live2d.psd',
    scope: { kind: 'live2dDocument', id: 'doc_1' },
    title: '旧会话',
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

afterEach(() => {
  cleanup()
})

describe('AgentChat', () => {
  it('keeps unsent new conversation local and exposes history actions', () => {
    const onNew = vi.fn()
    const onSelect = vi.fn()
    render(
      <AgentChat
        title="图层助手"
        sessions={[session()]}
        currentSessionId={null}
        draft="还没发送"
        submitDisabled
        inputLabel="消息"
        placeholder="说明修改"
        submitLabel="发送"
        onDraftChange={vi.fn()}
        onNew={onNew}
        onSelect={onSelect}
        onSubmit={vi.fn()}
      >
        <span>本地新会话</span>
      </AgentChat>
    )

    expect(screen.getByText('本地新会话')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '新对话' }))
    expect(onNew).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '历史消息' }))
    expect(screen.getByText('新对话')).toBeInTheDocument()
    expect(screen.getByText('当前')).toBeInTheDocument()
    expect(screen.getByLabelText('有未发送草稿')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重命名 新对话' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('旧会话'))
    expect(onSelect).toHaveBeenCalledWith('ases_old')
  })

  it('closes history when starting a new conversation', () => {
    const onNew = vi.fn()
    render(
      <AgentChat
        title="图层助手"
        sessions={[session()]}
        currentSessionId="ases_old"
        draft=""
        submitDisabled
        inputLabel="消息"
        placeholder="说明修改"
        submitLabel="发送"
        onDraftChange={vi.fn()}
        onNew={onNew}
        onSelect={vi.fn()}
        onSubmit={vi.fn()}
      >
        <span>当前会话内容</span>
      </AgentChat>
    )

    fireEvent.click(screen.getByRole('button', { name: '历史消息' }))
    expect(screen.getByText('旧会话')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '新对话' }))
    expect(onNew).toHaveBeenCalledOnce()
    expect(screen.getByText('当前会话内容')).toBeInTheDocument()
  })

  it('renames and deletes sessions through host callbacks', async () => {
    const user = userEvent.setup()
    const onRenameSession = vi.fn()
    const onDeleteSession = vi.fn()
    render(
      <AgentChat
        title="图层助手"
        sessions={[session()]}
        currentSessionId="ases_old"
        draft=""
        submitDisabled
        inputLabel="消息"
        placeholder="说明修改"
        submitLabel="发送"
        onDraftChange={vi.fn()}
        onNew={vi.fn()}
        onSelect={vi.fn()}
        onSubmit={vi.fn()}
        onRenameSession={onRenameSession}
        onDeleteSession={onDeleteSession}
      >
        <span>当前会话内容</span>
      </AgentChat>
    )

    fireEvent.click(screen.getByRole('button', { name: '历史消息' }))
    await user.click(screen.getByRole('button', { name: '重命名 旧会话' }))
    const input = screen.getByRole('textbox', { name: '对话标题' })
    await user.clear(input)
    await user.type(input, '新标题{Enter}')
    expect(onRenameSession).toHaveBeenCalledWith('ases_old', '新标题')

    await user.click(screen.getByRole('button', { name: '删除 旧会话' }))
    expect(onDeleteSession).toHaveBeenCalledWith('ases_old')
  })

  it('renders the model slot inside the composer', () => {
    render(
      <AgentChat
        title="图层助手"
        sessions={[]}
        currentSessionId={null}
        draft=""
        submitDisabled={false}
        inputLabel="消息"
        placeholder="说明修改"
        submitLabel="发送"
        modelSelect={<button type="button">模型 A</button>}
        onDraftChange={vi.fn()}
        onNew={vi.fn()}
        onSelect={vi.fn()}
        onSubmit={vi.fn()}
      >
        <span>内容</span>
      </AgentChat>
    )

    expect(screen.getByRole('button', { name: '模型 A' })).toBeInTheDocument()
  })
})
