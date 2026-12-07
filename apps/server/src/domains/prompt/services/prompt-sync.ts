import type Database from 'better-sqlite3'
import { promptSyncResultSchema, type PromptSyncResultDto } from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'

interface PromptSyncResultRow {
  result_json: string
}

export class PromptSyncService {
  constructor(private readonly db: Database.Database) {}

  getByAgentRunId(agentRunId: string): PromptSyncResultDto {
    const row = this.db
      .prepare('select result_json from prompt_sync_results where agent_run_id = ?')
      .get(agentRunId) as PromptSyncResultRow | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'promptSyncResult' })
    try {
      return promptSyncResultSchema.parse(JSON.parse(row.result_json))
    } catch {
      throw new AppError('SYS_INTERNAL', {})
    }
  }
}
