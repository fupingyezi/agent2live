import { queryKeys } from '@studio/api'

/** 所有条目共享 Live2D 根，事件失效可以直接命中整个工作台缓存。 */
export const live2dKeys = {
  root: queryKeys.live2dRoot,
  projects: (artProjectId: string) => ['live2d', 'art-projects', artProjectId, 'projects'] as const,
  project: (projectId: string) => ['live2d', 'projects', projectId] as const,
  versions: (projectId: string) => ['live2d', 'projects', projectId, 'versions'] as const,
  version: (versionId: string) => ['live2d', 'versions', versionId] as const,
  documents: (versionId: string) => ['live2d', 'versions', versionId, 'documents'] as const,
  document: (documentId: string) => ['live2d', 'documents', documentId] as const,
  operations: (documentId: string) => ['live2d', 'documents', documentId, 'operations'] as const,
  editRuns: (documentId: string) => ['live2d', 'documents', documentId, 'edit-runs'] as const,
  layerAgentRuns: (documentId: string) => ['live2d', 'documents', documentId, 'layer-agent-runs'] as const,
  layerCandidates: (versionId: string) => ['live2d', 'versions', versionId, 'layer-candidates'] as const,
  layerRuns: (versionId: string) => ['live2d', 'versions', versionId, 'layer-runs'] as const,
  seeThroughModes: (versionId: string) => ['live2d', 'versions', versionId, 'see-through-modes'] as const,
  builds: (versionId: string) => ['live2d', 'versions', versionId, 'model-builds'] as const,
  build: (buildId: string) => ['live2d', 'model-builds', buildId] as const,
  buildPreview: (buildId: string) => ['live2d', 'model-builds', buildId, 'preview'] as const,
  rigAgentRuns: (documentId: string) => ['live2d', 'documents', documentId, 'rig-agent-runs'] as const,
  audits: (versionId: string) => ['live2d', 'versions', versionId, 'audits'] as const,
  audit: (versionId: string, auditId: string) =>
    ['live2d', 'versions', versionId, 'audits', auditId] as const,
  agentRun: (runId: string) => ['live2d', 'agent-runs', runId] as const,
  agentSessions: (surface: string, scopeKind: string, scopeId: string) =>
    ['live2d', 'agent-sessions', surface, scopeKind, scopeId] as const,
  agentSession: (sessionId: string) => ['live2d', 'agent-sessions', sessionId] as const,
  pendingApproval: (runId: string) => ['live2d', 'agent-runs', runId, 'approvals', 'pending'] as const,
  agentEvents: (runId: string) => ['live2d', 'agent-runs', runId, 'events'] as const
} as const
