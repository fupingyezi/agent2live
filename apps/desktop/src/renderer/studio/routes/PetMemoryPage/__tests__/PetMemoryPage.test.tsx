// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { PetMemoryPage } from '../PetMemoryPage'

const pets = vi.hoisted(() => ({ usePetMemory: vi.fn() }))

vi.mock('@studio/pets', () => ({ usePetMemory: pets.usePetMemory }))

function LocationProbe(): React.ReactElement {
  const location = useLocation()
  return <span data-testid="location">{location.pathname}</span>
}

function makeState() {
  return {
    petQuery: { isPending: false, isError: false, error: null, refetch: vi.fn() },
    pet: { id: 'pet_1', name: '白芷' },
    filter: { cursor: null },
    setFilter: vi.fn(),
    listQuery: { isPending: false, isError: false, error: null, refetch: vi.fn() },
    items: [
      {
        id: 'pmem_1',
        spaceId: 'msp_1',
        kind: 'preference',
        content: '用户偏好简洁回答',
        sourceKind: 'chat',
        sourceRef: 'msg_1',
        status: 'pending',
        importance: 3,
        confidence: null,
        supersedesId: null,
        expiresAt: null,
        tombstonedAt: null,
        createdAt: '2026-12-14T10:00:00.000Z',
        updatedAt: '2026-12-14T10:00:00.000Z',
        rowVersion: 1
      }
    ],
    nextCursor: null,
    patch: { mutate: vi.fn(), isPending: false, error: null },
    remove: { mutate: vi.fn(), isPending: false, error: null },
    busy: false,
    error: null
  }
}

function renderPage(): void {
  render(
    <MemoryRouter initialEntries={['/pets/pet_1/memory']}>
      <Routes>
        <Route path="/pets/:id/memory" element={<PetMemoryPage />} />
        <Route path="*" element={null} />
      </Routes>
      <LocationProbe />
    </MemoryRouter>
  )
}

beforeEach(() => {
  pets.usePetMemory.mockReset().mockImplementation(makeState)
})

afterEach(() => {
  cleanup()
})

describe('PetMemoryPage', () => {
  it('loads memories for the route pet and applies row actions', () => {
    renderPage()

    expect(pets.usePetMemory).toHaveBeenCalledWith('pet_1')
    expect(screen.getByText('记忆 / 白芷')).toBeVisible()
    expect(screen.getByTestId('pet-memory-row')).toHaveTextContent('用户偏好简洁回答')

    fireEvent.click(screen.getByRole('button', { name: '固定' }))
    const state = pets.usePetMemory.mock.results[0]?.value as ReturnType<typeof makeState>
    expect(state.patch.mutate).toHaveBeenCalledWith({
      memoryId: 'pmem_1',
      input: { importance: 5 },
      rowVersion: 1
    })

    fireEvent.click(screen.getByLabelText('返回桌宠设置'))
    expect(screen.getByTestId('location')).toHaveTextContent('/pets/pet_1')
  })
})

it('compares a proposed correction with its source and offers versioned confirmation or rejection', () => {
  const state = makeState()
  Object.assign(state.items[0]!, { supersedesId: 'pmem_old', previousContent: '用户偏好详细回答' })
  pets.usePetMemory.mockReturnValue(state)
  renderPage()
  const row = screen.getByTestId('pet-memory-row')
  expect(row).toHaveTextContent('用户偏好详细回答')
  expect(row).toHaveTextContent('用户偏好简洁回答')
  expect(row).toHaveTextContent('msg_1')
  fireEvent.click(screen.getByRole('button', { name: '确认替换' }))
  expect(state.patch.mutate).toHaveBeenCalledWith({
    memoryId: 'pmem_1',
    rowVersion: 1,
    input: { status: 'active' }
  })
  fireEvent.click(screen.getByRole('button', { name: '拒绝' }))
  expect(state.remove.mutate).toHaveBeenCalledWith({ memoryId: 'pmem_1', rowVersion: 1 })
})
