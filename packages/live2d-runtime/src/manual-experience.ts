export interface ManualExperience {
  done: Promise<boolean>
  update(now: number): boolean
  reset(): void
}

export interface ManualExperienceInput {
  durationMs: number
  startedAt: number
  onFrame(elapsedMs: number): boolean
  onReset(): void
}

export function createManualExperience(input: ManualExperienceInput): ManualExperience {
  let settled = false
  let resolveDone: (completed: boolean) => void = () => undefined
  const done = new Promise<boolean>((resolve) => {
    resolveDone = resolve
  })
  const settle = (completed: boolean): void => {
    if (settled) return
    settled = true
    resolveDone(completed)
  }

  return {
    done,
    update(now) {
      const elapsed = now - input.startedAt
      if (elapsed < input.durationMs) return input.onFrame(elapsed)
      input.onReset()
      settle(true)
      return false
    },
    reset() {
      input.onReset()
      settle(false)
    }
  }
}
