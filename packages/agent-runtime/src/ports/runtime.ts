import type { AgentImagePart } from '../loop/messages'

export interface Clock {
  now(): number
}

export interface IdGenerator {
  next(
    kind:
      | 'agentSession'
      | 'agentRun'
      | 'agentEvent'
      | 'agentMessage'
      | 'agentToolInvocation'
      | 'agentApproval'
      | 'agentSandboxRun'
      | 'agentChildResult'
      | 'agentRunInput'
      | 'skillBinding'
  ): string
}

export interface MediaResolver {
  resolve(assetId: string): Promise<AgentImagePart>
}

export interface AgentBaseVerifier {
  verify(scope: { kind: string; id: string }, recorded: Record<string, string>): Promise<string[]>
}

/** 快照在 artifact store 中的地址；hash 是字节内容的 sha256，恢复时用于拒绝被替换的存储。 */
export interface SnapshotRef {
  artifactId: string
  hash: string
}

/** 阶段解析完整快照：返回给模型的大对象与输入基底的权威 hash，由 Harness 负责落盘。 */
export interface SnapshotProvider {
  resolve(
    scope: { kind: string; id: string },
    context: Record<string, unknown>
  ): Promise<{ snapshot: unknown; baseHashes: Record<string, string> }>
  /** 子 run 创建前冻结父上下文的任务键；返回最终子上下文或抛错拒绝。 */
  freezeChildContext?(input: {
    scope: { kind: string; id: string }
    parentContext: Record<string, unknown>
    childContext: Record<string, unknown>
  }): Record<string, unknown>
}

/** 内容寻址的大对象存储；同一份字节重复写入返回同一 artifactId。 */
export interface ArtifactStore {
  put(input: {
    runId: string
    /** 额外授权读取该对象的 Run；用于父 Run 读取子 Run 产生的大结果。 */
    allowedRunIds?: readonly string[]
    kind: 'snapshot' | 'staging' | 'evidence' | 'child_result'
    mediaType: string
    bytes: Uint8Array
    meta?: Record<string, unknown>
  }): Promise<{ artifactId: string; hash: string }>
  /** 读取必须同时给出 runId；未授予该 run 时按不存在返回，避免跨 Run 读取内容 hash。 */
  get(artifactId: string, runId: string): Promise<{ mediaType: string; bytes: Uint8Array } | null>
}
