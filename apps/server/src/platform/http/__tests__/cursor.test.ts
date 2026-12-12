import { describe, expect, it } from 'vitest'
import { parseAfterCursor } from '../cursor'

describe('parseAfterCursor', () => {
  it('accepts non-negative safe integer cursors', () => {
    expect(parseAfterCursor(undefined)).toBe(0)
    expect(parseAfterCursor('42')).toBe(42)
  })

  it('rejects malformed and negative cursors', () => {
    for (const value of ['-1', '1.5', 'not-a-number', '9007199254740992']) {
      try {
        parseAfterCursor(value)
        throw new Error('expected cursor to be rejected')
      } catch (error) {
        expect(error).toMatchObject({
          code: 'REQUEST_INVALID',
          details: { reason: 'after must be a non-negative integer' }
        })
      }
    }
  })
})
