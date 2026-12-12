import { describe, expect, it } from 'vitest'
import { zipSync, strToU8 } from 'fflate'
import { inspectSkillZip, validateSkillArchiveEntries } from '../archive'

function zip(files: Record<string, string | Uint8Array>): Uint8Array {
  return zipSync(
    Object.fromEntries(
      Object.entries(files).map(([path, value]) => [path, typeof value === 'string' ? strToU8(value) : value])
    )
  )
}

describe('skill archive safety', () => {
  it('accepts a bounded UTF-8 skill package', () => {
    const entries = inspectSkillZip(
      zip({
        'SKILL.md': '# Skill',
        'instructions.md': '# Instructions',
        'references/guide.md': '# Guide'
      })
    )
    expect(entries.map((entry) => entry.path)).toEqual(['SKILL.md', 'instructions.md', 'references/guide.md'])
  })

  it('rejects traversal, absolute paths, backslashes, and NUL bytes', () => {
    for (const path of ['../secret.md', '/absolute.md', 'references\\guide.md', 'bad\0.md']) {
      expect(() => validateSkillArchiveEntries([{ path, bytes: strToU8('x') }])).toThrow(
        'SKILL_PACKAGE_INVALID'
      )
    }
  })

  it('rejects duplicate normalized paths', () => {
    expect(() =>
      validateSkillArchiveEntries([
        { path: 'references/guide.md', bytes: strToU8('one') },
        { path: './references/guide.md', bytes: strToU8('two') }
      ])
    ).toThrow('SKILL_PACKAGE_INVALID')
  })

  it('rejects oversized totals and suspicious compression ratios', () => {
    expect(() =>
      validateSkillArchiveEntries([{ path: 'large.md', bytes: new Uint8Array(2048) }], {
        compressedBytes: 1000,
        maxFileBytes: 1024,
        maxTotalBytes: 2048,
        maxRatio: 100
      })
    ).toThrow('SKILL_PACKAGE_TOO_LARGE')
    expect(() =>
      validateSkillArchiveEntries([{ path: 'bomb.md', bytes: new Uint8Array(50_000) }], {
        compressedBytes: 100,
        maxFileBytes: 100_000,
        maxTotalBytes: 100_000,
        maxRatio: 100
      })
    ).toThrow('SKILL_PACKAGE_TOO_LARGE')
    expect(() => inspectSkillZip(zip({ 'bomb.md': new Uint8Array(50_000) }), { maxRatio: 10 })).toThrow(
      'SKILL_PACKAGE_TOO_LARGE'
    )
  })

  it('rejects malformed UTF-8 text files', () => {
    expect(() =>
      validateSkillArchiveEntries([{ path: 'instructions.md', bytes: Uint8Array.from([0xff, 0xfe]) }])
    ).toThrow('SKILL_PACKAGE_INVALID')
  })
})
