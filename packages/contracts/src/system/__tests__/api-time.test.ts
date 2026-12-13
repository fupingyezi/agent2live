import { describe, expect, it } from 'vitest'
import { API_TIMESTAMP_KEYS } from '../api-time'

describe('API timestamp contract', () => {
  it('includes every timestamp serialized by the HTTP boundary', () => {
    expect(API_TIMESTAMP_KEYS.has('createdAt')).toBe(true)
    expect(API_TIMESTAMP_KEYS.has('lastStartedAt')).toBe(true)
    expect(API_TIMESTAMP_KEYS.has('modelsRefreshedAt')).toBe(true)
    expect(API_TIMESTAMP_KEYS.has('checkedAt')).toBe(false)
    expect(API_TIMESTAMP_KEYS.has('rowVersion')).toBe(false)
  })
})
