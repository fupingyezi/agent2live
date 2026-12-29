import type { AgentOperationPatch } from './model'
import { safeToolView, toolProgressSchema, type ToolProgress, type ToolUI } from './presentation'

/** At most one update may be in flight; terminal recording waits for that update and closes the sink. */
export function createOperationProgressReporter(input: {
  ui: ToolUI<unknown, unknown> | undefined
  parsedInput: unknown
  signal: AbortSignal
  update: (patch: AgentOperationPatch) => Promise<void>
}) {
  let closed = false
  let lastAt = -Infinity
  let pending: Promise<void> | null = null
  const report = async (progress: ToolProgress): Promise<void> => {
    const render = input.ui?.progress
    if (closed || input.signal.aborted || pending || !render) return
    const parsed = toolProgressSchema.safeParse(progress)
    if (!parsed.success || performance.now() - lastAt < 250) return
    const view = safeToolView(() => render(input.parsedInput, parsed.data))
    if (!view) return
    lastAt = performance.now()
    pending = input.update({
      ...view,
      status: parsed.data.phase === 'waiting-user' ? 'waiting-user' : 'running'
    })
    try {
      await pending
    } finally {
      pending = null
    }
  }
  return {
    report,
    async close() {
      closed = true
      await pending
    }
  }
}
