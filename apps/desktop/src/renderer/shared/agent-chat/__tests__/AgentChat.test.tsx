// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import type { AgentSessionSummaryDto } from '@agent2live/contracts'
import { AgentChat } from '../components'

function session(overrides: Partial<AgentSessionSummaryDto> = {}): AgentSessionSummaryDto {
  return {
    id: 'ases_old',
    entrypoint: 'live2d.psd',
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
    fireEvent.click(screen.getByRole('button', { name: '历史' }))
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

    fireEvent.click(screen.getByRole('button', { name: '历史' }))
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

    fireEvent.click(screen.getByRole('button', { name: '历史' }))
    await user.click(screen.getByRole('button', { name: '重命名 旧会话' }))
    const input = screen.getByRole('textbox', { name: '对话标题' })
    await user.clear(input)
    await user.type(input, '新标题{Enter}')
    expect(onRenameSession).toHaveBeenCalledWith('ases_old', '新标题')

    await user.click(screen.getByRole('button', { name: '删除 旧会话' }))
    const confirm = await screen.findByRole('dialog', { name: '删除对话？' })
    await user.click(within(confirm).getByRole('button', { name: '删除' }))
    expect(onDeleteSession).toHaveBeenCalledWith('ases_old')
  })

  it('keeps dock content above the composer instead of the thread', () => {
    render(
      <AgentChat
        title="图层助手"
        sessions={[]}
        currentSessionId={null}
        draft=""
        submitDisabled
        inputLabel="消息"
        placeholder="说明修改"
        submitLabel="发送"
        dock={<span>需要许可</span>}
        onDraftChange={vi.fn()}
        onNew={vi.fn()}
        onSelect={vi.fn()}
        onSubmit={vi.fn()}
      >
        <span>内容</span>
      </AgentChat>
    )

    const notice = screen.getByText('需要许可')
    expect(notice.closest('[data-chat-dock]')).not.toBeNull()
    expect(notice.closest('[role="log"]')).toBeNull()
  })

  it('uses the submit position for stop only while the steering composer is empty', () => {
    const onStop = vi.fn()
    const { rerender } = render(
      <AgentChat
        title="图层助手"
        sessions={[]}
        currentSessionId={null}
        draft=""
        submitDisabled={false}
        inputLabel="消息"
        placeholder="说明修改"
        submitLabel="发送"
        steer={{ enabled: true, onSend: vi.fn(), onStop }}
        onDraftChange={vi.fn()}
        onNew={vi.fn()}
        onSelect={vi.fn()}
        onSubmit={vi.fn()}
      >
        <span>运行中</span>
      </AgentChat>
    )

    expect(screen.getByRole('button', { name: '停止' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '发送' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '停止' }))
    expect(onStop).toHaveBeenCalledOnce()

    rerender(
      <AgentChat
        title="图层助手"
        sessions={[]}
        currentSessionId={null}
        draft="继续调整"
        submitDisabled={false}
        inputLabel="消息"
        placeholder="说明修改"
        submitLabel="发送"
        steer={{ enabled: true, onSend: vi.fn(), onStop }}
        onDraftChange={vi.fn()}
        onNew={vi.fn()}
        onSelect={vi.fn()}
        onSubmit={vi.fn()}
      >
        <span>运行中</span>
      </AgentChat>
    )

    expect(screen.getByRole('button', { name: '发送' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument()
  })

  it('stages a typed steer above the composer before invoking the steer action', async () => {
    const user = userEvent.setup()
    const onSend = vi.fn().mockResolvedValue(true)
    const onStop = vi.fn()
    const onDraftChange = vi.fn()
    const onSubmit = vi.fn()
    const { rerender } = render(
      <AgentChat
        title="图层助手"
        sessions={[]}
        currentSessionId={null}
        draft="把发梢的透明度降低"
        submitDisabled={false}
        inputLabel="消息"
        placeholder="说明修改"
        submitLabel="发送"
        steer={{ enabled: true, onSend, onStop }}
        onDraftChange={onDraftChange}
        onNew={vi.fn()}
        onSelect={vi.fn()}
        onSubmit={onSubmit}
      >
        <span>运行中</span>
      </AgentChat>
    )

    expect(document.querySelector('[data-chat-dock]')).toBeNull()
    await user.click(screen.getByRole('button', { name: '发送' }))

    expect(onDraftChange).toHaveBeenCalledWith('')
    expect(onSend).not.toHaveBeenCalled()
    expect(onSubmit).not.toHaveBeenCalled()

    rerender(
      <AgentChat
        title="图层助手"
        sessions={[]}
        currentSessionId={null}
        draft=""
        submitDisabled={false}
        inputLabel="消息"
        placeholder="说明修改"
        submitLabel="发送"
        steer={{ enabled: true, onSend, onStop }}
        onDraftChange={onDraftChange}
        onNew={vi.fn()}
        onSelect={vi.fn()}
        onSubmit={onSubmit}
      >
        <span>运行中</span>
      </AgentChat>
    )

    const dock = document.querySelector('[data-chat-dock]')
    expect(dock).not.toBeNull()
    const banner = within(dock as HTMLElement)
      .getByText('把发梢的透明度降低')
      .closest('[data-banner]')
    expect(banner).not.toBeNull()
    expect(screen.getByRole('button', { name: '停止' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '发送引导' }))

    expect(onSend).toHaveBeenCalledWith('把发梢的透明度降低')
    expect(onSubmit).not.toHaveBeenCalled()
    await waitFor(() => {
      expect(document.querySelector('[data-chat-dock]')).toBeNull()
    })
  })

  it('groups history into today, yesterday and earlier', () => {
    const now = Date.now()
    render(
      <AgentChat
        title="图层助手"
        sessions={[
          session({ id: 'ases_today', title: '今天的对话', updatedAt: now - 60_000 }),
          session({ id: 'ases_yesterday', title: '昨天的对话', updatedAt: now - 24 * 60 * 60 * 1000 }),
          session({ id: 'ases_earlier', title: '更早的对话', updatedAt: now - 10 * 24 * 60 * 60 * 1000 })
        ]}
        currentSessionId="ases_today"
        draft=""
        submitDisabled
        inputLabel="消息"
        placeholder="说明修改"
        submitLabel="发送"
        onDraftChange={vi.fn()}
        onNew={vi.fn()}
        onSelect={vi.fn()}
        onSubmit={vi.fn()}
      >
        <span>内容</span>
      </AgentChat>
    )

    fireEvent.click(screen.getByRole('button', { name: '历史' }))
    expect(screen.getByText('今天')).toBeInTheDocument()
    expect(screen.getByText('昨天')).toBeInTheDocument()
    expect(screen.getByText('更早')).toBeInTheDocument()
    expect(screen.getByText('共 3 条')).toBeInTheDocument()
  })

  it('shows the latest twenty conversations and expands the rest on demand', () => {
    const now = Date.now()
    const sessions = Array.from({ length: 25 }, (_, index) =>
      session({
        id: `ases_${String(index)}`,
        title: `对话 ${String(index)}`,
        updatedAt: now - index * 60_000
      })
    )
    render(
      <AgentChat
        title="图层助手"
        sessions={sessions}
        currentSessionId="ases_0"
        draft=""
        submitDisabled
        inputLabel="消息"
        placeholder="说明修改"
        submitLabel="发送"
        onDraftChange={vi.fn()}
        onNew={vi.fn()}
        onSelect={vi.fn()}
        onSubmit={vi.fn()}
      >
        <span>内容</span>
      </AgentChat>
    )

    fireEvent.click(screen.getByRole('button', { name: '历史' }))
    expect(document.querySelectorAll('[data-chat-history-row]')).toHaveLength(20)
    fireEvent.click(screen.getByRole('button', { name: /查看全部历史/ }))
    expect(document.querySelectorAll('[data-chat-history-row]')).toHaveLength(25)
  })

  it('renames the current conversation from the more menu', async () => {
    const user = userEvent.setup()
    const onRenameSession = vi.fn()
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
      >
        <span>内容</span>
      </AgentChat>
    )

    await user.click(screen.getByRole('button', { name: '更多' }))
    await user.click(await screen.findByRole('menuitem', { name: '重命名' }))
    const dialog = await screen.findByRole('dialog', { name: '重命名对话' })
    const input = within(dialog).getByRole('textbox', { name: '对话标题' })
    await user.clear(input)
    await user.type(input, '新标题')
    await user.click(within(dialog).getByRole('button', { name: '保存' }))
    expect(onRenameSession).toHaveBeenCalledWith('ases_old', '新标题')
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

  it('keeps the input editable while the submit button is disabled', async () => {
    const user = userEvent.setup()
    const onDraftChange = vi.fn()
    render(
      <AgentChat
        title="图层助手"
        sessions={[]}
        currentSessionId={null}
        draft=""
        submitDisabled
        inputLabel="消息"
        placeholder="说明修改"
        submitLabel="发送"
        onDraftChange={onDraftChange}
        onNew={vi.fn()}
        onSelect={vi.fn()}
        onSubmit={vi.fn()}
      >
        <span>内容</span>
      </AgentChat>
    )

    const input = screen.getByRole('textbox', { name: '消息' })
    expect(input).toBeEnabled()
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled()

    await user.click(input)
    await user.keyboard('你好')
    expect(onDraftChange).toHaveBeenCalled()
  })
})
