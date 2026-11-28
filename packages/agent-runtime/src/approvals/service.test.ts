import { describe, expect, it, vi } from 'vitest'
import { createApprovalService } from './service'
import type { AgentRunStore, PendingApproval } from '../contracts'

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
  const store = {
    async createApproval(record: PendingApproval) {
      approvals.set(record.id, record)
    },
    async getApproval(id: string) {
      return approvals.get(id) ?? null
    },
    async resolveApproval(id: string, decision: 'approved' | 'denied') {
      const current = approvals.get(id)
      if (!current) throw new Error('missing approval')
      approvals.set(id, { ...current, status: decision, resolvedAt: 1 })
    },
    async expireApproval(id: string) {
      const current = approvals.get(id)
      if (!current) throw new Error('missing approval')
      approvals.set(id, { ...current, status: 'expired', resolvedAt: 1 })
    },
    async createApprovalProof(record: ProofRow) {
      proofs.set(record.id, record)
    },
    async findApprovalProof(id: string) {
      return proofs.get(id) ?? null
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
    nextId: () => `aprf_${++seq}`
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
