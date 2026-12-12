import { describe, expect, it } from 'vitest'
import { sandboxManifestSchema } from '../backend'

const sha = 'a'.repeat(64)

describe('sandboxManifestSchema', () => {
  it('accepts a well-formed manifest', () => {
    const parsed = sandboxManifestSchema.parse({
      schemaVersion: 'sandbox-manifest/1',
      outputs: [{ name: 'layer.png', mediaType: 'image/png', sha256: sha, bytes: 1024, assetId: 'ast_1' }],
      notes: ['ok']
    })
    expect(parsed.outputs[0]!.name).toBe('layer.png')
  })

  it('rejects non-image media types', () => {
    expect(
      sandboxManifestSchema.safeParse({
        schemaVersion: 'sandbox-manifest/1',
        outputs: [{ name: 'x.json', mediaType: 'application/json', sha256: sha, bytes: 1, assetId: 'ast_1' }],
        notes: []
      }).success
    ).toBe(false)
  })

  it('rejects path traversal in names', () => {
    expect(
      sandboxManifestSchema.safeParse({
        schemaVersion: 'sandbox-manifest/1',
        outputs: [{ name: '../etc/passwd', mediaType: 'image/png', sha256: sha, bytes: 1, assetId: 'ast_1' }],
        notes: []
      }).success
    ).toBe(false)
  })

  it('rejects more than 8 outputs', () => {
    expect(
      sandboxManifestSchema.safeParse({
        schemaVersion: 'sandbox-manifest/1',
        outputs: Array.from({ length: 9 }, (_, index) => ({
          name: `o${index}.png`,
          mediaType: 'image/png',
          sha256: sha,
          bytes: 1,
          assetId: 'ast_1'
        })),
        notes: []
      }).success
    ).toBe(false)
  })
})
