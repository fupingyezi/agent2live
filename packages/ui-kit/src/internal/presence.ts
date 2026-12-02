import { useCallback, useEffect, useRef, useState } from 'react'

export type PresencePhase = 'enter' | 'open' | 'exit'

export interface PresenceState {
  rendered: boolean
  phase: PresencePhase
  completeTransition(): void
  cancelExit(): void
}

function scheduleFrame(callback: () => void): () => void {
  if (typeof requestAnimationFrame === 'function') {
    const frame = requestAnimationFrame(callback)
    return () => cancelAnimationFrame(frame)
  }
  const timer = setTimeout(callback, 0)
  return () => clearTimeout(timer)
}

export function usePresence(open: boolean): PresenceState {
  const [rendered, setRendered] = useState(open)
  const [phase, setPhase] = useState<PresencePhase>(open ? 'open' : 'exit')
  const wasOpen = useRef(open)

  useEffect(() => {
    if (open && !wasOpen.current) {
      setRendered(true)
      setPhase('enter')
      const cancel = scheduleFrame(() => setPhase('open'))
      wasOpen.current = true
      return cancel
    }

    if (!open && wasOpen.current) {
      setPhase('exit')
      wasOpen.current = false
    }
    return undefined
  }, [open])

  const completeTransition = useCallback(() => {
    setPhase((current) => {
      if (current === 'exit') {
        setRendered(false)
      }
      return current === 'exit' ? current : 'open'
    })
  }, [])

  const cancelExit = useCallback(() => {
    setPhase((current) => (current === 'exit' ? 'enter' : current))
    scheduleFrame(() => setPhase('open'))
  }, [])

  return { rendered, phase, completeTransition, cancelExit }
}
