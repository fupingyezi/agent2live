import { describe, expect, it } from 'vitest'
import { calculate, clockTime } from '../basic-tools'

describe('local utilities', () => {
  it('observes precedence, unary signs and parentheses', () => {
    expect(calculate('-(2 + 3) * 4.5 + 7 % 4')).toBe(-19.5)
    expect(calculate('12 / -2 / 3 + .25')).toBe(-1.75)
  })

  it.each([
    '',
    '1 2',
    '(4',
    '1/0',
    '5%0',
    '2**8',
    '1;2',
    'Date.now()',
    '2(3)',
    '9'.repeat(400),
    '('.repeat(40) + '1' + ')'.repeat(40)
  ])('rejects invalid arithmetic %s', (expression) => {
    expect(() => calculate(expression)).toThrow()
  })

  it('uses the offset in effect at the supplied instant', () => {
    const now = Date.parse('2026-03-08T07:00:00Z')
    expect(clockTime(now, 'America/New_York')).toMatchObject({
      date: '2026-03-08',
      weekday: 'Sunday',
      iso: '2026-03-08T03:00:00-04:00'
    })
    expect(clockTime(now, 'Asia/Kathmandu').iso).toBe('2026-03-08T12:45:00+05:45')
    expect(clockTime(now, 'America/Los_Angeles').date).toBe('2026-03-07')
    expect(() => clockTime(now, 'Bad/Zone')).toThrow()
  })
})
