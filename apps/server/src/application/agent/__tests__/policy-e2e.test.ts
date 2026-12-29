import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type Database from 'better-sqlite3'
import { newId, type AgentRunStatus } from '@agent2live/contracts'
import {
  staticToolUI,
  createAgentHarness,
  defineTool,
  type AgentDefinition,
  type AgentHarness,
  type AgentRunRecord,
  type PendingApproval,
  type ToolScope
} from '@agent2live/agent-runtime'
import { openDatabase } from '../../../platform/db/client'
import { migrate } from '../../../platform/db/migrate'
import { systemClock } from '../../../platform/services/clock'
import { createAgentStore, type AgentStore } from '../store'

const migrations = fileURLToPath(new URL('../../../../migrations', import.meta.url))

const BASE_HASH = 'a'.repeat(64)
const CHANGED_HASH = 'b'.repeat(64)
const FOREIGN_HASH = 'c'.repeat(64)

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

interface InvocationRow {
  id: string
  tool_id: string
  call_id: string
  status: string
  error_code: string | null
  policy_rule: string | null
  output_hash: string | null
  finished_at: number | null
}

interface E2ERuntime {
  harness: AgentHarness
  store: AgentStore
  db: Database.Database
  executions(): number
  networkExecutions(): number
  bindingChecks(): number
  setBindingBase(hash: string): void
  setBindingRoot(kind: string, id: string): void
}

/** 绑定解析出的基底由测试可变量提供，初始与 run 的 baseHashes 一致，等待审批后可改写。 */
function setup(options: { permission?: 'allow' | 'ask' | 'deny' } = {}): E2ERuntime {
  const dir = mkdtempSync(join(tmpdir(), 'agent-policy-e2e-'))
  const db = openDatabase(join(dir, 'policy.sqlite'))
  migrate(db, migrations)
  let executions = 0
  let networkExecutions = 0
  let bindingChecks = 0
  let bindingBase = BASE_HASH
  let bindingRoot = { kind: 'testProject', id: 'project-1' }
  const scope: ToolScope = {
    kinds: ['testProject'],
    requiresBase: true,
    async resolveBinding() {
      bindingChecks += 1
      return {
        rootScope: { ...bindingRoot },
        resource: { kind: 'layer', id: 'layer-1', baseHash: bindingBase }
      }
    }
  }
  const guardedEcho = defineTool({
    id: 'test.guardedEcho',
    ui: staticToolUI('other', '测试工具'),
    version: '1.0.0',
    description: 'scoped echo that requires approval',
    inputSchema: z.object({ value: z.number() }).strict(),
    outputSchema: z.object({ echoed: z.number() }).strict(),
    sideEffect: 'workspace-write',
    approval: 'always',
    scope,
    timeoutMs: 5_000,
    maxOutputBytes: 1024,
    concurrency: 'safe',
    execute: async (input) => {
      executions += 1
      return { echoed: input.value }
    }
  })
  const networkEcho = defineTool({
    id: 'test.networkEcho',
    ui: staticToolUI('other', '测试工具'),
    version: '1.0.0',
    description: 'network-capability echo',
    inputSchema: z.object({ value: z.number() }).strict(),
    outputSchema: z.object({ echoed: z.number() }).strict(),
    sideEffect: 'read',
    approval: 'never',
    capabilities: ['network'],
    timeoutMs: 5_000,
    maxOutputBytes: 1024,
    concurrency: 'safe',
    execute: async (input) => {
      networkExecutions += 1
      return { echoed: input.value }
    }
  })
  const definition = (id: string, input: unknown, toolId = 'test.guardedEcho'): AgentDefinition => ({
    id,
    version: '1.0.0',
    kind: 'workflow',
    systemPrompt: 'run the scoped echo tool',
    allowedTools: [toolId],
    outputSchema: z.object({ echoed: z.number() }).strict(),
    proposalSchema: 'test-policy-e2e/1',
    ambiguityHandling: 'fail_with_questions',
    projection: null,
    limits: { approvalTimeoutMs: 60_000 },
    toolWorkflow: [{ toolId, input }]
  })
  const store = createAgentStore({ db, clock: systemClock })
  const harness = createAgentHarness({
    definitions: [
      definition('test.e2e', { value: 1 }),
      definition('test.e2e.invalid', { value: 'not-a-number' }),
      definition('test.network', { value: 2 }, 'test.networkEcho')
    ],
    toolGateway: { list: () => [guardedEcho, networkEcho] },
    providerGateways: {
      async chat() {
        throw new Error('provider is not used by tool_workflow definitions')
      }
    },
    runStore: store,
    eventSink: store,
    eventBus: store,
    clock: systemClock,
    ids: { next: (kind) => newId(kind) },
    ownerId: 'policy-e2e',
    ...(options.permission === undefined ? {} : { permissionResolver: () => options.permission! }),
    media: {
      async resolve() {
        throw new Error('media is not used by these definitions')
      }
    }
  })
  cleanups.push(async () => {
    await harness.close()
    db.close()
  })
  return {
    harness,
    store,
    db,
    executions: () => executions,
    networkExecutions: () => networkExecutions,
    bindingChecks: () => bindingChecks,
    setBindingBase: (hash) => {
      bindingBase = hash
    },
    setBindingRoot: (kind, id) => {
      bindingRoot = { kind, id }
    }
  }
}

async function createRun(
  runtime: E2ERuntime,
  options: { definitionId?: string; baseHash?: string; idempotencyKey: string }
): Promise<AgentRunRecord> {
  return runtime.harness.createRun({
    definitionId: options.definitionId ?? 'test.e2e',
    definitionVersion: '1.0.0',
    scope: { kind: 'testProject', id: 'project-1' },
    context: {},
    provider: null,
    idempotencyKey: options.idempotencyKey,
    baseHashes: { testProject: options.baseHash ?? BASE_HASH }
  })
}

async function waitFor(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`condition was not met: ${label}`)
}

async function waitForStatus(runtime: E2ERuntime, runId: string, status: AgentRunStatus): Promise<void> {
  await waitFor(async () => (await runtime.harness.getRun(runId))?.status === status, `${runId} -> ${status}`)
}

async function pendingApproval(runtime: E2ERuntime, runId: string): Promise<PendingApproval> {
  await waitForStatus(runtime, runId, 'waiting_approval')
  const approval = await runtime.store.findPendingApproval(runId)
  if (!approval) throw new Error('pending approval was not persisted')
  return approval
}

function invocationRows(runtime: E2ERuntime, runId: string): InvocationRow[] {
  return runtime.db
    .prepare(
      `select id, tool_id, call_id, status, error_code, policy_rule, output_hash, finished_at
       from agent_tool_invocations where run_id = ? order by started_at asc, id asc`
    )
    .all(runId) as InvocationRow[]
}

function countFor(runtime: E2ERuntime, table: string, runId: string): number {
  const row = runtime.db.prepare(`select count(*) as count from ${table} where run_id = ?`).get(runId) as {
    count: number
  }
  return row.count
}

describe('policy and approval end to end', () => {
  it('requires approval, executes once and audits the rule', async () => {
    const runtime = setup()
    const run = await createRun(runtime, { idempotencyKey: 'k-approved' })
    const approval = await pendingApproval(runtime, run.id)

    expect(approval).toMatchObject({
      runId: run.id,
      toolId: 'test.guardedEcho',
      toolCallId: 'wf_1',
      status: 'pending'
    })
    expect(approval.inputHash).toMatch(/^[0-9a-f]{64}$/)
    expect(runtime.executions()).toBe(0)
    expect(invocationRows(runtime, run.id)).toMatchObject([
      { call_id: 'wf_1', status: 'pending_approval', policy_rule: 'APPROVAL_ALWAYS', finished_at: null }
    ])
    const beforeDecision = await runtime.store.readEvents(run.id, 0)
    expect(beforeDecision.some((event) => event.kind === 'tool.call.started')).toBe(false)

    await expect(runtime.harness.decideApproval(approval.id, 'approved')).resolves.toBeUndefined()
    const settled = await runtime.harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect(settled.output).toMatchObject({ kind: 'proposal', payload: { echoed: 1 } })
    expect(runtime.executions()).toBe(1)

    expect(await runtime.store.getApproval(approval.id)).toMatchObject({
      status: 'approved',
      resolvedAt: expect.any(Number)
    })
    expect(invocationRows(runtime, run.id)).toMatchObject([
      {
        call_id: 'wf_1',
        status: 'succeeded',
        policy_rule: 'APPROVAL_ALWAYS',
        error_code: null,
        output_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
        finished_at: expect.any(Number)
      }
    ])
    const events = await runtime.store.readEvents(run.id, 0)
    expect(events.filter((event) => event.kind === 'tool.call.decided')).toMatchObject([
      { payload: { kind: 'tool.call.decided', outcome: 'require_approval', rule: 'APPROVAL_ALWAYS' } }
    ])
    expect(JSON.stringify(events)).not.toContain('toolCallRecordId')
  })

  it('stops at input validation before binding, policy or execution', async () => {
    const runtime = setup()
    const run = await createRun(runtime, {
      definitionId: 'test.e2e.invalid',
      idempotencyKey: 'k-invalid-input'
    })
    const settled = await runtime.harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('TOOL_INPUT_INVALID')
    expect(runtime.bindingChecks()).toBe(0)
    expect(runtime.executions()).toBe(0)
    const events = await runtime.store.readEvents(run.id, 0)
    expect(events.filter((event) => event.kind === 'tool.call.decided')).toHaveLength(0)
    expect(events.filter((event) => event.kind === 'tool.call.started')).toHaveLength(0)
    expect(events.find((event) => event.kind === 'tool.result')?.payload).toMatchObject({
      result: { ok: false, code: 'TOOL_INPUT_INVALID' }
    })
    expect(invocationRows(runtime, run.id)).toEqual([])
    expect(countFor(runtime, 'agent_approvals', run.id)).toBe(0)
  })

  it('denies a base mismatch before approval and records the rule', async () => {
    const runtime = setup()
    runtime.setBindingBase(FOREIGN_HASH)
    const run = await createRun(runtime, { idempotencyKey: 'k-policy-deny' })
    const settled = await runtime.harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('TOOL_BASE_MISMATCH')
    expect(runtime.bindingChecks()).toBe(1)
    expect(runtime.executions()).toBe(0)
    expect(invocationRows(runtime, run.id)).toMatchObject([
      {
        call_id: 'wf_1',
        status: 'denied',
        policy_rule: 'SCOPE_BASE_MISMATCH',
        error_code: 'TOOL_BASE_MISMATCH',
        finished_at: expect.any(Number)
      }
    ])
    const events = await runtime.store.readEvents(run.id, 0)
    expect(events.find((event) => event.kind === 'tool.call.decided')?.payload).toMatchObject({
      kind: 'tool.call.decided',
      outcome: 'deny',
      rule: 'SCOPE_BASE_MISMATCH'
    })
    expect(events.some((event) => event.kind === 'tool.call.started')).toBe(false)
    expect(countFor(runtime, 'agent_approvals', run.id)).toBe(0)
  })

  it('denies the tool when the stored approval is decided denied', async () => {
    const runtime = setup()
    const run = await createRun(runtime, { idempotencyKey: 'k-approval-denied' })
    const approval = await pendingApproval(runtime, run.id)

    await expect(runtime.harness.decideApproval(approval.id, 'denied')).resolves.toBeUndefined()
    const settled = await runtime.harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('TOOL_APPROVAL_DENIED')
    expect(runtime.executions()).toBe(0)
    expect(await runtime.store.getApproval(approval.id)).toMatchObject({ status: 'denied' })
    expect(invocationRows(runtime, run.id)).toMatchObject([
      {
        call_id: 'wf_1',
        status: 'denied',
        policy_rule: 'APPROVAL_ALWAYS',
        error_code: 'TOOL_APPROVAL_DENIED',
        finished_at: expect.any(Number)
      }
    ])
  })

  it('revalidates the base after approval', async () => {
    const runtime = setup()
    const run = await createRun(runtime, { idempotencyKey: 'k-base-changed' })
    const approval = await pendingApproval(runtime, run.id)

    runtime.setBindingBase(CHANGED_HASH)
    await runtime.harness.decideApproval(approval.id, 'approved')
    const settled = await runtime.harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('TOOL_BASE_MISMATCH')
    expect(runtime.bindingChecks()).toBe(2)
    expect(runtime.executions()).toBe(0)
    expect(await runtime.store.getApproval(approval.id)).toMatchObject({ status: 'approved' })
    expect(invocationRows(runtime, run.id)).toMatchObject([
      {
        call_id: 'wf_1',
        status: 'denied',
        policy_rule: 'APPROVAL_ALWAYS',
        error_code: 'TOOL_BASE_MISMATCH',
        finished_at: expect.any(Number)
      }
    ])
    const events = await runtime.store.readEvents(run.id, 0)
    expect(events.some((event) => event.kind === 'tool.call.started')).toBe(false)
    expect(events.filter((event) => event.kind === 'tool.result').at(-1)?.payload).toMatchObject({
      result: { ok: false, code: 'TOOL_BASE_MISMATCH' }
    })
    // 审批后的新鲜重验拒绝补发 decided 事件，规则 id 与拒绝原因一起进入审计。
    expect(
      events.filter((event) => event.kind === 'tool.call.decided').map((event) => event.payload)
    ).toMatchObject([
      { outcome: 'require_approval', rule: 'APPROVAL_ALWAYS' },
      { outcome: 'deny', rule: 'SCOPE_BASE_MISMATCH' }
    ])
  })

  it('denies when the root scope drifts after approval', async () => {
    const runtime = setup()
    const run = await createRun(runtime, { idempotencyKey: 'k-scope-changed' })
    const approval = await pendingApproval(runtime, run.id)

    runtime.setBindingRoot('testProject', 'project-2')
    await runtime.harness.decideApproval(approval.id, 'approved')
    const settled = await runtime.harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('TOOL_SCOPE_DENIED')
    expect(runtime.bindingChecks()).toBe(2)
    expect(runtime.executions()).toBe(0)
    expect(await runtime.store.getApproval(approval.id)).toMatchObject({ status: 'approved' })
    expect(invocationRows(runtime, run.id)).toMatchObject([
      {
        call_id: 'wf_1',
        status: 'denied',
        policy_rule: 'APPROVAL_ALWAYS',
        error_code: 'TOOL_SCOPE_DENIED',
        finished_at: expect.any(Number)
      }
    ])
    const events = await runtime.store.readEvents(run.id, 0)
    expect(events.some((event) => event.kind === 'tool.call.started')).toBe(false)
    expect(
      events.filter((event) => event.kind === 'tool.call.decided').map((event) => event.payload)
    ).toMatchObject([
      { outcome: 'require_approval', rule: 'APPROVAL_ALWAYS' },
      { outcome: 'deny', rule: 'SCOPE_KIND' }
    ])
    expect(events.filter((event) => event.kind === 'tool.result').at(-1)?.payload).toMatchObject({
      result: { ok: false, code: 'TOOL_SCOPE_DENIED' }
    })
  })

  it('denies a network-capability tool before execution when policy says deny', async () => {
    const runtime = setup({ permission: 'deny' })
    const run = await createRun(runtime, { definitionId: 'test.network', idempotencyKey: 'k-network-deny' })
    await waitForStatus(runtime, run.id, 'failed')
    const settled = await runtime.harness.getRun(run.id)
    expect(settled?.errorCode).toBe('PERMISSION_DENIED')
    expect(runtime.networkExecutions()).toBe(0)
    expect(invocationRows(runtime, run.id)[0]).toMatchObject({
      status: 'denied',
      policy_rule: 'PERMISSION_DENIED'
    })
  })

  it('requires approval for a network-capability tool when policy says ask', async () => {
    const runtime = setup({ permission: 'ask' })
    const run = await createRun(runtime, { definitionId: 'test.network', idempotencyKey: 'k-network-ask' })
    const approval = await pendingApproval(runtime, run.id)
    expect(approval).toMatchObject({ toolId: 'test.networkEcho', status: 'pending' })
    expect(invocationRows(runtime, run.id)[0]).toMatchObject({
      status: 'pending_approval',
      policy_rule: 'PERMISSION_ASK'
    })
    await runtime.harness.decideApproval(approval.id, 'approved')
    const settled = await runtime.harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect(runtime.networkExecutions()).toBe(1)
  })
})
