import { describe, expect, it, vi } from 'vitest'
import { createApprovalService, type ApprovalRequestInput } from '../service'
import type { AgentRunStore, PendingApproval } from '../../ports/store'

function fakeStore() {
  const approvals = new Map<string, PendingApproval>()
  // 事务钩子让测试能在预检之后、落定或过期之前插入并发操作，复现真实存储的竞态窗口。
  let beforeResolve: (() => Promise<void>) | null = null
  let afterResolve: (() => void) | null = null
  let beforeExpire: (() => Promise<void>) | null = null
  const store = {
    async createApproval(record: PendingApproval) {
      approvals.set(record.id, record)
    },
    async getApproval(id: string) {
      return approvals.get(id) ?? null
    },
    async resolveApproval(id: string, decision: 'approved' | 'denied') {
      const hook = beforeResolve
      beforeResolve = null
      if (hook) await hook()
      const current = approvals.get(id)
      if (!current || current.status !== 'pending') {
        return { kind: 'not_pending' as const, status: current?.status ?? null }
      }
      approvals.set(id, { ...current, status: decision, resolvedAt: 1 })
      afterResolve?.()
      return { kind: 'resolved' as const }
    },
    async expireApproval(id: string) {
      const hook = beforeExpire
      beforeExpire = null
      if (hook) await hook()
      const current = approvals.get(id)
      if (!current) throw new Error('missing approval')
      if (current.status !== 'pending') return
      approvals.set(id, { ...current, status: 'expired', resolvedAt: 1 })
    }
  }
  return {
    store: store as unknown as AgentRunStore,
    approvalOf: (id: string) => approvals.get(id) ?? null,
    beforeResolve: (hook: () => Promise<void>) => {
      beforeResolve = hook
    },
    afterResolve: (hook: () => void) => {
      afterResolve = hook
    },
    beforeExpire: (hook: () => Promise<void>) => {
      beforeExpire = hook
    }
  }
}

function context() {
  let now = 1000
  return {
    clock: { now: () => now },
    advance: (ms: number) => {
      now += ms
    }
  }
}

const approvalRecord = (overrides: Partial<PendingApproval> = {}): PendingApproval => ({
  id: 'aapr_1',
  runId: 'arun_1',
  toolCallRecordId: 'atin_1',
  toolId: 't',
  toolCallId: 'c1',
  status: 'pending',
  inputHash: 'a'.repeat(64),
  createdAt: 1,
  resolvedAt: null,
  ...overrides
})

const requestInput = (overrides: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput => ({
  runId: 'arun_1',
  toolCallRecordId: 'atin_1',
  toolId: 't',
  toolCallId: 'c1',
  inputHash: 'a'.repeat(64),
  timeoutMs: 600_000,
  signal: new AbortController().signal,
  ...overrides
})

describe('ApprovalService', () => {
  it('expires an unanswered approval and denies', async () => {
    const { store, approvalOf } = fakeStore()
    const { clock, advance } = context()
    const service = createApprovalService({
      store,
      clock,
      ids: { next: () => 'aapr_1' }
    })
    const pending = service.request(requestInput({ timeoutMs: 1000 }))
    advance(1500)
    await expect(pending).resolves.toEqual({ decision: 'denied' })
    const approval = await service.getApproval('aapr_1')
    expect(approval?.status).toBe('expired')
    expect(approvalOf('aapr_1')?.resolvedAt).toBe(1)
  })

  it('refuses to approve an approval that expired after the pending pre-check', async () => {
    const { store, approvalOf, beforeResolve } = fakeStore()
    const service = createApprovalService({
      store,
      clock: { now: () => 1000 },
      ids: { next: () => 'aapr_1' }
    })
    await store.createApproval(approvalRecord())
    beforeResolve(async () => {
      await store.expireApproval('aapr_1')
    })
    await expect(service.decide('aapr_1', 'approved')).rejects.toMatchObject({
      code: 'AGENT_APPROVAL_EXPIRED'
    })
    expect(approvalOf('aapr_1')?.status).toBe('expired')
  })

  it('does not overwrite an approval decided before the abort settles', async () => {
    const { store, approvalOf, afterResolve } = fakeStore()
    const service = createApprovalService({
      store,
      clock: { now: () => 1000 },
      ids: { next: () => 'aapr_1' }
    })
    const controller = new AbortController()
    const pending = service.request(requestInput({ signal: controller.signal }))
    await vi.waitFor(async () => {
      expect(await service.getApproval('aapr_1')).toMatchObject({ status: 'pending' })
    })
    // 决定在事务内落定后立刻中断：等待方虽收到取消，但落定结果不能被回写覆盖。
    afterResolve(() => controller.abort())
    await expect(service.decide('aapr_1', 'approved')).resolves.toBeUndefined()
    await expect(pending).resolves.toEqual({ decision: 'approved' })
    expect(approvalOf('aapr_1')?.status).toBe('approved')
  })

  it('returns the winning decision when a concurrent approve beats the timeout', async () => {
    const { store, approvalOf, beforeExpire } = fakeStore()
    const { clock, advance } = context()
    const service = createApprovalService({
      store,
      clock,
      ids: { next: () => 'aapr_1' }
    })
    const pending = service.request(requestInput({ timeoutMs: 1000 }))
    await vi.waitFor(async () => {
      expect(await service.getApproval('aapr_1')).toMatchObject({ status: 'pending' })
    })
    beforeExpire(async () => {
      await service.decide('aapr_1', 'approved')
    })
    advance(1500)
    await expect(pending).resolves.toEqual({ decision: 'approved' })
    expect(approvalOf('aapr_1')?.status).toBe('approved')
  })

  it('denies when the timeout expires the approval first', async () => {
    const { store, approvalOf } = fakeStore()
    const { clock, advance } = context()
    const service = createApprovalService({
      store,
      clock,
      ids: { next: () => 'aapr_1' }
    })
    const pending = service.request(requestInput({ timeoutMs: 1000 }))
    advance(1500)
    await expect(pending).resolves.toEqual({ decision: 'denied' })
    expect(approvalOf('aapr_1')?.status).toBe('expired')
  })

  it('denies the approval when the host cannot enter the waiting state', async () => {
    const { store, approvalOf } = fakeStore()
    const service = createApprovalService({
      store,
      clock: { now: () => 1000 },
      ids: { next: () => 'aapr_1' }
    })
    await expect(
      service.request(
        requestInput({
          onPending: async () => {
            throw new Error('transition failed')
          }
        })
      )
    ).rejects.toThrow('transition failed')
    expect(approvalOf('aapr_1')?.status).toBe('denied')
  })

  it('returns the approved decision to a waiting request', async () => {
    const { store } = fakeStore()
    const service = createApprovalService({
      store,
      clock: { now: () => 1000 },
      ids: { next: () => 'aapr_1' }
    })
    const pending = service.request(requestInput())
    await vi.waitFor(async () => {
      expect(await service.getApproval('aapr_1')).toMatchObject({ status: 'pending' })
    })
    await service.decide('aapr_1', 'approved')
    await expect(pending).resolves.toEqual({ decision: 'approved' })
  })

  it('returns a denial to a waiting request', async () => {
    const { store } = fakeStore()
    const service = createApprovalService({
      store,
      clock: { now: () => 1000 },
      ids: { next: () => 'aapr_1' }
    })
    const pending = service.request(requestInput())
    await vi.waitFor(async () => {
      expect(await service.getApproval('aapr_1')).toMatchObject({ status: 'pending' })
    })
    await expect(service.decide('aapr_1', 'denied')).resolves.toBeUndefined()
    await expect(pending).resolves.toEqual({ decision: 'denied' })
  })

  it('settles an aborted request as denied and rejects with cancellation', async () => {
    const { store } = fakeStore()
    const service = createApprovalService({
      store,
      clock: { now: () => 1000 },
      ids: { next: () => 'aapr_1' }
    })
    const controller = new AbortController()
    const pending = service.request(requestInput({ signal: controller.signal }))
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'AGENT_RUN_CANCELLED' })
    expect((await service.getApproval('aapr_1'))?.status).toBe('denied')
  })
})
