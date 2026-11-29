import type { ExternalRunSummary } from '@agent2live/contracts'
import type { z } from 'zod'
import { AgentRuntimeError } from '../contracts'

export type { ExternalRunSummary } from '@agent2live/contracts'

/** 外部运行的终态集合与摘要状态一致；unknown_outcome 表示无法确认外部结果。 */
export type ExternalRunStatus = ExternalRunSummary['status']

/** 外部运行只拿到序列化后的任务与上下文；中断由宿主经同一 signal 传递。 */
export interface ExternalAgentStartInput {
  task: string
  context: Record<string, unknown>
  signal: AbortSignal
}

/** 外部运行器的终态回执；成本与耗时由运行器自行计量，缺失成本时记 null。 */
export interface ExternalAgentTerminal {
  status: ExternalRunStatus
  output: unknown
  costUsd: number | null
  durationMs: number
}

/**
 * 外部 Agent 运行器的宿主适配接口。start 返回外部系统的运行标识，
 * awaitTerminal 等待其收敛，interrupt 必须可重复调用并停掉仍在外部的运行。
 */
export interface ExternalAgentAdapter {
  id: string
  start(input: ExternalAgentStartInput): Promise<{ externalRunId: string }>
  awaitTerminal(externalRunId: string, signal: AbortSignal): Promise<ExternalAgentTerminal>
  interrupt(externalRunId: string): Promise<void>
}

/**
 * 一个外部节点的注册项：outputSchema 是该节点声明的输出契约，
 * resultSchema 是回执中标识该契约的稳定名字，派发只按声明校验，不读取外部内部状态。
 */
export interface ExternalAgentRegistryEntry {
  adapter: ExternalAgentAdapter
  outputSchema: z.ZodType<unknown>
  resultSchema: string
}

export interface ExternalAgentRegistry {
  get(id: string): ExternalAgentRegistryEntry | null
}

/** 按 adapter.id 建索引的注册表；重复 id 是配置错误，静默覆盖会让部分节点路由到意外运行器。 */
export function createExternalAgentRegistry(
  entries: readonly ExternalAgentRegistryEntry[]
): ExternalAgentRegistry {
  const byId = new Map<string, ExternalAgentRegistryEntry>()
  for (const entry of entries) {
    if (byId.has(entry.adapter.id)) {
      throw new AgentRuntimeError('SYS_INTERNAL', {
        reason: 'EXTERNAL_AGENT_DUPLICATE',
        externalAgentId: entry.adapter.id
      })
    }
    byId.set(entry.adapter.id, entry)
  }
  return {
    get(id) {
      return byId.get(id) ?? null
    }
  }
}
