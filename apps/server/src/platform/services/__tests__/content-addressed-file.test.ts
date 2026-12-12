import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256Hex } from '@agent2live/contracts'
import { readVerifiedContentAddressedFile, writeContentAddressedFile } from '../content-addressed-file'

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'content-addressed-'))
  return {
    root,
    target: join(root, 'objects', 'payload.bin'),
    tempDir: join(root, 'tmp')
  }
}

describe('content-addressed file primitives', () => {
  it('writes, deduplicates and verifies content-addressed bytes', () => {
    const paths = setup()
    const bytes = Buffer.from('content-addressed')
    const first = writeContentAddressedFile({
      targetPath: paths.target,
      tempDir: paths.tempDir,
      bytes,
      expectedSha256: sha256Hex(bytes)
    })
    const second = writeContentAddressedFile({
      targetPath: paths.target,
      tempDir: paths.tempDir,
      bytes: Buffer.from(bytes)
    })

    expect(second).toEqual(first)
    expect(readFileSync(paths.target)).toEqual(bytes)
    expect(
      readVerifiedContentAddressedFile({
        path: paths.target,
        expectedSha256: first.sha256
      })
    ).toEqual(bytes)
  })

  it('rejects same-length tampering on verified read', () => {
    const paths = setup()
    const bytes = Buffer.from('original')
    const stored = writeContentAddressedFile({
      targetPath: paths.target,
      tempDir: paths.tempDir,
      bytes
    })
    writeFileSync(paths.target, 'tampered')

    expect(() =>
      readVerifiedContentAddressedFile({
        path: paths.target,
        expectedSha256: stored.sha256
      })
    ).toThrow('CONTENT_CHECKSUM_MISMATCH')
  })

  it('rejects an expected hash that does not match the bytes', () => {
    const paths = setup()
    expect(() =>
      writeContentAddressedFile({
        targetPath: paths.target,
        tempDir: paths.tempDir,
        bytes: Buffer.from('actual'),
        expectedSha256: 'f'.repeat(64)
      })
    ).toThrow('CONTENT_HASH_MISMATCH')
  })
})
