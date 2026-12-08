import type { GenerationDto, PromptDraftDto, PromptSyncResultDto } from '@studio/api'
import {
  ApiError,
  getGenerationByAgentRun,
  getPromptSyncResultByAgentRun,
  waitForAgentRun
} from '@studio/api'

export interface DraftSnapshot {
  draftId: string
  revision: number
  rowVersion: number
  draft: PromptDraftDto['state']
}

export function draftSnapshot(draft: PromptDraftDto): DraftSnapshot {
  return {
    draftId: draft.id,
    revision: draft.revision,
    rowVersion: draft.rowVersion,
    draft: draft.state
  }
}

export function errorMessage(error: unknown): string | null {
  if (!error) return null
  return error instanceof ApiError ? error.message : error instanceof Error ? error.message : String(error)
}

export const TERMINAL_GENERATION_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'unknown_outcome'])

export async function waitForPromptSync(runId: string): Promise<PromptSyncResultDto> {
  await waitForAgentRun(runId)
  return getPromptSyncResultByAgentRun(runId)
}

/** 生成失败时优先展示生成记录里的可操作原因，运行错误只在记录缺失时兜底。 */
export async function waitForGeneration(runId: string): Promise<GenerationDto> {
  try {
    await waitForAgentRun(runId)
  } catch (error) {
    const generation = await getGenerationByAgentRun(runId).catch(() => null)
    if (generation?.errorMessage) throw new Error(generation.errorMessage)
    throw error
  }
  return getGenerationByAgentRun(runId)
}
