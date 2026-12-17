import { describe, expect, it } from 'vitest'
import {
  agentRunMonitorSnapshotSchema,
  agentRunReplayBundleSchema,
  type AgentActionLogEntry
} from '@agent2live/contracts'
import type { AgentRunRecord, PersistedAgentEvent, PendingApproval, ToolCallRecord } from '../../contracts'
import { chainEventHash, type EnvelopeDraft } from '../../events/emitter'
import type { ToolSideEffect } from '../../tools/definition'
import {
  aggregateSessionReport,
  buildAuditReport,
  buildRunMonitor,
  buildRunReplayBundle,
  detectAnomalies,
  projectRun,
  runAuditSummaryOf,
  sanitizeAuditValue,
  sanitizeToolArguments,
  digestToolResult,
  type ObservabilityInput
} from '../index'

const RUN_ID = 'arun_1'
const SESSION_ID = 'ases_1'

interface EventSpec {
  kind: PersistedAgentEvent['kind']
  payload: Record<string, unknown>
  at: number
}

function makeEvents(runId: string, specs: readonly EventSpec[]): PersistedAgentEvent[] {
  const events: PersistedAgentEvent[] = []
  let prevHash: string | null = null
  specs.forEach((spec, index) => {
    const seq = index + 1
    const draft: EnvelopeDraft = {
      schemaVersion: 'agent-chunk/1',
      eventId: `aevt_${runId}_${seq}`,
      runId,
      parentRunId: null,
      seq,
      emittedAt: spec.at,
      kind: spec.kind,
      payload: { kind: spec.kind, ...spec.payload }
    }
    const eventHash = chainEventHash(prevHash, draft)
    prevHash = eventHash
    events.push({ ...draft, eventHash })
  })
  return events
}

function runOf(overrides: Partial<AgentRunRecord> = {}): AgentRunRecord {
  return {
    id: RUN_ID,
    sessionId: SESSION_ID,
    parentRunId: null,
    parentSessionId: null,
    causedByRunId: null,
    depth: 0,
    definitionId: 'test.agent',
    definitionVersion: '1.0.0',
    scope: { kind: 'test', id: 'scope' },
    status: 'completed',
    inputHash: 'a'.repeat(64),
    context: {},
    baseHashes: {},
    provider: null,
    output: null,
    errorCode: null,
    createdAt: 1000,
    finishedAt: 2000,
    ...overrides
  }
}

function inputOf(overrides: Partial<ObservabilityInput> = {}): ObservabilityInput {
  return {
    run: runOf(),
    events: [],
    invocations: [],
    approvals: [],
    limits: { maxWallTimeMs: 60_000, tokenBudget: 10_000, maxBudgetUsd: 1 },
    sideEffectOf: () => 'read',
    ...overrides
  }
}

function invocationOf(overrides: Partial<ToolCallRecord> = {}): ToolCallRecord {
  return {
    id: 'atin_1',
    runId: RUN_ID,
    toolId: 'document.read',
    toolVersion: '1.0.0',
    callId: 'call_1',
    inputHash: 'b'.repeat(64),
    outputHash: null,
    status: 'succeeded',
    errorCode: null,
    policyRule: null,
    startedAt: 1100,
    finishedAt: 1200,
    ...overrides
  }
}

function approvalOf(overrides: Partial<PendingApproval> = {}): PendingApproval {
  return {
    id: 'aapr_1',
    runId: RUN_ID,
    toolCallRecordId: 'atin_1',
    toolId: 'document.read',
    toolCallId: 'call_1',
    status: 'approved',
    inputHash: 'b'.repeat(64),
    createdAt: 1050,
    resolvedAt: 1100,
    ...overrides
  }
}

function actionTypes(actionLog: readonly AgentActionLogEntry[]): string[] {
  return actionLog.map((entry) => entry.eventType)
}

function toolCallEvents(callId: string, args: string, outcome: string): EventSpec[] {
  return [
    {
      kind: 'tool.call.requested',
      payload: { call: { id: callId, name: 'document.read', argumentsJson: args } },
      at: 1200
    },
    {
      kind: 'tool.call.prepared',
      payload: { callId, inputHash: 'b'.repeat(64), schemaHash: 'c'.repeat(64) },
      at: 1210
    },
    { kind: 'tool.call.decided', payload: { callId, outcome, rule: 'DEFAULT_ALLOW' }, at: 1220 }
  ]
}

function lifecycleEvents(): PersistedAgentEvent[] {
  return makeEvents(RUN_ID, [
    {
      kind: 'checkpoint',
      payload: {
        checkpointId: 'cp_1',
        stepIndex: 1,
        lastSeq: 0,
        lastHash: null,
        projection: null,
        baseHashes: {},
        budget: { steps: 1, toolCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
        snapshotRefHash: null
      },
      at: 1100
    },
    {
      kind: 'assistant.message',
      payload: {
        text: '先读取文档\n再继续',
        toolCalls: [
          {
            id: 'call_1',
            name: 'document.read',
            argumentsJson: '{"path":"/tmp/a","token":"secret-value"}'
          }
        ],
        requestHash: 'e'.repeat(64),
        toolSchemaHash: 'f'.repeat(64)
      },
      at: 1150
    },
    { kind: 'usage', payload: { usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.01 } }, at: 1160 },
    {
      kind: 'tool.call.requested',
      payload: {
        call: {
          id: 'call_1',
          name: 'document.read',
          argumentsJson: '{"path":"/tmp/a","token":"secret-value"}'
        }
      },
      at: 1200
    },
    {
      kind: 'tool.call.prepared',
      payload: { callId: 'call_1', inputHash: 'b'.repeat(64), schemaHash: 'c'.repeat(64) },
      at: 1210
    },
    {
      kind: 'tool.call.decided',
      payload: { callId: 'call_1', outcome: 'allow', rule: 'DEFAULT_ALLOW' },
      at: 1220
    },
    { kind: 'tool.call.started', payload: { callId: 'call_1' }, at: 1230 },
    { kind: 'tool.call.completed', payload: { callId: 'call_1' }, at: 1300 },
    {
      kind: 'tool.result',
      payload: { callId: 'call_1', result: { ok: true, output: { value: 'hello' } } },
      at: 1310
    }
  ])
}

describe('projectRun tool lifecycle', () => {
  it('maps tool lifecycle events to action log and replay timeline entries', () => {
    const events = lifecycleEvents()
    const projection = projectRun(
      inputOf({ events, invocations: [invocationOf()], sideEffectOf: () => 'read' })
    )
    expect(actionTypes(projection.actionLog)).toEqual(['plan', 'tool_call', 'decision', 'tool_result'])
    const plan = projection.actionLog[0]!
    expect(plan.plan).toEqual({ goal: '先读取文档', steps: ['document.read'] })
    const toolCall = projection.actionLog[1]!.toolCall!
    expect(toolCall.tool).toBe('document.read')
    expect(toolCall.decision).toBe('allowed')
    expect(toolCall.riskLevel).toBe('read')
    expect(toolCall.argsHash).toBe('b'.repeat(64))
    expect((toolCall.sanitizedArgs as Record<string, unknown>).token).toBe('[redacted]')
    expect((toolCall.sanitizedArgs as Record<string, unknown>).path).toBe('/tmp/a')
    expect(projection.actionLog[1]!.budget).toMatchObject({
      stepsUsed: 1,
      toolCallsUsed: 1,
      inputTokens: 100,
      outputTokens: 20,
      costUsd: 0.01,
      elapsedMs: 200,
      tokenBudget: 10_000,
      maxBudgetUsd: 1,
      maxWallTimeMs: 60_000
    })
    expect(projection.actionLog[2]!.decision).toEqual({
      callId: 'call_1',
      outcome: 'allow',
      rule: 'DEFAULT_ALLOW'
    })
    expect(projection.actionLog[3]!.toolResult).toMatchObject({
      callId: 'call_1',
      tool: 'document.read',
      ok: true
    })
    expect(projection.actionLog[3]!.toolResult!.resultHash).toMatch(/^[0-9a-f]{64}$/)
    expect(projection.timeline.map((entry) => entry.actionType)).toEqual([
      null,
      'plan',
      null,
      'tool_call',
      null,
      'decision',
      null,
      null,
      'tool_result'
    ])
    expect(projection.timeline[1]!.summary).toBe('计划: 先读取文档 (1步)')
    expect(projection.timeline[3]!.summary).toBe('调用 document.read [allowed] 风险:read')
    expect(projection.timeline[5]!.summary).toBe('决策 allow (DEFAULT_ALLOW)')
    expect(projection.timeline[8]!.summary).toBe('结果 document.read: 成功')
    expect(projection.timeline[0]!.summary).toBe('检查点 #1')
    expect(projection.timeline[2]!.summary).toContain('用量')
    expect(projection.integrity).toEqual({ ok: true })

    const bundle = buildRunReplayBundle(projection)
    expect(agentRunReplayBundleSchema.parse(bundle)).toEqual(bundle)
    const monitor = buildRunMonitor(projection)
    expect(agentRunMonitorSnapshotSchema.parse(monitor)).toEqual(monitor)
  })
})

describe('projectRun tool decisions', () => {
  it('records policy denials once as a guardrail block with the rule and input hash', () => {
    const events = makeEvents(RUN_ID, [
      ...toolCallEvents('call_1', '{"path":"/tmp/a"}', 'deny'),
      {
        kind: 'tool.result',
        payload: { callId: 'call_1', result: { ok: false, code: 'TOOL_BASE_MISMATCH', detail: null } },
        at: 1300
      }
    ])
    const projection = projectRun(inputOf({ events }))
    expect(actionTypes(projection.actionLog)).toEqual([
      'tool_call',
      'decision',
      'guardrail_block',
      'tool_result'
    ])
    const toolCall = projection.actionLog[0]!.toolCall!
    expect(toolCall.decision).toBe('blocked')
    expect(toolCall.errorCode).toBe('TOOL_BASE_MISMATCH')
    expect(projection.actionLog[2]!.guardrail).toEqual({
      layer: 'policy',
      ruleId: 'DEFAULT_ALLOW',
      reason: 'TOOL_BASE_MISMATCH',
      originalContentHash: 'b'.repeat(64)
    })
    expect(projection.actionLog[2]!.eventId).toBe(`${events[2]!.eventId}:guardrail`)
    const report = buildAuditReport(projection)
    expect(report.guardrailBlocks).toBe(1)
    expect(report.blockedTools).toBe(1)
    expect(report.toolCalls).toBe(1)
    expect(report.errors).toBe(0)
  })

  it('treats an approval-denied call result as a policy guardrail block', () => {
    const events = makeEvents(RUN_ID, [
      ...toolCallEvents('call_1', '{"path":"/tmp/a"}', 'require_approval'),
      {
        kind: 'tool.result',
        payload: { callId: 'call_1', result: { ok: false, code: 'TOOL_APPROVAL_DENIED', detail: null } },
        at: 1300
      }
    ])
    const projection = projectRun(inputOf({ events, approvals: [approvalOf({ status: 'denied' })] }))
    const toolCall = projection.actionLog.find((entry) => entry.eventType === 'tool_call')!
    expect(toolCall.toolCall!.decision).toBe('blocked')
    const guardrail = projection.actionLog.find((entry) => entry.eventType === 'guardrail_block')!
    expect(guardrail.guardrail).toMatchObject({
      layer: 'policy',
      ruleId: 'TOOL_APPROVAL_DENIED',
      originalContentHash: 'b'.repeat(64)
    })
  })
})

describe('projectRun approval outcomes', () => {
  it('treats a pending approval as pending and an approved call as approved', () => {
    const events = makeEvents(RUN_ID, [
      ...toolCallEvents('call_1', '{"path":"/tmp/a"}', 'require_approval'),
      { kind: 'tool.call.started', payload: { callId: 'call_1' }, at: 1230 },
      { kind: 'tool.result', payload: { callId: 'call_1', result: { ok: true, output: {} } }, at: 1300 }
    ])
    const pending = projectRun(
      inputOf({ events, approvals: [approvalOf({ status: 'pending', resolvedAt: null })] })
    )
    expect(pending.actionLog.find((entry) => entry.eventType === 'tool_call')!.toolCall!.decision).toBe(
      'pending'
    )
    const approved = projectRun(inputOf({ events, approvals: [approvalOf()] }))
    expect(approved.actionLog.find((entry) => entry.eventType === 'tool_call')!.toolCall!.decision).toBe(
      'approved'
    )
    const approvalEntry = approved.actionLog.find((entry) => entry.eventType === 'approval')!
    expect(approvalEntry.sourceSeq).toBeNull()
    expect(approvalEntry.approval).toEqual({
      approvalId: 'aapr_1',
      toolId: 'document.read',
      callId: 'call_1',
      status: 'approved',
      inputHash: 'b'.repeat(64)
    })
    expect(approved.timeline.some((entry) => entry.summary === '审批 approved document.read')).toBe(true)
    const report = buildAuditReport(approved)
    expect(report.approvals).toEqual({ pending: 0, approved: 1, denied: 0, expired: 0 })
  })
})

describe('projectRun plans and guardrails', () => {
  it('derives pipeline stages as plans and skips plain assistant text', () => {
    const events = makeEvents(RUN_ID, [
      { kind: 'pipeline.stage.started', payload: { stageId: 'analyze' }, at: 1100 },
      { kind: 'assistant.message', payload: { text: '只是回答' }, at: 1200 }
    ])
    const projection = projectRun(inputOf({ events }))
    expect(projection.actionLog).toHaveLength(1)
    expect(projection.actionLog[0]!.plan).toEqual({ goal: 'analyze', steps: [] })
    expect(projection.timeline.map((entry) => entry.summary)).toEqual([
      '阶段开始: analyze',
      '助手消息 (4 字符)'
    ])
  })

  it('classifies provider content filter, completion guard and output rejection as guardrails', () => {
    const events = makeEvents(RUN_ID, [
      {
        kind: 'error',
        payload: { code: 'PROVIDER_CONTENT_FILTERED', retryable: false },
        at: 1100
      },
      {
        kind: 'output.rejected',
        payload: { schemaHash: 'd'.repeat(64), attempt: 2, issues: [{ path: 'x', message: 'bad' }] },
        at: 1200
      },
      { kind: 'error', payload: { code: 'SYS_FAIL', retryable: true }, at: 1300 }
    ])
    const projection = projectRun(inputOf({ events }))
    expect(actionTypes(projection.actionLog)).toEqual(['guardrail_block', 'guardrail_block', 'error'])
    expect(projection.actionLog[0]!.guardrail).toMatchObject({
      layer: 'output',
      ruleId: 'PROVIDER_CONTENT_FILTERED'
    })
    expect(projection.actionLog[1]!.guardrail).toMatchObject({ layer: 'output', ruleId: 'OUTPUT_SCHEMA' })
    expect(projection.actionLog[2]!.error).toEqual({ code: 'SYS_FAIL', retryable: true })
    const report = buildAuditReport(projection)
    expect(report.guardrailBlocks).toBe(2)
    expect(report.errors).toBe(2)
  })

  it('falls back to generic timeline entries for unknown event kinds', () => {
    const events = makeEvents(RUN_ID, [
      { kind: 'session.compacted', payload: {}, at: 1100 },
      { kind: 'context.summarized', payload: {}, at: 1200 }
    ])
    const projection = projectRun(inputOf({ events }))
    expect(projection.actionLog).toEqual([])
    expect(projection.timeline.map((entry) => entry.summary)).toEqual(['会话压缩', '上下文摘要压缩'])
  })
})

describe('projectRun budget and integrity', () => {
  it('folds checkpoints, usage and tool requests into budget snapshots', () => {
    const events = makeEvents(RUN_ID, [
      {
        kind: 'checkpoint',
        payload: {
          stepIndex: 2,
          budget: { steps: 2, toolCalls: 1, inputTokens: 50, outputTokens: 10, costUsd: 0.02 }
        },
        at: 1100
      },
      {
        kind: 'usage',
        payload: { usage: { inputTokens: 5, outputTokens: null, costUsd: null } },
        at: 1150
      },
      {
        kind: 'tool.call.requested',
        payload: { call: { id: 'call_1', name: 'document.read', argumentsJson: '{}' } },
        at: 1200
      },
      {
        kind: 'budget.exhausted',
        payload: {
          reason: 'tokens',
          usage: { steps: 3, toolCalls: 2, inputTokens: 9000, outputTokens: 1000, costUsd: 0.5 }
        },
        at: 1300
      },
      { kind: 'error', payload: { code: 'AGENT_BUDGET_TOKENS', retryable: false }, at: 1310 }
    ])
    const projection = projectRun(inputOf({ events }))
    const toolCallEntry = projection.actionLog.find((entry) => entry.eventType === 'tool_call')!
    expect(toolCallEntry.budget).toMatchObject({
      stepsUsed: 2,
      toolCallsUsed: 2,
      inputTokens: 55,
      outputTokens: 10,
      costUsd: 0.02
    })
    expect(projection.finalBudget).toMatchObject({
      stepsUsed: 3,
      toolCallsUsed: 2,
      inputTokens: 9000,
      outputTokens: 1000,
      costUsd: 0.5,
      tokenBudget: 10_000
    })
    expect(detectAnomalies(projection)).toContainEqual({
      kind: 'budget_exhausted',
      severity: 'critical',
      runId: RUN_ID,
      message: '预算耗尽（tokens）',
      details: { reason: 'tokens' }
    })
  })

  it('reports a broken event hash chain without failing the projection', () => {
    const events = makeEvents(RUN_ID, [
      { kind: 'usage', payload: { usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }, at: 1100 },
      { kind: 'usage', payload: { usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }, at: 1200 }
    ])
    events[1] = { ...events[1]!, eventHash: 'f'.repeat(64) }
    const projection = projectRun(inputOf({ events }))
    expect(projection.integrity).toEqual({ ok: false, seq: 2 })
    expect(projection.timeline).toHaveLength(2)
  })

  it('builds an ISO timestamped run summary with duration', () => {
    const summary = runAuditSummaryOf(
      runOf({ finishedAt: 2500, provider: { connectionId: 'conn', modelId: 'm' } })
    )
    expect(summary.createdAt).toBe('1970-01-01T00:00:01.000Z')
    expect(summary.finishedAt).toBe('1970-01-01T00:00:02.500Z')
    expect(summary.durationMs).toBe(1500)
    expect(summary.provider).toEqual({ connectionId: 'conn', modelId: 'm' })
  })
})

describe('detectAnomalies', () => {
  it('flags tool block rate above 20 percent', () => {
    const specs: EventSpec[] = [
      ...toolCallEvents('call_1', '{"path":"/a"}', 'deny'),
      ...toolCallEvents('call_2', '{"path":"/b"}', 'allow'),
      ...toolCallEvents('call_3', '{"path":"/c"}', 'allow')
    ]
    const projection = projectRun(inputOf({ events: makeEvents(RUN_ID, specs) }))
    const anomaly = detectAnomalies(projection).find((item) => item.kind === 'tool_block_rate')
    expect(anomaly).toMatchObject({
      severity: 'warning',
      details: { blocked: 1, total: 3, rate: 0.333 }
    })
  })

  it('flags five consecutive tool failures', () => {
    const specs: EventSpec[] = [1, 2, 3, 4, 5].map((index) => ({
      kind: 'tool.result' as const,
      payload: { callId: `call_${index}`, result: { ok: false, code: 'TOOL_TIMEOUT', detail: null } },
      at: 1100 + index
    }))
    const projection = projectRun(inputOf({ events: makeEvents(RUN_ID, specs) }))
    const anomaly = detectAnomalies(projection).find((item) => item.kind === 'consecutive_tool_failures')
    expect(anomaly).toMatchObject({ details: { streak: 5 } })
  })

  it('flags repeated tool calls with identical arguments', () => {
    const specs: EventSpec[] = []
    for (const callId of ['call_1', 'call_2', 'call_3']) {
      specs.push(...toolCallEvents(callId, '{"path":"/a"}', 'allow'))
    }
    const projection = projectRun(inputOf({ events: makeEvents(RUN_ID, specs) }))
    const anomaly = detectAnomalies(projection).find((item) => item.kind === 'repeated_tool_call')
    expect(anomaly).toMatchObject({ details: { tool: 'document.read', count: 3 } })
  })

  it('flags budget usage above 80 percent without exhaustion', () => {
    const events = makeEvents(RUN_ID, [
      { kind: 'usage', payload: { usage: { inputTokens: 7000, outputTokens: 1500, costUsd: 0.1 } }, at: 1100 }
    ])
    const projection = projectRun(inputOf({ events }))
    expect(detectAnomalies(projection)).toContainEqual({
      kind: 'budget_high_usage',
      severity: 'warning',
      runId: RUN_ID,
      message: '预算使用 85%（tokens）',
      details: { reason: 'tokens', rate: 0.85 }
    })
  })
})

describe('session report aggregation', () => {
  it('aggregates run reports into a session report with summed budgets', () => {
    const runA = projectRun(
      inputOf({
        events: makeEvents('arun_a', [
          ...toolCallEvents('call_1', '{"path":"/a"}', 'deny'),
          {
            kind: 'tool.result',
            payload: { callId: 'call_1', result: { ok: false, code: 'PERMISSION_DENIED', detail: null } },
            at: 1300
          }
        ])
      })
    )
    const runB = projectRun(
      inputOf({
        run: runOf({ id: 'arun_b', finishedAt: 3000 }),
        events: makeEvents('arun_b', [
          {
            kind: 'usage',
            payload: { usage: { inputTokens: 9000, outputTokens: 100, costUsd: 0.1 } },
            at: 1100
          },
          { kind: 'error', payload: { code: 'SYS_FAIL', retryable: false }, at: 1200 }
        ])
      })
    )
    const bundles = [buildRunReplayBundle(runA), buildRunReplayBundle(runB)]
    const report = aggregateSessionReport(SESSION_ID, bundles)
    expect(report).toMatchObject({
      sessionId: SESSION_ID,
      runId: null,
      totalEvents: 6,
      guardrailBlocks: 1,
      toolCalls: 1,
      blockedTools: 1,
      errors: 1
    })
    expect(report.approvals).toEqual({ pending: 0, approved: 0, denied: 0, expired: 0 })
    expect(report.finalBudget).toMatchObject({
      stepsUsed: 0,
      toolCallsUsed: 1,
      inputTokens: 9000,
      outputTokens: 100,
      costUsd: 0.1,
      elapsedMs: 3000,
      tokenBudget: null,
      maxBudgetUsd: null,
      maxWallTimeMs: null
    })
    expect(report.anomalies).toHaveLength(2)
    expect(agentRunReplayBundleSchema.parse(bundles[0]!)).toEqual(bundles[0])
  })
})

describe('audit sanitization', () => {
  it('redacts secrets, truncates long strings and bounds oversized values', () => {
    const args = sanitizeToolArguments(
      JSON.stringify({
        apiKey: 'sk-secret',
        nested: { password: 'hidden' },
        list: Array.from({ length: 30 }, (_, index) => index),
        long: 'a'.repeat(400)
      })
    ) as Record<string, unknown>
    expect(args.apiKey).toBe('[redacted]')
    expect((args.nested as Record<string, unknown>).password).toBe('[redacted]')
    expect((args.list as unknown[]).length).toBe(21)
    expect(args.long).toContain('truncated, 400 chars')
    expect(sanitizeToolArguments('not json')).toBe('[unparseable arguments]')
    const longValue = sanitizeAuditValue({ text: 'b'.repeat(5000) }) as Record<string, unknown>
    expect(String(longValue.text)).toContain('truncated, 5000 chars')
    const wide = {
      items: Array.from({ length: 20 }, (_, index) => ({ index, value: 'c'.repeat(260) }))
    }
    const big = sanitizeAuditValue(wide) as Record<string, unknown>
    expect(big.truncated).toBe(true)
    expect(typeof big.bytes).toBe('number')
    expect(String(big.preview)).toContain('…')
    expect(sanitizeAuditValue(undefined)).toBeNull()
  })

  it('digests tool results into failure codes and stable hashes', () => {
    const failure = digestToolResult({ ok: false, code: 'TOOL_TIMEOUT', detail: 'timed out' })
    expect(failure).toMatchObject({
      ok: false,
      errorCode: 'TOOL_TIMEOUT',
      summary: 'TOOL_TIMEOUT: timed out'
    })
    expect(failure.resultHash).toMatch(/^[0-9a-f]{64}$/)
    expect(digestToolResult({ ok: true, output: { value: 1 } }).ok).toBe(true)
  })
})
