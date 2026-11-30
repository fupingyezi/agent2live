import type { FastifyInstance } from 'fastify'
import type { PromptSyncService } from '../services/prompt-sync'

/** 同步运行的进度走通用 AgentRun SSE；读取时只暴露收尾后的业务结果。 */
export function registerPromptSyncRoutes(
  app: FastifyInstance,
  services: { promptSync: PromptSyncService }
): void {
  app.get('/api/v1/prompt-sync-results/by-agent-run/:agentRunId', async (request) => {
    return services.promptSync.getByAgentRunId((request.params as { agentRunId: string }).agentRunId)
  })
}
