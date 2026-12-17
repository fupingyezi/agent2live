import { describe, expect, it } from 'vitest'
import { ERROR_REGISTRY, buildProblem, getErrorDefinition, problemDetailsSchema } from '../errors'
import { acceptGenerationCandidateInputSchema, artVersionListQuerySchema } from '../api'

const base = {
  requestId: 'req_01J0000000000000000000000',
  traceId: 'trc_01J0000000000000000000000',
  supportId: 'req_01J0000000000000000000000',
  instance: '/api/v1/health'
}

describe('error registry', () => {
  it('has a complete definition for every code', () => {
    for (const [key, def] of Object.entries(ERROR_REGISTRY)) {
      expect(def.code).toBe(key)
      expect(def.httpStatus).toBeGreaterThanOrEqual(400)
      expect(def.messageKey).toMatch(/^errors\./)
      expect(def.detailsSchema).toBeDefined()
      expect([
        'none',
        'fix_input',
        'reload',
        'refresh_resource',
        'unlock_block',
        'retry',
        'open_settings',
        'reauth',
        'choose_other',
        'contact_support'
      ]).toContain(def.userAction)
    }
  })

  it('builds RFC 9457-shaped problem details with stable fields', () => {
    const problem = buildProblem({
      ...base,
      code: 'RESOURCE_NOT_FOUND',
      detail: 'missing',
      details: { resource: 'character' }
    })
    expect(problem.schemaVersion).toBe('error/1')
    expect(problem.status).toBe(404)
    expect(problem.error.code).toBe('RESOURCE_NOT_FOUND')
    expect(problem.retryable).toBe(false)
    expect(problem.error.fieldErrors).toEqual([])
    expect(problemDetailsSchema.parse(problem)).toEqual(problem)
  })

  it('maps unknown codes to SYS_INTERNAL and never leaks supplied detail or details', () => {
    const problem = buildProblem({
      ...base,
      code: 'NOT_A_REAL_CODE',
      detail: 'sk-secret /Users/alice/private',
      details: { apiKey: 'sk-secret' }
    })
    expect(problem.status).toBe(500)
    expect(problem.error.code).toBe('SYS_INTERNAL')
    expect(JSON.stringify(problem)).not.toContain('sk-secret')
    expect(JSON.stringify(problem)).not.toContain('/Users/alice')
  })

  it('rejects details outside the registered whitelist', () => {
    expect(() =>
      buildProblem({
        ...base,
        code: 'RESOURCE_NOT_FOUND',
        details: { prompt: 'should not be serialized' }
      })
    ).toThrow(/details/i)
  })

  it('validates field errors and retry hints', () => {
    const problem = buildProblem({
      ...base,
      code: 'VALIDATION_FAILED',
      fieldErrors: [{ path: 'title', code: 'required', messageKey: 'validation.required' }],
      retryAfterMs: 1500
    })
    expect(problem.error.fieldErrors).toHaveLength(1)
    expect(problem.retryAfterMs).toBe(1500)
  })

  it('registers Phase 1 domain errors with stable retry semantics', () => {
    const codes = [
      'PRECONDITION_REQUIRED',
      'IDEMPOTENCY_KEY_REQUIRED',
      'IDEMPOTENCY_KEY_REUSED',
      'CHARACTER_BRIEF_IMMUTABLE',
      'CHARACTER_BRIEF_NOT_FOUND',
      'CHARACTER_BRIEF_INPUT_CONFLICT',
      'CHARACTER_BRIEF_STALE',
      'PROMPT_REFERENCE_SET_INVALID',
      'PROMPT_INPUT_EMPTY',
      'PROMPT_BASE_STALE',
      'PROMPT_BLOCK_LOCKED',
      'PROMPT_DRAFT_REQUIRED',
      'PROMPT_VERSION_IMMUTABLE',
      'PROMPT_REFERENCE_LIMIT',
      'PROMPT_LENGTH_EXCEEDS_LIMIT',
      'PROMPT_OPERATION_INVALID',
      'PROMPT_OPERATION_STALE',
      'PROMPT_BRIEF_PROJECTION_STALE',
      'PROMPT_REVERSE_INVALID_OUTPUT',
      'PROMPT_REVERSE_STALE',
      'PROMPT_REVERSE_RESOLVED',
      'PROMPT_SUGGESTION_INVALID_OUTPUT',
      'PROMPT_SUGGESTION_RESOLVED',
      'PROMPT_DRAFT_EXISTS',
      'PROMPT_INPUT_REQUIRED',
      'PROMPT_INPUT_MISMATCH',
      'PROMPT_REQUIREMENT_UNCOVERED',
      'PROMPT_VERSION_REQUIRED',
      'ART_ACTIVE_VERSION_CHANGED',
      'ART_VERSION_IMMUTABLE',
      'ART_IMAGE_INVALID',
      'ART_CANDIDATE_NOT_ACCEPTABLE',
      'FORK_BRANCH_CONFLICT',
      'FORK_SOURCE_UNCOMMITTED',
      'JOB_CANCEL_NOT_ALLOWED',
      'JOB_LEASE_LOST',
      'PROVIDER_NOT_CONFIGURED',
      'PROVIDER_CAPABILITY_UNSUPPORTED',
      'BACKUP_FAILED',
      'BACKUP_NOT_READY',
      'BACKUP_TOO_LARGE',
      'ASSET_INVALID',
      'ASSET_TOO_LARGE',
      'ASSET_NOT_FOUND',
      'PROJECT_HAS_ACTIVE_JOBS',
      'RESOURCE_DELETED',
      'ROW_VERSION_CONFLICT'
    ] as const
    for (const code of codes) {
      const definition = getErrorDefinition(code)
      expect(definition.code).toBe(code)
      expect(definition.detailsSchema).toBeDefined()
    }
    expect(getErrorDefinition('ART_ACTIVE_VERSION_CHANGED')).toMatchObject({
      httpStatus: 409,
      category: 'conflict',
      retryable: false,
      userAction: 'refresh_resource'
    })
    expect(getErrorDefinition('PROMPT_BLOCK_LOCKED')).toMatchObject({
      httpStatus: 423,
      category: 'conflict',
      retryable: false,
      userAction: 'unlock_block'
    })
    expect(getErrorDefinition('CHARACTER_BRIEF_IMMUTABLE')).toMatchObject({
      httpStatus: 409,
      category: 'conflict',
      retryable: false
    })
    expect(getErrorDefinition('PROMPT_REFERENCE_SET_INVALID')).toMatchObject({
      httpStatus: 422,
      category: 'validation',
      retryable: false
    })
    expect(getErrorDefinition('JOB_CANCEL_NOT_ALLOWED')).toMatchObject({
      httpStatus: 409,
      category: 'conflict',
      retryable: false
    })
  })

  it('registers the snapshot store wiring failure as an internal error', () => {
    expect(getErrorDefinition('SNAPSHOT_STORE_REQUIRED')).toMatchObject({
      httpStatus: 500,
      category: 'internal',
      retryable: false,
      severity: 'error',
      userAction: 'contact_support',
      messageKey: 'errors.snapshotStoreRequired'
    })
  })

  it('registers the candidate acceptance conflict with CAS semantics', () => {
    expect(getErrorDefinition('ART_CANDIDATE_NOT_ACCEPTABLE')).toMatchObject({
      httpStatus: 409,
      category: 'conflict',
      retryable: false
    })
  })

  it('registers policy error codes', () => {
    expect(ERROR_REGISTRY.TOOL_SCOPE_DENIED.httpStatus).toBe(403)
    expect(ERROR_REGISTRY.TOOL_BASE_REQUIRED.httpStatus).toBe(409)
    expect(ERROR_REGISTRY.AGENT_APPROVAL_PROOF_REUSED.httpStatus).toBe(409)
  })

  it('registers pipeline error codes', () => {
    expect(getErrorDefinition('AGENT_PIPELINE_FAILED')).toMatchObject({
      httpStatus: 409,
      category: 'conflict',
      retryable: false
    })
    expect(getErrorDefinition('AGENT_PIPELINE_REPLAY_MISMATCH')).toMatchObject({
      httpStatus: 409,
      category: 'conflict',
      retryable: false
    })
    expect(getErrorDefinition('AGENT_PIPELINE_OUTPUT_INVALID')).toMatchObject({
      httpStatus: 422,
      category: 'validation',
      retryable: false
    })
  })

  it('registers session, lease and causation errors', () => {
    expect(getErrorDefinition('AGENT_SESSION_NOT_FOUND')).toMatchObject({
      httpStatus: 404,
      category: 'not_found',
      retryable: false,
      severity: 'warning',
      userAction: 'none'
    })
    expect(getErrorDefinition('AGENT_SESSION_SCOPE_MISMATCH')).toMatchObject({
      httpStatus: 409,
      category: 'conflict',
      retryable: false,
      severity: 'warning',
      userAction: 'refresh_resource'
    })
    expect(getErrorDefinition('AGENT_LEASE_LOST')).toMatchObject({
      httpStatus: 409,
      category: 'conflict',
      retryable: false,
      severity: 'error',
      userAction: 'retry'
    })
    expect(getErrorDefinition('AGENT_CAUSE_NOT_TERMINAL')).toMatchObject({
      httpStatus: 409,
      category: 'conflict',
      retryable: false,
      severity: 'warning',
      userAction: 'choose_other'
    })
  })

  it('scopes session, lease and causation details', () => {
    const lease = buildProblem({
      ...base,
      code: 'AGENT_LEASE_LOST',
      details: { runId: 'arun_01H' }
    })
    expect(lease.status).toBe(409)
    expect(lease.error.details).toEqual({ runId: 'arun_01H' })
    expect(() =>
      buildProblem({ ...base, code: 'AGENT_CAUSE_NOT_TERMINAL', details: { prompt: 'leak' } })
    ).toThrow(/details/i)
  })

  it('requires explicit confirmation before a billable provider probe', () => {
    expect(getErrorDefinition('PROVIDER_BILLABLE_CONFIRMATION_REQUIRED')).toMatchObject({
      httpStatus: 422,
      category: 'validation',
      retryable: false,
      severity: 'warning',
      userAction: 'fix_input'
    })
  })

  it('parses candidate acceptance and art version list query inputs', () => {
    expect(acceptGenerationCandidateInputSchema.parse({ expectedActiveArtVersionId: null })).toEqual({
      expectedActiveArtVersionId: null
    })
    expect(() => acceptGenerationCandidateInputSchema.parse({})).toThrow()
    expect(artVersionListQuerySchema.parse({})).toEqual({ limit: 50 })
    expect(artVersionListQuerySchema.parse({ limit: '10' })).toEqual({ limit: 10 })
    expect(() => artVersionListQuerySchema.parse({ limit: 0 })).toThrow()
    expect(() => artVersionListQuerySchema.parse({ limit: 101 })).toThrow()
    expect(() => artVersionListQuerySchema.parse({ extra: true })).toThrow()
  })
})

describe('live2d error codes', () => {
  const hashA = 'a'.repeat(64)
  const hashB = 'b'.repeat(64)

  it('registers Live2D version and edit conflicts as non-retryable', () => {
    const codes = [
      'LIVE2D_SOURCE_UNAVAILABLE',
      'LIVE2D_VERSION_MISMATCH',
      'LIVE2D_VERSION_ALREADY_EXISTS',
      'LIVE2D_EDIT_RUN_STALE',
      'LIVE2D_EDIT_RUN_NOT_READY',
      'LIVE2D_RIG_REBIND_REQUIRED'
    ] as const
    for (const code of codes) {
      expect(getErrorDefinition(code)).toMatchObject({
        code,
        httpStatus: 409,
        category: 'conflict',
        retryable: false
      })
      expect(getErrorDefinition(code).messageKey).toMatch(/^errors\./)
    }
  })

  it('scopes version creation conflicts to the project and source version', () => {
    const source = buildProblem({
      ...base,
      code: 'LIVE2D_SOURCE_UNAVAILABLE',
      details: { artProjectId: 'artp_01H' }
    })
    expect(source.status).toBe(409)
    expect(source.error.details).toEqual({ artProjectId: 'artp_01H' })

    const mismatch = buildProblem({
      ...base,
      code: 'LIVE2D_VERSION_MISMATCH',
      details: { expectedProjectVersionId: 'l2dpv_01H', actualProjectVersionId: 'l2dpv_02H' }
    })
    expect(mismatch.error.details).toEqual({
      expectedProjectVersionId: 'l2dpv_01H',
      actualProjectVersionId: 'l2dpv_02H'
    })

    const duplicate = buildProblem({
      ...base,
      code: 'LIVE2D_VERSION_ALREADY_EXISTS',
      details: { sourceArtVersionId: 'av_01H', existingVersionId: 'l2dpv_01H' }
    })
    expect(duplicate.error.details).toEqual({
      sourceArtVersionId: 'av_01H',
      existingVersionId: 'l2dpv_01H'
    })
  })

  it('scopes edit run staleness and readiness to hashes and status', () => {
    const stale = buildProblem({
      ...base,
      code: 'LIVE2D_EDIT_RUN_STALE',
      details: { runId: 'l2drun_01H', baseContentHash: hashA, currentContentHash: hashB }
    })
    expect(stale.status).toBe(409)
    expect(stale.error.details).toEqual({
      runId: 'l2drun_01H',
      baseContentHash: hashA,
      currentContentHash: hashB
    })

    const notReady = buildProblem({
      ...base,
      code: 'LIVE2D_EDIT_RUN_NOT_READY',
      details: { runId: 'l2drun_01H', status: 'failed' }
    })
    expect(notReady.error.details).toEqual({ runId: 'l2drun_01H', status: 'failed' })

    expect(() =>
      buildProblem({
        ...base,
        code: 'LIVE2D_EDIT_RUN_NOT_READY',
        details: { runId: 'l2drun_01H', status: 'queued' }
      })
    ).toThrow(/details/i)
    expect(() =>
      buildProblem({
        ...base,
        code: 'LIVE2D_EDIT_RUN_STALE',
        details: { runId: 'l2drun_01H', baseContentHash: 'not-a-hash', currentContentHash: hashB }
      })
    ).toThrow(/details/i)
  })

  it('scopes rig rebind hashes and rejects extra detail fields', () => {
    const rebind = buildProblem({
      ...base,
      code: 'LIVE2D_RIG_REBIND_REQUIRED',
      details: {
        projectVersionId: 'l2dpv_01H',
        layerContentHash: hashA,
        rigLayerContentHash: hashB
      }
    })
    expect(rebind.error.details).toEqual({
      projectVersionId: 'l2dpv_01H',
      layerContentHash: hashA,
      rigLayerContentHash: hashB
    })
    expect(() =>
      buildProblem({
        ...base,
        code: 'LIVE2D_RIG_REBIND_REQUIRED',
        details: {
          projectVersionId: 'l2dpv_01H',
          layerContentHash: hashA,
          rigLayerContentHash: hashB,
          reason: 'leak'
        }
      })
    ).toThrow(/details/i)
    expect(() =>
      buildProblem({
        ...base,
        code: 'LIVE2D_VERSION_ALREADY_EXISTS',
        details: { sourceArtVersionId: 'av_01H' }
      })
    ).toThrow(/details/i)
  })
})

describe('live2d audit error codes', () => {
  const hashA = 'a'.repeat(64)
  const hashB = 'b'.repeat(64)

  it('registers preparation audit conflicts and provider failures', () => {
    expect(getErrorDefinition('LIVE2D_AUDIT_INCOMPLETE')).toMatchObject({
      code: 'LIVE2D_AUDIT_INCOMPLETE',
      httpStatus: 409,
      category: 'conflict',
      retryable: false,
      severity: 'warning',
      messageKey: 'errors.live2dAuditIncomplete',
      userAction: 'fix_input',
      title: '适用性检查未完成'
    })
    expect(getErrorDefinition('LIVE2D_AUDIT_STALE')).toMatchObject({
      code: 'LIVE2D_AUDIT_STALE',
      httpStatus: 409,
      category: 'conflict',
      retryable: false,
      severity: 'warning',
      messageKey: 'errors.live2dAuditStale',
      userAction: 'refresh_resource',
      title: '适用性检查已过期'
    })
    expect(getErrorDefinition('LIVE2D_AUDIT_CONSENT_REQUIRED')).toMatchObject({
      code: 'LIVE2D_AUDIT_CONSENT_REQUIRED',
      httpStatus: 409,
      category: 'conflict',
      retryable: false,
      severity: 'warning',
      messageKey: 'errors.live2dAuditConsentRequired',
      userAction: 'fix_input',
      title: '需要视觉检测授权'
    })
    expect(getErrorDefinition('LIVE2D_AUDIT_PROVIDER_UNAVAILABLE')).toMatchObject({
      code: 'LIVE2D_AUDIT_PROVIDER_UNAVAILABLE',
      httpStatus: 503,
      category: 'dependency',
      retryable: true,
      severity: 'error',
      messageKey: 'errors.live2dAuditProviderUnavailable',
      userAction: 'open_settings',
      title: '视觉检测服务不可用'
    })
    expect(getErrorDefinition('LIVE2D_AUDIT_INVALID_OUTPUT')).toMatchObject({
      code: 'LIVE2D_AUDIT_INVALID_OUTPUT',
      httpStatus: 502,
      category: 'dependency',
      retryable: false,
      severity: 'error',
      messageKey: 'errors.live2dAuditInvalidOutput',
      userAction: 'retry',
      title: '视觉检测输出无效'
    })
  })

  it('scopes incomplete audits to the pending check ids', () => {
    const problem = buildProblem({
      ...base,
      code: 'LIVE2D_AUDIT_INCOMPLETE',
      details: { auditId: 'l2da_01H', pendingCheckIds: ['canvas.bounds', 'identity.anchors'] }
    })
    expect(problem.status).toBe(409)
    expect(problem.error.details).toEqual({
      auditId: 'l2da_01H',
      pendingCheckIds: ['canvas.bounds', 'identity.anchors']
    })
    expect(() =>
      buildProblem({
        ...base,
        code: 'LIVE2D_AUDIT_INCOMPLETE',
        details: { auditId: 'l2da_01H' }
      })
    ).toThrow(/details/i)
    expect(() =>
      buildProblem({
        ...base,
        code: 'LIVE2D_AUDIT_INCOMPLETE',
        details: { auditId: 'l2da_01H', pendingCheckIds: ['unknown.check'] }
      })
    ).toThrow(/details/i)
    expect(() =>
      buildProblem({
        ...base,
        code: 'LIVE2D_AUDIT_INCOMPLETE',
        details: { auditId: 'l2da_01H', pendingCheckIds: [], extra: true }
      })
    ).toThrow(/details/i)
  })

  it('requires 64-hex hashes when an audit goes stale', () => {
    const problem = buildProblem({
      ...base,
      code: 'LIVE2D_AUDIT_STALE',
      details: { auditId: 'l2da_01H', inputHash: hashA, currentInputHash: hashB }
    })
    expect(problem.status).toBe(409)
    expect(problem.error.details).toEqual({
      auditId: 'l2da_01H',
      inputHash: hashA,
      currentInputHash: hashB
    })
    expect(() =>
      buildProblem({
        ...base,
        code: 'LIVE2D_AUDIT_STALE',
        details: { auditId: 'l2da_01H', inputHash: 'not-a-hash', currentInputHash: hashB }
      })
    ).toThrow(/details/i)
  })

  it('requires consent and scopes provider availability to the connection', () => {
    const consent = buildProblem({
      ...base,
      code: 'LIVE2D_AUDIT_CONSENT_REQUIRED',
      details: { projectVersionId: 'l2dpv_01H' }
    })
    expect(consent.status).toBe(409)
    expect(consent.error.details).toEqual({ projectVersionId: 'l2dpv_01H' })

    const unavailable = buildProblem({
      ...base,
      code: 'LIVE2D_AUDIT_PROVIDER_UNAVAILABLE',
      details: { connectionId: 'conn_01H' }
    })
    expect(unavailable.status).toBe(503)
    expect(unavailable.retryable).toBe(true)
    expect(unavailable.error.details).toEqual({ connectionId: 'conn_01H' })
    expect(() =>
      buildProblem({
        ...base,
        code: 'LIVE2D_AUDIT_PROVIDER_UNAVAILABLE',
        details: { connectionId: 'conn_01H', reason: 'a'.repeat(201) }
      })
    ).toThrow(/details/i)
  })

  it('reports invalid vision output with the run id and a reason', () => {
    const problem = buildProblem({
      ...base,
      code: 'LIVE2D_AUDIT_INVALID_OUTPUT',
      details: { agentRunId: 'arun_01H', reason: '缺少 identity.anchors 检查' }
    })
    expect(problem.status).toBe(502)
    expect(problem.retryable).toBe(false)
    expect(problem.error.userAction).toBe('retry')
    expect(problem.error.details).toEqual({
      agentRunId: 'arun_01H',
      reason: '缺少 identity.anchors 检查'
    })
    expect(() =>
      buildProblem({
        ...base,
        code: 'LIVE2D_AUDIT_INVALID_OUTPUT',
        details: { agentRunId: 'arun_01H' }
      })
    ).toThrow(/details/i)
  })
})

describe('sandbox error codes', () => {
  it('registers sandbox codes with stable http statuses', () => {
    expect(ERROR_REGISTRY.SANDBOX_UNAVAILABLE.httpStatus).toBe(503)
    expect(ERROR_REGISTRY.SANDBOX_UNAVAILABLE.retryable).toBe(true)
    expect(ERROR_REGISTRY.SANDBOX_TIMEOUT.httpStatus).toBe(504)
    expect(ERROR_REGISTRY.SANDBOX_LIMIT_EXCEEDED.httpStatus).toBe(422)
    expect(ERROR_REGISTRY.SANDBOX_MANIFEST_INVALID.httpStatus).toBe(502)
    expect(ERROR_REGISTRY.SANDBOX_SCRIPT_FAILED.httpStatus).toBe(502)
    expect(ERROR_REGISTRY.SANDBOX_PROFILE_INVALID.httpStatus).toBe(500)
  })

  it('treats invalid sandbox inputs as a non-retryable validation failure', () => {
    expect(ERROR_REGISTRY.SANDBOX_INPUT_INVALID.httpStatus).toBe(422)
    expect(ERROR_REGISTRY.SANDBOX_INPUT_INVALID.category).toBe('validation')
    expect(ERROR_REGISTRY.SANDBOX_INPUT_INVALID.retryable).toBe(false)
    expect(ERROR_REGISTRY.SANDBOX_INPUT_INVALID.severity).toBe('warning')
    expect(ERROR_REGISTRY.SANDBOX_INPUT_INVALID.userAction).toBe('fix_input')
  })
})

describe('completion guard error', () => {
  it('registers the completion guard failure as non-retryable internal error', () => {
    const definition = getErrorDefinition('AGENT_COMPLETION_GUARD_FAILED')
    expect(definition.retryable).toBe(false)
    expect(definition.httpStatus).toBe(500)
    expect(definition.category).toBe('internal')
  })
})

describe('provider content filtered error', () => {
  it('is registered as a non-retryable validation error', () => {
    const definition = getErrorDefinition('PROVIDER_CONTENT_FILTERED')
    expect(definition.retryable).toBe(false)
    expect(definition.httpStatus).toBe(422)
    expect(definition.category).toBe('validation')
  })
})
