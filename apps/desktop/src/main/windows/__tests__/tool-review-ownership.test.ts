import { expect, it } from 'vitest'
import { ToolReviewOwnership } from '../tool-review-ownership'

it('gives the same pending review to only one visible window', () => {
  const ownership = new ToolReviewOwnership()
  expect(ownership.claim(1, ['a'], [1, 2])).toBe('a')
  expect(ownership.claim(2, ['a'], [1, 2])).toBeNull()
  expect(ownership.claim(2, ['a', 'b'], [1, 2])).toBe('b')
  expect(ownership.claim(1, ['a', 'b'], [1, 2])).toBe('a')
})

it('releases a resolved review and transfers a hidden or destroyed window’s review', () => {
  const ownership = new ToolReviewOwnership()
  expect(ownership.claim(1, ['a'], [1, 2])).toBe('a')
  expect(ownership.claim(2, ['a'], [2])).toBe('a')
  expect(ownership.claim(1, ['a'], [1, 2])).toBeNull()
  expect(ownership.claim(2, [], [1, 2])).toBeNull()
  expect(ownership.claim(1, ['b'], [1, 2])).toBe('b')
})

it('never hands a review to a non-visible sender', () => {
  const ownership = new ToolReviewOwnership()
  expect(ownership.claim(1, ['a'], [2])).toBeNull()
  expect(ownership.claim(2, ['a'], [2])).toBe('a')
})
