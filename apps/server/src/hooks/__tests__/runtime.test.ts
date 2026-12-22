import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadReporterRuntime, parseReporterArgs } from '../runtime'

const tempDirs: string[] = []

function descriptorFile(content: unknown, mode = 0o600): string {
  const dir = mkdtempSync(join(tmpdir(), 'hook-runtime-test-'))
  tempDirs.push(dir)
  const path = join(dir, 'hook-reporter.json')
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content), { mode })
  chmodSync(path, mode)
  return path
}

function validDescriptor(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 'hook-runtime/1',
    baseUrl: 'http://127.0.0.1:43123',
    sources: {
      claude: { installationId: 'ins_1', credential: 'c'.repeat(32) }
    },
    ...overrides
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('parseReporterArgs', () => {
  it('requires source, installation id and an absolute descriptor path', () => {
    expect(
      parseReporterArgs([
        '--source',
        'claude',
        '--installation-id',
        'ins_1',
        '--descriptor',
        '/tmp/hook-reporter.json'
      ])
    ).toEqual({
      source: 'claude',
      installationId: 'ins_1',
      descriptorPath: '/tmp/hook-reporter.json'
    })
    expect(parseReporterArgs(['--source', 'claude', '--installation-id', 'ins_1'])).toBeNull()
    expect(
      parseReporterArgs(['--source', 'claude', '--installation-id', 'ins_1', '--descriptor', 'relative.json'])
    ).toBeNull()
    expect(
      parseReporterArgs(['--source', 'other', '--installation-id', 'ins_1', '--descriptor', '/tmp/a.json'])
    ).toBeNull()
    expect(
      parseReporterArgs([
        '--source',
        'claude',
        '--installation-id',
        'ins_1',
        '--descriptor',
        '/tmp/a.json',
        '--extra',
        'x'
      ])
    ).toBeNull()
  })
})

describe('loadReporterRuntime', () => {
  const args = (descriptorPath: string) => ({
    source: 'claude' as const,
    installationId: 'ins_1',
    descriptorPath
  })

  it('loads loopback runtime credentials for a matching installation', () => {
    const path = descriptorFile(validDescriptor())
    expect(loadReporterRuntime(args(path))).toEqual({
      baseUrl: 'http://127.0.0.1:43123',
      credential: 'c'.repeat(32)
    })
  })

  it('rejects unsafe descriptor files and mismatched installations', () => {
    expect(loadReporterRuntime(args(descriptorFile(validDescriptor(), 0o644)))).toBeNull()
    expect(
      loadReporterRuntime(args(descriptorFile(validDescriptor({ baseUrl: 'http://localhost:43123' }))))
    ).toBeNull()
    expect(
      loadReporterRuntime(args(descriptorFile(validDescriptor({ baseUrl: 'https://127.0.0.1:43123' }))))
    ).toBeNull()
    expect(
      loadReporterRuntime(
        args(
          descriptorFile(
            validDescriptor({
              sources: { claude: { installationId: 'other', credential: 'c'.repeat(32) } }
            })
          )
        )
      )
    ).toBeNull()
    expect(
      loadReporterRuntime(args(descriptorFile(validDescriptor({ schemaVersion: 'hook-runtime/2' }))))
    ).toBeNull()
    expect(loadReporterRuntime(args(descriptorFile('{not json')))).toBeNull()
    expect(loadReporterRuntime(args(join(tmpdir(), 'missing-hook-runtime.json')))).toBeNull()
  })
})
