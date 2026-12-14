// @vitest-environment jsdom
import React, { type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { PetChatPage } from '../PetChatPage'

const pets = vi.hoisted(() => ({ usePetChat: vi.fn() }))

vi.mock('@studio/pets', () => ({ usePetChat: pets.usePetChat }))

const shared = vi.hoisted(() => ({
  AgentChat: vi.fn(),
  AgentModelSelect: vi.fn(),
  MessageActions: vi.fn(),
  agentMessageDisplays: vi.fn(),
  connectionDisplayName: vi.fn(),
  sanitizeAgentContent: vi.fn()
}))

vi.mock('@renderer/shared', async (importOriginal) => {
  const react = await import('react')
  const original = await importOriginal<typeof import('@renderer/shared')>()
  shared.AgentChat.mockImplementation(({ children, title }: { children?: ReactNode; title: string }) =>
    react.createElement('section', { 'data-testid': 'agent-chat', 'data-title': title }, children)
  )
  shared.AgentModelSelect.mockImplementation(() => null)
  shared.MessageActions.mockImplementation(() => null)
  shared.agentMessageDisplays.mockReturnValue([])
  shared.connectionDisplayName.mockReturnValue('模型')
  shared.sanitizeAgentContent.mockImplementation((text: string) => text)
  return { ...original, ...shared }
})

vi.mock('@studio/agent-run', () => ({ projectRunLedger: vi.fn(() => []) }))

function LocationProbe(): React.ReactElement {
  const location = useLocation()
  return <span data-testid="location">{location.pathname}</span>
}

function makeState() {
  return {
    petQuery: { isPending: false, isError: false, error: null, refetch: vi.fn() },
    pet: { id: 'pet_1', name: '白芷' },
    personaName: '白芷人格',
    chat: {
      sessions: [],
      currentSessionId: null,
      draft: '你好',
      setDraft: vi.fn(),
      startNewSession: vi.fn(),
      selectSession: vi.fn(),
      commitSend: vi.fn(),
      refresh: vi.fn(),
      renameSession: vi.fn(),
      archiveSession: vi.fn(),
      providers: [],
      model: null,
      setModel: vi.fn(),
      messages: []
    },
    send: vi.fn(),
    busy: false,
    error: null,
    run: { events: [], status: 'idle', run: undefined, error: null }
  }
}

function renderPage(): void {
  render(
    <MemoryRouter initialEntries={['/pets/pet_1/chat']}>
      <Routes>
        <Route path="/pets/:id/chat" element={<PetChatPage />} />
        <Route path="*" element={null} />
      </Routes>
      <LocationProbe />
    </MemoryRouter>
  )
}

beforeEach(() => {
  pets.usePetChat.mockReset().mockImplementation(makeState)
})

afterEach(() => {
  cleanup()
})

describe('PetChatPage', () => {
  it('uses the pet id as the chat scope and returns to settings', () => {
    renderPage()

    expect(pets.usePetChat).toHaveBeenCalledWith('pet_1')
    expect(screen.getByText('白芷人格')).toBeVisible()
    expect(screen.getByTestId('agent-chat')).toHaveAttribute('data-title', '聊天记录')
    fireEvent.click(screen.getByLabelText('返回桌宠设置'))
    expect(screen.getByTestId('location')).toHaveTextContent('/pets/pet_1')
  })
})
