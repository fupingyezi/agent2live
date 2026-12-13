import { live2DExperienceAction, type Live2DExperienceId } from './experience'

export type Live2DMotionIntent = 'idle' | 'click' | 'thinking' | 'speaking' | 'complete'

export interface Live2DMotionCapabilities {
  motionGroups: readonly string[]
  expressions: readonly string[]
}

export interface Live2DMotionPlayer {
  playExperience(id: Live2DExperienceId): Promise<boolean>
}

export interface Live2DMotionControllerOptions {
  idleMinMs?: number
  idleMaxMs?: number
  idleRetryMs?: number
  cooldownMs?: number
  now?: () => number
  random?: () => number
}

export interface Live2DMotionController {
  play(intent: Live2DMotionIntent): Promise<boolean>
  notifyInteraction(): void
  destroy(): void
}

export const MOTION_IDLE_PRIORITY = 1
export const MOTION_CLICK_PRIORITY = 2
export const MOTION_FORCE_PRIORITY = 3

const EXPERIENCE_BY_INTENT: Record<Live2DMotionIntent, readonly Live2DExperienceId[]> = {
  idle: ['idle'],
  click: ['nod', 'wave', 'idle'],
  thinking: ['expression', 'idle'],
  speaking: ['mouth', 'idle'],
  complete: ['wave', 'nod', 'idle']
}

const PRIORITY_BY_INTENT: Record<Live2DMotionIntent, number> = {
  idle: MOTION_IDLE_PRIORITY,
  click: MOTION_CLICK_PRIORITY,
  thinking: MOTION_FORCE_PRIORITY,
  speaking: MOTION_FORCE_PRIORITY,
  complete: MOTION_FORCE_PRIORITY
}

class DefaultLive2DMotionController implements Live2DMotionController {
  private readonly player: Live2DMotionPlayer

  private readonly capabilities: Live2DMotionCapabilities

  private readonly idleMinMs: number

  private readonly idleMaxMs: number

  private readonly idleRetryMs: number

  private readonly cooldownMs: number

  private readonly now: () => number

  private readonly random: () => number

  private readonly lastPlayedAt = new Map<Live2DMotionIntent, number>()

  private disposed = false

  private currentPriority = 0

  private generation = 0

  private idleTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    player: Live2DMotionPlayer,
    capabilities: Live2DMotionCapabilities,
    options: Live2DMotionControllerOptions
  ) {
    this.player = player
    this.capabilities = capabilities
    this.idleMinMs = options.idleMinMs ?? 6_000
    this.idleMaxMs = Math.max(this.idleMinMs, options.idleMaxMs ?? 14_000)
    this.idleRetryMs = options.idleRetryMs ?? 10_000
    this.cooldownMs = options.cooldownMs ?? 800
    this.now = options.now ?? Date.now
    this.random = options.random ?? Math.random
    this.armIdle()
  }

  async play(intent: Live2DMotionIntent): Promise<boolean> {
    if (this.disposed) return false
    const priority = PRIORITY_BY_INTENT[intent]
    if (intent !== 'idle' && this.now() - (this.lastPlayedAt.get(intent) ?? -Infinity) < this.cooldownMs) {
      return false
    }
    if (priority < this.currentPriority) return false

    this.lastPlayedAt.set(intent, this.now())
    this.currentPriority = priority
    const generation = ++this.generation
    this.clearIdle()
    void this.dispatch(generation, intent, EXPERIENCE_BY_INTENT[intent], 0)
    return true
  }

  notifyInteraction(): void {
    if (!this.disposed) this.armIdle()
  }

  destroy(): void {
    this.disposed = true
    this.generation += 1
    this.currentPriority = 0
    this.clearIdle()
  }

  private settle(generation: number, intent: Live2DMotionIntent, finished: boolean): void {
    if (this.disposed || generation !== this.generation) return
    this.currentPriority = 0
    this.armIdle(finished || intent !== 'idle' ? undefined : this.idleRetryMs)
  }

  private async dispatch(
    generation: number,
    intent: Live2DMotionIntent,
    candidates: readonly Live2DExperienceId[],
    index: number
  ): Promise<void> {
    for (let cursor = index; cursor < candidates.length; cursor += 1) {
      if (this.disposed || generation !== this.generation) return
      const experience = candidates[cursor]!
      if (
        this.capabilities.motionGroups.length > 0 &&
        live2DExperienceAction(experience, this.capabilities.motionGroups, this.capabilities.expressions)
          .kind === 'none'
      ) {
        continue
      }
      try {
        if (await this.player.playExperience(experience)) {
          this.settle(generation, intent, true)
          return
        }
      } catch {
        // A rejected experience is a capability fallback, not a chat failure.
      }
    }
    this.settle(generation, intent, false)
  }

  private armIdle(delay?: number): void {
    if (this.disposed) return
    this.clearIdle()
    const wait = delay ?? this.idleMinMs + this.random() * (this.idleMaxMs - this.idleMinMs)
    this.idleTimer = setTimeout(
      () => {
        this.idleTimer = null
        void this.play('idle')
      },
      Math.max(0, wait)
    )
  }

  private clearIdle(): void {
    if (this.idleTimer === null) return
    clearTimeout(this.idleTimer)
    this.idleTimer = null
  }
}

export function createLive2DMotionController(
  player: Live2DMotionPlayer,
  capabilities: Live2DMotionCapabilities,
  options: Live2DMotionControllerOptions = {}
): Live2DMotionController {
  return new DefaultLive2DMotionController(player, capabilities, options)
}
