import { describe, expect, it } from 'vitest'
import { ProviderError } from '@agent2live/providers'
import { providerFailureDetail } from '../provider-diagnostics'

describe('providerFailureDetail', () => {
  it('never persists the raw error message that may carry an upstream body', () => {
    const error = new ProviderError('PROVIDER_UNAVAILABLE', 'upstream body must not leak', {
      providerStatus: 503,
      providerCode: 'InternalServiceError'
    })
    expect(providerFailureDetail(error)).toEqual({
      status: 503,
      providerCode: 'InternalServiceError',
      message: null
    })
  })

  it('keeps the sanitized adapter diagnostic message', () => {
    // 本地判定也要留下诊断线索，但只能走清洗过的 providerMessage；message 永远不落库。
    const message = 'provider returned no text (finish_reason=length)'
    const error = new ProviderError('PROVIDER_INVALID_RESPONSE', message, { providerMessage: message })
    expect(providerFailureDetail(error)).toEqual({
      status: null,
      providerCode: null,
      message
    })
  })

  it('ignores errors that are not provider failures', () => {
    expect(providerFailureDetail(new Error('boom'))).toBeNull()
  })
})
