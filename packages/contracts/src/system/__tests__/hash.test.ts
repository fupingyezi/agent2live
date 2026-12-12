import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { canonicalJson, hashCanonical, sha256Hex } from '../hash'

const hashSource = readFileSync(fileURLToPath(new URL('../hash.ts', import.meta.url)), 'utf8')

describe('canonicalJson', () => {
  it('sorts object keys recursively but preserves array order', () => {
    const a = { z: 1, a: { y: 2, b: [3, { d: 4, c: 5 }] } }
    const b = { a: { b: [3, { c: 5, d: 4 }], y: 2 }, z: 1 }
    expect(canonicalJson(a)).toBe(canonicalJson(b))
    expect(canonicalJson([2, 1])).not.toBe(canonicalJson([1, 2]))
  })

  it('omits undefined object fields and rejects non-JSON values', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}')
    expect(() => canonicalJson({ n: Number.NaN })).toThrow(/finite/)
    expect(() => canonicalJson({ big: 1n })).toThrow(/bigint/i)
  })

  it('rejects cyclic structures', () => {
    const value: Record<string, unknown> = {}
    value.self = value
    expect(() => canonicalJson(value)).toThrow(/cyclic/i)
  })
})

describe('sha256', () => {
  it('matches known SHA-256 vectors', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    )
  })

  it('hashes canonical form deterministically independent of key order', () => {
    const left = { b: 1, a: 2 }
    const right = { a: 2, b: 1 }
    expect(hashCanonical(left)).toBe(hashCanonical(right))
    expect(hashCanonical(left)).toBe(hashCanonical(left))
    expect(hashCanonical({ a: 1 })).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('browser boundary', () => {
  it('never statically imports node:crypto', () => {
    expect(hashSource).not.toMatch(/\bfrom\s+['"]node:crypto['"]/)
    expect(hashSource).not.toMatch(/\brequire\(\s*['"]node:crypto['"]\s*\)/)
  })
})
