import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cubismCorePath, storeCubismCore } from '../cubism-core'

describe('Cubism Core import', () => {
  it('stores a validated user-selected core in the application data directory', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent2live-core-'))
    const bytes = Buffer.from(`${'/* Live2DCubismCore */'.padEnd(100_001, ' ')}`)
    const path = storeCubismCore(dataDir, bytes)

    expect(path).toBe(cubismCorePath(dataDir))
    expect(readFileSync(path)).toEqual(bytes)
  })

  it('rejects files that are not Cubism Core', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agent2live-core-'))
    expect(() => storeCubismCore(dataDir, Buffer.from('wrong file'))).toThrow(/CUBISM_CORE_INVALID/)
  })
})
