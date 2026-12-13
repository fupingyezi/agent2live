// @vitest-environment jsdom
import React from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  listPets: vi.fn(),
  patchPet: vi.fn()
}))

vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  ...api
}))

vi.mock('@studio/hooks', () => ({
  useAssetUrl: (assetId: string | null) => ({
    url: assetId === null ? null : `blob:${assetId}`,
    mediaType: 'image/png',
    isLoading: false,
    error: null
  })
}))

import { PetsPage } from '@studio/routes'
import { PetListItem } from '../components'
import type { PetDto } from '../api'

afterEach(() => {
  cleanup()
})

const disabledPet: PetDto = {
  id: 'pet_b',
  name: '白芷',
  characterId: 'chr_b',
  avatarAssetId: 'ast_b',
  activeModelId: 'mdl_b',
  window: { x: 120, y: 240, displayId: 1, scale: 1, clickThrough: false },
  enabled: false,
  lastStartedAt: '2026-12-12T10:20:00.000Z',
  rowVersion: 2,
  createdAt: '2026-12-10T08:00:00.000Z',
  updatedAt: '2026-12-12T10:20:00.000Z'
}

const enabledPet: PetDto = {
  ...disabledPet,
  id: 'pet_a',
  name: '紫苑',
  characterId: 'chr_a',
  avatarAssetId: 'ast_a',
  activeModelId: 'mdl_a',
  enabled: true,
  lastStartedAt: '2026-12-13T09:42:00.000Z'
}

function LocationProbe() {
  const location = useLocation()
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>
}

function renderPage(): void {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } }
  })
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/pets']}>
        <PetsPage />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

beforeEach(() => {
  api.listPets.mockReset().mockResolvedValue([disabledPet, enabledPet])
  api.patchPet.mockReset()
})

describe('pet list', () => {
  it('sorts the enabled pet first and opens settings from the row link', async () => {
    const user = userEvent.setup()
    renderPage()

    const rows = await screen.findAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent('紫苑')
    expect(rows[0]).toHaveTextContent('已启用')
    expect(rows[1]).toHaveTextContent('白芷')

    await user.click(screen.getByRole('link', { name: '打开 紫苑 设置' }))
    expect(screen.getByTestId('location')).toHaveTextContent('/pets/pet_a')
  })

  it('keeps the inline enable action separate from row navigation', async () => {
    const user = userEvent.setup()
    const onEnable = vi.fn()
    render(
      <MemoryRouter initialEntries={['/pets']}>
        <ul>
          <PetListItem pet={disabledPet} onEnable={onEnable} />
        </ul>
        <LocationProbe />
      </MemoryRouter>
    )

    await user.click(screen.getByRole('button', { name: '启用 白芷' }))

    expect(onEnable).toHaveBeenCalledWith(disabledPet)
    expect(screen.getByTestId('location')).toHaveTextContent('/pets')
  })

  it('offers both creation paths from the empty state', async () => {
    const user = userEvent.setup()
    api.listPets.mockResolvedValue([])
    renderPage()

    await waitFor(() => expect(screen.getByText('还没有桌宠')).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: '从 Live2D 模型创建' }))
    expect(screen.getByTestId('location')).toHaveTextContent('/pets?create=live2d')
  })
})
