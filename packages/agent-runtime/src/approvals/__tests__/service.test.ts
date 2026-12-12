import { describe, expect, it, vi } from 'vitest'
import { createApprovalService } from '../service'
import type { AgentRunStore, PendingApproval } from '../../contracts'

type ProofRow = {
  id: string
  approvalId: string
  toolCallId: string
  stateHash: string
  contentHash: string
  status: 'minted' | 'consumed' | 'expired'
  createdAt: number
  expiresAt: number
  consumedAt: number | null
}

function fakeStore() {
  const approvals = new Map<string, PendingApproval>()
  const proofs = new Map<string, ProofRow>()
  let seq = 0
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
    async resolveApprovalWithProof(id: string, decision: 'approved' | 'denied', proof: ProofRow | null) {
      const hook = beforeResolve
      beforeResolve = null
      if (hook) await hook()
      const current = approvals.get(id)
      if (!current || current.status !== 'pending') {
        return { kind: 'not_pending' as const, status: current?.status ?? null }
      }
      approvals.set(id, { ...current, status: decision, resolvedAt: 1 })
      if (decision === 'approved' && proof) proofs.set(proof.id, proof)
      afterResolve?.()
      return { kind: 'resolved' as const }
    },
    async resolveApproval(id: string, decision: 'approved' | 'denied') {
      await store.resolveApprovalWithProof(id, decision, null)
    },
    async expireApproval(id: string) {
      const hook = beforeExpire
      beforeExpire = null
      if (hook) await hook()
      const current = approvals.get(id)
      if (!current) throw new Error('missing approval')
      if (current.status !== 'pending') return
      approvals.set(id, { ...current, status: 'expired', resolvedAt: 1 })
    },
    async createApprovalProof(record: ProofRow) {
      proofs.set(record.id, record)
    },
    async findApprovalProof(id: string) {
      return proofs.get(id) ?? null
    },
    async findApprovalProofByApproval(approvalId: string) {
      return [...proofs.values()].find((record) => record.approvalId === approvalId) ?? null
    },
    async consumeApprovalProof(
      id: string,
      bindings: { toolCallId: string; stateHash: string; contentHash: string }
    ) {
      const proof = proofs.get(id)
      if (!proof) throw new Error('missing proof')
      if (proof.status === 'consumed') {
        throw Object.assign(new Error('reused'), { code: 'AGENT_APPROVAL_PROOF_REUSED' })
      }
      if (proof.status === 'expired') {
        throw Object.assign(new Error('expired'), { code: 'AGENT_APPROVAL_EXPIRED' })
      }
      if (
        proof.toolCallId !== bindings.toolCallId ||
        proof.stateHash !== bindings.stateHash ||
        proof.contentHash !== bindings.contentHash
      ) {
        throw Object.assign(new Error('mismatch'), { code: 'AGENT_APPROVAL_SCOPE_MISMATCH' })
      }
      proofs.set(id, { ...proof, status: 'consumed' })
    }
  }
  return {
    store: store as unknown as AgentRunStore,
    proofs,
    approvalOf: (id: string) => approvals.get(id) ?? null,
    nextId: () => `aprf_${++seq}`,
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
  requiresProof: true,
  inputHash: 'a'.repeat(64),
  stateHash: 'b'.repeat(64),
  contentHash: 'c'.repeat(64),
  createdAt: 1,
  resolvedAt: null,
  ...overrides
})

describe('ApprovalService', () => {
  it('expires an unanswered approval and denies', async () => {
    const { store, approvalOf } = fakeStore()
    const { clock, advance } = context()
    const service = createApprovalService({
      store,
      clock,
      ids: { next: (kind) => (kind === 'agentApproval' ? 'aapr_1' : 'aprf_1') }
    })
    const pending = service.request({
      runId: 'arun_1',
      toolCallRecordId: 'atin_1',
      toolId: 't',
      toolCallId: 'c1',
      inputHash: 'a'.repeat(64),
      stateHash: 'b'.repeat(64),
      contentHash: 'c'.repeat(64),
      requiresProof: false,
      timeoutMs: 1000,
      signal: new AbortController().signal
    })
    advance(1500)
    await expect(pending).resolves.toEqual({ decision: 'denied', proofId: null })
    const approval = await service.getApproval('aapr_1')
    expect(approval?.status).toBe('expired')
    expect(approvalOf('aapr_1')?.resolvedAt).toBe(1)
  })

  it('mints the proof from server-computed hashes', async () => {
    const { store, proofs } = fakeStore()
    const service = createApprovalService({
      store,
      clock: { now: () => 1000 },
      ids: { next: () => 'aprf_1' }
    })
    await store.createApproval(approvalRecord())
    const result = await service.decide('aapr_1', 'approved')
    expect(result.proofId).toBe('aprf_1')
    expect(proofs.get('aprf_1')).toMatchObject({
      approvalId: 'aapr_1',
      toolCallId: 'c1',
      stateHash: 'b'.repeat(64),
      contentHash: 'c'.repeat(64),
      status: 'minted',
      createdAt: 1000,
      expiresAt: 601_000
    })
  })

  it('refuses to mint a proof when the approval has no bound hashes', async () => {
    const { store, approvalOf } = fakeStore()
    const service = createApprovalService({
      store,
      clock: { now: () => 1000 },
      ids: { next: () => 'aprf_1' }
    })
    await store.createApproval(approvalRecord({ id: 'aapr_2', stateHash: null, contentHash: null }))
    await expect(service.decide('aapr_2', 'approved')).rejects.toMatchObject({
      code: 'AGENT_APPROVAL_PROOF_INVALID'
    })
    expect(approvalOf('aapr_2')?.status).toBe('pending')
  })

  it('refuses to mint a proof without a bound tool call id', async () => {
    const { store } = fakeStore()
    const service = createApprovalService({
      store,
      clock: { now: () => 1000 },
      ids: { next: () => 'aprf_1' }
    })
    await store.createApproval(approvalRecord({ id: 'aapr_3', toolCallId: '' }))
    await expect(service.decide('aapr_3', 'approved')).rejects.toMatchObject({
      code: 'AGENT_APPROVAL_PROOF_INVALID'
    })
  })

  it('refuses to approve an approval that expired after the pending pre-check', async () => {
    const { store, proofs, approvalOf, beforeResolve } = fakeStore()
    const service = createApprovalService({
      store,
      clock: { now: () => 1000 },
      ids: { next: () => 'aprf_race' }
    })
    await store.createApproval(approvalRecord())
    beforeResolve(async () => {
      await store.expireApproval('aapr_1')
    })
    await expect(service.decide('aapr_1', 'approved')).rejects.toMatchObject({
      code: 'AGENT_APPROVAL_EXPIRED'
    })
    expect(approvalOf('aapr_1')?.status).toBe('expired')
    expect(proofs.size).toBe(0)
  })

  it('does not overwrite an approval decided before the abort settles', async () => {
    const { store, proofs, approvalOf, afterResolve } = fakeStore()
    const service = createApprovalService({
      store,
      clock: { now: () => 1000 },
      ids: { next: (kind) => (kind === 'agentApproval' ? 'aapr_1' : 'aprf_1') }
    })
    const controller = new AbortController()
    const pending = service.request({
      runId: 'arun_1',
      toolCallRecordId: 'atin_1',
      toolId: 't',
      toolCallId: 'c1',
      inputHash: 'a'.repeat(64),
      stateHash: 'b'.repeat(64),
      contentHash: 'c'.repeat(64),
      requiresProof: true,
      timeoutMs: 600_000,
      signal: controller.signal
    })
    await vi.waitFor(async () => {
      expect(await service.getApproval('aapr_1')).toMatchObject({ status: 'pending' })
    })
    // 决定在事务内落定后立刻中断：等待方先收到取消，但落定结果与 proof 都不能被回写覆盖，
    // 请求结果按审批行对账为批准并带回已铸 proof。
    afterResolve(() => controller.abort())
    await expect(service.decide('aapr_1', 'approved')).resolves.toEqual({ proofId: 'aprf_1' })
    await expect(pending).resolves.toEqual({ decision: 'approved', proofId: 'aprf_1' })
    expect(approvalOf('aapr_1')?.status).toBe('approved')
    expect(proofs.size).toBe(1)
  })

  it('returns the winning decision when a concurrent approve beats the timeout', async () => {
    const { store, proofs, approvalOf, beforeExpire } = fakeStore()
    const { clock, advance } = context()
    const service = createApprovalService({
      store,
      clock,
      ids: { next: (kind) => (kind === 'agentApproval' ? 'aapr_1' : 'aprf_1') }
    })
    const pending = service.request({
      runId: 'arun_1',
      toolCallRecordId: 'atin_1',
      toolId: 't',
      toolCallId: 'c1',
      inputHash: 'a'.repeat(64),
      stateHash: 'b'.repeat(64),
      contentHash: 'c'.repeat(64),
      requiresProof: true,
      timeoutMs: 1000,
      signal: new AbortController().signal
    })
    await vi.waitFor(async () => {
      expect(await service.getApproval('aapr_1')).toMatchObject({ status: 'pending' })
    })
    beforeExpire(async () => {
      await service.decide('aapr_1', 'approved')
    })
    advance(1500)
    await expect(pending).resolves.toEqual({ decision: 'approved', proofId: 'aprf_1' })
    expect(approvalOf('aapr_1')?.status).toBe('approved')
    expect([...proofs.values()].filter((record) => record.approvalId === 'aapr_1')).toHaveLength(1)
  })

  it('denies without a proof when the timeout expires the approval first', async () => {
    const { store, proofs, approvalOf } = fakeStore()
    const { clock, advance } = context()
    const service = createApprovalService({
      store,
      clock,
      ids: { next: (kind) => (kind === 'agentApproval' ? 'aapr_1' : 'aprf_1') }
    })
    const pending = service.request({
      runId: 'arun_1',
      toolCallRecordId: 'atin_1',
      toolId: 't',
      toolCallId: 'c1',
      inputHash: 'a'.repeat(64),
      stateHash: 'b'.repeat(64),
      contentHash: 'c'.repeat(64),
      requiresProof: true,
      timeoutMs: 1000,
      signal: new AbortController().signal
    })
    advance(1500)
    await expect(pending).resolves.toEqual({ decision: 'denied', proofId: null })
    expect(approvalOf('aapr_1')?.status).toBe('expired')
    expect(proofs.size).toBe(0)
  })

  it('denies the approval when the host cannot enter the waiting state', async () => {
    const { store, proofs, approvalOf } = fakeStore()
    const service = createApprovalService({
      store,
      clock: { now: () => 1000 },
      ids: { next: () => 'aapr_1' }
    })
    await expect(
      service.request({
        runId: 'arun_1',
        toolCallRecordId: 'atin_1',
        toolId: 't',
        toolCallId: 'c1',
        inputHash: 'a'.repeat(64),
        stateHash: 'b'.repeat(64),
        contentHash: 'c'.repeat(64),
        requiresProof: true,
        timeoutMs: 600_000,
        signal: new AbortController().signal,
        onPending: async () => {
          throw new Error('transition failed')
        }
      })
    ).rejects.toThrow('transition failed')
    expect(approvalOf('aapr_1')?.status).toBe('denied')
    expect(proofs.size).toBe(0)
  })

  it('returns the minted proof to a waiting request', async () => {
    const { store } = fakeStore()
    const service = createApprovalService({
      store,
      clock: { now: () => 1000 },
      ids: { next: (kind) => (kind === 'agentApproval' ? 'aapr_1' : 'aprf_1') }
    })
    const pending = service.request({
      runId: 'arun_1',
      toolCallRecordId: 'atin_1',
      toolId: 't',
      toolCallId: 'c1',
      inputHash: 'a'.repeat(64),
      stateHash: 'b'.repeat(64),
      contentHash: 'c'.repeat(64),
      requiresProof: true,
      timeoutMs: 600_000,
      signal: new AbortController().signal
    })
    await vi.waitFor(async () => {
      expect(await service.getApproval('aapr_1')).toMatchObject({ status: 'pending' })
    })
    await service.decide('aapr_1', 'approved')
    await expect(pending).resolves.toEqual({ decision: 'approved', proofId: 'aprf_1' })
  })

  it('returns a denial without a proof', async () => {
    const { store } = fakeStore()
    const service = createApprovalService({
      store,
      clock: { now: () => 1000 },
      ids: { next: (kind) => (kind === 'agentApproval' ? 'aapr_1' : 'aprf_1') }
    })
    const pending = service.request({
      runId: 'arun_1',
      toolCallRecordId: 'atin_1',
      toolId: 't',
      toolCallId: 'c1',
      inputHash: 'a'.repeat(64),
      stateHash: 'b'.repeat(64),
      contentHash: 'c'.repeat(64),
      requiresProof: true,
      timeoutMs: 600_000,
      signal: new AbortController().signal
    })
    await vi.waitFor(async () => {
      expect(await service.getApproval('aapr_1')).toMatchObject({ status: 'pending' })
    })
    await expect(service.decide('aapr_1', 'denied')).resolves.toEqual({ proofId: null })
    await expect(pending).resolves.toEqual({ decision: 'denied', proofId: null })
  })

  it('settles an aborted request as denied and rejects with cancellation', async () => {
    const { store } = fakeStore()
    const service = createApprovalService({
      store,
      clock: { now: () => 1000 },
      ids: { next: () => 'aapr_1' }
    })
    const controller = new AbortController()
    const pending = service.request({
      runId: 'arun_1',
      toolCallRecordId: 'atin_1',
      toolId: 't',
      toolCallId: 'c1',
      inputHash: 'a'.repeat(64),
      stateHash: 'b'.repeat(64),
      contentHash: 'c'.repeat(64),
      requiresProof: false,
      timeoutMs: 600_000,
      signal: controller.signal
    })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'AGENT_RUN_CANCELLED' })
    expect((await service.getApproval('aapr_1'))?.status).toBe('denied')
  })

  it('consumes a proof exactly once', async () => {
    const { store, nextId } = fakeStore()
    const service = createApprovalService({ store, clock: { now: () => 1000 }, ids: { next: nextId } })
    const bindings = { toolCallId: 'c1', stateHash: 'a'.repeat(64), contentHash: 'b'.repeat(64) }
    await store.createApprovalProof({
      id: 'aprf_x',
      approvalId: 'aapr_x',
      toolCallId: 'c1',
      stateHash: 'a'.repeat(64),
      contentHash: 'b'.repeat(64),
      status: 'minted',
      createdAt: 1,
      expiresAt: 10_000,
      consumedAt: null
    } as never)
    await service.consumeProof('aprf_x', bindings)
    await expect(service.consumeProof('aprf_x', bindings)).rejects.toMatchObject({
      code: 'AGENT_APPROVAL_PROOF_REUSED'
    })
  })
})
