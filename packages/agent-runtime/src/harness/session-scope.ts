import {
  emptyAgentSessionState,
  type AgentSessionMessage,
  type AgentSessionState
} from '@agent2live/contracts'
import {
  AgentRuntimeError,
  type AgentDefinition,
  type AgentRunRecord,
  type AgentRunStore,
  type AgentSessionListFilter,
  type AgentSessionRecord,
  type AgentSessionSummary,
  type Clock,
  type IdGenerator
} from '../contracts'
import { projectSessionMessages } from './session-messages'

/** 确保会话存在的输入；state 省略时使用契约里的空会话状态。 */
export interface EnsureSessionInput {
  entrypoint: string
  scope: { kind: string; id: string }
  state?: AgentSessionState
}

/** 显式创建会话的输入；title 省略表示自动标题，给出则视为人工标题。 */
export interface CreateSessionInput extends EnsureSessionInput {
  title?: string
}

/** 会话只读投影：会话行、归属 run 与按序投影的消息一并返回。 */
export type SessionProjection = AgentSessionRecord & {
  messages: AgentSessionMessage[]
  runs: AgentRunRecord[]
}

/** 会话读写只依赖存储、标识与时钟；定义解析用于只读投影里的 system 消息。 */
export interface SessionScopeDeps {
  runStore: AgentRunStore
  ids: IdGenerator
  clock: Clock
  definitionOf: (definitionId: string, definitionVersion: string) => AgentDefinition | null
  /** 宿主按 run 的冻结上下文解析用户可见输入；缺省时回落到输入事件的上下文原文。 */
  sessionUserMessageResolver?: ((run: AgentRunRecord) => string | null) | undefined
}

/** 会话生命周期门面：创建、更新、归档与只读投影都直接映射到存储层。 */
export interface SessionScope {
  ensureSession(input: EnsureSessionInput): Promise<{ session: AgentSessionRecord; created: boolean }>
  createSession(
    input: CreateSessionInput,
    creationKey: string
  ): Promise<{ session: AgentSessionRecord; created: boolean }>
  listSessions(filter: AgentSessionListFilter): Promise<AgentSessionSummary[]>
  updateSession(
    id: string,
    expectedRowVersion: number,
    state: AgentSessionState,
    title?: string
  ): Promise<AgentSessionRecord>
  archiveSession(id: string, expectedRowVersion: number): Promise<void>
  getSession(sessionId: string): Promise<SessionProjection | null>
}

/** 可选存储能力缺失时降级为空结果：会话列表空、归档无操作、创建按未实现拒绝。 */
export function createSessionScope(deps: SessionScopeDeps): SessionScope {
  function ensureSession(
    input: EnsureSessionInput
  ): Promise<{ session: AgentSessionRecord; created: boolean }> {
    return deps.runStore.ensureSession({
      id: deps.ids.next('agentSession'),
      entrypoint: input.entrypoint,
      scope: input.scope,
      title: '新会话',
      titleSource: 'auto',
      state: input.state ?? emptyAgentSessionState(),
      createdAt: deps.clock.now()
    })
  }

  function createSession(
    input: CreateSessionInput,
    creationKey: string
  ): Promise<{ session: AgentSessionRecord; created: boolean }> {
    if (!deps.runStore.createSession) {
      return Promise.reject(new AgentRuntimeError('AGENT_SESSION_NOT_FOUND'))
    }
    return deps.runStore.createSession(
      {
        id: deps.ids.next('agentSession'),
        entrypoint: input.entrypoint,
        scope: input.scope,
        title: input.title ?? '新会话',
        titleSource: input.title === undefined ? 'auto' : 'manual',
        state: input.state ?? emptyAgentSessionState(),
        createdAt: deps.clock.now()
      },
      creationKey
    )
  }

  function listSessions(filter: AgentSessionListFilter): Promise<AgentSessionSummary[]> {
    if (!deps.runStore.listSessions) return Promise.resolve([])
    return deps.runStore.listSessions(filter)
  }

  function updateSession(
    id: string,
    expectedRowVersion: number,
    state: AgentSessionState,
    title?: string
  ): Promise<AgentSessionRecord> {
    return deps.runStore.updateSession(id, expectedRowVersion, state, title)
  }

  function archiveSession(id: string, expectedRowVersion: number): Promise<void> {
    if (!deps.runStore.archiveSession) return Promise.resolve()
    return deps.runStore.archiveSession(id, expectedRowVersion)
  }

  /** 会话存在性先判定：缺失时不查 run，避免把空列表误当成已知会话。 */
  async function getSession(sessionId: string): Promise<SessionProjection | null> {
    const session = await deps.runStore.getSession(sessionId)
    if (!session) return null
    const runs = await deps.runStore.listSessionRuns(sessionId)
    return {
      ...session,
      messages: projectSessionMessages({
        runs,
        events: await deps.runStore.listSessionEvents(sessionId),
        definitionOf: deps.definitionOf,
        sessionUserMessageResolver: deps.sessionUserMessageResolver
      }),
      runs
    }
  }

  return { ensureSession, createSession, listSessions, updateSession, archiveSession, getSession }
}
