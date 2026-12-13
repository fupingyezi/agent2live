import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createLive2DMotionController,
  type Live2DMotionCapabilities,
  type Live2DMotionPlayer
} from '../motion'
import type { Live2DExperienceId } from '../experience'

const CAPABILITIES: Live2DMotionCapabilities = {
  motionGroups: ['Idle', 'Nod', 'Mouth', 'Wave'],
  expressions: []
}

function fakePlayer(options: { finishCurrent?: boolean } = {}): Live2DMotionPlayer & {
  played: Live2DExperienceId[]
} {
  const played: Live2DExperienceId[] = []
  return {
    played,
    playExperience(id) {
      played.push(id)
      if (options.finishCurrent === false) return new Promise<boolean>(() => undefined)
      return Promise.resolve(true)
    }
  }
}

describe('Live2DMotionController', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('rejects a newer idle request while a click is playing', async () => {
    const player = fakePlayer({ finishCurrent: false })
    const motion = createLive2DMotionController(player, CAPABILITIES)
    void motion.play('click')

    await expect(motion.play('idle')).resolves.toBe(false)
    expect(player.played).toEqual(['nod'])
    motion.destroy()
  })

  it('uses the model motion fallback for an intent and re-arms idle after completion', async () => {
    vi.useFakeTimers()
    const player = fakePlayer()
    const motion = createLive2DMotionController(player, CAPABILITIES, {
      idleMinMs: 100,
      idleMaxMs: 100,
      random: () => 0
    })

    await expect(motion.play('complete')).resolves.toBe(true)
    await vi.runAllTicks()
    await vi.advanceTimersByTimeAsync(100)

    expect(player.played).toEqual(['wave', 'idle'])
    motion.destroy()
  })

  it('applies the click cooldown without blocking idle requests', async () => {
    const player = fakePlayer()
    let now = 1_000
    const motion = createLive2DMotionController(player, CAPABILITIES, {
      cooldownMs: 800,
      now: () => now
    })

    await expect(motion.play('click')).resolves.toBe(true)
    await Promise.resolve()
    now += 100
    await expect(motion.play('click')).resolves.toBe(false)
    await expect(motion.play('idle')).resolves.toBe(true)

    expect(player.played).toEqual(['nod', 'idle'])
    motion.destroy()
  })

  it('falls back deterministically when the preferred click motion is absent', async () => {
    const player = fakePlayer()
    const motion = createLive2DMotionController(player, {
      motionGroups: ['Idle', 'Wave'],
      expressions: []
    })

    await expect(motion.play('click')).resolves.toBe(true)
    await Promise.resolve()

    expect(player.played).toEqual(['wave'])
    motion.destroy()
  })
})
