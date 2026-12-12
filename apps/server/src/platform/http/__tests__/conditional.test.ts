import { describe, expect, it } from 'vitest'
import { ifMatchHeader, parseIfMatch } from '../conditional'

describe('conditional request helpers', () => {
  it('rejects repeated If-Match values instead of silently choosing one', () => {
    for (const value of [['"1"', '"2"'], '"1", "2"']) {
      try {
        ifMatchHeader({ headers: { 'if-match': value as string } })
        throw new Error('expected repeated If-Match to be rejected')
      } catch (error) {
        expect(error).toMatchObject({
          code: 'REQUEST_INVALID',
          details: { reason: 'if_match_multiple' }
        })
      }
    }
  })

  it('returns one version token for a single If-Match header', () => {
    expect(parseIfMatch(ifMatchHeader({ headers: { 'if-match': 'W/"7"' } }))).toBe(7)
  })
})
