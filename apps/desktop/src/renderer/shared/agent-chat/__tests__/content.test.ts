import { describe, expect, it } from 'vitest'
import { sanitizeAgentContent } from '../content'

describe('sanitizeAgentContent', () => {
  it('redacts hashes, entity ids, urls, paths and credentials', () => {
    const text = [
      'hash 8abe0221146eb3b2c3c240a8482fd752fa275cbad4a599817f8cbc6d9943b7ce',
      'asset ast_01M97C4ZAF9BPDZ8GB4J4K82TG',
      'call call_00_yuTtXWTKbAk3GFpSyKSq4262',
      'url https://example.com/a/b',
      'path /Users/me/work/layer.png',
      'token Bearer abc.def',
      'key sk-1234567890abcdef1234567890'
    ].join('\n')

    const value = sanitizeAgentContent(text)

    expect(value).not.toContain('8abe022')
    expect(value).not.toContain('ast_01M9')
    expect(value).not.toContain('call_00_yu')
    expect(value).not.toContain('example.com')
    expect(value).not.toContain('/Users/me')
    expect(value).not.toContain('abc.def')
    expect(value).not.toContain('sk-1234')
    expect(value).toContain('[hash]')
    expect(value).toContain('[id]')
    expect(value).toContain('[url]')
    expect(value).toContain('[path]')
    expect(value).toContain('[凭据]')
  })

  it('redacts bearer tokens that carry credential characters', () => {
    expect(sanitizeAgentContent('Bearer abc+def/ghi==')).toBe('Bearer [凭据]')
  })

  it('collapses long whitespace runs and keeps line structure', () => {
    const value = sanitizeAgentContent(`${' '.repeat(40)}abc\n\n\n\ndef`)
    expect(value).toBe('abc\n\ndef')
  })

  it('truncates content beyond the limit with a marker', () => {
    const value = sanitizeAgentContent('abcdefghijklmnopqrstuvwxyz', 10)
    expect(value).toBe('abcdefghij\n…（已截断）')
  })
})
