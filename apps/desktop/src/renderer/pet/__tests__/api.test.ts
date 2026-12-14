import { describe, expect, it, vi } from 'vitest'
import type { PetDto } from '@agent2live/contracts'
import { savePetWindow } from '../api'

const pet: PetDto = {
  id: 'pet_01J00000000000000000000000',
  name: '紫苑',
  characterId: 'chr_01J00000000000000000000000',
  avatarAssetId: null,
  activeModelId: 'mdl_01J00000000000000000000000',
  window: {
    x: 10,
    y: 20,
    displayId: 7,
    scale: 1.5,
    clickThrough: true
  },
  enabled: true,
  lastStartedAt: 1,
  rowVersion: 3,
  createdAt: 1,
  updatedAt: 2
}

describe('savePetWindow', () => {
  it('merges a moved position into the latest window settings', async () => {
    const getPet = vi.fn().mockResolvedValue(pet)
    const updatePet = vi.fn().mockResolvedValue({ ...pet, rowVersion: 4 })

    await savePetWindow(pet.id, { x: 110, y: 220 }, { getPet, updatePet })

    expect(updatePet).toHaveBeenCalledWith(
      pet.id,
      {
        window: {
          ...pet.window,
          x: 110,
          y: 220
        }
      },
      pet.rowVersion
    )
  })

  it('persists the display after a cross-screen move with negative coordinates', async () => {
    const getPet = vi.fn().mockResolvedValue(pet)
    const updatePet = vi.fn().mockResolvedValue({ ...pet, rowVersion: 4 })

    await savePetWindow(pet.id, { x: -1400, y: 220, displayId: 9 }, { getPet, updatePet })

    expect(updatePet).toHaveBeenCalledWith(
      pet.id,
      {
        window: {
          ...pet.window,
          x: -1400,
          y: 220,
          displayId: 9
        }
      },
      pet.rowVersion
    )
  })
})
