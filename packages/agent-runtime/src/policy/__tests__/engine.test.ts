import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createDefaultPolicyEngine } from '../engine'
import type { AgentDefinition, PolicyContext, ScopeBinding, ToolScope } from '../../contracts'

const definition = {
  id: 'test',
  version: '1.0.0',
  kind: 'single',
  systemPolicy: '',
  allowedTools: ['t'],
  outputSchema: z.object({}),
  proposalSchema: 'test-proposal/1',
  ambiguityPolicy: 'fail_with_questions',
  projection: null,
  limits: { maxWallTimeMs: 1000 }
} satisfies AgentDefinition

const run: PolicyContext['run'] = {
  id: 'r',
  scope: { kind: 'artProject', id: 'a1' },
  baseHashes: { artProject: 'b'.repeat(64) }
}

const scopeOf = (requiresBase: boolean, kinds: readonly string[] = ['artProject']): ToolScope => ({
  kinds,
  requiresBase,
  resolveBinding: async () => {
    throw new Error('policy decisions never resolve bindings')
  }
})

const toolOf = (overrides: Partial<PolicyContext['tool']> = {}): PolicyContext['tool'] => ({
  id: 't',
  sideEffect: 'read',
  approval: 'never',
  proof: 'none',
  ...overrides
})

const bindingOf = (
  rootScope: ScopeBinding['rootScope'],
  resource: ScopeBinding['resource']
): ScopeBinding => ({
  rootScope,
  resource
})

const decide = (
  tool: PolicyContext['tool'],
  binding: ScopeBinding | null,
  permission?: PolicyContext['permission']
) =>
  createDefaultPolicyEngine().decide({
    run,
    tool,
    binding,
    definition,
    ...(permission === undefined ? {} : { permission })
  })

describe('default policy engine', () => {
  it('denies a binding that points at another project', () => {
    expect(
      decide(
        toolOf({ scope: scopeOf(true) }),
        bindingOf(
          { kind: 'artProject', id: 'a2' },
          { kind: 'artProject', id: 'a2', baseHash: 'b'.repeat(64) }
        )
      )
    ).toEqual({ outcome: 'deny', rule: 'SCOPE_KIND', code: 'TOOL_SCOPE_DENIED' })
  })

  it('denies a binding whose root scope kind differs from the run scope', () => {
    expect(
      decide(
        toolOf({ scope: scopeOf(false) }),
        bindingOf({ kind: 'live2dProject', id: 'a1' }, { kind: 'layer', id: 'L1', baseHash: null })
      )
    ).toEqual({ outcome: 'deny', rule: 'SCOPE_KIND', code: 'TOOL_SCOPE_DENIED' })
  })

  it('denies a base hash that differs from the run state hash', () => {
    expect(
      decide(
        toolOf({ sideEffect: 'workspace-write', scope: scopeOf(true) }),
        bindingOf({ kind: 'artProject', id: 'a1' }, { kind: 'layer', id: 'L9', baseHash: 'c'.repeat(64) })
      )
    ).toEqual({ outcome: 'deny', rule: 'SCOPE_BASE_MISMATCH', code: 'TOOL_BASE_MISMATCH' })
  })

  it('denies when a nested resource resolves to another project', () => {
    expect(
      decide(
        toolOf({ scope: scopeOf(true) }),
        bindingOf({ kind: 'artProject', id: 'a2' }, { kind: 'layer', id: 'L1', baseHash: 'b'.repeat(64) })
      )
    ).toEqual({ outcome: 'deny', rule: 'SCOPE_KIND', code: 'TOOL_SCOPE_DENIED' })
  })

  it('denies when resolveBinding failed (binding is null)', () => {
    expect(decide(toolOf({ scope: scopeOf(false) }), null)).toEqual({
      outcome: 'deny',
      rule: 'SCOPE_KIND',
      code: 'TOOL_SCOPE_DENIED'
    })
  })

  it('denies when the run carries no base hash for the root scope', () => {
    const engine = createDefaultPolicyEngine()
    expect(
      engine.decide({
        run: { ...run, baseHashes: {} },
        tool: toolOf({ scope: scopeOf(true) }),
        binding: bindingOf(
          { kind: 'artProject', id: 'a1' },
          { kind: 'layer', id: 'L1', baseHash: 'b'.repeat(64) }
        ),
        definition
      })
    ).toEqual({ outcome: 'deny', rule: 'SCOPE_BASE_REQUIRED', code: 'TOOL_BASE_REQUIRED' })
  })

  it('allows a matching binding within the run scope', () => {
    expect(
      decide(
        toolOf({ scope: scopeOf(true) }),
        bindingOf({ kind: 'artProject', id: 'a1' }, { kind: 'layer', id: 'L1', baseHash: 'b'.repeat(64) })
      )
    ).toEqual({ outcome: 'allow', rule: 'DEFAULT_ALLOW' })
  })

  it('ignores binding state for tools without a declared scope', () => {
    expect(decide(toolOf(), null)).toEqual({ outcome: 'allow', rule: 'DEFAULT_ALLOW' })
  })

  it('requires approval with proof for proof-required tools', () => {
    expect(decide(toolOf({ proof: 'required' }), null)).toEqual({
      outcome: 'require_approval',
      rule: 'PROOF_REQUIRED',
      requiresProof: true
    })
  })

  it('prefers the proof requirement over the approval declaration', () => {
    expect(decide(toolOf({ proof: 'required', approval: 'always' }), null)).toEqual({
      outcome: 'require_approval',
      rule: 'PROOF_REQUIRED',
      requiresProof: true
    })
  })

  it('requires approval for always without proof', () => {
    expect(decide(toolOf({ approval: 'always' }), null)).toEqual({
      outcome: 'require_approval',
      rule: 'APPROVAL_ALWAYS',
      requiresProof: false
    })
  })

  it('requires approval for policy writes and external effects', () => {
    expect(decide(toolOf({ sideEffect: 'workspace-write', approval: 'policy' }), null)).toEqual({
      outcome: 'require_approval',
      rule: 'APPROVAL_POLICY_WRITE',
      requiresProof: false
    })
    expect(decide(toolOf({ sideEffect: 'external', approval: 'policy' }), null)).toEqual({
      outcome: 'require_approval',
      rule: 'APPROVAL_POLICY_WRITE',
      requiresProof: false
    })
  })

  it('allows policy+proposal and never approval writes', () => {
    expect(decide(toolOf({ sideEffect: 'proposal', approval: 'policy' }), null)).toEqual({
      outcome: 'allow',
      rule: 'DEFAULT_ALLOW'
    })
    expect(decide(toolOf({ sideEffect: 'workspace-write', approval: 'never' }), null)).toEqual({
      outcome: 'allow',
      rule: 'DEFAULT_ALLOW'
    })
  })

  it('denies a tool whose host capability is denied', () => {
    expect(
      decide(toolOf(), null, {
        capabilities: ['network'],
        decision: 'deny'
      })
    ).toEqual({ outcome: 'deny', rule: 'PERMISSION_DENIED', code: 'PERMISSION_DENIED' })
  })

  it('requires approval when a host capability asks', () => {
    expect(
      decide(toolOf(), null, {
        capabilities: ['network', 'commands'],
        decision: 'ask'
      })
    ).toEqual({ outcome: 'require_approval', rule: 'PERMISSION_ASK', requiresProof: false })
  })

  it('does not let permission allow weaken tool approval rules', () => {
    expect(
      decide(toolOf({ approval: 'always' }), null, {
        capabilities: ['network'],
        decision: 'allow'
      })
    ).toEqual({ outcome: 'require_approval', rule: 'APPROVAL_ALWAYS', requiresProof: false })
  })

  it('keeps proof requirements above permission asks', () => {
    expect(
      decide(toolOf({ proof: 'required' }), null, {
        capabilities: ['network'],
        decision: 'ask'
      })
    ).toEqual({ outcome: 'require_approval', rule: 'PROOF_REQUIRED', requiresProof: true })
  })
})
