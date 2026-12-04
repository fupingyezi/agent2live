// @vitest-environment jsdom
import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { AgentChat } from './AgentChat'

describe('AgentChat', () => {
  it('keeps unsent new conversation local and exposes history actions', () => {
    const onNew = vi.fn()
    const onSelect = vi.fn()
    render(
      <AgentChat
        title="图层助手"
        sessions={[
          {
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
            archivedAt: null
          }
        ]}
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
    fireEvent.click(screen.getByRole('button', { name: '新会话' }))
    expect(onNew).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '历史消息' }))
    fireEvent.click(screen.getByText('旧会话'))
    expect(onSelect).toHaveBeenCalledWith('ases_old')
  })
})
