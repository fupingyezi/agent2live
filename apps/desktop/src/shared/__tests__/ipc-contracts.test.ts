import { describe, expect, it } from 'vitest'
import type { PetWindowFlip, PetWindowState } from '../ipc-contracts'

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends <Value>() => Value extends Right ? 1 : 2 ? true : false

describe('PetWindowState', () => {
  it('requires the flip layout on every window state', () => {
    const flippedRequired: Equal<PetWindowState['flipped'], PetWindowFlip> = true
    expect(flippedRequired).toBe(true)
  })
})
