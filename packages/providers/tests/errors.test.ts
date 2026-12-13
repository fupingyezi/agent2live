import { describe, expect, it } from 'vitest'
import {
  ProviderError,
  providerContentFilteredError,
  providerErrorCodeForHttp,
  providerHttpError
} from '../src/errors'

describe('provider errors', () => {
  it('uses the stable registry for retry semantics', () => {
    const error = new ProviderError('PROVIDER_RATE_LIMITED', 'rate limited')
    expect(error.httpStatus).toBe(429)
    expect(error.retryable).toBe(true)
    expect(error.retryAfterMs).toBeNull()
  })

  it('classifies HTTP failures without echoing bodies', () => {
    expect(providerErrorCodeForHttp(401, 'bad key')).toBe('PROVIDER_AUTH_FAILED')
    expect(providerErrorCodeForHttp(400, '{"error":{"code":"content_policy"}}')).toBe(
      'PROVIDER_CONTENT_REJECTED'
    )
    expect(providerErrorCodeForHttp(400, 'bad shape')).toBe('PROVIDER_INVALID_REQUEST')
    expect(providerErrorCodeForHttp(503, 'down')).toBe('PROVIDER_UNAVAILABLE')
  })

  it('keeps the upstream status, sanitized code, and one truncated message line', () => {
    const error = providerHttpError(
      404,
      JSON.stringify({
        error: {
          code: 'InvalidEndpointOrModel.NotFound',
          message: `Invalid schema\nfor function 'layer.preview' ${'x'.repeat(600)}`,
          type: 'invalid_request_error'
        },
        extra: 'upstream body must not leak'
      })
    )
    expect(error.code).toBe('PROVIDER_INVALID_REQUEST')
    expect(error.message).toBe('provider rejected the request')
    expect(error.providerStatus).toBe(404)
    expect(error.providerCode).toBe('InvalidEndpointOrModel.NotFound')
    expect(error.providerMessage).toMatch(/^Invalid schema for function 'layer\.preview' x+…$/)
    expect(error.providerMessage).toHaveLength(501)
    expect(JSON.stringify(error)).not.toContain('upstream body must not leak')
    expect(JSON.stringify(error)).not.toContain('invalid_request_error')
  })

  it('drops message fields that are not usable text', () => {
    const blank = providerHttpError(400, JSON.stringify({ error: { message: '  \n\t ' } }))
    expect(blank.providerMessage).toBeNull()
    const missing = providerHttpError(400, JSON.stringify({ error: { code: 'x' } }))
    expect(missing.providerMessage).toBeNull()
  })

  it('falls back to the provider error type and drops unsafe codes', () => {
    const typed = providerHttpError(503, JSON.stringify({ error: { type: 'InternalServiceError' } }))
    expect(typed.providerStatus).toBe(503)
    expect(typed.providerCode).toBe('InternalServiceError')

    const unsafe = providerHttpError(
      500,
      JSON.stringify({ error: { code: 'bad code with spaces / secret' } })
    )
    expect(unsafe.providerStatus).toBe(500)
    expect(unsafe.providerCode).toBeNull()
  })
})

describe('providerContentFilteredError', () => {
  it('is non-retryable and carries the finish reason as diagnostics', () => {
    const error = providerContentFilteredError('content_filter')
    expect(error.code).toBe('PROVIDER_CONTENT_FILTERED')
    expect(error.retryable).toBe(false)
    expect(error.providerMessage).toBe('finish_reason=content_filter')
  })
})
