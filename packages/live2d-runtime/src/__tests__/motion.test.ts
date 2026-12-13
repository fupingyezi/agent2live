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

interface DeferredPlayer extends Live2DMotionPlayer {
  played: Live2DExperienceId[]
  finish(id: Live2DExperienceId, completed?: boolean): void
}

function deferredPlayer(): DeferredPlayer {
  const played: Live2DExperienceId[] = []
  const pending = new Map<Live2DExperienceId, Array<(completed: boolean) => void>>()
  return {
    played,
    playExperience(id) {
      played.push(id)
      return new Promise<boolean>((resolve) => {
        const resolvers = pending.get(id) ?? []
        resolvers.push(resolve)
        pending.set(id, resolvers)
      })
    },
    finish(id, completed = true) {
      const resolver = pending.get(id)?.shift()
      if (!resolver) throw new Error(`no pending ${id} experience`)
      resolver(completed)
    }
  }
}

describe('Live2DMotionController scheduling', () => {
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

  it('does not re-arm idle until the action reports actual completion', async () => {
    vi.useFakeTimers()
    const player = deferredPlayer()
    const motion = createLive2DMotionController(player, CAPABILITIES, {
      idleMinMs: 100,
      idleMaxMs: 100,
      random: () => 0
    })

    await expect(motion.play('complete')).resolves.toBe(true)
    await vi.advanceTimersByTimeAsync(200)
    expect(player.played).toEqual(['wave'])

    player.finish('wave')
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(100)

    expect(player.played).toEqual(['wave', 'idle'])
    motion.destroy()
  })

  it('ignores a stale action settlement after a newer action starts', async () => {
    const player = deferredPlayer()
    const motion = createLive2DMotionController(player, CAPABILITIES)

    await expect(motion.play('click')).resolves.toBe(true)
    await expect(motion.play('speaking')).resolves.toBe(true)
    expect(player.played).toEqual(['nod', 'mouth'])

    player.finish('nod')
    await Promise.resolve()
    await expect(motion.play('idle')).resolves.toBe(false)

    player.finish('mouth')
    await Promise.resolve()
    await expect(motion.play('idle')).resolves.toBe(true)
    motion.destroy()
  })
})

describe('Live2DMotionController fallback', () => {
  afterEach(() => {
    vi.useRealTimers()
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
