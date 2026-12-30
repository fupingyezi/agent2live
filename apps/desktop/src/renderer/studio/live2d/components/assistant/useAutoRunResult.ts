import React from 'react'
import type { AgentRunStatus } from '@agent2live/contracts'

/** 可选恢复待审核结果；已完成的运行只自动打开对应结果一次。 */
export function useAutoRunResult(
  loaded: boolean,
  pendingId: string | null,
  currentId: string | null,
  runId: string | null,
  runStatus: AgentRunStatus | null,
  open: (id: string) => void
): void {
  const restored = React.useRef(false)
  const opened = React.useRef(new Set<string>())
  React.useEffect(() => {
    if (!loaded) return
    const restoreId = restored.current ? null : pendingId
    restored.current = true
    const resultId = runStatus === 'completed' ? currentId : runId === null ? restoreId : null
    if (resultId === null || opened.current.has(resultId)) return
    opened.current.add(resultId)
    open(resultId)
  }, [currentId, loaded, open, pendingId, runId, runStatus])
}
